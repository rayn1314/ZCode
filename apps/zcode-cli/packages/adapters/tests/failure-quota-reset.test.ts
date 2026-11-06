import { describe, expect, it } from "vitest";
import {
  RATE_LIMIT_RETRY_WINDOW_MS,
  isRateLimitResetBeyondRetryWindow,
  parseQuotaResetAt,
} from "../src/model/failure-quota-reset.js";

// 判据纪律：只认原文里明确写出的重置时刻；读不出就不猜。
describe("parseQuotaResetAt", () => {
  const now = Date.parse("2026-11-01T10:00:00.000Z");

  it("honors an explicit UTC suffix instead of assuming Beijing time", () => {
    // 线上原文（new-provider-4，TOO_MANY_REQUESTS，2026-11 实测）
    expect(
      parseQuotaResetAt("Limit window (604800s) exceeded. Resets 2026-11-01T13:14:57.627Z.", now),
    ).toBe(Date.parse("2026-11-01T13:14:57.000Z"));
  });

  it("honors an explicit numeric offset", () => {
    expect(parseQuotaResetAt("quota resets at 2026-11-01T19:30:00+08:00", now)).toBe(
      Date.parse("2026-11-01T11:30:00.000Z"),
    );
  });

  it("falls back to Beijing time when the message carries no zone", () => {
    expect(parseQuotaResetAt("您的限额将在 2026-11-01 18:50:42 重置", now)).toBe(
      Date.parse("2026-11-01T10:50:42.000Z"),
    );
  });

  it("does not read a date-only timestamp as a reset instant", () => {
    // commandcode 的原文只给日期不给时刻（"Your quota resets at 2026-11-01"）：猜时刻会猜错。
    expect(parseQuotaResetAt("Your quota resets at 2026-11-01", now)).toBeUndefined();
  });

  it("ignores messages that never mention a reset", () => {
    expect(parseQuotaResetAt("Too many requests, please retry later", now)).toBeUndefined();
  });
});

describe("isRateLimitResetBeyondRetryWindow", () => {
  const now = Date.parse("2026-11-01T10:00:00.000Z");

  it("treats a reset the retry budget can never reach as terminal", () => {
    expect(
      isRateLimitResetBeyondRetryWindow(
        "Limit window (604800s) exceeded. Resets 2026-11-01T13:14:57.627Z.",
        now,
      ),
    ).toBe(true);
  });

  it("keeps a reset inside the retry window retryable", () => {
    expect(
      isRateLimitResetBeyondRetryWindow("rate limited, resets 2026-11-01T10:02:00Z", now),
    ).toBe(false);
  });

  it("keeps messages without a readable reset instant retryable", () => {
    // 日额度类原文常常只说 "daily token limit exceeded"，没有时刻可读：
    // 宁可多等 6 分钟，也不把一次真的限流误判成终止。
    expect(isRateLimitResetBeyondRetryWindow("daily token limit exceeded", now)).toBe(false);
    expect(isRateLimitResetBeyondRetryWindow("Too many requests", now)).toBe(false);
  });

  it("compares against the main-chat retry window", () => {
    expect(RATE_LIMIT_RETRY_WINDOW_MS).toBe(10 * 60 * 1000);
    expect(
      isRateLimitResetBeyondRetryWindow("resets 2026-11-01T10:20:00Z", now, 30 * 60 * 1000),
    ).toBe(false);
  });
});
