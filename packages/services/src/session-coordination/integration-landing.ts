import { randomUUID } from "node:crypto";
import {
  DEFAULT_WORK_ORDER_RESOURCE_POOL,
  isTerminalWorkOrderStatus,
} from "#src/session-coordination/execution-contracts.js";
import {
  ensureCommitAvailableInTarget,
  resolveGitCommit,
  resolveIntegrationGitSource,
} from "#src/session-coordination/integration-git.js";
import type {
  CoordinationCandidateRow,
  CoordinationIntegrationPlanRow,
  CoordinationLandingRow,
} from "#src/session-coordination/integration-contracts.js";
import {
  applyLandingBlocker,
  buildLandingPostMergeSteps,
  diagnoseLandingPrecondition,
  ensureLandingRowForPlan,
  landOrderIdempotencyKey,
  validateLandingAuthorization,
  type IntegrationLandingDeps,
} from "#src/session-coordination/integration-landing-core.js";
import { workOrderResultCode } from "#src/session-coordination/integration-snapshot.js";
import type {
  CoordinationGroupRow,
  CoordinationRepo,
  CoordinationWorkOrderRow,
} from "#src/session-coordination/repo.js";

export {
  applyLandingBlocker,
  buildLandingPostMergeSteps,
  diagnoseLandingPrecondition,
  ensureLandingRowForPlan,
  invalidateLandingAuthorizationForGroup,
  landOrderIdempotencyKey,
  validateLandingAuthorization,
} from "#src/session-coordination/integration-landing-core.js";
export type {
  IntegrationLandingDeps,
  LandingAuthorizationCheck,
  LandingBlocker,
  LandingBlockerReason,
  LandingPostMergeStep,
  LandingPreconditionOk,
  LandingPreconditionResult,
} from "#src/session-coordination/integration-landing-core.js";

