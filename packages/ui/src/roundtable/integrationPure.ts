/**
 * D 阶段集成与落地纯函数视图模型：
 * 不依赖 React / store，状态与领域原因全部映射为 i18n key 与色调，
 * 未知值回退通用文案，绝不把内部枚举暴露到界面。
 */
import type {
  CoordinationCandidatePublic,
  CoordinationCandidateStatus,
  CoordinationIntegrationInputPublic,
  CoordinationIntegrationInputStatus,
  CoordinationIntegrationPlanStatus,
  CoordinationIntegrationPublic,
  CoordinationIntegrationReason,
  CoordinationLandingPublic,
  CoordinationLandingStatus,
} from "./integrationTypes.js";

export type RoundtableIntegrationTone = "neutral" | "progress" | "warning" | "success" | "danger";

const PLAN_STATUS_KEYS: Record<CoordinationIntegrationPlanStatus, string> = {
  collecting: "roundtable.integration.status.collecting",
  merging: "roundtable.integration.status.merging",
  merge_conflict: "roundtable.integration.status.mergeConflict",
  verifying: "roundtable.integration.status.verifying",
  verified: "roundtable.integration.status.verified",
  rework_pending: "roundtable.integration.status.reworkPending",
  pending_landing: "roundtable.integration.status.pendingLanding",
  landing: "roundtable.integration.status.landing",
  landed: "roundtable.integration.status.landed",
  landed_recheck_failed: "roundtable.integration.status.landedRecheckFailed",
  blocked: "roundtable.integration.status.blocked",
  stale: "roundtable.integration.status.stale",
  cancelled: "roundtable.integration.status.cancelled",
};

const PLAN_STATUS_TONES: Record<CoordinationIntegrationPlanStatus, RoundtableIntegrationTone> = {
  collecting: "neutral",
  merging: "progress",
  merge_conflict: "warning",
  verifying: "progress",
  verified: "success",
  rework_pending: "warning",
  pending_landing: "warning",
  landing: "progress",
  landed: "success",
  landed_recheck_failed: "danger",
  blocked: "danger",
  stale: "warning",
  cancelled: "neutral",
};

const INPUT_STATUS_KEYS: Record<CoordinationIntegrationInputStatus, string> = {
  pending: "roundtable.integration.inputStatus.pending",
  merged: "roundtable.integration.inputStatus.merged",
  conflict: "roundtable.integration.inputStatus.conflict",
  rework_required: "roundtable.integration.inputStatus.reworkRequired",
  skipped: "roundtable.integration.inputStatus.skipped",
};

const INPUT_STATUS_TONES: Record<CoordinationIntegrationInputStatus, RoundtableIntegrationTone> = {
  pending: "neutral",
  merged: "success",
  conflict: "warning",
  rework_required: "warning",
  skipped: "neutral",
};

const CANDIDATE_STATUS_KEYS: Record<CoordinationCandidateStatus, string> = {
  building: "roundtable.integration.candidateStatus.building",
  merge_conflict: "roundtable.integration.candidateStatus.mergeConflict",
  ready: "roundtable.integration.candidateStatus.ready",
  verifying: "roundtable.integration.candidateStatus.verifying",
  verified: "roundtable.integration.candidateStatus.verified",
  failed: "roundtable.integration.candidateStatus.failed",
  needs_review: "roundtable.integration.candidateStatus.needsReview",
  superseded: "roundtable.integration.candidateStatus.superseded",
  invalidated: "roundtable.integration.candidateStatus.invalidated",
};

const CANDIDATE_STATUS_TONES: Record<CoordinationCandidateStatus, RoundtableIntegrationTone> = {
  building: "progress",
  merge_conflict: "warning",
  ready: "neutral",
  verifying: "progress",
  verified: "success",
  failed: "danger",
  needs_review: "warning",
  superseded: "neutral",
  invalidated: "neutral",
};

const LANDING_STATUS_KEYS: Record<CoordinationLandingStatus, string> = {
  pending_authorization: "roundtable.landing.status.pendingAuthorization",
  pending_landing: "roundtable.landing.status.pendingLanding",
  landing: "roundtable.landing.status.landing",
  landed: "roundtable.landing.status.landed",
  landed_recheck_failed: "roundtable.landing.status.landedRecheckFailed",
  blocked: "roundtable.landing.status.blocked",
  needs_review: "roundtable.landing.status.needsReview",
  cancelled: "roundtable.landing.status.cancelled",
};

