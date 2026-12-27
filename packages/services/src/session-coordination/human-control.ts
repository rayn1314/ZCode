import { COORDINATION_CLIENT_ID, COORDINATION_GOAL_COMMAND_PREFIX } from "@zcode/shared";
import { createHostCommandEnvelope } from "#src/zcode-agent/zcodeV4HostCommand.js";
import type { CoordinationDelegationEngine } from "#src/session-coordination/delegation-engine.js";
import { CoordinationError } from "#src/session-coordination/errors.js";
import {
  pauseGroupInputSchema,
  releaseMemberInputSchema,
  resumeGroupInputSchema,
  stopGroupWorkInputSchema,
  takeoverMemberInputSchema,
  type CoordinationStopWorkResult,
} from "#src/session-coordination/human-control-contracts.js";
import type { BeginOperationResult } from "#src/session-coordination/human-operations.js";
import {
  groupToPublic,
  parseInput,
  operationHash,
  type HumanCoordinationServiceDeps,
} from "#src/session-coordination/human-public.js";
import type {
  CoordinationGroupPublic,
  CoordinationMemberPublic,
} from "#src/session-coordination/public-schemas.js";
import type {
  CoordinationGroupRow,
  CoordinationMemberRow,
  CoordinationRepo,
} from "#src/session-coordination/repo.js";
import type { CoordinationWorkOrderEngine } from "#src/session-coordination/work-order-engine.js";

export interface HumanControlContext {
  repo: CoordinationRepo;
  deps: HumanCoordinationServiceDeps;
  now: () => number;
  engine: CoordinationDelegationEngine;
  /** C 阶段：撤权/停止入口同时撤回工单队列并中止在途步骤。 */
  workOrders?: CoordinationWorkOrderEngine;
  beginOperation: (input: {
    operationId?: string;
    kind: string;
    requestHash: string;
  }) => Promise<BeginOperationResult>;
  completeOperation: (
    operationId: string | undefined,
    result: unknown,
    claimOwner?: string,
  ) => Promise<void>;
  failOperation: (
    operationId: string | undefined,
    error: unknown,
    claimOwner?: string,
  ) => Promise<void>;
  audit: (input: {
    groupId: string;
    toolName: string;
    args: unknown;
    rationale?: string;
    resultCode: string;
    resultSummary: string;
  }) => Promise<void>;
  memberToPublicForGroup: (
    group: CoordinationGroupRow,
    row: CoordinationMemberRow,
  ) => CoordinationMemberPublic;
}

const B_PHASE_GUIDE = [
  "B 阶段工作指引：",
  "- 可用 CoordCreateMember 自主新建成员会话并自动入组（首轮说明即 brief；成员就绪前为准备中，不能派发）；",
  "- 可用 CoordDelegate / CoordSendMember / CoordRetryMember 向成员派发委派（可用 dependsOn 声明依赖，前置交付后自动推进）；",
  "- 可用 CoordStopMember 精确停止本桌派发的委派；暂停、接管、交还、换人由人类管理，暂停期间不能新派发；",
  "- 收到知会或处置请求后先核对委派与成员状态，再用 CoordAckRequest 回执；越界或需拍板用 CoordEscalateHuman。",
];

function buildGoalMessage(group: CoordinationGroupRow, extra?: string): string {
  return [
    `[coord-goal group=${group.groupId}]`,
    `圆桌目标：${group.goal?.trim() || "（未填写目标）"}`,
    ...B_PHASE_GUIDE,
    ...(extra ? [extra] : []),
  ].join("\n");
}

