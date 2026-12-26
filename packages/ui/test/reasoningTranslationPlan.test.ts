import { beforeEach, describe, expect, it } from "vitest";
import {
  composeTranslatedParagraphs,
  MAX_REASONING_TRANSLATE_CHARS,
  planReasoningTranslation,
  shouldTranslateReasoningSegment,
  splitOversizedChunk,
} from "../src/v4/reasoningTranslation/segmentReasoningText.js";
import {
  buildReasoningTranslationCacheKey,
  readReasoningTranslation,
  resetReasoningTranslationCache,
  writeReasoningTranslation,
} from "../src/v4/reasoningTranslation/reasoningTranslationCache.js";

const ENGLISH_PARAGRAPH =
  "I need to check the repository layout first, then decide which module owns the session state.";
const CHINESE_PARAGRAPH =
  "我需要先看一下仓库的目录结构，再确认会话状态到底由哪个模块持有，避免重复实现一份状态。";

describe("shouldTranslateReasoningSegment", () => {
  it("目标中文时英文段落需要翻译，中文段落不需要", () => {
    expect(shouldTranslateReasoningSegment(ENGLISH_PARAGRAPH, "zh-Hans")).toBe(true);
    expect(shouldTranslateReasoningSegment(CHINESE_PARAGRAPH, "zh-Hans")).toBe(false);
  });

  it("太短的段落不发请求", () => {
    expect(shouldTranslateReasoningSegment("ok, checking.", "zh-Hans")).toBe(false);
  });

  it("只有代码与链接的段落不发请求", () => {
    const onlyCode =
      "```ts\nconst a = 1;\nconst b = 2;\n```\n`npm run build` https://example.com/very/long/path";
    expect(shouldTranslateReasoningSegment(onlyCode, "zh-Hans")).toBe(false);
  });

  it("目标非中文时只翻含中文的段落", () => {
    expect(shouldTranslateReasoningSegment(CHINESE_PARAGRAPH, "en-US")).toBe(true);
    expect(shouldTranslateReasoningSegment(ENGLISH_PARAGRAPH, "en-US")).toBe(false);
  });
});

describe("planReasoningTranslation", () => {
  it("流式期末尾未闭合段落只显示原文、不产出片段", () => {
    const text = `${ENGLISH_PARAGRAPH}\n\nOpen tail paragraph that is still stream`;
    const plan = planReasoningTranslation("", { targetLanguage: "zh-Hans", streaming: false });
    expect(plan.chunks).toHaveLength(0);

    const streamingPlan = planReasoningTranslation(text, {
      targetLanguage: "zh-Hans",
      streaming: true,
    });
    expect(streamingPlan.paragraphs).toHaveLength(2);
    expect(streamingPlan.paragraphs[1]?.open).toBe(true);
    expect(streamingPlan.chunks).toHaveLength(1);
    expect(streamingPlan.chunks[0]?.paragraphIndex).toBe(0);
  });

  it("流式结束后末尾段落进入翻译片段", () => {
    const text = `${ENGLISH_PARAGRAPH}\n\n${CHINESE_PARAGRAPH}`;
    const plan = planReasoningTranslation(text, {
      targetLanguage: "zh-Hans",
      streaming: false,
    });
    // 第二段是中文，目标也是中文，判定为不需要翻译。
    expect(plan.chunks).toHaveLength(1);
    expect(plan.paragraphs[1]?.translatable).toBe(false);
  });
});

describe("splitOversizedChunk", () => {
  it("超长段落按句末切分且不超过上限", () => {
    const sentence = "This sentence exists to grow the paragraph beyond the limit. ";
    const text = sentence.repeat(Math.ceil((MAX_REASONING_TRANSLATE_CHARS * 2) / sentence.length));
    const pieces = splitOversizedChunk(text);
    expect(pieces.length).toBeGreaterThan(1);
    for (const piece of pieces) {
      expect(piece.length).toBeLessThanOrEqual(MAX_REASONING_TRANSLATE_CHARS);
    }
    expect(pieces.join("")).toBe(text);
  });

  it("没有标点时硬切且不切断代理对", () => {
    const text = "a".repeat(MAX_REASONING_TRANSLATE_CHARS) + "😀" + "b".repeat(20);
    const pieces = splitOversizedChunk(text);
    expect(pieces.join("")).toBe(text);
    // 任何一段都不能以孤立的高位代理结束。
    for (const piece of pieces) {
      const last = piece.charCodeAt(piece.length - 1);
      expect(last >= 0xd800 && last <= 0xdbff).toBe(false);
    }
  });
});

describe("composeTranslatedParagraphs", () => {
  it("已译段落用译文，未译段落保留原文", () => {
    const text = `${ENGLISH_PARAGRAPH}\n\n${CHINESE_PARAGRAPH}`;
    const plan = planReasoningTranslation(text, {
      targetLanguage: "zh-Hans",
      streaming: false,
    });
    const translations = new Map([[plan.chunks[0]!.key, "先看仓库结构。"]]);
    expect(composeTranslatedParagraphs(plan, translations)).toBe(
      `先看仓库结构。\n\n${CHINESE_PARAGRAPH}`,
    );
  });

  it("段落有多个片段但缺一段时整段回退原文", () => {
    const long = "Sentence for length. ".repeat(400);
    const plan = planReasoningTranslation(long, {
      targetLanguage: "zh-Hans",
      streaming: false,
    });
    expect(plan.chunks.length).toBeGreaterThan(1);
    const partial = new Map([[plan.chunks[0]!.key, "第一段译文"]]);
    expect(composeTranslatedParagraphs(plan, partial)).toBe(long);
  });
});

describe("reasoningTranslationCache", () => {
  beforeEach(() => {
    resetReasoningTranslationCache();
  });

  it("键区分 provider、目标语言与原文", () => {
    const base = { provider: "microsoft", targetLanguage: "zh-Hans", text: "hello" };
    expect(buildReasoningTranslationCacheKey(base)).toBe(
      buildReasoningTranslationCacheKey({ ...base }),
    );
    expect(buildReasoningTranslationCacheKey(base)).not.toBe(
      buildReasoningTranslationCacheKey({ ...base, targetLanguage: "ja" }),
    );
    expect(buildReasoningTranslationCacheKey(base)).not.toBe(
      buildReasoningTranslationCacheKey({ ...base, provider: "google" }),
    );
    expect(buildReasoningTranslationCacheKey(base)).not.toBe(
      buildReasoningTranslationCacheKey({ ...base, text: "hello!" }),
    );
  });

  it("按会话分桶，不同会话互不可见", () => {
    writeReasoningTranslation("session-a", "key", "译文");
    expect(readReasoningTranslation("session-a", "key")).toBe("译文");
    expect(readReasoningTranslation("session-b", "key")).toBeUndefined();
  });
});
