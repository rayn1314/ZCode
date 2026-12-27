import type {
  CoordAckRequestInput,
  CoordAckRequestOutput,
  CoordEscalateHumanInput,
  CoordEscalateHumanOutput,
  CoordGetOverviewOutput,
  CoordReadInboxInput,
  CoordReadInboxOutput,
  CoordReadMemberInput,
  CoordReadMemberOutput,
  CoordRetryMemberInput,
  CoordSendMemberInput,
  CoordSendMemberOutput,
  CoordUpdateMemberInput,
  CoordUpdateMemberOutput,
  CoordBridgeInboxDrainOutput,
  CoordBridgeInboxRestoreOutput,
  CoordBridgeResolveOutput,
  CoordinationInboxCard,
} from "@zcode/shared";
import { CoordinationError } from "#src/session-coordination/errors.js";
import {
  probeMemberWorktree,
  type CoordinationGitProbeResult,
} from "#src/session-coordination/git-probes.js";
import {
  memberSendCommandId,
  type CoordinationDeliveryEngine,
} from "#src/session-coordination/delivery.js";
import type { HumanEscalationNotifier } from "#src/session-coordination/escalation.js";
import type {
  CoordinationGroupRow,
  CoordinationMemberRow,
  CoordinationRepo,
} from "#src/session-coordination/repo.js";
import { inboxRowToCard } from "#src/session-coordination/delivery.js";

const CHARTER_SUMMARY =
  "专责组长协调组：程序过滤并聚合组员事件，只把离散事实通过知会/处置请求送来；组长通过 Coord* 按钮处理，不直接写代码。当前仅提供建议（A 阶段）：只能只读查看、回执与升级人类，不能向成员派发消息或修改成员状态。";
const AUTHORIZATION_SUMMARY =
  "组长禁止 Bash/写文件/原生跨会话工具，只读文件访问限本组登记工作区且不含凭证与 .git；越界授权只能 CoordEscalateHuman 请求人类。";

export interface CoordinationToolSummaryView {
  sessionId: string;
  phase?: string;
  lastOutcome?: string;
  lastActivityAt?: number;
  lastAssistantPreview?: string;
  pendingInteractionSummary?: { permissionCount: number; userInputCount: number };
}

export interface CoordinationToolServiceOptions {
  repo: CoordinationRepo;
  delivery: CoordinationDeliveryEngine;
  human: HumanEscalationNotifier;
  coordinationEnabled: () => boolean;
  getSummary?: (
    group: CoordinationGroupRow,
    sessionId: string,
  ) => CoordinationToolSummaryView | null | undefined;
  refreshSummary?: (
    group: CoordinationGroupRow,
    sessionId: string,
  ) => Promise<CoordinationToolSummaryView | null | undefined>;
  probeWorktree?: (worktreePath: string | null | undefined) => Promise<CoordinationGitProbeResult>;
  logger?: { warn?(message: string, data?: unknown): void };
  now?: () => number;
}

export interface CoordinationToolCallContext {
  group: CoordinationGroupRow;
  callerSessionId: string;
  callId: string;
}

