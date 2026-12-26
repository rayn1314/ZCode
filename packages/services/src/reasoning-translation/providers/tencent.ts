import {
  classifyHttpStatus,
  createLanguageResolver,
  parseJson,
  readLimitedResponseText,
  type TranslationProviderAdapter,
  type TranslationProviderRequest,
} from "./shared.js";
import { buildTencentCloudAuthorization } from "./signing.js";

/**
 * 腾讯云机器翻译（TMT）`TextTranslate`。
 *
 * 走 API 3.0 的 TC3-HMAC-SHA256 签名：`host` 头是签名的一部分，但 fetch 不允许手写，
 * 只能保证实际请求的 host 与签名里的一致（都取同一个常量）。
 * `region` 缺省 `ap-guangzhou`，跟控制台默认地域一致。
 */
const HOST = "tmt.tencentcloudapi.com";
const SERVICE = "tmt";
const VERSION = "2018-03-21";
const ACTION = "TextTranslate";
const CONTENT_TYPE = "application/json; charset=utf-8";
const DEFAULT_REGION = "ap-guangzhou";

const TENCENT_LANGUAGES: Readonly<Record<string, string>> = {
  zh: "zh",
  "zh-hans": "zh",
  "zh-cn": "zh",
  "zh-hant": "zh-TW",
  "zh-tw": "zh-TW",
  "zh-hk": "zh-TW",
  en: "en",
  "en-us": "en",
  "en-gb": "en",
  ja: "ja",
  ko: "ko",
  de: "de",
  fr: "fr",
  es: "es",
  pt: "pt",
  "pt-br": "pt",
  ru: "ru",
  it: "it",
};

const resolveLanguage = createLanguageResolver(TENCENT_LANGUAGES);

export const tencentTranslationProvider: TranslationProviderAdapter = {
  id: "tencent",
  resolveLanguage,
  async translate(request: TranslationProviderRequest) {
    const secretId = request.config.secretId ?? "";
    const secretKey = request.config.secretKey ?? "";
    const region = (request.config.region ?? "").trim() || DEFAULT_REGION;
    // targetLanguage 已由服务层经 TENCENT_LANGUAGES 归一（如 zh-Hant → zh-TW），这里直接用。
    const language = request.targetLanguage;
    if (!language) return { ok: false, code: "unsupported_language" };
    const timestampSeconds = Math.floor(Date.now() / 1000);
    const payload = JSON.stringify({
      SourceText: request.text,
      Source: "auto",
      Target: language,
      ProjectId: 0,
    });
    const authorization = buildTencentCloudAuthorization({
      secretId,
      secretKey,
      host: HOST,
      service: SERVICE,
      contentType: CONTENT_TYPE,
      payload,
      timestampSeconds,
    });
    const response = await request.fetch(`https://${HOST}`, {
      method: "POST",
      headers: {
        "content-type": CONTENT_TYPE,
        "X-TC-Action": ACTION,
        "X-TC-Version": VERSION,
        "X-TC-Timestamp": String(timestampSeconds),
        "X-TC-Region": region,
        authorization,
      },
      body: payload,
      signal: request.signal,
    });
    const failed = classifyHttpStatus(response.status, { authenticated: true });
    if (failed) return failed;
    const body = await readLimitedResponseText(response, request.maxResponseBytes);
    if (!body.ok) return body;
    return extractTranslation(parseJson(body.text));
  },
};

/**
 * 响应形状：`{"Response":{"TargetText":"...","Source":"en","Target":"zh","RequestId":"..."}}`，
 * 失败时 `Response.Error = {Code, Message}`。错误码只按前缀归类，不解析厂商文案。
 */
export function extractTranslation(parsed: unknown):
  | { ok: true; text: string }
  | {
      ok: false;
      code: "configuration_required" | "rate_limited" | "unavailable" | "invalid_response";
    } {
  if (parsed === null || typeof parsed !== "object") return { ok: false, code: "invalid_response" };
  const response = (parsed as { Response?: unknown }).Response;
  if (response === null || typeof response !== "object")
    return { ok: false, code: "invalid_response" };
  const record = response as { TargetText?: unknown; Error?: unknown };
  if (record.Error !== null && typeof record.Error === "object") {
    const code = (record.Error as { Code?: unknown }).Code;
    return { ok: false, code: classifyTencentError(typeof code === "string" ? code : "") };
  }
  const targetText = record.TargetText;
  if (typeof targetText !== "string" || targetText.trim().length === 0) {
    return { ok: false, code: "invalid_response" };
  }
  return { ok: true, text: targetText };
}

function classifyTencentError(
  code: string,
): "configuration_required" | "rate_limited" | "unavailable" {
  if (code.startsWith("AuthFailure") || code.startsWith("UnauthorizedOperation")) {
    return "configuration_required";
  }
  if (code.startsWith("RequestLimitExceeded") || code.startsWith("LimitExceeded")) {
    return "rate_limited";
  }
  return "unavailable";
}
