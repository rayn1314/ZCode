import {
  ModelErrorCode,
  ModelFailureReason as ModelFailureReasonValue,
  ModelRetryReason as ModelRetryReasonValue,
  type ModelErrorCode as ModelErrorCodeType,
  type ModelFailureReason,
  type ModelRetryReason,
} from "@zcode/contracts";
import {
  hasTransportNetworkFailure,
  isNetworkFailure,
  isTimeoutFailure,
} from "./failure-inspection.js";
import type { ProviderBusinessError } from "./model-execution.js";

interface ProviderBusinessCodeMapping {
  code: ModelErrorCodeType;
  message?: string;
  reason: ModelFailureReason;
  retryReason: ModelRetryReason;
  retryable: boolean;
}

// 部分 OpenAI-compatible provider 会把可恢复的上游网络故障包装成业务码。
const PROVIDER_NETWORK_BUSINESS_CODES = new Set(["1234"]);
const PROVIDER_INTERNAL_NETWORK_MESSAGES = new Set([
  "500 internal network error",
  "internal network error",
  "internal network failure",
]);

const TERMINAL_RATE_LIMIT_MAPPING: ProviderBusinessCodeMapping = {
  code: ModelErrorCode.ModelRateLimited,
  reason: ModelFailureReasonValue.RateLimited,
  retryReason: ModelRetryReasonValue.RateLimited,
  retryable: false,
};
const TERMINAL_BUSINESS_MAPPING: ProviderBusinessCodeMapping = {
  code: ModelErrorCode.ModelRequestFailed,
  reason: ModelFailureReasonValue.Unknown,
  retryReason: ModelRetryReasonValue.NetworkError,
  retryable: false,
};
const RETRYABLE_RATE_LIMIT_MAPPING: ProviderBusinessCodeMapping = {
  code: ModelErrorCode.ModelRateLimited,
  reason: ModelFailureReasonValue.RateLimited,
  retryReason: ModelRetryReasonValue.RateLimited,
  retryable: true,
};
const RETRYABLE_OVERLOAD_MAPPING: ProviderBusinessCodeMapping = {
  code: ModelErrorCode.ModelRequestFailed,
  reason: ModelFailureReasonValue.ProviderOverloaded,
  retryReason: ModelRetryReasonValue.ProviderOverloaded,
  retryable: true,
};
const RETRYABLE_SERVER_ERROR_MAPPING: ProviderBusinessCodeMapping = {
  code: ModelErrorCode.ModelRequestFailed,
  reason: ModelFailureReasonValue.ServerError,
  retryReason: ModelRetryReasonValue.ServerError,
  retryable: true,
};
const RETRYABLE_NETWORK_MAPPING: ProviderBusinessCodeMapping = {
  code: ModelErrorCode.ModelRequestFailed,
  reason: ModelFailureReasonValue.NetworkError,
  retryReason: ModelRetryReasonValue.NetworkError,
  retryable: true,
};

// 中转站把「等上游渠道恢复，等到重试窗口耗尽」包成业务码抛出，HTTP 状态仍是 200
// （形如 daycard_retry_deadline：{"error":{"code":"daycard_retry_deadline","type":"upstream_timeout"}}）。
// 前缀是站点自己的路由池名，后缀 _retry_deadline 才是语义：上游瞬断，渠道恢复后同一请求即可成功。
// 若不登记，它会落进 unknown 的终止兜底，一次失败就终止整个轮次。
const RETRYABLE_UPSTREAM_TIMEOUT_MAPPING: ProviderBusinessCodeMapping = {
  code: ModelErrorCode.ModelRequestTimeout,
  reason: ModelFailureReasonValue.Timeout,
  retryReason: ModelRetryReasonValue.Timeout,
  retryable: true,
};

/**
 * 上游重试窗口耗尽的业务码固定以该后缀结尾，池名前缀随站点不同：
 * 按后缀识别同一业务语义，避免每换一个中转站就补一行登记。
 */
const UPSTREAM_RETRY_DEADLINE_SUFFIX = "_retry_deadline";

