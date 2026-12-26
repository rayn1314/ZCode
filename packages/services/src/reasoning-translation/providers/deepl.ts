import {
  classifyHttpStatus,
  parseJson,
  readLimitedResponseText,
  type TranslationProviderAdapter,
  type TranslationProviderRequest,
} from "./shared.js";

/**
 * DeepL v2 翻译接口。
 *
 * 两类端点由 key 决定：以 `:fx` 结尾的是 Free 版 key，只能打 `api-free`；
 * 其余按 Pro 处理。让用户只需填一个 key，少一个"选错版本"的坑。
 */
const FREE_ENDPOINT = "https://api-free.deepl.com/v2/translate";
const PRO_ENDPOINT = "https://api.deepl.com/v2/translate";

/**
 * DeepL 的语言代码必须大写，且英语 / 葡萄牙语要带地区（`EN` 与 `PT` 已废弃）。
 * 其余按 tag 大写透传，形如 `it` / `it-IT`；无法识别的形态返回 null，不发请求。
 */
export function toDeepLLanguage(targetLanguage: string): string | null {
  const normalized = targetLanguage.trim().toLowerCase();
  if (!normalized) return null;
  if (normalized === "zh" || normalized === "zh-hans" || normalized === "zh-cn") return "ZH";
  if (normalized === "zh-hant" || normalized === "zh-tw" || normalized === "zh-hk")
    return "ZH-HANT";
  if (normalized === "en" || normalized === "en-us") return "EN-US";
  if (normalized === "en-gb") return "EN-GB";
  if (normalized === "pt" || normalized === "pt-br") return "PT-BR";
  if (normalized === "pt-pt") return "PT-PT";
  return /^[a-z]{2}(-[a-z]{2})?$/.test(normalized) ? normalized.toUpperCase() : null;
}

export const deeplTranslationProvider: TranslationProviderAdapter = {
  id: "deepl",
  resolveLanguage: toDeepLLanguage,
  async translate(request: TranslationProviderRequest) {
    const apiKey = request.config.apiKey ?? "";
    // targetLanguage 已由服务层经 toDeepLLanguage 归一，这里直接用。
    const language = request.targetLanguage;
    if (!language) return { ok: false, code: "unsupported_language" };
    const endpoint = apiKey.endsWith(":fx") ? FREE_ENDPOINT : PRO_ENDPOINT;
    const response = await request.fetch(endpoint, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `DeepL-Auth-Key ${apiKey}`,
      },
      body: JSON.stringify({ text: [request.text], target_lang: language }),
      signal: request.signal,
    });
    const failed = classifyHttpStatus(response.status, { authenticated: true });
    if (failed) return failed;
    const body = await readLimitedResponseText(response, request.maxResponseBytes);
    if (!body.ok) return body;
    const translated = extractTranslation(parseJson(body.text));
    return translated === null
      ? { ok: false, code: "invalid_response" }
      : { ok: true, text: translated };
  },
};

/** 响应形状：`{"translations":[{"detected_source_language":"EN","text":"..."}]}`。 */
export function extractTranslation(parsed: unknown): string | null {
  if (parsed === null || typeof parsed !== "object") return null;
  const translations = (parsed as { translations?: unknown }).translations;
  if (!Array.isArray(translations)) return null;
  const pieces: string[] = [];
  for (const item of translations) {
    if (item === null || typeof item !== "object") continue;
    const text = (item as { text?: unknown }).text;
    if (typeof text === "string" && text.trim().length > 0) pieces.push(text);
  }
  return pieces.length === 0 ? null : pieces.join("\n");
}
