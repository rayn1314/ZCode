// 下发比对契约：对象键按内容比较，同一份词表不产生补丁；远端缺失或内容不同才下发。
import { describe, expect, it } from "vitest";
import {
  DEFAULT_INTENT_CONTINUATION_PREFERENCES,
  resolveGlobalExecutionSettingsPatch,
  type AppSettings,
} from "@zcode/shared";
import { diffGlobalExecutionSettings } from "@/hooks/useGlobalExecutionSettingsFanout.js";

const preferences = { ...DEFAULT_INTENT_CONTINUATION_PREFERENCES };

function localSettings(): AppSettings {
  return { intentContinuation: preferences } as AppSettings;
}

/** 远端副本用同一份 patch 构造：除被测键外全部对齐，避免其它键产生噪声。 */
function alignedRemote(): AppSettings {
  return resolveGlobalExecutionSettingsPatch(localSettings()) as unknown as AppSettings;
}

describe("intent continuation fanout diff", () => {
  it("词表内容相同不产生补丁", () => {
    expect(diffGlobalExecutionSettings(localSettings(), alignedRemote())).toBeNull();
  });

  it("内容不同或远端缺失时产生补丁", () => {
    const remote = {
      ...alignedRemote(),
      intentContinuation: { ...preferences, enabled: false },
    };
    expect(diffGlobalExecutionSettings(localSettings(), remote)?.intentContinuation).toMatchObject({
      enabled: true,
    });

    const missing = { ...alignedRemote(), intentContinuation: undefined };
    expect(diffGlobalExecutionSettings(localSettings(), missing)?.intentContinuation).toBeDefined();
  });

  it("只改远端词表内容也能识别差异", () => {
    const remote = {
      ...alignedRemote(),
      intentContinuation: { ...preferences, planMarkers: ["别的"] },
    };
    expect(diffGlobalExecutionSettings(localSettings(), remote)?.intentContinuation).toMatchObject({
      planMarkers: preferences.planMarkers,
    });
  });
});
