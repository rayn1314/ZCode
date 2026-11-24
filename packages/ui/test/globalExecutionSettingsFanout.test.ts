// @vitest-environment jsdom
import { renderHook, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  GLOBAL_EXECUTION_SETTING_KEYS,
  resolveGlobalExecutionSettingsPatch,
  type AppSettings,
} from "@zcode/shared";
import type { IServiceAccessor } from "@zcode/services";

const localSettings: AppSettings = {
  recentProjects: [],
  locale: "zh-CN",
  askUserQuestionAutoResolutionEnabled: true,
  permissionRequestAutoDenyEnabled: true,
  modelIoFullRetentionEnabled: false,
  pluginAutoRecommendationEnabled: false,
  toolSearchMode: "local",
  nativeSearchEnhancementsEnabled: true,
  compactionBufferTokens: 13000,
  compactionMicrocompactEnabled: true,
  compactionMicrocompactKeepRecentToolResults: 7,
  compactionMicrocompactClearErrorResults: true,
  compactionPostTurnEnabled: true,
  compactionPostTurnThresholdOffsetTokens: 10000,
  compactionModelDownshiftEnabled: true,
} as AppSettings;

function makeRemoteServices(get: () => Promise<AppSettings>) {
  const update = vi
    .fn<(patch: Partial<AppSettings>) => Promise<void>>()
    .mockResolvedValue(undefined);
  const services = {
    settingService: { get: vi.fn(get), update },
  } as unknown as IServiceAccessor;
  return { services, update };
}

describe("diffGlobalExecutionSettings（纯函数契约）", () => {
  it("13 键完整覆盖且键集合与 shared 单一来源一致", () => {
    expect(GLOBAL_EXECUTION_SETTING_KEYS).toHaveLength(13);
    expect(new Set(GLOBAL_EXECUTION_SETTING_KEYS).size).toBe(13);
  });

  it("远端 13 键与权威补丁完全一致时不产出写入（D4 幂等）", async () => {
    const { diffGlobalExecutionSettings } =
      await import("@/hooks/useGlobalExecutionSettingsFanout.js");
    const remote = { ...localSettings, ...resolveGlobalExecutionSettingsPatch(localSettings) };
    expect(diffGlobalExecutionSettings(localSettings, remote)).toBeNull();
  });

  it("只产出真正不同的键，且值为 setting→setting 原样补丁", async () => {
    const { diffGlobalExecutionSettings } =
      await import("@/hooks/useGlobalExecutionSettingsFanout.js");
    const remote = {
      ...localSettings,
      ...resolveGlobalExecutionSettingsPatch(localSettings),
      // 两处落后：一个布尔、一个数字
      compactionPostTurnEnabled: false,
      compactionPostTurnThresholdOffsetTokens: 0,
    };
    expect(diffGlobalExecutionSettings(localSettings, remote)).toEqual({
      compactionPostTurnEnabled: true,
      compactionPostTurnThresholdOffsetTokens: 10000,
    });
  });

  it("远端缺键（undefined）视为差异，写一次完成对齐", async () => {
    const { diffGlobalExecutionSettings } =
      await import("@/hooks/useGlobalExecutionSettingsFanout.js");
    expect(
      diffGlobalExecutionSettings(localSettings, {
        recentProjects: [],
        locale: "zh-CN",
      } as AppSettings),
    ).toEqual(resolveGlobalExecutionSettingsPatch(localSettings));
  });
});

// ---- 以下用 mock 的 context / attachment 验证真实 hook 接线 ----

const state = {
  request: vi.fn<(id: string) => Promise<{ attachmentId: string }>>(),
  registered: undefined as IServiceAccessor | undefined,
  online: true,
  // 本机设置快照可替换，用来模拟「get 在途期间用户又改了设置」触发 effect 重跑。
  currentSettings: localSettings as AppSettings,
  // 平台是否提供 attachment 能力；false 模拟 Web/手机。
  platformAvailable: true,
  // 真实 store 的注册订阅：port 经 postMessage 晚到时靠它触发对齐。
  registrationListeners: new Set<() => void>(),
};

vi.mock("@/hooks/useWorkspaceServices.js", () => ({
  useBaseWorkspaceServices: () => ({}),
}));

vi.mock("@/hooks/useSettingService.js", () => ({
  useSettings: () => ({ settings: state.currentSettings, loading: false, error: null }),
}));

vi.mock("@/hooks/usePlatform.js", () => ({
  useOptionalPlatform: () =>
    state.platformAvailable ? { requestSourceSettingsAttachment: state.request } : null,
}));

vi.mock("@/hooks/useSourceServerStatuses.js", () => ({
  useRemoteDevicePresentationInputs: () =>
    state.online
      ? new Map([["server-a", { state: "online" }]])
      : new Map([["server-a", { state: "offline" }]]),
}));

vi.mock("@/store/sourceSettingsServiceStore.js", () => ({
  ensureSourceSettingsServices: vi.fn(
    async (id: string, request: (id: string) => Promise<{ attachmentId: string }>) => {
      await request(id);
    },
  ),
  getSourceSettingsServices: vi.fn((_id: string) => state.registered),
  subscribeSourceSettingsServices: vi.fn((listener: () => void) => {
    state.registrationListeners.add(listener);
    return () => state.registrationListeners.delete(listener);
  }),
}));

vi.mock("@/logger.js", () => ({
  logger: { warn: vi.fn() },
}));

