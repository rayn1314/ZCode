import { createHash } from "node:crypto";
import type { CoordinationSeverity } from "#src/session-coordination/repo.js";

/**
 * 纯函数分级器（E1–E10）：只吃「信号 + 上下文快照」，返回 Decision[]，无 I/O 无副作用。
 * E11–E12 属 P2，不在 P1 范围内。
 */
export interface CoordinationSummarySnapshot {
  sessionId: string;
  phase?: string;
  lastOutcome?: string;
  lastActivityAt?: number;
  lastAssistantPreview?: string;
  pendingInteractionSummary?: { permissionCount: number; userInputCount: number };
}

export interface CoordinationModelRetrySignal {
  active: boolean;
  since?: number | null;
  attempts?: number;
  reason?: string;
  recovered?: boolean;
  provider?: string;
  model?: string;
  lastReason?: string;
}

export interface CoordinationStreamRecoveryBlockedSignal {
  reason: "running_side_effect" | "unknown_side_effect" | "non_retryable_failure";
  message?: string;
  toolName?: string;
}

export interface CoordinationClassifierInput {
  groupId: string;
  now: number;
  member: { sessionId: string; notifyOnComplete: boolean };
  previous?: CoordinationSummarySnapshot | null;
  current?: CoordinationSummarySnapshot | null;
  pendingWait?: {
    permissionSince?: number | null;
    userInputSince?: number | null;
    reason?: string | null;
  };
  modelRetry?: CoordinationModelRetrySignal;
  streamRecoveryBlocked?: CoordinationStreamRecoveryBlockedSignal;
  turnError?: { message: string; code?: string; retryable?: boolean };
  runtimeExited?: {
    workspaceKey?: string;
    exitCode: number | null;
    signal: string | null;
    recentCountIn10m?: number;
    affectedMembers?: number;
  };
  policy?: {
    permissionWaitMs?: number;
    userInputWaitMs?: number;
    modelRetryStallMs?: number;
  };
}

export type CoordinationDecision =
  | {
      type: "inbox";
      kind: string;
      severity: CoordinationSeverity;
      fingerprint: string;
      sessionId?: string;
      title: string;
      body: Record<string, unknown>;
    }
  | {
      type: "leader_request";
      kind: string;
      category: string;
      severity: CoordinationSeverity;
      fingerprint: string;
      sessionId?: string;
      title: string;
      payload: Record<string, unknown>;
    }
  | {
      type: "human_request";
      kind: "permission_wait" | "user_input_wait" | "runtime_unstable" | "stream_recovery_blocked";
      severity: CoordinationSeverity;
      dedupeOpenKey: string;
      fingerprint: string;
      sessionId?: string;
      title: string;
      payload: Record<string, unknown>;
    }
  | {
      type: "auto_close_human";
      kind: "permission_wait" | "user_input_wait";
      sessionId: string;
    };

const DEFAULT_PERMISSION_WAIT_MS = 5 * 60_000;
const DEFAULT_USER_INPUT_WAIT_MS = 10 * 60_000;
const DEFAULT_MODEL_RETRY_STALL_MS = 5 * 60_000;
const COMPLETE_COALESCE_WINDOW_MS = 120_000;

function hash(parts: Array<string | number | null | undefined>): string {
  return createHash("sha256")
    .update(parts.map((part) => String(part ?? "")).join("\u0000"))
    .digest("hex");
}

function shortHash(value: string, length = 24): string {
  return createHash("sha256").update(value).digest("hex").slice(0, length);
}

/** 去掉时间戳、UUID、纯数字耗时；同指纹才聚合，避免每次重试都开新 episode。 */
export function normalizeCoordinationReason(value: string | undefined | null): string {
  return (value ?? "")
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/giu, "<uuid>")
    .replace(/\d{4}-\d{2}-\d{2}[T ][\d:.+-]+Z?/gu, "<ts>")
    .replace(/\b\d+(?:\.\d+)?\s*(?:ms|s|sec|seconds?|m|min|minutes?)\b/giu, "<duration>")
    .replace(/\b\d+\b/gu, "<n>")
    .replace(/\s+/gu, " ")
    .trim()
    .toLowerCase();
}

