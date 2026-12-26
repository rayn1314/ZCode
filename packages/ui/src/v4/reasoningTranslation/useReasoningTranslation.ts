import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type {
  IReasoningTranslationService,
  ReasoningTranslationCapabilities,
  ReasoningTranslationErrorCode,
} from "@zcode/services";
import type { ReasoningTranslationProviderId } from "@zcode/shared";
import { useOptionalServices } from "@/hooks/useServices.js";
import {
  buildReasoningTranslationCacheKey,
  readReasoningTranslation,
  writeReasoningTranslation,
} from "./reasoningTranslationCache.js";
import { composeTranslatedParagraphs, planReasoningTranslation } from "./segmentReasoningText.js";

/** 显示层翻译的生效配置；缺省即关闭（与设置默认值一致）。 */
export interface ReasoningTranslationConfig {
  enabled: boolean;
  targetLanguage: string;
  provider: ReasoningTranslationProviderId;
}

export type ReasoningTranslationState = "off" | "idle" | "translating" | "ready" | "failed";

export interface ReasoningTranslationView {
  state: ReasoningTranslationState;
  /** 已译段落拼装后的正文；无译文时为空串，调用方应继续显示原文。 */
  translatedText: string;
  translatedCount: number;
  totalCount: number;
  /** 最近一次失败的稳定错误码；`configuration_required` 时 UI 显示"未配置"而不是"翻译失败"。 */
  failureCode: ReasoningTranslationErrorCode | null;
  retry: () => void;
}

/** 每个 Host 的能力探测只做一次：失败后本次会话不再重试探测。 */
const capabilitiesByService = new WeakMap<
  IReasoningTranslationService,
  Promise<ReasoningTranslationCapabilities | null>
>();

/**
 * 跨行并发闸门：思考块可能同时在多行展开，不限制会把端点和代理一起打满。
 * 行内仍然串行（保证拼装顺序与请求数可控）。
 */
const MAX_CONCURRENT_TRANSLATIONS = 3;
let activeTranslations = 0;
const translationWaiters: (() => void)[] = [];

async function acquireTranslationSlot(): Promise<void> {
  if (activeTranslations < MAX_CONCURRENT_TRANSLATIONS) {
    activeTranslations += 1;
    return;
  }
  await new Promise<void>((resolve) => translationWaiters.push(resolve));
  activeTranslations += 1;
}

function releaseTranslationSlot(): void {
  activeTranslations = Math.max(0, activeTranslations - 1);
  const next = translationWaiters.shift();
  if (next) next();
}

let requestSequence = 0;

function nextRequestId(): string {
  requestSequence += 1;
  return `reasoning-translation-${Date.now().toString(36)}-${requestSequence}`;
}

function probeCapabilities(
  service: IReasoningTranslationService,
): Promise<ReasoningTranslationCapabilities | null> {
  const cached = capabilitiesByService.get(service);
  if (cached) return cached;
  // 旧 Host 可能没有这个通道：探测失败按"不可用"处理，不让异常冒到渲染层。
  const pending = service.getCapabilities().catch(() => null);
  capabilitiesByService.set(service, pending);
  return pending;
}

/**
 * 思考块译文状态（规格：packages/ui/spec/reasoning-translation.md）。
 *
 * 只在调用方确认"行已展开"后才工作：折叠态不探测能力、不发请求。
 * 响应顺序不影响拼装：段落按下标合并，不按返回顺序拼接。
 */
