import assert from "node:assert/strict";
import { test, vi } from "vitest";
import {
  createReadOnlyUsageLedgerService,
  shouldExposeUsageLedgerReadOnly,
  REMOTE_USAGE_LEDGER_READONLY_ERROR,
} from "../src/usage-ledger/readOnlyUsageLedgerService.js";
import type { IUsageLedgerService } from "../src/usage-ledger/usageLedger.js";

// 契约：读方法原样委托给 inner；四个价格写方法一律 reject 固定文案，且不触达 inner 的写方法。
test("只读 facade 委托读方法并拒绝全部价格写方法", async () => {
  const sources = [{ key: "unix" }];
  const snapshot = { overview: { calls: 7 } };
  const prices = { entries: [], total: 0, aliases: [], meta: null };
  const snapshotRequest = { range: "today" as const };
  const priceRequest = { query: "gpt" };

  const inner = {
    listLedgerSources: vi.fn(async () => sources),
    getLedgerSnapshot: vi.fn(async () => snapshot),
    listLedgerPrices: vi.fn(async () => prices),
    setLedgerPrice: vi.fn(async () => ({ ok: true })),
    deleteLedgerPrice: vi.fn(async () => ({ ok: true })),
    setLedgerPriceAlias: vi.fn(async () => ({ ok: true })),
    syncLedgerPrices: vi.fn(async () => ({ ok: true })),
  };
  const facade = createReadOnlyUsageLedgerService(inner as unknown as IUsageLedgerService);

  // 引用相等：facade 不复制、不改写参数与返回值。
  assert.equal(await facade.listLedgerSources(), sources);
  assert.equal(await facade.getLedgerSnapshot(snapshotRequest), snapshot);
  assert.equal(inner.getLedgerSnapshot.mock.calls[0]?.[0], snapshotRequest);
  assert.equal(await facade.listLedgerPrices(priceRequest), prices);
  assert.equal(inner.listLedgerPrices.mock.calls[0]?.[0], priceRequest);

  const writeCalls = [
    () => facade.setLedgerPrice({ modelId: "m", input: 1, output: 2, cacheRead: 0 }),
    () => facade.deleteLedgerPrice({ modelId: "m" }),
    () => facade.setLedgerPriceAlias({ alias: "a", target: "m" }),
    () => facade.syncLedgerPrices(),
  ];
  for (const call of writeCalls) {
    await assert.rejects(call, { message: REMOTE_USAGE_LEDGER_READONLY_ERROR });
  }
  assert.equal(inner.setLedgerPrice.mock.calls.length, 0);
  assert.equal(inner.deleteLedgerPrice.mock.calls.length, 0);
  assert.equal(inner.setLedgerPriceAlias.mock.calls.length, 0);
  assert.equal(inner.syncLedgerPrices.mock.calls.length, 0);
});

// HTTP 暴露面的安全边界：只有受信 Desktop Host 可写；Web/手机一律只读。
test("只有 desktop-continuous 连接保留可写账本", () => {
  assert.equal(shouldExposeUsageLedgerReadOnly("desktop-continuous"), false);
  assert.equal(shouldExposeUsageLedgerReadOnly("web-remote-replayable"), true);
});
