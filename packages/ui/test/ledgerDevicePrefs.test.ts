import { describe, expect, it } from "vitest";
import {
  LEDGER_DEVICE_PREFS_KEY,
  getLedgerTargetSourcePrefs,
  loadLedgerDevicePrefs,
  saveLedgerLastTargetKey,
  saveLedgerTargetSourcePrefs,
} from "@/settings/usage-stats/ledger/ledgerDevicePrefs.js";
import { resolveSelectableTargetKey } from "@/settings/usage-stats/ledger/ledgerDeviceTargets.js";
import { LEDGER_PREFS_KEY } from "@/settings/usage-stats/ledger/ledgerPrefs.js";

interface MemoryStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  values: Map<string, string>;
}

function createStorage(initial: Record<string, string> = {}): MemoryStorage {
  const values = new Map(Object.entries(initial));
  return {
    values,
    getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => {
      values.set(key, value);
    },
  };
}

describe("ledger device preferences", () => {
  it("migrates legacy local source selection into the local target once", () => {
    const storage = createStorage({
      [LEDGER_PREFS_KEY]: JSON.stringify({
        range: "7d",
        sourceKeys: ["local-a", "local-b"],
        sourcesConfirmed: true,
      }),
    });

    const prefs = loadLedgerDevicePrefs(storage);

    expect(prefs.lastTargetKey).toBe("local");
    expect(getLedgerTargetSourcePrefs(prefs, "local")).toEqual({
      sourceKeys: ["local-a", "local-b"],
      sourcesConfirmed: true,
    });
    // 迁移结果立即落到新键；旧键仍承载全局筛选，不改写。
    expect(JSON.parse(storage.values.get(LEDGER_DEVICE_PREFS_KEY) ?? "{}")).toMatchObject({
      lastTargetKey: "local",
      byTarget: { local: { sourceKeys: ["local-a", "local-b"], sourcesConfirmed: true } },
    });
    expect(JSON.parse(storage.values.get(LEDGER_PREFS_KEY) ?? "{}")).toMatchObject({
      range: "7d",
    });
  });

  it("does not migrate over an existing device-prefs document", () => {
    const storage = createStorage({
      [LEDGER_PREFS_KEY]: JSON.stringify({ sourceKeys: ["legacy"], sourcesConfirmed: true }),
      [LEDGER_DEVICE_PREFS_KEY]: JSON.stringify({
        lastTargetKey: "remote:srv-a",
        byTarget: { "remote:srv-a": { sourceKeys: ["remote-a"], sourcesConfirmed: true } },
      }),
    });

    const prefs = loadLedgerDevicePrefs(storage);

    expect(prefs.lastTargetKey).toBe("remote:srv-a");
    expect(getLedgerTargetSourcePrefs(prefs, "local")).toEqual({
      sourceKeys: null,
      sourcesConfirmed: false,
    });
  });

  it("falls back to empty preferences for corrupt or incomplete data", () => {
    expect(loadLedgerDevicePrefs(createStorage({ [LEDGER_DEVICE_PREFS_KEY]: "{" }))).toEqual({
      lastTargetKey: "local",
      byTarget: {},
    });

    const prefs = loadLedgerDevicePrefs(
      createStorage({
        [LEDGER_DEVICE_PREFS_KEY]: JSON.stringify({
          byTarget: { "remote:srv-a": { sourceKeys: [1, "ok", null] } },
        }),
      }),
    );
    expect(prefs.lastTargetKey).toBe("local");
    expect(getLedgerTargetSourcePrefs(prefs, "remote:srv-a")).toEqual({
      sourceKeys: ["ok"],
      sourcesConfirmed: false,
    });
  });

  it("keeps source selection isolated per target", () => {
    const storage = createStorage();

    saveLedgerTargetSourcePrefs(
      "local",
      { sourceKeys: ["local-a"], sourcesConfirmed: true },
      storage,
    );
    saveLedgerTargetSourcePrefs(
      "remote:srv-a",
      { sourceKeys: ["remote-a"], sourcesConfirmed: true },
      storage,
    );
    saveLedgerLastTargetKey("remote:srv-a", storage);

    const prefs = loadLedgerDevicePrefs(storage);
    expect(prefs.lastTargetKey).toBe("remote:srv-a");
    expect(getLedgerTargetSourcePrefs(prefs, "local").sourceKeys).toEqual(["local-a"]);
    expect(getLedgerTargetSourcePrefs(prefs, "remote:srv-a").sourceKeys).toEqual(["remote-a"]);
    expect(getLedgerTargetSourcePrefs(prefs, "remote:other").sourcesConfirmed).toBe(false);
  });

  it("falls back to local when the restored target is offline or removed", () => {
    const targets = [
      { kind: "local" as const, key: "local" as const, label: "Local" },
      {
        kind: "remote" as const,
        key: "remote:online" as const,
        sourceServerId: "online",
        label: "Online",
        disabled: false,
      },
      {
        kind: "remote" as const,
        key: "remote:offline" as const,
        sourceServerId: "offline",
        label: "Offline",
        disabled: true,
      },
    ];

    expect(resolveSelectableTargetKey("remote:online", targets)).toBe("remote:online");
    expect(resolveSelectableTargetKey("remote:offline", targets)).toBe("local");
    expect(resolveSelectableTargetKey("remote:gone", targets)).toBe("local");
  });

  it("degrades silently when storage is unavailable", () => {
    expect(loadLedgerDevicePrefs(null)).toEqual({ lastTargetKey: "local", byTarget: {} });
    expect(() => saveLedgerLastTargetKey("remote:srv-a", null)).not.toThrow();
    expect(() =>
      saveLedgerTargetSourcePrefs("local", { sourcesConfirmed: true }, null),
    ).not.toThrow();
  });
});
