import type {
  CoordCreateMemberInput,
  CoordCreateMemberOutput,
  CoordDelegateInput,
  CoordDelegateOutput,
  CoordRetryMemberInput,
  CoordSendMemberInput,
  CoordSendMemberOutput,
  CoordStopMemberInput,
  CoordStopMemberOutput,
  CoordUpdateMemberInput,
  CoordUpdateMemberOutput,
} from "@zcode/shared";
import { assertDelegatedGroup } from "#src/session-coordination/delegation-contracts.js";
import type { CoordinationDelegationEngine } from "#src/session-coordination/delegation-engine.js";
import { CoordinationError } from "#src/session-coordination/errors.js";
import { operationHash } from "#src/session-coordination/human-public.js";
import { createOperationLedger } from "#src/session-coordination/human-operations.js";
import type {
  CoordinationGroupRow,
  CoordinationMemberRow,
  CoordinationRepo,
} from "#src/session-coordination/repo.js";

export interface DelegationToolCallContext {
  group: CoordinationGroupRow;
  callerSessionId: string;
  callId: string;
}

export interface DelegationToolSummaryView {
  phase?: string;
  pendingInteractionSummary?: { permissionCount: number; userInputCount: number };
}

export interface DelegationToolHandlerOptions {
  repo: CoordinationRepo;
  engine?: CoordinationDelegationEngine;
  getSummary?: (
    group: CoordinationGroupRow,
    sessionId: string,
  ) => DelegationToolSummaryView | null | undefined;
  refreshSummary?: (
    group: CoordinationGroupRow,
    sessionId: string,
  ) => Promise<DelegationToolSummaryView | null | undefined>;
  logger?: { warn?(message: string, data?: unknown): void };
  now: () => number;
}

export type DelegationToolAudit = (
  ctx: DelegationToolCallContext,
  toolName: string,
  args: unknown,
  rationale: string,
  resultCode: string,
  resultSummary: string,
) => Promise<void>;

