import { z } from "zod";
import type {
  CoordinationWorkOrderKind,
  CoordinationWorkOrderPublic,
  CoordinationWorkOrderStatus,
} from "@zcode/shared";
import { CoordinationError } from "#src/session-coordination/errors.js";

/** C 阶段冻结的 result_code 取值；任何落库结果码都必须来自此集合。 */
export const WORK_ORDER_RESULT_CODES = [
  "budget_exhausted",
  "resource_rejected",
  "exit_78_unknown",
  "exit_nonzero",
  "check_failed",
  "spawn_failed",
  "timed_out",
  "cancelled",
  "parser_unsupported",
  "isolation_unavailable",
  "check_config_missing",
  "check_config_invalid",
  "check_config_pending",
  "merge_conflict",
  "merge_failed",
  "commit_missing",
  "baseline_changed",
  "gate_changed",
  "landing_blocked",
  "landing_unknown",
  "landing_recheck_failed",
  "rework_limit_reached",
] as const;
export type CoordinationWorkOrderResultCode = (typeof WORK_ORDER_RESULT_CODES)[number];

/** C 阶段冻结的 waiting_reason 取值（与 spec §8.2 同步）；回收/失联/进程未退出/撤权同样需要公开文案。 */
export const WORK_ORDER_WAITING_REASONS = [
  "budget_exhausted",
  "resource_rejected",
  "exit_78_unknown",
  "timed_out",
  "parser_unsupported",
  "isolation_unavailable",
  "lease_expired",
  "orphaned_run",
  "process_tree_not_exited",
  "revoked",
] as const;
export type CoordinationWorkOrderWaitingReason = (typeof WORK_ORDER_WAITING_REASONS)[number];

export const DEFAULT_WORK_ORDER_RESOURCE_POOL = "heavy";
export const WORK_ORDER_CHECK_CONFIG_RELATIVE_PATH = ".zcode/roundtable-checks.json";
export const WORK_ORDER_CHECK_CONFIG_MAX_CHECKS = 20;
export const WORK_ORDER_CHECK_CONFIG_MAX_TIMEOUT_MS = 7_200_000;

const TERMINAL_WORK_ORDER_STATUSES = new Set<CoordinationWorkOrderStatus>([
  "succeeded",
  "failed",
  "needs_review",
  "cancelled",
]);

/** 工单是否已到终态；终态工单不再推进步骤，也不再被取消/重启恢复改写。 */
export function isTerminalWorkOrderStatus(status: string): boolean {
  return TERMINAL_WORK_ORDER_STATUSES.has(status as CoordinationWorkOrderStatus);
}

/** 工单 cwd 必须解析在受管副本内：拒绝 NUL、绝对路径、盘符与 `..` 越级。 */
export function isSafeRelativeWorkOrderCwd(value: string): boolean {
  if (value.length === 0 || value.includes("\0")) return false;
  if (value.startsWith("/") || value.startsWith("\\")) return false;
  if (/^[a-zA-Z]:/.test(value)) return false;
  return !value.split(/[\\/]/).includes("..");
}

// ── 人类管理面 C 阶段输入/输出 schema ──

export const getCheckConfigStatusInputSchema = z.strictObject({
  groupId: z.string().min(1),
});

export const approveCheckConfigInputSchema = z.strictObject({
  groupId: z.string().min(1),
  version: z.string().min(1).max(200),
  rationale: z.string().trim().max(500).optional(),
});

export const listWorkOrdersInputSchema = z.strictObject({
  groupId: z.string().min(1),
  limit: z.number().int().min(1).max(50).optional(),
});

export const cancelWorkOrderInputSchema = z.strictObject({
  groupId: z.string().min(1),
  workOrderId: z.string().min(1).max(200),
  rationale: z.string().trim().max(500).optional(),
});

export const coordinationCheckConfigStatusSchema = z.strictObject({
  configured: z.boolean(),
  valid: z.boolean(),
  currentVersion: z.string().optional(),
  approvedVersion: z.string().optional(),
  approved: z.boolean(),
  pendingApproval: z.boolean(),
  checks: z.array(
    z.strictObject({
      id: z.string(),
      title: z.string(),
    }),
  ),
});
export type CoordinationCheckConfigStatus = z.infer<typeof coordinationCheckConfigStatusSchema>;

