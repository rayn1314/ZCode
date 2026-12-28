import { randomUUID } from "node:crypto";
import { coordinationLandingAuthorizationSchema } from "@zcode/shared";
import { parseCheckConfigJson } from "#src/session-coordination/check-config.js";
import {
  inspectLandingTarget,
  resolveIntegrationGitSource,
} from "#src/session-coordination/integration-git.js";
import type {
  CoordinationCandidateRow,
  CoordinationIntegrationPlanRow,
  CoordinationLandingRow,
} from "#src/session-coordination/integration-contracts.js";
import { resolveCwdInsideLeaderWorkspace } from "#src/session-coordination/leader-workspace.js";
import { resolveCoordinationPolicy } from "#src/session-coordination/policy.js";
import type { CoordinationGroupRow, CoordinationRepo } from "#src/session-coordination/repo.js";
import type { CoordinationWorkOrderEngine } from "#src/session-coordination/work-order-engine.js";

export interface IntegrationLandingDeps {
  repo: CoordinationRepo;
  workOrderEngine: CoordinationWorkOrderEngine;
  logger?: {
    warn?(message: string, data?: unknown): void;
  };
}

export type LandingBlockerReason =
  | "authorization_missing"
  | "authorization_stale"
  | "dirty_worktree"
  | "untracked_conflict"
  | "ignored_conflict"
  | "target_busy"
  | "not_git"
  | "target_branch_missing"
  | "isolation_unavailable"
  | "commit_missing"
  | "baseline_changed"
  | "non_fast_forward"
  | "gate_changed";

export interface LandingBlocker {
  reason: LandingBlockerReason;
  summary: string;
}

export interface LandingPreconditionOk {
  ok: true;
  repoRoot: string;
  leaderWorkspacePath: string;
  changedFiles: string[];
}

export type LandingPreconditionResult = LandingPreconditionOk | ({ ok: false } & LandingBlocker);

export type LandingAuthorizationCheck =
  | { ok: true }
  | { ok: false; reason: "authorization_missing" | "authorization_stale"; summary: string };

export function landOrderIdempotencyKey(
  plan: Pick<CoordinationIntegrationPlanRow, "planId" | "version">,
  candidate: Pick<CoordinationCandidateRow, "candidateId">,
): string {
  return `integration:land:${plan.planId}:${plan.version}:${candidate.candidateId}`;
}

export async function ensureLandingRowForPlan(input: {
  repo: CoordinationRepo;
  plan: CoordinationIntegrationPlanRow;
  candidate: CoordinationCandidateRow;
  at: number;
}): Promise<CoordinationLandingRow> {
  const { repo, plan, candidate, at } = input;
  const existing = await repo.getLandingByCandidate({
    groupId: plan.groupId,
    planVersion: plan.version,
    candidateId: candidate.candidateId,
  });
  if (existing) return existing;
  // 至多一次落地：唯一键 (group_id, plan_version, candidate_id) 保证重试复用同一行。
  return repo.ensureLanding({
    landingId: `land-${randomUUID()}`,
    planId: plan.planId,
    candidateId: candidate.candidateId,
    planVersion: plan.version,
    groupId: plan.groupId,
    status: "pending_authorization",
    targetBranch: plan.targetBranch ?? "",
    authorizationJson: null,
    beforeCommit: null,
    afterCommit: null,
    blockedReason: null,
    resultCode: null,
    attempts: 0,
    startedAt: null,
    finishedAt: null,
    updatedAt: at,
  });
}

/** 授权绑定 planVersion + targetBranch + expectedBaseCommit；撤权/换组长/停用/结束留下的 stale 标记同样失效。 */
export function validateLandingAuthorization(input: {
  plan: CoordinationIntegrationPlanRow;
  landing: CoordinationLandingRow;
  candidate: CoordinationCandidateRow;
}): LandingAuthorizationCheck {
  const { plan, landing, candidate } = input;
  if (
    (plan.status === "pending_landing" && plan.reason === "authorization_stale") ||
    (landing.status !== "landing" && landing.blockedReason === "authorization_stale")
  ) {
    return {
      ok: false,
      reason: "authorization_stale",
      summary: "落地授权已撤回或失效，请重新授权",
    };
  }
  if (!landing.authorizationJson) {
    return { ok: false, reason: "authorization_missing", summary: "尚未获得人类落地授权" };
  }
  const parsed = coordinationLandingAuthorizationSchema.safeParse(
    (() => {
      try {
        return JSON.parse(landing.authorizationJson) as unknown;
      } catch {
        return null;
      }
    })(),
  );
  if (!parsed.success) {
    return { ok: false, reason: "authorization_stale", summary: "落地授权记录损坏，请重新授权" };
  }
  const authorization = parsed.data;
  if (
    !plan.targetBranch ||
    !plan.baseCommit ||
    authorization.planVersion !== plan.version ||
    authorization.targetBranch !== plan.targetBranch ||
    authorization.expectedBaseCommit !== plan.baseCommit ||
    authorization.authorizedBy !== "human" ||
    landing.planVersion !== plan.version ||
    candidate.planVersion !== plan.version
  ) {
    return {
      ok: false,
      reason: "authorization_stale",
      summary: "计划版本、目标分支或基线已变化，原落地授权失效",
    };
  }
  return { ok: true };
}