function truncate(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`;
}

function parsePending(
  raw: string | null,
): { permissionCount: number; userInputCount: number } | undefined {
  if (!raw) return undefined;
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    const permissionCount = Number(parsed.permissionCount ?? 0);
    const userInputCount = Number(parsed.userInputCount ?? 0);
    if (!Number.isFinite(permissionCount) && !Number.isFinite(userInputCount)) return undefined;
    return {
      permissionCount: Math.max(0, permissionCount || 0),
      userInputCount: Math.max(0, userInputCount || 0),
    };
  } catch {
    return undefined;
  }
}

function toSendResult(output: CoordDelegateOutput): CoordSendMemberOutput {
  if (output.status === "sent") {
    return { status: "sent", ...(output.commandId ? { commandId: output.commandId } : {}) };
  }
  if (output.status === "rate_limited") {
    return { status: "rate_limited", ...(output.commandId ? { commandId: output.commandId } : {}) };
  }
  return { status: "unavailable", ...(output.commandId ? { commandId: output.commandId } : {}) };
}

/** B 阶段写工具：建员、委派、停止，以及统一走委派的 send/retry 与成员启停约束。 */
export function createDelegationToolHandlers(
  options: DelegationToolHandlerOptions,
  audit: DelegationToolAudit,
) {
  const { repo, now } = options;
  const ledger = createOperationLedger(repo, now);

  function requireEngine(): CoordinationDelegationEngine {
    if (!options.engine) {
      throw new CoordinationError("unavailable", "委派引擎未配置，无法执行该操作");
    }
    return options.engine;
  }

  function assertNotPaused(group: CoordinationGroupRow, action: string): void {
    if (group.pausedAt !== null) {
      throw new CoordinationError("conflict", `圆桌已暂停调度，不能${action}`);
    }
  }

  return {
    async createMember(
      ctx: DelegationToolCallContext,
      input: CoordCreateMemberInput,
    ): Promise<CoordCreateMemberOutput> {
      // 先做身份/组状态/模式/暂停校验；限额在预留事务内按 origin='leader' 计数校验，
      // 同 operationId 重试命中既有预留时跳过限额，避免把自己算超限。
      if (ctx.group.leaderSessionId !== ctx.callerSessionId) {
        throw new CoordinationError("forbidden", "调用会话不是本桌当前组长");
      }
      if (ctx.group.status !== "active" || !ctx.group.enabled) {
        throw new CoordinationError("disabled", "圆桌已结束或已停用，不能新建成员");
      }
      assertDelegatedGroup(ctx.group, "新建成员");
      assertNotPaused(ctx.group, "新建成员");
      // 限额在 reserveLeaderMemberAndDelegation 事务内按 origin='leader' 计数校验：
      // 同 operationId 重试（含 ACK 丢失/失败重开）命中既有预留时跳过限额，避免把自己算超限。
      const engine = requireEngine();
      const operationId = input.operationId ?? `member:${ctx.callId}`;
      const requestHash = operationHash("create_member", {
        groupId: ctx.group.groupId,
        leaderSessionId: ctx.callerSessionId,
        brief: input.brief,
        title: input.title ?? null,
        batchLabel: input.batchLabel ?? null,
        modelSelection: input.modelSelection ?? null,
        mode: input.mode ?? null,
        rationale: input.rationale,
      });
      const operation = await ledger.beginOperation({
        operationId,
        kind: "create_member",
        requestHash,
      });
      if (operation.replayed) return operation.result as CoordCreateMemberOutput;
      try {
        const result = await engine.createMember({
          group: ctx.group,
          leaderSessionId: ctx.callerSessionId,
          operationId,
          brief: input.brief,
          ...(input.title ? { title: input.title } : {}),
          ...(input.batchLabel ? { batchLabel: input.batchLabel } : {}),
          ...(input.modelSelection !== undefined ? { modelSelection: input.modelSelection } : {}),
          ...(input.mode ? { mode: input.mode } : {}),
        });
        await audit(
          ctx,
          "CoordCreateMember",
          {
            operationId,
            title: input.title,
            batchLabel: input.batchLabel,
            briefPreview: truncate(input.brief, 200),
          },
          input.rationale,
          "ok",
          `新建成员 ${result.sessionId}（state=${result.state}，委派 ${result.delegationId ?? "-"}）`,
        );
        await ledger.completeOperation(operationId, result, operation.claimOwner);
        return result;
      } catch (error) {
        await ledger.failOperation(operationId, error, operation.claimOwner);
        throw error;
      }
    },

    async delegate(
      ctx: DelegationToolCallContext,
      input: CoordDelegateInput,
    ): Promise<CoordDelegateOutput> {
      assertDelegatedGroup(ctx.group, "向成员派发委派");
      assertNotPaused(ctx.group, "派发委派");
      if (input.sessionId === ctx.group.leaderSessionId) {
        throw new CoordinationError("forbidden", "不能给组长自己派发委派");
      }
      const engine = requireEngine();
      const kind = input.kind ?? "assign";
      const result = await engine.delegate({
        group: ctx.group,
        leaderSessionId: ctx.callerSessionId,
        sessionId: input.sessionId,
        task: input.task,
        kind,
        ...(input.dependsOn ? { dependsOn: input.dependsOn } : {}),
        ...(input.requirement ? { requirement: input.requirement } : {}),
        ...(input.batchLabel ? { batchLabel: input.batchLabel } : {}),
        idempotencyKey: `call:${ctx.callId}`,
      });
      await audit(
        ctx,
        "CoordDelegate",
        {
          sessionId: input.sessionId,
          kind,
          dependsOn: input.dependsOn ?? [],
          requirement: input.requirement,
          taskPreview: truncate(input.task, 200),
        },
        input.rationale,
        result.status,
        `向 ${input.sessionId} 派发委派 ${result.delegationId}（${result.status}，attempt=${result.attempt}）`,
      );
      return result;
    },

    async stopMember(
      ctx: DelegationToolCallContext,
      input: CoordStopMemberInput,
    ): Promise<CoordStopMemberOutput> {
      assertDelegatedGroup(ctx.group, "停止本桌委派");
      if (input.sessionId === ctx.group.leaderSessionId) {
        throw new CoordinationError("forbidden", "不能停止组长自己的会话");
      }
      const engine = requireEngine();
      const results = await engine.stopDelegations({
        group: ctx.group,
        sessionId: input.sessionId,
        ...(input.delegationId ? { delegationId: input.delegationId } : {}),
        leaderSessionId: ctx.callerSessionId,
        stoppedBy: "leader",
      });
      await audit(
        ctx,
        "CoordStopMember",
        { sessionId: input.sessionId, delegationId: input.delegationId },
        input.rationale,
        "ok",
        results.length === 0
          ? `成员 ${input.sessionId} 没有在途委派`
          : `停止委派：${results.map((item) => `${item.delegationId}:${item.status}`).join("，")}`,
      );
      return { results };
    },

    async sendMember(
      ctx: DelegationToolCallContext,
      input: CoordSendMemberInput,
    ): Promise<CoordSendMemberOutput> {
      assertDelegatedGroup(ctx.group, "向成员派发消息");
      if (input.sessionId === ctx.group.leaderSessionId) {
        throw new CoordinationError("forbidden", "不能给组长自己发组员消息");
      }
      assertNotPaused(ctx.group, "派发委派");
      const engine = requireEngine();
      // B 阶段统一走委派（等价 CoordDelegate kind='assign'），输出契约不变。
      const delegated = await engine.delegate({
        group: ctx.group,
        leaderSessionId: ctx.callerSessionId,
        sessionId: input.sessionId,
        task: input.content,
        kind: "assign",
        idempotencyKey: `call:${ctx.callId}`,
      });
      const result = toSendResult(delegated);
      await audit(
        ctx,
        "CoordSendMember",
        {
          sessionId: input.sessionId,
          delivery: input.delivery ?? "queue",
          contentPreview: truncate(input.content, 200),
          delegationId: delegated.delegationId,
        },
        input.rationale,
        result.status,
        `向 ${input.sessionId} 发消息：${result.status}（委派 ${delegated.delegationId}）`,
      );
      return result;
    },

    async retryMember(
      ctx: DelegationToolCallContext,
      input: CoordRetryMemberInput,
    ): Promise<CoordSendMemberOutput> {
      assertDelegatedGroup(ctx.group, "向成员派发消息或触发恢复");
      if (input.sessionId === ctx.group.leaderSessionId) {
        throw new CoordinationError("forbidden", "不能对组长自己执行恢复");
      }
      const member = await repo.getMember(ctx.group.groupId, input.sessionId);
      if (!member) throw new CoordinationError("not_found", "目标会话不是本组成员");
      if (!member.enabled) throw new CoordinationError("conflict", "目标组员已停用");
      assertNotPaused(ctx.group, "派发委派");
      let summary = options.getSummary?.(ctx.group, input.sessionId);
      if (options.refreshSummary) {
        try {
          const refreshed = await options.refreshSummary(ctx.group, input.sessionId);
          if (refreshed) summary = refreshed;
        } catch (error) {
          options.logger?.warn?.("统筹：刷新摘要失败，沿用现有摘要", error);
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
      const engine = requireEngine();
      const delegated = await engine.delegate({
        group: ctx.group,
        leaderSessionId: ctx.callerSessionId,
        sessionId: input.sessionId,
        task: template,
        kind: "retry",
        idempotencyKey: `call:${ctx.callId}`,
      });
      const result = toSendResult(delegated);
      await audit(
        ctx,
        "CoordRetryMember",
        {
          sessionId: input.sessionId,
          instruction: input.instruction,
          delegationId: delegated.delegationId,
        },
        input.rationale,
        result.status,
        `恢复组员 ${input.sessionId}：${result.status}（委派 ${delegated.delegationId}）`,
      );
      return result;
    },

    async updateMember(
      ctx: DelegationToolCallContext,
      input: CoordUpdateMemberInput,
    ): Promise<CoordUpdateMemberOutput> {
      assertDelegatedGroup(ctx.group, "修改成员状态");
      if (input.sessionId === ctx.group.leaderSessionId) {
        throw new CoordinationError("forbidden", "不能把组长改成组员元数据");
      }
      const existing = await repo.getMember(ctx.group.groupId, input.sessionId);
      if (!existing) throw new CoordinationError("not_found", "组员不在本组");
      let disabledBy: "human" | "leader" | null | undefined;
      if (input.enabled !== undefined) {
        if (existing.controlMode !== "auto") {
          throw new CoordinationError("conflict", "成员已被人类接管或正在接管，不能修改启用状态");
        }
        if (input.enabled === true && existing.disabledBy === "human") {
          throw new CoordinationError("forbidden", "该成员由人类停用，统筹不能自行恢复");
        }
        // 人类停用的归因保持 human：组长再次停用不能把归因改成 leader 从而绕过恢复限制。
        disabledBy = input.enabled ? null : existing.disabledBy === "human" ? "human" : "leader";
      }
      const member: CoordinationMemberRow = await repo.updateMemberMetadata(
        ctx.group.groupId,
        input.sessionId,
        {
          ...(input.enabled !== undefined ? { enabled: input.enabled } : {}),
          ...(input.batchLabel !== undefined ? { batchLabel: input.batchLabel } : {}),
          ...(input.notifyOnComplete !== undefined
            ? { notifyOnComplete: input.notifyOnComplete }
            : {}),
          ...(disabledBy !== undefined ? { disabledBy } : {}),
        },
        now(),
      );
      if (input.enabled === false && existing.enabled) {
        // 组长停用成员：版本已递增，同时撤回/停止其非终态委派（旧结果不计入）。
        const engine = requireEngine();
        await engine.revokeGroupDelegations({
          group: ctx.group,
          sessionId: input.sessionId,
          stoppedBy: "leader",
          stopRunning: true,
        });
        await engine.advanceDependencies(ctx.group);
      }
      await audit(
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
    },
  };
}
