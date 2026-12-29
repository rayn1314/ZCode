/**
 * 圆桌工作台的纯函数视图模型：不依赖 React / store，便于契约测试。
 */
import type {
  CoordinationCapabilities,
  CoordinationDelegationKind,
  CoordinationDelegationPublic,
  CoordinationDelegationStatus,
  CoordinationGroupPublic,
  CoordinationMemberPublic,
  CoordinationPendingInteraction,
  CoordinationRoundtableSnapshot,
  CoordinationWorktreeChanges,
  RoundtableCapabilityState,
  RoundtableCapabilityView,
  RoundtablePendingItem,
  RoundtableSessionOption,
  RoundtableViewWorktree,
} from "./contract.js";

export function resolveRoundtableWorkspaceKey(
  workspacePath: string,
  workspaceIdentity?: string | null,
): string {
  return workspaceIdentity?.trim() || workspacePath;
}

export function isRoundtableGroupInWorkspace(
  group: Pick<CoordinationGroupPublic, "workspaceKey" | "workspacePath" | "workspaceIdentity">,
  target: { workspaceKey: string; workspacePath: string; workspaceIdentity?: string | null },
): boolean {
  if (group.workspaceKey === target.workspaceKey) return true;
  const groupIdentity = group.workspaceIdentity?.trim() ?? "";
  const targetIdentity = target.workspaceIdentity?.trim() ?? "";
  return group.workspacePath === target.workspacePath && groupIdentity === targetIdentity;
}

export function isRoundtableSessionOptionInWorkspace(
  task: Pick<RoundtableSessionOption, "workspacePath" | "workspaceIdentity">,
  target: { workspacePath: string; workspaceIdentity?: string | null },
): boolean {
  if (task.workspacePath && task.workspacePath !== target.workspacePath) return false;
  const taskIdentity = task.workspaceIdentity?.trim() ?? "";
  const targetIdentity = target.workspaceIdentity?.trim() ?? "";
  if (taskIdentity && targetIdentity && taskIdentity !== targetIdentity) return false;
  return true;
}

export function resolveRoundtableCapabilityView(params: {
  state: RoundtableCapabilityState;
  capabilities: CoordinationCapabilities | null;
  disconnected: boolean;
}): RoundtableCapabilityView {
  const { state, capabilities, disconnected } = params;
  const reasonByState: Record<RoundtableCapabilityState, string | null> = {
    loading: "roundtable.capability.loading",
    unsupported: "roundtable.capability.unsupported",
    disabled: "roundtable.capability.disabled",
    unavailable: "roundtable.capability.unavailable",
    error: "roundtable.capability.error",
    ready: null,
  };
  const ready = state === "ready";
  const reasonId = ready
    ? disconnected
      ? "roundtable.state.disconnected"
      : null
    : reasonByState[state];
  return {
    state,
    capabilities,
    canCreate: ready && !disconnected,
    canMutate: ready && !disconnected,
    advisoryOnly: capabilities?.advisoryOnly ?? true,
    delegationAvailable: Boolean(capabilities?.delegationAvailable),
    integrationAvailable: Boolean(capabilities?.integrationAvailable),
    reasonId,
  };
}

/**
 * B 阶段委派控制入口可用性：
 * 能力握手 delegationAvailable + 活跃桌 + 非 advisory 快照 + 未断线。
 * 旧 Host 缺 delegationAvailable 字段时按 false 处理，不展示失效按钮。
 */
export function isRoundtableDelegationControlAvailable(params: {
  capabilities: CoordinationCapabilities | null | undefined;
  group: CoordinationGroupPublic;
  snapshot?: CoordinationRoundtableSnapshot;
  disconnected: boolean;
}): boolean {
  const { capabilities, group, snapshot, disconnected } = params;
  if (disconnected) return false;
  if (!capabilities?.delegationAvailable) return false;
  if (group.status !== "active") return false;
  const advisoryOnly = snapshot?.advisoryOnly ?? group.mode === "advisory";
  return !advisoryOnly;
}

/** 仍在运行的委派数：running 与 stopping（收到终态证据前仍占用成员）都算运行中。 */
export function countRoundtableRunningDelegations(
  delegations: readonly CoordinationDelegationPublic[] | undefined,
): number {
  let count = 0;
  for (const delegation of delegations ?? []) {
    if (delegation.status === "running" || delegation.status === "stopping") count += 1;
  }
  return count;
}

