import { COORDINATION_CLIENT_ID } from "@zcode/shared";
import { createHostCommandEnvelope, uuidv7 } from "#src/zcode-agent/zcodeV4HostCommand.js";
import {
  delegationCommandId,
  isDelegationActive,
  isDelegationTerminal,
  type CoordinationDelegationAgentPort,
  type CoordinationDelegationLogger,
  type CoordinationRuntimeSnapshotLike,
  type DelegationErrorPayload,
} from "#src/session-coordination/delegation-contracts.js";
import { CoordinationError } from "#src/session-coordination/errors.js";
import type {
  CoordinationDelegationRow,
  CoordinationGroupRow,
  CoordinationRepo,
  DelegationStoppedBy,
} from "#src/session-coordination/repo.js";

export interface DelegationStopResult {
  delegationId: string;
  status: string;
}

export interface CoordinationDelegationControlOptions {
  repo: CoordinationRepo;
  agent?: CoordinationDelegationAgentPort;
  readSnapshot?: (
    group: CoordinationGroupRow,
    sessionId: string,
  ) => Promise<CoordinationRuntimeSnapshotLike | null>;
  logger?: CoordinationDelegationLogger;
  now: () => number;
}

type AckLike = { status?: string; reasonCode?: string; message?: string };
type StopOutcome = "accepted" | "rejected" | "error";

function ackAccepted(ack: AckLike | undefined): boolean {
  return ack?.status === "accepted" || ack?.status === "duplicate" || ack?.status === "noop";
}

function errorJsonOf(payload: DelegationErrorPayload): string {
  return JSON.stringify(payload);
}

/**
 * 委派控制面：暂停撤回、恢复核对/重派、精确停止与撤权批处理。
 * 与主引擎共用快照读取端口，所有写操作仍走 CoordinationRepo 条件更新。
 */
export class CoordinationDelegationControl {
  constructor(private readonly options: CoordinationDelegationControlOptions) {}

  private get repo(): CoordinationRepo {
    return this.options.repo;
  }

  private now(): number {
    return this.options.now();
  }

  async readSnapshot(
    group: CoordinationGroupRow,
    sessionId: string,
  ): Promise<{ ok: true; snapshot: CoordinationRuntimeSnapshotLike | null } | { ok: false }> {
    if (!this.options.readSnapshot) return { ok: false };
    try {
      const snapshot = await this.options.readSnapshot(group, sessionId);
      return { ok: true, snapshot };
    } catch (error) {
      this.options.logger?.debug?.("统筹：读取成员运行快照失败", error);
      return { ok: false };
    }
  }

  findActiveWork(
    snapshot: CoordinationRuntimeSnapshotLike | null,
    commandId: string,
  ): { sourceCommandId?: string; foregroundExecutionId?: string } | undefined {
    return snapshot?.control?.activeWorks?.find((work) => work.sourceCommandId === commandId);
  }

  private findQueueItem(
    snapshot: CoordinationRuntimeSnapshotLike | null,
    commandId: string,
  ): { sourceCommandId?: string; queueItemId?: string } | undefined {
    return snapshot?.queue?.items?.find((item) => item.sourceCommandId === commandId);
  }

  private async sendDeleteQueueItem(
    group: CoordinationGroupRow,
    sessionId: string,
    queueItemId: string,
    baseRevision: number,
    baseLogEpoch: string | undefined,
  ): Promise<StopOutcome> {
    if (!this.options.agent) return "error";
    const envelope = createHostCommandEnvelope({
      type: "deleteQueueItem",
      sessionId,
      commandId: uuidv7(this.now()),
      clientId: COORDINATION_CLIENT_ID,
      baseRevision,
      ...(baseLogEpoch ? { baseLogEpoch } : {}),
      payload: { queueItemId },
    });
    try {
      const ack = await this.options.agent.sendConversationCommandV4({
        workspacePath: group.workspacePath,
        ...(group.workspaceIdentity ? { workspaceIdentity: group.workspaceIdentity } : {}),
        envelope,
      });
      return ackAccepted(ack) ? "accepted" : "rejected";
    } catch (error) {
      this.options.logger?.warn?.("统筹：撤回成员队列项失败", error);
      return "error";
    }
  }

