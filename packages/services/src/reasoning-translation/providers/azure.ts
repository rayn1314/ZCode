import {
  classifyHttpStatus,
  parseJson,
  readLimitedResponseText,
  type TranslationProviderAdapter,
  type TranslationProviderRequest,
} from "./shared.js";

/**
 * Azure Translator 官方接口。
 *
 * `region` 同时承担两个职责：一是鉴权头 `Ocp-Apim-Subscription-Region`，
 * 二是选择云环境——中国区（region 以 `china` 开头，如 `chinaeast2`）走
 * `api.translator.azure.cn`，其余走全球端点。用户只填一个 region 就能同时对上。
 */
const GLOBAL_ENDPOINT = "https://api.cognitive.microsofttranslator.com";
const CHINA_ENDPOINT = "https://api.translator.azure.cn";

/** Azure 只接受 `zh-Hans` 这类 BCP-47 形态；非法形态不发请求。 */
const LANGUAGE_PATTERN = /^[a-z]{2,3}(-[a-z0-9]{2,8})?$/i;

export function resolveAzureEndpoint(region: string): string {
  return region.trim().toLowerCase().startsWith("china") ? CHINA_ENDPOINT : GLOBAL_ENDPOINT;
}

export const azureTranslationProvider: TranslationProviderAdapter = {
  id: "azure",
  resolveLanguage: (targetLanguage) => {
    const normalized = targetLanguage.trim();
    return LANGUAGE_PATTERN.test(normalized) ? normalized : null;
  },
  async translate(request: TranslationProviderRequest) {
    const apiKey = request.config.apiKey ?? "";
    const region = (request.config.region ?? "").trim();
    const language = request.targetLanguage.trim();
    if (!LANGUAGE_PATTERN.test(language)) return { ok: false, code: "unsupported_language" };
    const endpoint = resolveAzureEndpoint(region);
    const headers: Record<string, string> = {
      "content-type": "application/json",
      "Ocp-Apim-Subscription-Key": apiKey,
    };
    // 全球资源可以不传 region 头；传了不匹配的值反而会被拒。
    if (region && region.toLowerCase() !== "global") {
      headers["Ocp-Apim-Subscription-Region"] = region;
    }
    const response = await request.fetch(
      `${endpoint}/translate?api-version=3.0&to=${encodeURIComponent(language)}`,
      {
        method: "POST",
        headers,
        body: JSON.stringify([{ Text: request.text }]),
        signal: request.signal,
      },
    );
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

/** 响应形状：`[{"translations":[{"text":"...","to":"zh-Hans"}]}]`。 */
export function extractTranslation(parsed: unknown): string | null {
  if (!Array.isArray(parsed)) return null;
  const pieces: string[] = [];
  for (const item of parsed) {
    if (item === null || typeof item !== "object") continue;
    const translations = (item as { translations?: unknown }).translations;
    if (!Array.isArray(translations)) continue;
    for (const translation of translations) {
      if (translation === null || typeof translation !== "object") continue;
      const text = (translation as { text?: unknown }).text;
      if (typeof text === "string" && text.trim().length > 0) pieces.push(text);
    }
  }
  return pieces.length === 0 ? null : pieces.join("\n");
}
