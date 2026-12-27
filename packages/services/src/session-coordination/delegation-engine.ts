import {
  COORDINATION_CLIENT_ID,
  type CoordBridgeDelegationCheckInput,
  type CoordBridgeDelegationCheckOutput,
  type CoordCreateMemberOutput,
  type CoordDelegateOutput,
  type CoordinationDelegationStatus,
} from "@zcode/shared";
import { createHostCommandEnvelope } from "#src/zcode-agent/zcodeV4HostCommand.js";
import {
  CoordinationDelegationControl,
  type DelegationStopResult,
} from "#src/session-coordination/delegation-control.js";
import {
  createMemberCommandId,
  createMemberDelegationId,
  createMemberSessionId,
  delegationCommandId,
  delegationIdFromCall,
  DELEGATION_FAILURE_STATUSES,
  isDelegationActive,
  isDelegationTerminal,
  parseDelegationError,
  parseDependsOn,
  type CoordinationDelegationAgentPort,
  type CoordinationDelegationLogger,
  type CoordinationRuntimeSnapshotLike,
  type DelegationErrorPayload,
} from "#src/session-coordination/delegation-contracts.js";
import { evaluateDelegationGuard } from "#src/session-coordination/delegation-guard.js";

import type { CoordinationDeliveryEngine } from "#src/session-coordination/delivery.js";
import { CoordinationError } from "#src/session-coordination/errors.js";
import type {
  CoordinationDelegationRow,
  CoordinationGroupRow,
  CoordinationRepo,
  DelegationStoppedBy,
} from "#src/session-coordination/repo.js";

const NON_TERMINAL_STATUSES: CoordinationDelegationStatus[] = [
  "pending",
  "accepted",
  "running",
  "stopping",
];

type AckLike = { status?: string; reasonCode?: string; message?: string };

export type { DelegationStopResult };

export interface CoordinationDelegationEngineOptions {
  repo: CoordinationRepo;
  /** 派发普通委派复用 delivery 的配额预扣与冷却；缺省时派发返回 unavailable（仅限清理场景）。 */
  delivery?: CoordinationDeliveryEngine;
  agent?: CoordinationDelegationAgentPort;
  /** 读取成员会话运行快照（control.activeWorks / queue.items）；读取失败抛错，未运行/不存在返回 null。 */
  readSnapshot?: (
    group: CoordinationGroupRow,
    sessionId: string,
  ) => Promise<CoordinationRuntimeSnapshotLike | null>;
  /** 首轮索引可见性检查：用于建员后当场判定 active，runtime tick 另走 ownership 资格校验。 */
  isSessionIndexed?: (group: CoordinationGroupRow, sessionId: string) => Promise<boolean>;
  /** C 阶段：判断当前组是否具备隔离写入能力；code 委派在没有隔离时拒绝。 */
  isExecutionAvailable?: (group: CoordinationGroupRow) => Promise<boolean>;
  logger?: CoordinationDelegationLogger;
  now?: () => number;
}

export interface CreateMemberInput {
  group: CoordinationGroupRow;
  leaderSessionId: string;
  operationId: string;
  brief: string;
  title?: string;
  batchLabel?: string;
  modelSelection?: unknown;
  mode?: string;
}

export interface DelegateInput {
  group: CoordinationGroupRow;
  leaderSessionId: string;
  sessionId: string;
  task: string;
  kind?: "assign" | "followup" | "retry";
  dependsOn?: string[];
  requirement?: { kind: "code" | "research" | "review"; summary?: string };
  batchLabel?: string;
  idempotencyKey: string;
}

function errorJsonOf(payload: DelegationErrorPayload): string {
  return JSON.stringify(payload);
}

function delegateStatusOf(row: CoordinationDelegationRow): CoordDelegateOutput["status"] {
  switch (row.status) {
    case "accepted":
    case "running":
    case "stopping":
    case "delivered":
      return "sent";
    case "pending":
    case "blocked":
      return "pending";
    case "failed": {
      const error = parseDelegationError(row.errorJson);
      return error?.code === "rate_limited" || error?.status === "rate_limited"
        ? "rate_limited"
        : "unavailable";
    }
    default:
      return "unavailable";
  }
}