const PROVIDER_BUSINESS_CODE_MAPPINGS = new Map<string, ProviderBusinessCodeMapping>([
  ["500", RETRYABLE_SERVER_ERROR_MAPPING],
  [
    "1006",
    {
      code: ModelErrorCode.ProviderNotConfigured,
      reason: ModelFailureReasonValue.AuthFailed,
      retryReason: ModelRetryReasonValue.AuthRefresh,
      retryable: false,
    },
  ],
  [
    "1005",
    {
      code: ModelErrorCode.ModelRequestFailed,
      reason: ModelFailureReasonValue.InvalidRequest,
      retryReason: ModelRetryReasonValue.NetworkError,
      retryable: false,
    },
  ],
  [
    "3006",
    {
      code: ModelErrorCode.ModelNotFound,
      reason: ModelFailureReasonValue.InvalidRequest,
      retryReason: ModelRetryReasonValue.NetworkError,
      retryable: false,
    },
  ],
  [
    "3001",
    {
      code: ModelErrorCode.InvalidModelRequest,
      reason: ModelFailureReasonValue.InvalidRequest,
      retryReason: ModelRetryReasonValue.NetworkError,
      retryable: false,
    },
  ],
  [
    "3007",
    {
      code: ModelErrorCode.InvalidModelRequest,
      reason: ModelFailureReasonValue.AuthFailed,
      retryReason: ModelRetryReasonValue.AuthRefresh,
      retryable: false,
    },
  ],
  // 3008/3009/3010：并发上限，与配额耗尽 1005 类似但不走 refresh-quota，而是走升级横幅。
  [
    "3008",
    {
      code: ModelErrorCode.ModelRateLimited,
      reason: ModelFailureReasonValue.RateLimited,
      retryReason: ModelRetryReasonValue.RateLimited,
      retryable: false,
    },
  ],
  [
    "3009",
    {
      code: ModelErrorCode.ModelRateLimited,
      reason: ModelFailureReasonValue.RateLimited,
      retryReason: ModelRetryReasonValue.RateLimited,
      retryable: false,
    },
  ],
  // 3010：当前模型并发上限。保留为非自动重试的 rate limited，由 UI 引导切换模型或升级。
  [
    "3010",
    {
      code: ModelErrorCode.ModelRateLimited,
      reason: ModelFailureReasonValue.RateLimited,
      retryReason: ModelRetryReasonValue.RateLimited,
      retryable: false,
    },
  ],
  // BigModel 文档里的恢复类错误需要显式入表；同时把 1261 标成超窗，
  // 长期配额、套餐权限、公平使用限制和 provider 明确终止型业务码则显式终止，避免 generic 429 兜底误重试。
  ["1120", RETRYABLE_SERVER_ERROR_MAPPING],
  ["1230", RETRYABLE_SERVER_ERROR_MAPPING],
  [
    "1234",
    {
      code: ModelErrorCode.ModelRequestFailed,
      reason: ModelFailureReasonValue.NetworkError,
      retryReason: ModelRetryReasonValue.NetworkError,
      retryable: true,
    },
  ],
  [
    "1261",
    {
      code: ModelErrorCode.ModelContextExceeded,
      reason: ModelFailureReasonValue.ContextExceeded,
      retryReason: ModelRetryReasonValue.NetworkError,
      retryable: false,
    },
  ],
  [
    "1113",
    {
      code: ModelErrorCode.ModelRequestFailed,
      reason: ModelFailureReasonValue.Unknown,
      retryReason: ModelRetryReasonValue.NetworkError,
      retryable: false,
    },
  ],
  [
    "1302",
    {
      code: ModelErrorCode.ModelRateLimited,
      reason: ModelFailureReasonValue.RateLimited,
      retryReason: ModelRetryReasonValue.RateLimited,
      retryable: true,
    },
  ],
  [
    "1303",
    {
      code: ModelErrorCode.ModelRateLimited,
      reason: ModelFailureReasonValue.RateLimited,
      retryReason: ModelRetryReasonValue.RateLimited,
      retryable: true,
    },
  ],
  [
    "1305",
    {
      code: ModelErrorCode.ModelRateLimited,
      reason: ModelFailureReasonValue.RateLimited,
      retryReason: ModelRetryReasonValue.RateLimited,
      retryable: true,
    },
  ],
  [
    "1304",
    {
      code: ModelErrorCode.ModelRateLimited,
      reason: ModelFailureReasonValue.RateLimited,
      retryReason: ModelRetryReasonValue.RateLimited,
      retryable: false,
    },
  ],
  [
    "1308",
    {
      code: ModelErrorCode.ModelRateLimited,
      reason: ModelFailureReasonValue.RateLimited,
      retryReason: ModelRetryReasonValue.RateLimited,
      retryable: false,
    },
  ],
  [
    "1309",
    {
      code: ModelErrorCode.ModelRequestFailed,
      reason: ModelFailureReasonValue.Unknown,
      retryReason: ModelRetryReasonValue.NetworkError,
      retryable: false,
    },
  ],
  [
    "1310",
    {
      code: ModelErrorCode.ModelRateLimited,
      reason: ModelFailureReasonValue.RateLimited,
      retryReason: ModelRetryReasonValue.RateLimited,
      retryable: false,
    },
  ],
  [
    "1311",
    {
      code: ModelErrorCode.ModelRequestFailed,
      reason: ModelFailureReasonValue.Unknown,
      retryReason: ModelRetryReasonValue.NetworkError,
      retryable: false,
    },
  ],
  [
    "1312",
    {
      code: ModelErrorCode.ModelRequestFailed,
      reason: ModelFailureReasonValue.ProviderOverloaded,
      retryReason: ModelRetryReasonValue.ProviderOverloaded,
      retryable: true,
    },
  ],
  [
    "1313",
    {
      code: ModelErrorCode.ModelRateLimited,
      reason: ModelFailureReasonValue.RateLimited,
      retryReason: ModelRetryReasonValue.RateLimited,
      retryable: false,
    },
  ],
  [
    "3002",
    {
      code: ModelErrorCode.ModelRateLimited,
      reason: ModelFailureReasonValue.RateLimited,
      retryReason: ModelRetryReasonValue.RateLimited,
      retryable: true,
    },
  ],
  ["2007", RETRYABLE_SERVER_ERROR_MAPPING],
]);

