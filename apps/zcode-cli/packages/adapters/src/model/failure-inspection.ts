import { APICallError, RetryError } from "ai";

export function unwrapRetryError(error: unknown): unknown {
  if (RetryError.isInstance(error)) {
    return error.lastError ?? error;
  }
  return error;
}

export function getStatusCode(error: unknown): number | undefined {
  return getStatusCodeFromError(error, new WeakSet<object>());
}

export function getHttpResponseStatus(error: unknown): number | undefined {
  return getHttpResponseStatusFromError(error, new WeakSet<object>());
}

function getHttpResponseStatusFromError(error: unknown, seen: WeakSet<object>): number | undefined {
  if (markSeen(error, seen)) {
    return undefined;
  }

  if (APICallError.isInstance(error) && error.statusCode !== undefined) {
    return error.statusCode;
  }

  const record = asRecord(error);
  const responseStatus = numberProperty(record, "responseStatus");
  if (responseStatus !== undefined) {
    return responseStatus;
  }

  const response = asRecord(record.response);
  const nestedResponseStatus =
    numberProperty(response, "status") ?? numberProperty(response, "statusCode");
  if (nestedResponseStatus !== undefined) {
    return nestedResponseStatus;
  }

  const cause = record.cause;
  return cause && cause !== error ? getHttpResponseStatusFromError(cause, seen) : undefined;
}

function getStatusCodeFromError(error: unknown, seen: WeakSet<object>): number | undefined {
  if (markSeen(error, seen)) {
    return undefined;
  }

  if (APICallError.isInstance(error)) {
    const statusCode = error.statusCode;
    if (statusCode !== undefined) {
      return statusCode;
    }
  }

  const record = asRecord(error);
  const statusCode = numberProperty(record, "statusCode") ?? numberProperty(record, "status");
  if (statusCode !== undefined) {
    return statusCode;
  }

  const response = asRecord(record.response);
  const responseStatus =
    numberProperty(response, "status") ?? numberProperty(response, "statusCode");
  if (responseStatus !== undefined) {
    return responseStatus;
  }

  const cause = record.cause;
  return cause && cause !== error ? getStatusCodeFromError(cause, seen) : undefined;
}

export function getApiCallResponseBody(error: unknown): unknown {
  if (!APICallError.isInstance(error)) {
    return undefined;
  }

  const { responseBody } = error;
  if (typeof responseBody === "string") {
    try {
      return JSON.parse(responseBody) as unknown;
    } catch {
      return undefined;
    }
  }

  return responseBody;
}

export function getApiCallErrorData(error: unknown): unknown {
  return APICallError.isInstance(error) ? error.data : undefined;
}

export function getResponseHeaders(error: unknown): Record<string, string> | undefined {
  return getResponseHeadersFromError(error, new WeakSet<object>());
}

function getResponseHeadersFromError(
  error: unknown,
  seen: WeakSet<object>,
): Record<string, string> | undefined {
  if (markSeen(error, seen)) {
    return undefined;
  }

  if (APICallError.isInstance(error)) {
    const headers = asStringRecord(error.responseHeaders);
    if (headers) {
      return headers;
    }
  }

  const record = asRecord(error);
  const headers = asStringRecord(record.responseHeaders) ?? asStringRecord(record.headers);
  if (headers) {
    return headers;
  }

  const response = asRecord(record.response);
  const responseHeaders = asStringRecord(response.headers);
  if (responseHeaders) {
    return responseHeaders;
  }

  // AI SDK/stream chunk 可能把 ProviderBusinessError 包在 cause 里；
  // 外层 APICallError 没有 responseHeaders 时，必须继续读取内层错误。
  const cause = record.cause;
  return cause && cause !== error ? getResponseHeadersFromError(cause, seen) : undefined;
}

export function getErrorCode(error: unknown): string | undefined {
  return getErrorCodeFromError(error, new WeakSet<object>());
}

