import type { ReasoningTranslationProviderId } from "./protocol.js";

/**
 * 思考内容显示层翻译的共享常量与纯函数（规格：packages/ui/spec/reasoning-translation.md）。
 *
 * 这里只放 renderer 与 Host 服务都要用的语言口径与服务元数据，不放端点协议与网络逻辑。
 * 服务清单一处定义：Host 用它判定「配置是否齐全」，设置页用它渲染下拉与字段，
 * 避免两边各维护一张表后互相漂移。
 */

/** 目标语言偏好里的"跟随界面语言"哨兵。 */
export const REASONING_TRANSLATION_AUTO_LANGUAGE = "auto";

/** 一个服务需要用户填写的字段。全部是技术术语，不做本地化。 */
export type ReasoningTranslationConfigFieldKey =
  | "apiKey"
  | "region"
  | "baseUrl"
  | "appId"
  | "secretKey"
  | "secretId"
  | "accessKeyId"
  | "accessKeySecret";

export interface ReasoningTranslationConfigField {
  key: ReasoningTranslationConfigFieldKey;
  /** 字段标题（技术术语，各语言界面沿用同一写法）。 */
  label: string;
  /** 输入提示，只写格式示例，不出现任何真实凭据。 */
  placeholder?: string;
  /** 必填字段缺失时该服务判为「需配置」。 */
  required: boolean;
  /** 凭据类字段，输入框按密码掩码显示。 */
  secret: boolean;
}

export interface ReasoningTranslationProviderSpec {
  readonly id: ReasoningTranslationProviderId;
  /** 品牌名，不翻译。 */
  readonly label: string;
  /** 中国大陆访问通常需要代理；设置页据此给一行提示。 */
  readonly needsProxyInChina: boolean;
  readonly fields: readonly ReasoningTranslationConfigField[];
}

const API_KEY_FIELD: ReasoningTranslationConfigField = {
  key: "apiKey",
  label: "API Key",
  placeholder: "••••••••",
  required: true,
  secret: true,
};

/**
 * 服务清单；顺序即设置页下拉顺序。
 *
 * 排序口径：先"零配置可用"（打开开关就能用），再"官方 API"，再"自建/内网"，最后国内直连。
 * 默认值必须是最前一档里最稳的那个，所以是 microsoft（免 Key、免代理）。
 */
export const REASONING_TRANSLATION_PROVIDERS: readonly ReasoningTranslationProviderSpec[] = [
  {
    id: "microsoft",
    label: "Microsoft",
    needsProxyInChina: false,
    fields: [],
  },
  {
    id: "google",
    label: "Google",
    needsProxyInChina: true,
    fields: [],
  },
  {
    id: "deepl",
    label: "DeepL",
    needsProxyInChina: true,
    fields: [
      {
        ...API_KEY_FIELD,
        placeholder: "xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx:fx",
      },
    ],
  },
  {
    id: "azure",
    label: "Azure Translator",
    needsProxyInChina: false,
    fields: [
      API_KEY_FIELD,
      {
        key: "region",
        label: "Region",
        placeholder: "global / eastasia / chinaeast2",
        required: true,
        secret: false,
      },
    ],
  },
  {
    id: "libretranslate",
    label: "LibreTranslate",
    needsProxyInChina: false,
    fields: [
      {
        key: "baseUrl",
        label: "Base URL",
        placeholder: "https://libretranslate.example.com",
        required: true,
        secret: false,
      },
      {
        ...API_KEY_FIELD,
        required: false,
      },
    ],
  },
  {
    id: "baidu",
    label: "百度翻译",
    needsProxyInChina: false,
    fields: [
      {
        key: "appId",
        label: "App ID",
        required: true,
        secret: false,
      },
      {
        key: "secretKey",
        label: "Secret Key",
        required: true,
        secret: true,
      },
    ],
  },
  {
    id: "tencent",
    label: "腾讯云机器翻译",
    needsProxyInChina: false,
    fields: [
      {
        key: "secretId",
        label: "SecretId",
        required: true,
        secret: false,
      },
      {
        key: "secretKey",
        label: "SecretKey",
        required: true,
        secret: true,
      },
      {
        key: "region",
        label: "Region",
        placeholder: "ap-guangzhou",
        required: false,
        secret: false,
      },
    ],
  },
  {
    id: "aliyun",
    label: "阿里云机器翻译",
    needsProxyInChina: false,
    fields: [
      {
        key: "accessKeyId",
        label: "AccessKey ID",
        required: true,
        secret: false,
      },
      {
        key: "accessKeySecret",
        label: "AccessKey Secret",
        required: true,
        secret: true,
      },
      {
        key: "region",
        label: "Region",
        placeholder: "cn-hangzhou",
        required: false,
        secret: false,
      },
    ],
  },
];