  private async sendStop(
    group: CoordinationGroupRow,
    sessionId: string,
    expectedForegroundExecutionId: string,
  ): Promise<StopOutcome> {
    if (!this.options.agent) return "error";
    const envelope = createHostCommandEnvelope({
      type: "stop",
      sessionId,
      commandId: uuidv7(this.now()),
      clientId: COORDINATION_CLIENT_ID,
      payload: { expectedForegroundExecutionId },
    });
    try {
      const ack = await this.options.agent.sendConversationCommandV4({
        workspacePath: group.workspacePath,
        ...(group.workspaceIdentity ? { workspaceIdentity: group.workspaceIdentity } : {}),
        envelope,
      });
      return ackAccepted(ack) ? "accepted" : "rejected";
    } catch (error) {
      this.options.logger?.warn?.("统筹：停止成员运行轮失败", error);
      return "error";
    }
  }

  /**
   * 暂停时撤回 accepted 委派：读快照 → deleteQueueItem（带 baseRevision/baseLogEpoch）→ 复读确认。
   * 确认移除且不在执行 → withdrawn（带 resume_after_pause）；仍在执行 → in_flight（转 running，不设恢复标记）；
   * 读取失败/无法确认 → unknown（保持 accepted 并标 withdraw_state='unknown'，保留恢复标记以阻止恢复）。
   */
  private async withdrawAccepted(
    group: CoordinationGroupRow,
    delegation: CoordinationDelegationRow,
    options: { resumeAfterPause: boolean; stoppedBy?: DelegationStoppedBy },
  ): Promise<"withdrawn" | "not_queued" | "in_flight" | "unknown"> {
    const now = this.now();
    const first = await this.readSnapshot(group, delegation.sessionId);
    const markUnknown = async (): Promise<"unknown"> => {
      await this.repo.updateDelegation(
        delegation.delegationId,
        {
          expectedStatuses: ["accepted"],
          withdrawState: "unknown",
          resumeAfterPause: options.resumeAfterPause,
        },
        now,
      );
      return "unknown";
    };
    if (!first.ok) return markUnknown();
    const snapshot = first.snapshot;
    if (snapshot === null) {
      // 会话未运行/不存在：确认不在队列也不在执行，按 not_queued 撤回。
      await this.repo.updateDelegation(
        delegation.delegationId,
        {
          expectedStatuses: ["accepted"],
          status: "withdrawn",
          withdrawState: "not_queued",
          resumeAfterPause: options.resumeAfterPause,
          ...(options.stoppedBy ? { stoppedBy: options.stoppedBy } : {}),
          finishedAt: now,
        },
        now,
      );
      return "not_queued";
    }
    const queueItem = this.findQueueItem(snapshot, delegation.commandId);
    const activeWork = this.findActiveWork(snapshot, delegation.commandId);
    if (!queueItem) {
      if (activeWork) {
        // 仍在执行：保持 running，不设恢复标记（暂停不打断在途轮）。
        await this.repo.updateDelegation(
          delegation.delegationId,
          {
            expectedStatuses: ["accepted"],
            status: "running",
            withdrawState: "in_flight",
            resumeAfterPause: false,
            ...(activeWork.foregroundExecutionId
              ? { executionId: activeWork.foregroundExecutionId }
              : {}),
          },
          now,
        );
        return "in_flight";
      }
      await this.repo.updateDelegation(
        delegation.delegationId,
        {
          expectedStatuses: ["accepted"],
          status: "withdrawn",
          withdrawState: "withdrawn",
          resumeAfterPause: options.resumeAfterPause,
          ...(options.stoppedBy ? { stoppedBy: options.stoppedBy } : {}),
          finishedAt: now,
        },
        now,
      );
      return "withdrawn";
    }
    if (!queueItem.queueItemId) return markUnknown();
    const deleteOutcome = await this.sendDeleteQueueItem(
      group,
      delegation.sessionId,
      queueItem.queueItemId,
      snapshot.revision,
      snapshot.logEpoch,
    );
    if (deleteOutcome !== "accepted") return markUnknown();
    const reread = await this.readSnapshot(group, delegation.sessionId);
    if (!reread.ok) return markUnknown();
    if (this.findQueueItem(reread.snapshot, delegation.commandId)) return markUnknown();
    const activeAfter = this.findActiveWork(reread.snapshot, delegation.commandId);
    if (activeAfter) {
      await this.repo.updateDelegation(
        delegation.delegationId,
        {
          expectedStatuses: ["accepted"],
          status: "running",
          withdrawState: "in_flight",
          resumeAfterPause: false,
          ...(activeAfter.foregroundExecutionId
            ? { executionId: activeAfter.foregroundExecutionId }
            : {}),
        },
        now,
      );
      return "in_flight";
    }
    await this.repo.updateDelegation(
      delegation.delegationId,
      {
        expectedStatuses: ["accepted"],
        status: "withdrawn",
        withdrawState: "withdrawn",
        resumeAfterPause: options.resumeAfterPause,
        ...(options.stoppedBy ? { stoppedBy: options.stoppedBy } : {}),
        finishedAt: now,
      },
      now,
    );
    return "withdrawn";
  }