export async function diagnoseLandingPrecondition(input: {
  repo: CoordinationRepo;
  group: CoordinationGroupRow;
  plan: CoordinationIntegrationPlanRow;
  candidate: CoordinationCandidateRow;
  landing: CoordinationLandingRow;
}): Promise<LandingPreconditionResult> {
  const { repo, group, plan, candidate, landing } = input;
  if (!group.enabled || group.status !== "active" || group.mode !== "delegated") {
    return {
      ok: false,
      reason: "authorization_stale",
      summary: "圆桌已结束、停用或仅建议，原授权失效",
    };
  }
  if (!plan.targetBranch || !plan.baseCommit) {
    return { ok: false, reason: "authorization_stale", summary: "集成计划缺少目标分支或基线快照" };
  }
  const authorization = validateLandingAuthorization({ plan, landing, candidate });
  if (!authorization.ok) {
    return {
      ok: false,
      reason: authorization.reason,
      summary: authorization.summary,
    };
  }
  const latestPlan = await repo.getLatestIntegrationPlan(group.groupId);
  if (!latestPlan || latestPlan.planId !== plan.planId || latestPlan.version !== plan.version) {
    return {
      ok: false,
      reason: "authorization_stale",
      summary: "集成计划已被新版本取代，旧授权失效",
    };
  }
  if (!candidate.candidateCommit || !candidate.executionKey || candidate.status !== "verified") {
    return { ok: false, reason: "authorization_stale", summary: "当前候选未通过验证或已失效" };
  }
  const latestCandidate = await repo.getLatestCandidateForPlan(plan.planId);
  if (!latestCandidate || latestCandidate.candidateId !== candidate.candidateId) {
    return { ok: false, reason: "authorization_stale", summary: "候选不是当前计划的最新候选" };
  }
  const workspace = await repo.getLeaderWorkspace(group.groupId);
  if (!workspace || workspace.status !== "ready") {
    return {
      ok: false,
      reason: "isolation_unavailable",
      summary: "受管副本不可用，无法读取候选提交",
    };
  }
  const gitSource = await resolveIntegrationGitSource(group.workspacePath);
  if (!gitSource) {
    return { ok: false, reason: "not_git", summary: "目标工作区不是 Git 仓库，不能落地" };
  }
  const inspection = await inspectLandingTarget({
    repoRoot: gitSource.repoRoot,
    targetBranch: plan.targetBranch,
    expectedBaseCommit: plan.baseCommit,
    candidateCommit: candidate.candidateCommit,
    leaderWorkspacePath: workspace.leaderWorkspacePath,
  });
  if (!inspection.ok) {
    return {
      ok: false,
      reason: inspection.reason ?? "isolation_unavailable",
      summary: inspection.summary ?? "目标仓库不满足落地前置条件",
    };
  }
  return {
    ok: true,
    repoRoot: inspection.repoRoot ?? gitSource.repoRoot,
    leaderWorkspacePath: workspace.leaderWorkspacePath,
    changedFiles: inspection.changedFiles ?? [],
  };
}

function landingBlockerPatches(
  plan: CoordinationIntegrationPlanRow,
  landing: CoordinationLandingRow,
  blocker: LandingBlocker,
): {
  plan: {
    status: string;
    reason: string | null;
    failureKind: string | null;
    updatedAt: number;
  };
  landing: {
    status: string;
    blockedReason: string | null;
    resultCode: string | null;
    updatedAt: number;
  };
} {
  switch (blocker.reason) {
    case "authorization_missing":
      return {
        plan: {
          status: "pending_landing",
          reason: "authorization_missing",
          failureKind: null,
          updatedAt: 0,
        },
        landing: {
          status: "pending_authorization",
          blockedReason: "authorization_missing",
          resultCode: null,
          updatedAt: 0,
        },
      };
    case "authorization_stale":
      return {
        plan: {
          status: "pending_landing",
          reason: "authorization_stale",
          failureKind: null,
          updatedAt: 0,
        },
        landing: {
          status: "pending_landing",
          blockedReason: "authorization_stale",
          resultCode: null,
          updatedAt: 0,
        },
      };
    case "non_fast_forward":
      return {
        plan: {
          status: "pending_landing",
          reason: "non_fast_forward",
          failureKind: "environment",
          updatedAt: 0,
        },
        landing: {
          status: "pending_landing",
          blockedReason: "non_fast_forward",
          resultCode: "landing_blocked",
          updatedAt: 0,
        },
      };
    case "baseline_changed":
      return {
        plan: {
          status: "blocked",
          reason: "baseline_changed",
          failureKind: "baseline_changed",
          updatedAt: 0,
        },
        landing: {
          status: "blocked",
          blockedReason: "baseline_changed",
          resultCode: "baseline_changed",
          updatedAt: 0,
        },
      };
    case "gate_changed":
      return {
        plan: {
          status: "blocked",
          reason: "gate_changed",
          failureKind: "gate_changed",
          updatedAt: 0,
        },
        landing: {
          status: "blocked",
          blockedReason: "gate_changed",
          resultCode: "gate_changed",
          updatedAt: 0,
        },
      };
    case "commit_missing":
      return {
        plan: {
          status: "blocked",
          reason: "commit_missing",
          failureKind: "environment",
          updatedAt: 0,
        },
        landing: {
          status: "blocked",
          blockedReason: "commit_missing",
          resultCode: "commit_missing",
          updatedAt: 0,
        },
      };
    default:
      return {
        plan: {
          status: "blocked",
          reason: blocker.reason,
          failureKind: "environment",
          updatedAt: 0,
        },
        landing: {
          status: "blocked",
          blockedReason: blocker.reason,
          resultCode: "landing_blocked",
          updatedAt: 0,
        },
      };
  }
}