const LANDING_STATUS_TONES: Record<CoordinationLandingStatus, RoundtableIntegrationTone> = {
  pending_authorization: "warning",
  pending_landing: "warning",
  landing: "progress",
  landed: "success",
  landed_recheck_failed: "danger",
  blocked: "danger",
  needs_review: "warning",
  cancelled: "neutral",
};

const REASON_KEYS: Record<CoordinationIntegrationReason, string> = {
  inputs_incomplete: "roundtable.integration.reason.inputsIncomplete",
  commit_missing: "roundtable.integration.reason.commitMissing",
  merge_conflict: "roundtable.integration.reason.mergeConflict",
  merge_failed: "roundtable.integration.reason.mergeFailed",
  base_changed: "roundtable.integration.reason.baseChanged",
  input_changed: "roundtable.integration.reason.inputChanged",
  gate_missing: "roundtable.integration.reason.gateMissing",
  gate_pending: "roundtable.integration.reason.gatePending",
  gate_changed: "roundtable.integration.reason.gateChanged",
  check_failed: "roundtable.integration.reason.checkFailed",
  check_parser_unsupported: "roundtable.integration.reason.parserUnsupported",
  resource_waiting: "roundtable.integration.reason.resourceWaiting",
  rework_limit_reached: "roundtable.integration.reason.reworkLimitReached",
  authorization_missing: "roundtable.integration.reason.authorizationMissing",
  authorization_stale: "roundtable.integration.reason.authorizationStale",
  dirty_worktree: "roundtable.integration.reason.dirtyWorktree",
  untracked_conflict: "roundtable.integration.reason.untrackedConflict",
  ignored_conflict: "roundtable.integration.reason.ignoredConflict",
  non_fast_forward: "roundtable.integration.reason.nonFastForward",
  target_busy: "roundtable.integration.reason.targetBusy",
  not_git: "roundtable.integration.reason.notGit",
  target_branch_missing: "roundtable.integration.reason.targetBranchMissing",
  isolation_unavailable: "roundtable.integration.reason.isolationUnavailable",
  executor_lost: "roundtable.integration.reason.executorLost",
  outcome_unknown: "roundtable.integration.reason.outcomeUnknown",
  draft_recheck_failed: "roundtable.integration.reason.draftRecheckFailed",
};

const LANDING_RESULT_KEYS: Record<string, string> = {
  merge_conflict: "roundtable.landing.result.mergeConflict",
  merge_failed: "roundtable.landing.result.mergeFailed",
  commit_missing: "roundtable.landing.result.commitMissing",
  baseline_changed: "roundtable.landing.result.baseChanged",
  gate_changed: "roundtable.landing.result.gateChanged",
  landing_blocked: "roundtable.landing.result.landingBlocked",
  landing_unknown: "roundtable.landing.result.landingUnknown",
  landing_recheck_failed: "roundtable.landing.result.landingRecheckFailed",
  cancelled: "roundtable.landing.result.cancelled",
};

function shortCommit(commit: string | undefined): string | undefined {
  return commit ? commit.slice(0, 7) : undefined;
}

/** 计划状态 -> i18n key；未知状态回退通用文案。 */
export function resolveRoundtableIntegrationStatusId(status: string | undefined): string {
  if (!status) return "roundtable.integration.status.unknown";
  return (
    PLAN_STATUS_KEYS[status as CoordinationIntegrationPlanStatus] ??
    "roundtable.integration.status.unknown"
  );
}

export function resolveRoundtableIntegrationStatusTone(
  status: string | undefined,
): RoundtableIntegrationTone {
  return PLAN_STATUS_TONES[status as CoordinationIntegrationPlanStatus] ?? "neutral";
}

/** 领域原因 -> i18n key；缺省返回 null，未知值回退通用文案，不暴露内部 code。 */
export function resolveRoundtableIntegrationReasonId(
  reason: string | null | undefined,
): string | null {
  if (!reason) return null;
  return (
    REASON_KEYS[reason as CoordinationIntegrationReason] ?? "roundtable.integration.reason.unknown"
  );
}

/** 落地结果码 -> i18n key；未知值回退通用文案。 */
export function resolveRoundtableLandingResultId(code: string | null | undefined): string | null {
  if (!code) return null;
  return LANDING_RESULT_KEYS[code] ?? "roundtable.landing.result.unknown";
}