  /** 精确停止单条委派：按当前状态分流，匹配不到执行轮绝不发 stop。 */
  private async stopOne(
    group: CoordinationGroupRow,
    delegation: CoordinationDelegationRow,
    stoppedBy: DelegationStoppedBy,
  ): Promise<string> {
    const now = this.now();
    if (isDelegationTerminal(delegation.status)) return delegation.status;
    if (delegation.status === "pending") {
      const updated = await this.repo.updateDelegation(
        delegation.delegationId,
        {
          expectedStatuses: ["pending"],
          status: "cancelled",
          stoppedBy,
          finishedAt: now,
        },
        now,
      );
      return updated.row?.status ?? delegation.status;
    }
    if (delegation.status === "stopping") return "stopping";
    if (delegation.status === "accepted") {
      const first = await this.readSnapshot(group, delegation.sessionId);
      if (!first.ok) {
        await this.repo.updateDelegation(
          delegation.delegationId,
          {
            expectedStatuses: ["accepted"],
            status: "stopping",
            withdrawState: "unknown",
            stoppedBy,
          },
          now,
        );
        return "stopping";
      }
      const snapshot = first.snapshot;
      if (snapshot === null) {
        await this.repo.updateDelegation(
          delegation.delegationId,
          {
            expectedStatuses: ["accepted"],
            status: "stopped",
            withdrawState: "not_queued",
            stoppedBy,
            finishedAt: now,
          },
          now,
        );
        return "stopped";
      }
      const queueItem = this.findQueueItem(snapshot, delegation.commandId);
      if (queueItem?.queueItemId) {
        const deleteOutcome = await this.sendDeleteQueueItem(
          group,
          delegation.sessionId,
          queueItem.queueItemId,
          snapshot.revision,
          snapshot.logEpoch,
        );
        if (deleteOutcome !== "accepted") {
          await this.repo.updateDelegation(
            delegation.delegationId,
            {
              expectedStatuses: ["accepted"],
              status: "stopping",
              withdrawState: "unknown",
              stoppedBy,
            },
            now,
          );
          return "stopping";
        }
        const reread = await this.readSnapshot(group, delegation.sessionId);
        if (!reread.ok || this.findQueueItem(reread.snapshot, delegation.commandId)) {
          await this.repo.updateDelegation(
            delegation.delegationId,
            {
              expectedStatuses: ["accepted"],
              status: "stopping",
              withdrawState: "unknown",
              stoppedBy,
            },
            now,
          );
          return "stopping";
        }
        const activeAfter = this.findActiveWork(reread.snapshot, delegation.commandId);
        if (activeAfter) {
          return this.stopRunningDelegation(group, delegation, activeAfter, stoppedBy);
        }
        await this.repo.updateDelegation(
          delegation.delegationId,
          {
            expectedStatuses: ["accepted"],
            status: "stopped",
            withdrawState: "withdrawn",
            stoppedBy,
            finishedAt: now,
          },
          now,
        );
        return "stopped";
      }
      const activeWork = this.findActiveWork(snapshot, delegation.commandId);
      if (activeWork) {
        return this.stopRunningDelegation(group, delegation, activeWork, stoppedBy);
      }
      await this.repo.updateDelegation(
        delegation.delegationId,
        {
          expectedStatuses: ["accepted"],
          status: "stopped",
          withdrawState: "not_queued",
          stoppedBy,
          finishedAt: now,
        },
        now,
      );
      return "stopped";
    }
    // running
    const read = await this.readSnapshot(group, delegation.sessionId);
    if (!read.ok) {
      await this.repo.updateDelegation(
        delegation.delegationId,
        {
          expectedStatuses: ["running"],
          status: "stopping",
          withdrawState: "unknown",
          stoppedBy,
        },
        now,
      );
      return "stopping";
    }
    const activeWork = this.findActiveWork(read.snapshot, delegation.commandId);
    return this.stopRunningDelegation(group, delegation, activeWork, stoppedBy);
  }

