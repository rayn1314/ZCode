import {
  classifyHttpStatus,
  readLimitedResponseText,
  type TranslationProviderAdapter,
  type TranslationProviderRequest,
} from "./shared.js";

/**
 * Google 匿名翻译端点（Chrome 词典扩展使用的 `gtx` 客户端）。
 *
 * 非公开端点：国内需要代理，且可能返回 429 / CAPTCHA 页面。只作为可选项出现，
 * 不做默认，也不在失败时被自动切换进来。
 */
const ENDPOINT = "https://translate.googleapis.com/translate_a/single";

export const googleTranslationProvider: TranslationProviderAdapter = {
  id: "google",
  async translate(request: TranslationProviderRequest) {
    const params = new URLSearchParams({
      client: "gtx",
      sl: "auto",
      tl: request.targetLanguage,
      dt: "t",
    });
    const response = await request.fetch(`${ENDPOINT}?${params.toString()}`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded;charset=UTF-8" },
      body: `q=${encodeURIComponent(request.text)}`,
      signal: request.signal,
    });
    const failed = classifyHttpStatus(response.status);
    if (failed) return failed;
    const body = await readLimitedResponseText(response, request.maxResponseBytes);
    if (!body.ok) return body;
    const translated = extractTranslation(body.text);
    return translated === null
      ? { ok: false, code: "invalid_response" }
      : { ok: true, text: translated };
  },
};

/**
 * 响应形状是嵌套数组：`[[["译文","原文",...],["续段","续段原"]...], null, "en", ...]`。
 * 第一层的每个元素是一段增量译文，必须按顺序拼接；只取 `[0][0][0]` 会丢掉后半段。
 */
export function extractTranslation(raw: string): string | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!Array.isArray(parsed) || !Array.isArray(parsed[0])) return null;
  const chunks: string[] = [];
  for (const segment of parsed[0] as unknown[]) {
    if (!Array.isArray(segment)) continue;
    const piece = segment[0];
    if (typeof piece === "string" && piece.length > 0) chunks.push(piece);
  }
  const joined = chunks.join("");
  return joined.trim().length > 0 ? joined : null;
}
