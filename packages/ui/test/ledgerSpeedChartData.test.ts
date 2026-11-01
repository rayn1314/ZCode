// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import type { LedgerSpeedSeries } from "@zcode/shared";
import { buildLedgerSpeedChartData } from "@/settings/usage-stats/ledger/LedgerTrendChart.js";

// 契约见 spec/usage-ledger.md「响应速度序列」：缺失的小时必须补成空点，
// 否则「这段没有流量」会被折线抹平成「速度很快」；覆盖率由 ttftCalls / calls 推导。

const HOUR = 3_600_000;
const DAY = 86_400_000;

function series(over: Partial<LedgerSpeedSeries> = {}): LedgerSpeedSeries {
  return { granularity: "hour", truncated: false, buckets: [], ...over };
}

describe("buildLedgerSpeedChartData", () => {
  it("空序列返回空数据与 null 覆盖率", () => {
    const data = buildLedgerSpeedChartData(series(), "zh-CN");
    expect(data.rows).toEqual([]);
    expect(data.coverage).toBeNull();
    expect(data.totalCalls).toBe(0);
  });

  it("缺失的小时补成空点，不把两侧连线抹平", () => {
    const data = buildLedgerSpeedChartData(
      series({
        buckets: [
          { bucketStartMs: 0, calls: 4, ttftCalls: 3, avgDurationMs: 2000, avgTtftMs: 500 },
          { bucketStartMs: 2 * HOUR, calls: 6, ttftCalls: 3, avgDurationMs: 4000, avgTtftMs: 800 },
        ],
      }),
      "zh-CN",
    );
    expect(data.rows).toHaveLength(3);
    expect(data.rows[1]).toMatchObject({
      avgDurationMs: null,
      avgTtftMs: null,
      calls: 0,
      ttftCalls: 0,
    });
    expect(data.totalCalls).toBe(10);
    // 覆盖率 = 有 TTFT 值的调用 / 全部调用 = 6 / 10
    expect(data.coverage).toBeCloseTo(0.6);
    expect(data.rows.every((row) => row.label.length > 0)).toBe(true);
  });

  it("按天粒度用一天的步长补齐空洞", () => {
    const data = buildLedgerSpeedChartData(
      series({
        granularity: "day",
        buckets: [
          { bucketStartMs: 0, calls: 2, ttftCalls: 1, avgDurationMs: 1000, avgTtftMs: 300 },
          { bucketStartMs: 2 * DAY, calls: 2, ttftCalls: 1, avgDurationMs: 3000, avgTtftMs: 900 },
        ],
      }),
      "en-US",
    );
    expect(data.rows.map((row) => row.calls)).toEqual([2, 0, 2]);
    expect(data.coverage).toBeCloseTo(0.5);
  });
});
