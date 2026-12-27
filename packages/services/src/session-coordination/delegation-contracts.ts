import { createHash } from "node:crypto";
import {
  COORDINATION_DELEGATE_COMMAND_PREFIX,
  COORDINATION_MEMBER_COMMAND_PREFIX,
  type CoordinationDelegationStatus,
  type CoordinationDelegationView,
} from "@zcode/shared";
import { CoordinationError } from "#src/session-coordination/errors.js";
import type {
  CoordinationDelegationRow,
  CoordinationGroupRow,
} from "#src/session-coordination/repo.js";

/** B 阶段写工具前置闸：advisory 组禁止建员、委派与停止（旧 A 组不自动扩权）。 */
export function assertDelegatedGroup(group: CoordinationGroupRow, action: string): void {
  if (group.mode === "advisory") {
    throw new CoordinationError(
      "forbidden",
      `当前圆桌仅提供建议（A 阶段）：不能${action}，只能只读查看、回执与升级人类`,
    );
  }
}

/** 委派终态：写入后不可被迟到事件或重复上报覆盖。 */
export const DELEGATION_TERMINAL_STATUSES: ReadonlySet<CoordinationDelegationStatus> = new Set([
  "delivered",
  "failed",
  "interrupted",
  "stopped",
  "withdrawn",
  "cancelled",
  "blocked",
]);

/** 在途状态：非终态，可能继续推进或被停止。 */
export const DELEGATION_ACTIVE_STATUSES: ReadonlySet<CoordinationDelegationStatus> = new Set([
  "pending",
  "accepted",
  "running",
  "stopping",
]);

/** 依赖失败集合：任一依赖落入其中，后续委派置 blocked（不自动重试）。 */
export const DELEGATION_FAILURE_STATUSES: ReadonlySet<CoordinationDelegationStatus> = new Set([
  "failed",
  "interrupted",
  "stopped",
  "withdrawn",
  "cancelled",
  "blocked",
]);

export function isDelegationTerminal(status: CoordinationDelegationStatus): boolean {
  return DELEGATION_TERMINAL_STATUSES.has(status);
}

export function isDelegationActive(status: CoordinationDelegationStatus): boolean {
  return DELEGATION_ACTIVE_STATUSES.has(status);
}

export function sha256Hex(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

/** 由 operationId 派生稳定 UUID：建员重试必须复用同一预留会话 id。 */
export function stableUuidFromSeed(seed: string): string {
  const hex = sha256Hex(seed);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

export function createMemberSessionId(operationId: string): string {
  return stableUuidFromSeed(`coord-member-session:${operationId}`);
}

export function createMemberDelegationId(operationId: string): string {
  return `deleg_${sha256Hex(`create:${operationId}`).slice(0, 24)}`;
}

export function createMemberCommandId(operationId: string): string {
  return `${COORDINATION_MEMBER_COMMAND_PREFIX}${sha256Hex(`create:${operationId}`).slice(0, 32)}`;
}

/** 命令编号按 delegationId + attempt 稳定派生：同尝试重发复用，新尝试换新编号。 */
export function delegationCommandId(delegationId: string, attempt: number): string {
  return `${COORDINATION_DELEGATE_COMMAND_PREFIX}${sha256Hex(`${delegationId}:${attempt}`).slice(0, 32)}`;
}

export function delegationIdFromCall(groupId: string, callId: string): string {
  return `deleg_${sha256Hex(`call:${groupId}:${callId}`).slice(0, 24)}`;
}

export function parseDependsOn(row: Pick<CoordinationDelegationRow, "dependsOnJson">): string[] {
  if (!row.dependsOnJson) return [];
  try {
    const parsed = JSON.parse(row.dependsOnJson) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((item): item is string => typeof item === "string" && item.length > 0);
  } catch {
    return [];
  }
}

export interface DelegationErrorPayload {
  code?: string;
  status?: string;
  message?: string;
}

export function parseDelegationError(raw: string | null): DelegationErrorPayload | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object") return null;
    const record = parsed as Record<string, unknown>;
    return {
      ...(typeof record.code === "string" ? { code: record.code } : {}),
      ...(typeof record.status === "string" ? { status: record.status } : {}),
      ...(typeof record.message === "string" ? { message: record.message } : {}),
    };
  } catch {
    return { message: raw };
  }
}

export function delegationErrorText(
  row: Pick<CoordinationDelegationRow, "errorJson">,
): string | undefined {
  const parsed = parseDelegationError(row.errorJson);
  if (!parsed) return undefined;
  return parsed.message ?? parsed.code ?? parsed.status;
}

function parseRequirement(
  raw: string | null,
): { kind: "code" | "research" | "review"; summary?: string } | undefined {
  if (!raw) return undefined;
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown> | null;
    if (!parsed) return undefined;
    if (parsed.kind !== "code" && parsed.kind !== "research" && parsed.kind !== "review") {
      return undefined;
    }
    return {
      kind: parsed.kind,
      ...(typeof parsed.summary === "string" && parsed.summary ? { summary: parsed.summary } : {}),
    };
  } catch {
    return undefined;
  }
}

/** 委派行到公开视图：contentPreview 截断展示，完整正文仍留在库里用于重派。 */
export function delegationToView(row: CoordinationDelegationRow): CoordinationDelegationView {
  const requirement = parseRequirement(row.requirementJson);
  const error = delegationErrorText(row);
  const contentPreview =
    row.contentPreview.length > 200 ? `${row.contentPreview.slice(0, 199)}…` : row.contentPreview;
  return {
    delegationId: row.delegationId,
    sessionId: row.sessionId,
    kind: row.kind,
    status: row.status,
    attempt: row.attempt,
    dependsOn: parseDependsOn(row),
    ...(contentPreview ? { contentPreview } : {}),
    ...(requirement ? { requirement } : {}),
    ...(error ? { error } : {}),
    ...(row.withdrawState ? { withdrawState: row.withdrawState } : {}),
    ...(row.stopState ? { stopState: row.stopState } : {}),
    ...(row.stoppedBy ? { stoppedBy: row.stoppedBy } : {}),
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    ...(row.acceptedAt !== null ? { acceptedAt: row.acceptedAt } : {}),
    ...(row.startedAt !== null ? { startedAt: row.startedAt } : {}),
    ...(row.deliveredAt !== null ? { deliveredAt: row.deliveredAt } : {}),
    ...(row.finishedAt !== null ? { finishedAt: row.finishedAt } : {}),
  };
}

/** 运行态快照最小形状：只取委派推进与停止匹配需要的字段，避免引擎直连具体协议实现。 */
export interface CoordinationRuntimeSnapshotLike {
  revision: number;
  logEpoch?: string;
  control?: {
    activeWorks?: Array<{ sourceCommandId?: string; foregroundExecutionId?: string }>;
  };
  queue?: {
    items?: Array<{ sourceCommandId?: string; queueItemId?: string }>;
  };
}

export interface CoordinationDelegationAgentAckLike {
  status?: string;
  reasonCode?: string;
  message?: string;
}

export interface CoordinationDelegationAgentPort {
  sendConversationCommandV4(params: {
    workspacePath: string;
    workspaceIdentity?: string;
    envelope: ReturnType<
      typeof import("#src/zcode-agent/zcodeV4HostCommand.js").createHostCommandEnvelope
    >;
  }): Promise<CoordinationDelegationAgentAckLike>;
}

export interface CoordinationDelegationLogger {
  debug?(message: string, data?: unknown): void;
  warn?(message: string, data?: unknown): void;
}
