import assert from "node:assert/strict";
import { test } from "vitest";
import type { LedgerDailyRow, LedgerRangeInfo, LedgerSpeedSeries } from "@zcode/shared";
import {
  emptyLedgerPayload,
  mergeLedgerPayloads,
  type LabelledLedgerPayload,
} from "../src/usage-ledger/ledgerMerge.js";

// 契约见 spec/usage-ledger.md「口径资产 7」：峰值日是所选范围内 token（input + output）最高的
// 那一天，只在合并层基于合并后的 daily 推导——单源各自的峰值在合并后无意义（aggregateFromDb/WSL 不产出）。

const RANGE: LedgerRangeInfo = { key: "all", fromMs: null, toMs: null };

function daily(date: string, calls: number, over: Partial<LedgerDailyRow> = {}): LedgerDailyRow {
  return {
    date,
    calls,
    errors: 0,
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    reasoningTokens: 0,
    avgDurationMs: null,
    cost: null,
    ...over,
  };
}

function payload(
  sourceKey: string,
  dailyRows: LedgerDailyRow[],
  opts: { stripPeakFields?: boolean } = {},
): LabelledLedgerPayload {
  const base = emptyLedgerPayload();
  const overview = { ...base.overview };
  if (opts.stripPeakFields) {
    // 模拟 WSL dump：源面不产出峰值字段，合并层仍能推导
    delete overview.peakDayDate;
    delete overview.peakDayCalls;
    delete overview.peakDayTokens;
    delete overview.peakDayCost;
  }
  return { ...base, sourceLabel: sourceKey, sourceKey, overview, daily: dailyRows };
}

test("峰值日按 token（input + output）取最大值，而非调用数或任一单源的峰值", () => {
  // 合并后：10-11 调用数最高（300），10-12 token 最高（2300）——峰值必须按 token 取
  const a = payload("windows", [
    daily("2026-10-11", 200, { inputTokens: 500, outputTokens: 100, cost: 1.5 }),
    daily("2026-10-12", 100, { inputTokens: 1500, outputTokens: 800, cost: 3 }),
  ]);
  const b = payload("windows@dev", [
    daily("2026-10-11", 100, { inputTokens: 300, outputTokens: 100, cost: 1.2 }),
  ]);
  const merged = mergeLedgerPayloads([a, b], [], RANGE);
  const { overview } = merged;
  assert.equal(overview.peakDayDate, "2026-10-12");
  assert.equal(overview.peakDayCalls, 100);
  // token 只计 input + output（缓存读是输入子集，不重复叠加）
  assert.equal(overview.peakDayTokens, 1500 + 800);
  assert.equal(overview.peakDayCost, 3);
  assert.equal(overview.activeDays, 2);
});

test("范围内无调用时峰值日为 0 / null", () => {
  const merged = mergeLedgerPayloads([], [], RANGE);
  const { overview } = merged;
  assert.equal(overview.peakDayCalls, 0);
  assert.equal(overview.peakDayDate, null);
  assert.equal(overview.peakDayTokens, 0);
  assert.equal(overview.peakDayCost, null);
});

test("未产出峰值字段的源（WSL 侧）照常参与合并推导", () => {
  const a = payload("windows", [daily("2026-10-13", 40, { inputTokens: 400, outputTokens: 100 })], {
    stripPeakFields: true,
  });
  const b = payload("wsl:Ubuntu", [
    daily("2026-10-13", 60, { inputTokens: 600, outputTokens: 200, cost: 2 }),
  ]);
  const merged = mergeLedgerPayloads([a, b], [], RANGE);
  const { overview } = merged;
  assert.equal(overview.peakDayDate, "2026-10-13");
  assert.equal(overview.peakDayCalls, 100);
  assert.equal(overview.peakDayTokens, 400 + 100 + 600 + 200);
  assert.equal(overview.peakDayCost, 2);
});