function truncate(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`;
}

/** A 阶段 advisory 组只允许只读查看、回执与升级人类；写成员/派发消息一律拒绝。 */
function assertGroupNotAdvisory(group: CoordinationGroupRow, action: string): void {
  if (group.mode === "advisory") {
    throw new CoordinationError(
      "forbidden",
      `当前圆桌仅提供建议（A 阶段）：不能${action}，只能只读查看、回执与升级人类`,
    );
  }
}

function parsePending(raw: string | null):
  | {
      permissionCount: number;
      userInputCount: number;
      reason?: string;
    }
  | undefined {
  if (!raw) return undefined;
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    const permissionCount = Number(parsed.permissionCount ?? 0);
    const userInputCount = Number(parsed.userInputCount ?? 0);
    if (!Number.isFinite(permissionCount) && !Number.isFinite(userInputCount)) return undefined;
    return {
      permissionCount: Math.max(0, permissionCount || 0),
      userInputCount: Math.max(0, userInputCount || 0),
      ...(typeof parsed.reason === "string" && parsed.reason ? { reason: parsed.reason } : {}),
    };
  } catch {
    return undefined;
  }
}

function memberViewFromRow(
  row: CoordinationMemberRow,
  summary?: CoordinationToolSummaryView | null,
): {
  sessionId: string;
  batchLabel?: string;
  branchName?: string;
  worktreePath?: string;
  enabled: boolean;
  notifyOnComplete: boolean;
  phase?: string;
  lastOutcome?: string;
  lastActivityAt?: number;
  pendingInteractionSummary?: { permissionCount: number; userInputCount: number };
  activeWorkOrderCount: number;
  lastSeenAt?: number;
} {
  const pending = summary?.pendingInteractionSummary ?? parsePending(row.lastPendingSummaryJson);
  const phase = summary?.phase ?? row.lastPhase ?? undefined;
  const lastOutcome = summary?.lastOutcome ?? row.lastOutcome ?? undefined;
  return {
    sessionId: row.sessionId,
    ...(row.batchLabel ? { batchLabel: row.batchLabel } : {}),
    ...(row.branchName ? { branchName: row.branchName } : {}),
    ...(row.worktreePath ? { worktreePath: row.worktreePath } : {}),
    enabled: row.enabled,
    notifyOnComplete: row.notifyOnComplete,
    ...(phase ? { phase } : {}),
    ...(lastOutcome ? { lastOutcome } : {}),
    ...(summary?.lastActivityAt !== undefined ? { lastActivityAt: summary.lastActivityAt } : {}),
    ...(pending
      ? {
          pendingInteractionSummary: {
            permissionCount: pending.permissionCount,
            userInputCount: pending.userInputCount,
          },
        }
      : {}),
    activeWorkOrderCount: 0,
    ...(row.lastSeenAt !== null ? { lastSeenAt: row.lastSeenAt } : {}),
  };
}

export class CoordinationToolService {
  private readonly now: () => number;

  constructor(private readonly options: CoordinationToolServiceOptions) {
    this.now = options.now ?? (() => Date.now());
  }

  private async audit(
    ctx: CoordinationToolCallContext,
    toolName: string,
    args: unknown,
    rationale: string,
    resultCode: string,
    resultSummary: string,
  ): Promise<void> {
    await this.options.repo.insertDecision({
      groupId: ctx.group.groupId,
      actorKind: "leader",
      actorSessionId: ctx.callerSessionId,
      toolName,
      args,
      rationale,
      resultCode,
      resultSummary,
      createdAt: this.now(),
    });
  }

  async getOverview(ctx: CoordinationToolCallContext): Promise<CoordGetOverviewOutput> {
    const group = ctx.group;
    const [members, unreadInboxCount, leaderCounts, humanRequests, workOrders] = await Promise.all([
      this.options.repo.listMembers(group.groupId),
      this.options.repo.countUnreadInbox(group.groupId),
      this.options.repo.countRequests(group.groupId, "leader"),
      this.options.repo.listRequests({
        groupId: group.groupId,
        target: "human",
        status: "open",
        limit: 200,
      }),
      this.options.repo.listRecentWorkOrders(group.groupId, 10),
    ]);
    return {
      group: {
        groupId: group.groupId,
        title: group.title,
        leaderSessionId: group.leaderSessionId,
        enabled: group.enabled,
        workspacePath: group.workspacePath,
        ...(group.workspaceIdentity ? { workspaceIdentity: group.workspaceIdentity } : {}),
        advisoryOnly: group.mode === "advisory",
        charterSummary: CHARTER_SUMMARY,
        authorizationSummary: AUTHORIZATION_SUMMARY,
      },
      recipes: [],
      members: members.map((row) =>
        memberViewFromRow(row, this.options.getSummary?.(group, row.sessionId)),
      ),
      unreadInboxCount,
      openRequestCount: leaderCounts.open,
      deferredRequestCount: leaderCounts.deferred,
      openHumanRequestCount: humanRequests.length,
      resourceLocks: {},
      recentWorkOrders: workOrders.map((row) => ({
        workOrderId: row.workOrderId,
        kind: row.kind,
        title: row.title,
        status: row.status,
        createdAt: row.createdAt,
      })),
    };
  }

  async readInbox(
    ctx: CoordinationToolCallContext,
    input: CoordReadInboxInput,
  ): Promise<CoordReadInboxOutput> {
    const result = await this.options.repo.readInbox(ctx.group.groupId, {
      ...(input.cursor ? { cursor: input.cursor } : {}),
      ...(input.limit ? { limit: input.limit } : {}),
      now: this.now(),
    });
    const cards = result.cards.map(inboxRowToCard);
    return {
      cards,
      ...(result.nextCursor ? { nextCursor: result.nextCursor } : {}),
    };
  }

  async readMember(
    ctx: CoordinationToolCallContext,
    input: CoordReadMemberInput,
  ): Promise<CoordReadMemberOutput> {
    const member = await this.options.repo.getMember(ctx.group.groupId, input.sessionId);
    if (!member) throw new CoordinationError("not_found", "该会话不是本组成员");
    const summary = this.options.getSummary?.(ctx.group, input.sessionId);
    const pending = parsePending(member.lastPendingSummaryJson);
    const view = memberViewFromRow(member, summary);
    const probe = this.options.probeWorktree
      ? await this.options.probeWorktree(member.worktreePath)
      : await probeMemberWorktree({ worktreePath: member.worktreePath });
    const phase = summary?.phase ?? member.lastPhase ?? undefined;
    const lastOutcome = summary?.lastOutcome ?? member.lastOutcome ?? undefined;
    const lastError =
      lastOutcome === "error" || phase === "error"
        ? truncate(summary?.lastAssistantPreview ?? "", 500) || undefined
        : undefined;
    const output: CoordReadMemberOutput = {
      member: view,
      ...(phase ? { phase } : {}),
      ...(lastOutcome ? { lastOutcome } : {}),
      ...(summary?.lastActivityAt !== undefined ? { lastActivityAt: summary.lastActivityAt } : {}),
      ...(lastError ? { lastError } : {}),
      ...(pending
        ? {
            pending: {
              permissionCount: pending.permissionCount,
              userInputCount: pending.userInputCount,
              ...(pending.reason ? { reason: truncate(pending.reason, 200) } : {}),
            },
          }
        : {}),
      activeWorkOrders: [],
      ...(probe.git ? { git: probe.git } : {}),
      probeSkipped: probe.probeSkipped,
      logPointers: [],
    };
    return output;
  }

  async ackRequest(
    ctx: CoordinationToolCallContext,
    input: CoordAckRequestInput,
  ): Promise<CoordAckRequestOutput> {
    const result = await this.options.repo.ackLeaderRequests(
      ctx.group.groupId,
      input.items,
      this.now(),
    );
    const failed = result.results.filter((item) => item.status === "not_found");
    if (result.createdHumanRequests.length > 0) {
      await this.options.human.notifyCreated(ctx.group, result.createdHumanRequests);
    }
    await this.audit(
      ctx,
      "CoordAckRequest",
      { items: input.items },
      input.rationale,
      failed.length > 0 ? "partial" : "ok",
      `回执 ${result.results.length - failed.length}/${result.results.length} 条，产生人类升级单 ${result.createdHumanRequests.length} 条`,
    );
    return {
      results: result.results,
      escalations: result.createdHumanRequests.length,
    };
  }

  async sendMember(
    ctx: CoordinationToolCallContext,
    input: CoordSendMemberInput,
  ): Promise<CoordSendMemberOutput> {
    assertGroupNotAdvisory(ctx.group, "向成员派发消息");
    if (input.sessionId === ctx.group.leaderSessionId) {
      throw new CoordinationError("forbidden", "不能给组长自己发组员消息");
    }
    const member = await this.options.repo.getMember(ctx.group.groupId, input.sessionId);
    if (!member) throw new CoordinationError("not_found", "目标会话不是本组成员");
    if (!member.enabled) throw new CoordinationError("conflict", "目标组员已停用");
    const delivery = input.delivery ?? "queue";
    const commandId = memberSendCommandId(ctx.callId);
    const result = await this.options.delivery.sendToMemberWithQuota({
      group: ctx.group,
      sessionId: input.sessionId,
      content: input.content,
      delivery,
      commandId,
      now: this.now(),
    });
    await this.audit(
      ctx,
      "CoordSendMember",
      {
        sessionId: input.sessionId,
        delivery,
        contentPreview: truncate(input.content, 200),
      },
      input.rationale,
      result.status,
      `向 ${input.sessionId} 发消息：${result.status}`,
    );
    return result;
  }

  async retryMember(
    ctx: CoordinationToolCallContext,
    input: CoordRetryMemberInput,
  ): Promise<CoordSendMemberOutput> {
    assertGroupNotAdvisory(ctx.group, "向成员派发消息或触发恢复");
    if (input.sessionId === ctx.group.leaderSessionId) {
      throw new CoordinationError("forbidden", "不能对组长自己执行恢复");
    }
    const member = await this.options.repo.getMember(ctx.group.groupId, input.sessionId);
    if (!member) throw new CoordinationError("not_found", "目标会话不是本组成员");
    if (!member.enabled) throw new CoordinationError("conflict", "目标组员已停用");
    let summary = this.options.getSummary?.(ctx.group, input.sessionId);
    if (this.options.refreshSummary) {
      try {
        const refreshed = await this.options.refreshSummary(ctx.group, input.sessionId);
        if (refreshed) summary = refreshed;
      } catch (error) {
        this.options.logger?.warn?.("统筹：刷新摘要失败，沿用现有摘要", error);
      }
    }
    const pending =
      summary?.pendingInteractionSummary ?? parsePending(member.lastPendingSummaryJson);
    if ((pending?.permissionCount ?? 0) > 0) {
      throw new CoordinationError(
        "conflict",
        "目标组员正在等待人类批准权限，请先走人类升级/等待，不能盲发继续",
      );
    }
    const template = [
      "请先自查当前 git 状态、已落盘文件与上次中断点；不要重复已完成的写操作，确认现场后再继续未完成的工作。",
      input.instruction ? `补充指令：${input.instruction}` : "",
    ]
      .filter(Boolean)
      .join("\n");
    const commandId = memberSendCommandId(ctx.callId);
    const result = await this.options.delivery.sendToMemberWithQuota({
      group: ctx.group,
      sessionId: input.sessionId,
      content: template,
      delivery: "queue",
      commandId,
      now: this.now(),
    });
    await this.audit(
      ctx,
      "CoordRetryMember",
      { sessionId: input.sessionId, instruction: input.instruction },
      input.rationale,
      result.status,
      `恢复组员 ${input.sessionId}：${result.status}`,
    );
    return result;
  }

  async updateMember(
    ctx: CoordinationToolCallContext,
    input: CoordUpdateMemberInput,
  ): Promise<CoordUpdateMemberOutput> {
    assertGroupNotAdvisory(ctx.group, "修改成员状态");
    if (input.sessionId === ctx.group.leaderSessionId) {
      throw new CoordinationError("forbidden", "不能把组长改成组员元数据");
    }
    const member = await this.options.repo.updateMemberMetadata(
      ctx.group.groupId,
      input.sessionId,
      {
        ...(input.enabled !== undefined ? { enabled: input.enabled } : {}),
        ...(input.batchLabel !== undefined ? { batchLabel: input.batchLabel } : {}),
        ...(input.notifyOnComplete !== undefined
          ? { notifyOnComplete: input.notifyOnComplete }
          : {}),
      },
      this.now(),
    );
    await this.audit(
      ctx,
      "CoordUpdateMember",
      {
        sessionId: input.sessionId,
        enabled: input.enabled,
        batchLabel: input.batchLabel,
        notifyOnComplete: input.notifyOnComplete,
      },
      input.rationale,
      "ok",
      `更新组员 ${input.sessionId}`,
    );
    return {
      sessionId: member.sessionId,
      enabled: member.enabled,
      ...(member.batchLabel ? { batchLabel: member.batchLabel } : {}),
      notifyOnComplete: member.notifyOnComplete,
    };
  }

  async escalateHuman(
    ctx: CoordinationToolCallContext,
    input: CoordEscalateHumanInput,
  ): Promise<CoordEscalateHumanOutput> {
    const result = await this.options.human.escalateHuman({
      group: ctx.group,
      title: input.title,
      summary: input.summary,
      recommendation: input.recommendation,
      ...(input.urgent !== undefined ? { urgent: input.urgent } : {}),
      sessionId: ctx.callerSessionId,
      payload: { rationale: input.rationale },
    });
    await this.audit(
      ctx,
      "CoordEscalateHuman",
      { title: input.title, urgent: input.urgent === true },
      input.rationale,
      result.merged ? "merged" : "created",
      `人类升级单 ${result.row.requestId}${result.merged ? "（合并）" : ""}`,
    );
    return { requestId: result.row.requestId, merged: result.merged };
  }
}

export interface CoordinationBridgeHandlers {
  resolve(callerSessionId: string): Promise<CoordBridgeResolveOutput>;
  drainInbox(callerSessionId: string, limit: number): Promise<CoordBridgeInboxDrainOutput>;
  restoreInbox(
    callerSessionId: string,
    input: { groupId: string; inboxIds: string[] },
  ): Promise<CoordBridgeInboxRestoreOutput>;
}

export function createCoordinationBridgeHandlers(options: {
  repo: CoordinationRepo;
  coordinationEnabled: () => boolean;
  now?: () => number;
}): CoordinationBridgeHandlers {
  const now = options.now ?? (() => Date.now());
  return {
    async resolve(callerSessionId) {
      if (!options.coordinationEnabled()) return { enabled: false, isLeader: false };
      const group = await options.repo.getGroupByLeader(callerSessionId);
      // enabled 且 status='active' 才算组长；已结束组不再激活组长工具。
      if (!group || !group.enabled || group.status !== "active") {
        return { enabled: true, isLeader: false };
      }
      const members = await options.repo.listMembers(group.groupId);
      const roots = new Set<string>();
      roots.add(group.workspacePath);
      for (const member of members) {
        if (member.worktreePath) roots.add(member.worktreePath);
      }
      const advisoryOnly = group.mode === "advisory";
      return {
        enabled: true,
        isLeader: true,
        groupId: group.groupId,
        allowedRoots: [...roots],
        advisoryOnly,
      };
    },
    async drainInbox(callerSessionId, limit) {
      if (!options.coordinationEnabled()) return { groupId: null, cards: [], remainingUnread: 0 };
      const group = await options.repo.getGroupByLeader(callerSessionId);
      if (!group || !group.enabled || group.status !== "active") {
        return { groupId: null, cards: [], remainingUnread: 0 };
      }
      const bounded = Math.min(Math.max(Math.trunc(limit), 1), 20);
      const result = await options.repo.drainInbox(group.groupId, bounded, callerSessionId, now());
      const cards: CoordinationInboxCard[] = result.cards.map(inboxRowToCard);
      return { groupId: group.groupId, cards, remainingUnread: result.remainingUnread };
    },
    async restoreInbox(callerSessionId, input) {
      const inboxIds = input.inboxIds.slice(0, 50);
      const restored = await options.repo.restoreInbox(
        input.groupId,
        inboxIds,
        callerSessionId,
        now(),
      );
      return { restored };
    },
  };
}
