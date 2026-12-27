import type {
  CoordAckRequestInput,
  CoordAckRequestOutput,
  CoordBridgeDelegationCheckInput,
  CoordBridgeDelegationCheckOutput,
  CoordBridgeInboxDrainOutput,
  CoordBridgeInboxRestoreOutput,
  CoordBridgeResolveOutput,
  CoordBridgeRunLeaderCommandInput,
  CoordBridgeRunLeaderCommandOutput,
  CoordCreateMemberInput,
  CoordCreateMemberOutput,
  CoordDelegateInput,
  CoordDelegateOutput,
  CoordEscalateHumanInput,
  CoordEscalateHumanOutput,
  CoordGetOverviewOutput,
  CoordGetWorkOrderInput,
  CoordGetWorkOrderOutput,
  CoordGetIntegrationInput,
  CoordGetIntegrationOutput,
  CoordResolveIntegrationConflictInput,
  CoordResolveIntegrationConflictOutput,
  CoordReadInboxInput,
  CoordReadInboxOutput,
  CoordReadMemberInput,
  CoordReadMemberOutput,
  CoordRequestWorkOrderInput,
  CoordRequestWorkOrderOutput,
  CoordRetryMemberInput,
  CoordSendMemberInput,
  CoordSendMemberOutput,
  CoordStopMemberInput,
  CoordStopMemberOutput,
  CoordUpdateMemberInput,
  CoordUpdateMemberOutput,
  CoordinationInboxCard,
} from "@zcode/shared";
import { delegationToView } from "#src/session-coordination/delegation-contracts.js";
import type { CoordinationDelegationEngine } from "#src/session-coordination/delegation-engine.js";
import { evaluateDelegationGuard } from "#src/session-coordination/delegation-guard.js";
import { createDelegationToolHandlers } from "#src/session-coordination/delegation-tools.js";
import { CoordinationError } from "#src/session-coordination/errors.js";
import {
  probeMemberWorktree,
  type CoordinationGitProbeResult,
} from "#src/session-coordination/git-probes.js";
import type { CoordinationDeliveryEngine } from "#src/session-coordination/delivery.js";
import type { HumanEscalationNotifier } from "#src/session-coordination/escalation.js";
import type {
  CoordinationGroupRow,
  CoordinationMemberRow,
  CoordinationRepo,
} from "#src/session-coordination/repo.js";
import { inboxRowToCard } from "#src/session-coordination/delivery.js";
import type { CoordinationLeaderCommandRunner } from "#src/session-coordination/leader-command.js";
import type { CoordinationWorkOrderEngine } from "#src/session-coordination/work-order-engine.js";
import { createWorkOrderToolHandlers } from "#src/session-coordination/work-order-tools.js";
import type { CoordinationIntegrationEngine } from "#src/session-coordination/integration-engine.js";
import { createIntegrationToolHandlers } from "#src/session-coordination/integration-tools.js";

const CHARTER_SUMMARY_ADVISORY =
  "专责组长协调组：程序过滤并聚合组员事件，只把离散事实通过知会/处置请求送来；组长通过 Coord* 按钮处理，不直接写代码。当前仅提供建议（A 阶段）：只能只读查看、回执与升级人类，不能向成员派发消息或修改成员状态。";
const CHARTER_SUMMARY_DELEGATED =
  "专责组长协调组：程序过滤并聚合组员事件，只把离散事实通过知会/处置请求送来；组长通过 Coord* 按钮处理，不直接写代码。本桌允许委派：可新建成员、派发带依赖的委派并精确停止本桌委派；暂停、接管与撤权由人类管理。";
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
  /** B 阶段委派引擎：建员/委派/停止/统一 send/retry 都需要。 */
  delegationEngine?: CoordinationDelegationEngine;
  /** C 阶段工单引擎：CoordRequestWorkOrder/CoordGetWorkOrder。 */
  workOrderEngine?: CoordinationWorkOrderEngine;
  /** D 阶段集成引擎：CoordGetIntegration/CoordResolveIntegrationConflict。 */
  integrationEngine?: CoordinationIntegrationEngine;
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
  origin: "human" | "leader";
  state: "reserved" | "active";
  controlMode: "auto" | "taking_over" | "human";
  takenOverAt?: number;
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
    origin: row.origin,
    state: row.state,
    controlMode: row.controlMode,
    ...(row.takenOverAt !== null ? { takenOverAt: row.takenOverAt } : {}),
  };
}