/** 检查配置中的单条检查定义（解析后带默认 cwd / 结果解析器）。 */
export interface CoordinationCheckDefinition {
  id: string;
  title: string;
  argv: string[];
  cwd: string;
  timeoutMs: number;
  /** 未提供按 exit_code 解析；未实现的解析器在运行时结算为 parser_unsupported。 */
  resultParser?: string;
  /** D 阶段：true 时在目标工作树落地后复跑该检查（缺省 false）。 */
  postMerge?: boolean;
}

export interface CoordinationCheckConfigParsed {
  version: 1;
  checks: CoordinationCheckDefinition[];
}

/** command 工单落库参数（cwd 为相对受管副本根；实际执行在入队时解析为副本内绝对路径）。 */
export interface CoordinationWorkOrderCommandParams {
  argv: string[];
  cwd: string;
  timeoutMs?: number;
}

/** check 工单落库参数：只引用 checkId，步骤快照来自已批准配置（防止模型自带 argv）。 */
export interface CoordinationWorkOrderCheckStepParams {
  index: number;
  label: string;
  argv: string[];
  cwd: string;
  timeoutMs: number;
  resultParser?: string;
}

export interface CoordinationWorkOrderCheckParams {
  checkId: string;
  timeoutMs?: number;
  steps: CoordinationWorkOrderCheckStepParams[];
}

/** merge 工单落库参数：由集成引擎按计划固定生成，模型没有请求入口。 */
export interface CoordinationWorkOrderMergeParams {
  planId: string;
  planVersion: number;
  inputId: string;
  orderIndex: number;
  commit: string;
  candidateId: string;
}

/** land 工单落库参数：D3 使用，固定 argv 不接受模型参数。 */
export interface CoordinationWorkOrderLandParams {
  planId: string;
  planVersion: number;
  candidateId: string;
  commit: string;
  targetBranch: string;
  expectedBaseCommit: string;
}

/**
 * 幂等比较用的语义载荷：只比较调用方实际传入的字段，忽略 check 的步骤快照，
 * 这样已批准配置变化后同载荷重放仍能命中同一工单。
 */
export function workOrderSemanticPayload(
  kind: CoordinationWorkOrderKind | string,
  params: Record<string, unknown>,
): Record<string, unknown> {
  if (kind === "command") {
    return {
      argv: params.argv ?? null,
      cwd: params.cwd ?? null,
      timeoutMs: params.timeoutMs ?? null,
    };
  }
  if (kind === "merge") {
    return {
      planId: params.planId ?? null,
      planVersion: params.planVersion ?? null,
      inputId: params.inputId ?? null,
      commit: params.commit ?? null,
    };
  }
  if (kind === "land") {
    return {
      planId: params.planId ?? null,
      planVersion: params.planVersion ?? null,
      candidateId: params.candidateId ?? null,
      commit: params.commit ?? null,
      targetBranch: params.targetBranch ?? null,
      expectedBaseCommit: params.expectedBaseCommit ?? null,
    };
  }
  return {
    checkId: params.checkId ?? null,
    timeoutMs: params.timeoutMs ?? null,
  };
}

