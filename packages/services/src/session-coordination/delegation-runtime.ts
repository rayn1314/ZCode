import { COORDINATION_CLIENT_ID } from "@zcode/shared";
import type { CoordinationDelegationEngine } from "#src/session-coordination/delegation-engine.js";
import { isDelegationActive } from "#src/session-coordination/delegation-contracts.js";
import {
  evaluateMemberEligibility,
  type SessionWorkspaceOwnershipDeps,
} from "#src/session-coordination/ownership.js";
import type { CoordinationGroupRow, CoordinationRepo } from "#src/session-coordination/repo.js";

export interface CoordinationDelegationTerminalOutcome {
  taskId: string;
  inputId?: string;
  outcome: "succeeded" | "failed" | "stopped";
  error?: string;
}

export interface DelegationRuntimeSummary {
  phase?: string;
  lastOutcome?: string;
  lastActivityAt?: number;
  activeInputClientId?: string;
}

export interface CoordinationDelegationRuntimeOptions {
  repo: CoordinationRepo;
  engine: CoordinationDelegationEngine;
  /** 预留成员转 active 复用 ownership 资格校验（首轮索引可见即 ok）。 */
  ownership?: SessionWorkspaceOwnershipDeps;
  isSessionIndexed?: (group: CoordinationGroupRow, sessionId: string) => Promise<boolean>;
  getSummary?: (
    group: CoordinationGroupRow,
    sessionId: string,
  ) => DelegationRuntimeSummary | null | undefined;
  onDynamicTaskTerminalOutcome?: (
    taskId: string,
  ) =>
    | ((listener: (outcome: CoordinationDelegationTerminalOutcome) => void) => { dispose(): void })
    | undefined;
  /** 后台主动写前复核组租约：非持租窗口不推进。 */
  isLeaseHeld: (groupId: string) => Promise<boolean>;
  logger?: {
    debug?(message: string, data?: unknown): void;
    warn?(message: string, data?: unknown): void;
  };
}

export interface CoordinationDelegationRuntime {
  /** 为有活跃委派的成员建立终态事件订阅，并清理已无活跃委派的订阅。 */
  syncSubscriptions(group: CoordinationGroupRow): Promise<void>;
  handleTerminalOutcome(outcome: CoordinationDelegationTerminalOutcome): Promise<void>;
  /** 持租组 tick：预留成员转 active、accepted→running、摘要终态兜底、依赖推进、taking_over 收口。 */
  tickGroup(group: CoordinationGroupRow, at: number): Promise<void>;
  dispose(): void;
}

const TERMINAL_SUMMARY_PHASES = new Set(["completedSuccess", "completedInterrupted", "error"]);