export function resolveRoundtableLandingStatusId(status: string | undefined): string {
  if (!status) return "roundtable.landing.status.unknown";
  return (
    LANDING_STATUS_KEYS[status as CoordinationLandingStatus] ?? "roundtable.landing.status.unknown"
  );
}

export function resolveRoundtableLandingStatusTone(
  status: string | undefined,
): RoundtableIntegrationTone {
  return LANDING_STATUS_TONES[status as CoordinationLandingStatus] ?? "neutral";
}

function resolveInputStatusId(status: string): string {
  return (
    INPUT_STATUS_KEYS[status as CoordinationIntegrationInputStatus] ??
    "roundtable.integration.inputStatus.unknown"
  );
}

function resolveInputStatusTone(status: string): RoundtableIntegrationTone {
  return INPUT_STATUS_TONES[status as CoordinationIntegrationInputStatus] ?? "neutral";
}

function resolveCandidateStatusId(status: string): string {
  return (
    CANDIDATE_STATUS_KEYS[status as CoordinationCandidateStatus] ??
    "roundtable.integration.candidateStatus.unknown"
  );
}

function resolveCandidateStatusTone(status: string): RoundtableIntegrationTone {
  return CANDIDATE_STATUS_TONES[status as CoordinationCandidateStatus] ?? "neutral";
}

export interface RoundtableIntegrationInputView {
  inputId: string;
  order: number;
  sessionId: string;
  commit: string;
  shortCommit: string;
  branchName?: string;
  statusLabelId: string;
  statusTone: RoundtableIntegrationTone;
}

export interface RoundtableIntegrationCandidateView {
  candidateId: string;
  statusLabelId: string;
  statusTone: RoundtableIntegrationTone;
  baseCommit: string;
  baseShort: string;
  candidateCommit?: string;
  candidateShort?: string;
  gateConfigVersion?: string;
  executionKey?: string;
  conflictPaths: string[];
  reworkAttempt: number;
}

export interface RoundtableIntegrationAuthorizationView {
  planVersion: number;
  targetBranch: string;
  expectedBaseShort: string;
  authVersion: number;
}

export interface RoundtableIntegrationLandingView {
  landingId: string;
  statusLabelId: string;
  statusTone: RoundtableIntegrationTone;
  targetBranch: string;
  beforeShort?: string;
  afterShort?: string;
  attempts: number;
  authorization: RoundtableIntegrationAuthorizationView | null;
  blockedReasonId: string | null;
  resultId: string | null;
}

export interface RoundtableIntegrationActions {
  canAuthorize: boolean;
  canRevoke: boolean;
  canDecide: boolean;
  canCancel: boolean;
}

export interface RoundtableIntegrationAuthorizationRequest {
  planId: string;
  planVersion: number;
  targetBranch: string;
  expectedBaseCommit: string;
}

export interface RoundtableIntegrationView {
  planId: string;
  version: number;
  statusLabelId: string;
  statusTone: RoundtableIntegrationTone;
  reasonId: string | null;
  inputs: RoundtableIntegrationInputView[];
  candidate: RoundtableIntegrationCandidateView | null;
  landing: RoundtableIntegrationLandingView | null;
  actions: RoundtableIntegrationActions;
  authorizationRequest: RoundtableIntegrationAuthorizationRequest | null;
}

function buildInputView(input: CoordinationIntegrationInputPublic): RoundtableIntegrationInputView {
  return {
    inputId: input.inputId,
    order: input.order,
    sessionId: input.sessionId,
    commit: input.commit,
    shortCommit: shortCommit(input.commit) ?? input.commit,
    ...(input.branchName ? { branchName: input.branchName } : {}),
    statusLabelId: resolveInputStatusId(input.status),
    statusTone: resolveInputStatusTone(input.status),
  };
}

function buildCandidateView(
  candidate: CoordinationCandidatePublic | undefined,
): RoundtableIntegrationCandidateView | null {
  if (!candidate) return null;
  return {
    candidateId: candidate.candidateId,
    statusLabelId: resolveCandidateStatusId(candidate.status),
    statusTone: resolveCandidateStatusTone(candidate.status),
    baseCommit: candidate.baseCommit,
    baseShort: shortCommit(candidate.baseCommit) ?? candidate.baseCommit,
    ...(candidate.candidateCommit
      ? {
          candidateCommit: candidate.candidateCommit,
          candidateShort: shortCommit(candidate.candidateCommit) ?? candidate.candidateCommit,
        }
      : {}),
    ...(candidate.gateConfigVersion ? { gateConfigVersion: candidate.gateConfigVersion } : {}),
    ...(candidate.executionKey ? { executionKey: candidate.executionKey } : {}),
    conflictPaths: [...candidate.conflictPaths],
    reworkAttempt: candidate.reworkAttempt ?? 0,
  };
}

