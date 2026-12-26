/**
 * 思考文本的分段与"是否需要翻译"判定（规格：packages/ui/spec/reasoning-translation.md §3）。
 *
 * 全是纯函数：这里不允许有网络、模型或设置读取，判错的代价只能是"多翻一次"或"这段不翻"。
 * 分段单位是段落而不是句子——思考流里的句子经常被截断，句子级切分会翻出语法破碎的结果。
 */

/** 单次请求上限（UTF-16 code unit）；与服务端 maxTextChars 对齐。 */
export const MAX_REASONING_TRANSLATE_CHARS = 3000;

/** 低于这个有效字符数不翻：太短没有收益，多半是标识符或半句话。 */
const MIN_TRANSLATABLE_CHARS = 40;

/** CJK 占比阈值：目标中文时高于它视为"已经是中文"。 */
const CJK_ALREADY_TARGET_RATIO = 0.3;

/** 非中文目标时，低于这个 CJK 占比视为"原文没有中文"。 */
const CJK_PRESENT_RATIO = 0.05;

/**
 * 拉丁系目标语言前缀：只用于"原文看起来已经是目标语言就跳过"的优化。
 * 缺项只会让判断落到"照翻"，不会漏翻；所以这张表不需要覆盖全部语言。
 */
const LATIN_SCRIPT_TARGET_PREFIXES = new Set([
  "en",
  "es",
  "fr",
  "de",
  "pt",
  "it",
  "nl",
  "sv",
  "no",
  "da",
  "fi",
  "pl",
  "cs",
  "tr",
  "id",
  "ms",
  "vi",
  "ro",
  "hu",
]);

