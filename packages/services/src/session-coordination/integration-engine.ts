import { randomUUID } from "node:crypto";
import {
  coordGetIntegrationInputSchema,
  coordResolveIntegrationConflictInputSchema,
  type CoordGetIntegrationOutput,
  type CoordResolveIntegrationConflictOutput,
  type CoordinationIsolationRunResult,
} from "@zcode/shared";
import { CoordinationError } from "#src/session-coordination/errors.js";
import {
  DEFAULT_WORK_ORDER_RESOURCE_POOL,
  parseInput,
} from "#src/session-coordination/execution-contracts.js";
import {
  computeIntegrationExecutionKey,
  integrationRowToPublic,
  type CoordinationCandidateRow,
  type CoordinationIntegrationInputRow,
  type CoordinationIntegrationPlanRow,
} from "#src/session-coordination/integration-contracts.js";
import {
  concludeIntegrationConflictResolution,
  ensureManagedWorkspaceIdentity,
  inspectIntegrationConflict,
  resolveIntegrationGitSource,
  resolveGitCommit,
  resolveMemberDeliveryCommit,
} from "#src/session-coordination/integration-git.js";
import type {
  CoordinationGroupRow,
  CoordinationLeaderWorkspaceRow,
  CoordinationRepo,
  CoordinationWorkOrderRow,
} from "#src/session-coordination/repo.js";
import {
  classifyStalePlan,
  orderedMembers,
  snapshotHasMissingCommit,
  snapshotMatchesPlan,
  terminalPlanStatus,
  workOrderResultCode,
  type IntegrationSnapshot,
  type SnapshotMember,
} from "#src/session-coordination/integration-snapshot.js";
import type { CoordinationDelegationEngine } from "#src/session-coordination/delegation-engine.js";
import { processIntegrationVerification } from "#src/session-coordination/integration-verification.js";
import { resolveCoordinationPolicy } from "#src/session-coordination/policy.js";
import type { CoordinationWorkOrderEngine } from "#src/session-coordination/work-order-engine.js";
import type { WorkOrderStepSettlementOutput } from "#src/session-coordination/work-order-step-settlement.js";

export interface CoordinationIntegrationEngineOptions {
  repo: CoordinationRepo;
  workOrderEngine: CoordinationWorkOrderEngine;
  delegationEngine?: CoordinationDelegationEngine;
  coordinationEnabled: () => boolean;
  now?: () => number;
  logger?: {
    debug?(message: string, data?: unknown): void;
    warn?(message: string, data?: unknown): void;
  };
}

interface FixedStepClassificationInput {
  order: CoordinationWorkOrderRow;
  runResult: CoordinationIsolationRunResult;
  cancelled: boolean;
  at: number;
  hasRemainingSteps: boolean;
}

/**
 * D1 集成引擎：按组成员交付提交顺序试合生成候选、保留冲突现场、校验输入变化使旧结论失效。
 * 所有持久化写入只经 CoordinationRepo 的集成仓储方法。
 */
export class CoordinationIntegrationEngine {
  private readonly now: () => number;

  constructor(private readonly options: CoordinationIntegrationEngineOptions) {
    this.now = options.now ?? (() => Date.now());
  }

  private get repo(): CoordinationRepo {
    return this.options.repo;
  }

  private get workOrderEngine(): CoordinationWorkOrderEngine {
    return this.options.workOrderEngine;
  }

