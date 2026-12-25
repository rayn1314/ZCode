import {
  isZCodeModelRetryRecoveryProgressPayload,
  normalizeZCodeApiRetryStatus,
  zcodeApiRetryFromModelNetworkStatusPayload,
  zcodeApiRetryFromStreamRecoveryPayload,
  type ZCodeSessionEvent,
} from "@zcode/shared";
import type {
  CoordinationModelRetrySignal,
  CoordinationStreamRecoveryBlockedSignal,
} from "#src/session-coordination/classifier.js";

interface EventSignalExtraction {
  modelRetry?: CoordinationModelRetrySignal;
  streamRecoveryBlocked?: CoordinationStreamRecoveryBlockedSignal;
  turnError?: { message: string; code?: string; retryable?: boolean };
  lastSeq?: number;
}

function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function parseBlockedPayload(
  payload: Record<string, unknown>,
): CoordinationStreamRecoveryBlockedSignal | undefined {
  const nested = asRecord(payload.streamRecovery);
  const candidate = Object.keys(nested).length > 0 ? nested : payload;
  const explicitType = String(payload.type ?? payload.kind ?? "");
  const isBlocked =
    explicitType === "StreamRecoveryBlocked" ||
    explicitType === "stream_recovery_blocked" ||
    candidate.blocked === true ||
    candidate.status === "blocked" ||
    candidate.state === "blocked" ||
    candidate.recoveryStatus === "blocked";
  if (!isBlocked && explicitType !== "StreamRecoveryBlocked") return undefined;
  const reasonRaw = String(candidate.reason ?? payload.reason ?? "");
  if (
    reasonRaw !== "running_side_effect" &&
    reasonRaw !== "unknown_side_effect" &&
    reasonRaw !== "non_retryable_failure"
  ) {
    if (!isBlocked) return undefined;
  }
  const reason =
    reasonRaw === "running_side_effect" ||
    reasonRaw === "unknown_side_effect" ||
    reasonRaw === "non_retryable_failure"
      ? reasonRaw
      : "unknown_side_effect";
  return {
    reason,
    ...(typeof candidate.message === "string" ? { message: candidate.message } : {}),
    ...(typeof candidate.toolName === "string" ? { toolName: candidate.toolName } : {}),
  };
}

/** 从离线的 ZCodeSessionEvent 中提取 E1–E4 所需信号；纯函数便于单测。 */
export function extractCoordinationSignalsFromEvents(
  events: readonly ZCodeSessionEvent[],
  initialRetry?: CoordinationModelRetrySignal,
): EventSignalExtraction {
  let retry: CoordinationModelRetrySignal = initialRetry ? { ...initialRetry } : { active: false };
  let blocked: CoordinationStreamRecoveryBlockedSignal | undefined;
  let turnError: EventSignalExtraction["turnError"];
  let lastSeq: number | undefined;
  for (const event of events) {
    if (typeof event.seq === "number") lastSeq = Math.max(lastSeq ?? 0, event.seq);
    const payload = asRecord(event.payload);
    if (event.type === "streamRecovery.updated") {
      const blockedSignal = parseBlockedPayload(payload);
      if (blockedSignal) {
        blocked = blockedSignal;
        retry = { ...retry, active: false };
        continue;
      }
      const recovery = asRecord(payload.streamRecovery);
      const retryStatus =
        zcodeApiRetryFromStreamRecoveryPayload(
          Object.keys(recovery).length > 0 ? recovery : payload,
        ) ?? zcodeApiRetryFromModelNetworkStatusPayload(payload);
      if (retryStatus) {
        const attempt = Number(retryStatus.attempt ?? 1);
        retry = {
          active: true,
          recovered: false,
          since: retry.since ?? event.timestamp,
          attempts: attempt,
          reason: retryStatus.error,
          lastReason: retryStatus.error,
        };
      } else if (isZCodeModelRetryRecoveryProgressPayload(payload) && retry.active) {
        retry = { ...retry, active: false, recovered: true };
      }
      const runtimeRetry = normalizeZCodeApiRetryStatus(asRecord(payload.runtime).apiRetry);
      if (runtimeRetry) {
        retry = {
          active: true,
          recovered: false,
          since: retry.since ?? event.timestamp,
          attempts: Number(runtimeRetry.attempt ?? 1),
          reason: runtimeRetry.error,
          lastReason: runtimeRetry.error,
        };
      } else if (runtimeRetry === null && retry.active) {
        retry = { ...retry, active: false, recovered: true };
      }
      continue;
    }
    if (event.type === "session.updated") {
      const runtimeRetry = normalizeZCodeApiRetryStatus(asRecord(payload.runtime).apiRetry);
      if (runtimeRetry) {
        retry = {
          active: true,
          recovered: false,
          since: retry.since ?? event.timestamp,
          attempts: Number(runtimeRetry.attempt ?? 1),
          reason: runtimeRetry.error,
          lastReason: runtimeRetry.error,
        };
      } else if (runtimeRetry === null && retry.active) {
        retry = { ...retry, active: false, recovered: true };
      }
      const blockedSignal = parseBlockedPayload(payload);
      if (blockedSignal) blocked = blockedSignal;
      continue;
    }
    if (event.type === "model.streaming") {
      if (retry.active && typeof payload.delta === "string" && payload.delta.length > 0) {
        retry = { ...retry, active: false, recovered: true };
      }
      continue;
    }
    if (event.type === "turn.started") {
      retry = { active: false };
      blocked = undefined;
      continue;
    }
    if (event.type === "turn.failed") {
      const error = asRecord(payload.error);
      turnError = {
        message: String(error.message ?? error.type ?? "turn failed"),
        ...(typeof error.code === "string" ? { code: error.code } : {}),
        ...(typeof error.retryable === "boolean" ? { retryable: error.retryable } : {}),
      };
      retry = { ...retry, active: false };
      continue;
    }
    if (event.type === "turn.completed") {
      if (retry.active && payload.resultType === "success") {
        retry = { ...retry, active: false, recovered: true };
      } else if (payload.resultType === "cancelled") {
        retry = { active: false };
      }
      blocked = undefined;
    }
  }
  return {
    ...(retry.active || retry.recovered ? { modelRetry: retry } : {}),
    ...(blocked ? { streamRecoveryBlocked: blocked } : {}),
    ...(turnError ? { turnError } : {}),
    ...(lastSeq !== undefined ? { lastSeq } : {}),
  };
}