/**
 * B 阶段委派引擎：建员、委派、依赖推进、暂停撤回/恢复重派、精确停止与终态收口。
 * 所有状态迁移都通过 CoordinationRepo 的条件更新（expectedStatuses）落地，避免迟到/重复事件覆盖终态。
 */
export class CoordinationDelegationEngine {
  private readonly now: () => number;
  private readonly control: CoordinationDelegationControl;

  constructor(private readonly options: CoordinationDelegationEngineOptions) {
    this.now = options.now ?? (() => Date.now());
    this.control = new CoordinationDelegationControl({
      repo: options.repo,
      ...(options.agent ? { agent: options.agent } : {}),
      ...(options.readSnapshot ? { readSnapshot: options.readSnapshot } : {}),
      ...(options.logger ? { logger: options.logger } : {}),
      now: this.now,
    });
  }

  private get repo(): CoordinationRepo {
    return this.options.repo;
  }

  // ── 建员（CoordCreateMember） ──

  async createMember(input: CreateMemberInput): Promise<CoordCreateMemberOutput> {
    const { group } = input;
    if (group.leaderSessionId !== input.leaderSessionId) {
      throw new CoordinationError("forbidden", "调用会话不是本桌当前组长");
    }
    if (group.status !== "active" || !group.enabled) {
      throw new CoordinationError("disabled", "圆桌已结束或已停用，不能新建成员");
    }
    if (group.mode === "advisory") {
      throw new CoordinationError("forbidden", "当前圆桌仅提供建议（A 阶段），不能新建成员");
    }
    if (group.pausedAt !== null) {
      throw new CoordinationError("conflict", "圆桌已暂停调度，不能新建成员");
    }
    const operationId = input.operationId;
    const sessionId = createMemberSessionId(operationId);
    const delegationId = createMemberDelegationId(operationId);
    const commandId = createMemberCommandId(operationId);
    const reserved = await this.repo.reserveLeaderMemberAndDelegation({
      groupId: group.groupId,
      sessionId,
      leaderSessionId: input.leaderSessionId,
      delegationId,
      commandId,
      idempotencyKey: `create:${operationId}`,
      // 完整 brief 落库用于同编号同载荷重试；公开视图再截断成 preview。
      contentPreview: input.brief,
      ...(input.batchLabel ? { batchLabel: input.batchLabel } : {}),
      now: this.now(),
    });
    const { member, delegation } = reserved;
    if (delegation.status === "pending" || delegation.status === "failed") {
      await this.sendCreateSession(input, delegation, sessionId);
    } else if (!isDelegationActive(delegation.status) && delegation.status !== "delivered") {
      throw new CoordinationError(
        "conflict",
        "该建员委派已终止（撤回/停止/中断），请更换操作编号后重试",
      );
    }
    let currentMember = (await this.repo.getMember(group.groupId, sessionId)) ?? member;
    if (currentMember.state === "reserved" && this.options.isSessionIndexed) {
      try {
        if (await this.options.isSessionIndexed(group, sessionId)) {
          currentMember =
            (await this.repo.activateReservedMember(group.groupId, sessionId, this.now())) ??
            currentMember;
        }
      } catch (error) {
        this.options.logger?.debug?.("统筹：检查预留成员索引可见性失败", error);
      }
    }
    const latestDelegation = (await this.repo.getDelegation(delegationId)) ?? delegation;
    return {
      sessionId,
      state: currentMember.state,
      delegationId,
      commandId: latestDelegation.commandId,
      ...(input.title ? { title: input.title } : {}),
    };
  }