/** 全部服务 id；顺序与 {@link REASONING_TRANSLATION_PROVIDERS} 一致。 */
export const REASONING_TRANSLATION_PROVIDER_IDS: readonly ReasoningTranslationProviderId[] =
  REASONING_TRANSLATION_PROVIDERS.map((provider) => provider.id);

/** 未配置时的默认服务。 */
export const DEFAULT_REASONING_TRANSLATION_PROVIDER: ReasoningTranslationProviderId = "microsoft";

/** 按 id 取服务元数据；未知 id 返回 undefined（旧版本设置读到新值时不崩）。 */
export function getReasoningTranslationProviderSpec(
  id: string,
): ReasoningTranslationProviderSpec | undefined {
  return REASONING_TRANSLATION_PROVIDERS.find((provider) => provider.id === id);
}

/** 配置字段：没有字段的服务（匿名端点）恒为「已就绪」。 */
export function reasoningTranslationConfigFieldsOf(
  id: ReasoningTranslationProviderId,
): readonly ReasoningTranslationConfigField[] {
  return getReasoningTranslationProviderSpec(id)?.fields ?? [];
}

/**
 * 界面语言 → 翻译端点可用的语言 tag。
 *
 * 中文必须区分简繁：公共端点普遍按 `zh-Hans` / `zh-Hant` 识别，只传 `zh-CN`
 * 时部分端点会退化成简体，繁体用户会看到被改写的用字。
 */
export function toTranslationLanguageTag(locale: string | null | undefined): string {
  const normalized = (locale ?? "").trim();
  if (!normalized) return "en";
  if (normalized === "zh-CN" || normalized === "zh-Hans" || normalized.startsWith("zh-Hans")) {
    return "zh-Hans";
  }
  if (
    normalized === "zh-TW" ||
    normalized === "zh-HK" ||
    normalized === "zh-Hant" ||
    normalized.startsWith("zh-Hant")
  ) {
    return "zh-Hant";
  }
  // 其余界面语言（en-US / ja-JP / pt-BR ...）本身就是端点认识的 tag 形态。
  return normalized;
}

/**
 * 把用户偏好解析成实际目标语言 tag。
 *
 * `auto`、空白或缺失都跟随界面语言；显式值原样使用（下游端点不认识时由端点报错，
 * 这里不做白名单，避免新增界面语言时必须同步维护一张语言表）。
 */
export function resolveReasoningTranslationLanguageTag(
  preference: string | null | undefined,
  uiLocale: string | null | undefined,
): string {
  const trimmed = (preference ?? "").trim();
  if (!trimmed || trimmed === REASONING_TRANSLATION_AUTO_LANGUAGE) {
    return toTranslationLanguageTag(uiLocale);
  }
  return trimmed;
}

/** 目标语言是否中文；中文目标是"已是中文就跳过"判定的唯一分支条件。 */
export function isChineseLanguageTag(tag: string): boolean {
  return tag.trim().toLowerCase().startsWith("zh");
}
