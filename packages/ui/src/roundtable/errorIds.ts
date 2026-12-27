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