  private async sendCreateSession(
    input: CreateMemberInput,
    delegation: CoordinationDelegationRow,
    sessionId: string,
  ): Promise<void> {
    const { group } = input;
    if (!this.options.agent) {
      throw new CoordinationError("unavailable", "当前 Host 不支持自动创建成员会话");
    }
    const modelSelection =
      input.modelSelection && typeof input.modelSelection === "object"
        ? (input.modelSelection as Record<string, unknown>)
        : undefined;
    const envelope = createHostCommandEnvelope({
      type: "createSession",
      sessionId: null,
      commandId: delegation.commandId,
      clientId: COORDINATION_CLIENT_ID,
      payload: {
        sessionId,
        workspaceId: group.workspaceIdentity?.trim() || group.workspacePath,
        firstInput: {
          text: input.brief,
          source: { kind: "session", sessionId: input.leaderSessionId },
        },
        ...(modelSelection || input.mode
          ? {
              config: {
                ...(modelSelection ? { modelSelection } : {}),
                ...(input.mode ? { mode: input.mode } : {}),
              },
            }
          : {}),
      } as never,
    });
    const now = this.now();
    let ack: AckLike | undefined;
    try {
      ack = await this.options.agent.sendConversationCommandV4({
        workspacePath: group.workspacePath,
        ...(group.workspaceIdentity ? { workspaceIdentity: group.workspaceIdentity } : {}),
        envelope,
      });
    } catch (error) {
      // 回执丢失/超时：保留 pending 委派与预留成员，同 operationId 重试复用同 sessionId/commandId/载荷。
      this.options.logger?.warn?.("统筹：创建成员会话回执丢失或超时", error);
      throw new CoordinationError("unavailable", "创建成员会话回执丢失或超时，请按原操作编号重试");
    }
    if (ack?.status === "accepted" || ack?.status === "duplicate") {
      await this.repo.updateDelegation(
        delegation.delegationId,
        {
          expectedStatuses: ["pending", "failed"],
          status: "accepted",
          acceptedAt: now,
          errorJson: null,
          finishedAt: null,
          stoppedBy: null,
          withdrawState: null,
          stopState: null,
        },
        now,
      );
      return;
    }
    const reason = ack?.reasonCode?.trim() || (ack?.status ? `status_${ack.status}` : "rejected");
    await this.repo.updateDelegation(
      delegation.delegationId,
      {
        expectedStatuses: ["pending", "failed"],
        status: "failed",
        errorJson: errorJsonOf({ code: "create_rejected", message: reason }),
        finishedAt: now,
      },
      now,
    );
    throw new CoordinationError(
      "unavailable",
      `创建成员会话未被接受（${reason}），预留成员保留，可按原操作编号重试`,
    );
  }

  // ── 委派（CoordDelegate / CoordSendMember / CoordRetryMember） ──