  async tickGroup(group: CoordinationGroupRow, at = this.now()): Promise<void> {
    if (!this.options.coordinationEnabled()) return;
    const freshGroup = (await this.repo.getGroup(group.groupId)) ?? group;
    if (!freshGroup.enabled || freshGroup.status !== "active" || freshGroup.mode !== "delegated") {
      return;
    }
    const latest = await this.repo.getLatestIntegrationPlan(freshGroup.groupId);
    if (latest && terminalPlanStatus(latest.status)) return;
    const snapshot = await this.deriveSnapshot(freshGroup);
    if (!snapshot) return;
    if (snapshot.members.length === 0) return;

    let plan = latest;
    let inputs: CoordinationIntegrationInputRow[] = plan
      ? await this.repo.listIntegrationInputs(plan.planId)
      : [];

    if (plan) {
      if (plan.status === "blocked" && plan.reason === "commit_missing") {
        if (snapshotHasMissingCommit(snapshot)) return;
      }
      if (plan.status === "blocked" && plan.reason !== "commit_missing") {
        if (snapshotMatchesPlan(plan, inputs, snapshot)) return;
      }
      if (
        plan.status === "rework_pending" ||
        plan.status === "pending_landing" ||
        plan.status === "verified"
      ) {
        if (snapshotMatchesPlan(plan, inputs, snapshot)) return;
      }
      if (!snapshotMatchesPlan(plan, inputs, snapshot)) {
        const stale = classifyStalePlan(plan, snapshot);
        await this.repo.updateIntegrationPlan(plan.planId, {
          status: "stale",
          ...stale,
          updatedAt: at,
        });
        const staleCandidate = await this.repo.getLatestCandidateForPlan(plan.planId);
        if (
          staleCandidate &&
          staleCandidate.status !== "superseded" &&
          staleCandidate.status !== "invalidated"
        ) {
          const keepCodeFailure =
            staleCandidate.status === "failed" && staleCandidate.failureKind === "code";
          await this.repo.updateCandidate(staleCandidate.candidateId, {
            status: "invalidated",
            ...(keepCodeFailure ? {} : { failureKind: stale.failureKind }),
            updatedAt: at,
          });
        }
        const created = await this.createPlanVersion(freshGroup, snapshot, plan.version + 1, at);
        plan = created.plan;
        inputs = created.inputs;
      }
    } else {
      const created = await this.createPlanVersion(freshGroup, snapshot, 1, at);
      plan = created.plan;
      inputs = created.inputs;
    }

    if (!plan) return;
    if (plan.status === "blocked" || plan.status === "stale" || plan.status === "cancelled") {
      return;
    }
    if (
      plan.status === "verified" ||
      plan.status === "rework_pending" ||
      plan.status === "pending_landing"
    ) {
      return;
    }
    if (freshGroup.pausedAt !== null) return;
    if (plan.status === "verifying") {
      const candidate = await this.repo.getLatestCandidateForPlan(plan.planId);
      if (candidate) {
        await processIntegrationVerification({
          deps: {
            repo: this.repo,
            workOrderEngine: this.workOrderEngine,
            ...(this.options.delegationEngine
              ? { delegationEngine: this.options.delegationEngine }
              : {}),
            ...(this.options.logger ? { logger: this.options.logger } : {}),
          },
          group: freshGroup,
          plan,
          candidate,
          inputs,
          snapshot,
          at,
        });
      }
      return;
    }

    if (plan.status === "collecting") {
      if (inputs.some((item) => item.commit.length === 0)) {
        await this.repo.updateIntegrationPlan(plan.planId, {
          status: "blocked",
          reason: "commit_missing",
          failureKind: "environment",
          updatedAt: at,
        });
        return;
      }
      if (!plan.gateConfigVersion) {
        const gateReason = snapshot.gateReason ?? "gate_missing";
        if (plan.reason !== gateReason) {
          await this.repo.updateIntegrationPlan(plan.planId, {
            reason: gateReason,
            updatedAt: at,
          });
        }
        return;
      }
      const updated = await this.repo.updateIntegrationPlan(plan.planId, {
        status: "merging",
        reason: null,
        failureKind: null,
        updatedAt: at,
      });
      plan = updated ?? { ...plan, status: "merging", reason: null, failureKind: null };
    }

    if (plan.status === "merging") {
      await this.processMerging(freshGroup, plan, inputs, at);
      return;
    }
    if (plan.status === "merge_conflict") {
      // 冲突现场保留，等待统筹调用 CoordResolveIntegrationConflict 或人类决策。
      return;
    }
  }

