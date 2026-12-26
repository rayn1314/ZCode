import {
  reasoningTranslationConfigFieldsOf,
  type ReasoningTranslationConfigFieldKey,
  type ReasoningTranslationProviderId,
} from "@zcode/shared";
import { aliyunTranslationProvider } from "./aliyun.js";
import { azureTranslationProvider } from "./azure.js";
import { baiduTranslationProvider } from "./baidu.js";
import { deeplTranslationProvider } from "./deepl.js";
import { googleTranslationProvider } from "./google.js";
import { libreTranslateProvider } from "./libretranslate.js";
import { microsoftTranslationProvider } from "./microsoft.js";
import type { TranslationProviderAdapter } from "./shared.js";
import { tencentTranslationProvider } from "./tencent.js";

/**
 * provider → adapter 的唯一注册表。
 *
 * 用 `Record<ReasoningTranslationProviderId, ...>` 而不是数组：清单里新增一个服务、
 * 忘了写 adapter 时，类型检查会直接失败，不会等运行时才返回 unavailable。
 */
export const TRANSLATION_PROVIDER_ADAPTERS: Record<
  ReasoningTranslationProviderId,
  TranslationProviderAdapter
> = {
  microsoft: microsoftTranslationProvider,
  google: googleTranslationProvider,
  deepl: deeplTranslationProvider,
  azure: azureTranslationProvider,
  libretranslate: libreTranslateProvider,
  baidu: baiduTranslationProvider,
  tencent: tencentTranslationProvider,
  aliyun: aliyunTranslationProvider,
};

/**
 * 凭据键名：`reasoning-translation.<provider>.<field>`。
 *
 * 只有 Host 内部使用；renderer 永远拿不到这个键，也读不回值。
 */
export function reasoningTranslationCredentialKey(
  provider: ReasoningTranslationProviderId,
  field: ReasoningTranslationConfigFieldKey,
): string {
  return `reasoning-translation.${provider}.${field}`;
}

/** 某个服务的必填字段；匿名端点为空数组，恒为「已配置」。 */
export function requiredConfigFieldsOf(
  provider: ReasoningTranslationProviderId,
): ReasoningTranslationConfigFieldKey[] {
  return reasoningTranslationConfigFieldsOf(provider)
    .filter((field) => field.required)
    .map((field) => field.key);
}

/** 按已解析的配置值算还缺哪些必填字段（空白值等同未填）。 */
export function missingConfigFieldsOf(
  provider: ReasoningTranslationProviderId,
  values: Readonly<Record<string, string | undefined>>,
): ReasoningTranslationConfigFieldKey[] {
  return requiredConfigFieldsOf(provider).filter((key) => (values[key] ?? "").trim().length === 0);
}
