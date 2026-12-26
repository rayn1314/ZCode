import type { ReasoningTranslationProviderId } from "@zcode/shared";
import type { ReasoningTranslationResult } from "../contract.js";

/**
 * 单个翻译端点的适配器。provider 只关心"怎么把这段文本换成译文"，
 * 超时、取消、同文本去重、凭据读取、日志脱敏都在 reasoningTranslationService 里统一处理。
 */
export interface TranslationProviderRequest {
  fetch: typeof fetch;
  text: string;
  /**
   * 已经过服务层 `resolveLanguage` 归一的端点语言代码。
   * adapter 直接使用它发请求，不要二次映射（二次映射会把 `cht` 这类代码再查一遍表而查空）。
   */
  targetLanguage: string;
  signal: AbortSignal;
  maxResponseBytes: number;
  /** 已解析的配置值（字段 key → 值）；匿名服务为空对象。 */
  config: Readonly<Record<string, string>>;
}

export interface TranslationProviderAdapter {
  readonly id: ReasoningTranslationProviderId;
  translate(request: TranslationProviderRequest): Promise<ReasoningTranslationResult>;
  /**
   * 目标语言 tag → 该端点自己的语言代码。返回 null 表示端点不支持，
   * 调用方直接给 `unsupported_language`，不发请求。缺省实现为原样透传。
   */
  resolveLanguage?(targetLanguage: string): string | null;
}

/** 按上限读取响应体；先看 content-length，再按实际字节数兜底。 */
export async function readLimitedResponseText(
  response: Response,
  maxResponseBytes: number,
): Promise<{ ok: true; text: string } | { ok: false; code: "response_too_large" }> {
  const declared = Number(response.headers.get("content-length") ?? "");
  if (Number.isFinite(declared) && declared > maxResponseBytes) {
    return { ok: false, code: "response_too_large" };
  }
  const text = await response.text();
  if (new TextEncoder().encode(text).byteLength > maxResponseBytes) {
    return { ok: false, code: "response_too_large" };
  }
  return { ok: true, text };
}

/**
 * HTTP 状态 → 失败分类；端点自己的错误体不进日志、不回传 UI。
 *
 * `authenticated` 为 true 表示这个端点本来就要凭据：401/403 对用户是"凭据无效"，
 * 归到 `configuration_required`，UI 才会引导去设置里改；匿名端点遇到 401 只可能是
 * 端点策略变化，按不可用处理。
 */
export function classifyHttpStatus(
  status: number,
  options?: { authenticated?: boolean },
): ReasoningTranslationResult | null {
  if (status === 429) return { ok: false, code: "rate_limited" };
  if (status === 401 || status === 403) {
    return { ok: false, code: options?.authenticated ? "configuration_required" : "unavailable" };
  }
  if (status === 400) return { ok: false, code: "unsupported_language" };
  if (status >= 500) return { ok: false, code: "unavailable" };
  if (status >= 400) return { ok: false, code: "network" };
  return null;
}

/** 安全的 JSON 解析：端点返回 HTML 错误页时当作结构非法，不抛异常。 */
export function parseJson(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return undefined;
  }
}

/**
 * 按"目标语言 tag → 端点代码"的固定表做映射。
 *
 * 表里没有的 tag 一律返回 null：宁可不发请求并提示语言不支持，也不把端点不认识的值
 * 发过去换一个 400。`normalize` 先统一大小写形态（`zh-hans` / `zh-Hans` 等价）。
 */
export function createLanguageResolver(
  table: Readonly<Record<string, string>>,
  normalize: (tag: string) => string = (tag) => tag.trim().toLowerCase(),
): (targetLanguage: string) => string | null {
  return (targetLanguage) => {
    const key = normalize(targetLanguage);
    return table[key] ?? null;
  };
}
