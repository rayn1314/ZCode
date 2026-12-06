// 全局执行偏好（14 键）的 shared 层契约：
//   * 键集合是 setting→setting 原样复制的唯一来源，Host 订阅与跨设备下发都读它；
//   * 安全余量 null/undefined 必须原样保留为 null，不能被协议层默认 13000 改写（「自动」语义）；
//   * 布尔缺省补齐产品默认，枚举/数字原值透传。
import assert from "node:assert/strict";
import { test } from "vitest";
import { appSettingsPatchSchema, appSettingsSchema } from "../src/validationAppSettings.js";
import {
  GLOBAL_EXECUTION_SETTING_KEYS,
  isGlobalExecutionSettingKey,
  resolveGlobalExecutionSettingsPatch,
} from "../src/app-runtime-preferences.js";
import { DEFAULT_INTENT_CONTINUATION_PREFERENCES } from "../src/intent-continuation-preferences.js";

test("全局执行偏好恰好 14 键，且全部是 AppSettings 合法字段", () => {
  assert.equal(GLOBAL_EXECUTION_SETTING_KEYS.length, 14);
  assert.equal(new Set(GLOBAL_EXECUTION_SETTING_KEYS).size, 14);
  for (const key of GLOBAL_EXECUTION_SETTING_KEYS) {
    assert.equal(isGlobalExecutionSettingKey(key), true, `${key} 应被识别`);
    assert.equal(key in appSettingsPatchSchema.shape, true, `${key} 必须是 AppSettings 字段`);
  }
  assert.equal(isGlobalExecutionSettingKey("memoryEnabled"), false);
  assert.equal(isGlobalExecutionSettingKey("theme"), false);
});

test("默认设置下发 14 个显式值，余量保持 null（不改写为 13000）", () => {
  const patch = resolveGlobalExecutionSettingsPatch(appSettingsSchema.parse({}));
  assert.equal(Object.keys(patch).length, 14);
  assert.equal(patch.compactionBufferTokens, null);
  assert.equal(patch.askUserQuestionAutoResolutionEnabled, true);
  assert.equal(patch.permissionRequestAutoDenyEnabled, true);
  assert.equal(patch.modelIoFullRetentionEnabled, false);
  assert.equal(patch.pluginAutoRecommendationEnabled, false);
  assert.equal(patch.toolSearchMode, "off");
  assert.equal(patch.nativeSearchEnhancementsEnabled, true);
  assert.equal(patch.compactionMicrocompactEnabled, false);
  assert.equal(patch.compactionMicrocompactKeepRecentToolResults, 5);
  assert.equal(patch.compactionMicrocompactClearErrorResults, false);
  assert.equal(patch.compactionPostTurnEnabled, false);
  assert.equal(patch.compactionPostTurnThresholdOffsetTokens, 0);
  assert.equal(patch.compactionModelDownshiftEnabled, false);
  // 光说不做自动继续：缺失时按默认开启与默认词表下发。
  assert.deepEqual(patch.intentContinuation, DEFAULT_INTENT_CONTINUATION_PREFERENCES);
});

test("已表达的值原样透传（含显式余量与提前量）", () => {
  const patch = resolveGlobalExecutionSettingsPatch(
    appSettingsSchema.parse({
      compactionBufferTokens: 20_000,
      compactionPostTurnEnabled: true,
      compactionPostTurnThresholdOffsetTokens: 10_000,
      compactionMicrocompactEnabled: true,
      compactionMicrocompactKeepRecentToolResults: 12,
      compactionMicrocompactClearErrorResults: true,
      compactionModelDownshiftEnabled: true,
      toolSearchMode: "auto",
      nativeSearchEnhancementsEnabled: false,
      askUserQuestionAutoResolutionEnabled: false,
      permissionRequestAutoDenyEnabled: false,
      modelIoFullRetentionEnabled: true,
      pluginAutoRecommendationEnabled: true,
    }),
  );
  assert.equal(patch.compactionBufferTokens, 20_000);
  assert.equal(patch.compactionPostTurnThresholdOffsetTokens, 10_000);
  assert.equal(patch.compactionMicrocompactKeepRecentToolResults, 12);
  assert.equal(patch.toolSearchMode, "auto");
  assert.equal(patch.nativeSearchEnhancementsEnabled, false);
  assert.equal(patch.askUserQuestionAutoResolutionEnabled, false);
  assert.equal(patch.modelIoFullRetentionEnabled, true);
  assert.equal(patch.pluginAutoRecommendationEnabled, true);
});