  private async stopRunningDelegation(
    group: CoordinationGroupRow,
    delegation: CoordinationDelegationRow,
    activeWork: { sourceCommandId?: string; foregroundExecutionId?: string } | undefined,
    stoppedBy: DelegationStoppedBy,
  ): Promise<string> {
    const now = this.now();
    const executionId = activeWork?.foregroundExecutionId;
    if (!executionId) {
      // 无匹配或匹配不到执行 id：不发 stop，避免误停新轮。
      await this.repo.updateDelegation(
        delegation.delegationId,
        {
          expectedStatuses: ["accepted", "running"],
          status: "stopped",
          stopState: "not_matched",
          ...(delegation.status === "accepted" ? { withdrawState: "not_queued" } : {}),
          stoppedBy,
          finishedAt: now,
        },
        now,
      );
      return "stopped";
    }
    const outcome = await this.sendStop(group, delegation.sessionId, executionId);
    if (outcome === "accepted") {
      await this.repo.updateDelegation(
        delegation.delegationId,
        {
          expectedStatuses: ["accepted", "running"],
          status: "stopping",
          stopState: "requested",
          executionId,
          stoppedBy,
        },
        now,
      );
      return "stopping";
    }
    if (outcome === "rejected") {
      // CLI 拒绝（如 guard.stopTargetChanged）：说明目标轮已变，按 not_matched 收口，不误杀新轮。
      await this.repo.updateDelegation(
        delegation.delegationId,
        {
          expectedStatuses: ["accepted", "running"],
          status: "stopped",
          stopState: "not_matched",
          stoppedBy,
          finishedAt: now,
        },
        now,
      );
      return "stopped";
    }
    await this.repo.updateDelegation(
      delegation.delegationId,
      {
        expectedStatuses: ["accepted", "running"],
        status: "stopping",
        stopState: "requested",
        executionId,
        stoppedBy,
      },
      now,
    );
    return "stopping";
  }

