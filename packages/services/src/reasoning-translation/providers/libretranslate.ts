import {
  classifyHttpStatus,
  parseJson,
  readLimitedResponseText,
  type TranslationProviderAdapter,
  type TranslationProviderRequest,
} from "./shared.js";

/**
 * LibreTranslate 兼容端点（自建或第三方实例）。
 *
 * 地址完全由用户填写：不给任何公网默认值，避免"以为在用自建实例，其实发给了别人"。
 * 该地址会被 Host 直接请求，等同于用户自己配置的代理地址，属本机设置范畴。
 */
const LANGUAGE_PATTERN = /^[a-z]{2,3}(-[a-z0-9]{2,8})?$/i;

/** 去掉末尾斜杠；非法协议直接判为不支持，不做隐式补全。 */
export function normalizeBaseUrl(baseUrl: string): string | null {
  const trimmed = baseUrl.trim().replace(/\/+$/, "");
  if (!/^https?:\/\/[^\s]+$/i.test(trimmed)) return null;
  return trimmed;
}

/** LibreTranslate 用 `zt` 表示繁体中文，其余按小写 tag 透传。 */
export function toLibreTranslateLanguage(targetLanguage: string): string | null {
  const normalized = targetLanguage.trim().toLowerCase();
  if (!normalized) return null;
  if (normalized === "zh-hant" || normalized === "zh-tw" || normalized === "zh-hk") return "zt";
  if (normalized === "zh-hans" || normalized === "zh-cn") return "zh";
  if (normalized === "zh") return "zh";
  return LANGUAGE_PATTERN.test(normalized) ? normalized : null;
}

export const libreTranslateProvider: TranslationProviderAdapter = {
  id: "libretranslate",
  resolveLanguage: toLibreTranslateLanguage,
  async translate(request: TranslationProviderRequest) {
    const baseUrl = normalizeBaseUrl(request.config.baseUrl ?? "");
    if (!baseUrl) return { ok: false, code: "configuration_required" };
    // targetLanguage 已由服务层经 toLibreTranslateLanguage 归一，这里直接用。
    const language = request.targetLanguage;
    if (!language) return { ok: false, code: "unsupported_language" };
    const apiKey = (request.config.apiKey ?? "").trim();
    const payload: Record<string, string> = {
      q: request.text,
      source: "auto",
      target: language,
      format: "text",
    };
    if (apiKey) payload.api_key = apiKey;
    const response = await request.fetch(`${baseUrl}/translate`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
      signal: request.signal,
    });
    const failed = classifyHttpStatus(response.status, { authenticated: Boolean(apiKey) });
    if (failed) return failed;
    const body = await readLimitedResponseText(response, request.maxResponseBytes);
    if (!body.ok) return body;
    const translated = extractTranslation(parseJson(body.text));
    return translated === null
      ? { ok: false, code: "invalid_response" }
      : { ok: true, text: translated };
  },
};

/** 响应形状：`{"detectedLanguage":{"language":"en"},"translatedText":"..."}`。 */
export function extractTranslation(parsed: unknown): string | null {
  if (parsed === null || typeof parsed !== "object") return null;
  const translatedText = (parsed as { translatedText?: unknown }).translatedText;
  return typeof translatedText === "string" && translatedText.trim().length > 0
    ? translatedText
    : null;
}