/** 稳定 JSON：对象键排序，保证同参数不同字段顺序得到同一 hash/幂等比较。 */
export function stableStringify(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value === undefined ? null : value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableStringify(item)).join(",")}]`;
  }
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record)
    .filter((key) => record[key] !== undefined)
    .sort();
  return `{${keys
    .map((key) => `${JSON.stringify(key)}:${stableStringify(record[key])}`)
    .join(",")}}`;
}

export function parseInput<T>(
  schema: {
    safeParse(value: unknown):
      | { success: true; data: T }
      | {
          success: false;
          error: { issues: Array<{ message: string; path: Array<string | number | symbol> }> };
        };
  },
  input: unknown,
): T {
  const parsed = schema.safeParse(input ?? {});
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    throw new CoordinationError(
      "invalid_input",
      `参数不合法${issue ? `：${issue.path.join(".") || "input"} ${issue.message}` : ""}`,
    );
  }
  return parsed.data;
}

/** C 阶段人类管理接口扩展（独立接口控制 contract.ts 公开方法数量）。 */
export interface ISessionCoordinationRoundtableCCommands {
  getCheckConfigStatus(
    input: z.infer<typeof getCheckConfigStatusInputSchema>,
  ): Promise<{ status: CoordinationCheckConfigStatus }>;
  approveCheckConfig(
    input: z.infer<typeof approveCheckConfigInputSchema>,
  ): Promise<{ status: CoordinationCheckConfigStatus }>;
  listWorkOrders(
    input: z.infer<typeof listWorkOrdersInputSchema>,
  ): Promise<{ workOrders: CoordinationWorkOrderPublic[] }>;
  cancelWorkOrder(
    input: z.infer<typeof cancelWorkOrderInputSchema>,
  ): Promise<{ workOrder: CoordinationWorkOrderPublic }>;
}

// ── C 阶段持久化行与仓储输入类型（由 repo/execution 唯一写入） ──

export type CoordinationLeaderWorkspaceStatus = "ready" | "missing";

export interface CoordinationLeaderWorkspaceRow {
  groupId: string;
  workspaceKey: string;
  workspacePath: string;
  repoRoot: string;
  leaderWorkspacePath: string;
  baseCommit: string | null;
  status: string;
  createdAt: number;
  updatedAt: number;
}

export interface CoordinationCheckConfigRow {
  workspaceKey: string;
  configPath: string;
  configVersion: string;
  configJson: string;
  approvedBy: string;
  approvedAt: number;
  /** D 阶段：批准来源组与人类 rationale（迁移 0017 追加列）。 */
  approvedGroupId: string | null;
  approvalRationale: string | null;
}

export interface CoordinationWorkOrderRunRow {
  runId: string;
  workOrderId: string;
  stepIndex: number;
  label: string;
  sessionId: string | null;
  cwd: string | null;
  argvJson: string;
  ownerToken: string | null;
  pid: number | null;
  pgid: number | null;
  logPath: string | null;
  status: string;
  exitCode: number | null;
  summaryJson: string | null;
  startedAt: number | null;
  finishedAt: number | null;
  poolSlot: string | null;
  fencingToken: number | null;
  logBytes: number | null;
  resultCode: string | null;
  /** D 阶段：隔离端口 runToken，processTreeExited=false 时用于事后复查进程树。 */
  runToken: string | null;
}

export interface EnqueueWorkOrderStepInput {
  runId: string;
  stepIndex: number;
  label: string;
  argvJson: string;
  cwd: string;
}

export interface EnqueueWorkOrderInput {
  workOrderId: string;
  groupId: string;
  kind: string;
  title: string;
  recipeId: string;
  idempotencyKey: string;
  paramsJson: string;
  rationale: string | null;
  requestedBySessionId: string;
  resourcePool: string;
  logRoot: string | null;
  createdAt: number;
  steps: EnqueueWorkOrderStepInput[];
  /** D 阶段集成绑定列；模型请求工单时为空。 */
  planId?: string | null;
  planVersion?: number | null;
  candidateId?: string | null;
  executionKey?: string | null;
  gateConfigVersion?: string | null;
}

export interface WorkOrderStepCompletion {
  workOrderId: string;
  runId: string;
  status: string;
  at: number;
  exitCode: number | null;
  resultCode: string | null;
  logPath: string | null;
  logBytes: number | null;
  summaryJson: string | null;
  /** 带租约的步骤结算所持 fencing token；提供时要求 run 仍 running 且 token 匹配，否则丢弃整次结算。 */
  fencingToken?: number;
  workOrder?: {
    status: string;
    waitingReason?: string | null;
    resultJson?: string | null;
    finishedAt?: number | null;
  };
}

export interface AcquireResourceLeaseInput {
  pool: string;
  capacity: number;
  ownerToken: string;
  workOrderId: string;
  groupId: string;
  ttlMs: number;
  now: number;
  fencingTokenHint: number;
}

export interface ReclaimExpiredLeasesInput {
  now: number;
  ttlMs: number;
  groupId?: string;
}
