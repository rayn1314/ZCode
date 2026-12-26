import {
  classifyHttpStatus,
  readLimitedResponseText,
  type TranslationProviderAdapter,
  type TranslationProviderRequest,
} from "./shared.js";

/**
 * Microsoft Edge 浏览器的匿名翻译端点（免鉴权）。
 *
 * 这是非公开开发者 API：请求/响应形状可能随时变化，失败一律当作"本次没有译文"，
 * 绝不回退到别的服务（规格 §失败语义）。`from` 留空表示由端点自动判定源语言。
 *
 * 实测请求体是**字符串数组**（不是 `[{ "Text": ... }]`），塞对象会被端点 400。
 */
const ENDPOINT = "https://edge.microsoft.com/translate/translatetext";

export const microsoftTranslationProvider: TranslationProviderAdapter = {
  id: "microsoft",
  async translate(request: TranslationProviderRequest) {
    const url = `${ENDPOINT}?from=&to=${encodeURIComponent(request.targetLanguage)}`;
    const response = await request.fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify([request.text]),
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
 * Edge 端点的响应形状有两种历史形态（Azure 风格的 `translations[].text`，
 * 以及更直接的字符串数组）。只按结构取第一个译文，不假定固定层级。
 */
export function extractTranslation(raw: string): string | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  return findFirstTranslatedText(parsed, 0);
}

function findFirstTranslatedText(value: unknown, depth: number): string | null {
  if (depth > 6 || value === null || typeof value !== "object") return null;
  if (Array.isArray(value)) {
    for (const item of value) {
      const found = findFirstTranslatedText(item, depth + 1);
      if (found !== null) return found;
    }
    return null;
  }
  const record = value as Record<string, unknown>;
  const translations = record.translations;
  if (Array.isArray(translations)) {
    for (const item of translations) {
      if (item !== null && typeof item === "object") {
        const text = (item as Record<string, unknown>).text;
        if (typeof text === "string" && text.trim().length > 0) return text;
      }
    }
  }
  for (const key of ["text", "translation"]) {
    const text = record[key];
    if (typeof text === "string" && text.trim().length > 0) return text;
  }
  return null;
}
