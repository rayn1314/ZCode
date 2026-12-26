import { ServiceChannels } from "@zcode/shared";
import type {
  ReasoningTranslationConfigFieldKey,
  ReasoningTranslationProviderId,
} from "@zcode/shared";
import { createServiceDescriptor } from "../descriptors.js";

/**
 * 思考内容显示层翻译服务（规格：packages/ui/spec/reasoning-translation.md）。
 *
 * 只承担"把一段文本翻成目标语言"这一件事：renderer 负责分段、启发式判定与显示，
 * Host 负责端点协议、超时、长度上限、错误分类、同文本去重与凭据读取。
 * 译文不落盘、不进会话存储、不进模型上下文。
 */

/** 失败分类。UI 只按这里的 code 决定提示与是否暂停调度，不解析文案。 */
export type ReasoningTranslationErrorCode =
  | "empty_text"
  | "input_too_long"
  | "unsupported_language"
  /** 所选服务缺必填凭据或凭据被端点拒绝；用户需去设置里补。 */
  | "configuration_required"
  | "rate_limited"
  | "timeout"
  | "network"
  | "invalid_response"
  | "response_too_large"
  | "unavailable"
  | "cancelled";

export type ReasoningTranslationResult =
  | { ok: true; text: string }
  | { ok: false; code: ReasoningTranslationErrorCode };

/** 单个服务的配置态；只回布尔与字段名，永不回字段值。 */
export interface ReasoningTranslationProviderState {
  id: ReasoningTranslationProviderId;
  /** 必填字段齐全（匿名服务恒为 true）。 */
  ready: boolean;
  /** 还缺哪些必填字段，供设置页/LED 提示；已就绪时为空数组。 */
  missingFields: ReasoningTranslationConfigFieldKey[];
}

export interface ReasoningTranslationCapabilities {
  /** 当前 Host 能否发起翻译；缺出站网络通道时为 false，UI 据此 fail-closed。 */
  available: boolean;
  /** 可选服务与其配置态；顺序即设置页下拉顺序。 */
  providers: ReasoningTranslationProviderState[];
  /** 单次请求最大字符数（UTF-16 code unit），renderer 依此切分。 */
  maxTextChars: number;
}

export interface IReasoningTranslationService {
  getCapabilities(): Promise<ReasoningTranslationCapabilities>;
  /**
   * 翻译一段文本。同一 requestId 可被 cancel；相同文本并发只打一次端点。
   * 失败一律以 `{ ok: false, code }` 返回，不抛异常，避免 RPC 错误序列化差异影响 UI 判定。
   */
  translate(params: {
    requestId: string;
    text: string;
    /** 端点可识别的语言 tag（BCP-47），由 renderer 从界面语言解析。 */
    targetLanguage: string;
    provider?: ReasoningTranslationProviderId;
  }): Promise<ReasoningTranslationResult>;
  /** 取消一次在途请求；已完成的请求是 no-op。 */
  cancel(params: { requestId: string }): Promise<void>;
  /**
   * 写入服务配置（凭据 / 区域 / 自建地址）。只写不读：
   * 空字符串表示"保持原值"，要清除请用 {@link clearProviderConfiguration}。
   * 凭据落在 Host 的 `ICredentialService`，不进设置文件。
   */
  saveProviderConfiguration(params: {
    provider: ReasoningTranslationProviderId;
    values: Partial<Record<ReasoningTranslationConfigFieldKey, string>>;
  }): Promise<void>;
  /** 清除某服务的全部配置，之后该服务回到「需配置」。 */
  clearProviderConfiguration(params: { provider: ReasoningTranslationProviderId }): Promise<void>;
}

export const IReasoningTranslationService = createServiceDescriptor<IReasoningTranslationService>(
  ServiceChannels.ReasoningTranslation,
);