  private async deriveSnapshot(group: CoordinationGroupRow): Promise<IntegrationSnapshot | null> {
    const gitSource = await resolveIntegrationGitSource(group.workspacePath);
    if (!gitSource) return null;
    const checkStatus = await this.workOrderEngine.getCheckConfigStatusForGroup(group);
    let gateConfigVersion: string | null = null;
    let gateReason: "gate_missing" | "gate_pending" | null = null;
    if (!checkStatus.configured || !checkStatus.valid) {
      gateReason = "gate_missing";
    } else if (checkStatus.pendingApproval || !checkStatus.approved) {
      gateReason = "gate_pending";
    } else {
      gateConfigVersion = checkStatus.approvedVersion ?? checkStatus.currentVersion ?? null;
      if (!gateConfigVersion) gateReason = "gate_missing";
    }
    const [members, delegations] = await Promise.all([
      this.repo.listMembers(group.groupId),
      this.repo.listDelegations(group.groupId),
    ]);
    const ordered = orderedMembers(members, delegations);
    const snapshotMembers: SnapshotMember[] = [];
    for (const member of ordered) {
      const resolved = await resolveMemberDeliveryCommit({
        sourceRepoPath: group.workspacePath,
        branchName: member.branchName,
        worktreePath: member.worktreePath,
      });
      snapshotMembers.push({
        sessionId: member.sessionId,
        delegationId: member.delegationId,
        branchName: resolved.branchName,
        commit: resolved.commit,
      });
    }
    return {
      targetBranch: gitSource.targetBranch,
      baseCommit: gitSource.baseCommit,
      gateConfigVersion,
      gateReason,
      members: snapshotMembers,
    };
  }

  private async createPlanVersion(
    group: CoordinationGroupRow,
    snapshot: IntegrationSnapshot,
    version: number,
    at: number,
  ): Promise<{
    plan: CoordinationIntegrationPlanRow;
    inputs: CoordinationIntegrationInputRow[];
  }> {
    const planId = `plan-${randomUUID()}`;
    const missing = snapshotHasMissingCommit(snapshot);
    const policy = resolveCoordinationPolicy(JSON.stringify(group.policy));
    const tooManyInputs = snapshot.members.length > policy.maxIntegrationInputs;
    const status = missing || tooManyInputs ? "blocked" : "collecting";
    const plan: CoordinationIntegrationPlanRow = {
      planId,
      groupId: group.groupId,
      version,
      status,
      targetBranch: snapshot.targetBranch,
      baseCommit: snapshot.baseCommit,
      gateConfigVersion: snapshot.gateConfigVersion,
      failureKind: missing || tooManyInputs ? "environment" : null,
      reason: missing
        ? "commit_missing"
        : tooManyInputs
          ? "inputs_incomplete"
          : snapshot.gateReason,
      reworkDelegationId: null,
      createdAt: at,
      updatedAt: at,
    };
    const inputs: CoordinationIntegrationInputRow[] = snapshot.members.map((member, index) => ({
      inputId: `in-${randomUUID()}`,
      planId,
      planVersion: version,
      orderIndex: index + 1,
      sessionId: member.sessionId,
      delegationId: member.delegationId,
      commit: member.commit ?? "",
      branchName: member.branchName,
      status: "pending",
      mergedCommit: null,
      createdAt: at,
      updatedAt: at,
    }));
    const created = await this.repo.createIntegrationPlanWithInputs({ plan, inputs });
    return { plan: created.plan, inputs: created.inputs };
  }

