import type { SessionSummary } from "@zcode/shared/zcode-protocol-v4";
import {
  classifyCoordination,
  type CoordinationDecision,
  type CoordinationSummarySnapshot,
} from "#src/session-coordination/classifier.js";
import {
  parsePendingSummaryJson,
  type CoordinationGroupRow,
  type CoordinationMemberRow,
} from "#src/session-coordination/repo.js";

export interface PendingWaitState {
  permissionSince: number | null;
  userInputSince: number | null;
  reason: string | null;
  /** 本轮等待是否已产出人类升级单，避免无事件 tick 每次重复合并同一条升级。 */
  permissionEscalated: boolean;
  userInputEscalated: boolean;
}

export function summaryToSnapshot(summary: SessionSummary): CoordinationSummarySnapshot {
  return {
    sessionId: summary.sessionId,
    phase: summary.phase,
    ...(summary.lastOutcome ? { lastOutcome: summary.lastOutcome } : {}),
    lastActivityAt: summary.lastActivityAt,
    ...(summary.lastAssistantPreview ? { lastAssistantPreview: summary.lastAssistantPreview } : {}),
    ...(summary.pendingInteractionSummary
      ? {
          pendingInteractionSummary: {
            permissionCount: summary.pendingInteractionSummary.permissionCount,
            userInputCount: summary.pendingInteractionSummary.userInputCount,
          },
        }
      : {}),
  };
}

export function updatePendingWaitState(
  pendingWait: Map<string, PendingWaitState>,
  key: string,
  current: CoordinationSummarySnapshot | null | undefined,
  pendingReason: string | null,
  at: number,
): PendingWaitState {
  const existing = pendingWait.get(key) ?? {
    permissionSince: null,
    userInputSince: null,
    reason: null,
    permissionEscalated: false,
    userInputEscalated: false,
  };
  const permissionCount = current?.pendingInteractionSummary?.permissionCount ?? 0;
  const userInputCount = current?.pendingInteractionSummary?.userInputCount ?? 0;
  if (permissionCount > 0 && existing.permissionSince === null) {
    existing.permissionSince = at;
    existing.permissionEscalated = false;
  }
  if (userInputCount > 0 && existing.userInputSince === null) {
    existing.userInputSince = at;
    existing.userInputEscalated = false;
  }
  // 计数归零时不在这里清空 since：保留给本轮分类器产出 auto_close，再由调用方收尾清理。
  existing.reason = pendingReason;
  pendingWait.set(key, existing);
  return existing;
}

/**
 * 无新事件时的等待补评：
 * 根因：pendingWait 只由 handleSummaryChange 驱动，成员进入权限/提问等待后不再有新摘要事件，
 * 到期升级（E8/E9）和计数归零清理就永远不会发生；进程重启还会丢失内存里的等待起点。
 * 修复：每个 tick 用持久时钟复核等待态；内存缺失时从 member.lastSeenAt + lastPendingSummaryJson
 * 恢复等待基线（lastSeenAt 是最后一次观察到等待态的时间），保证静默期也能到期升级并清理。
 *
 * 返回 null 表示本轮无需分类或尚未到期；返回 nextWait 时由调用方先 applyDecisions 再写回状态，
 * 保持与原有「先落业务决策、后更新等待标记」的顺序一致。
 */
export function computePendingWaitStep(input: {
  pendingWait: Map<string, PendingWaitState>;
  key: string;
  group: CoordinationGroupRow;
  member: CoordinationMemberRow;
  summary: SessionSummary | null;
  at: number;
}): { decisions: CoordinationDecision[]; nextWait: PendingWaitState } | null {
  const { pendingWait, key, group, member, summary, at } = input;
  const persisted = parsePendingSummaryJson(member.lastPendingSummaryJson);
  const permissionCount =
    summary?.pendingInteractionSummary?.permissionCount ?? persisted?.permissionCount ?? 0;
  const userInputCount =
    summary?.pendingInteractionSummary?.userInputCount ?? persisted?.userInputCount ?? 0;

  let wait = pendingWait.get(key);
  if (!wait) {
    if (permissionCount === 0 && userInputCount === 0) return null;
    const baseline = member.lastSeenAt ?? at;
    wait = {
      permissionSince: permissionCount > 0 ? baseline : null,
      userInputSince: userInputCount > 0 ? baseline : null,
      reason: persisted?.reason ?? null,
      permissionEscalated: false,
      userInputEscalated: false,
    };
    pendingWait.set(key, wait);
  }

  const needPermissionEscalate =
    permissionCount > 0 &&
    wait.permissionSince !== null &&
    !wait.permissionEscalated &&
    at - wait.permissionSince >= group.policy.permissionWaitMs;
  const needUserEscalate =
    userInputCount > 0 &&
    wait.userInputSince !== null &&
    !wait.userInputEscalated &&
    at - wait.userInputSince >= group.policy.userInputWaitMs;
  const closePermission = permissionCount === 0 && wait.permissionSince !== null;
  const closeUser = userInputCount === 0 && wait.userInputSince !== null;
  if (!needPermissionEscalate && !needUserEscalate && !closePermission && !closeUser) {
    return null;
  }

  const current: CoordinationSummarySnapshot = summary
    ? summaryToSnapshot(summary)
    : {
        sessionId: member.sessionId,
        ...(member.lastPhase ? { phase: member.lastPhase } : {}),
        ...(member.lastOutcome ? { lastOutcome: member.lastOutcome } : {}),
        ...(permissionCount > 0 || userInputCount > 0
          ? { pendingInteractionSummary: { permissionCount, userInputCount } }
          : {}),
      };
  // previous 与 current 相同，只让分类器产出等待相关决策（E8/E9 与 auto_close），
  // 不重复产出完成/失败/重试等由摘要变化驱动的其他事件。
  const decisions = classifyCoordination({
    groupId: group.groupId,
    now: at,
    member: { sessionId: member.sessionId, notifyOnComplete: member.notifyOnComplete },
    previous: current,
    current,
    pendingWait: {
      permissionSince: wait.permissionSince,
      userInputSince: wait.userInputSince,
      reason: wait.reason,
    },
    policy: {
      permissionWaitMs: group.policy.permissionWaitMs,
      userInputWaitMs: group.policy.userInputWaitMs,
      modelRetryStallMs: group.policy.modelRetryStallMs,
    },
  }).filter(
    (decision) =>
      decision.type === "auto_close_human" ||
      (decision.type === "human_request" &&
        (decision.kind === "permission_wait" || decision.kind === "user_input_wait")) ||
      (decision.type === "inbox" && decision.kind === "permission_wait"),
  );

  const nextWait: PendingWaitState = {
    ...wait,
    permissionEscalated: wait.permissionEscalated || needPermissionEscalate,
    userInputEscalated: wait.userInputEscalated || needUserEscalate,
    permissionSince: closePermission ? null : wait.permissionSince,
    userInputSince: closeUser ? null : wait.userInputSince,
  };
  if (closePermission) nextWait.permissionEscalated = false;
  if (closeUser) nextWait.userInputEscalated = false;
  return { decisions, nextWait };
}