async function buildPlanSummary(
  repo: CoordinationRepo,
  group: CoordinationGroupRow,
): Promise<string> {
  const [members, delegations] = await Promise.all([
    repo.listMembers(group.groupId),
    repo.listDelegations(group.groupId),
  ]);
  const activeDelegations = delegations.filter((row) => row.kind !== "create");
  const delivered = activeDelegations.filter((row) => row.status === "delivered").length;
  const running = activeDelegations.filter(
    (row) => row.status === "accepted" || row.status === "running" || row.status === "stopping",
  ).length;
  const pending = activeDelegations.filter((row) => row.status === "pending").length;
  const blocked = activeDelegations.filter((row) => row.status === "blocked").length;
  const failed = activeDelegations.filter(
    (row) => row.status === "failed" || row.status === "interrupted" || row.status === "stopped",
  ).length;
  const memberSummary =
    members.length === 0
      ? "暂无成员"
      : members
          .map((member) => {
            const flags = [
              member.state === "reserved" ? "准备中" : "已就绪",
              member.controlMode === "human"
                ? "人类负责"
                : member.controlMode === "taking_over"
                  ? "接管中"
                  : "统筹调度",
              member.enabled ? "" : "已停用",
            ]
              .filter(Boolean)
              .join("/");
            return `${member.sessionId}(${flags})`;
          })
          .join("、");
  return [
    `当前计划摘要：成员 ${members.length} 人：${memberSummary}；`,
    `委派 ${activeDelegations.length} 条：已交付 ${delivered}、在途 ${running}、待推进 ${pending}、阻塞 ${blocked}、失败/中断/停止 ${failed}。`,
  ].join("");
}

/**
 * B 阶段人类管理面：暂停/恢复调度、接管/交还成员、停止本桌工作，
 * 以及换统筹/移出/停用/结束/策略收紧时的撤权钩子。
 */