export function createDelegationRuntime(
  options: CoordinationDelegationRuntimeOptions,
): CoordinationDelegationRuntime {
  const subscriptions = new Map<string, { dispose(): void }>();
  let disposed = false;

  function keyOf(groupId: string, sessionId: string): string {
    return `${groupId}\u0000${sessionId}`;
  }

  async function handleTerminalOutcome(
    outcome: CoordinationDelegationTerminalOutcome,
  ): Promise<void> {
    if (disposed || !outcome.inputId) return;
    const delegation = await options.repo.getDelegationByCommandId(outcome.inputId);
    if (!delegation) return;
    if (!(await options.isLeaseHeld(delegation.groupId))) return;
    await options.engine.handleTerminalOutcome({
      sessionId: outcome.taskId,
      inputId: outcome.inputId,
      outcome: outcome.outcome,
      ...(outcome.error ? { error: outcome.error } : {}),
    });
    const group = await options.repo.getGroup(delegation.groupId);
    if (group) await syncSubscriptions(group);
  }

  async function syncSubscriptions(group: CoordinationGroupRow): Promise<void> {
    if (disposed || group.mode === "advisory") return;
    if (!options.onDynamicTaskTerminalOutcome) return;
    const prefix = `${group.groupId}\u0000`;
    let rows;
    try {
      rows = await options.repo.listDelegations(group.groupId);
    } catch (error) {
      options.logger?.debug?.("统筹：读取委派列表以同步终态订阅失败", error);
      return;
    }
    const activeSessions = new Set(
      rows.filter((row) => isDelegationActive(row.status)).map((row) => row.sessionId),
    );
    for (const [key, subscription] of subscriptions) {
      if (!key.startsWith(prefix)) continue;
      const sessionId = key.slice(prefix.length);
      if (activeSessions.has(sessionId)) continue;
      try {
        subscription.dispose();
      } catch {
        // ignore dispose failure
      }
      subscriptions.delete(key);
    }
    for (const sessionId of activeSessions) {
      const key = keyOf(group.groupId, sessionId);
      if (subscriptions.has(key)) continue;
      const event = options.onDynamicTaskTerminalOutcome(sessionId);
      if (!event) continue;
      const disposable = event((outcome) => {
        void handleTerminalOutcome(outcome).catch((error) =>
          options.logger?.warn?.("统筹：处理委派终态事件失败", error),
        );
      });
      subscriptions.set(key, disposable);
    }
  }

  async function activateReservedMembers(group: CoordinationGroupRow, at: number): Promise<void> {
    const members = await options.repo.listMembers(group.groupId);
    for (const member of members) {
      if (member.state !== "reserved") continue;
      let visible = false;
      if (options.ownership) {
        const result = await evaluateMemberEligibility(options.ownership, {
          workspacePath: group.workspacePath,
          workspaceIdentity: group.workspaceIdentity,
          sessionId: member.sessionId,
          groupId: group.groupId,
          role: "member",
          // 预留成员已在 coord_members 里，复用资格校验时必须允许本组已有成员身份。
          allowExistingInGroup: true,
        });
        visible = result.ok;
      } else if (options.isSessionIndexed) {
        try {
          visible = await options.isSessionIndexed(group, member.sessionId);
        } catch (error) {
          options.logger?.debug?.("统筹：检查预留成员索引可见性失败", error);
          visible = false;
        }
      }
      if (!visible) continue;
      await options.repo.activateReservedMember(group.groupId, member.sessionId, at);
    }
  }

  async function tickAcceptedAndRunning(group: CoordinationGroupRow): Promise<void> {
    const rows = await options.repo.listDelegations(group.groupId);
    for (const row of rows) {
      if (row.status !== "accepted" && row.status !== "running") continue;
      const summary = options.getSummary?.(group, row.sessionId) ?? null;
      if (row.status === "accepted") {
        // 摘要 activeInputClientId 仅作提示；必须用 readSession 快照 activeWorks.sourceCommandId 确认 running。
        const hint =
          summary?.phase === "running" && summary.activeInputClientId === COORDINATION_CLIENT_ID;
        if (hint) {
          await options.engine.confirmRunning(group, row);
          continue;
        }
      }
      if (summary && summary.phase && TERMINAL_SUMMARY_PHASES.has(summary.phase)) {
        // 摘要终态兜底：引擎内再复核快照无该 commandId 且终态晚于 started_at。
        await options.engine.settleFromSummary(group, row, {
          ...(summary.phase ? { phase: summary.phase } : {}),
          ...(summary.lastOutcome ? { lastOutcome: summary.lastOutcome } : {}),
          ...(summary.lastActivityAt !== undefined
            ? { lastActivityAt: summary.lastActivityAt }
            : {}),
        });
      }
    }
  }

  async function closeTakingOverMembers(group: CoordinationGroupRow, at: number): Promise<void> {
    const members = await options.repo.listMembers(group.groupId);
    for (const member of members) {
      if (member.controlMode !== "taking_over") continue;
      const rows = await options.repo.listDelegationsBySession(group.groupId, member.sessionId);
      const outstanding = rows.some(
        (row) =>
          row.status === "pending" ||
          row.status === "accepted" ||
          row.status === "running" ||
          row.status === "stopping",
      );
      if (outstanding) continue;
      // 在途委派全部终态后把 taking_over 收口为 human。
      await options.repo.updateMemberControl(
        group.groupId,
        member.sessionId,
        { controlMode: "human", takenOverAt: at },
        at,
      );
    }
  }

  async function tickGroup(group: CoordinationGroupRow, at: number): Promise<void> {
    if (disposed) return;
    if (!(await options.isLeaseHeld(group.groupId))) return;
    const current = (await options.repo.getGroup(group.groupId)) ?? group;
    if (!current.enabled || current.status !== "active" || current.mode === "advisory") return;
    await syncSubscriptions(current);
    await activateReservedMembers(current, at);
    await tickAcceptedAndRunning(current);
    if (current.pausedAt === null) {
      // 依赖推进：暂停期间不推进；重复 tick / 重启后按持久状态幂等复算。
      await options.engine.advanceDependencies(current);
    }
    await closeTakingOverMembers(current, at);
  }

  return {
    syncSubscriptions,
    handleTerminalOutcome,
    tickGroup,
    dispose() {
      disposed = true;
      for (const subscription of subscriptions.values()) {
        try {
          subscription.dispose();
        } catch {
          // ignore
        }
      }
      subscriptions.clear();
    },
  };
}
