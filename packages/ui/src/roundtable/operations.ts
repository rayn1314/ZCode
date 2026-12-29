/**
 * 圆桌写操作幂等辅助：
 * - 同一次提交（含超时重试）复用同一 operationId；
 * - 超时或网络不明确时先用 getOperation 查询结果，再决定是否允许重试。
 */
import type {
  CoordinationOperationPublic,
  RoundtableCheckConfigStatus,
  RoundtableExecutionControlService,
  RoundtableIntegrationControlService,
} from "./contract.js";
import type { CoordinationIntegrationPublic } from "./integrationTypes.js";
import { formatRoundtableErrorCode } from "./pure.js";

const DEFAULT_OPERATION_TIMEOUT_MS = 15_000;

const DEFINITE_ERROR_CODES = new Set([
  "disabled",
  "unavailable",
  "conflict",
  "invalid_input",
  "forbidden",
  "not_found",
  "archived",
  "deleted",
  "no_first_turn",
  "not_root_session",
  "automation",
  "workspace_mismatch",
  "already_in_group",
  "is_leader",
  "quota_exceeded",
]);

export class RoundtableOperationError extends Error {
  readonly code: string | null;
  readonly operationId: string;
  /** true 表示结果未知（已尝试 getOperation 但仍 pending/查询失败），可用同一 operationId 重试。 */
  readonly unresolved: boolean;

  constructor(
    message: string,
    options: { code?: string | null; operationId: string; unresolved: boolean },
  ) {
    super(message);
    this.name = "RoundtableOperationError";
    this.code = options.code ?? null;
    this.operationId = options.operationId;
    this.unresolved = options.unresolved;
  }
}