export function createHumanControl(ctx: HumanControlContext) {
  const { repo, deps, now, engine, audit, workOrders } = ctx;

  async function sendLeaderText(
    group: CoordinationGroupRow,
    commandId: string,
    text: string,
  ): Promise<boolean> {
    if (!group.leaderSessionId || !deps.agent) return false;
    const envelope = createHostCommandEnvelope({
      type: "sendText",
      sessionId: group.leaderSessionId,
      commandId,
      clientId: COORDINATION_CLIENT_ID,
      payload: { text, requestedDelivery: "queue" },
    });
    try {
      const ack = await deps.agent.sendConversationCommandV4({
        workspacePath: group.workspacePath,
        ...(group.workspaceIdentity ? { workspaceIdentity: group.workspaceIdentity } : {}),
        envelope,
      });
      if (ack?.status === "accepted" || ack?.status === "duplicate") return true;
      deps.logger?.warn?.("统筹：目标交付未获组长会话接受", ack);
      return false;
    } catch (error) {
      deps.logger?.warn?.("统筹：目标交付发送失败", error);
      return false;
    }
  }

  function requireActiveGroup(
    group: CoordinationGroupRow | null,
    action: string,
  ): CoordinationGroupRow {
    if (!group) throw new CoordinationError("not_found", "组不存在");
    if (group.status === "ended" || !group.enabled) {
      throw new CoordinationError("disabled", `圆桌已结束或已停用，不能${action}`);
    }
    return group;
  }

  return {
    // ── 目标交付（createGroup / reassignLeader 章程接纳后调用） ──
    async sendGoalAfterCharter(group: CoordinationGroupRow): Promise<void> {
      if (!group.goal?.trim()) return;
      await sendLeaderText(
        group,
        `${COORDINATION_GOAL_COMMAND_PREFIX}${group.groupId}`,
        buildGoalMessage(group),
      );
    },

    async sendReassignGoal(group: CoordinationGroupRow, leaderSessionId: string): Promise<void> {
      if (!group.goal?.trim()) return;
      const summary = await buildPlanSummary(repo, group);
      await sendLeaderText(
        group,
        `${COORDINATION_GOAL_COMMAND_PREFIX}${group.groupId}-${leaderSessionId.slice(-8)}`,
        buildGoalMessage(group, summary),
      );
    },

    // ── 撤权钩子 ──
    async revokeForReassign(
      group: CoordinationGroupRow,
      oldLeaderSessionId: string,
    ): Promise<void> {
      await engine.revokeGroupDelegations({
        group,
        leaderSessionId: oldLeaderSessionId,
        stoppedBy: "system",
        stopRunning: true,
      });
      await engine.advanceDependencies(group);
      // 换组长撤权优先：未开始工单取消，运行中步骤按取消收口。
      await workOrders?.cancelGroupWorkOrders(group.groupId, { includeRunning: true });
    },

    async revokeForEnd(group: CoordinationGroupRow): Promise<void> {
      await engine.revokeGroupDelegations({ group, stoppedBy: "system", stopRunning: true });
      await workOrders?.cancelGroupWorkOrders(group.groupId, { includeRunning: true });
    },

    async revokeForUpdateGroup(
      previous: CoordinationGroupRow,
      updated: CoordinationGroupRow,
    ): Promise<void> {
      if (updated.authVersion === previous.authVersion) return;
      if (!updated.enabled) {
        await engine.revokeGroupDelegations({
          group: updated,
          stoppedBy: "system",
          stopRunning: true,
        });
        await workOrders?.cancelGroupWorkOrders(updated.groupId, { includeRunning: true });
      } else {
        // 策略收紧（仍启用）：只撤回未执行的 pending/accepted，不打断在途轮；工单仅取消未启动项。
        await engine.revokeGroupDelegations({
          group: updated,
          stoppedBy: "system",
          stopRunning: false,
        });
        await workOrders?.cancelGroupWorkOrders(updated.groupId, { includeRunning: false });
      }
    },

    async revokeForRemoveMember(group: CoordinationGroupRow, sessionId: string): Promise<void> {
      await engine.revokeGroupDelegations({
        group,
        sessionId,
        stoppedBy: "system",
        stopRunning: true,
      });
      await engine.advanceDependencies(group);
      // 撤权优先：移出成员同时取消未开始工单并中止运行中步骤。
      await workOrders?.cancelGroupWorkOrders(group.groupId, { includeRunning: true });
    },

    async revokeForUpsertMember(
      group: CoordinationGroupRow,
      member: CoordinationMemberRow,
      previouslyEnabled: boolean,
    ): Promise<void> {
      if (!member.enabled && previouslyEnabled) {
        await engine.revokeGroupDelegations({
          group,
          sessionId: member.sessionId,
          stoppedBy: "human",
          stopRunning: true,
        });
        await engine.advanceDependencies(group);
      }
    },

    // ── 暂停/恢复 ──
    async pauseGroup(rawInput: unknown): Promise<{ group: CoordinationGroupPublic }> {
      const input = parseInput(pauseGroupInputSchema, rawInput);
      const group = requireActiveGroup(await repo.getGroup(input.groupId), "暂停调度");
      const requestHash = operationHash("pause_group", {
        groupId: input.groupId,
        rationale: input.rationale ?? null,
      });
      const operation = await ctx.beginOperation({
        operationId: input.operationId,
        kind: "pause_group",
        requestHash,
      });
      if (operation.replayed) return operation.result as { group: CoordinationGroupPublic };
      try {
        let updated = group;
        if (group.pausedAt === null) {
          updated = await repo.setGroupPaused(group.groupId, true, "manual", now());
          // 暂停立即阻止新派发；accepted 委派逐个尝试撤回，running 不打断。
          await engine.pauseGroupWork(updated);
          await audit({
            groupId: group.groupId,
            toolName: "pauseGroup",
            args: input,
            rationale: input.rationale,
            resultCode: "ok",
            resultSummary: "暂停圆桌调度并尝试撤回已受理未执行的委派",
          });
        }
        const result = { group: groupToPublic(updated) };
        await ctx.completeOperation(input.operationId, result, operation.claimOwner);
        return result;
      } catch (error) {
        await ctx.failOperation(input.operationId, error, operation.claimOwner);
        throw error;
      }
    },

    async resumeGroup(rawInput: unknown): Promise<{ group: CoordinationGroupPublic }> {
      const input = parseInput(resumeGroupInputSchema, rawInput);
      const group = requireActiveGroup(await repo.getGroup(input.groupId), "恢复调度");
      const requestHash = operationHash("resume_group", {
        groupId: input.groupId,
        rationale: input.rationale ?? null,
      });
      const operation = await ctx.beginOperation({
        operationId: input.operationId,
        kind: "resume_group",
        requestHash,
      });
      if (operation.replayed) return operation.result as { group: CoordinationGroupPublic };
      try {
        if (group.pausedAt === null) {
          const result = { group: groupToPublic(group) };
          await ctx.completeOperation(input.operationId, result, operation.claimOwner);
          return result;
        }
        const resumable = await engine.checkResumable(group);
        if (!resumable.ok) {
          throw new CoordinationError(
            "conflict",
            `无法确认旧委派 ${resumable.delegationId} 已撤回，请等待或处理后再恢复`,
          );
        }
        const updated = await repo.setGroupPaused(group.groupId, false, null, now());
        // 核对通过后逐条 attempt+1、新 commandId 重新派发（配额重新预扣）。
        await engine.redispatchAfterResume(updated);
        await audit({
          groupId: group.groupId,
          toolName: "resumeGroup",
          args: input,
          rationale: input.rationale,
          resultCode: "ok",
          resultSummary: "恢复圆桌调度并重派暂停期间撤回的委派",
        });
        const result = { group: groupToPublic(updated) };
        await ctx.completeOperation(input.operationId, result, operation.claimOwner);
        return result;
      } catch (error) {
        await ctx.failOperation(input.operationId, error, operation.claimOwner);
        throw error;
      }
    },

    // ── 接管/交还 ──
    async takeoverMember(rawInput: unknown): Promise<{ member: CoordinationMemberPublic }> {
      const input = parseInput(takeoverMemberInputSchema, rawInput);
      const group = requireActiveGroup(await repo.getGroup(input.groupId), "接管成员");
      const member = await repo.getMember(group.groupId, input.sessionId);
      if (!member) throw new CoordinationError("not_found", "组员不在本组");
      const requestHash = operationHash("takeover_member", {
        groupId: input.groupId,
        sessionId: input.sessionId,
        rationale: input.rationale ?? null,
      });
      const operation = await ctx.beginOperation({
        operationId: input.operationId,
        kind: "takeover_member",
        requestHash,
      });
      if (operation.replayed) return operation.result as { member: CoordinationMemberPublic };
      try {
        if (member.controlMode === "human") {
          const result = { member: ctx.memberToPublicForGroup(group, member) };
          await ctx.completeOperation(input.operationId, result, operation.claimOwner);
          return result;
        }
        // 先递增成员版本并置 taking_over：CLI 复核立即拒绝旧委派，再撤回/停止本桌在途轮。
        await repo.updateMemberControl(
          group.groupId,
          member.sessionId,
          { controlMode: "taking_over", bumpAuthVersion: true },
          now(),
        );
        await engine.stopDelegations({
          group,
          sessionId: member.sessionId,
          stoppedBy: "human",
        });
        let latest = (await repo.getMember(group.groupId, member.sessionId)) ?? member;
        const delegations = await repo.listDelegationsBySession(group.groupId, member.sessionId);
        const outstanding = delegations.some(
          (row) =>
            row.status === "pending" ||
            row.status === "accepted" ||
            row.status === "running" ||
            row.status === "stopping",
        );
        if (!outstanding) {
          // 已无在途委派：直接收口为 human，runtime tick 只处理仍有在途的 taking_over。
          latest =
            (await repo.updateMemberControl(
              group.groupId,
              member.sessionId,
              { controlMode: "human", takenOverAt: now() },
              now(),
            )) ?? latest;
        }
        await audit({
          groupId: group.groupId,
          toolName: "takeoverMember",
          args: input,
          rationale: input.rationale,
          resultCode: "ok",
          resultSummary: `人类接管成员 ${member.sessionId}（controlMode=${latest.controlMode}）`,
        });
        const result = { member: ctx.memberToPublicForGroup(group, latest) };
        await ctx.completeOperation(input.operationId, result, operation.claimOwner);
        return result;
      } catch (error) {
        await ctx.failOperation(input.operationId, error, operation.claimOwner);
        throw error;
      }
    },

    async releaseMember(rawInput: unknown): Promise<{ member: CoordinationMemberPublic }> {
      const input = parseInput(releaseMemberInputSchema, rawInput);
      const group = requireActiveGroup(await repo.getGroup(input.groupId), "交还成员");
      const member = await repo.getMember(group.groupId, input.sessionId);
      if (!member) throw new CoordinationError("not_found", "组员不在本组");
      const requestHash = operationHash("release_member", {
        groupId: input.groupId,
        sessionId: input.sessionId,
        rationale: input.rationale ?? null,
      });
      const operation = await ctx.beginOperation({
        operationId: input.operationId,
        kind: "release_member",
        requestHash,
      });
      if (operation.replayed) return operation.result as { member: CoordinationMemberPublic };
      try {
        // 交还置回 auto 并再次递增版本：接管期间/之前的旧委派不会复活。
        const updated = await repo.updateMemberControl(
          group.groupId,
          member.sessionId,
          { controlMode: "auto", takenOverAt: null, bumpAuthVersion: true },
          now(),
        );
        await audit({
          groupId: group.groupId,
          toolName: "releaseMember",
          args: input,
          rationale: input.rationale,
          resultCode: "ok",
          resultSummary: `交还成员 ${member.sessionId} 给统筹调度`,
        });
        const result = { member: ctx.memberToPublicForGroup(group, updated) };
        await ctx.completeOperation(input.operationId, result, operation.claimOwner);
        return result;
      } catch (error) {
        await ctx.failOperation(input.operationId, error, operation.claimOwner);
        throw error;
      }
    },

    // ── 停止本桌工作 ──
    async stopGroupWork(rawInput: unknown): Promise<CoordinationStopWorkResult> {
      const input = parseInput(stopGroupWorkInputSchema, rawInput);
      const group = requireActiveGroup(await repo.getGroup(input.groupId), "停止工作");
      const requestHash = operationHash("stop_work", {
        groupId: input.groupId,
        sessionId: input.sessionId ?? null,
        delegationId: input.delegationId ?? null,
        rationale: input.rationale ?? null,
      });
      const operation = await ctx.beginOperation({
        operationId: input.operationId,
        kind: "stop_work",
        requestHash,
      });
      if (operation.replayed) return operation.result as CoordinationStopWorkResult;
      try {
        const results = await engine.stopDelegations({
          group,
          ...(input.sessionId ? { sessionId: input.sessionId } : {}),
          ...(input.delegationId ? { delegationId: input.delegationId } : {}),
          stoppedBy: "human",
        });
        if (!input.sessionId && !input.delegationId) {
          await workOrders?.cancelGroupWorkOrders(group.groupId, { includeRunning: true });
        }
        await audit({
          groupId: group.groupId,
          toolName: "stopGroupWork",
          args: input,
          rationale: input.rationale,
          resultCode: "ok",
          resultSummary: `停止本桌委派 ${results.length} 条`,
        });
        const result: CoordinationStopWorkResult = { results };
        await ctx.completeOperation(input.operationId, result, operation.claimOwner);
        return result;
      } catch (error) {
        await ctx.failOperation(input.operationId, error, operation.claimOwner);
        throw error;
      }
    },
  };
}
