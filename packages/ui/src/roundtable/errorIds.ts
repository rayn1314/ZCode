import type { IntlInstance } from "@/i18n/IntlProvider.js";
import { formatRoundtableErrorCode } from "./pure.js";

/**
 * 底层错误消息（内部错误码 / i18n key）-> 可读文案 key。
 * Web 端缺少本地项目归属时创建会话会抛 `project.remote-project-required`，
 * 之前被原样拼在「操作失败」后面暴露给用户。
 */
const KNOWN_ERROR_MESSAGE_IDS: Record<string, string> = {
  "project.remote-project-required": "chat.error.remoteProjectRequired",
  quota_exceeded: "roundtable.error.quotaExceeded",
  // C 阶段：Host 直接以内部错误码作为 message 时也翻译成可读文案，不把 code 暴露到界面。
  isolation_unavailable: "roundtable.execution.unavailable",
  check_config_missing: "roundtable.checkConfig.missing",
  check_config_invalid: "roundtable.checkConfig.invalid",
  check_config_pending: "roundtable.checkConfig.pending",
  outcome_unknown: "roundtable.integration.error.outcomeUnknown",
};

/** 形如内部错误码 / 点分 key 的纯 ASCII 标识，不应直接展示给用户。 */
const INTERNAL_ERROR_CODE_PATTERN = /^[A-Za-z0-9]+(?:[._-][A-Za-z0-9]+)+$/u;

/**
 * 把底层错误消息转成可展示的补充说明：
 * - 已知内部 code 翻译成当前语言；
 * - 未知内部 code 不直接暴露；
 * - 真正的可读消息原样保留。
 */
export function resolveRoundtableErrorDetail(
  intl: Pick<IntlInstance, "formatMessage">,
  detail: string | null | undefined,
): string | null {
  const raw = detail?.trim();
  if (!raw) return null;
  const knownId = KNOWN_ERROR_MESSAGE_IDS[raw];
  if (knownId) return intl.formatMessage({ id: knownId });
  if (INTERNAL_ERROR_CODE_PATTERN.test(raw)) return null;
  return raw;
}

/** 圆桌写操作错误码 -> i18n key。 */
export function resolveRoundtableOperationErrorId(code: string | null | undefined): string {
  switch (code) {
    case "disabled":
      return "roundtable.capability.disabled";
    case "unavailable":
      return "roundtable.capability.unavailable";
    case "conflict":
      return "roundtable.error.conflict";
    case "invalid_input":
      return "roundtable.error.invalidInput";
    case "forbidden":
      return "roundtable.error.forbidden";
    case "not_found":
      return "roundtable.error.notFound";
    case "quota_exceeded":
      return "roundtable.error.quotaExceeded";
    case "outcome_unknown":
      return "roundtable.integration.error.outcomeUnknown";
    case "timeout":
      return "roundtable.error.timeout";
    case "failed":
      return "roundtable.error.failed";
    default:
      return "roundtable.error.unknown";
  }
}

/**
 * 组合「错误码基础文案 + 可读补充说明」，并去重相同文案
 * （例如 quota_exceeded 的错误原文就是 code 时，不再重复拼接同一句翻译）。
 */
export function formatRoundtableOperationError(
  intl: Pick<IntlInstance, "formatMessage">,
  error: unknown,
): string {
  const code = formatRoundtableErrorCode(error);
  const base = intl.formatMessage({ id: resolveRoundtableOperationErrorId(code) });
  const detail = resolveRoundtableErrorDetail(
    intl,
    error instanceof Error ? error.message : typeof error === "string" ? error : null,
  );
  return detail && detail !== base ? `${base} · ${detail}` : base;
}

/** 门禁复核（approveCheckConfig）错误文案：版本变化（conflict）给专门提示，其余沿用通用映射。 */
export function formatRoundtableCheckConfigError(
  intl: Pick<IntlInstance, "formatMessage">,
  error: unknown,
): string {
  if (formatRoundtableErrorCode(error) !== "conflict") {
    return formatRoundtableOperationError(intl, error);
  }
  const base = intl.formatMessage({ id: "roundtable.checkConfig.error.stale" });
  const detail = resolveRoundtableErrorDetail(
    intl,
    error instanceof Error ? error.message : typeof error === "string" ? error : null,
  );
  return detail && detail !== base ? `${base} · ${detail}` : base;
}

/**
 * C 阶段工单 waitingReason / resultCode（工单与步骤共用）-> i18n key：
 * 未知 code 返回 null，由调用方回退到通用提示，绝不原样展示内部 code。
 */
const ROUNDTABLE_WORK_ORDER_CODE_IDS: Record<string, string> = {
  budget_exhausted: "roundtable.workOrder.reason.budgetExhausted",
  resource_rejected: "roundtable.workOrder.reason.resourceRejected",
  exit_78_unknown: "roundtable.workOrder.reason.exit78Unknown",
  exit_nonzero: "roundtable.workOrder.result.exitNonzero",
  check_failed: "roundtable.workOrder.result.checkFailed",
  spawn_failed: "roundtable.workOrder.result.spawnFailed",
  timed_out: "roundtable.workOrder.result.timedOut",
  cancelled: "roundtable.workOrder.result.cancelled",
  parser_unsupported: "roundtable.workOrder.result.parserUnsupported",
  isolation_unavailable: "roundtable.workOrder.result.isolationUnavailable",
  check_config_missing: "roundtable.workOrder.result.checkConfigMissing",
  check_config_invalid: "roundtable.workOrder.result.checkConfigInvalid",
  check_config_pending: "roundtable.workOrder.result.checkConfigPending",
  // 租约回收/执行器失联/进程未确认退出/圆桌撤权同样是面向用户的等待原因，不能原样暴露内部 code。
  lease_expired: "roundtable.workOrder.reason.leaseExpired",
  orphaned_run: "roundtable.workOrder.reason.orphanedRun",
  process_tree_not_exited: "roundtable.workOrder.reason.processTreeNotExited",
  revoked: "roundtable.workOrder.reason.revoked",
};

/** 把工单等待原因/结果码翻译为可读文案；未知 code 返回 null（不暴露内部 code）。 */
export function resolveRoundtableWorkOrderCodeDetail(
  intl: Pick<IntlInstance, "formatMessage">,
  code: string | null | undefined,
): string | null {
  const raw = code?.trim();
  if (!raw) return null;
  const knownId = ROUNDTABLE_WORK_ORDER_CODE_IDS[raw];
  return knownId ? intl.formatMessage({ id: knownId }) : null;
}
