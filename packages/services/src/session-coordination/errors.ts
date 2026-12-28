export type CoordinationErrorCode =
  | "disabled"
  | "forbidden"
  | "invalid_input"
  | "conflict"
  | "not_found"
  | "rate_limited"
  | "unavailable"
  | "quota_exceeded"
  | "outcome_unknown"
  | "internal_error";

/** 域内稳定错误：反向 RPC 只回 code 与安全文案，不把底层异常文本带给模型。 */
export class CoordinationError extends Error {
  readonly code: CoordinationErrorCode;

  constructor(code: CoordinationErrorCode, message: string) {
    super(message);
    this.name = "CoordinationError";
    this.code = code;
  }
}
