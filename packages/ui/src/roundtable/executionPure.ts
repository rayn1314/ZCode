/**
 * C 阶段纯函数视图模型（执行能力/门禁复核/工单进度）：
 * 不依赖 React / store，便于契约测试；从快照投影派生 i18n key 与色调，不把内部枚举暴露给界面。
 */
import type {
  CoordinationExecutionStatus,
  CoordinationWorkOrderKind,
  CoordinationWorkOrderPublic,
  CoordinationWorkOrderStatus,
  CoordinationWorkOrderStepStatus,
} from "./contract.js";

export type RoundtableCheckConfigState = "missing" | "invalid" | "pending" | "approved";
export type RoundtableCheckConfigTone = "warning" | "danger" | "success";

export interface RoundtableExecutionView {
  /** 当前环境是否能自动执行命令（隔离执行探测结果）。 */
  available: boolean;
  /** 不可用时的主提示 i18n key；可用时为 null。 */
  degradationReasonId: string | null;
  checkConfig: {
    state: RoundtableCheckConfigState;
    stateLabelId: string;
    currentVersion?: string;
    /** 待复核且拿到当前版本指纹时才允许人类点批准按钮。 */
    canApprove: boolean;
  };
}

const ROUNDTABLE_CHECK_CONFIG_STATE_LABELS: Record<RoundtableCheckConfigState, string> = {
  missing: "roundtable.checkConfig.missing",
  invalid: "roundtable.checkConfig.invalid",
  pending: "roundtable.checkConfig.pending",
  approved: "roundtable.checkConfig.approved",
};

/**
 * 快照 execution 投影 -> 执行/门禁视图：
 * - 缺 execution（旧 Host 或 Host 未落地）返回 null，界面隐藏 C 阶段区块，不伪造降级；
 * - 隔离不可用统一提示「当前环境只能协调，不能自动执行命令」；
 *   只有缺受管副本（且隔离本身未报不可用）时提示工作副本未就绪；
 * - 门禁状态优先级：未配置 > 配置无效 > 待复核（含未批准）> 已批准。
 */
export function resolveRoundtableExecutionView(
  execution: CoordinationExecutionStatus | undefined,
): RoundtableExecutionView | null {
  if (!execution) return null;
  const reasons = execution.degradationReasons ?? [];
  let degradationReasonId: string | null = null;
  if (!execution.available) {
    degradationReasonId =
      reasons.includes("no_leader_workspace") && !reasons.includes("isolation_unavailable")
        ? "roundtable.execution.degraded.noLeaderWorkspace"
        : "roundtable.execution.unavailable";
  }
  const checkConfig = execution.checkConfig;
  const state: RoundtableCheckConfigState = !checkConfig.configured
    ? "missing"
    : !checkConfig.valid
      ? "invalid"
      : checkConfig.pendingApproval || !checkConfig.approved
        ? "pending"
        : "approved";
  return {
    available: execution.available,
    degradationReasonId,
    checkConfig: {
      state,
      stateLabelId: ROUNDTABLE_CHECK_CONFIG_STATE_LABELS[state],
      ...(checkConfig.currentVersion ? { currentVersion: checkConfig.currentVersion } : {}),
      canApprove: state === "pending" && Boolean(checkConfig.currentVersion),
    },
  };
}

/** 门禁状态色调：未配置/待复核用警示，配置无效用危险色，已批准用成功色。 */
export function resolveRoundtableCheckConfigStateTone(
  state: RoundtableCheckConfigState,
): RoundtableCheckConfigTone {
  switch (state) {
    case "approved":
      return "success";
    case "invalid":
      return "danger";
    default:
      return "warning";
  }
}

const ROUNDTABLE_WORK_ORDER_STATUS_KEYS: Record<CoordinationWorkOrderStatus, string> = {
  queued: "roundtable.workOrder.status.queued",
  waiting_resource: "roundtable.workOrder.status.waitingResource",
  running: "roundtable.workOrder.status.running",
  succeeded: "roundtable.workOrder.status.succeeded",
  failed: "roundtable.workOrder.status.failed",
  needs_review: "roundtable.workOrder.status.needsReview",
  cancelled: "roundtable.workOrder.status.cancelled",
};

/**
 * 工单状态 -> i18n key。
 * 自由命令成功只算排障证据（C 规格 §3.6），用「已完成」而非「已通过」；正式检查成功才显示「已通过」。
 * 未知状态回退为通用文案，不把内部枚举直接展示给用户。
 */