  private async ensureWorkspaceForPlan(
    group: CoordinationGroupRow,
    plan: CoordinationIntegrationPlanRow,
    fresh: boolean,
  ): Promise<CoordinationLeaderWorkspaceRow> {
    if (!plan.baseCommit) {
      throw new CoordinationError("unavailable", "集成计划缺少基线提交");
    }
    const existing = await this.repo.getLeaderWorkspace(group.groupId);
    let workspace: CoordinationLeaderWorkspaceRow;
    if (fresh) {
      workspace = (
        await this.workOrderEngine.refreshLeaderWorkspace(group, {
          expectedBaseCommit: plan.baseCommit,
          force: true,
        })
      ).workspace;
    } else if (existing && existing.status === "ready" && existing.baseCommit === plan.baseCommit) {
      workspace = await this.workOrderEngine.ensureLeaderWorkspace(group);
    } else {
      workspace = (
        await this.workOrderEngine.refreshLeaderWorkspace(group, {
          expectedBaseCommit: plan.baseCommit,
        })
      ).workspace;
    }
    await ensureManagedWorkspaceIdentity(workspace.leaderWorkspacePath);
    return workspace;
  }

  private async processMerging(
    group: CoordinationGroupRow,
    plan: CoordinationIntegrationPlanRow,
    inputs: CoordinationIntegrationInputRow[],
    at: number,
  ): Promise<void> {
    const leaderSessionId = group.leaderSessionId;
    if (!leaderSessionId) {
      await this.repo.updateIntegrationPlan(plan.planId, {
        status: "blocked",
        reason: "isolation_unavailable",
        failureKind: "environment",
        updatedAt: at,
      });
      return;
    }
    let candidate = await this.repo.getLatestCandidateForPlan(plan.planId);
    if (!candidate) {
      const nowCandidate: CoordinationCandidateRow = {
        candidateId: `cand-${randomUUID()}`,
        planId: plan.planId,
        planVersion: plan.version,
        status: "building",
        baseCommit: plan.baseCommit ?? "",
        candidateCommit: null,
        gateConfigVersion: plan.gateConfigVersion,
        executionKey: null,
        inputCommits: inputs.map((item) => item.commit),
        conflictPaths: [],
        failureKind: null,
        reworkDelegationId: null,
        reworkAttempt: 0,
        failureSignature: null,
        createdAt: at,
        updatedAt: at,
      };
      candidate = await this.repo.createCandidate(nowCandidate);
    }
    const workOrders = await this.repo.listWorkOrdersForPlan(plan.planId);
    const mergedCount = inputs.filter((item) => item.status === "merged").length;
    const fresh = workOrders.length === 0 && mergedCount === 0;

    for (const input of inputs) {
      if (input.status === "merged" || input.status === "skipped") continue;
      if (input.status === "conflict") {
        await this.repo.updateIntegrationPlan(plan.planId, {
          status: "merge_conflict",
          reason: "merge_conflict",
          failureKind: "conflict",
          updatedAt: at,
        });
        return;
      }
      const idempotencyKey = `integration:merge:${plan.planId}:${input.inputId}:${input.commit}`;
      const existingOrder = await this.repo.getWorkOrderByIdempotencyKey(idempotencyKey);
      if (!existingOrder) {
        const workspace = await this.ensureWorkspaceForPlan(group, plan, fresh);
        const workOrderId = `wo-${randomUUID()}`;
        const runId = `run-${randomUUID()}`;
        const params = {
          planId: plan.planId,
          planVersion: plan.version,
          inputId: input.inputId,
          orderIndex: input.orderIndex,
          commit: input.commit,
          candidateId: candidate.candidateId,
        };
        await this.repo.enqueueWorkOrder({
          workOrderId,
          groupId: group.groupId,
          kind: "merge",
          title: `集成试合：${input.sessionId} ${input.commit.slice(0, 12)}`,
          recipeId: "builtin:merge",
          idempotencyKey,
          paramsJson: JSON.stringify(params),
          rationale: `集成计划 ${plan.planId} 自动顺序试合输入 ${input.inputId}`,
          requestedBySessionId: leaderSessionId,
          resourcePool: DEFAULT_WORK_ORDER_RESOURCE_POOL,
          logRoot: this.workOrderEngine.workOrderLogRoot ?? null,
          planId: plan.planId,
          planVersion: plan.version,
          candidateId: candidate.candidateId,
          executionKey: null,
          gateConfigVersion: plan.gateConfigVersion,
          createdAt: at,
          steps: [
            {
              runId,
              stepIndex: 0,
              label: `试合 ${input.sessionId}`,
              argvJson: JSON.stringify(["git", "merge", "--no-ff", "--no-edit", input.commit]),
              cwd: workspace.leaderWorkspacePath,
            },
          ],
        });
        return;
      }
      if (
        existingOrder.status === "queued" ||
        existingOrder.status === "waiting_resource" ||
        existingOrder.status === "running"
      ) {
        return;
      }
      if (existingOrder.status === "succeeded") {
        const workspace = await this.repo.getLeaderWorkspace(group.groupId);
        const head =
          (workspace ? await resolveGitCommit(workspace.leaderWorkspacePath, "HEAD") : null) ??
          plan.baseCommit ??
          input.commit;
        await this.repo.updateIntegrationInput(input.inputId, {
          status: "merged",
          mergedCommit: head,
          updatedAt: at,
        });
        continue;
      }
      if (
        existingOrder.status === "failed" &&
        workOrderResultCode(existingOrder) === "merge_conflict"
      ) {
        const workspace = await this.repo.getLeaderWorkspace(group.groupId);
        const scene = workspace
          ? await inspectIntegrationConflict(workspace.leaderWorkspacePath)
          : { conflictPaths: [], mergeHead: false };
        const conflictPaths = scene.conflictPaths;
        await this.repo.updateIntegrationInput(input.inputId, {
          status: "conflict",
          updatedAt: at,
        });
        await this.repo.updateCandidate(candidate.candidateId, {
          status: "merge_conflict",
          conflictPaths,
          failureKind: "conflict",
          updatedAt: at,
        });
        await this.repo.updateIntegrationPlan(plan.planId, {
          status: "merge_conflict",
          reason: "merge_conflict",
          failureKind: "conflict",
          updatedAt: at,
        });
        return;
      }
      await this.repo.updateCandidate(candidate.candidateId, {
        status: "needs_review",
        failureKind: "environment",
        updatedAt: at,
      });
      await this.repo.updateIntegrationPlan(plan.planId, {
        status: "blocked",
        reason: "merge_failed",
        failureKind: "environment",
        updatedAt: at,
      });
      return;
    }

    const workspace = await this.repo.getLeaderWorkspace(group.groupId);
    if (!workspace || workspace.status !== "ready") {
      await this.repo.updateIntegrationPlan(plan.planId, {
        status: "blocked",
        reason: "isolation_unavailable",
        failureKind: "environment",
        updatedAt: at,
      });
      return;
    }
    const head =
      (await resolveGitCommit(workspace.leaderWorkspacePath, "HEAD")) ?? plan.baseCommit ?? "";
    const probe = await this.workOrderEngine.probeExecution();
    const gateConfigVersion = plan.gateConfigVersion ?? "";
    const executionKey =
      head && gateConfigVersion && plan.baseCommit
        ? computeIntegrationExecutionKey({
            planVersion: plan.version,
            candidateCommit: head,
            gateConfigVersion,
            baseCommit: plan.baseCommit,
            isolationKind: probe.kind ?? "unknown",
          })
        : null;
    if (executionKey) {
      const duplicate = await this.repo.getCandidateByExecutionKey(executionKey);
      if (duplicate && duplicate.candidateId !== candidate.candidateId) {
        await this.repo.updateCandidate(candidate.candidateId, {
          status: "superseded",
          updatedAt: at,
        });
        await this.repo.updateIntegrationPlan(plan.planId, {
          status: "blocked",
          reason: "merge_failed",
          failureKind: "unknown",
          updatedAt: at,
        });
        return;
      }
    }
    await this.repo.updateCandidate(candidate.candidateId, {
      status: "ready",
      candidateCommit: head,
      executionKey,
      gateConfigVersion: plan.gateConfigVersion,
      conflictPaths: [],
      failureKind: null,
      updatedAt: at,
    });
    await this.repo.updateIntegrationPlan(plan.planId, {
      status: "verifying",
      reason: null,
      failureKind: null,
      updatedAt: at,
    });
  }

