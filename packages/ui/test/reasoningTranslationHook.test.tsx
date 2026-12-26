// @vitest-environment jsdom
import { cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { IReasoningTranslationService, ReasoningTranslationResult } from "@zcode/services";
import { ServiceProvider } from "@/hooks/useServices.js";
import type { IServiceAccessor } from "@zcode/services";
import { resetReasoningTranslationCache } from "@/v4/reasoningTranslation/reasoningTranslationCache.js";
import {
  useReasoningTranslation,
  type ReasoningTranslationConfig,
} from "@/v4/reasoningTranslation/useReasoningTranslation.js";

const FIRST_PARAGRAPH =
  "I need to check the repository layout first, then decide which module owns the session state.";
const SECOND_PARAGRAPH =
  "After that I will verify the protocol schema so the new field does not break existing snapshots.";

const ENABLED_CONFIG: ReasoningTranslationConfig = {
  enabled: true,
  targetLanguage: "zh-Hans",
  provider: "microsoft",
};

function createFakeService(
  handler: (text: string) => Promise<ReasoningTranslationResult>,
): IReasoningTranslationService & { translateMock: ReturnType<typeof vi.fn> } {
  const translateMock = vi.fn(handler);
  return {
    translateMock,
    getCapabilities: async () => ({
      available: true,
      providers: [{ id: "microsoft", ready: true, missingFields: [] }],
      maxTextChars: 3000,
    }),
    translate: async (params) => translateMock(params.text),
    cancel: async () => undefined,
    saveProviderConfiguration: async () => undefined,
    clearProviderConfiguration: async () => undefined,
  };
}

function renderTranslationHook(params: {
  service: IReasoningTranslationService;
  text: string;
  config: ReasoningTranslationConfig | undefined;
  streaming?: boolean;
  sessionKey?: string;
}) {
  const services = {
    reasoningTranslationService: params.service,
  } as unknown as IServiceAccessor;
  return renderHook(
    () =>
      useReasoningTranslation({
        text: params.text,
        streaming: params.streaming ?? false,
        sessionKey: params.sessionKey ?? "session-a",
        config: params.config,
        active: true,
      }),
    {
      wrapper: ({ children }) => <ServiceProvider services={services}>{children}</ServiceProvider>,
    },
  );
}

beforeEach(() => {
  resetReasoningTranslationCache();
});

afterEach(() => {
  cleanup();
});

describe("useReasoningTranslation", () => {
  it("开关关闭时不探测能力也不发请求", async () => {
    const service = createFakeService(async () => ({ ok: true, text: "译文" }));
    const getCapabilities = vi.spyOn(service, "getCapabilities");
    const { result } = renderTranslationHook({
      service,
      text: FIRST_PARAGRAPH,
      config: undefined,
    });

    await Promise.resolve();
    expect(result.current.state).toBe("off");
    expect(getCapabilities).not.toHaveBeenCalled();
    expect(service.translateMock).not.toHaveBeenCalled();
  });

  it("逐段请求并在全部完成后给出拼装译文", async () => {
    const service = createFakeService(async (text) => ({ ok: true, text: `译:${text.length}` }));
    const { result } = renderTranslationHook({
      service,
      text: `${FIRST_PARAGRAPH}\n\n${SECOND_PARAGRAPH}`,
      config: ENABLED_CONFIG,
    });

    await waitFor(() => expect(result.current.state).toBe("ready"));
    expect(service.translateMock).toHaveBeenCalledTimes(2);
    expect(result.current.translatedText).toBe(
      `译:${FIRST_PARAGRAPH.length}\n\n译:${SECOND_PARAGRAPH.length}`,
    );
  });

  it("已经是中文的段落不发请求", async () => {
    const service = createFakeService(async () => ({ ok: true, text: "x" }));
    const { result } = renderTranslationHook({
      service,
      text: "我需要先看一下仓库的目录结构，再确认会话状态到底由哪个模块持有，避免重复实现一份状态。",
      config: ENABLED_CONFIG,
    });

    await waitFor(() => expect(result.current.state).toBe("idle"));
    expect(service.translateMock).not.toHaveBeenCalled();
  });

  it("失败进入可重试状态，重试成功后恢复", async () => {
    let attempt = 0;
    const service = createFakeService(async () => {
      attempt += 1;
      return attempt === 1 ? { ok: false, code: "timeout" } : { ok: true, text: "译文" };
    });
    const { result } = renderTranslationHook({
      service,
      text: FIRST_PARAGRAPH,
      config: ENABLED_CONFIG,
    });

    await waitFor(() => expect(result.current.state).toBe("failed"));
    result.current.retry();
    await waitFor(() => expect(result.current.state).toBe("ready"));
    expect(service.translateMock).toHaveBeenCalledTimes(2);
  });

  it("取消不算失败，不显示重试", async () => {
    const service = createFakeService(async () => ({ ok: false, code: "cancelled" }));
    const { result } = renderTranslationHook({
      service,
      text: FIRST_PARAGRAPH,
      config: ENABLED_CONFIG,
    });

    await waitFor(() => expect(result.current.state).toBe("translating"));
    await Promise.resolve();
    expect(result.current.state).not.toBe("failed");
  });

  it("同一会话重新挂载直接复用缓存，不再请求", async () => {
    const service = createFakeService(async () => ({ ok: true, text: "译文" }));
    const first = renderTranslationHook({
      service,
      text: FIRST_PARAGRAPH,
      config: ENABLED_CONFIG,
    });
    await waitFor(() => expect(first.result.current.state).toBe("ready"));
    first.unmount();
    expect(service.translateMock).toHaveBeenCalledTimes(1);

    const second = renderTranslationHook({
      service,
      text: FIRST_PARAGRAPH,
      config: ENABLED_CONFIG,
    });
    await waitFor(() => expect(second.result.current.state).toBe("ready"));
    expect(service.translateMock).toHaveBeenCalledTimes(1);
  });
});