export function resolveRoundtableWorkOrderStatusId(
  status: string | undefined,
  kind?: string,
): string {
  if (status === "succeeded" && kind === "command") return "roundtable.workOrder.status.completed";
  if (!status) return "roundtable.workOrder.status.unknown";
  return (
    ROUNDTABLE_WORK_ORDER_STATUS_KEYS[status as CoordinationWorkOrderStatus] ??
    "roundtable.workOrder.status.unknown"
  );
}

const ROUNDTABLE_WORK_ORDER_KIND_KEYS: Record<CoordinationWorkOrderKind, string> = {
  command: "roundtable.workOrder.kind.command",
  check: "roundtable.workOrder.kind.check",
  merge: "roundtable.workOrder.kind.merge",
  land: "roundtable.workOrder.kind.land",
};

/** 工单类型 -> i18n key；未知值回退为通用文案。 */
export function resolveRoundtableWorkOrderKindId(kind: string | undefined): string {
  if (!kind) return "roundtable.workOrder.kind.unknown";
  return (
    ROUNDTABLE_WORK_ORDER_KIND_KEYS[kind as CoordinationWorkOrderKind] ??
    "roundtable.workOrder.kind.unknown"
  );
}

const ROUNDTABLE_WORK_ORDER_STEP_STATUS_KEYS: Record<CoordinationWorkOrderStepStatus, string> = {
  pending: "roundtable.workOrder.stepStatus.pending",
  running: "roundtable.workOrder.stepStatus.running",
  succeeded: "roundtable.workOrder.stepStatus.succeeded",
  failed: "roundtable.workOrder.stepStatus.failed",
  waiting_resource: "roundtable.workOrder.stepStatus.waitingResource",
  needs_review: "roundtable.workOrder.stepStatus.needsReview",
  cancelled: "roundtable.workOrder.stepStatus.cancelled",
};

/** 步骤状态 -> i18n key；未知值回退为通用文案。 */
export function resolveRoundtableWorkOrderStepStatusId(status: string | undefined): string {
  if (!status) return "roundtable.workOrder.stepStatus.unknown";
  return (
    ROUNDTABLE_WORK_ORDER_STEP_STATUS_KEYS[status as CoordinationWorkOrderStepStatus] ??
    "roundtable.workOrder.stepStatus.unknown"
  );
}

export type RoundtableWorkOrderTone = "neutral" | "progress" | "warning" | "success" | "danger";

/** 工单状态色调：执行中用进行中色，等待/核实用警示色，失败用危险色。 */
export function resolveRoundtableWorkOrderStatusTone(
  status: string | undefined,
): RoundtableWorkOrderTone {
  switch (status) {
    case "running":
      return "progress";
    case "waiting_resource":
    case "needs_review":
      return "warning";
    case "succeeded":
      return "success";
    case "failed":
      return "danger";
    default:
      return "neutral";
  }
}

/** 步骤状态色调：未执行/取消弱化，执行中标记进行中，失败与待核实用状态色。 */
export function resolveRoundtableWorkOrderStepStatusTone(
  status: string | undefined,
): RoundtableWorkOrderTone {
  switch (status) {
    case "running":
      return "progress";
    case "succeeded":
      return "success";
    case "failed":
      return "danger";
    case "waiting_resource":
    case "needs_review":
      return "warning";
    default:
      return "neutral";
  }
}

/** 证据类型徽标：自由命令成功只标「仅排障参考」，正式检查通过才标「正式检查通过」。 */
export function resolveRoundtableWorkOrderEvidenceId(
  evidenceKind: string | undefined,
): string | null {
  if (evidenceKind === "diagnostic") return "roundtable.workOrder.evidence.diagnostic";
  if (evidenceKind === "check_passed") return "roundtable.workOrder.evidence.checkPassed";
  return null;
}

/** 工单在途态（待排队/等待资源/执行中）；其余为终态。 */
export function isRoundtableWorkOrderActive(status: string): boolean {
  return status === "queued" || status === "waiting_resource" || status === "running";
}

function workOrderPriority(status: string): number {
  switch (status) {
    case "running":
      return 0;
    case "waiting_resource":
      return 1;
    case "queued":
      return 2;
    default:
      return 3;
  }
}

/** 工单排序：在途优先（执行中 > 等待资源 > 待排队），终态按创建时间从新到旧，保证最新证据在前。 */
export function sortRoundtableWorkOrders<
  T extends Pick<CoordinationWorkOrderPublic, "status" | "createdAt" | "workOrderId">,
>(workOrders: readonly T[]): T[] {
  return [...workOrders].sort((left, right) => {
    const priority = workOrderPriority(left.status) - workOrderPriority(right.status);
    if (priority !== 0) return priority;
    const created = right.createdAt - left.createdAt;
    if (created !== 0) return created;
    return right.workOrderId.localeCompare(left.workOrderId);
  });
}