  async getIntegration(
    group: CoordinationGroupRow,
    rawInput: unknown,
  ): Promise<CoordGetIntegrationOutput> {
    const input = parseInput(coordGetIntegrationInputSchema, rawInput);
    let plan: CoordinationIntegrationPlanRow | null = null;
    if (input.planId) {
      plan = await this.repo.getIntegrationPlan(input.planId);
      if (!plan || plan.groupId !== group.groupId) {
        throw new CoordinationError("not_found", "集成计划不存在");
      }
    } else {
      plan = await this.repo.getLatestIntegrationPlan(group.groupId);
    }
    if (!plan) return {};
    const [inputs, candidate, landing] = await Promise.all([
      this.repo.listIntegrationInputs(plan.planId),
      this.repo.getLatestCandidateForPlan(plan.planId),
      this.repo.getLatestLandingForPlan(plan.planId),
    ]);
    return {
      integration: integrationRowToPublic({
        plan,
        inputs,
        candidate: candidate ?? undefined,
        landing: landing ?? undefined,
      }),
    };
  }

  async resolveIntegrationConflict(input: {
    group: CoordinationGroupRow;
    callerSessionId: string;
    rawInput: unknown;
  }): Promise<CoordResolveIntegrationConflictOutput> {
    const parsed = parseInput(coordResolveIntegrationConflictInputSchema, input.rawInput);
    const group = (await this.repo.getGroup(input.group.groupId)) ?? input.group;
    if (group.leaderSessionId !== input.callerSessionId) {
      throw new CoordinationError("forbidden", "调用会话不是本桌当前组长");
    }
    if (!group.enabled || group.status !== "active" || group.mode !== "delegated") {
      throw new CoordinationError("disabled", "圆桌已结束、停用或仅建议，不能处理集成冲突");
    }
    const plan = await this.repo.getIntegrationPlan(parsed.planId);
    if (!plan || plan.groupId !== group.groupId) {
      throw new CoordinationError("not_found", "集成计划不存在");
    }
    if (plan.status !== "merge_conflict") {
      throw new CoordinationError("conflict", "集成计划不在合并冲突状态");
    }
    const inputs = await this.repo.listIntegrationInputs(plan.planId);
    const conflictInput = inputs.find((item) => item.status === "conflict");
    if (!conflictInput) {
      throw new CoordinationError("conflict", "找不到待处理的冲突输入");
    }
    const candidate = await this.repo.getLatestCandidateForPlan(plan.planId);
    const at = this.now();
    if (parsed.resolution === "needs_human") {
      if (candidate) {
        await this.repo.updateCandidate(candidate.candidateId, {
          status: "needs_review",
          failureKind: "conflict",
          updatedAt: at,
        });
      }
      await this.repo.updateIntegrationPlan(plan.planId, {
        status: "merge_conflict",
        reason: "merge_conflict",
        failureKind: "conflict",
        updatedAt: at,
      });
      return {
        integration: (await this.getIntegration(group, { planId: plan.planId })).integration!,
      };
    }
    const workspace = await this.repo.getLeaderWorkspace(group.groupId);
    if (!workspace || workspace.status !== "ready") {
      throw new CoordinationError("unavailable", "受管副本不可用，无法复核冲突处理");
    }
    const head = await concludeIntegrationConflictResolution({
      workspacePath: workspace.leaderWorkspacePath,
      inputCommit: conflictInput.commit,
    });
    await this.repo.updateIntegrationInput(conflictInput.inputId, {
      status: "merged",
      mergedCommit: head,
      updatedAt: at,
    });
    if (candidate) {
      await this.repo.updateCandidate(candidate.candidateId, {
        status: "building",
        conflictPaths: [],
        failureKind: null,
        updatedAt: at,
      });
    }
    await this.repo.updateIntegrationPlan(plan.planId, {
      status: "merging",
      reason: null,
      failureKind: null,
      updatedAt: at,
    });
    return {
      integration: (await this.getIntegration(group, { planId: plan.planId })).integration!,
    };
  }