export function createRoundtableOperationId(): string {
  const cryptoApi = globalThis.crypto;
  if (cryptoApi && typeof cryptoApi.randomUUID === "function") {
    return cryptoApi.randomUUID();
  }
  return `rt-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

function getErrorMessage(error: unknown): string {
  if (error instanceof Error && error.message) return error.message;
  if (typeof error === "string" && error) return error;
  // 文案由调用方按 code 走 i18n，这里不硬编码可展示文案。
  return "";
}

function extractOperationResult<T>(operation: CoordinationOperationPublic): T {
  if (operation.result === undefined || operation.result === null) {
    throw new RoundtableOperationError("", {
      code: "invalid_result",
      operationId: operation.operationId,
      unresolved: false,
    });
  }
  return operation.result as T;
}

async function withTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
): Promise<{ timedOut: false; value: T } | { timedOut: true }> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeoutPromise = new Promise<{ timedOut: true }>((resolve) => {
    timer = setTimeout(() => resolve({ timedOut: true }), timeoutMs);
  });
  try {
    return await Promise.race([
      promise.then((value) => ({ timedOut: false as const, value })),
      timeoutPromise,
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

async function resolveOperationOutcome<T>(
  operationId: string,
  getOperation: (operationId: string) => Promise<CoordinationOperationPublic>,
): Promise<{ status: "completed"; result: T } | { status: "pending" } | { status: "failed" }> {
  try {
    const operation = await getOperation(operationId);
    if (operation.status === "completed") {
      return { status: "completed", result: extractOperationResult<T>(operation) };
    }
    if (operation.status === "failed") return { status: "failed" };
    return { status: "pending" };
  } catch {
    return { status: "pending" };
  }
}

export async function runRoundtableOperation<T>(params: {
  operationId: string;
  execute: (operationId: string) => Promise<T>;
  getOperation: (operationId: string) => Promise<CoordinationOperationPublic>;
  timeoutMs?: number;
}): Promise<T> {
  const { operationId, execute, getOperation, timeoutMs = DEFAULT_OPERATION_TIMEOUT_MS } = params;

  let outcome: { timedOut: false; value: T } | { timedOut: true };
  try {
    outcome = await withTimeout(execute(operationId), timeoutMs);
  } catch (error) {
    const code = formatRoundtableErrorCode(error);
    if (code && DEFINITE_ERROR_CODES.has(code)) {
      throw new RoundtableOperationError(getErrorMessage(error), {
        code,
        operationId,
        unresolved: false,
      });
    }
    // 结果不明确：先按原操作编号查结果，避免超时/断线重试造成重复建组。
    const resolved = await resolveOperationOutcome<T>(operationId, getOperation);
    if (resolved.status === "completed") return resolved.result;
    throw new RoundtableOperationError(getErrorMessage(error), {
      code,
      operationId,
      unresolved: resolved.status === "pending",
    });
  }

  if (!outcome.timedOut) return outcome.value;

  const resolved = await resolveOperationOutcome<T>(operationId, getOperation);
  if (resolved.status === "completed") return resolved.result;
  throw new RoundtableOperationError("", {
    code: resolved.status === "failed" ? "failed" : "timeout",
    operationId,
    unresolved: resolved.status === "pending",
  });
}

/**
 * C 阶段：人类复核批准当前门禁配置版本。
 * 复用审批结果状态，但不按 operationId 自动重放：配置版本变化需要用户刷新快照后重新复核。
 */
export async function approveRoundtableCheckConfig(params: {
  service: RoundtableExecutionControlService;
  groupId: string;
  version: string;
  rationale?: string;
}): Promise<RoundtableCheckConfigStatus> {
  const result = await params.service.approveCheckConfig({
    groupId: params.groupId,
    version: params.version,
    ...(params.rationale ? { rationale: params.rationale } : {}),
  });
  return result.status;
}

/** D 阶段人类集成写操作统一走操作账本：同一次提交重试复用 operationId，返回最新集成投影。 */
export async function authorizeRoundtableLanding(params: {
  service: RoundtableIntegrationControlService;
  operationId: string;
  groupId: string;
  planId: string;
  planVersion: number;
  targetBranch: string;
  expectedBaseCommit: string;
  rationale?: string;
}): Promise<CoordinationIntegrationPublic> {
  const result = await runRoundtableOperation({
    operationId: params.operationId,
    execute: (id) =>
      params.service.authorizeLanding({
        groupId: params.groupId,
        planId: params.planId,
        planVersion: params.planVersion,
        targetBranch: params.targetBranch,
        expectedBaseCommit: params.expectedBaseCommit,
        operationId: id,
        ...(params.rationale ? { rationale: params.rationale } : {}),
      }),
    getOperation: (id) => params.service.getOperation({ operationId: id }),
  });
  return result.integration;
}

export async function revokeRoundtableLandingAuthorization(params: {
  service: RoundtableIntegrationControlService;
  operationId: string;
  groupId: string;
  planId: string;
  rationale?: string;
}): Promise<CoordinationIntegrationPublic> {
  const result = await runRoundtableOperation({
    operationId: params.operationId,
    execute: (id) =>
      params.service.revokeLandingAuthorization({
        groupId: params.groupId,
        planId: params.planId,
        operationId: id,
        ...(params.rationale ? { rationale: params.rationale } : {}),
      }),
    getOperation: (id) => params.service.getOperation({ operationId: id }),
  });
  return result.integration;
}

export async function submitRoundtableIntegrationDecision(params: {
  service: RoundtableIntegrationControlService;
  operationId: string;
  groupId: string;
  planId: string;
  decision: "accept_recommendation" | "request_rework" | "cancel_integration";
  note: string;
  rationale?: string;
}): Promise<CoordinationIntegrationPublic> {
  const result = await runRoundtableOperation({
    operationId: params.operationId,
    execute: (id) =>
      params.service.submitIntegrationDecision({
        groupId: params.groupId,
        planId: params.planId,
        decision: params.decision,
        note: params.note,
        operationId: id,
        ...(params.rationale ? { rationale: params.rationale } : {}),
      }),
    getOperation: (id) => params.service.getOperation({ operationId: id }),
  });
  return result.integration;
}

export async function cancelRoundtableIntegration(params: {
  service: RoundtableIntegrationControlService;
  operationId: string;
  groupId: string;
  planId: string;
  rationale?: string;
}): Promise<CoordinationIntegrationPublic> {
  const result = await runRoundtableOperation({
    operationId: params.operationId,
    execute: (id) =>
      params.service.cancelIntegration({
        groupId: params.groupId,
        planId: params.planId,
        operationId: id,
        ...(params.rationale ? { rationale: params.rationale } : {}),
      }),
    getOperation: (id) => params.service.getOperation({ operationId: id }),
  });
  return result.integration;
}