test("峰值日费用未定价时为 null", () => {
  const a = payload("windows", [
    daily("2026-10-14", 10, { inputTokens: 100, outputTokens: 50, cost: null }),
  ]);
  const merged = mergeLedgerPayloads([a], [], RANGE);
  assert.equal(merged.overview.peakDayCost, null);
});

// 契约见 spec/usage-ledger.md「响应速度序列」：桶键是绝对时间，跨源天然对齐；
// 耗时按 calls 加权、首字延迟按 ttftCalls 加权——两个权重不同，覆盖率不均匀时不能共用总调用数。

function speedBucket(
  bucketStartMs: number,
  calls: number,
  over: Partial<LedgerSpeedSeries["buckets"][number]> = {},
): LedgerSpeedSeries["buckets"][number] {
  return { bucketStartMs, calls, ttftCalls: 0, avgDurationMs: null, avgTtftMs: null, ...over };
}

test("速度序列按绝对桶键对齐合并：耗时按 calls、首字延迟按 ttftCalls 分别加权", () => {
  const a = payload("windows", []);
  a.speedSeries = {
    granularity: "hour",
    truncated: false,
    buckets: [
      // 桶 1000：a 源 2 次调用、均值 1000ms；b 源 1 次、均值 4000ms ⇒ 合并 (2000+4000)/3 = 2000
      speedBucket(1000, 2, { avgDurationMs: 1000 }),
      // 桶 2000：a 源 1 次有 TTFT（3000ms）、1 次无；b 源 3 次有 TTFT（1000ms）
      // ⇒ 合并 (3000*1 + 1000*3)/4 = 1500，而不是按 calls 加权的 (3000+3000)/4=2250
      speedBucket(2000, 2, { ttftCalls: 1, avgTtftMs: 3000 }),
    ],
  };
  const b = payload("wsl:Ubuntu", []);
  b.speedSeries = {
    granularity: "hour",
    truncated: false,
    buckets: [
      speedBucket(1000, 1, { avgDurationMs: 4000 }),
      speedBucket(2000, 3, { ttftCalls: 3, avgTtftMs: 1000 }),
    ],
  };
  const merged = mergeLedgerPayloads([a, b], [], RANGE);
  assert.equal(merged.speedSeries.granularity, "hour");
  assert.equal(merged.speedSeries.truncated, false);
  assert.deepEqual(merged.speedSeries.buckets, [
    {
      bucketStartMs: 1000,
      calls: 3,
      ttftCalls: 0,
      avgDurationMs: 2000,
      avgTtftMs: null,
    },
    {
      bucketStartMs: 2000,
      calls: 5,
      ttftCalls: 4,
      avgDurationMs: null,
      avgTtftMs: 1500,
    },
  ]);
});

test("速度序列空桶与截断：某桶只有 TTFT 样本、合集超限时保留最近的桶并标记", () => {
  const a = payload("windows", []);
  a.speedSeries = {
    granularity: "hour",
    truncated: false,
    buckets: [speedBucket(500, 1, { ttftCalls: 1, avgTtftMs: 800 })],
  };
  const b = payload("wsl:Ubuntu", []);
  b.speedSeries = {
    granularity: "hour",
    truncated: true, // 源侧已截断：合并结果必须继承标记
    buckets: [speedBucket(900, 2, { avgDurationMs: 500 })],
  };
  const merged = mergeLedgerPayloads([a, b], [], RANGE);
  assert.equal(merged.speedSeries.truncated, true);
  // 不同桶各自独立合并：只有 a 源有 TTFT 样本的桶保持 800，只有耗时的桶保持 500
  const withTtft = merged.speedSeries.buckets.find((x) => x.bucketStartMs === 500);
  assert.equal(withTtft?.avgTtftMs, 800);
  assert.equal(withTtft?.avgDurationMs, null);
  const durOnly = merged.speedSeries.buckets.find((x) => x.bucketStartMs === 900);
  assert.equal(durOnly?.avgDurationMs, 500);
  assert.equal(durOnly?.avgTtftMs, null);
});