export class CoordinationToolService {
  private readonly now: () => number;
  private readonly delegationHandlers: ReturnType<typeof createDelegationToolHandlers>;
  private readonly workOrderHandlers: ReturnType<typeof createWorkOrderToolHandlers>;
  private readonly integrationHandlers: ReturnType<typeof createIntegrationToolHandlers>;

  constructor(private readonly options: CoordinationToolServiceOptions) {
    this.now = options.now ?? (() => Date.now());
    this.delegationHandlers = createDelegationToolHandlers(
      {
        repo: options.repo,
        ...(options.delegationEngine ? { engine: options.delegationEngine } : {}),
        ...(options.getSummary ? { getSummary: options.getSummary } : {}),
        ...(options.refreshSummary ? { refreshSummary: options.refreshSummary } : {}),
        ...(options.logger ? { logger: options.logger } : {}),
        now: this.now,
      },
      (ctx, toolName, args, rationale, resultCode, resultSummary) =>
        this.audit(ctx, toolName, args, rationale, resultCode, resultSummary),
    );
    this.workOrderHandlers = createWorkOrderToolHandlers(
      {
        ...(options.workOrderEngine ? { engine: options.workOrderEngine } : {}),
        now: this.now,
      },
      (ctx, toolName, args, rationale, resultCode, resultSummary) =>
        this.audit(ctx, toolName, args, rationale, resultCode, resultSummary),
    );
    this.integrationHandlers = createIntegrationToolHandlers(
      {
        ...(options.integrationEngine ? { engine: options.integrationEngine } : {}),
        now: this.now,
      },
      (ctx, toolName, args, rationale, resultCode, resultSummary) =>
        this.audit(ctx, toolName, args, rationale, resultCode, resultSummary),
    );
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
    const [members, unreadInboxCount, leaderCounts, humanRequests, workOrders, delegations] =
      await Promise.all([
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
        this.options.repo.listDelegations(group.groupId),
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
        paused: group.pausedAt !== null,
        ...(group.pausedAt !== null ? { pausedAt: group.pausedAt } : {}),
        authVersion: group.authVersion,
        charterSummary:
          group.mode === "advisory" ? CHARTER_SUMMARY_ADVISORY : CHARTER_SUMMARY_DELEGATED,
        authorizationSummary: AUTHORIZATION_SUMMARY,
      },
      delegations: delegations.map(delegationToView),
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
    const delegationRows = await this.options.repo.listDelegationsBySession(
      ctx.group.groupId,
      input.sessionId,
    );
    const output: CoordReadMemberOutput = {
      member: view,
      delegations: delegationRows.map(delegationToView),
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
    return this.delegationHandlers.sendMember(ctx, input);
  }

  async retryMember(
    ctx: CoordinationToolCallContext,
    input: CoordRetryMemberInput,
  ): Promise<CoordSendMemberOutput> {
    return this.delegationHandlers.retryMember(ctx, input);
  }

  async updateMember(
    ctx: CoordinationToolCallContext,
    input: CoordUpdateMemberInput,
  ): Promise<CoordUpdateMemberOutput> {
    return this.delegationHandlers.updateMember(ctx, input);
  }

  async createMember(
    ctx: CoordinationToolCallContext,
    input: CoordCreateMemberInput,
  ): Promise<CoordCreateMemberOutput> {
    return this.delegationHandlers.createMember(ctx, input);
  }

  async delegate(
    ctx: CoordinationToolCallContext,
    input: CoordDelegateInput,
  ): Promise<CoordDelegateOutput> {
    return this.delegationHandlers.delegate(ctx, input);
  }

  async stopMember(
    ctx: CoordinationToolCallContext,
    input: CoordStopMemberInput,
  ): Promise<CoordStopMemberOutput> {
    return this.delegationHandlers.stopMember(ctx, input);
  }

  async requestWorkOrder(
    ctx: CoordinationToolCallContext,
    input: CoordRequestWorkOrderInput,
  ): Promise<CoordRequestWorkOrderOutput> {
    return this.workOrderHandlers.requestWorkOrder(ctx, input);
  }

  async getWorkOrder(
    ctx: CoordinationToolCallContext,
    input: CoordGetWorkOrderInput,
  ): Promise<CoordGetWorkOrderOutput> {
    return this.workOrderHandlers.getWorkOrder(ctx, input);
  }

  async getIntegration(
    ctx: CoordinationToolCallContext,
    input: CoordGetIntegrationInput,
  ): Promise<CoordGetIntegrationOutput> {
    return this.integrationHandlers.getIntegration(ctx, input);
  }

  async resolveIntegrationConflict(
    ctx: CoordinationToolCallContext,
    input: CoordResolveIntegrationConflictInput,
  ): Promise<CoordResolveIntegrationConflictOutput> {
    return this.integrationHandlers.resolveIntegrationConflict(ctx, input);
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
  checkDelegation(
    callerSessionId: string,
    input: CoordBridgeDelegationCheckInput,
  ): Promise<CoordBridgeDelegationCheckOutput>;
  runLeaderCommand(
    callerSessionId: string,
    input: CoordBridgeRunLeaderCommandInput,
    options: { callId: string; signal?: AbortSignal },
  ): Promise<CoordBridgeRunLeaderCommandOutput>;
}

export function createCoordinationBridgeHandlers(options: {
  repo: CoordinationRepo;
  coordinationEnabled: () => boolean;
  /** C 阶段工单引擎：提供执行可用性探测、受管副本路径与成员写入边界。 */
  workOrderEngine?: CoordinationWorkOrderEngine;
  /** D 阶段组长命令执行器：缺省时桥命令按隔离不可用 fail-closed。 */
  leaderCommandRunner?: CoordinationLeaderCommandRunner;
  now?: () => number;
}): CoordinationBridgeHandlers {
  const now = options.now ?? (() => Date.now());
  const engine = options.workOrderEngine;
  return {
    async resolve(callerSessionId) {
      if (!options.coordinationEnabled()) {
        return { enabled: false, isLeader: false, delegationGuard: true };
      }
      const group = await options.repo.getGroupByLeader(callerSessionId);
      // enabled 且 status='active' 才算组长；已结束组不再激活组长工具。
      if (group && group.enabled && group.status === "active") {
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
          // B 阶段 Host 支持委派复核：CLI 对统筹来源输入执行准入/队列提升前检查。
          delegationGuard: true,
          paused: group.pausedAt !== null,
          ...(engine ? { execution: await engine.getBridgeExecution(group, "leader") } : {}),
        };
      }
      if (engine) {
        const membership = await options.repo.findActiveMembership(callerSessionId);
        if (membership && membership.member.enabled) {
          const memberGroup = membership.group;
          const execution = await engine.getBridgeExecution(memberGroup, "member");
          return {
            enabled: true,
            isLeader: false,
            groupId: memberGroup.groupId,
            delegationGuard: true,
            execution,
            memberExecution:
              memberGroup.mode === "delegated" &&
              membership.member.state === "active" &&
              membership.member.controlMode === "auto" &&
              execution.available
                ? "isolated"
                : "read_only",
          };
        }
        return {
          enabled: true,
          isLeader: false,
          delegationGuard: true,
          execution: { available: false },
        };
      }
      return { enabled: true, isLeader: false, delegationGuard: true };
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
    async checkDelegation(_callerSessionId, input) {
      return evaluateDelegationGuard(options.repo, input);
    },
    async runLeaderCommand(callerSessionId, input, runOptions) {
      if (!options.leaderCommandRunner) {
        throw new CoordinationError("unavailable", "当前环境未开启隔离执行，只能协调");
      }
      return options.leaderCommandRunner.run(callerSessionId, input, runOptions);
    },
  };
}