export function useReasoningTranslation(params: {
  text: string;
  streaming: boolean;
  sessionKey: string;
  config: ReasoningTranslationConfig | undefined;
  /** 行已展开（由 Reasoning 折叠态提供）；false 时一律不发请求。 */
  active: boolean;
}): ReasoningTranslationView {
  const services = useOptionalServices();
  const service = services?.reasoningTranslationService;
  const [capabilities, setCapabilities] = useState<ReasoningTranslationCapabilities | null>(null);
  const [translations, setTranslations] = useState<Record<string, string>>({});
  const [failedKeys, setFailedKeys] = useState<Record<string, true>>({});
  const [failureCode, setFailureCode] = useState<ReasoningTranslationErrorCode | null>(null);
  const inflightRef = useRef(new Set<string>());
  const requestIdsRef = useRef(new Set<string>());
  const mountedRef = useRef(true);

  const enabled = Boolean(params.config?.enabled && service && params.active);
  const targetLanguage = params.config?.targetLanguage ?? "";
  const provider = params.config?.provider ?? "microsoft";

  const plan = useMemo(
    () =>
      planReasoningTranslation(params.text, {
        targetLanguage,
        streaming: params.streaming,
      }),
    [params.text, params.streaming, targetLanguage],
  );

  useEffect(() => {
    mountedRef.current = true;
    // 把 ref 容器取成局部别名：卸载时清理的必须是"这份"容器，而不是当时的 ref.current。
    const requestIds = requestIdsRef.current;
    const inflight = inflightRef.current;
    return () => {
      mountedRef.current = false;
      // 卸载即取消：收起、切会话、关闭开关都走这条路径。
      if (service) {
        for (const requestId of requestIds) {
          void service.cancel({ requestId }).catch(() => undefined);
        }
      }
      requestIds.clear();
      inflight.clear();
    };
  }, [service]);

  useEffect(() => {
    if (!enabled || !service) return;
    let disposed = false;
    void probeCapabilities(service).then((result) => {
      if (!disposed && mountedRef.current) setCapabilities(result);
    });
    return () => {
      disposed = true;
    };
  }, [enabled, service]);

  useEffect(() => {
    if (enabled || !service) return;
    // 收起或关闭开关：立即取消在途请求，避免为"看不见的结果"继续等和继续计费。
    const requestIds = [...requestIdsRef.current];
    requestIdsRef.current.clear();
    inflightRef.current.clear();
    for (const requestId of requestIds) {
      void service.cancel({ requestId }).catch(() => undefined);
    }
  }, [enabled, service]);

  const available = capabilities?.available === true;
  const cacheKeyOf = useCallback(
    (text: string) => buildReasoningTranslationCacheKey({ provider, targetLanguage, text }),
    [provider, targetLanguage],
  );
  const pendingKeys = useMemo(() => {
    if (!enabled || !available) return [] as string[];
    return plan.chunks
      .filter((chunk) => {
        const key = cacheKeyOf(chunk.text);
        return translations[key] === undefined && failedKeys[key] === undefined;
      })
      .map((chunk) => chunk.key);
    // pendingKeys 只用于触发调度；内容由 plan 决定。
  }, [enabled, available, plan, cacheKeyOf, translations, failedKeys]);

  const pendingSignature = pendingKeys.join(",");

  useEffect(() => {
    if (!enabled || !available || !service || pendingSignature.length === 0) return;
    let disposed = false;

    const run = async () => {
      for (const chunk of plan.chunks) {
        if (disposed || !mountedRef.current) return;
        const cacheKey = cacheKeyOf(chunk.text);
        if (inflightRef.current.has(cacheKey)) continue;
        const cached = readReasoningTranslation(params.sessionKey, cacheKey);
        if (cached !== undefined) {
          setTranslations((previous) =>
            previous[cacheKey] === cached ? previous : { ...previous, [cacheKey]: cached },
          );
          continue;
        }

        inflightRef.current.add(cacheKey);
        const requestId = nextRequestId();
        requestIdsRef.current.add(requestId);
        await acquireTranslationSlot();
        try {
          if (disposed || !mountedRef.current) return;
          const result = await service.translate({
            requestId,
            text: chunk.text,
            targetLanguage,
            provider,
          });
          if (disposed || !mountedRef.current) return;
          if (result.ok) {
            writeReasoningTranslation(params.sessionKey, cacheKey, result.text);
            setTranslations((previous) => ({ ...previous, [cacheKey]: result.text }));
          } else if (result.code !== "cancelled") {
            // cancelled 是用户自己的动作，不算失败，不显示重试。
            setFailureCode(result.code);
            setFailedKeys((previous) =>
              previous[cacheKey] === true ? previous : { ...previous, [cacheKey]: true },
            );
          }
        } catch {
          if (!disposed && mountedRef.current) {
            setFailureCode("network");
            setFailedKeys((previous) =>
              previous[cacheKey] === true ? previous : { ...previous, [cacheKey]: true },
            );
          }
        } finally {
          releaseTranslationSlot();
          inflightRef.current.delete(cacheKey);
          requestIdsRef.current.delete(requestId);
        }
      }
    };

    void run();
    // 文本增长时不取消在途请求：只补新出现的段落。
    return () => {
      disposed = true;
    };
  }, [
    enabled,
    available,
    service,
    pendingSignature,
    plan,
    provider,
    targetLanguage,
    params.sessionKey,
    cacheKeyOf,
  ]);

  const translationMap = useMemo(() => {
    const map = new Map<string, string>();
    for (const chunk of plan.chunks) {
      const value = translations[cacheKeyOf(chunk.text)];
      if (value !== undefined) map.set(chunk.key, value);
    }
    return map;
  }, [plan, translations, cacheKeyOf]);

  const translatedCount = translationMap.size;
  const totalCount = plan.chunks.length;
  const failedCount = Object.keys(failedKeys).length;

  const translatedText = useMemo(
    () => composeTranslatedParagraphs(plan, translationMap),
    [plan, translationMap],
  );

  const retry = useCallback(() => {
    setFailedKeys({});
    setFailureCode(null);
  }, []);

  let state: ReasoningTranslationState;
  if (!enabled || !available) state = "off";
  else if (totalCount === 0) state = "idle";
  else if (translatedCount === totalCount) state = "ready";
  else if (failedCount > 0) state = "failed";
  else state = "translating";

  return {
    state,
    translatedText,
    translatedCount,
    totalCount,
    failureCode: failedCount > 0 ? failureCode : null,
    retry,
  };
}
