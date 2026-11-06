/**
 * 文件职责：从 provider 原文里读「限额重置时刻」，并判断一次限流是否已经超出可重试窗口。
 *
 * 为什么单独成模块：workflow 的配额停止记录（自动续跑的唯一依据）与主对话的限流重试裁决
 * 读的是同一句 provider 原文，两处必须得出同一个时刻。分成两份实现，迟早会一天差 8 小时。
 *
 * 判据纪律：只有原文**明确说重置**且带得出时刻时才认。读不出就返回 undefined——
 * 宁可当成普通可重试限流，也不猜一个时刻（猜错会让 workflow 在荒谬的时间点自动续跑）。
 */

/** 额度重置时刻的合理窗口：过去一天（时钟偏差）到未来 35 天（周、月额度）。窗口外的值不可信。 */
const QUOTA_RESET_PAST_TOLERANCE_MS = 24 * 60 * 60 * 1000;
const QUOTA_RESET_MAX_AHEAD_MS = 35 * 24 * 60 * 60 * 1000;

/** 原文里带时刻的写法：ISO（可带毫秒与时区）或 BigModel 的「YYYY-MM-DD HH:MM:SS」。 */
const RESET_TIME_PATTERN =
  /(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}:\d{2})(?:\.\d+)?(Z|[+-]\d{2}:\d{2})?/iu;
/** 只在原文确实在说「重置」时才读时间，避免把请求 id 之类的时间戳当成重置时刻。 */
const QUOTA_RESET_WORD_PATTERN = /重置|reset/iu;
/**
 * 没有显式时区的时刻按北京时间解释。依据（2026-10-15 线上样本）：
 * `[1308][…您的限额将在 2026-10-15 18:50:42 重置。][20261015175300…]`——同一条原文里
 * 请求 id 的时间前缀是 17:53:00，与用户所在的北京时间一致，重置时刻落在其后一小时内。
 */
const QUOTA_RESET_DEFAULT_OFFSET_MINUTES = 8 * 60;

/**
 * 主对话的重试窗口上限：`maxAttempts=11`、单次等待封顶 60s，最坏约 6 分钟。
 * 重置时刻落在这之外时，重试预算无论如何都够不到，继续重试只是让用户白等 6 分钟。
 */
export const RATE_LIMIT_RETRY_WINDOW_MS = 10 * 60 * 1000;

/** 重置时刻是否落在合理窗口里。Retry-After 与原文两种来源共用这一处判据。 */
export function isPlausibleQuotaResetAt(at: number, now: number): boolean {
  return (
    Number.isFinite(at) &&
    at >= now - QUOTA_RESET_PAST_TOLERANCE_MS &&
    at <= now + QUOTA_RESET_MAX_AHEAD_MS
  );
}

/**
 * 原文里的时区后缀换算成「相对 UTC 的分钟数」。
 * 显式时区必须尊重：把 UTC 的 `13:14:57Z` 当北京时间读会差 8 小时，
 * workflow 会照着这个错误时刻自动续跑；没有后缀时才按北京时间。
 */
function offsetMinutesFromSuffix(suffix: string | undefined): number {
  if (suffix === undefined) return QUOTA_RESET_DEFAULT_OFFSET_MINUTES;
  if (suffix.toUpperCase() === "Z") return 0;

  const sign = suffix.startsWith("-") ? -1 : 1;
  const [hours, minutes] = suffix.slice(1).split(":").map(Number);
  return sign * (hours * 60 + minutes);
}

/** 把匹配到的年月日时分秒按 UTC 换算成 epoch ms，再减掉时区偏移。 */
function epochMsFromMatch(match: RegExpMatchArray): number {
  const [, date, time, offsetSuffix] = match;
  const [year, month, day] = date.split("-").map(Number);
  const [hour, minute, second] = time.split(":").map(Number);
  const utcMs = Date.UTC(year, month - 1, day, hour, minute, second);
  return utcMs - offsetMinutesFromSuffix(offsetSuffix) * 60 * 1000;
}

/**
 * 从额度错误的 provider 原文里读出重置时刻（epoch ms）。读不出、或落在合理窗口外时返回
 * undefined。
 */
export function parseQuotaResetAt(message: string, now: number): number | undefined {
  if (!QUOTA_RESET_WORD_PATTERN.test(message)) return undefined;
  const match = message.match(RESET_TIME_PATTERN);
  if (match === null) return undefined;

  const at = epochMsFromMatch(match);
  return isPlausibleQuotaResetAt(at, now) ? at : undefined;
}

/**
 * 这次限流是不是「长窗口额度耗尽」：原文给出了重置时刻，且该时刻在可重试窗口之外。
 *
 * 用途是区分同名不同义的两类限流：`429` 既可能是「你打得太快，等几秒」（该重试），
 * 也可能是「今天的额度用完了」（重试必然失败，该立刻告诉用户什么时候恢复）。
 * 只认原文里的显式重置时刻，不按「daily / 每日」这类措辞猜——措辞会漂移，时刻不会。
 */
export function isRateLimitResetBeyondRetryWindow(
  message: string,
  now: number,
  retryWindowMs: number = RATE_LIMIT_RETRY_WINDOW_MS,
): boolean {
  const resetAt = parseQuotaResetAt(message, now);
  if (resetAt === undefined) return false;
  return resetAt - now > retryWindowMs;
}