function getErrorCodeFromError(error: unknown, seen: WeakSet<object>): string | undefined {
  if (markSeen(error, seen)) {
    return undefined;
  }

  const record = asRecord(error);
  const code = stringProperty(record, "code");
  if (code) {
    return code;
  }

  const cause = record.cause;
  if (cause && cause !== error) {
    return getErrorCodeFromError(cause, seen);
  }

  return undefined;
}

export function isAbortFailure(error: unknown, abortSignal?: AbortSignal): boolean {
  if (abortSignal?.aborted) {
    return true;
  }
  const record = asRecord(error);
  return (
    stringProperty(record, "name") === "AbortError" ||
    stringProperty(record, "code") === "ABORT_ERR"
  );
}

export function isTimeoutFailure(error: unknown, code?: string, statusCode?: number): boolean {
  if (statusCode === 408) {
    return true;
  }

  const normalizedCode = code?.toUpperCase();
  if (
    normalizedCode === "ETIMEDOUT" ||
    normalizedCode === "ETIMEOUT" ||
    normalizedCode === "UND_ERR_CONNECT_TIMEOUT" ||
    normalizedCode === "UND_ERR_HEADERS_TIMEOUT" ||
    normalizedCode === "UND_ERR_BODY_TIMEOUT"
  ) {
    return true;
  }

  const name = stringProperty(asRecord(error), "name")?.toLowerCase();
  return name === "timeouterror" || name === "timeout_error";
}

export function isContextExceededFailure(error: unknown): boolean {
  return hasContextExceededSignal(error, new WeakSet<object>());
}

function hasContextExceededSignal(error: unknown, seen: WeakSet<object>): boolean {
  if (markSeen(error, seen)) {
    return false;
  }

  const record = asRecord(error);
  const responseBody = getApiCallResponseBody(error);
  if (
    isContextExceededCode(stringProperty(record, "code")) ||
    // 标准 response body 会先被归一为 ProviderBusinessError，
    // 此时真实 provider code 位于 providerCode，外层 code 只是包装码。
    isContextExceededCode(stringProperty(record, "providerCode")) ||
    isContextExceededCode(standardResponseBodyCode(responseBody)) ||
    isContextExceededMessage(stringProperty(record, "message")) ||
    isContextExceededMessage(standardResponseBodyMessage(responseBody))
  ) {
    return true;
  }

  const cause = record.cause;
  return cause && cause !== error ? hasContextExceededSignal(cause, seen) : false;
}

function isContextExceededCode(value: string | undefined): boolean {
  const code = value?.toLowerCase();
  return (
    code === "context_length_exceeded" ||
    code === "context_window_exceeded" ||
    code === "model_context_exceeded" ||
    code === "model_context_window_exceeded"
  );
}

function isContextExceededMessage(value: string | undefined): boolean {
  const message = value?.toLowerCase();
  if (!message) return false;

  return (
    message === "model_context_window_exceeded" ||
    (message.includes("context") && message.includes("exceed")) ||
    // 部分 OpenAI-compatible provider 只在 invalid_request 文本中报告
    // maximum context length 和 token 统计，不会在文案中包含 exceeded。
    (message.includes("maximum context length") &&
      message.includes("tokens") &&
      (message.includes("requested") || message.includes("resulted"))) ||
    // 官方 provider 的这些文案都明确指向输入超过上下文窗口；
    // 保持短语级匹配，避免把通用 400/422 或 max_tokens 参数错误归为超窗。
    message.includes("prompt is too long") ||
    (message.includes("input token count") &&
      message.includes("exceed") &&
      message.includes("maximum number of tokens allowed")) ||
    message.includes("range of input length should be") ||
    (message.includes("total message token length") &&
      message.includes("exceed") &&
      message.includes("model limit"))
  );
}

function standardResponseBodyCode(body: unknown): string | undefined {
  const record = asRecord(body);
  const nestedError = asRecord(record.error);
  return stringProperty(nestedError, "code") ?? stringProperty(record, "code");
}

function standardResponseBodyMessage(body: unknown): string | undefined {
  const record = asRecord(body);
  const nestedError = asRecord(record.error);
  return stringProperty(nestedError, "message") ?? stringProperty(record, "message");
}