// 这些 code 均来自 provider 官方文档，且语义需要用户充值、调整套餐或等待长期额度重置。
// 只消费 AI SDK / 既有 ProviderBusinessError 已暴露的 code，不在这里解析厂商原始 response 字段。
// insufficient_quota 曾落入通用 429 重试；其终止语义不能再依赖 Retry-After 时长。
for (const code of [
  "insufficient_quota",
  "credit_balance_exhausted",
  "organization_spend_limit_exceeded",
  "project_spend_limit_exceeded",
  "organization_usage_limit_exceeded",
  "exceeded_current_quota_error",
  "2056",
  "20097",
  "1316",
  "1317",
  "1318",
  "1319",
  "1320",
  "1321",
]) {
  PROVIDER_BUSINESS_CODE_MAPPINGS.set(code, TERMINAL_RATE_LIMIT_MAPPING);
}

for (const code of ["1008", "1314", "1315"]) {
  PROVIDER_BUSINESS_CODE_MAPPINGS.set(code, TERMINAL_BUSINESS_MAPPING);
}

for (const code of ["rate_limit_reached_error", "rate_limit_error"]) {
  PROVIDER_BUSINESS_CODE_MAPPINGS.set(code, RETRYABLE_RATE_LIMIT_MAPPING);
}

for (const code of ["engine_overloaded_error", "overloaded_error"]) {
  PROVIDER_BUSINESS_CODE_MAPPINGS.set(code, RETRYABLE_OVERLOAD_MAPPING);
}

// 网关的「单用户并发上限」：请求本身没问题，等一个槽位就能成功，属瞬态。
// ⚠️ 同一个词表达两件事，别混：套餐级并发闸（3008/3009/3010）是账号套餐的上限，重试只会
// 放大风控、该引导升级，因此**故意**保持不自动重试；这里说的是网关按 key 计的并发，
// 上游原文还明说 "please retry later"（2026-11 实测 3 次，new-provider-4 / new-provider-16）。
PROVIDER_BUSINESS_CODE_MAPPINGS.set("gateway_concurrency_limit", RETRYABLE_RATE_LIMIT_MAPPING);

