import {
  classifyHttpStatus,
  createLanguageResolver,
  parseJson,
  readLimitedResponseText,
  type TranslationProviderAdapter,
  type TranslationProviderRequest,
} from "./shared.js";
import { buildBaiduSignature } from "./signing.js";

/**
 * 百度翻译通用 API。
 *
 * 语言代码是百度自有体系（`jp` / `kor` / `cht`），必须单独映射，不能把 BCP-47 直接发过去。
 * 签名是 `md5(appid + q + salt + secret)`，`salt` 只用来防重放，用时间戳即可。
 */
const ENDPOINT = "https://fanyi-api.baidu.com/api/trans/vip/translate";

const BAIDU_LANGUAGES: Readonly<Record<string, string>> = {
  zh: "zh",
  "zh-hans": "zh",
  "zh-cn": "zh",
  "zh-hant": "cht",
  "zh-tw": "cht",
  "zh-hk": "cht",
  en: "en",
  "en-us": "en",
  "en-gb": "en",
  ja: "jp",
  ko: "kor",
  de: "de",
  fr: "fra",
  es: "spa",
  pt: "pt",
  "pt-br": "pt",
  "pt-pt": "pt",
  ru: "ru",
  it: "it",
  ar: "ara",
  th: "th",
  vi: "vie",
};

export const baiduTranslationProvider: TranslationProviderAdapter = {
  id: "baidu",
  resolveLanguage: createLanguageResolver(BAIDU_LANGUAGES),
  async translate(request: TranslationProviderRequest) {
    const appId = request.config.appId ?? "";
    const secretKey = request.config.secretKey ?? "";
    // targetLanguage 已由服务层经 BAIDU_LANGUAGES 归一（如 zh-Hant → cht），这里直接用。
    const language = request.targetLanguage;
    if (!language) return { ok: false, code: "unsupported_language" };
    const salt = String(Date.now());
    const params = new URLSearchParams({
      q: request.text,
      from: "auto",
      to: language,
      appid: appId,
      salt,
      sign: buildBaiduSignature({ appId, text: request.text, salt, secretKey }),
    });
    const response = await request.fetch(ENDPOINT, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded;charset=UTF-8" },
      body: params.toString(),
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
 * 成功响应：`{from, to, trans_result:[{src,dst}]}`，按换行分段，必须按顺序拼回。
 * 失败响应：`{error_code, error_msg}`，错误码要收敛到本地分类，不能把厂商文案透给 UI。
 */
export function extractTranslation(parsed: unknown):
  | { ok: true; text: string }
  | {
      ok: false;
      code: "configuration_required" | "rate_limited" | "unavailable" | "invalid_response";
    } {
  if (parsed === null || typeof parsed !== "object") return { ok: false, code: "invalid_response" };
  const record = parsed as { error_code?: unknown; trans_result?: unknown };
  if (typeof record.error_code === "string" && record.error_code.length > 0) {
    return { ok: false, code: classifyBaiduError(record.error_code) };
  }
  if (!Array.isArray(record.trans_result)) return { ok: false, code: "invalid_response" };
  const pieces: string[] = [];
  for (const item of record.trans_result) {
    if (item === null || typeof item !== "object") continue;
    const dst = (item as { dst?: unknown }).dst;
    if (typeof dst === "string") pieces.push(dst);
  }
  const joined = pieces.join("\n").trim();
  return joined.length > 0 ? { ok: true, text: joined } : { ok: false, code: "invalid_response" };
}

function classifyBaiduError(
  code: string,
): "configuration_required" | "rate_limited" | "unavailable" {
  switch (code) {
    // 54003 访问频率受限、54005 长 query 请求频繁
    case "54003":
    case "54005":
      return "rate_limited";
    // 52003 未授权用户、54001 签名错误、54004 账户余额不足：都需要用户去后台处理
    case "52003":
    case "54001":
    case "54004":
      return "configuration_required";
    default:
      return "unavailable";
  }
}