export function isProxyFailure(code?: string): boolean {
  return code?.toUpperCase().includes("PROXY") ?? false;
}

// 无 HTTP 状态码的传输层错误码：连接建立失败、DNS 失败或 socket 读写中断。
// 名单按语义归并在一处，供 isNetworkFailure（code 判定）与嵌套错误链扫描共用，
// 避免每遇到一个新 errno（如 EPIPE）就单独补一次白名单。
const NETWORK_FAILURE_CODES: ReadonlySet<string> = new Set([
  "ECONNRESET",
  "ECONNREFUSED",
  "ECONNABORTED",
  "EPIPE",
  "ENOTCONN",
  "EAI_AGAIN",
  "ENOTFOUND",
  "EHOSTDOWN",
  "EHOSTUNREACH",
  "ENETDOWN",
  "ENETRESET",
  "ENETUNREACH",
  "UND_ERR_SOCKET",
  "UND_ERR_CLOSED",
  "UND_ERR_DESTROYED",
  "UND_ERR_CONNECT_TIMEOUT",
]);

// Node 系统错误若带 errno + syscall，说明失败发生在 socket 读写/连接系统调用上；
// 即使 code 不在上面的名单里（新运行时、新平台 errno），仍按传输层错误处理。
const SOCKET_SYSCALLS: ReadonlySet<string> = new Set([
  "connect",
  "write",
  "read",
  "send",
  "recv",
  "getaddrinfo",
]);

// 只沿错误链相关的字段向下扫描，避免把 APICallError.requestBodyValues 等大对象整图遍历。
const NESTED_ERROR_RECORD_KEYS = [
  "cause",
  "errors",
  "error",
  "data",
  "responseBodySummary",
] as const;

export function isNetworkFailure(code?: string): boolean {
  const normalized = code?.toUpperCase();
  return normalized !== undefined && NETWORK_FAILURE_CODES.has(normalized);
}

/**
 * 错误对象或其嵌套记录（ProviderBusinessError.responseBodySummary、cause 链、
 * AggregateError.errors）中是否存在传输层网络失败证据：已知网络 errno code，
 * 或系统 socket 调用失败（errno + socket syscall）。
 *
 * 修复原因：AI SDK 流式 error chunk 会被重建成 ProviderBusinessError，原始 SystemError
 * 只保留在 responseBodySummary；只判定外层 providerCode 会把 EPIPE 等断连错误落入 unknown 终止兜底。
 */
export function hasTransportNetworkFailure(error: unknown): boolean {
  return hasMatchingNestedErrorRecord(error, (record) => {
    if (isNetworkFailure(stringProperty(record, "code"))) {
      return true;
    }
    const syscall = stringProperty(record, "syscall");
    return (
      numberProperty(record, "errno") !== undefined &&
      syscall !== undefined &&
      SOCKET_SYSCALLS.has(syscall)
    );
  });
}

/**
 * 内层 AI SDK 错误是否被明确标为可重试（AI_APICallError.isRetryable === true）。
 * 修复原因：ProviderBusinessError 包装层没有 isRetryable 字段，会覆盖内层 AI SDK 的
 * 可重试标记；无 HTTP 失败状态码时用它恢复传输层重试语义。
 */
export function hasRetryableAiSdkMarker(error: unknown): boolean {
  return hasMatchingNestedErrorRecord(
    error,
    (record) =>
      record.isRetryable === true &&
      (APICallError.isInstance(record) || stringProperty(record, "name") === "AI_APICallError"),
  );
}

/** 响应头显式声明 x-should-retry: false 时，基于传输层 / 内层标记的重试兜底必须让位。 */
export function isRetryDisabledByHeaders(headers?: Record<string, string>): boolean {
  return headers !== undefined && isShouldRetryHeaderFalse(headers);
}