  /** 工单运行时在结算 merge/land 步骤前调用；非固定 argv 工单返回 undefined 走通用分类。 */
  async classifyFixedStep(
    input: FixedStepClassificationInput,
  ): Promise<WorkOrderStepSettlementOutput | undefined> {
    const { order, runResult, cancelled, at, hasRemainingSteps } = input;
    if (order.kind !== "merge" && order.kind !== "land") return undefined;
    if (cancelled) {
      return {
        status: "cancelled",
        resultCode: "cancelled",
        summary: "步骤已取消",
        workOrder: {
          status: "cancelled",
          waitingReason: null,
          resultJson: JSON.stringify({ resultCode: "cancelled" }),
          finishedAt: at,
        },
      };
    }
    if (runResult.status === "timed_out") {
      return {
        status: "needs_review",
        resultCode: "timed_out",
        summary: "步骤超时，不再自动重试",
        workOrder: {
          status: "needs_review",
          waitingReason: "timed_out",
          resultJson: JSON.stringify({ resultCode: "timed_out" }),
          finishedAt: at,
        },
      };
    }
    if (runResult.status === "spawn_failed") {
      return {
        status: "failed",
        resultCode: "spawn_failed",
        summary: "执行进程启动失败",
        workOrder: {
          status: "failed",
          waitingReason: null,
          resultJson: JSON.stringify({ resultCode: "spawn_failed" }),
          finishedAt: at,
        },
      };
    }
    if (runResult.exitCode === 0) {
      if (!hasRemainingSteps) {
        return {
          status: "succeeded",
          resultCode: null,
          summary: "退出码 0",
          workOrder: {
            status: "succeeded",
            waitingReason: null,
            resultJson: JSON.stringify({ evidenceKind: "diagnostic" }),
            finishedAt: at,
          },
        };
      }
      return {
        status: "succeeded",
        resultCode: null,
        summary: "退出码 0",
        continueNext: true,
      };
    }
    if (order.kind === "merge") {
      const workspace = await this.repo.getLeaderWorkspace(order.groupId);
      const scene = workspace
        ? await inspectIntegrationConflict(workspace.leaderWorkspacePath)
        : { conflictPaths: [], mergeHead: false };
      if (scene.conflictPaths.length > 0 || scene.mergeHead) {
        const summary =
          scene.conflictPaths.length > 0
            ? `合并冲突：${scene.conflictPaths.join(", ")}`
            : "合并冲突：存在未解决的合并状态";
        return {
          status: "failed",
          resultCode: "merge_conflict",
          summary,
          workOrder: {
            status: "failed",
            waitingReason: null,
            resultJson: JSON.stringify({
              resultCode: "merge_conflict",
              summary,
              conflictPaths: scene.conflictPaths,
            }),
            finishedAt: at,
          },
        };
      }
      const summary = `合并失败（退出码 ${runResult.exitCode === null ? "null" : String(runResult.exitCode)}）`;
      return {
        status: "failed",
        resultCode: "merge_failed",
        summary,
        workOrder: {
          status: "failed",
          waitingReason: null,
          resultJson: JSON.stringify({ resultCode: "merge_failed", summary }),
          finishedAt: at,
        },
      };
    }
    const summary = `落地失败（退出码 ${runResult.exitCode === null ? "null" : String(runResult.exitCode)}）`;
    return {
      status: "failed",
      resultCode: "landing_blocked",
      summary,
      workOrder: {
        status: "failed",
        waitingReason: null,
        resultJson: JSON.stringify({ resultCode: "landing_blocked", summary }),
        finishedAt: at,
      },
    };
  }
}
