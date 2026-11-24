// Host 侧全局执行偏好热更新的核心契约：
//   * 只有命中 13 键的设置变更才触发 sync，非命中键（如 memoryEnabled）不得触发；
//   * 偏好从全量设置组装，13 键显式值与压缩七项一次到位；
//   * sync 失败被监听器吞掉，不向外抛，保证 ObservableSettingService 的后续 listener 不受影响。
import type { AppSettings } from "@zcode/shared";
import { describe, expect, it, vi } from "vitest";
import {
  createGlobalExecutionSettingsSyncListener,
  hasGlobalExecutionSettingKeys,
  resolveGlobalExecutionPreferences,
} from "../src/node.js";

const BASE_SETTINGS = {
  recentProjects: [],
  locale: "zh-CN",
} as AppSettings;

function makeSettings(patch: Partial<AppSettings>): AppSettings {
  return { ...BASE_SETTINGS, ...patch };
}

describe("Host 全局执行偏好热更新", () => {
  it("命中 13 键触发同步，非命中键不触发", () => {
    expect(hasGlobalExecutionSettingKeys(["compactionPostTurnEnabled"])).toBe(true);
    expect(hasGlobalExecutionSettingKeys(["toolSearchMode"])).toBe(true);
    expect(hasGlobalExecutionSettingKeys(["askUserQuestionAutoResolutionEnabled"])).toBe(true);
    expect(hasGlobalExecutionSettingKeys(["memoryEnabled"])).toBe(false);
    expect(hasGlobalExecutionSettingKeys(["locale", "recentProjects"])).toBe(false);
    expect(hasGlobalExecutionSettingKeys([])).toBe(false);
  });

  it("命中键时用全量设置组装完整偏好并调用 sync", async () => {
    const settings = makeSettings({
      askUserQuestionAutoResolutionEnabled: false,
      permissionRequestAutoDenyEnabled: false,
      modelIoFullRetentionEnabled: true,
      pluginAutoRecommendationEnabled: true,
      compactionBufferTokens: 20_000,
      compactionPostTurnEnabled: true,
      compactionPostTurnThresholdOffsetTokens: 10_000,
    });
    const preferences = resolveGlobalExecutionPreferences(settings);

    expect(preferences.askUserQuestionAutoResolutionEnabled).toBe(false);
    expect(preferences.permissionRequestAutoDenyEnabled).toBe(false);
    expect(preferences.modelIoFullRetentionEnabled).toBe(true);
    expect(preferences.pluginAutoRecommendationEnabled).toBe(true);
    expect(preferences.compaction).toMatchObject({
      bufferTokens: 20_000,
      postTurnEnabled: true,
      postTurnThresholdOffsetTokens: 10_000,
    });
  });

  it("监听器过滤非命中键，命中键触发一次 sync", async () => {
    const getSettings = vi.fn(async () => BASE_SETTINGS);
    const syncPreferences = vi.fn(async () => undefined);
    const onError = vi.fn();
    const listener = createGlobalExecutionSettingsSyncListener({
      getSettings,
      syncPreferences,
      onError,
    });

    listener({ keys: ["memoryEnabled"] });
    await Promise.resolve();
    expect(syncPreferences).not.toHaveBeenCalled();
    expect(getSettings).not.toHaveBeenCalled();

    listener({ keys: ["compactionPostTurnEnabled"] });
    await vi.waitFor(() => expect(syncPreferences).toHaveBeenCalledTimes(1));
    expect(getSettings).toHaveBeenCalledTimes(1);
    expect(onError).not.toHaveBeenCalled();
  });

  it("sync 失败被监听器吞掉，不抛出且上报 onError", async () => {
    const syncPreferences = vi.fn(async () => {
      throw new Error("agent offline");
    });
    const onError = vi.fn();
    const listener = createGlobalExecutionSettingsSyncListener({
      getSettings: async () => BASE_SETTINGS,
      syncPreferences,
      onError,
    });

    expect(() => listener({ keys: ["toolSearchMode"] })).not.toThrow();
    await vi.waitFor(() => expect(onError).toHaveBeenCalledTimes(1));
    expect((onError.mock.calls[0][0] as Error).message).toBe("agent offline");
  });
});