// 上游 SSE 读到一半断开：传输层瞬态。已发出的可见输出由 runner 的「发过就不再重放」守卫兜住，
// 这里只决定它值不值得再试一次。
PROVIDER_BUSINESS_CODE_MAPPINGS.set("upstream_stream_read_error", RETRYABLE_NETWORK_MAPPING);

export function getProviderBusinessCodeMapping(
  providerCode: string,
): ProviderBusinessCodeMapping | undefined {
  const mapped = PROVIDER_BUSINESS_CODE_MAPPINGS.get(providerCode);
  if (mapped !== undefined) {
    return mapped;
  }

  const normalized = providerCode.toLowerCase();
  if (normalized.endsWith(UPSTREAM_RETRY_DEADLINE_SUFFIX)) {
    return RETRYABLE_UPSTREAM_TIMEOUT_MAPPING;
  }

  // 有的网关把瞬态语义词直接放进 code（`service_unavailable`、`timeout`、`network_error`），
  // type 反而空缺。这类词与 type 表是同一套词汇，复用同一张表判定；表里只有语义无歧义的取值。
  return TRANSIENT_UPSTREAM_ERROR_TYPES.get(normalized);
}

/**
 * provider 原文自己声明「服务暂时不可用」的措辞。
 *
 * 用在哪里：业务码没登记、也没有可用 type 时，这是最后一次机会——不看它，一次上游抖动
 * 就会被判成 unknown 终止（2026-11 实测形态：「站点服务暂时不可用，请稍后重试」）。
 *
 * 刻意只收「不可用 / 繁忙」这类明确表示瞬时的词：只含「请重试」不算——配额类原文也常这么写，
 * 那是终止语义。宁可漏判成可重试（最多多等一轮退避），不可把终止语义误当瞬态。
 */
const PROVIDER_UNAVAILABLE_MESSAGE_MARKERS = [
  "暂时不可用",
  "服务不可用",
  "服务繁忙",
  "系统繁忙",
  "temporarily unavailable",
  "service unavailable",
  "temporarily not available",
  "service is busy",
];

export function isProviderUnavailableMessage(message: string | undefined): boolean {
  if (message === undefined) {
    return false;
  }
  const normalized = message.toLowerCase();
  return PROVIDER_UNAVAILABLE_MESSAGE_MARKERS.some((marker) => normalized.includes(marker));
}

export function isRetryableProviderBusinessNetworkFailure(
  error: ProviderBusinessError,
  providerCode: string | undefined,
): boolean {
  if (providerCode) {
    // AI SDK 的 SSE error chunk 会把底层 ECONNRESET / EPIPE 等系统 socket 错误
    // 包进 ProviderBusinessError.providerCode。这本质仍是传输层断连，必须沿用
    // 网络错误重试语义，而不是落成 unknown。
    if (isNetworkFailure(providerCode)) {
      return true;
    }
    if (PROVIDER_NETWORK_BUSINESS_CODES.has(providerCode)) {
      return true;
    }

    const normalizedCode = providerCode.toLowerCase();
    if (normalizedCode === "network_error" || normalizedCode === "network_error_retryable") {
      return true;
    }
  }

  // 包装层也可能没把系统错误码放到 providerCode（例如原始 APICallError / SystemError
  // 整体落在 responseBodySummary）；嵌套错误链里仍有传输层证据时同样按网络失败处理。
  if (hasTransportNetworkFailure(error.responseBodySummary)) {
    return true;
  }

  return isProviderBusinessInternalNetworkFailure(error);
}

export function isRetryableProviderBusinessTimeoutFailure(
  error: ProviderBusinessError,
  providerCode: string | undefined,
  statusCode?: number,
): boolean {
  // AI SDK/SSE error chunk 可能把底层 headers/body timeout 包进 ProviderBusinessError.providerCode。
  // 这类错误没有真正的 provider 业务语义，必须保留普通 timeout 的可重试语义。
  return isTimeoutFailure(
    error,
    providerCode,
    statusCode ?? error.statusCode ?? error.responseStatus,
  );
}