describe("useGlobalExecutionSettingsFanout（hook 接线冒烟）", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    state.registered = undefined;
    state.online = true;
    state.platformAvailable = true;
    state.currentSettings = localSettings;
    state.registrationListeners.clear();
    state.request.mockResolvedValue({ attachmentId: "att-1" });
  });

  it("get 在途期间本机又改设置 → 新变更不丢失（P1 回归）", async () => {
    // 第一次 get 阻塞，期间本机设置变化触发 effect 重跑、追加串行任务。
    // patch 是全量 13 键，最后执行的任务读最新值一次写全，不应被在途的旧任务吞掉。
    const remoteCurrent = {
      ...localSettings,
      ...resolveGlobalExecutionSettingsPatch(localSettings),
    };
    let releaseGet: (() => void) | undefined;
    const firstGetGate = new Promise<void>((resolve) => {
      releaseGet = resolve;
    });
    let getCount = 0;
    const { services, update } = makeRemoteServices(async () => {
      getCount += 1;
      if (getCount === 1) await firstGetGate;
      return remoteCurrent;
    });
    state.registered = services;
    const { useGlobalExecutionSettingsFanout } =
      await import("@/hooks/useGlobalExecutionSettingsFanout.js");
    const hook = renderHook(() => useGlobalExecutionSettingsFanout());
    await waitFor(() => expect(services.settingService.get).toHaveBeenCalledTimes(1));

    // 本机改为「轮末压缩关闭」；effect 因 settings 引用变化重跑，第二个任务排队等第一个完成。
    const changed: AppSettings = { ...localSettings, compactionPostTurnEnabled: false };
    state.currentSettings = changed;
    hook.rerender();
    releaseGet?.();

    // 串行链最终写入的值必须包含第二次变更（全量 patch 一次写全），不丢失。
    await waitFor(() => expect(update).toHaveBeenCalled());
    expect(update).toHaveBeenCalledWith(
      expect.objectContaining({ compactionPostTurnEnabled: false }),
    );
    expect(services.settingService.get).toHaveBeenCalledTimes(2);
    hook.unmount();
  });

  it("远端补丁键相同 → 不调用 update", async () => {
    const remoteCurrent = {
      ...localSettings,
      ...resolveGlobalExecutionSettingsPatch(localSettings),
    };
    const { services, update } = makeRemoteServices(async () => remoteCurrent);
    state.registered = services;
    const { useGlobalExecutionSettingsFanout } =
      await import("@/hooks/useGlobalExecutionSettingsFanout.js");
    const hook = renderHook(() => useGlobalExecutionSettingsFanout());
    await waitFor(() => expect(services.settingService.get).toHaveBeenCalled());
    expect(update).not.toHaveBeenCalled();
    hook.unmount();
  });

  it("有差异 → update 只带差异键", async () => {
    const remoteCurrent = {
      ...localSettings,
      ...resolveGlobalExecutionSettingsPatch(localSettings),
      compactionPostTurnEnabled: false,
    };
    const { services, update } = makeRemoteServices(async () => remoteCurrent);
    state.registered = services;
    const { useGlobalExecutionSettingsFanout } =
      await import("@/hooks/useGlobalExecutionSettingsFanout.js");
    const hook = renderHook(() => useGlobalExecutionSettingsFanout());
    await waitFor(() => expect(update).toHaveBeenCalledWith({ compactionPostTurnEnabled: true }));
    hook.unmount();
  });

  it("远端 get 失败 → 不抛、不写", async () => {
    const { services, update } = makeRemoteServices(async () => {
      throw new Error("boom");
    });
    state.registered = services;
    const { useGlobalExecutionSettingsFanout } =
      await import("@/hooks/useGlobalExecutionSettingsFanout.js");
    const hook = renderHook(() => useGlobalExecutionSettingsFanout());
    await waitFor(() => expect(services.settingService.get).toHaveBeenCalled());
    expect(update).not.toHaveBeenCalled();
    hook.unmount();
  });

  it("设备在线但 attachment 未注册 → 申请连接，service port 跨进程晚到后靠注册事件下发", async () => {
    const { services, update } = makeRemoteServices(async () => localSettings);
    state.registered = undefined;
    // 申请回包先到，注册晚于回包（真实 postMessage 时序）：此时绝不能靠 microtask 轮询。
    state.request.mockResolvedValue({ attachmentId: "att-1" });
    const { useGlobalExecutionSettingsFanout } =
      await import("@/hooks/useGlobalExecutionSettingsFanout.js");
    const hook = renderHook(() => useGlobalExecutionSettingsFanout());
    await waitFor(() => expect(state.request).toHaveBeenCalledWith("server-a"));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(services.settingService.get).not.toHaveBeenCalled();

    // 模拟 service port 到达并完成注册：emit 后必须对齐。
    state.registered = services;
    for (const listener of state.registrationListeners) listener();
    await waitFor(() => expect(services.settingService.get).toHaveBeenCalled());
    expect(update).not.toHaveBeenCalled(); // 远端与权威一致时不写
    hook.unmount();
  });

  it("设备离线 → 跳过，不读不写", async () => {
    state.online = false;
    const { services, update } = makeRemoteServices(async () => localSettings);
    state.registered = services;
    const { useGlobalExecutionSettingsFanout } =
      await import("@/hooks/useGlobalExecutionSettingsFanout.js");
    const hook = renderHook(() => useGlobalExecutionSettingsFanout());
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(services.settingService.get).not.toHaveBeenCalled();
    expect(update).not.toHaveBeenCalled();
    hook.unmount();
  });

  it("attachment 申请能力不存在（Web/手机）→ 零请求", async () => {
    const { useGlobalExecutionSettingsFanout } =
      await import("@/hooks/useGlobalExecutionSettingsFanout.js");
    state.platformAvailable = false;
    const hook = renderHook(() => useGlobalExecutionSettingsFanout());
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(state.request).not.toHaveBeenCalled();
    hook.unmount();
  });
});