  /**
   * 停止入口（人类 stopGroupWork / 组长 CoordStopMember）：
   * 支持按 delegationId 或 sessionId 限定；组长只能停 leader_session_id 等于自己且当前授权有效的委派。
   */
  async stopDelegations(input: {
    group: CoordinationGroupRow;
    delegationId?: string;
    sessionId?: string;
    leaderSessionId?: string;
    stoppedBy: DelegationStoppedBy;
  }): Promise<DelegationStopResult[]> {
    const { group } = input;
    if (input.leaderSessionId !== undefined) {
      if (group.leaderSessionId !== input.leaderSessionId) {
        throw new CoordinationError("forbidden", "调用会话不是本桌当前组长");
      }
    }
    if (input.delegationId) {
      const row = await this.repo.getDelegation(input.delegationId);
      if (!row || row.groupId !== group.groupId) {
        throw new CoordinationError("not_found", "委派不存在或不属于本桌");
      }
      if (input.sessionId && row.sessionId !== input.sessionId) {
        throw new CoordinationError("not_found", "委派不属于指定成员");
      }
      if (input.leaderSessionId !== undefined) {
        if (row.leaderSessionId !== input.leaderSessionId) {
          throw new CoordinationError("forbidden", "组长只能停止自己名下派发的委派");
        }
        if (row.authVersion !== group.authVersion) {
          throw new CoordinationError("conflict", "该委派属于旧授权版本，不能再停止");
        }
      }
      if (isDelegationTerminal(row.status)) {
        return [{ delegationId: row.delegationId, status: row.status }];
      }
      const status = await this.stopOne(group, row, input.stoppedBy);
      return [{ delegationId: row.delegationId, status }];
    }
    const rows = input.sessionId
      ? await this.repo.listDelegationsBySession(group.groupId, input.sessionId)
      : await this.repo.listDelegations(group.groupId);
    const targets = rows.filter((row) => {
      if (!isDelegationActive(row.status)) return false;
      if (input.leaderSessionId !== undefined) {
        return (
          row.leaderSessionId === input.leaderSessionId && row.authVersion === group.authVersion
        );
      }
      return true;
    });
    const results: DelegationStopResult[] = [];
    for (const row of targets) {
      results.push({
        delegationId: row.delegationId,
        status: await this.stopOne(group, row, input.stoppedBy),
      });
    }
    return results;
  }

  /**
   * 撤权批量处理：换统筹/移出/停用/结束/策略收紧时调用。
   * stopRunning=false 仅撤回未执行（pending/accepted）；true 同时停止在途 running/stopping。
   */
  async revokeGroupDelegations(input: {
    group: CoordinationGroupRow;
    stoppedBy: DelegationStoppedBy;
    stopRunning: boolean;
    sessionId?: string;
    leaderSessionId?: string;
  }): Promise<DelegationStopResult[]> {
    const rows = input.sessionId
      ? await this.repo.listDelegationsBySession(input.group.groupId, input.sessionId)
      : await this.repo.listDelegations(input.group.groupId);
    const targets = rows.filter((row) => {
      if (!isDelegationActive(row.status)) return false;
      if (input.leaderSessionId !== undefined && row.leaderSessionId !== input.leaderSessionId) {
        return false;
      }
      return true;
    });
    const results: DelegationStopResult[] = [];
    for (const row of targets) {
      if (row.status === "pending") {
        results.push({
          delegationId: row.delegationId,
          status: await this.stopOne(input.group, row, input.stoppedBy),
        });
        continue;
      }
      if (row.status === "accepted" && !input.stopRunning) {
        await this.withdrawAccepted(input.group, row, {
          resumeAfterPause: false,
          stoppedBy: input.stoppedBy,
        });
        const latest = (await this.repo.getDelegation(row.delegationId)) ?? row;
        results.push({ delegationId: row.delegationId, status: latest.status });
        continue;
      }
      if (row.status === "running" || row.status === "stopping" || row.status === "accepted") {
        if (!input.stopRunning) continue;
        results.push({
          delegationId: row.delegationId,
          status: await this.stopOne(input.group, row, input.stoppedBy),
        });
      }
    }
    return results;
  }

