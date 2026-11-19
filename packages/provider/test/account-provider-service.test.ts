import { afterEach, describe, expect, it, vi } from "vitest";
import {
  AccountProviderService,
  type AccountProviderResolveInput,
} from "../src/account-provider-service.js";
import type { ProviderSource } from "../src/sources.js";
import type { ProviderConfigSnapshot } from "../src/sources.js";
import { ProviderConfigMap, ProviderTemplateMap, ModelConfigRules } from "../src/config/index.js";

const HOUR_MS = 3_600_000;

function createBuiltinSnapshot(revision = "builtin-1"): ProviderConfigSnapshot {
  return {
    revision,
    zcodeBuiltinRevision: revision,
    personalRevision: "personal-1",
    zcodeBuiltinProviders: ProviderConfigMap.empty(),
    zcodeBuiltinProviderTemplates: ProviderTemplateMap.empty(),
    personalProviders: ProviderConfigMap.empty(),
    zcodeBuiltinModelRules: ModelConfigRules.empty(),
    personalModels: ModelConfigRules.empty(),
  };
}

function createConfigSource(
  snapshot = createBuiltinSnapshot(),
): ProviderSource<ProviderConfigSnapshot> {
  return {
    read: async () => snapshot,
    onDidChange: () => () => {},
  };
}

describe("AccountProviderService 排期到点自动刷新", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("pending 快照按 effectiveAt 排一次重查，到点后以 scheduled-effective 触发刷新", async () => {
    vi.useFakeTimers();
    const now = new Date("2026-11-19T12:00:00+08:00");
    vi.setSystemTime(now);
    const effectiveAt = Math.floor(now.getTime() / 1000) + 3600;

    const resolverInputs: AccountProviderResolveInput[] = [];
    const service = new AccountProviderService({
      configSource: createConfigSource(),
      resolve: async (input) => {
        resolverInputs.push(input);
        return {
          providers: ProviderConfigMap.empty(),
          states: {
            "account:zai-start-plan": {
              availability: "pending",
              entitled: false,
              effectiveAt,
            },
          },
        };
      },
    });

    await service.read();
    expect(resolverInputs).toHaveLength(1);

    // 到点前不提前重查。
    await vi.advanceTimersByTimeAsync(HOUR_MS - 1_000);
    expect(resolverInputs).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(2_000);
    expect(resolverInputs).toHaveLength(2);
    expect(resolverInputs[1]?.reasons).toContain("scheduled-effective");
  });

  it("快照不再包含 pending 时清除已排的定时器", async () => {
    vi.useFakeTimers();
    const now = new Date("2026-11-19T12:00:00+08:00");
    vi.setSystemTime(now);
    const effectiveAt = Math.floor(now.getTime() / 1000) + 3600;

    let pending = true;
    const resolverInputs: AccountProviderResolveInput[] = [];
    const service = new AccountProviderService({
      configSource: createConfigSource(),
      resolve: async (input) => {
        resolverInputs.push(input);
        return {
          providers: ProviderConfigMap.empty(),
          states: pending
            ? {
                "account:zai-start-plan": { availability: "pending", entitled: false, effectiveAt },
              }
            : {
                "account:zai-start-plan": {
                  availability: "available",
                  entitled: true,
                  effectiveAt,
                },
              },
        };
      },
    });

    await service.read();
    // 外部刷新把状态推进到 available，旧排期必须作废。
    pending = false;
    await service.refresh("manual");
    const callsAfterManual = resolverInputs.length;

    await vi.advanceTimersByTimeAsync(HOUR_MS + 5_000);
    expect(resolverInputs).toHaveLength(callsAfterManual);
  });

  it("到点刷新失败后按固定间隔重试，成功即停", async () => {
    vi.useFakeTimers();
    const now = new Date("2026-11-19T12:00:00+08:00");
    vi.setSystemTime(now);
    const effectiveAt = Math.floor(now.getTime() / 1000) + 3600;

    let attempts = 0;
    const service = new AccountProviderService({
      configSource: createConfigSource(),
      resolve: async (input) => {
        const isScheduled = input.reasons?.includes("scheduled-effective") === true;
        if (isScheduled) {
          attempts += 1;
          // 第一次到点刷新遇到网络失败；第二次成功并给出到点后的状态。
          if (attempts === 1) throw new Error("network down");
          return {
            providers: ProviderConfigMap.empty(),
            states: {
              "account:zai-start-plan": { availability: "available", entitled: true },
            },
          };
        }
        return {
          providers: ProviderConfigMap.empty(),
          states: {
            "account:zai-start-plan": { availability: "pending", entitled: false, effectiveAt },
          },
        };
      },
    });

    await service.read();
    await vi.advanceTimersByTimeAsync(HOUR_MS + 2_000);
    expect(attempts).toBe(1);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(attempts).toBe(2);

    // 成功后再无重试。
    await vi.advanceTimersByTimeAsync(HOUR_MS);
    expect(attempts).toBe(2);
  });

  it("到点刷新持续失败时重试次数有上限", async () => {
    vi.useFakeTimers();
    const now = new Date("2026-11-19T12:00:00+08:00");
    vi.setSystemTime(now);
    const effectiveAt = Math.floor(now.getTime() / 1000) + 3600;

    let attempts = 0;
    const service = new AccountProviderService({
      configSource: createConfigSource(),
      resolve: async (input) => {
        if (input.reasons?.includes("scheduled-effective")) {
          attempts += 1;
          throw new Error("network down");
        }
        return {
          providers: ProviderConfigMap.empty(),
          states: {
            "account:zai-start-plan": { availability: "pending", entitled: false, effectiveAt },
          },
        };
      },
    });

    await service.read();
    await vi.advanceTimersByTimeAsync(HOUR_MS + 10 * 60_000);
    expect(attempts).toBe(3);
    await vi.advanceTimersByTimeAsync(HOUR_MS);
    expect(attempts).toBe(3);
  });

  it("dispose 后不再触发到点刷新", async () => {
    vi.useFakeTimers();
    const now = new Date("2026-11-19T12:00:00+08:00");
    vi.setSystemTime(now);
    const effectiveAt = Math.floor(now.getTime() / 1000) + 3600;

    const resolverInputs: AccountProviderResolveInput[] = [];
    const service = new AccountProviderService({
      configSource: createConfigSource(),
      resolve: async (input) => {
        resolverInputs.push(input);
        return {
          providers: ProviderConfigMap.empty(),
          states: {
            "account:zai-start-plan": { availability: "pending", entitled: false, effectiveAt },
          },
        };
      },
    });

    await service.read();
    service.dispose();
    await vi.advanceTimersByTimeAsync(HOUR_MS + 5_000);
    expect(resolverInputs).toHaveLength(1);
  });
});