export interface RoundtableHeaderStatusView {
  labelId: string;
  tone: "default" | "warning" | "muted" | "advisory";
  /** 暂停且仍有运行中委派时的数量占位符 {count}。 */
  count?: number;
}

/** 头部状态徽标：结束 > 已暂停（可带运行数）> 统筹缺失/未就绪 > 仅建议 > 进行中。 */
export function resolveRoundtableHeaderStatusView(params: {
  group: CoordinationGroupPublic;
  snapshot?: CoordinationRoundtableSnapshot;
  capability: RoundtableCapabilityView;
  leaderMissing: boolean;
  leaderNotReady: boolean;
}): RoundtableHeaderStatusView {
  const { group, snapshot, capability, leaderMissing, leaderNotReady } = params;
  if (group.status === "ended") {
    return { labelId: "roundtable.status.ended", tone: "muted" };
  }
  if (group.paused) {
    const running = countRoundtableRunningDelegations(snapshot?.delegations);
    if (running > 0) {
      return { labelId: "roundtable.status.pausedWithRunning", tone: "warning", count: running };
    }
    return { labelId: "roundtable.status.paused", tone: "warning" };
  }
  if (leaderMissing) {
    return { labelId: "roundtable.status.leaderMissing", tone: "warning" };
  }
  if (leaderNotReady) {
    return { labelId: "roundtable.status.leaderNotReady", tone: "warning" };
  }
  const advisory = snapshot?.advisoryOnly ?? capability.advisoryOnly ?? group.mode === "advisory";
  if (advisory) {
    return { labelId: "roundtable.status.advisory", tone: "advisory" };
  }
  return { labelId: "roundtable.status.active", tone: "default" };
}

export interface RoundtableHeaderControlsView {
  canTogglePause: boolean;
  paused: boolean;
}

/** 头部暂停/恢复主按钮：仅能力可用、活跃、非 advisory 且未断线时展示。 */
export function resolveRoundtableHeaderControls(params: {
  capabilities: CoordinationCapabilities | null | undefined;
  group: CoordinationGroupPublic;
  snapshot?: CoordinationRoundtableSnapshot;
  disconnected: boolean;
}): RoundtableHeaderControlsView {
  return {
    canTogglePause: isRoundtableDelegationControlAvailable(params),
    paused: Boolean(params.group.paused),
  };
}

/** 圆桌最近活动时间：组更新时间与快照里的成员/待办/统筹活动取最大值。 */
export function getRoundtableLastActivityAt(
  group: CoordinationGroupPublic,
  snapshot?: CoordinationRoundtableSnapshot,
): number {
  let latest = group.updatedAt;
  if (!snapshot) return latest;
  latest = Math.max(latest, snapshot.leader.lastActivityAt ?? 0);
  for (const member of snapshot.members) {
    latest = Math.max(latest, member.lastSeenAt ?? 0);
  }
  for (const request of snapshot.humanRequests) {
    latest = Math.max(latest, request.updatedAt, request.createdAt);
  }
  for (const interaction of snapshot.pendingInteractions) {
    latest = Math.max(latest, interaction.lastActivityAt ?? 0);
  }
  return latest;
}

export function sortRoundtableGroups(
  groups: readonly CoordinationGroupPublic[],
  snapshots: Record<string, CoordinationRoundtableSnapshot | undefined>,
  workspace?: { workspaceKey: string; workspacePath: string; workspaceIdentity?: string | null },
): CoordinationGroupPublic[] {
  const filtered = workspace
    ? groups.filter((group) => isRoundtableGroupInWorkspace(group, workspace))
    : [...groups];
  return filtered.sort((left, right) => {
    const delta =
      getRoundtableLastActivityAt(right, snapshots[right.groupId]) -
      getRoundtableLastActivityAt(left, snapshots[left.groupId]);
    if (delta !== 0) return delta;
    return left.title.localeCompare(right.title);
  });
}

function extractInteractionIdFromPayload(payload: unknown): string | null {
  if (!payload || typeof payload !== "object") return null;
  const candidate = (payload as { interactionId?: unknown }).interactionId;
  return typeof candidate === "string" && candidate.trim() ? candidate : null;
}

