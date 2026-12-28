import {
  coordinationLandingAuthorizationSchema,
  type CoordinationLandingAuthorization,
} from "@zcode/shared";
import { parseInput } from "#src/session-coordination/execution-contracts.js";
import { CoordinationError } from "#src/session-coordination/errors.js";
import {
  integrationRowToPublic,
  type CoordinationCandidateRow,
  type CoordinationIntegrationPlanRow,
} from "#src/session-coordination/integration-contracts.js";
import { concludeIntegrationConflictResolution } from "#src/session-coordination/integration-git.js";
import { ensureLandingRowForPlan } from "#src/session-coordination/integration-landing.js";
import { isTerminalWorkOrderStatus } from "#src/session-coordination/execution-contracts.js";
import { operationHash } from "#src/session-coordination/human-public.js";
import {
  authorizeLandingInputSchema,
  cancelIntegrationInputSchema,
  getIntegrationStatusInputSchema,
  revokeLandingAuthorizationInputSchema,
  submitIntegrationDecisionInputSchema,
  type CoordinationIntegrationResult,
  type CoordinationIntegrationStatusResult,
} from "#src/session-coordination/human-integration-contracts.js";
import type { BeginOperationResult } from "#src/session-coordination/human-operations.js";
import type { CoordinationDelegationEngine } from "#src/session-coordination/delegation-engine.js";
import type { CoordinationIntegrationEngine } from "#src/session-coordination/integration-engine.js";
import type { CoordinationWorkOrderEngine } from "#src/session-coordination/work-order-engine.js";
import {
  coordinationSha256Hex,
  type CoordinationGroupRow,
  type CoordinationRepo,
} from "#src/session-coordination/repo.js";
import type { CoordinationIntegrationPublic } from "@zcode/shared";

export interface HumanIntegrationContext {
  repo: CoordinationRepo;
  now: () => number;
  audit: (input: {
    groupId: string;
    toolName: string;
    args: unknown;
    rationale?: string;
    resultCode: string;
    resultSummary: string;
  }) => Promise<void>;
  delegationEngine: CoordinationDelegationEngine;
  workOrderEngine: CoordinationWorkOrderEngine;
  integrationEngine?: CoordinationIntegrationEngine;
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
  logger?: { warn?(message: string, data?: unknown): void };
}

async function loadIntegration(
  repo: CoordinationRepo,
  groupId: string,
): Promise<CoordinationIntegrationPublic | null> {
  const plan = await repo.getLatestIntegrationPlan(groupId);
  if (!plan) return null;
  const [inputs, candidate, landing] = await Promise.all([
    repo.listIntegrationInputs(plan.planId),
    repo.getLatestCandidateForPlan(plan.planId),
    repo.getLatestLandingForPlan(plan.planId),
  ]);
  return integrationRowToPublic({
    plan,
    inputs,
    candidate: candidate ?? undefined,
    landing: landing ?? undefined,
  });
}

async function requireIntegration(
  repo: CoordinationRepo,
  groupId: string,
): Promise<CoordinationIntegrationPublic> {
  const integration = await loadIntegration(repo, groupId);
  if (!integration) throw new CoordinationError("not_found", "集成计划不存在");
  return integration;
}

