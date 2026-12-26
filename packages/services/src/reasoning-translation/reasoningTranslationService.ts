import {
  DEFAULT_REASONING_TRANSLATION_PROVIDER,
  REASONING_TRANSLATION_PROVIDER_IDS,
  reasoningTranslationConfigFieldsOf,
} from "@zcode/shared";
import type {
  ReasoningTranslationConfigFieldKey,
  ReasoningTranslationProviderId,
} from "@zcode/shared";
import type { ServiceLogger } from "#src/logger/serviceLogger.js";
import type {
  IReasoningTranslationService,
  ReasoningTranslationCapabilities,
  ReasoningTranslationProviderState,
  ReasoningTranslationResult,
} from "./contract.js";
import {
  TRANSLATION_PROVIDER_ADAPTERS,
  missingConfigFieldsOf,
  reasoningTranslationCredentialKey,
  requiredConfigFieldsOf,
} from "./providers/registry.js";

/**
 * 单段文本上限。公共端点对长文本的容纳度不一致，超过就由 renderer 先切段，
 * 服务端再兜一层，避免一次请求把整篇思考发出去。
 */
const DEFAULT_MAX_TEXT_CHARS = 3000;
const DEFAULT_TIMEOUT_MS = 10_000;
const DEFAULT_MAX_RESPONSE_BYTES = 1024 * 1024;

/**
 * 凭据读写的最小接口。Host 直接传 `ICredentialService`；
 * 只依赖 load/save/delete，避免把恢复、批量等 Host 私有能力带进服务。
 */
export interface ReasoningTranslationCredentialStore {
  load(key: string): Promise<string | null>;
  save(key: string, value: string): Promise<void>;
  delete(key: string): Promise<void>;
}

export interface ReasoningTranslationServiceOptions {
  /** 统一出站通道（含 HTTP 代理与自定义 CA）。缺省表示本 Host 没有出站能力。 */
  fetch?: typeof fetch;
  logger?: ServiceLogger;
  /** 凭据仓库；缺省时所有需要 Key 的服务都判为「需配置」。 */
  credentials?: ReasoningTranslationCredentialStore;
  maxTextChars?: number;
  timeoutMs?: number;
  maxResponseBytes?: number;
}

interface SharedRequest {
  key: string;
  promise: Promise<ReasoningTranslationResult>;
  controller: AbortController;
  /** 还在等待这个响应的调用方数量；归零时中止底层请求（取消不能撤回已发出的请求，但可以停止等待）。 */
  waiters: number;
  timedOut: boolean;
}

interface ResolvedProviderConfig {
  values: Record<string, string>;
  missing: ReasoningTranslationConfigFieldKey[];
}

/**
 * Host 侧翻译服务。
 *
 * 边界必须守住（规格 §所有权与不变式）：
 * - 只发文本与语言 tag，不发 sessionId / workspace / 用户标识；
 * - 日志只记长度、耗时、目标语言、服务与失败分类，绝不记原文、响应正文与凭据；
 * - 相同文本并发只打一次端点，取消只结束本次调用方的等待，不替别人取消；
 * - 缺凭据直接返回 configuration_required，不发任何请求，也不自动换服务。
 */
