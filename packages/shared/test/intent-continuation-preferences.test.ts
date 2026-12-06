// 光说不做自动继续的偏好契约：默认值只在 shared 定义一次；读取逐字段回落；
// 写入整份校验；下发比对按内容比较；协议缺字段补默认（旧 Host 兼容）。
import assert from "node:assert/strict";
import { test } from "vitest";
import {
  DEFAULT_INTENT_CONTINUATION_PREFERENCES,
  INTENT_CONTINUATION_WORD_GROUP_MAX,
  formatIntentContinuationWordList,
  intentContinuationPreferencesSchema,
  isSameIntentContinuationPreferences,
  parseIntentContinuationWordListDraft,
  resolveIntentContinuationPreferences,
} from "../src/intent-continuation-preferences.js";
import { appSettingsPatchSchema, appSettingsSchema } from "../src/validationAppSettings.js";
import { zcodeSessionRuntimePreferencesResultSchema } from "../src/zcode-protocol/index.js";

test("默认值是开启加五组中文词表，三个参数落在规定范围", () => {
  const parsed = intentContinuationPreferencesSchema.parse(DEFAULT_INTENT_CONTINUATION_PREFERENCES);
  assert.equal(parsed.enabled, true);
  assert.equal(parsed.planMarkers.length > 0, true);
  assert.equal(parsed.probeVerbs.length > 0, true);
  assert.equal(parsed.doneRoots.length > 0, true);
  assert.equal(parsed.handoffMarkers.length > 0, true);
  assert.equal(parsed.secondPerson.length > 0, true);
  assert.equal(parsed.maxTextLength, 300);
  assert.equal(parsed.minToolCalls, 3);
  assert.equal(parsed.maxContinuations, 1);
});

test("读取逐字段回落：一组不合法只让这一组回默认", () => {
  const resolved = resolveIntentContinuationPreferences({
    enabled: false,
    planMarkers: ["自定义"],
    probeVerbs: ["x".repeat(25)],
    maxTextLength: 9999,
    minToolCalls: 7,
  });
  assert.equal(resolved.enabled, false);
  assert.deepEqual(resolved.planMarkers, ["自定义"]);
  assert.deepEqual(resolved.probeVerbs, DEFAULT_INTENT_CONTINUATION_PREFERENCES.probeVerbs);
  assert.equal(resolved.maxTextLength, 300);
  assert.equal(resolved.minToolCalls, 7);
  assert.equal(resolved.maxContinuations, 1);
});

test("整个值不是对象时整项回默认", () => {
  for (const value of [null, 42, "x", []]) {
    assert.deepEqual(
      resolveIntentContinuationPreferences(value),
      DEFAULT_INTENT_CONTINUATION_PREFERENCES,
    );
  }
});

test("写入整份校验：单词长度、词组数量与三个参数范围", () => {
  const base = DEFAULT_INTENT_CONTINUATION_PREFERENCES;
  assert.equal(
    intentContinuationPreferencesSchema.safeParse({ ...base, planMarkers: ["a".repeat(25)] })
      .success,
    false,
  );
  assert.equal(
    intentContinuationPreferencesSchema.safeParse({
      ...base,
      planMarkers: Array.from(
        { length: INTENT_CONTINUATION_WORD_GROUP_MAX + 1 },
        (_, i) => `w${i}`,
      ),
    }).success,
    false,
  );
  assert.equal(
    intentContinuationPreferencesSchema.safeParse({ ...base, maxTextLength: 49 }).success,
    false,
  );
  assert.equal(
    intentContinuationPreferencesSchema.safeParse({ ...base, maxTextLength: 2001 }).success,
    false,
  );
  assert.equal(
    intentContinuationPreferencesSchema.safeParse({ ...base, minToolCalls: 21 }).success,
    false,
  );
  assert.equal(
    intentContinuationPreferencesSchema.safeParse({ ...base, maxContinuations: 4 }).success,
    false,
  );
});

test("拆行去重：去首尾空格、丢空行、按首次出现去重", () => {
  assert.deepEqual(parseIntentContinuationWordListDraft(" 现在 \n\n接下来\n现在\n  下一步  "), [
    "现在",
    "接下来",
    "下一步",
  ]);
  assert.equal(formatIntentContinuationWordList(["现在", "接下来"]), "现在\n接下来");
});

test("下发比对按内容比较；远端缺失该键视为需要下发", () => {
  const value = { ...DEFAULT_INTENT_CONTINUATION_PREFERENCES };
  const copy = {
    ...value,
    planMarkers: [...value.planMarkers],
    probeVerbs: [...value.probeVerbs],
    doneRoots: [...value.doneRoots],
    handoffMarkers: [...value.handoffMarkers],
    secondPerson: [...value.secondPerson],
  };
  assert.equal(isSameIntentContinuationPreferences(value, copy), true);
  assert.equal(isSameIntentContinuationPreferences(value, undefined), false);
  assert.equal(isSameIntentContinuationPreferences(value, { ...copy, enabled: false }), false);
  assert.equal(
    isSameIntentContinuationPreferences(value, { ...copy, planMarkers: ["别的"] }),
    false,
  );
});

test("两处设置 schema 都认识这个键，非法值读时整项回落", () => {
  const parsed = appSettingsSchema.parse({
    intentContinuation: { ...DEFAULT_INTENT_CONTINUATION_PREFERENCES, enabled: false },
  });
  assert.equal(parsed.intentContinuation?.enabled, false);
  const patched = appSettingsPatchSchema.parse({
    intentContinuation: DEFAULT_INTENT_CONTINUATION_PREFERENCES,
  });
  assert.deepEqual(patched.intentContinuation, DEFAULT_INTENT_CONTINUATION_PREFERENCES);
  const bad = appSettingsSchema.parse({ intentContinuation: "not-an-object" });
  assert.equal(bad.intentContinuation, undefined);
});

test("协议偏好缺字段时补上默认开启与默认词表", () => {
  const parsed = zcodeSessionRuntimePreferencesResultSchema.parse({
    additionalDirectories: [],
    nativeSearchEnhancementsEnabled: true,
    memoryEnabled: true,
    askUserQuestionAutoResolutionEnabled: true,
  });
  assert.deepEqual(parsed.intentContinuation, DEFAULT_INTENT_CONTINUATION_PREFERENCES);
});
