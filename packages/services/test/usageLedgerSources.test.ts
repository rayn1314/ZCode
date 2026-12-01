import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "vitest";
import { sourceKeyLabel } from "../src/usage-ledger/ledgerRoots.js";
import type { SpawnLike } from "../src/usage-ledger/ledgerWsl.js";
import { createUsageLedgerService } from "../src/usage-ledger/usageLedgerService.js";

// 契约：
// 1. listLedgerSources 只探测来源元数据，不读 SQLite（主源没有库也成功）。
// 2. getSnapshot 在 sourceKeys 未命中任何来源时不聚合任何 root，因此同样不会碰坏库。
// 3. 原生来源 kind 按宿主平台派生：linux/macOS → unix，win32 → windows；既有 key/label 不漂移。

async function createIsolatedService(platform: NodeJS.Platform) {
  const root = await mkdtemp(path.join(tmpdir(), "ledger-sources-"));
  const homeDir = path.join(root, "home");
  const dataRootDir = path.join(root, "data");
  await mkdir(homeDir, { recursive: true });
  await mkdir(dataRootDir, { recursive: true });
  // win32 下不真的调用 wsl.exe：单测只验证原生主源的归类，WSL 探测由 ledgerWsl 自己的测试覆盖。
  const noWslSpawn = (() => {
    throw new Error("wsl.exe 不参与该单测");
  }) as unknown as SpawnLike;
  return {
    root,
    service: createUsageLedgerService({
      dataRootDir,
      homeDir,
      platform,
      env: {},
      spawnImpl: noWslSpawn,
      now: () => Date.parse("2026-11-29T00:00:00.000Z"),
    }),
  };
}

test("listLedgerSources 返回来源元数据但不读取账本库", async () => {
  const { root, service } = await createIsolatedService("linux");
  try {
    const sources = await service.listLedgerSources();
    assert.equal(sources.length, 1);
    assert.deepEqual(
      {
        kind: sources[0]?.kind,
        key: sources[0]?.key,
        label: sources[0]?.label,
        variant: sources[0]?.variant,
        identity: sources[0]?.identity,
        calls: sources[0]?.calls,
        ok: sources[0]?.ok,
        included: sources[0]?.included,
      },
      {
        kind: "unix",
        key: "unix",
        label: "Linux",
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

test("Windows 主源仍归类为 windows，key/label 不变", async () => {
  const { root, service } = await createIsolatedService("win32");
  try {
    const sources = await service.listLedgerSources();
    assert.equal(sources.length, 1);
    assert.equal(sources[0]?.kind, "windows");
    assert.equal(sources[0]?.key, "windows");
    assert.equal(sources[0]?.label, "Windows");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("sourceKeyLabel 的 windows/wsl/unix key 与标签保持稳定", () => {
  assert.deepEqual(sourceKeyLabel("windows", null, "official", ""), {
    key: "windows",
    label: "Windows",
  });
  assert.deepEqual(sourceKeyLabel("windows", null, "self", "abc"), {
    key: "windows@abc",
    label: "Windows · 自建 abc",
  });
  assert.deepEqual(sourceKeyLabel("wsl", "Ubuntu", "official", ""), {
    key: "wsl:Ubuntu",
    label: "WSL · Ubuntu",
  });
  assert.deepEqual(sourceKeyLabel("wsl", "Ubuntu", "self", "abc"), {
    key: "wsl:Ubuntu@abc",
    label: "WSL · Ubuntu · 自建 abc",
  });
  assert.deepEqual(sourceKeyLabel("unix", null, "official", ""), {
    key: "unix",
    label: "Linux",
  });
  assert.deepEqual(sourceKeyLabel("unix", null, "self", "abc"), {
    key: "unix@abc",
    label: "Linux · 自建 abc",
  });
});

test("getLedgerSnapshot 跳过未选中的来源，不为未选源读取数据库", async () => {
  const { root, service } = await createIsolatedService("linux");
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