function isProviderBusinessInternalNetworkFailure(error: ProviderBusinessError): boolean {
  if (readResponseBodyErrorType(error.responseBodySummary) !== "api_error") {
    return false;
  }

  const normalizedMessage =
    normalizeProviderMessage(error.providerMessage) ??
    normalizeProviderMessage(error.message) ??
    normalizeProviderMessage(readResponseBodyErrorMessage(error.responseBodySummary));
  return normalizedMessage ? PROVIDER_INTERNAL_NETWORK_MESSAGES.has(normalizedMessage) : false;
}

/** 从 responseBodySummary 里读上游错误信封的 type（error.type → error.error_type → 顶层同名键）。 */
function readResponseBodyErrorType(summary: unknown): string | undefined {
  const record = asRecord(summary);
  const errorRecord = asRecord(record.error);
  return (
    normalizeProviderMessage(errorRecord.type) ??
    normalizeProviderMessage(errorRecord.error_type) ??
    // 顶层 type 也不能漏：有的网关把它和 error 平级放。
    normalizeProviderMessage(record.type) ??
    normalizeProviderMessage(record.error_type)
  );
}

/**
 * 上游错误信封里的 type / error_type 是比 code 更粗的语义层。
 *
 * 为什么需要这一层：有的网关只给 type 不给 code，或者给的 code 是自家命名
 * （`daycard_retry_deadline` 之类），code 查不到映射时业务错误就落进 unknown 兜底、
 * 一次失败即终止整轮——但它其实是瞬态的。type 在业界取值较统一，可以据此补判。
 *
 * 只登记「各家语义一致」的取值：`api_error` 这类含义随厂商漂移的不进来（内部网络错误
 * 另有更窄的原文匹配规则 isProviderBusinessInternalNetworkFailure）。
 */
const TRANSIENT_UPSTREAM_ERROR_TYPES = new Map<string, ProviderBusinessCodeMapping>([
  ["timeout", RETRYABLE_UPSTREAM_TIMEOUT_MAPPING],
  ["request_timeout", RETRYABLE_UPSTREAM_TIMEOUT_MAPPING],
  ["upstream_timeout", RETRYABLE_UPSTREAM_TIMEOUT_MAPPING],
  ["gateway_timeout", RETRYABLE_UPSTREAM_TIMEOUT_MAPPING],
  ["read_timeout", RETRYABLE_UPSTREAM_TIMEOUT_MAPPING],
  ["overloaded", RETRYABLE_OVERLOAD_MAPPING],
  ["overloaded_error", RETRYABLE_OVERLOAD_MAPPING],
  ["engine_overloaded", RETRYABLE_OVERLOAD_MAPPING],
  ["engine_overloaded_error", RETRYABLE_OVERLOAD_MAPPING],
  ["server_error", RETRYABLE_SERVER_ERROR_MAPPING],
  ["internal_error", RETRYABLE_SERVER_ERROR_MAPPING],
  ["internal_server_error", RETRYABLE_SERVER_ERROR_MAPPING],
  ["service_unavailable", RETRYABLE_OVERLOAD_MAPPING],
  ["unavailable", RETRYABLE_OVERLOAD_MAPPING],
  ["rate_limit_error", RETRYABLE_RATE_LIMIT_MAPPING],
  ["rate_limit_reached_error", RETRYABLE_RATE_LIMIT_MAPPING],
  ["network_error", RETRYABLE_NETWORK_MAPPING],
  ["upstream_stream_read_error", RETRYABLE_NETWORK_MAPPING],
]);

/**
 * 只按上游声明的错误 type 判断这次业务失败是不是瞬态；读不到或不是瞬态类型时返回 undefined。
 * 调用方必须把它放在「已登记业务码」之后：显式登记永远优先。
 */
export function getTransientUpstreamErrorTypeMapping(
  summary: unknown,
): ProviderBusinessCodeMapping | undefined {
  const upstreamType = readResponseBodyErrorType(summary);
  return upstreamType === undefined ? undefined : TRANSIENT_UPSTREAM_ERROR_TYPES.get(upstreamType);
}

function readResponseBodyErrorMessage(summary: unknown): string | undefined {
  return stringValue(asRecord(asRecord(summary).error).message);
}

function normalizeProviderMessage(value: unknown): string | undefined {
  const text = stringValue(value)?.trim().toLowerCase();
  return text && text.length > 0 ? text : undefined;
}

function stringValue(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" ? (value as Record<string, unknown>) : {};
}