function severityRank(severity: RoundtablePendingItem["severity"]): number {
  switch (severity) {
    case "critical":
      return 0;
    case "warn":
      return 1;
    case "info":
      return 2;
  }
}

/**
 * 合并 humanRequests 与成员 pendingInteractions，按身份去重：
 * - human request 身份：requestId；payload 中带 interactionId 时也与交互去重。
 * - 成员交互身份：interactionId（缺省 sessionId + kind）。
 * 排序：紧急优先，同级等待最久（createdAt / lastActivityAt 更早）优先。
 */
export function buildPendingItems(
  snapshot: CoordinationRoundtableSnapshot | undefined,
): RoundtablePendingItem[] {
  if (!snapshot) return [];
  const items: RoundtablePendingItem[] = [];
  const seenIds = new Set<string>();
  const humanInteractionIds = new Set<string>();

  for (const request of snapshot.humanRequests) {
    if (request.target !== "human") continue;
    if (request.status && request.status !== "open") continue;
    const id = `request:${request.requestId}`;
    if (seenIds.has(id)) continue;
    seenIds.add(id);
    const interactionId = extractInteractionIdFromPayload(request.payload);
    if (interactionId) humanInteractionIds.add(interactionId);
    items.push({
      id,
      kind: "humanRequest",
      severity: request.severity,
      createdAt: request.createdAt,
      ...(request.sessionId ? { sessionId: request.sessionId } : {}),
      requestId: request.requestId,
      ...(interactionId ? { interactionId } : {}),
      title: request.title,
      requestKind: request.kind,
      ...(request.category ? { category: request.category } : {}),
    });
  }

  for (const interaction of snapshot.pendingInteractions) {
    const permissionCount = interaction.permissionCount ?? 0;
    const userInputCount = interaction.userInputCount ?? 0;
    if (permissionCount + userInputCount <= 0) continue;
    const interactionId = interaction.interactionId?.trim();
    if (interactionId && humanInteractionIds.has(interactionId)) continue;
    const kindSuffix = interaction.kind ?? (userInputCount > 0 ? "userInput" : "permission");
    const id = interactionId
      ? `interaction:${interactionId}`
      : `interaction:${interaction.sessionId}:${kindSuffix}`;
    if (seenIds.has(id)) continue;
    seenIds.add(id);
    items.push({
      id,
      kind: "interaction",
      severity: "warn",
      createdAt:
        interaction.lastActivityAt ?? snapshot.group.updatedAt ?? snapshot.group.createdAt ?? 0,
      sessionId: interaction.sessionId,
      ...(interactionId ? { interactionId } : {}),
      interactionKind: interaction.kind ?? (userInputCount > 0 ? "userInput" : "permission"),
      ...(interaction.toolName ? { toolName: interaction.toolName } : {}),
      ...(interaction.pendingReason ? { pendingReason: interaction.pendingReason } : {}),
      permissionCount,
      userInputCount,
    });
  }

  return items.sort((left, right) => {
    const rankDelta = severityRank(left.severity) - severityRank(right.severity);
    if (rankDelta !== 0) return rankDelta;
    if (left.createdAt !== right.createdAt) return left.createdAt - right.createdAt;
    return left.id.localeCompare(right.id);
  });
}

export function countRoundtablePending(
  snapshot: CoordinationRoundtableSnapshot | undefined,
): number {
  return buildPendingItems(snapshot).length;
}

/** 活跃组里绑定为统筹的会话（普通会话列表需隐藏，只列在圆桌区）。 */
export function collectRoundtableLeaderSessionIds(
  groups: readonly CoordinationGroupPublic[],
): ReadonlySet<string> {
  const ids = new Set<string>();
  for (const group of groups) {
    if (group.status !== "active") continue;
    if (group.leaderSessionId) ids.add(group.leaderSessionId);
  }
  return ids;
}

