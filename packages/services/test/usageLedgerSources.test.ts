import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "vitest";
import { createUsageLedgerService } from "../src/usage-ledger/usageLedgerService.js";

// 契约：
// 1. listLedgerSources 只探测来源元数据，不读 SQLite（主源没有库也成功）。
// 2. getSnapshot 在 sourceKeys 未命中任何来源时不聚合任何 root，因此同样不会碰坏库。

async function createIsolatedService() {
  const root = await mkdtemp(path.join(tmpdir(), "ledger-sources-"));
  const homeDir = path.join(root, "home");
  const dataRootDir = path.join(root, "data");
  await mkdir(homeDir, { recursive: true });
  await mkdir(dataRootDir, { recursive: true });
  return {
    root,
    service: createUsageLedgerService({
      dataRootDir,
      homeDir,
      platform: "linux",
      env: {},
      now: () => Date.parse("2026-11-29T00:00:00.000Z"),
    }),
  };
}

test("listLedgerSources 返回来源元数据但不读取账本库", async () => {
  const { root, service } = await createIsolatedService();
  try {
    const sources = await service.listLedgerSources();
    assert.equal(sources.length, 1);
    assert.deepEqual(
      {
        kind: sources[0]?.kind,
        variant: sources[0]?.variant,
        identity: sources[0]?.identity,
        calls: sources[0]?.calls,
        ok: sources[0]?.ok,
        included: sources[0]?.included,
      },
      {
        kind: "windows",
        variant: "official",
        identity: "",
        calls: 0,
        ok: true,
        included: false,
      },
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("getLedgerSnapshot 跳过未选中的来源，不为未选源读取数据库", async () => {
  const { root, service } = await createIsolatedService();
  try {
    const snapshot = await service.getLedgerSnapshot({
      range: "today",
      sourceKeys: ["source-that-does-not-exist"],
    });
    assert.equal(snapshot.overview.calls, 0);
    assert.equal(snapshot.sources.length, 1);
    assert.equal(snapshot.sources[0]?.included, false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
