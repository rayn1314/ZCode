import {
  DEFAULT_INTENT_CONTINUATION_PREFERENCES,
  INTENT_CONTINUATION_TEXT_LENGTH_RANGE,
  INTENT_CONTINUATION_MAX_CONTINUATIONS_RANGE,
  INTENT_CONTINUATION_MIN_TOOL_CALLS_MAX,
  INTENT_CONTINUATION_WORD_GROUP_MAX,
  INTENT_CONTINUATION_WORD_MAX_LENGTH,
  formatIntentContinuationWordList,
  isSameIntentContinuationPreferences,
  parseIntentContinuationWordListDraft,
  resolveIntentContinuationPreferences,
  type IntentContinuationPreferences,
} from "@zcode/shared";

/** 编辑对话框的草稿：词表按 Textarea 原文保存，参数按输入框原文保存，保存时才规整。 */
export interface IntentContinuationDraft {
  planMarkers: string;
  probeVerbs: string;
  doneRoots: string;
  handoffMarkers: string;
  secondPerson: string;
  maxTextLength: string;
  minToolCalls: string;
  maxContinuations: string;
}

export type IntentContinuationDraftField = keyof IntentContinuationDraft;

export interface IntentContinuationDraftError {
  /** i18n 文案 key。 */
  key: string;
  values?: Record<string, number>;
}

export type IntentContinuationDraftErrors = Partial<
  Record<IntentContinuationDraftField, IntentContinuationDraftError>
>;

const WORD_GROUPS = [
  "planMarkers",
  "probeVerbs",
  "doneRoots",
  "handoffMarkers",
  "secondPerson",
] as const satisfies readonly IntentContinuationDraftField[];

const PARAM_RANGES = {
  maxTextLength: INTENT_CONTINUATION_TEXT_LENGTH_RANGE,
  minToolCalls: { min: 0, max: INTENT_CONTINUATION_MIN_TOOL_CALLS_MAX },
  maxContinuations: INTENT_CONTINUATION_MAX_CONTINUATIONS_RANGE,
} as const satisfies Record<
  "maxTextLength" | "minToolCalls" | "maxContinuations",
  { min: number; max: number }
>;

const ERROR_PREFIX = "settings.intentContinuationError";

export function createIntentContinuationDraft(value?: unknown): IntentContinuationDraft {
  const preferences = resolveIntentContinuationPreferences(value);
  return {
    planMarkers: formatIntentContinuationWordList(preferences.planMarkers),
    probeVerbs: formatIntentContinuationWordList(preferences.probeVerbs),
    doneRoots: formatIntentContinuationWordList(preferences.doneRoots),
    handoffMarkers: formatIntentContinuationWordList(preferences.handoffMarkers),
    secondPerson: formatIntentContinuationWordList(preferences.secondPerson),
    maxTextLength: String(preferences.maxTextLength),
    minToolCalls: String(preferences.minToolCalls),
    maxContinuations: String(preferences.maxContinuations),
  };
}

export function draftToIntentContinuationPreferences(
  draft: IntentContinuationDraft,
  enabled: boolean,
): IntentContinuationPreferences {
  return {
    enabled,
    planMarkers: parseIntentContinuationWordListDraft(draft.planMarkers),
    probeVerbs: parseIntentContinuationWordListDraft(draft.probeVerbs),
    doneRoots: parseIntentContinuationWordListDraft(draft.doneRoots),
    handoffMarkers: parseIntentContinuationWordListDraft(draft.handoffMarkers),
    secondPerson: parseIntentContinuationWordListDraft(draft.secondPerson),
    maxTextLength: Number(draft.maxTextLength),
    minToolCalls: Number(draft.minToolCalls),
    maxContinuations: Number(draft.maxContinuations),
  };
}

function parseInteger(input: string): number | undefined {
  const trimmed = input.trim();
  if (trimmed.length === 0) return undefined;
  if (!/^-?\d+$/.test(trimmed)) return undefined;
  return Number(trimmed);
}

/** 即时校验：词表逐词长度、单组去重后数量、三个参数范围；输入框为空也算参数不通过。 */
export function validateIntentContinuationDraft(
  draft: IntentContinuationDraft,
): IntentContinuationDraftErrors {
  const errors: IntentContinuationDraftErrors = {};
  for (const field of WORD_GROUPS) {
    const words = parseIntentContinuationWordListDraft(draft[field]);
    if (words.some((word) => word.length > INTENT_CONTINUATION_WORD_MAX_LENGTH)) {
      errors[field] = {
        key: `${ERROR_PREFIX}.wordTooLong`,
        values: { max: INTENT_CONTINUATION_WORD_MAX_LENGTH },
      };
    } else if (words.length > INTENT_CONTINUATION_WORD_GROUP_MAX) {
      errors[field] = {
        key: `${ERROR_PREFIX}.tooManyWords`,
        values: { max: INTENT_CONTINUATION_WORD_GROUP_MAX, count: words.length },
      };
    }
  }
  for (const field of ["maxTextLength", "minToolCalls", "maxContinuations"] as const) {
    const range = PARAM_RANGES[field];
    const value = parseInteger(draft[field]);
    if (value === undefined || value < range.min || value > range.max) {
      errors[field] = {
        key: `${ERROR_PREFIX}.numberRange`,
        values: { min: range.min, max: range.max },
      };
    }
  }
  return errors;
}

export function hasIntentContinuationDraftErrors(errors: IntentContinuationDraftErrors): boolean {
  return Object.keys(errors).length > 0;
}

export function isIntentContinuationDraftDirty(
  draft: IntentContinuationDraft,
  current: unknown,
): boolean {
  const preferences = resolveIntentContinuationPreferences(current);
  return !isSameIntentContinuationPreferences(
    draftToIntentContinuationPreferences(draft, preferences.enabled),
    preferences,
  );
}

export function isIntentContinuationDraftAtDefaults(draft: IntentContinuationDraft): boolean {
  return isSameIntentContinuationPreferences(
    DEFAULT_INTENT_CONTINUATION_PREFERENCES,
    draftToIntentContinuationPreferences(draft, DEFAULT_INTENT_CONTINUATION_PREFERENCES.enabled),
  );
}