/** 活跃组成员 -> 所属桌映射，供普通会话行菜单「回到圆桌」。 */
export function buildRoundtableMemberGroupIndex(
  groups: readonly CoordinationGroupPublic[],
  snapshots: Record<string, CoordinationRoundtableSnapshot | undefined>,
): ReadonlyMap<string, { groupId: string; title: string }> {
  const index = new Map<string, { groupId: string; title: string }>();
  for (const group of groups) {
    if (group.status !== "active") continue;
    const snapshot = snapshots[group.groupId];
    if (!snapshot) continue;
    for (const member of snapshot.members) {
      if (!index.has(member.sessionId)) {
        index.set(member.sessionId, { groupId: group.groupId, title: group.title });
      }
    }
  }
  return index;
}

function hasBlockingSignal(
  member: {
    sessionId: string;
    pendingPermissionCount?: number;
    pendingUserInputCount?: number;
  },
  pendingBySession: Map<string, CoordinationPendingInteraction>,
): boolean {
  if ((member.pendingPermissionCount ?? 0) + (member.pendingUserInputCount ?? 0) > 0) return true;
  const pending = pendingBySession.get(member.sessionId);
  if (!pending) return false;
  return (pending.permissionCount ?? 0) + (pending.userInputCount ?? 0) > 0;
}

function looksBlockedOutcome(outcome?: string): boolean {
  if (!outcome) return false;
  return /fail|error|block|wait|pending|reject/i.test(outcome);
}

/** 成员排序：阻塞者优先，其次最近活跃，最后按 sessionId 稳定排序。 */
export function sortRoundtableMembers<
  T extends {
    sessionId: string;
    lastOutcome?: string;
    lastSeenAt?: number;
    pendingPermissionCount?: number;
    pendingUserInputCount?: number;
  },
>(members: readonly T[], pendingInteractions: readonly CoordinationPendingInteraction[] = []): T[] {
  const pendingBySession = new Map(pendingInteractions.map((item) => [item.sessionId, item]));
  return [...members].sort((left, right) => {
    const leftBlocking = hasBlockingSignal(left, pendingBySession) ? 0 : 1;
    const rightBlocking = hasBlockingSignal(right, pendingBySession) ? 0 : 1;
    if (leftBlocking !== rightBlocking) return leftBlocking - rightBlocking;
    const leftFailed = looksBlockedOutcome(left.lastOutcome) ? 0 : 1;
    const rightFailed = looksBlockedOutcome(right.lastOutcome) ? 0 : 1;
    if (leftFailed !== rightFailed) return leftFailed - rightFailed;
    const seenDelta = (right.lastSeenAt ?? 0) - (left.lastSeenAt ?? 0);
    if (seenDelta !== 0) return seenDelta;
    return left.sessionId.localeCompare(right.sessionId);
  });
}

export function getMemberPendingCount(
  member: { sessionId: string; pendingPermissionCount?: number; pendingUserInputCount?: number },
  pendingInteractions: readonly CoordinationPendingInteraction[] = [],
): { permissionCount: number; userInputCount: number } {
  const pending = pendingInteractions.find((item) => item.sessionId === member.sessionId);
  return {
    permissionCount: Math.max(member.pendingPermissionCount ?? 0, pending?.permissionCount ?? 0),
    userInputCount: Math.max(member.pendingUserInputCount ?? 0, pending?.userInputCount ?? 0),
  };
}

/** 分支或工作树短标识：优先分支名，其次路径末段，最后会话短 id。 */
export function getMemberShortLabel(member: {
  sessionId: string;
  branchName?: string;
  worktreePath?: string;
}): string | null {
  const branch = member.branchName?.trim();
  if (branch) return branch;
  const worktreePath = member.worktreePath?.trim();
  if (worktreePath) {
    const leaf = worktreePath.split(/[\\/]/u).filter(Boolean).pop();
    if (leaf) return leaf;
  }
  return member.sessionId ? member.sessionId.slice(0, 8) : null;
}

const ROUNDTABLE_MEMBER_STATUS_KEYS: Record<string, string> = {
  completed: "roundtable.member.status.completed",
  completedsuccess: "roundtable.member.status.completed",
  succeeded: "roundtable.member.status.completed",
  interrupted: "roundtable.member.status.interrupted",
  completedinterrupted: "roundtable.member.status.interrupted",
  stopped: "roundtable.member.status.interrupted",
  error: "roundtable.member.status.error",
  failed: "roundtable.member.status.error",
  running: "roundtable.member.status.running",
  working: "roundtable.member.status.running",
  prewarming: "roundtable.member.status.prewarming",
  draft: "roundtable.member.status.draft",
  waiting: "roundtable.member.status.waiting",
  waiting_permission: "roundtable.member.status.waiting",
  waiting_user_input: "roundtable.member.status.waiting",
};