  /** 暂停：对 accepted 的非建员委派逐个尝试撤回，确认撤回的置 resume_after_pause=1。 */
  async pauseGroupWork(group: CoordinationGroupRow): Promise<void> {
    const rows = await this.repo.listDelegations(group.groupId);
    for (const row of rows) {
      if (row.status !== "accepted" || row.kind === "create") continue;
      await this.withdrawAccepted(group, row, { resumeAfterPause: true });
    }
  }

  /** 恢复前核对：所有 resume_after_pause=1 的委派撤回已确认（或已终态）；任一 unknown/in_flight 拒绝恢复。 */
  async checkResumable(
    group: CoordinationGroupRow,
  ): Promise<{ ok: true } | { ok: false; delegationId: string }> {
    const rows = await this.repo.listDelegations(group.groupId);
    for (const row of rows) {
      const terminal = isDelegationTerminal(row.status);
      if (row.resumeAfterPause) {
        if (row.withdrawState === "withdrawn" || row.withdrawState === "not_queued") continue;
        if (terminal) continue;
        return { ok: false, delegationId: row.delegationId };
      }
      // 未确认（unknown）或仍在执行（in_flight）的非终态委派同样阻止恢复。
      if (!terminal && (row.withdrawState === "unknown" || row.withdrawState === "in_flight")) {
        return { ok: false, delegationId: row.delegationId };
      }
    }
    return { ok: true };
  }

  /** 恢复：逐条 attempt+1、新 commandId、清标记后重新派发（配额重新预扣）。 */
  async redispatchAfterResume(
    group: CoordinationGroupRow,
    dispatch: (
      group: CoordinationGroupRow,
      delegation: CoordinationDelegationRow,
    ) => Promise<unknown>,
  ): Promise<void> {
    const rows = await this.repo.listDelegations(group.groupId);
    const now = this.now();
    for (const row of rows) {
      if (!row.resumeAfterPause) continue;
      const freshGroup = await this.repo.getGroup(group.groupId);
      if (
        !freshGroup ||
        !freshGroup.enabled ||
        freshGroup.status !== "active" ||
        freshGroup.mode === "advisory" ||
        freshGroup.pausedAt !== null
      ) {
        continue;
      }
      const member = await this.repo.getMember(freshGroup.groupId, row.sessionId);
      const revoked =
        row.authVersion !== freshGroup.authVersion ||
        !member ||
        !member.enabled ||
        member.state !== "active" ||
        member.controlMode !== "auto" ||
        row.memberAuthVersion !== member.memberAuthVersion;
      if (revoked) {
        // 暂停期间授权已变更：旧委派不复活，清标记并记为取消。
        await this.repo.updateDelegation(
          row.delegationId,
          {
            expectedStatuses: [row.status],
            status: "cancelled",
            resumeAfterPause: false,
            errorJson: errorJsonOf({
              code: "revoked",
              message: "暂停期间授权已变更，旧委派不再恢复",
            }),
            finishedAt: now,
          },
          now,
        );
        continue;
      }
      const nextAttempt = row.attempt + 1;
      const nextCommandId = delegationCommandId(row.delegationId, nextAttempt);
      const reset = await this.repo.updateDelegation(
        row.delegationId,
        {
          expectedStatuses: [row.status],
          status: "pending",
          attempt: nextAttempt,
          commandId: nextCommandId,
          withdrawState: null,
          resumeAfterPause: false,
          errorJson: null,
          acceptedAt: null,
          startedAt: null,
          deliveredAt: null,
          finishedAt: null,
          executionId: null,
          authVersion: freshGroup.authVersion,
          memberAuthVersion: member.memberAuthVersion,
        },
        now,
      );
      if (!reset.updated || !reset.row) continue;
      await dispatch(freshGroup, reset.row);
    }
  }
}
