import {
  classifyHttpStatus,
  createLanguageResolver,
  parseJson,
  readLimitedResponseText,
  type TranslationProviderAdapter,
  type TranslationProviderRequest,
} from "./shared.js";
import { buildAliyunSignedQuery } from "./signing.js";

/**
 * 阿里云机器翻译 `TranslateGeneral`（RPC 风格接口）。
 *
 * 用 GET + 全参数查询串：RPC 签名规范就是"对排序后的查询串签名"，
 * 参数放在 query 里签名与请求完全一致，不需要再处理表单体与签名的对齐。
 */
const ENDPOINT = "https://mt.aliyuncs.com/";
const API_VERSION = "2018-10-12";
const DEFAULT_REGION = "cn-hangzhou";

const ALIYUN_LANGUAGES: Readonly<Record<string, string>> = {
  zh: "zh",
  "zh-hans": "zh",
  "zh-cn": "zh",
  "zh-hant": "zh-tw",
  "zh-tw": "zh-tw",
  "zh-hk": "zh-tw",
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

const resolveLanguage = createLanguageResolver(ALIYUN_LANGUAGES);

/** 阿里云要求 `YYYY-MM-DDTHH:mm:ssZ`（UTC，秒级，无毫秒）。 */
function aliyunTimestamp(date = new Date()): string {
  return `${date.toISOString().slice(0, 19)}Z`;
}

export const aliyunTranslationProvider: TranslationProviderAdapter = {
  id: "aliyun",
  resolveLanguage,
  async translate(request: TranslationProviderRequest) {
    const accessKeyId = request.config.accessKeyId ?? "";
    const accessKeySecret = request.config.accessKeySecret ?? "";
    const region = (request.config.region ?? "").trim() || DEFAULT_REGION;
    // targetLanguage 已由服务层经 ALIYUN_LANGUAGES 归一（如 zh-Hant → zh-tw），这里直接用。
    const language = request.targetLanguage;
    if (!language) return { ok: false, code: "unsupported_language" };
    const query = buildAliyunSignedQuery(
      {
        AccessKeyId: accessKeyId,
        Action: "TranslateGeneral",
        Format: "JSON",
        RegionId: region,
        Scene: "general",
        SignatureMethod: "HMAC-SHA1",
        SignatureNonce: `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`,
        SignatureVersion: "1.0",
        SourceLanguage: "auto",
        SourceText: request.text,
        TargetLanguage: language,
        Timestamp: aliyunTimestamp(),
        Version: API_VERSION,
      },
      accessKeySecret,
    );
    const response = await request.fetch(`${ENDPOINT}?${query}`, {
      method: "GET",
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
 * 成功响应：`{"RequestId":"...","Code":"200","Data":{"Translated":"...","WordCount":"..."}}`。
 * 失败时 `Code` 不是 `200`，同样按前缀归类，不解析厂商文案。
 */
export function extractTranslation(parsed: unknown):
  | { ok: true; text: string }
  | {
      ok: false;
      code: "configuration_required" | "rate_limited" | "unavailable" | "invalid_response";
    } {
  if (parsed === null || typeof parsed !== "object") return { ok: false, code: "invalid_response" };
  const record = parsed as { Code?: unknown; Data?: unknown };
  if (typeof record.Code === "string" && record.Code !== "200") {
    return { ok: false, code: classifyAliyunError(record.Code) };
  }
  const data = record.Data;
  if (data === null || typeof data !== "object") return { ok: false, code: "invalid_response" };
  const translated = (data as { Translated?: unknown }).Translated;
  if (typeof translated !== "string" || translated.trim().length === 0) {
    return { ok: false, code: "invalid_response" };
  }
  return { ok: true, text: translated };
}

function classifyAliyunError(
  code: string,
): "configuration_required" | "rate_limited" | "unavailable" {
  if (
    code.startsWith("InvalidAccessKeyId") ||
    code === "SignatureDoesNotMatch" ||
    code === "Forbidden" ||
    code === "Forbidden.RAM" ||
    code === "InvalidTimeStamp"
  ) {
    return "configuration_required";
  }
  if (code.startsWith("Throttling") || code === "TooManyRequests") {
    return "rate_limited";
  }
  return "unavailable";
}