  async delegate(input: DelegateInput): Promise<CoordDelegateOutput> {
    const { group } = input;
    const existing = await this.repo.getDelegationByIdempotencyKey(
      group.groupId,
      input.idempotencyKey,
    );
    if (existing) return this.delegateOutputFromRow(existing);

    if (group.leaderSessionId !== input.leaderSessionId) {
      throw new CoordinationError("forbidden", "调用会话不是本桌当前组长");
    }
    if (group.status !== "active" || !group.enabled) {
      throw new CoordinationError("disabled", "圆桌已结束或已停用，不能派发委派");
    }
    if (group.mode === "advisory") {
      throw new CoordinationError("forbidden", "当前圆桌仅提供建议（A 阶段），不能派发委派");
    }
    if (group.pausedAt !== null) {
      throw new CoordinationError("conflict", "圆桌已暂停调度，不能派发委派");
    }
    // C 阶段：明确要求代码写入的委派必须有隔离执行能力，否则只能协调不能写入。
    if (input.requirement?.kind === "code") {
      const executionAvailable = this.options.isExecutionAvailable
        ? await this.options.isExecutionAvailable(group)
        : false;
      if (!executionAvailable) {
        throw new CoordinationError("unavailable", "当前环境不能隔离写入，不能派发代码写入委派");
      }
    }
    if (input.sessionId === group.leaderSessionId) {
      throw new CoordinationError("forbidden", "不能给组长自己派发委派");
    }
    const member = await this.repo.getMember(group.groupId, input.sessionId);
    if (!member) throw new CoordinationError("not_found", "目标会话不是本组成员");
    if (!member.enabled) throw new CoordinationError("conflict", "目标组员已停用");
    if (member.state !== "active") {
      throw new CoordinationError("conflict", "目标组员仍在准备中（reserved），暂不能派发委派");
    }
    if (member.controlMode !== "auto") {
      throw new CoordinationError("conflict", "目标组员已被人类接管，不能派发委派");
    }
    const dependsOn = [...new Set(input.dependsOn ?? [])];
    const allRows = await this.repo.listDelegations(group.groupId);
    const byId = new Map(allRows.map((row) => [row.delegationId, row]));
    const delegationId = delegationIdFromCall(group.groupId, input.idempotencyKey);
    for (const depId of dependsOn) {
      const dep = byId.get(depId);
      if (!dep) {
        throw new CoordinationError("invalid_input", "依赖的委派不存在或不属于本桌");
      }
      if (depId === delegationId) {
        throw new CoordinationError("conflict", "委派不能依赖自己");
      }
    }
    if (dependsOn.length > 0 && this.hasDependencyCycle(byId, dependsOn)) {
      throw new CoordinationError("conflict", "委派依赖成环，请调整 dependsOn");
    }
    const commandId = delegationCommandId(delegationId, 1);
    const created = await this.repo.createDelegation({
      delegationId,
      groupId: group.groupId,
      sessionId: input.sessionId,
      leaderSessionId: input.leaderSessionId,
      kind: input.kind ?? "assign",
      commandId,
      idempotencyKey: input.idempotencyKey,
      // 完整正文落库：依赖推进与恢复重派必须复用原文。
      contentPreview: input.task,
      ...(input.requirement ? { requirementJson: JSON.stringify(input.requirement) } : {}),
      ...(dependsOn.length > 0 ? { dependsOnJson: JSON.stringify(dependsOn) } : {}),
      ...(input.batchLabel ? { batchLabel: input.batchLabel } : {}),
      now: this.now(),
    });
    let row = created.row;
    if (dependsOn.length === 0) {
      await this.dispatchPendingDelegation(group, row);
      row = (await this.repo.getDelegation(row.delegationId)) ?? row;
    } else {
      await this.advanceDependencies(group);
      row = (await this.repo.getDelegation(row.delegationId)) ?? row;
    }
    return this.delegateOutputFromRow(row);
  }

  private delegateOutputFromRow(row: CoordinationDelegationRow): CoordDelegateOutput {
    return {
      delegationId: row.delegationId,
      status: delegateStatusOf(row),
      attempt: row.attempt,
      commandId: row.commandId,
    };
  }

  /** 检查已有依赖链中是否存在环（新建委派尚无入边，环只可能来自既有数据或自依赖）。 */
  private hasDependencyCycle(
    byId: Map<string, CoordinationDelegationRow>,
    dependsOn: string[],
  ): boolean {
    const visiting = new Set<string>();
    const visited = new Set<string>();
    const visit = (id: string): boolean => {
      if (visiting.has(id)) return true;
      if (visited.has(id)) return false;
      const row = byId.get(id);
      if (!row) return false;
      visiting.add(id);
      for (const next of parseDependsOn(row)) {
        if (visit(next)) return true;
      }
      visiting.delete(id);
      visited.add(id);
      return false;
    };
    for (const depId of dependsOn) {
      if (visit(depId)) return true;
    }
    return false;
  }

  // ── 派发与依赖推进 ──