/**
 * 成员状态（lastOutcome 优先，其次 lastPhase）-> i18n key。
 * 未知值回退为空闲，避免把内部英文枚举直接展示给用户。
 */
export function resolveRoundtableMemberStatusId(member: {
  lastOutcome?: string;
  lastPhase?: string;
}): string {
  const raw = (member.lastOutcome?.trim() || member.lastPhase?.trim() || "").toLowerCase();
  if (!raw) return "roundtable.member.idle";
  return ROUNDTABLE_MEMBER_STATUS_KEYS[raw] ?? "roundtable.member.idle";
}

/** 默认桌名：目标首行，或 i18n 提供的「新圆桌」。 */
export function deriveRoundtableTitle(goal: string, fallbackTitle: string): string {
  const firstLine = goal
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .find(Boolean);
  if (!firstLine) return fallbackTitle;
  return firstLine.slice(0, 60);
}

/** 文件变更视图：按工作树分组，并标出跨工作树同路径的「可能冲突」。 */
export function analyzeWorktreeChanges(
  worktrees: readonly CoordinationWorktreeChanges[],
): RoundtableViewWorktree[] {
  const worktreesByPath = new Map<string, number>();
  for (const worktree of worktrees) {
    for (const file of worktree.files) {
      worktreesByPath.set(file.path, (worktreesByPath.get(file.path) ?? 0) + 1);
    }
  }
  return worktrees.map((worktree) => ({
    worktreePath: worktree.worktreePath,
    shared: worktree.shared,
    sessionIds: [...worktree.sessionIds],
    available: worktree.available,
    ...(worktree.unavailableReason ? { unavailableReason: worktree.unavailableReason } : {}),
    files: worktree.files.map((file) => ({ ...file })),
    conflictPaths: worktree.files
      .filter((file) => (worktreesByPath.get(file.path) ?? 0) > 1)
      .map((file) => file.path),
  }));
}

const ROUNDTABLE_DELEGATION_STATUS_KEYS: Record<CoordinationDelegationStatus, string> = {
  pending: "roundtable.delegation.status.pending",
  accepted: "roundtable.delegation.status.accepted",
  running: "roundtable.delegation.status.running",
  stopping: "roundtable.delegation.status.stopping",
  delivered: "roundtable.delegation.status.delivered",
  failed: "roundtable.delegation.status.failed",
  interrupted: "roundtable.delegation.status.interrupted",
  stopped: "roundtable.delegation.status.stopped",
  withdrawn: "roundtable.delegation.status.withdrawn",
  cancelled: "roundtable.delegation.status.cancelled",
  blocked: "roundtable.delegation.status.blocked",
};

/** 委派状态 -> i18n key；未知值回退为通用文案，不把英文枚举直接展示给用户。 */
export function resolveRoundtableDelegationStatusId(status: string | undefined): string {
  if (!status) return "roundtable.delegation.status.unknown";
  return (
    ROUNDTABLE_DELEGATION_STATUS_KEYS[status as CoordinationDelegationStatus] ??
    "roundtable.delegation.status.unknown"
  );
}

const ROUNDTABLE_DELEGATION_KIND_KEYS: Record<CoordinationDelegationKind, string> = {
  create: "roundtable.delegation.kind.create",
  assign: "roundtable.delegation.kind.assign",
  followup: "roundtable.delegation.kind.followup",
  retry: "roundtable.delegation.kind.retry",
};

/** 委派类型 -> i18n key；未知值回退为通用文案。 */
export function resolveRoundtableDelegationKindId(kind: string | undefined): string {
  if (!kind) return "roundtable.delegation.kind.unknown";
  return (
    ROUNDTABLE_DELEGATION_KIND_KEYS[kind as CoordinationDelegationKind] ??
    "roundtable.delegation.kind.unknown"
  );
}