export async function applyLandingBlocker(input: {
  repo: CoordinationRepo;
  plan: CoordinationIntegrationPlanRow;
  landing: CoordinationLandingRow;
  blocker: LandingBlocker;
  at: number;
}): Promise<void> {
  const { repo, plan, landing, blocker, at } = input;
  const patches = landingBlockerPatches(plan, landing, blocker);
  const planChanged =
    plan.status !== patches.plan.status ||
    plan.reason !== patches.plan.reason ||
    plan.failureKind !== patches.plan.failureKind;
  if (planChanged) {
    await repo.updateIntegrationPlan(plan.planId, {
      status: patches.plan.status,
      reason: patches.plan.reason,
      failureKind: patches.plan.failureKind,
      updatedAt: at,
    });
  }
  const landingChanged =
    landing.status !== patches.landing.status ||
    landing.blockedReason !== patches.landing.blockedReason ||
    landing.resultCode !== patches.landing.resultCode;
  if (landingChanged) {
    await repo.updateLanding(landing.landingId, {
      status: patches.landing.status,
      blockedReason: patches.landing.blockedReason,
      resultCode: patches.landing.resultCode,
      updatedAt: at,
    });
  }
}

export async function invalidateLandingAuthorizationForGroup(input: {
  repo: CoordinationRepo;
  groupId: string;
  at: number;
}): Promise<void> {
  const { repo, groupId, at } = input;
  const plan = await repo.getLatestIntegrationPlan(groupId);
  if (!plan) return;
  if (
    plan.status === "landed" ||
    plan.status === "landed_recheck_failed" ||
    plan.status === "cancelled" ||
    plan.status === "landing"
  ) {
    return;
  }
  if (plan.status !== "verified" && plan.status !== "pending_landing") return;
  const candidate = await repo.getLatestCandidateForPlan(plan.planId);
  if (candidate) {
    const landing = await ensureLandingRowForPlan({ repo, plan, candidate, at });
    await repo.updateLanding(landing.landingId, {
      status: "pending_landing",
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
}

export interface LandingPostMergeStep {
  title: string;
  argv: string[];
  cwdAbs: string;
  timeoutMs: number;
  resultParser?: string;
}

export async function buildLandingPostMergeSteps(input: {
  repo: CoordinationRepo;
  group: CoordinationGroupRow;
  plan: CoordinationIntegrationPlanRow;
  repoRoot: string;
}): Promise<{ ok: true; steps: LandingPostMergeStep[] } | { ok: false; summary: string }> {
  const { repo, group, plan, repoRoot } = input;
  const approvedRow = await repo.getCheckConfig(group.workspaceKey);
  if (!approvedRow) {
    return { ok: false, summary: "缺少已批准的检查配置，无法确定落地后复核" };
  }
  if (plan.gateConfigVersion && approvedRow.configVersion !== plan.gateConfigVersion) {
    return { ok: false, summary: "门禁配置版本已变化，原验证结论与授权失效" };
  }
  const parsed = parseCheckConfigJson(approvedRow.configJson);
  if (!parsed.ok) {
    return { ok: false, summary: "已批准检查配置无效" };
  }
  const policy = resolveCoordinationPolicy(JSON.stringify(group.policy));
  const steps: LandingPostMergeStep[] = [];
  for (const check of parsed.parsed.checks) {
    if (!check.postMerge) continue;
    let cwdAbs: string;
    try {
      cwdAbs = await resolveCwdInsideLeaderWorkspace(repoRoot, check.cwd);
    } catch {
      return { ok: false, summary: `落地后复核检查 ${check.id} 的 cwd 越界` };
    }
    steps.push({
      title: check.title,
      argv: [...check.argv],
      cwdAbs,
      timeoutMs: Math.max(1, Math.min(check.timeoutMs, policy.workOrderStepTimeoutMs)),
      ...(check.resultParser ? { resultParser: check.resultParser } : {}),
    });
  }
  return { ok: true, steps };
}