  /**
   * 把 pending 委派派发一次：走 delivery 配额预扣 + 冷却。
   * 状态先按 pending 条件发送，成功才迁 accepted，失败迁 failed；重复 tick 不会重复派发。
   */
  async dispatchPendingDelegation(
    group: CoordinationGroupRow,
    delegation: CoordinationDelegationRow,
  ): Promise<"sent" | "rate_limited" | "unavailable" | "cancelled" | "skipped"> {
    const now = this.now();
    const freshGroup = await this.repo.getGroup(group.groupId);
    if (
      !freshGroup ||
      !freshGroup.enabled ||
      freshGroup.status !== "active" ||
      freshGroup.mode === "advisory" ||
      freshGroup.pausedAt !== null
    ) {
      return "skipped";
    }
    const member = await this.repo.getMember(freshGroup.groupId, delegation.sessionId);
    const revoked =
      delegation.authVersion !== freshGroup.authVersion ||
      !member ||
      !member.enabled ||
      member.state !== "active" ||
      member.controlMode !== "auto" ||
      delegation.memberAuthVersion !== member.memberAuthVersion;
    if (revoked) {
      await this.repo.updateDelegation(
        delegation.delegationId,
        {
          expectedStatuses: ["pending"],
          status: "cancelled",
          errorJson: errorJsonOf({
            code: "revoked",
            message: "授权版本或成员状态已变更，取消派发",
          }),
          finishedAt: now,
        },
        now,
      );
      return "cancelled";
    }
    if (!this.options.delivery) {
      await this.repo.updateDelegation(
        delegation.delegationId,
        {
          expectedStatuses: ["pending"],
          status: "failed",
          errorJson: errorJsonOf({ code: "unavailable", message: "委派投递引擎不可用" }),
          finishedAt: now,
        },
        now,
      );
      return "unavailable";
    }
    const result = await this.options.delivery.sendToMemberWithQuota({
      group: freshGroup,
      sessionId: delegation.sessionId,
      content: delegation.contentPreview,
      delivery: "queue",
      commandId: delegation.commandId,
      source: { kind: "session", sessionId: delegation.leaderSessionId },
      now,
    });
    if (result.status === "sent") {
      await this.repo.updateDelegation(
        delegation.delegationId,
        {
          expectedStatuses: ["pending"],
          status: "accepted",
          acceptedAt: now,
          errorJson: null,
        },
        now,
      );
      return "sent";
    }
    await this.repo.updateDelegation(
      delegation.delegationId,
      {
        expectedStatuses: ["pending"],
        status: "failed",
        errorJson: errorJsonOf({
          code: result.status,
          message: result.status === "rate_limited" ? "成员发送配额或冷却受限" : "成员投递不可用",
        }),
        finishedAt: now,
      },
      now,
    );
    return result.status;
  }

  /**
   * 依赖推进：所有依赖 delivered 且组 active/enabled/未暂停且版本未变 → 派发一次；
   * 任一依赖失败/终止 → blocked；否则保持 pending。重复调用幂等。
   */
  async advanceDependencies(group: CoordinationGroupRow): Promise<void> {
    const freshGroup = await this.repo.getGroup(group.groupId);
    if (
      !freshGroup ||
      !freshGroup.enabled ||
      freshGroup.status !== "active" ||
      freshGroup.mode === "advisory" ||
      freshGroup.pausedAt !== null
    ) {
      return;
    }
    for (let pass = 0; pass < 8; pass += 1) {
      const rows = await this.repo.listDelegations(freshGroup.groupId);
      const byId = new Map(rows.map((row) => [row.delegationId, row]));
      let changed = false;
      for (const row of rows) {
        if (row.status !== "pending") continue;
        const deps = parseDependsOn(row);
        const depRows = deps.map((depId) => byId.get(depId) ?? null);
        const now = this.now();
        if (depRows.some((dep) => dep === null)) {
          const updated = await this.repo.updateDelegation(
            row.delegationId,
            {
              expectedStatuses: ["pending"],
              status: "blocked",
              errorJson: errorJsonOf({ code: "dependency_missing", message: "依赖委派不存在" }),
              finishedAt: now,
            },
            now,
          );
          if (updated.updated) changed = true;
          continue;
        }
        const resolved = depRows as CoordinationDelegationRow[];
        if (resolved.some((dep) => DELEGATION_FAILURE_STATUSES.has(dep.status))) {
          const failedDep = resolved.find((dep) => DELEGATION_FAILURE_STATUSES.has(dep.status))!;
          const updated = await this.repo.updateDelegation(
            row.delegationId,
            {
              expectedStatuses: ["pending"],
              status: "blocked",
              errorJson: errorJsonOf({
                code: "dependency_failed",
                message: `依赖委派 ${failedDep.delegationId} 未交付（${failedDep.status}）`,
              }),
              finishedAt: now,
            },
            now,
          );
          if (updated.updated) changed = true;
          continue;
        }
        if (resolved.every((dep) => dep.status === "delivered")) {
          const outcome = await this.dispatchPendingDelegation(freshGroup, row);
          if (outcome !== "skipped") changed = true;
        }
      }
      if (!changed) break;
    }
  }