function truncate(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`;
}

function isErrorState(summary: CoordinationSummarySnapshot | null | undefined): boolean {
  return summary?.phase === "error" || summary?.lastOutcome === "error";
}

function isCompletedState(summary: CoordinationSummarySnapshot | null | undefined): boolean {
  if (!summary) return false;
  if (summary.lastOutcome === "error" || summary.lastOutcome === "interrupted") return false;
  return summary.phase === "completedSuccess" || summary.lastOutcome === "completed";
}

function isInterruptedState(summary: CoordinationSummarySnapshot | null | undefined): boolean {
  if (!summary) return false;
  return summary.phase === "completedInterrupted" || summary.lastOutcome === "interrupted";
}

export function classifyCoordination(input: CoordinationClassifierInput): CoordinationDecision[] {
  const decisions: CoordinationDecision[] = [];
  const { groupId, now, member, current, previous } = input;
  const sessionId = member.sessionId;
  const permissionWaitMs = input.policy?.permissionWaitMs ?? DEFAULT_PERMISSION_WAIT_MS;
  const userInputWaitMs = input.policy?.userInputWaitMs ?? DEFAULT_USER_INPUT_WAIT_MS;
  const modelRetryStallMs = input.policy?.modelRetryStallMs ?? DEFAULT_MODEL_RETRY_STALL_MS;

  // E3：StreamRecoveryBlocked（绝不自动重跑 turn）
  if (input.streamRecoveryBlocked) {
    const signal = input.streamRecoveryBlocked;
    const normalized = normalizeCoordinationReason(`${signal.reason}:${signal.message ?? ""}`);
    const fingerprint = hash([groupId, sessionId, "stream_recovery_blocked", normalized]);
    decisions.push({
      type: "leader_request",
      kind: "stream_recovery_blocked",
      category: "stream_recovery_blocked",
      severity: "critical",
      fingerprint,
      sessionId,
      title: `流恢复被阻断（${signal.reason}）`,
      payload: {
        reason: signal.reason,
        message: truncate(signal.message ?? "", 500),
        ...(signal.toolName ? { toolName: signal.toolName } : {}),
        advice:
          "程序不会自动重跑回合。请先核对已落盘文件/提交与工具账本，再用 CoordRetryMember 让它自查现场，或用 CoordSendMember 派回原会话处理。",
      },
    });
    if (signal.reason !== "non_retryable_failure") {
      decisions.push({
        type: "human_request",
        kind: "stream_recovery_blocked",
        severity: "critical",
        dedupeOpenKey: `esc:${shortHash(`stream_recovery_blocked:${sessionId}:${signal.reason}`)}`,
        fingerprint,
        sessionId,
        title: `流恢复被阻断且存在副作用风险（${signal.reason}）`,
        payload: {
          reason: signal.reason,
          message: truncate(signal.message ?? "", 500),
          ...(signal.toolName ? { toolName: signal.toolName } : {}),
        },
      });
    }
  }

  // E4：回合失败（E3 已生成处置的阻断恢复事件不重复另发）
  if (
    !input.streamRecoveryBlocked &&
    (input.turnError || (isErrorState(current) && !isErrorState(previous)))
  ) {
    const message = truncate(
      input.turnError?.message ?? current?.lastAssistantPreview ?? "回合结束状态为 error",
      500,
    );
    const code = normalizeCoordinationReason(input.turnError?.code ?? "turn_error");
    const fingerprint = hash([groupId, sessionId, "turn_error", code]);
    decisions.push({
      type: "leader_request",
      kind: "turn_error",
      category: "turn_error",
      severity: "warn",
      fingerprint,
      sessionId,
      title: `组员回合失败：${truncate(message, 80)}`,
      payload: {
        code: input.turnError?.code ?? "turn_error",
        message,
        ...(input.turnError?.retryable !== undefined
          ? { retryable: input.turnError.retryable }
          : {}),
        advice:
          "程序不自动续跑。先 CoordReadMember 看错误与工作树状态，再选择 CoordRetryMember（先自查现场）或 CoordSendMember（派回原会话修）。",
      },
    });
  }

  // E1：自动重试后恢复成功
  if (
    input.modelRetry?.recovered &&
    isCompletedState(current) &&
    !isErrorState(current) &&
    !isInterruptedState(current)
  ) {
    const normalized = normalizeCoordinationReason(
      input.modelRetry.lastReason ?? input.modelRetry.reason,
    );
    decisions.push({
      type: "inbox",
      kind: "stream_recovered",
      severity: "info",
      fingerprint: hash([groupId, sessionId, "stream_recovered", normalized]),
      sessionId,
      title: "组员自动重试后已恢复",
      body: {
        recovered: true,
        provider: input.modelRetry.provider,
        model: input.modelRetry.model,
        attempts: input.modelRetry.attempts,
        lastReason: input.modelRetry.lastReason ?? input.modelRetry.reason,
      },
    });
  }

  // E2：自动重试持续未恢复（超过 5 分钟）
  if (
    input.modelRetry?.active &&
    input.modelRetry.since != null &&
    now - input.modelRetry.since >= modelRetryStallMs &&
    !isCompletedState(current) &&
    !isErrorState(current)
  ) {
    const minutes = Math.max(1, Math.round((now - input.modelRetry.since) / 60_000));
    const normalized = normalizeCoordinationReason(input.modelRetry.reason);
    decisions.push({
      type: "inbox",
      kind: "retry_stalled",
      severity: "warn",
      fingerprint: hash([groupId, sessionId, "retry_stalled", normalized]),
      sessionId,
      title: `组员仍在自动重试（已持续 ${minutes} 分钟）`,
      body: {
        minutes,
        attempts: input.modelRetry.attempts,
        reason: input.modelRetry.reason,
        provider: input.modelRetry.provider,
        model: input.modelRetry.model,
      },
    });
  }

  // E5：正常完成（默认写聚合知会卡）
  if (isCompletedState(current) && !isCompletedState(previous)) {
    if (member.notifyOnComplete) {
      const bucket = Math.floor(now / COMPLETE_COALESCE_WINDOW_MS);
      decisions.push({
        type: "inbox",
        kind: "member_completed",
        severity: "info",
        fingerprint: hash([groupId, sessionId, "completed", bucket]),
        sessionId,
        title: "组员已完成本轮",
        body: {
          phase: current?.phase,
          lastOutcome: current?.lastOutcome,
          preview: truncate(current?.lastAssistantPreview ?? "", 300),
          lastActivityAt: current?.lastActivityAt ?? null,
        },
      });
    }
  }

  // E6：中断结束（含用户 Esc；永不自动续跑）
  if (isInterruptedState(current) && !isInterruptedState(previous)) {
    if (member.notifyOnComplete) {
      const bucket = Math.floor(now / COMPLETE_COALESCE_WINDOW_MS);
      decisions.push({
        type: "inbox",
        kind: "member_interrupted",
        severity: "info",
        fingerprint: hash([groupId, sessionId, "interrupted", bucket]),
        sessionId,
        title: "组员回合被中断",
        body: {
          phase: current?.phase,
          lastOutcome: current?.lastOutcome,
          preview: truncate(current?.lastAssistantPreview ?? "", 300),
          note: "可能是用户手动 Esc；程序不会自动发消息续跑。",
        },
      });
    }
  }

  // E7：工作区 runtime 异常退出（聚合一张知会；10 分钟内 ≥3 次转找人）
  if (input.runtimeExited) {
    const exited = input.runtimeExited;
    const workspaceKey = exited.workspaceKey ?? "workspace";
    decisions.push({
      type: "inbox",
      kind: "runtime_exited",
      severity: "warn",
      fingerprint: hash([groupId, workspaceKey, "runtime_exited"]),
      title: "组员工作区 runtime 异常退出",
      body: {
        exitCode: exited.exitCode,
        signal: exited.signal,
        affectedMembers: exited.affectedMembers ?? 0,
        note: "重连后会按真实会话事件补判完成/失败；本卡只做聚合告知，不把一次退出拆成 N 条组员报错。",
      },
    });
    if ((exited.recentCountIn10m ?? 0) >= 3) {
      decisions.push({
        type: "human_request",
        kind: "runtime_unstable",
        severity: "critical",
        dedupeOpenKey: `auto-esc:runtime_unstable:${workspaceKey}`,
        fingerprint: hash([groupId, workspaceKey, "runtime_unstable"]),
        title: "工作区 runtime 10 分钟内异常退出 ≥3 次",
        payload: {
          workspaceKey,
          exitCode: exited.exitCode,
          signal: exited.signal,
          recentCountIn10m: exited.recentCountIn10m,
          note: "请人类核对宿主进程与内存/升级状态。",
        },
      });
    }
  }

  // E8：卡权限超时 → 找人 + 给组长知会
  const permissionCount = current?.pendingInteractionSummary?.permissionCount ?? 0;
  const permissionSince = input.pendingWait?.permissionSince ?? null;
  if (permissionCount > 0) {
    if (permissionSince !== null && now - permissionSince >= permissionWaitMs) {
      const reason = truncate(input.pendingWait?.reason ?? "等待人类批准权限", 200);
      decisions.push({
        type: "human_request",
        kind: "permission_wait",
        severity: "warn",
        dedupeOpenKey: `auto-esc:permission_wait:${sessionId}`,
        fingerprint: hash([groupId, sessionId, "permission_wait"]),
        sessionId,
        title: `组员卡权限等待超过 ${Math.round(permissionWaitMs / 60_000)} 分钟`,
        payload: {
          permissionCount,
          reason,
          note: "人类升级单；组长不代批权限。",
        },
      });
      decisions.push({
        type: "inbox",
        kind: "permission_wait",
        severity: "info",
        fingerprint: hash([groupId, sessionId, "permission_wait_inbox"]),
        sessionId,
        title: "组员在等待人类批准权限",
        body: {
          permissionCount,
          reason,
          waitedMs: now - permissionSince,
        },
      });
    }
  } else if (permissionSince !== null) {
    decisions.push({ type: "auto_close_human", kind: "permission_wait", sessionId });
  }

  // E9：AI 提问等人答超时 → 找人（不代答）
  const userInputCount = current?.pendingInteractionSummary?.userInputCount ?? 0;
  const userInputSince = input.pendingWait?.userInputSince ?? null;
  if (userInputCount > 0) {
    if (userInputSince !== null && now - userInputSince >= userInputWaitMs) {
      const reason = truncate(input.pendingWait?.reason ?? "等待人类回答提问", 200);
      decisions.push({
        type: "human_request",
        kind: "user_input_wait",
        severity: "warn",
        dedupeOpenKey: `auto-esc:user_input_wait:${sessionId}`,
        fingerprint: hash([groupId, sessionId, "user_input_wait"]),
        sessionId,
        title: `组员提问等待超过 ${Math.round(userInputWaitMs / 60_000)} 分钟`,
        payload: {
          userInputCount,
          reason,
          note: "人类升级单；业务取舍由人回答，组长不代答。",
        },
      });
    }
  } else if (userInputSince !== null) {
    decisions.push({ type: "auto_close_human", kind: "user_input_wait", sessionId });
  }

  return decisions;
}