const ROUNDTABLE_DELEGATION_ACTIVE_STATUSES = new Set<CoordinationDelegationStatus>([
  "pending",
  "accepted",
  "running",
  "stopping",
]);
const ROUNDTABLE_DELEGATION_BLOCKED_STATUSES = new Set<CoordinationDelegationStatus>([
  "blocked",
  "failed",
  "interrupted",
]);

/** 非终态委派（pending / accepted / running / stopping）。 */
export function isRoundtableDelegationActive(status: CoordinationDelegationStatus): boolean {
  return ROUNDTABLE_DELEGATION_ACTIVE_STATUSES.has(status);
}

/** 从委派 error 字段提取可读原文，供上层按已知 code 翻译。 */
export function extractRoundtableDelegationErrorText(error: unknown): string | null {
  if (typeof error !== "string") return null;
  const text = error.trim();
  return text || null;
}

export interface RoundtableProgressNextView {
  delegationId: string;
  sessionId: string;
  kindId: string;
  statusId: string;
  createdAt: number;
}

export interface RoundtableProgressFailureView {
  delegationId: string;
  sessionId: string;
  statusId: string;
  errorText: string | null;
  updatedAt: number;
}

export interface RoundtableProgressView {
  hasDelegations: boolean;
  delivered: number;
  total: number;
  running: number;
  pending: number;
  blocked: number;
  next: RoundtableProgressNextView | null;
  lastFailure: RoundtableProgressFailureView | null;
}

const EMPTY_ROUNDTABLE_PROGRESS: RoundtableProgressView = {
  hasDelegations: false,
  delivered: 0,
  total: 0,
  running: 0,
  pending: 0,
  blocked: 0,
  next: null,
  lastFailure: null,
};

/**
 * 右栏「进度」视图模型：
 * - 只统计非 create 委派；reserved 成员（准备中）不计入分母与各计数；
 * - next 取最早创建的非终态委派；lastFailure 取最近一条带 error 的委派。
 */
export function buildRoundtableProgress(
  snapshot: CoordinationRoundtableSnapshot | undefined,
): RoundtableProgressView {
  const delegations = snapshot?.delegations ?? [];
  if (!snapshot || delegations.length === 0) return { ...EMPTY_ROUNDTABLE_PROGRESS };

  const reservedSessions = new Set<string>();
  for (const member of snapshot.members) {
    if (member.state === "reserved") reservedSessions.add(member.sessionId);
  }
  const relevant = delegations
    .filter((delegation) => delegation.kind !== "create")
    .filter((delegation) => !reservedSessions.has(delegation.sessionId));
  if (relevant.length === 0) return { ...EMPTY_ROUNDTABLE_PROGRESS };

  let delivered = 0;
  let running = 0;
  let pending = 0;
  let blocked = 0;
  let next: CoordinationDelegationPublic | null = null;
  let lastFailure: CoordinationDelegationPublic | null = null;

  for (const delegation of relevant) {
    if (delegation.status === "delivered") delivered += 1;
    if (delegation.status === "running" || delegation.status === "stopping") running += 1;
    if (delegation.status === "pending" || delegation.status === "accepted") pending += 1;
    if (ROUNDTABLE_DELEGATION_BLOCKED_STATUSES.has(delegation.status)) blocked += 1;

    if (isRoundtableDelegationActive(delegation.status)) {
      if (
        !next ||
        delegation.createdAt < next.createdAt ||
        (delegation.createdAt === next.createdAt &&
          delegation.delegationId.localeCompare(next.delegationId) < 0)
      ) {
        next = delegation;
      }
    }

    if (extractRoundtableDelegationErrorText(delegation.error)) {
      if (
        !lastFailure ||
        delegation.updatedAt > lastFailure.updatedAt ||
        (delegation.updatedAt === lastFailure.updatedAt &&
          delegation.delegationId.localeCompare(lastFailure.delegationId) > 0)
      ) {
        lastFailure = delegation;
      }
    }
  }

  return {
    hasDelegations: true,
    delivered,
    total: relevant.length,
    running,
    pending,
    blocked,
    next: next
      ? {
          delegationId: next.delegationId,
          sessionId: next.sessionId,
          kindId: resolveRoundtableDelegationKindId(next.kind),
          statusId: resolveRoundtableDelegationStatusId(next.status),
          createdAt: next.createdAt,
        }
      : null,
    lastFailure: lastFailure
      ? {
          delegationId: lastFailure.delegationId,
          sessionId: lastFailure.sessionId,
          statusId: resolveRoundtableDelegationStatusId(lastFailure.status),
          errorText: extractRoundtableDelegationErrorText(lastFailure.error),
          updatedAt: lastFailure.updatedAt,
        }
      : null,
  };
}