  // ── 暂停/恢复与精确停止（实现在 delegation-control.ts） ──

  async stopDelegations(input: {
    group: CoordinationGroupRow;
    delegationId?: string;
    sessionId?: string;
    leaderSessionId?: string;
    stoppedBy: DelegationStoppedBy;
  }): Promise<DelegationStopResult[]> {
    return this.control.stopDelegations(input);
  }

  async revokeGroupDelegations(input: {
    group: CoordinationGroupRow;
    stoppedBy: DelegationStoppedBy;
    stopRunning: boolean;
    sessionId?: string;
    leaderSessionId?: string;
  }): Promise<DelegationStopResult[]> {
    return this.control.revokeGroupDelegations(input);
  }

  async pauseGroupWork(group: CoordinationGroupRow): Promise<void> {
    await this.control.pauseGroupWork(group);
  }

  async checkResumable(
    group: CoordinationGroupRow,
  ): Promise<{ ok: true } | { ok: false; delegationId: string }> {
    return this.control.checkResumable(group);
  }

  async redispatchAfterResume(group: CoordinationGroupRow): Promise<void> {
    await this.control.redispatchAfterResume(group, (freshGroup, delegation) =>
      this.dispatchPendingDelegation(freshGroup, delegation),
    );
  }

  // ── 真实轮次推进与终态 ──

  /** accepted → running：必须用 readSession 快照 control.activeWorks.sourceCommandId === commandId 确认。 */
  async confirmRunning(
    group: CoordinationGroupRow,
    delegation: CoordinationDelegationRow,
  ): Promise<boolean> {
    if (delegation.status !== "accepted") return false;
    const freshGroup = await this.repo.getGroup(group.groupId);
    if (!freshGroup || !freshGroup.enabled || freshGroup.status !== "active") return false;
    const member = await this.repo.getMember(freshGroup.groupId, delegation.sessionId);
    if (
      delegation.authVersion !== freshGroup.authVersion ||
      !member ||
      !member.enabled ||
      member.controlMode !== "auto" ||
      delegation.memberAuthVersion !== member.memberAuthVersion
    ) {
      return false;
    }
    const read = await this.control.readSnapshot(freshGroup, delegation.sessionId);
    if (!read.ok || !read.snapshot) return false;
    const activeWork = this.control.findActiveWork(read.snapshot, delegation.commandId);
    if (!activeWork) return false;
    const now = this.now();
    const updated = await this.repo.updateDelegation(
      delegation.delegationId,
      {
        expectedStatuses: ["accepted"],
        status: "running",
        startedAt: now,
        ...(activeWork.foregroundExecutionId
          ? { executionId: activeWork.foregroundExecutionId }
          : {}),
      },
      now,
    );
    return updated.updated;
  }

  /**
   * 摘要终态兜底：仅当快照 activeWorks 无该 commandId 且摘要终态发生在 started_at 之后，
   * 按 lastOutcome 映射 delivered/failed/interrupted（重启恢复用，不替代终态事件）。
   */
  async settleFromSummary(
    group: CoordinationGroupRow,
    delegation: CoordinationDelegationRow,
    summary: { phase?: string; lastOutcome?: string; lastActivityAt?: number },
  ): Promise<boolean> {
    if (delegation.status !== "accepted" && delegation.status !== "running") return false;
    const terminal =
      summary.phase === "completedSuccess" ||
      summary.phase === "completedInterrupted" ||
      summary.phase === "error";
    if (!terminal) return false;
    if (delegation.startedAt === null || delegation.startedAt === undefined) return false;
    if (summary.lastActivityAt === undefined || summary.lastActivityAt < delegation.startedAt) {
      return false;
    }
    const read = await this.control.readSnapshot(group, delegation.sessionId);
    if (!read.ok) return false;
    if (read.snapshot && this.control.findActiveWork(read.snapshot, delegation.commandId)) {
      return false;
    }
    const outcome =
      summary.lastOutcome === "error" || summary.phase === "error"
        ? "failed"
        : summary.lastOutcome === "interrupted" || summary.phase === "completedInterrupted"
          ? "interrupted"
          : "delivered";
    return this.applyTerminal(group, delegation, outcome, undefined);
  }