function buildLandingView(
  landing: CoordinationLandingPublic | undefined,
): RoundtableIntegrationLandingView | null {
  if (!landing) return null;
  const authorization = landing.authorization
    ? {
        planVersion: landing.authorization.planVersion,
        targetBranch: landing.authorization.targetBranch,
        expectedBaseShort:
          shortCommit(landing.authorization.expectedBaseCommit) ??
          landing.authorization.expectedBaseCommit,
        authVersion: landing.authorization.authVersion,
      }
    : null;
  return {
    landingId: landing.landingId,
    statusLabelId: resolveRoundtableLandingStatusId(landing.status),
    statusTone: resolveRoundtableLandingStatusTone(landing.status),
    targetBranch: landing.targetBranch,
    ...(landing.beforeCommit ? { beforeShort: shortCommit(landing.beforeCommit) } : {}),
    ...(landing.afterCommit ? { afterShort: shortCommit(landing.afterCommit) } : {}),
    attempts: landing.attempts,
    authorization,
    blockedReasonId: resolveRoundtableIntegrationReasonId(landing.blockedReason),
    resultId: resolveRoundtableLandingResultId(landing.resultCode),
  };
}

const TERMINAL_LANDING_PLAN_STATUSES = new Set<string>([
  "landed",
  "landed_recheck_failed",
  "cancelled",
]);

/**
 * 集成公开投影 -> 面板视图：
 * - 缺 integration 返回 null；界面在能力可用时显示空位提示，旧 Host 不伪造区块；
 * - 动作可用性只描述业务前提，实际按钮还要求 canManage 且 Host 集成写接口存在。
 */
export function resolveRoundtableIntegrationView(
  integration: CoordinationIntegrationPublic | null | undefined,
): RoundtableIntegrationView | null {
  if (!integration) return null;
  const candidate = integration.candidate;
  const landing = integration.landing;
  const hasActiveAuthorization =
    Boolean(landing?.authorization) && landing?.status === "pending_landing";
  const canAuthorize =
    (integration.status === "pending_landing" || integration.status === "verified") &&
    !hasActiveAuthorization &&
    candidate?.status === "verified" &&
    Boolean(candidate.candidateCommit) &&
    Boolean(landing?.targetBranch);
  const canRevoke =
    integration.status === "pending_landing" &&
    Boolean(landing?.authorization) &&
    landing?.status !== "landing" &&
    !(landing?.status && ["landed", "landed_recheck_failed", "cancelled"].includes(landing.status));
  const canDecide = integration.status === "merge_conflict";
  const canCancel =
    !TERMINAL_LANDING_PLAN_STATUSES.has(integration.status) && integration.status !== "landing";
  const authorizationRequest: RoundtableIntegrationAuthorizationRequest | null =
    canAuthorize && candidate && landing
      ? {
          planId: integration.planId,
          planVersion: integration.version,
          targetBranch: landing.targetBranch,
          expectedBaseCommit: candidate.baseCommit,
        }
      : null;
  return {
    planId: integration.planId,
    version: integration.version,
    statusLabelId: resolveRoundtableIntegrationStatusId(integration.status),
    statusTone: resolveRoundtableIntegrationStatusTone(integration.status),
    reasonId: resolveRoundtableIntegrationReasonId(integration.reason),
    inputs: integration.inputs.map(buildInputView),
    candidate: buildCandidateView(candidate),
    landing: buildLandingView(landing),
    actions: { canAuthorize, canRevoke, canDecide, canCancel },
    authorizationRequest,
  };
}

/** 集成面板展示条件：有投影（含结束桌历史）或活跃 delegated 桌且 Host 支持集成能力。 */
export function shouldShowRoundtableIntegrationSection(params: {
  integration: CoordinationIntegrationPublic | undefined;
  integrationAvailable: boolean;
  groupMode: string;
  groupStatus: string;
}): boolean {
  if (params.integration) return true;
  return (
    params.integrationAvailable &&
    params.groupStatus === "active" &&
    params.groupMode === "delegated"
  );
}