function parseAuthorizationJson(raw: string | null): CoordinationLandingAuthorization | null {
  if (!raw) return null;
  try {
    const parsed = coordinationLandingAuthorizationSchema.safeParse(JSON.parse(raw) as unknown);
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

async function requireGroup(
  repo: CoordinationRepo,
  groupId: string,
): Promise<CoordinationGroupRow> {
  const group = await repo.getGroup(groupId);
  if (!group) throw new CoordinationError("not_found", "组不存在");
  return group;
}

async function requirePlan(
  repo: CoordinationRepo,
  group: CoordinationGroupRow,
  planId: string,
): Promise<CoordinationIntegrationPlanRow> {
  const plan = await repo.getIntegrationPlan(planId);
  if (!plan || plan.groupId !== group.groupId) {
    throw new CoordinationError("not_found", "集成计划不存在");
  }
  return plan;
}

export function createHumanIntegration(ctx: HumanIntegrationContext) {
  const { repo, now, audit, delegationEngine, workOrderEngine } = ctx;

  async function withOperation<T>(
    input: { operationId?: string; kind: string; payload: unknown },
    work: () => Promise<T>,
  ): Promise<T> {
    const operation = await ctx.beginOperation({
      ...(input.operationId ? { operationId: input.operationId } : {}),
      kind: input.kind,
      requestHash: operationHash(input.kind, input.payload),
    });
    if (operation.replayed) return operation.result as T;
    try {
      const result = await work();
      await ctx.completeOperation(input.operationId, result, operation.claimOwner);
      return result;
    } catch (error) {
      await ctx.failOperation(input.operationId, error, operation.claimOwner);
      throw error;
    }
  }

  async function performCancelIntegration(input: {
    group: CoordinationGroupRow;
    plan: CoordinationIntegrationPlanRow;
    rationale?: string;
  }): Promise<CoordinationIntegrationResult> {
    const { group, plan } = input;
    if (plan.status === "landed" || plan.status === "landed_recheck_failed") {
      throw new CoordinationError("conflict", "集成已落地，不能取消");
    }
    if (plan.status === "cancelled") {
      return { integration: await requireIntegration(repo, group.groupId) };
    }
    const orders = await repo.listWorkOrdersForPlan(plan.planId);
    if (
      plan.status === "landing" ||
      orders.some((order) => order.kind === "land" && !isTerminalWorkOrderStatus(order.status))
    ) {
      throw new CoordinationError("conflict", "落地执行中不能取消集成");
    }
    for (const order of orders) {
      if (isTerminalWorkOrderStatus(order.status)) continue;
      try {
        await workOrderEngine.cancelWorkOrder({
          groupId: group.groupId,
          workOrderId: order.workOrderId,
        });
      } catch (error) {
        ctx.logger?.warn?.("统筹：取消集成计划关联工单失败", error);
      }
    }
    const candidate = await repo.getLatestCandidateForPlan(plan.planId);
    if (candidate && candidate.status !== "superseded" && candidate.status !== "invalidated") {
      await repo.updateCandidate(candidate.candidateId, {
        status: "invalidated",
        updatedAt: now(),
      });
    }
    const landing = await repo.getLatestLandingForPlan(plan.planId);
    if (landing) {
      await repo.updateLanding(landing.landingId, {
        status: "cancelled",
        blockedReason: null,
        resultCode: "cancelled",
        updatedAt: now(),
      });
    }
    await repo.updateIntegrationPlan(plan.planId, {
      status: "cancelled",
      reason: null,
      failureKind: null,
      updatedAt: now(),
    });
    await audit({
      groupId: group.groupId,
      toolName: "cancelIntegration",
      args: { planId: plan.planId },
      ...(input.rationale !== undefined ? { rationale: input.rationale } : {}),
      resultCode: "ok",
      resultSummary: `取消集成计划 ${plan.planId}`,
    });
    return { integration: await requireIntegration(repo, group.groupId) };
  }

  return {
    async getIntegrationStatus(rawInput: unknown): Promise<CoordinationIntegrationStatusResult> {
      const input = parseInput(getIntegrationStatusInputSchema, rawInput);
      const group = await requireGroup(repo, input.groupId);
      return { integration: await loadIntegration(repo, group.groupId) };
    },

    async authorizeLanding(rawInput: unknown): Promise<CoordinationIntegrationResult> {
      const input = parseInput(authorizeLandingInputSchema, rawInput);
      const payload = { ...input, operationId: undefined };
      return withOperation(
        {
          ...(input.operationId ? { operationId: input.operationId } : {}),
          kind: "authorize_landing",
          payload,
        },
        async () => {
          const group = await requireGroup(repo, input.groupId);
          if (!group.enabled || group.status !== "active" || group.mode !== "delegated") {
            throw new CoordinationError("disabled", "圆桌已结束、停用或仅建议，不能授权落地");
          }
          const plan = await requirePlan(repo, group, input.planId);
          if (
            plan.version !== input.planVersion ||
            plan.targetBranch !== input.targetBranch ||
            plan.baseCommit !== input.expectedBaseCommit
          ) {
            throw new CoordinationError("conflict", "授权参数与当前计划快照不一致，请刷新后重试");
          }
          if (plan.status !== "verified" && plan.status !== "pending_landing") {
            throw new CoordinationError("conflict", "当前集成计划状态不能授权落地");
          }
          const candidate = await repo.getLatestCandidateForPlan(plan.planId);
          if (
            !candidate ||
            candidate.status !== "verified" ||
            candidate.planVersion !== plan.version ||
            !candidate.candidateCommit ||
            !candidate.executionKey
          ) {
            throw new CoordinationError("conflict", "当前候选未通过验证或已失效，不能授权落地");
          }
          const at = now();
          const landing = await ensureLandingRowForPlan({ repo, plan, candidate, at });
          const previous = parseAuthorizationJson(landing.authorizationJson);
          const authorization: CoordinationLandingAuthorization = {
            targetBranch: input.targetBranch,
            expectedBaseCommit: input.expectedBaseCommit,
            planVersion: input.planVersion,
            authVersion: (previous?.authVersion ?? 0) + 1,
            authorizedBy: "human",
            authorizedAt: at,
          };
          await repo.updateLanding(landing.landingId, {
            status: "pending_landing",
            authorizationJson: JSON.stringify(authorization),
            blockedReason: null,
            resultCode: null,
            updatedAt: at,
          });
          await repo.updateIntegrationPlan(plan.planId, {
            status: "pending_landing",
            reason: null,
            failureKind: null,
            updatedAt: at,
          });
          await audit({
            groupId: group.groupId,
            toolName: "authorizeLanding",
            args: {
              groupId: group.groupId,
              planId: plan.planId,
              planVersion: plan.version,
              targetBranch: input.targetBranch,
              expectedBaseCommit: input.expectedBaseCommit,
            },
            ...(input.rationale !== undefined ? { rationale: input.rationale } : {}),
            resultCode: "ok",
            resultSummary: `授权落地计划 ${plan.planId} v${plan.version} 到 ${input.targetBranch}@${input.expectedBaseCommit.slice(0, 12)}`,
          });
          return { integration: await requireIntegration(repo, group.groupId) };
        },
      );
    },

    async revokeLandingAuthorization(rawInput: unknown): Promise<CoordinationIntegrationResult> {
      const input = parseInput(revokeLandingAuthorizationInputSchema, rawInput);
      const payload = { ...input, operationId: undefined };
      return withOperation(
        {
          ...(input.operationId ? { operationId: input.operationId } : {}),
          kind: "revoke_landing_authorization",
          payload,
        },
        async () => {
          const group = await requireGroup(repo, input.groupId);
          const plan = await requirePlan(repo, group, input.planId);
          if (plan.status === "landed" || plan.status === "landed_recheck_failed") {
            throw new CoordinationError("conflict", "集成已落地，不能撤回落地授权");
          }
          if (plan.status === "landing") {
            throw new CoordinationError("conflict", "落地执行中不能撤回授权");
          }
          if (plan.status === "cancelled") {
            return { integration: await requireIntegration(repo, group.groupId) };
          }
          const at = now();
          const candidate = await repo.getLatestCandidateForPlan(plan.planId);
          const landing = candidate
            ? await ensureLandingRowForPlan({ repo, plan, candidate, at })
            : await repo.getLatestLandingForPlan(plan.planId);
          if (landing) {
            await repo.updateLanding(landing.landingId, {
              status: "pending_landing",
              authorizationJson: null,
              blockedReason: "authorization_stale",
              resultCode: null,
              updatedAt: at,
            });
          }
          await repo.updateIntegrationPlan(plan.planId, {
            status: "pending_landing",
            reason: "authorization_stale",
            failureKind: null,
            updatedAt: at,
          });
          await audit({
            groupId: group.groupId,
            toolName: "revokeLandingAuthorization",
            args: { groupId: group.groupId, planId: plan.planId },
            ...(input.rationale !== undefined ? { rationale: input.rationale } : {}),
            resultCode: "ok",
            resultSummary: `撤回集成计划 ${plan.planId} 的落地授权`,
          });
          return { integration: await requireIntegration(repo, group.groupId) };
        },
      );
    },

    async submitIntegrationDecision(rawInput: unknown): Promise<CoordinationIntegrationResult> {
      const input = parseInput(submitIntegrationDecisionInputSchema, rawInput);
      const payload = { ...input, operationId: undefined };
      return withOperation(
        {
          ...(input.operationId ? { operationId: input.operationId } : {}),
          kind: "submit_integration_decision",
          payload,
        },
        async () => {
          const group = await requireGroup(repo, input.groupId);
          const plan = await requirePlan(repo, group, input.planId);
          const rationale = input.rationale ?? input.note;
          if (input.decision === "cancel_integration") {
            return performCancelIntegration({ group, plan, rationale });
          }
          if (!group.enabled || group.status !== "active" || group.mode !== "delegated") {
            throw new CoordinationError("disabled", "圆桌已结束、停用或仅建议，不能提交集成决策");
          }
          const at = now();
          const inputs = await repo.listIntegrationInputs(plan.planId);
          const conflictInput = inputs.find((item) => item.status === "conflict");
          const candidate: CoordinationCandidateRow | null = await repo.getLatestCandidateForPlan(
            plan.planId,
          );
          if (input.decision === "accept_recommendation") {
            if (plan.status !== "merge_conflict" || !conflictInput) {
              throw new CoordinationError("conflict", "当前集成计划没有待接受的冲突建议");
            }
            const workspace = await repo.getLeaderWorkspace(group.groupId);
            if (!workspace || workspace.status !== "ready") {
              throw new CoordinationError("unavailable", "受管副本不可用，无法复核冲突处理");
            }
            const head = await concludeIntegrationConflictResolution({
              workspacePath: workspace.leaderWorkspacePath,
              inputCommit: conflictInput.commit,
            });
            await repo.updateIntegrationInput(conflictInput.inputId, {
              status: "merged",
              mergedCommit: head,
              updatedAt: at,
            });
            if (candidate) {
              await repo.updateCandidate(candidate.candidateId, {
                status: "building",
                conflictPaths: [],
                failureKind: null,
                updatedAt: at,
              });
            }
            await repo.updateIntegrationPlan(plan.planId, {
              status: "merging",
              reason: null,
              failureKind: null,
              updatedAt: at,
            });
            await audit({
              groupId: group.groupId,
              toolName: "submitIntegrationDecision",
              args: { planId: plan.planId, decision: input.decision },
              rationale,
              resultCode: "ok",
              resultSummary: `人类接受集成建议并收口冲突 ${conflictInput.inputId}`,
            });
            return { integration: await requireIntegration(repo, group.groupId) };
          }
          if (
            plan.status === "landed" ||
            plan.status === "landed_recheck_failed" ||
            plan.status === "cancelled"
          ) {
            throw new CoordinationError("conflict", "集成计划已结束，不能再要求返修");
          }
          const targetInput =
            conflictInput ??
            (inputs.length === 1
              ? inputs[0]!
              : (inputs.find((item) => item.status === "rework_required") ?? null));
          if (!targetInput) {
            throw new CoordinationError("conflict", "无法确定返修责任成员");
          }
          if (!group.leaderSessionId) {
            throw new CoordinationError("conflict", "圆桌缺少组长，无法派发返修");
          }
          const task = `人类决策要求返修：${input.note}`.slice(0, 4000);
          const idempotencyKey = `integration:decision:${plan.planId}:${plan.version}:${targetInput.sessionId}:${coordinationSha256Hex(input.note).slice(0, 16)}`;
          let delegated;
          try {
            delegated = await delegationEngine.delegate({
              group,
              leaderSessionId: group.leaderSessionId,
              sessionId: targetInput.sessionId,
              task,
              kind: "followup",
              requirement: { kind: "code", summary: "人类决策要求集成返修" },
              idempotencyKey,
            });
          } catch (error) {
            if (error instanceof CoordinationError) throw error;
            ctx.logger?.warn?.("统筹：人类决策返修派发失败", error);
            throw new CoordinationError("unavailable", "返修委派派发失败");
          }
          await repo.updateIntegrationInput(targetInput.inputId, {
            status: "rework_required",
            updatedAt: at,
          });
          if (candidate) {
            await repo.updateCandidate(candidate.candidateId, {
              status: "failed",
              failureKind: "code",
              reworkDelegationId: delegated.delegationId,
              updatedAt: at,
            });
          }
          await repo.updateIntegrationPlan(plan.planId, {
            status: "rework_pending",
            reason: plan.reason ?? "merge_conflict",
            failureKind: "code",
            reworkDelegationId: delegated.delegationId,
            updatedAt: at,
          });
          await audit({
            groupId: group.groupId,
            toolName: "submitIntegrationDecision",
            args: {
              planId: plan.planId,
              decision: input.decision,
              sessionId: targetInput.sessionId,
            },
            rationale,
            resultCode: "ok",
            resultSummary: `人类要求成员 ${targetInput.sessionId} 返修（${delegated.delegationId}）`,
          });
          return { integration: await requireIntegration(repo, group.groupId) };
        },
      );
    },

    async cancelIntegration(rawInput: unknown): Promise<CoordinationIntegrationResult> {
      const input = parseInput(cancelIntegrationInputSchema, rawInput);
      const payload = { ...input, operationId: undefined };
      return withOperation(
        {
          ...(input.operationId ? { operationId: input.operationId } : {}),
          kind: "cancel_integration",
          payload,
        },
        async () => {
          const group = await requireGroup(repo, input.groupId);
          const plan = await requirePlan(repo, group, input.planId);
          return performCancelIntegration({
            group,
            plan,
            ...(input.rationale !== undefined ? { rationale: input.rationale } : {}),
          });
        },
      );
    },
  };
}