const FENCED_CODE_BLOCK_RE = /```[\s\S]*?```/g;
const INLINE_CODE_RE = /`[^`\n]*`/g;
const URL_RE = /\b(?:https?|wss?):\/\/\S+/gi;
const WINDOWS_PATH_RE = /\b[A-Za-z]:\\[^\s]*/g;
const POSIX_PATH_RE = /(?:^|\s)\/(?:[\w.-]+\/)+[\w.-]*/g;

const CJK_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/gu;
const LATIN_LETTER_RE = /\p{Script=Latin}/gu;

/** 去掉不该送去翻译的内容：代码块、行内代码、URL、绝对路径。 */
export function stripNonTranslatable(text: string): string {
  return text
    .replace(FENCED_CODE_BLOCK_RE, " ")
    .replace(INLINE_CODE_RE, " ")
    .replace(URL_RE, " ")
    .replace(WINDOWS_PATH_RE, " ")
    .replace(POSIX_PATH_RE, " ");
}

function countMatches(text: string, pattern: RegExp): number {
  // 全局正则带 g 时 lastIndex 会残留，这里每次新建匹配序列，避免跨调用串味。
  const matches = text.match(new RegExp(pattern.source, pattern.flags)) ?? [];
  return matches.length;
}

/** 判定一段文本是否需要翻译。targetLanguage 为端点 tag（如 zh-Hans / en-US / ja-JP）。 */
export function shouldTranslateReasoningSegment(text: string, targetLanguage: string): boolean {
  const effective = stripNonTranslatable(text).replace(/\s+/gu, "");
  if (effective.length < MIN_TRANSLATABLE_CHARS) return false;
  const target = targetLanguage.trim().toLowerCase();
  if (!target) return false;

  const cjkRatio = countMatches(effective, CJK_RE) / effective.length;
  if (target.startsWith("zh")) {
    // 目标中文：已经基本是中文就不再发请求。
    return cjkRatio < CJK_ALREADY_TARGET_RATIO;
  }
  // 目标非中文：原文完全不含 CJK 时，只有"目标本身是拉丁系"才判定为已是目标语言。
  if (cjkRatio >= CJK_PRESENT_RATIO) return true;
  const latinRatio = countMatches(effective, LATIN_LETTER_RE) / effective.length;
  if (latinRatio < 0.9) return true;
  const prefix = target.split("-")[0] ?? target;
  return !LATIN_SCRIPT_TARGET_PREFIXES.has(prefix);
}

/** 一个原文段落。`open` 表示流式期还没闭合，必须先显示原文、暂不提交翻译。 */
export interface ReasoningParagraph {
  index: number;
  text: string;
  translatable: boolean;
  open: boolean;
}

/** 一个可提交的翻译片段：超长段落会拆成多个 chunk，拼装时按段落顺序合并。 */
export interface ReasoningTranslationChunk {
  /** 稳定键：同一段原文在多次渲染里保持不变，用作缓存与请求身份。 */
  key: string;
  paragraphIndex: number;
  chunkIndex: number;
  text: string;
}

export interface ReasoningTranslationPlan {
  paragraphs: ReasoningParagraph[];
  chunks: ReasoningTranslationChunk[];
}

/**
 * 把思考正文切成段落与翻译片段。
 *
 * - 段内空行（`\n{2,}`）是段落边界；
 * - 流式期最后一段视为未闭合（`open`），只显示原文；
 * - 段落超过上限时按换行/句末标点再切，硬切兜底且不切断代理对。
 */
export function planReasoningTranslation(
  text: string,
  options: { targetLanguage: string; streaming: boolean },
): ReasoningTranslationPlan {
  const rawParagraphs = text.split(/\n{2,}/u);
  const paragraphs: ReasoningParagraph[] = [];
  const chunks: ReasoningTranslationChunk[] = [];

  rawParagraphs.forEach((raw, index) => {
    const isLast = index === rawParagraphs.length - 1;
    const open = options.streaming && isLast;
    const translatable = shouldTranslateReasoningSegment(raw, options.targetLanguage);
    paragraphs.push({ index, text: raw, translatable, open });
    if (!translatable || open) return;
    splitOversizedChunk(raw).forEach((piece, chunkIndex) => {
      chunks.push({
        key: `${index}:${chunkIndex}`,
        paragraphIndex: index,
        chunkIndex,
        text: piece,
      });
    });
  });

  return { paragraphs, chunks };
}

/** 超长段落按换行 → 句末标点 → 硬切三级降级切分。 */
export function splitOversizedChunk(text: string): string[] {
  if (text.length <= MAX_REASONING_TRANSLATE_CHARS) return [text];
  const pieces: string[] = [];
  let rest = text;
  while (rest.length > MAX_REASONING_TRANSLATE_CHARS) {
    const window = rest.slice(0, MAX_REASONING_TRANSLATE_CHARS);
    const cut = lastSentenceBoundary(window);
    const head = rest.slice(0, cut);
    pieces.push(head);
    rest = rest.slice(cut);
  }
  if (rest.length > 0) pieces.push(rest);
  return pieces;
}

function lastSentenceBoundary(window: string): number {
  const candidates = ["\n", "。", "！", "？", ". ", "! ", "? ", "; ", "；"];
  let best = -1;
  for (const marker of candidates) {
    const index = window.lastIndexOf(marker);
    if (index > 0) best = Math.max(best, index + marker.length);
  }
  if (best > 0) return best;
  // 硬切兜底：不切断代理对（emoji 等占两个 code unit 的字符）。
  const lastCode = window.charCodeAt(window.length - 1);
  const isHighSurrogate = lastCode >= 0xd800 && lastCode <= 0xdbff;
  return isHighSurrogate ? window.length - 1 : window.length;
}

/**
 * 拼装译文视图：逐段落输出，已译段落用译文，未译/未完成段落保留原文。
 * 原文段落之间的空行由拼装补回，保证阅读节奏与原文一致。
 */
export function composeTranslatedParagraphs(
  plan: ReasoningTranslationPlan,
  translations: ReadonlyMap<string, string>,
): string {
  const paragraphText = plan.paragraphs.map((paragraph) => {
    if (!paragraph.translatable) return paragraph.text;
    const pieces: string[] = [];
    for (const chunk of plan.chunks) {
      if (chunk.paragraphIndex !== paragraph.index) continue;
      const translated = translations.get(chunk.key);
      if (translated === undefined) return paragraph.text;
      pieces.push(translated);
    }
    return pieces.length > 0 ? pieces.join("") : paragraph.text;
  });
  return paragraphText.join("\n\n");
}