export function createReasoningTranslationService(
  options: ReasoningTranslationServiceOptions = {},
): IReasoningTranslationService {
  const fetchImpl = options.fetch;
  const logger = options.logger;
  const credentials = options.credentials;
  const maxTextChars = options.maxTextChars ?? DEFAULT_MAX_TEXT_CHARS;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const maxResponseBytes = options.maxResponseBytes ?? DEFAULT_MAX_RESPONSE_BYTES;

  const sharedByKey = new Map<string, SharedRequest>();
  /** requestId → 结束本次等待的函数。取消语义属于调用方，不属于共享请求。 */
  const waiterCancelers = new Map<string, () => void>();
  /**
   * 取消可能早于 waiter 注册（translate 还在读凭据）。先记下来，注册时立即消费，
   * 否则"已经取消"的请求仍会真正打出去。上限只防长期泄漏，正常情况容量远小于此。
   */
  const cancelledRequestIds = new Set<string>();
  const MAX_EARLY_CANCELS = 128;

  /**
   * 读某个服务的配置。每次请求都读一遍而不做进程内缓存：
   * 凭据可能被另一个窗口或 CLI 改掉，缓存会让"已保存却仍报未配置"变成难查的问题。
   * 匿名端点没有字段，直接返回空配置，不产生任何 IO。
   */
  const loadConfig = async (
    provider: ReasoningTranslationProviderId,
  ): Promise<ResolvedProviderConfig> => {
    const fields = reasoningTranslationConfigFieldsOf(provider);
    if (fields.length === 0) return { values: {}, missing: [] };
    if (!credentials) {
      return { values: {}, missing: requiredConfigFieldsOf(provider) };
    }
    const entries = await Promise.all(
      fields.map(async (field) => {
        const key = reasoningTranslationCredentialKey(provider, field.key);
        try {
          const value = await credentials.load(key);
          return [field.key, (value ?? "").trim()] as const;
        } catch (error) {
          // 凭据库损坏或读失败：只记字段名，不记值也不把错误细节发给 UI。
          logger?.warn(undefined, "思考翻译读取凭据失败", {
            provider,
            field: field.key,
            error: String(error),
          });
          return [field.key, ""] as const;
        }
      }),
    );
    const values = Object.fromEntries(entries);
    return { values, missing: missingConfigFieldsOf(provider, values) };
  };

  const providerStates = async (): Promise<ReasoningTranslationProviderState[]> =>
    Promise.all(
      REASONING_TRANSLATION_PROVIDER_IDS.map(async (provider) => {
        const { missing } = await loadConfig(provider);
        return { id: provider, ready: missing.length === 0, missingFields: missing };
      }),
    );

  const capabilities = async (): Promise<ReasoningTranslationCapabilities> => ({
    available: Boolean(fetchImpl),
    providers: await providerStates(),
    maxTextChars,
  });

  const dispatch = (
    shared: SharedRequest,
    params: {
      text: string;
      language: string;
      provider: ReasoningTranslationProviderId;
      config: Record<string, string>;
    },
  ): Promise<ReasoningTranslationResult> => {
    const startedAt = Date.now();
    const timeoutTimer = setTimeout(() => {
      shared.timedOut = true;
      shared.controller.abort();
    }, timeoutMs);
    return TRANSLATION_PROVIDER_ADAPTERS[params.provider]
      .translate({
        fetch: fetchImpl as typeof fetch,
        text: params.text,
        targetLanguage: params.language,
        signal: shared.controller.signal,
        maxResponseBytes,
        config: params.config,
      })
      .then((result) => {
        const durationMs = Date.now() - startedAt;
        if (result.ok) {
          // 思考翻译与消息流同量级：只记规模与耗时，不记内容。
          logger?.debug(undefined, "思考翻译完成", {
            provider: params.provider,
            targetLanguage: params.language,
            sourceChars: params.text.length,
            translatedChars: result.text.length,
            durationMs,
          });
        } else {
          logger?.warn(undefined, "思考翻译失败", {
            provider: params.provider,
            targetLanguage: params.language,
            sourceChars: params.text.length,
            durationMs,
            code: result.code,
          });
        }
        return result;
      })
      .catch(
        (): ReasoningTranslationResult => ({
          ok: false,
          code: shared.timedOut ? "timeout" : "cancelled",
        }),
      )
      .finally(() => {
        clearTimeout(timeoutTimer);
        if (sharedByKey.get(shared.key) === shared) sharedByKey.delete(shared.key);
      });
  };

  const acquireShared = (params: {
    key: string;
    text: string;
    language: string;
    provider: ReasoningTranslationProviderId;
    config: Record<string, string>;
  }): SharedRequest => {
    const existing = sharedByKey.get(params.key);
    if (existing) return existing;
    const shared: SharedRequest = {
      key: params.key,
      controller: new AbortController(),
      waiters: 0,
      timedOut: false,
      promise: Promise.resolve({ ok: false, code: "unavailable" as const }),
    };
    shared.promise = dispatch(shared, params);
    sharedByKey.set(params.key, shared);
    return shared;
  };

  const waitFor = (
    shared: SharedRequest,
    requestId: string,
  ): Promise<ReasoningTranslationResult> => {
    // 读凭据期间就被取消：直接结束，不必再占用共享请求的等待位。
    if (cancelledRequestIds.delete(requestId)) {
      if (shared.waiters <= 0 && sharedByKey.get(shared.key) === shared) {
        sharedByKey.delete(shared.key);
        shared.controller.abort();
      }
      return Promise.resolve({ ok: false, code: "cancelled" });
    }
    shared.waiters += 1;
    return new Promise<ReasoningTranslationResult>((resolve) => {
      let settled = false;
      const finish = (result: ReasoningTranslationResult) => {
        if (settled) return;
        settled = true;
        waiterCancelers.delete(requestId);
        shared.waiters -= 1;
        // 没有别的调用方在等时中止底层请求，避免用户收起后还在为无人的结果付流量。
        if (shared.waiters <= 0 && sharedByKey.get(shared.key) === shared) {
          sharedByKey.delete(shared.key);
          shared.controller.abort();
        }
        resolve(result);
      };
      waiterCancelers.set(requestId, () => finish({ ok: false, code: "cancelled" }));
      shared.promise.then(finish, () => finish({ ok: false, code: "network" }));
    });
  };

  return {
    async getCapabilities() {
      return capabilities();
    },

    async translate(params) {
      if (!fetchImpl) return { ok: false, code: "unavailable" };
      const text = params.text;
      if (text.trim().length === 0) return { ok: false, code: "empty_text" };
      if (text.length > maxTextChars) return { ok: false, code: "input_too_long" };
      const targetLanguage = params.targetLanguage.trim();
      if (targetLanguage.length === 0) return { ok: false, code: "unsupported_language" };
      const provider = params.provider ?? DEFAULT_REASONING_TRANSLATION_PROVIDER;
      const adapter = TRANSLATION_PROVIDER_ADAPTERS[provider];
      if (!adapter) return { ok: false, code: "unavailable" };

      const { values, missing } = await loadConfig(provider);
      if (missing.length > 0) {
        // 缺配置是用户可修复的问题：给稳定的 code 让 UI 引导去设置，而不是静默退回原文。
        logger?.warn(undefined, "思考翻译缺少配置", { provider, missingFields: missing });
        return { ok: false, code: "configuration_required" };
      }
      const language = adapter.resolveLanguage
        ? adapter.resolveLanguage(targetLanguage)
        : targetLanguage;
      if (!language) return { ok: false, code: "unsupported_language" };

      // key 与调用方身份无关：同一段原文在窗口 A 与窗口 B 同时展开只打一次端点。
      const key = `${provider}\u0000${language}\u0000${text}`;
      return waitFor(
        acquireShared({ key, text, language, provider, config: values }),
        params.requestId,
      );
    },

    async cancel(params) {
      const canceler = waiterCancelers.get(params.requestId);
      if (canceler) {
        canceler();
        return;
      }
      cancelledRequestIds.add(params.requestId);
      if (cancelledRequestIds.size > MAX_EARLY_CANCELS) {
        const oldest = cancelledRequestIds.values().next().value;
        if (oldest !== undefined) cancelledRequestIds.delete(oldest);
      }
    },

    async saveProviderConfiguration(params) {
      if (!credentials) {
        throw new Error("Reasoning translation credential store is unavailable");
      }
      const fields = reasoningTranslationConfigFieldsOf(params.provider);
      for (const field of fields) {
        // 空值表示"保持原值"：用户只想改 Region 时不用重新输入一遍 Key。
        const value = (params.values[field.key] ?? "").trim();
        if (!value) continue;
        await credentials.save(
          reasoningTranslationCredentialKey(params.provider, field.key),
          value,
        );
      }
    },

    async clearProviderConfiguration(params) {
      if (!credentials) return;
      const fields = reasoningTranslationConfigFieldsOf(params.provider);
      for (const field of fields) {
        await credentials.delete(reasoningTranslationCredentialKey(params.provider, field.key));
      }
    },
  };
}