function parseLandingParams(order: CoordinationWorkOrderRow): Record<string, unknown> {
  try {
    const parsed = JSON.parse(order.paramsJson) as unknown;
    return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

function hasPostMergeSteps(order: CoordinationWorkOrderRow): boolean {
  const params = parseLandingParams(order);
  const steps = Array.isArray(params.steps) ? params.steps : [];
  return steps.length > 0;
}

async function markLandingInProgress(input: {
  repo: CoordinationRepo;
  plan: CoordinationIntegrationPlanRow;
  landing: CoordinationLandingRow;
  at: number;
}): Promise<void> {
  const { repo, plan, landing, at } = input;
  if (plan.status !== "landing" || plan.reason !== null || plan.failureKind !== null) {
    await repo.updateIntegrationPlan(plan.planId, {
      status: "landing",
      reason: null,
      failureKind: null,
      updatedAt: at,
    });
  }
  if (
    landing.status !== "landing" ||
    landing.blockedReason !== null ||
    landing.resultCode !== null
  ) {
    await repo.updateLanding(landing.landingId, {
      status: "landing",
      beforeCommit: landing.beforeCommit ?? plan.baseCommit,
      startedAt: landing.startedAt ?? at,
      attempts: landing.attempts > 0 ? landing.attempts : 1,
      blockedReason: null,
      resultCode: null,
      updatedAt: at,
    });
  }
}

async function finalizeLanded(input: {
  repo: CoordinationRepo;
  plan: CoordinationIntegrationPlanRow;
  landing: CoordinationLandingRow;
  head: string | null;
  order: CoordinationWorkOrderRow;
  at: number;
}): Promise<void> {
  const { repo, plan, landing, head, order, at } = input;
  await repo.updateLanding(landing.landingId, {
    status: "landed",
    ...(head ? { afterCommit: head } : {}),
    blockedReason: null,
    resultCode: null,
    finishedAt: order.finishedAt ?? at,
    updatedAt: at,
  });
  await repo.updateIntegrationPlan(plan.planId, {
    status: "landed",
    reason: null,
    failureKind: null,
    updatedAt: at,
  });
}

async function finalizeRecheckFailed(input: {
  repo: CoordinationRepo;
  plan: CoordinationIntegrationPlanRow;
  landing: CoordinationLandingRow;
  head: string;
  order: CoordinationWorkOrderRow;
  at: number;
}): Promise<void> {
  const { repo, plan, landing, head, order, at } = input;
  await repo.updateLanding(landing.landingId, {
    status: "landed_recheck_failed",
    afterCommit: head,
    blockedReason: null,
    resultCode: "landing_recheck_failed",
    finishedAt: order.finishedAt ?? at,
    updatedAt: at,
  });
  await repo.updateIntegrationPlan(plan.planId, {
    status: "landed_recheck_failed",
    reason: null,
    failureKind: null,
    updatedAt: at,
  });
}

async function finalizeOutcomeUnknown(input: {
  repo: CoordinationRepo;
  plan: CoordinationIntegrationPlanRow;
  landing: CoordinationLandingRow;
  head: string | null;
  order?: CoordinationWorkOrderRow;
  at: number;
}): Promise<void> {
  const { repo, plan, landing, head, order, at } = input;
  await repo.updateLanding(landing.landingId, {
    status: "needs_review",
    ...(head ? { afterCommit: head } : {}),
    blockedReason: "outcome_unknown",
    resultCode: "landing_unknown",
    ...(order ? { finishedAt: order.finishedAt ?? at } : {}),
    updatedAt: at,
  });
  await repo.updateIntegrationPlan(plan.planId, {
    status: "blocked",
    reason: "outcome_unknown",
    failureKind: "unknown",
    updatedAt: at,
  });
}

async function reconcileLandingOrder(input: {
  deps: IntegrationLandingDeps;
  group: CoordinationGroupRow;
  plan: CoordinationIntegrationPlanRow;
  candidate: CoordinationCandidateRow;
  landing: CoordinationLandingRow;
  order: CoordinationWorkOrderRow;
  at: number;
}): Promise<void> {
  const { deps, group, plan, candidate, landing, order, at } = input;
  const { repo } = deps;
  const gitSource = await resolveIntegrationGitSource(group.workspacePath);
  const head = gitSource ? await resolveGitCommit(gitSource.repoRoot, "HEAD") : null;
  const candidateCommit = candidate.candidateCommit;
  const resultCode = workOrderResultCode(order);
  if (order.status === "succeeded") {
    if (head && candidateCommit && head === candidateCommit) {
      await finalizeLanded({ repo, plan, landing, head, order, at });
    } else {
      await finalizeOutcomeUnknown({ repo, plan, landing, head, order, at });
    }
    return;
  }
  if (head && candidateCommit && head === candidateCommit) {
    if (resultCode === "landing_recheck_failed" || hasPostMergeSteps(order)) {
      await finalizeRecheckFailed({ repo, plan, landing, head, order, at });
    } else {
      await finalizeLanded({ repo, plan, landing, head, order, at });
    }
    return;
  }
  const freshPlan = (await repo.getIntegrationPlan(plan.planId)) ?? plan;
  const freshCandidate =
    (await repo.getCandidate(candidate.candidateId)) ??
    (await repo.getLatestCandidateForPlan(plan.planId)) ??
    candidate;
  const freshLanding =
    (await repo.getLandingByCandidate({
      groupId: landing.groupId,
      planVersion: landing.planVersion,
      candidateId: landing.candidateId,
    })) ?? landing;
  const diagnosis = await diagnoseLandingPrecondition({
    repo,
    group,
    plan: freshPlan,
    candidate: freshCandidate,
    landing: freshLanding,
  });
  if (!diagnosis.ok) {
    await applyLandingBlocker({
      repo,
      plan: freshPlan,
      landing: freshLanding,
      blocker: { reason: diagnosis.reason, summary: diagnosis.summary },
      at,
    });
    return;
  }
  if (resultCode === "landing_blocked") {
    await applyLandingBlocker({
      repo,
      plan: freshPlan,
      landing: freshLanding,
      blocker: { reason: "non_fast_forward", summary: "目标仓库未接受快进合入，目标引用保持不变" },
      at,
    });
    return;
  }
  await finalizeOutcomeUnknown({ repo, plan: freshPlan, landing: freshLanding, head, order, at });
}

async function reconcileMissingLandingOrder(input: {
  deps: IntegrationLandingDeps;
  group: CoordinationGroupRow;
  plan: CoordinationIntegrationPlanRow;
  candidate: CoordinationCandidateRow;
  landing: CoordinationLandingRow;
  at: number;
}): Promise<void> {
  const { deps, group, plan, candidate, landing, at } = input;
  const { repo } = deps;
  const gitSource = await resolveIntegrationGitSource(group.workspacePath);
  const head = gitSource ? await resolveGitCommit(gitSource.repoRoot, "HEAD") : null;
  if (head && candidate.candidateCommit && head === candidate.candidateCommit) {
    await repo.updateLanding(landing.landingId, {
      status: "landed",
      afterCommit: head,
      blockedReason: null,
      resultCode: null,
      finishedAt: at,
      updatedAt: at,
    });
    await repo.updateIntegrationPlan(plan.planId, {
      status: "landed",
      reason: null,
      failureKind: null,
      updatedAt: at,
    });
    return;
  }
  await finalizeOutcomeUnknown({ repo, plan, landing, head, at });
}

export async function processIntegrationLanding(input: {
  deps: IntegrationLandingDeps;
  group: CoordinationGroupRow;
  plan: CoordinationIntegrationPlanRow;
  candidate: CoordinationCandidateRow;
  paused: boolean;
  at: number;
}): Promise<void> {
  const { deps, group, plan, candidate, paused, at } = input;
  const { repo } = deps;
  if (!plan.targetBranch || !plan.baseCommit) return;
  const landing = await ensureLandingRowForPlan({ repo, plan, candidate, at });
  const orderKey = landOrderIdempotencyKey(plan, candidate);
  const existingOrder = await repo.getWorkOrderByIdempotencyKey(orderKey);
  if (existingOrder) {
    if (
      existingOrder.status === "queued" ||
      existingOrder.status === "waiting_resource" ||
      existingOrder.status === "running"
    ) {
      await markLandingInProgress({ repo, plan, landing, at });
      return;
    }
    if (isTerminalWorkOrderStatus(existingOrder.status)) {
      await reconcileLandingOrder({
        deps,
        group,
        plan,
        candidate,
        landing,
        order: existingOrder,
        at,
      });
      return;
    }
  }
  if (plan.status === "landing") {
    await reconcileMissingLandingOrder({ deps, group, plan, candidate, landing, at });
    return;
  }
  if (
    candidate.status !== "verified" ||
    candidate.planVersion !== plan.version ||
    !candidate.candidateCommit ||
    !candidate.executionKey
  ) {
    await applyLandingBlocker({
      repo,
      plan,
      landing,
      blocker: { reason: "authorization_stale", summary: "当前候选未通过验证或已失效，不能落地" },
      at,
    });
    return;
  }
  const authorization = validateLandingAuthorization({ plan, landing, candidate });
  if (!authorization.ok) {
    await applyLandingBlocker({
      repo,
      plan,
      landing,
      blocker: { reason: authorization.reason, summary: authorization.summary },
      at,
    });
    return;
  }
  if (paused) {
    if (plan.status !== "pending_landing" || plan.reason !== null || plan.failureKind !== null) {
      await repo.updateIntegrationPlan(plan.planId, {
        status: "pending_landing",
        reason: null,
        failureKind: null,
        updatedAt: at,
      });
    }
    if (
      landing.status !== "pending_landing" ||
      landing.blockedReason !== null ||
      landing.resultCode !== null
    ) {
      await repo.updateLanding(landing.landingId, {
        status: "pending_landing",
        blockedReason: null,
        resultCode: null,
        updatedAt: at,
      });
    }
    return;
  }
  const diagnosis = await diagnoseLandingPrecondition({ repo, group, plan, candidate, landing });
  if (!diagnosis.ok) {
    await applyLandingBlocker({
      repo,
      plan,
      landing,
      blocker: { reason: diagnosis.reason, summary: diagnosis.summary },
      at,
    });
    return;
  }
  const postMerge = await buildLandingPostMergeSteps({
    repo,
    group,
    plan,
    repoRoot: diagnosis.repoRoot,
  });
  if (!postMerge.ok) {
    await applyLandingBlocker({
      repo,
      plan,
      landing,
      blocker: { reason: "gate_changed", summary: postMerge.summary },
      at,
    });
    return;
  }
  if (!group.leaderSessionId) {
    await applyLandingBlocker({
      repo,
      plan,
      landing,
      blocker: { reason: "isolation_unavailable", summary: "圆桌缺少组长，不能落地" },
      at,
    });
    return;
  }
  const fetched = await ensureCommitAvailableInTarget({
    targetRepoRoot: diagnosis.repoRoot,
    sourceRepoPath: diagnosis.leaderWorkspacePath,
    commit: candidate.candidateCommit,
  });
  if (!fetched) {
    await applyLandingBlocker({
      repo,
      plan,
      landing,
      blocker: { reason: "commit_missing", summary: "候选提交无法取到目标仓库，不能落地" },
      at,
    });
    return;
  }
  const mergeArgv = [
    "git",
    "merge",
    "--ff-only",
    "--no-overwrite-ignore",
    candidate.candidateCommit,
  ];
  const steps: Array<{
    runId: string;
    stepIndex: number;
    label: string;
    argvJson: string;
    cwd: string;
  }> = [
    {
      runId: `run-${randomUUID()}`,
      stepIndex: 0,
      label: "落地合入",
      argvJson: JSON.stringify(mergeArgv),
      cwd: diagnosis.repoRoot,
    },
  ];
  const paramsSteps = postMerge.steps.map((step, index) => {
    const stepIndex = index + 1;
    const label = `落地复核：${step.title}`;
    steps.push({
      runId: `run-${randomUUID()}`,
      stepIndex,
      label,
      argvJson: JSON.stringify(step.argv),
      cwd: step.cwdAbs,
    });
    return {
      index: stepIndex,
      label: step.title,
      argv: step.argv,
      cwd: step.cwdAbs,
      timeoutMs: step.timeoutMs,
      ...(step.resultParser ? { resultParser: step.resultParser } : {}),
    };
  });
  const params = {
    planId: plan.planId,
    planVersion: plan.version,
    candidateId: candidate.candidateId,
    commit: candidate.candidateCommit,
    targetBranch: plan.targetBranch,
    expectedBaseCommit: plan.baseCommit,
    steps: paramsSteps,
  };
  await repo.enqueueWorkOrder({
    workOrderId: `wo-${randomUUID()}`,
    groupId: group.groupId,
    kind: "land",
    title: `落地集成候选 ${candidate.candidateId.slice(0, 12)}`,
    recipeId: "builtin:land",
    idempotencyKey: orderKey,
    paramsJson: JSON.stringify(params),
    rationale: `人类授权落地计划 ${plan.planId} v${plan.version} 到 ${plan.targetBranch}@${plan.baseCommit.slice(0, 12)}`,
    requestedBySessionId: group.leaderSessionId,
    resourcePool: DEFAULT_WORK_ORDER_RESOURCE_POOL,
    logRoot: deps.workOrderEngine.workOrderLogRoot ?? null,
    createdAt: at,
    planId: plan.planId,
    planVersion: plan.version,
    candidateId: candidate.candidateId,
    executionKey: candidate.executionKey,
    gateConfigVersion: plan.gateConfigVersion,
    steps,
  });
  await repo.updateLanding(landing.landingId, {
    status: "landing",
    beforeCommit: plan.baseCommit,
    attempts: landing.attempts + 1,
    startedAt: at,
    blockedReason: null,
    resultCode: null,
    updatedAt: at,
  });
  await repo.updateIntegrationPlan(plan.planId, {
    status: "landing",
    reason: null,
    failureKind: null,
    updatedAt: at,
  });
}

/** 工单运行时在执行 land 步骤前调用：校验计划/授权/前置条件并确保候选提交已在目标仓库。 */
export async function prepareLandingExecution(input: {
  deps: IntegrationLandingDeps;
  group: CoordinationGroupRow;
  order: CoordinationWorkOrderRow;
  stepIndex: number;
  at: number;
}): Promise<{ ok: true; repoRoot: string } | { ok: false; summary: string }> {
  const { deps, order, stepIndex, at } = input;
  const { repo } = deps;
  const group = (await repo.getGroup(order.groupId)) ?? input.group;
  if (!group.enabled || group.status !== "active" || group.mode !== "delegated") {
    return { ok: false, summary: "圆桌已结束、停用或仅建议，不能继续落地" };
  }
  const params = parseLandingParams(order);
  const planId = typeof params.planId === "string" ? params.planId : null;
  const planVersion = typeof params.planVersion === "number" ? params.planVersion : null;
  const candidateId = typeof params.candidateId === "string" ? params.candidateId : null;
  const commit = typeof params.commit === "string" ? params.commit : null;
  const targetBranch = typeof params.targetBranch === "string" ? params.targetBranch : null;
  const expectedBaseCommit =
    typeof params.expectedBaseCommit === "string" ? params.expectedBaseCommit : null;
  if (!planId || !planVersion || !candidateId || !commit || !targetBranch || !expectedBaseCommit) {
    return { ok: false, summary: "落地工单参数不完整" };
  }
  const plan = await repo.getIntegrationPlan(planId);
  if (!plan || plan.groupId !== group.groupId || plan.version !== planVersion) {
    return { ok: false, summary: "集成计划不存在或版本不匹配" };
  }
  if (plan.status !== "landing") {
    return { ok: false, summary: "集成计划不在落地状态" };
  }
  if (plan.targetBranch !== targetBranch || plan.baseCommit !== expectedBaseCommit) {
    return { ok: false, summary: "目标分支或基线与计划快照不一致" };
  }
  const candidate = await repo.getCandidate(candidateId);
  const latestCandidate = await repo.getLatestCandidateForPlan(plan.planId);
  if (
    !candidate ||
    !latestCandidate ||
    latestCandidate.candidateId !== candidate.candidateId ||
    candidate.status !== "verified" ||
    candidate.candidateCommit !== commit ||
    candidate.planVersion !== plan.version
  ) {
    return { ok: false, summary: "候选已失效或未通过验证" };
  }
  const landing = await repo.getLandingByCandidate({
    groupId: plan.groupId,
    planVersion: plan.version,
    candidateId: candidate.candidateId,
  });
  if (!landing) return { ok: false, summary: "缺少落地记录" };
  const authorization = validateLandingAuthorization({ plan, landing, candidate });
  if (!authorization.ok) return { ok: false, summary: authorization.summary };
  if (stepIndex === 0) {
    const diagnosis = await diagnoseLandingPrecondition({ repo, group, plan, candidate, landing });
    if (!diagnosis.ok) return { ok: false, summary: diagnosis.summary };
    const fetched = await ensureCommitAvailableInTarget({
      targetRepoRoot: diagnosis.repoRoot,
      sourceRepoPath: diagnosis.leaderWorkspacePath,
      commit,
    });
    if (!fetched) return { ok: false, summary: "候选提交无法取到目标仓库" };
    return { ok: true, repoRoot: diagnosis.repoRoot };
  }
  const gitSource = await resolveIntegrationGitSource(group.workspacePath);
  if (!gitSource) return { ok: false, summary: "目标工作区不是 Git 仓库" };
  const head = await resolveGitCommit(gitSource.repoRoot, "HEAD");
  if (head !== commit) {
    return { ok: false, summary: "目标分支 HEAD 与候选提交不一致，不能执行落地后复核" };
  }
  // 这里仅使用 at 做未来审计扩展占位，保持调用签名稳定。
  void at;
  return { ok: true, repoRoot: gitSource.repoRoot };
}
