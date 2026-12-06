import { z } from "zod";

/**
 * 光说不做自动继续的判断偏好：设置 schema、下发比对、协议应答与 core 判定都从这一份取默认值。
 * 叶子模块，只依赖 zod，不反向引用 zcode-protocol，避免循环依赖。
 */

export const INTENT_CONTINUATION_WORD_GROUP_KEYS = [
  "planMarkers",
  "probeVerbs",
  "doneRoots",
  "handoffMarkers",
  "secondPerson",
] as const;
export type IntentContinuationWordGroupKey = (typeof INTENT_CONTINUATION_WORD_GROUP_KEYS)[number];

export const INTENT_CONTINUATION_WORD_GROUP_MAX = 64;
export const INTENT_CONTINUATION_WORD_MAX_LENGTH = 24;
export const INTENT_CONTINUATION_TEXT_LENGTH_RANGE = { min: 50, max: 2000 } as const;
export const INTENT_CONTINUATION_MIN_TOOL_CALLS_MAX = 20;
export const INTENT_CONTINUATION_MAX_CONTINUATIONS_RANGE = { min: 1, max: 3 } as const;
export const INTENT_CONTINUATION_CORE_HARD_LIMIT = 3;

export const DEFAULT_INTENT_CONTINUATION_PREFERENCES = {
  enabled: true,
  planMarkers: ["现在", "接下来", "下一步", "随后", "先", "让我", "我先", "直接"],
  probeVerbs: [
    "打包",
    "构建",
    "重启",
    "重写",
    "执行",
    "运行",
    "跑",
    "测试",
    "验证",
    "检查",
    "确认",
    "查看",
    "看看",
    "看下",
    "读",
    "查",
    "修改",
    "改成",
    "修复",
    "实现",
    "安装",
    "提交",
    "推送",
    "截图",
    "抓取",
    "换成",
    "调整",
    "对比",
    "核对",
  ],
  doneRoots: [
    "完成",
    "同步",
    "提交",
    "推送",
    "恢复",
    "修复",
    "修好",
    "改好",
    "处理",
    "落库",
    "合并",
    "创建",
    "生成",
    "启动",
    "停止",
    "关闭",
    "安装",
    "重启",
    "验证",
    "确认",
    "检查",
    "测试",
    "更新",
    "上传",
    "添加",
    "删除",
    "拉取",
    "建好",
    "做完",
    "搞定",
  ],
  handoffMarkers: [
    "建议",
    "推荐",
    "要不要",
    "是否需要",
    "需要我",
    "取决于",
    "你决定",
    "你说一声",
    "说一声",
    "说一句",
    "告诉我",
    "跟我说",
    "你可以",
    "由你",
    "等你",
    "待你",
    "我倾向",
  ],
  secondPerson: ["你", "您"],
  maxTextLength: 300,
  minToolCalls: 3,
  maxContinuations: 1,
} satisfies IntentContinuationPreferences;

const wordListSchema = z
  .array(z.string().trim().min(1).max(INTENT_CONTINUATION_WORD_MAX_LENGTH))
  .max(INTENT_CONTINUATION_WORD_GROUP_MAX);

export const intentContinuationPreferencesSchema = z.object({
  enabled: z.boolean(),
  planMarkers: wordListSchema,
  probeVerbs: wordListSchema,
  doneRoots: wordListSchema,
  handoffMarkers: wordListSchema,
  secondPerson: wordListSchema,
  maxTextLength: z
    .number()
    .int()
    .min(INTENT_CONTINUATION_TEXT_LENGTH_RANGE.min)
    .max(INTENT_CONTINUATION_TEXT_LENGTH_RANGE.max),
  minToolCalls: z.number().int().min(0).max(INTENT_CONTINUATION_MIN_TOOL_CALLS_MAX),
  maxContinuations: z
    .number()
    .int()
    .min(INTENT_CONTINUATION_MAX_CONTINUATIONS_RANGE.min)
    .max(INTENT_CONTINUATION_MAX_CONTINUATIONS_RANGE.max),
});

export type IntentContinuationPreferences = z.infer<typeof intentContinuationPreferencesSchema>;

function pickValid<T>(schema: z.ZodType<T>, value: unknown, fallback: T): T {
  const parsed = schema.safeParse(value);
  return parsed.success ? parsed.data : fallback;
}

/**
 * 读取时逐字段回落：某一组不合法只让这一组回默认，开关与其它组不受影响。
 * 整个值不是对象时才整项回默认。
 */
export function resolveIntentContinuationPreferences(
  value: unknown,
): IntentContinuationPreferences {
  const fallback = DEFAULT_INTENT_CONTINUATION_PREFERENCES;
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return { ...fallback };
  }
  const raw = value as Record<string, unknown>;
  return {
    enabled: pickValid(z.boolean(), raw.enabled, fallback.enabled),
    planMarkers: pickValid(wordListSchema, raw.planMarkers, [...fallback.planMarkers]),
    probeVerbs: pickValid(wordListSchema, raw.probeVerbs, [...fallback.probeVerbs]),
    doneRoots: pickValid(wordListSchema, raw.doneRoots, [...fallback.doneRoots]),
    handoffMarkers: pickValid(wordListSchema, raw.handoffMarkers, [...fallback.handoffMarkers]),
    secondPerson: pickValid(wordListSchema, raw.secondPerson, [...fallback.secondPerson]),
    maxTextLength: pickValid(
      intentContinuationPreferencesSchema.shape.maxTextLength,
      raw.maxTextLength,
      fallback.maxTextLength,
    ),
    minToolCalls: pickValid(
      intentContinuationPreferencesSchema.shape.minToolCalls,
      raw.minToolCalls,
      fallback.minToolCalls,
    ),
    maxContinuations: pickValid(
      intentContinuationPreferencesSchema.shape.maxContinuations,
      raw.maxContinuations,
      fallback.maxContinuations,
    ),
  };
}

/** 编辑框文本 → 词表：按行拆分、去首尾空格、丢弃空行、按首次出现去重。 */
export function parseIntentContinuationWordListDraft(input: string): string[] {
  const result: string[] = [];
  const seen = new Set<string>();
  for (const line of input.split(/\r?\n/)) {
    const word = line.trim();
    if (!word || seen.has(word)) continue;
    seen.add(word);
    result.push(word);
  }
  return result;
}

export function formatIntentContinuationWordList(words: readonly string[]): string {
  return words.join("\n");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * 下发比对专用：对象按内容比较，避免 Object.is 让同一份词表永远判「有差异」。
 * 只有两边都是对象时才走内容比较；远端缺失该键时按「需要下发」处理。
 */
export function isSameIntentContinuationPreferences(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (!isRecord(a) || !isRecord(b)) return false;
  const keys = [
    "enabled",
    ...INTENT_CONTINUATION_WORD_GROUP_KEYS,
    "maxTextLength",
    "minToolCalls",
    "maxContinuations",
  ] as const;
  return keys.every((key) => {
    const left = a[key];
    const right = b[key];
    if (Array.isArray(left) && Array.isArray(right)) {
      return left.length === right.length && left.every((word, i) => Object.is(word, right[i]));
    }
    return Object.is(left, right);
  });
}