/** 成员行状态徽标（按优先级）：准备中 / 接管中 / 你在负责 / 已停用。 */
export function resolveRoundtableMemberBadgeIds(member: CoordinationMemberPublic): string[] {
  const ids: string[] = [];
  if (member.state === "reserved") ids.push("roundtable.member.badge.reserved");
  if (member.controlMode === "taking_over") ids.push("roundtable.member.badge.takingOver");
  if (member.controlMode === "human") ids.push("roundtable.member.badge.human");
  if (member.disabledBy === "human") ids.push("roundtable.member.badge.disabled");
  return ids;
}

export interface RoundtableMemberActionView {
  canTakeover: boolean;
  canRelease: boolean;
  /** controlMode=taking_over：菜单显示「接管中…」且不可重复提交。 */
  takingOver: boolean;
  canStop: boolean;
  /** 成员委派已是 stopping：菜单显示「停止中」且不可重复提交。 */
  stopPending: boolean;
  hasActiveDelegations: boolean;
  /** 人工接管完成后提供打开原会话入口。 */
  openSession: boolean;
}

/** 成员行菜单动作：受委派控制能力、组状态与成员控制态/预留态约束。 */
export function resolveRoundtableMemberActions(params: {
  member: CoordinationMemberPublic;
  delegations: readonly CoordinationDelegationPublic[];
  canControlDelegation: boolean;
}): RoundtableMemberActionView {
  const { member, delegations, canControlDelegation } = params;
  const controlMode = member.controlMode ?? "auto";
  const hasActiveDelegations = delegations.some((delegation) =>
    isRoundtableDelegationActive(delegation.status),
  );
  const stopPending = delegations.some((delegation) => delegation.status === "stopping");
  return {
    canTakeover:
      canControlDelegation &&
      controlMode === "auto" &&
      member.state !== "reserved" &&
      member.enabled !== false,
    canRelease: canControlDelegation && controlMode === "human",
    takingOver: canControlDelegation && controlMode === "taking_over",
    canStop: canControlDelegation && hasActiveDelegations,
    stopPending,
    hasActiveDelegations,
    openSession: controlMode === "human",
  };
}

export function formatRoundtableErrorCode(error: unknown): string | null {
  if (!error || typeof error !== "object") return null;
  const code = (error as { code?: unknown }).code;
  if (typeof code === "string" && code.trim()) return code.trim();
  const message = (error as { message?: unknown }).message;
  if (typeof message !== "string") return null;
  const known = [
    "disabled",
    "unavailable",
    "conflict",
    "invalid_input",
    "forbidden",
    "not_found",
    "already_in_group",
    "workspace_mismatch",
    "archived",
    "deleted",
    "no_first_turn",
    "not_root_session",
    "automation",
    "is_leader",
    "quota_exceeded",
  ];
  for (const candidate of known) {
    if (message.includes(candidate)) return candidate;
  }
  return null;
}

export function resolveRejectedMemberReasonId(code: string): string {
  return `roundtable.rejected.${code}`;
}

/** 会话选项过滤：排除归档、当前桌统筹、已在成员中的会话。 */
export function filterAddableSessionOptions(params: {
  tasks: readonly RoundtableSessionOption[];
  workspacePath: string;
  workspaceIdentity?: string | null;
  excludeSessionIds: ReadonlySet<string>;
}): RoundtableSessionOption[] {
  const { tasks, workspacePath, workspaceIdentity, excludeSessionIds } = params;
  const seen = new Set<string>();
  const options: RoundtableSessionOption[] = [];
  for (const task of tasks) {
    if (task.archived) continue;
    if (excludeSessionIds.has(task.taskId)) continue;
    if (!isRoundtableSessionOptionInWorkspace(task, { workspacePath, workspaceIdentity })) continue;
    if (seen.has(task.taskId)) continue;
    seen.add(task.taskId);
    options.push(task);
  }
  return options;
}
