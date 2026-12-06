// 编辑模型契约：草稿规整、即时校验、脏判断与默认值判断。
import { describe, expect, it } from "vitest";
import {
  DEFAULT_INTENT_CONTINUATION_PREFERENCES,
  INTENT_CONTINUATION_WORD_GROUP_MAX,
} from "@zcode/shared";
import {
  createIntentContinuationDraft,
  draftToIntentContinuationPreferences,
  hasIntentContinuationDraftErrors,
  isIntentContinuationDraftAtDefaults,
  isIntentContinuationDraftDirty,
  validateIntentContinuationDraft,
} from "@/settings/intentContinuationEditorModel.js";

describe("intent continuation editor model", () => {
  it("默认草稿合法且等于默认值", () => {
    const draft = createIntentContinuationDraft();
    expect(validateIntentContinuationDraft(draft)).toEqual({});
    expect(isIntentContinuationDraftAtDefaults(draft)).toBe(true);
    expect(isIntentContinuationDraftDirty(draft, undefined)).toBe(false);
  });

  it("草稿规整：按行拆、去首尾空格、丢空行、按首次出现去重", () => {
    const draft = createIntentContinuationDraft();
    const preferences = draftToIntentContinuationPreferences(
      { ...draft, planMarkers: " 现在 \n\n现在\n接下来  " },
      true,
    );
    expect(preferences.planMarkers).toEqual(["现在", "接下来"]);
    expect(preferences.enabled).toBe(true);
  });

  it("单词超长、单组超量、参数越界或为空都报错", () => {
    const draft = createIntentContinuationDraft();
    const longWord = validateIntentContinuationDraft({
      ...draft,
      planMarkers: "x".repeat(25),
    });
    expect(longWord.planMarkers?.key).toBe("settings.intentContinuationError.wordTooLong");

    const tooMany = validateIntentContinuationDraft({
      ...draft,
      probeVerbs: Array.from(
        { length: INTENT_CONTINUATION_WORD_GROUP_MAX + 1 },
        (_, i) => `w${i}`,
      ).join("\n"),
    });
    expect(tooMany.probeVerbs?.key).toBe("settings.intentContinuationError.tooManyWords");
    expect(tooMany.probeVerbs?.values?.count).toBe(INTENT_CONTINUATION_WORD_GROUP_MAX + 1);

    expect(validateIntentContinuationDraft({ ...draft, minToolCalls: "" }).minToolCalls?.key).toBe(
      "settings.intentContinuationError.numberRange",
    );
    expect(
      validateIntentContinuationDraft({ ...draft, maxContinuations: "9" }).maxContinuations?.key,
    ).toBe("settings.intentContinuationError.numberRange");
    expect(hasIntentContinuationDraftErrors(tooMany)).toBe(true);
  });

  it("改一个词即为脏，恢复默认后不再是脏", () => {
    const draft = createIntentContinuationDraft();
    const changed = { ...draft, planMarkers: `${draft.planMarkers}\n自定义` };
    expect(isIntentContinuationDraftDirty(changed, undefined)).toBe(true);
    expect(isIntentContinuationDraftAtDefaults(changed)).toBe(false);
    expect(
      isIntentContinuationDraftDirty(createIntentContinuationDraft(undefined), undefined),
    ).toBe(false);
  });

  it("开关状态不参与草稿脏判断", () => {
    const draft = createIntentContinuationDraft();
    expect(
      isIntentContinuationDraftDirty(draft, {
        ...DEFAULT_INTENT_CONTINUATION_PREFERENCES,
        enabled: false,
      }),
    ).toBe(false);
  });
});