  /**
   * 任务终态事件：inputId === delegation.commandId 才生效；旧 inputId 不匹配任何委派时忽略。
   * stopped 需 stop_state 已请求/确认；版本不匹配的旧结果记为 interrupted。
   */
  async handleTerminalOutcome(input: {
    sessionId: string;
    inputId?: string;
    outcome: "succeeded" | "failed" | "stopped";
    error?: string;
  }): Promise<void> {
    if (!input.inputId) return;
    const delegation = await this.repo.getDelegationByCommandId(input.inputId);
    if (!delegation || delegation.sessionId !== input.sessionId) return;
    if (isDelegationTerminal(delegation.status)) return;
    const group = await this.repo.getGroup(delegation.groupId);
    if (!group) return;
    const applied = await this.applyTerminal(group, delegation, input.outcome, input.error);
    if (applied) await this.advanceDependencies(group);
  }

  private async applyTerminal(
    group: CoordinationGroupRow,
    delegation: CoordinationDelegationRow,
    outcome: "succeeded" | "failed" | "stopped" | "delivered" | "interrupted",
    errorText?: string,
  ): Promise<boolean> {
    const now = this.now();
    const freshGroup = (await this.repo.getGroup(group.groupId)) ?? group;
    const member = await this.repo.getMember(freshGroup.groupId, delegation.sessionId);
    const versionOk =
      freshGroup.enabled &&
      freshGroup.status === "active" &&
      delegation.authVersion === freshGroup.authVersion &&
      member !== null &&
      member.memberAuthVersion === delegation.memberAuthVersion &&
      member.controlMode === "auto";
    let patch: Parameters<CoordinationRepo["updateDelegation"]>[1];
    if (!versionOk) {
      patch = {
        expectedStatuses: NON_TERMINAL_STATUSES,
        status: "interrupted",
        errorJson: errorJsonOf({ code: "revoked", message: "成员授权已变更，旧结果不计入" }),
        finishedAt: now,
      };
    } else if (outcome === "succeeded" || outcome === "delivered") {
      patch = {
        expectedStatuses: NON_TERMINAL_STATUSES,
        status: "delivered",
        deliveredAt: now,
        finishedAt: now,
      };
    } else if (outcome === "failed") {
      patch = {
        expectedStatuses: NON_TERMINAL_STATUSES,
        status: "failed",
        errorJson: errorJsonOf({ code: "member_failed", message: errorText ?? "成员任务失败" }),
        finishedAt: now,
      };
    } else if (outcome === "interrupted") {
      patch = {
        expectedStatuses: NON_TERMINAL_STATUSES,
        status: "interrupted",
        errorJson: errorJsonOf({ code: "interrupted", message: "成员任务被中断" }),
        finishedAt: now,
      };
    } else {
      const stopRequested =
        delegation.stopState === "requested" ||
        delegation.stopState === "confirmed" ||
        delegation.status === "stopping";
      patch = stopRequested
        ? {
            expectedStatuses: NON_TERMINAL_STATUSES,
            status: "stopped",
            stopState: "confirmed",
            finishedAt: now,
          }
        : {
            expectedStatuses: NON_TERMINAL_STATUSES,
            status: "interrupted",
            errorJson: errorJsonOf({ code: "external_stop", message: "成员任务被外部停止" }),
            finishedAt: now,
          };
    }
    const updated = await this.repo.updateDelegation(delegation.delegationId, patch, now);
    return updated.updated;
  }

  // ── CLI 复核桥（bridgeDelegationCheck） ──

  async checkDelegation(
    input: CoordBridgeDelegationCheckInput,
  ): Promise<CoordBridgeDelegationCheckOutput> {
    return evaluateDelegationGuard(this.repo, input);
  }
}