function hasMatchingNestedErrorRecord(
  root: unknown,
  predicate: (record: Record<string, unknown>) => boolean,
): boolean {
  const seen = new WeakSet<object>();
  const queue: unknown[] = [root];
  while (queue.length > 0) {
    const current = queue.shift();
    if (current === null || typeof current !== "object" || seen.has(current)) {
      continue;
    }
    seen.add(current);

    if (Array.isArray(current)) {
      queue.push(...current);
      continue;
    }

    const record = current as Record<string, unknown>;
    if (predicate(record)) {
      return true;
    }
    for (const key of NESTED_ERROR_RECORD_KEYS) {
      const nested = record[key];
      if (nested !== null && typeof nested === "object") {
        queue.push(nested);
      }
    }
  }
  return false;
}

export function isProviderMarkedRetryable(error: unknown): boolean {
  if (APICallError.isInstance(error)) {
    return error.isRetryable;
  }

  const retryable = asRecord(error).isRetryable;
  return typeof retryable === "boolean" ? retryable : false;
}

export function parseRetryAfterMs(headers?: Record<string, string>): number | undefined {
  if (!headers) {
    return undefined;
  }
  // 部分 provider 会同时返回 retry-after 和 x-should-retry=false；
  // 此时 retry-after 只能作为诊断信息，不能驱动 adapter 等待。
  if (isShouldRetryHeaderFalse(headers)) {
    return undefined;
  }

  const retryAfterMs = parseNumericHeaderMs(findHeaderValue(headers, "retry-after-ms"));
  if (retryAfterMs !== undefined) {
    return retryAfterMs;
  }

  const value = findHeaderValue(headers, "retry-after")?.trim();
  if (!value) {
    return undefined;
  }

  const seconds = Number(value);
  if (Number.isFinite(seconds)) {
    return Math.max(0, Math.round(seconds * 1000));
  }

  const timestamp = Date.parse(value);
  if (Number.isFinite(timestamp)) {
    return Math.max(0, timestamp - Date.now());
  }

  return undefined;
}

function findHeaderValue(headers: Record<string, string>, name: string): string | undefined {
  return Object.entries(headers).find(([key]) => key.toLowerCase() === name)?.[1];
}

function isShouldRetryHeaderFalse(headers: Record<string, string>): boolean {
  const value = findHeaderValue(headers, "x-should-retry")?.trim().toLowerCase();
  return value === "false" || value === "0";
}

function parseNumericHeaderMs(value: string | undefined): number | undefined {
  if (!value) {
    return undefined;
  }
  const milliseconds = Number(value.trim());
  return Number.isFinite(milliseconds) ? Math.max(0, Math.round(milliseconds)) : undefined;
}

function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" ? (value as Record<string, unknown>) : {};
}

function asStringRecord(value: unknown): Record<string, string> | undefined {
  if (value === null || typeof value !== "object") {
    return undefined;
  }

  const headersLike = headersLikeToRecord(value);
  if (headersLike) {
    return headersLike;
  }

  const entries = Object.entries(value as Record<string, unknown>).filter(
    (entry): entry is [string, string] => typeof entry[1] === "string",
  );
  return entries.length === 0 ? undefined : Object.fromEntries(entries);
}

function headersLikeToRecord(value: object): Record<string, string> | undefined {
  const forEach = (value as { forEach?: unknown }).forEach;
  if (typeof forEach !== "function") {
    return undefined;
  }

  const entries: Array<[string, string]> = [];
  try {
    forEach.call(value, (headerValue: unknown, headerName: unknown) => {
      if (typeof headerName === "string" && typeof headerValue === "string") {
        entries.push([headerName, headerValue]);
      }
    });
  } catch {
    return undefined;
  }
  return entries.length === 0 ? undefined : Object.fromEntries(entries);
}

function markSeen(value: unknown, seen: WeakSet<object>): boolean {
  if (value === null || typeof value !== "object") {
    return false;
  }
  if (seen.has(value)) {
    return true;
  }
  seen.add(value);
  return false;
}

function numberProperty(record: Record<string, unknown>, key: string): number | undefined {
  const value = record[key];
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function stringProperty(record: Record<string, unknown>, key: string): string | undefined {
  const value = record[key];
  return typeof value === "string" && value.length > 0 ? value : undefined;
}
