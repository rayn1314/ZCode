import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { createReasoningTranslationService } from "../src/reasoning-translation/reasoningTranslationService.js";

/** 微软端点的最小成功响应：只要结构里能取到 translations[].text 即可。 */
function microsoftResponse(text: string): Response {
  return new Response(JSON.stringify([{ translations: [{ text, to: "zh-Hans" }] }]), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

/** 内存凭据仓库：键名形态与 Host 侧一致（reasoning-translation.<provider>.<field>）。 */
function createCredentialStore(initial: Record<string, string> = {}) {
  const values: Record<string, string> = { ...initial };
  return {
    values,
    load: async (key: string) => values[key] ?? null,
    save: async (key: string, value: string) => {
      values[key] = value;
    },
    delete: async (key: string) => {
      delete values[key];
    },
  };
}

describe("reasoningTranslationService", () => {
  it("没有出站通道时报告不可用并拒绝翻译", async () => {
    const service = createReasoningTranslationService();
    await expect(service.getCapabilities()).resolves.toMatchObject({ available: false });
    await expect(
      service.translate({ requestId: "r1", text: "hello world", targetLanguage: "zh-Hans" }),
    ).resolves.toEqual({ ok: false, code: "unavailable" });
  });

  it("超过上限或空文本在发请求前就拒绝", async () => {
    const fetchImpl = vi.fn<typeof fetch>();
    const service = createReasoningTranslationService({ fetch: fetchImpl, maxTextChars: 10 });
    await expect(
      service.translate({ requestId: "r1", text: "   ", targetLanguage: "zh-Hans" }),
    ).resolves.toEqual({ ok: false, code: "empty_text" });
    await expect(
      service.translate({ requestId: "r2", text: "12345678901", targetLanguage: "zh-Hans" }),
    ).resolves.toEqual({ ok: false, code: "input_too_long" });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("相同文本并发只打一次端点", async () => {
    const fetchImpl = vi.fn(async () => microsoftResponse("你好"));
    const service = createReasoningTranslationService({ fetch: fetchImpl });
    const [first, second] = await Promise.all([
      service.translate({ requestId: "r1", text: "hello world", targetLanguage: "zh-Hans" }),
      service.translate({ requestId: "r2", text: "hello world", targetLanguage: "zh-Hans" }),
    ]);
    expect(first).toEqual({ ok: true, text: "你好" });
    expect(second).toEqual({ ok: true, text: "你好" });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("目标语言不同不会共用同一次请求", async () => {
    const fetchImpl = vi.fn(async () => microsoftResponse("x"));
    const service = createReasoningTranslationService({ fetch: fetchImpl });
    await Promise.all([
      service.translate({ requestId: "r1", text: "hello", targetLanguage: "zh-Hans" }),
      service.translate({ requestId: "r2", text: "hello", targetLanguage: "ja" }),
    ]);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it("取消只结束调用方等待，失败分类是 cancelled", async () => {
    let release: (() => void) | undefined;
    const fetchImpl = vi.fn(
      (_input: RequestInfo | URL, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(new Error("aborted")));
          release = () => reject(new Error("never"));
        }),
    );
    const service = createReasoningTranslationService({ fetch: fetchImpl as typeof fetch });
    const pending = service.translate({
      requestId: "r1",
      text: "hello world",
      targetLanguage: "zh-Hans",
    });
    await service.cancel({ requestId: "r1" });
    await expect(pending).resolves.toEqual({ ok: false, code: "cancelled" });
    release?.();
  });

  it("限流与非法响应映射到稳定错误码", async () => {
    const rateLimited = createReasoningTranslationService({
      fetch: vi.fn(async () => new Response("{}", { status: 429 })) as unknown as typeof fetch,
    });
    await expect(
      rateLimited.translate({ requestId: "r1", text: "hello world", targetLanguage: "zh-Hans" }),
    ).resolves.toEqual({ ok: false, code: "rate_limited" });

    const invalid = createReasoningTranslationService({
      fetch: vi.fn(
        async () => new Response("not-json", { status: 200 }),
      ) as unknown as typeof fetch,
    });
    await expect(
      invalid.translate({ requestId: "r2", text: "hello world", targetLanguage: "zh-Hans" }),
    ).resolves.toEqual({ ok: false, code: "invalid_response" });
  });

  it("microsoft 端点：请求体是字符串数组，按真实响应形状取译文", async () => {
    const calls: { url: string; init?: RequestInit }[] = [];
    const fetchImpl = vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
      calls.push({ url: String(url), init });
      return new Response(
        JSON.stringify([
          {
            detectedLanguage: { language: "en", score: 1 },
            translations: [{ text: "我需要先看仓库结构。", to: "zh-Hans" }],
          },
        ]),
        { status: 200 },
      );
    });
    const service = createReasoningTranslationService({ fetch: fetchImpl as typeof fetch });

    const result = await service.translate({
      requestId: "r1",
      text: "I need to check the repository layout first.",
      targetLanguage: "zh-Hans",
    });

    expect(result).toEqual({ ok: true, text: "我需要先看仓库结构。" });
    expect(calls[0]?.url).toBe(
      "https://edge.microsoft.com/translate/translatetext?from=&to=zh-Hans",
    );
    // 端点只收字符串数组；这里锁住形状，避免有人改回 `[{ Text }]` 后被 400 打回。
    expect(JSON.parse(String(calls[0]?.init?.body))).toEqual([
      "I need to check the repository layout first.",
    ]);
  });

  it("google 端点：拼接分段译文而不是只取第一段", async () => {
    const fetchImpl = vi.fn(async () =>
      Promise.resolve(
        new Response(
          JSON.stringify([
            [
              ["先看仓库结构。", "check layout"],
              ["再确认会话状态。", "then state"],
            ],
            null,
            "en",
          ]),
          { status: 200 },
        ),
      ),
    );
    const service = createReasoningTranslationService({ fetch: fetchImpl as typeof fetch });

    await expect(
      service.translate({
        requestId: "r1",
        text: "check layout then state",
        targetLanguage: "zh-Hans",
        provider: "google",
      }),
    ).resolves.toEqual({ ok: true, text: "先看仓库结构。再确认会话状态。" });
  });
});

describe("reasoningTranslationService 服务配置", () => {
  it("匿名服务恒为已就绪；需要 Key 的服务缺字段时报告需配置且不发请求", async () => {
    const fetchImpl = vi.fn(async () => microsoftResponse("x"));
    const credentials = createCredentialStore();
    const service = createReasoningTranslationService({
      fetch: fetchImpl as typeof fetch,
      credentials,
    });

    const capabilities = await service.getCapabilities();
    const byId = Object.fromEntries(capabilities.providers.map((state) => [state.id, state]));
    expect(byId.microsoft).toEqual({ id: "microsoft", ready: true, missingFields: [] });
    expect(byId.deepl).toEqual({ id: "deepl", ready: false, missingFields: ["apiKey"] });
    // Azure 两个字段都必填，缺一个也不算就绪。
    expect(byId.azure?.missingFields).toEqual(["apiKey", "region"]);

    await expect(
      service.translate({
        requestId: "r1",
        text: "hello world",
        targetLanguage: "zh-Hans",
        provider: "deepl",
      }),
    ).resolves.toEqual({ ok: false, code: "configuration_required" });
    expect(fetchImpl).not.toHaveBeenCalled();

    // 保存后立刻变就绪，清除后回到需配置。
    await service.saveProviderConfiguration({ provider: "deepl", values: { apiKey: "k:fx" } });
    expect((await service.getCapabilities()).providers.find((s) => s.id === "deepl")?.ready).toBe(
      true,
    );
    await service.clearProviderConfiguration({ provider: "deepl" });
    expect((await service.getCapabilities()).providers.find((s) => s.id === "deepl")?.ready).toBe(
      false,
    );
  });

  it("deepl：`:fx` key 走 free 端点，语言代码大写化", async () => {
    const calls: { url: string; init?: RequestInit }[] = [];
    const fetchImpl = vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
      calls.push({ url: String(url), init });
      return new Response(JSON.stringify({ translations: [{ text: "甲" }] }), { status: 200 });
    });
    const service = createReasoningTranslationService({
      fetch: fetchImpl as typeof fetch,
      credentials: createCredentialStore({ "reasoning-translation.deepl.apiKey": "abc:fx" }),
    });

    await expect(
      service.translate({
        requestId: "r1",
        text: "hello world",
        targetLanguage: "zh-Hans",
        provider: "deepl",
      }),
    ).resolves.toEqual({ ok: true, text: "甲" });
    expect(calls[0]?.url).toBe("https://api-free.deepl.com/v2/translate");
    const headers = calls[0]?.init?.headers as Record<string, string> | undefined;
    expect(headers?.authorization).toBe("DeepL-Auth-Key abc:fx");
    expect(JSON.parse(String(calls[0]?.init?.body))).toEqual({
      text: ["hello world"],
      target_lang: "ZH",
    });
  });

  it("azure：region 决定是否走中国区端点，并带上鉴权头", async () => {
    const calls: { url: string; init?: RequestInit }[] = [];
    const fetchImpl = vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
      calls.push({ url: String(url), init });
      return new Response(JSON.stringify([{ translations: [{ text: "甲" }] }]), { status: 200 });
    });
    const service = createReasoningTranslationService({
      fetch: fetchImpl as typeof fetch,
      credentials: createCredentialStore({
        "reasoning-translation.azure.apiKey": "key",
        "reasoning-translation.azure.region": "chinaeast2",
      }),
    });

    await expect(
      service.translate({
        requestId: "r1",
        text: "hello world",
        targetLanguage: "zh-Hans",
        provider: "azure",
      }),
    ).resolves.toEqual({ ok: true, text: "甲" });
    expect(calls[0]?.url).toBe(
      "https://api.translator.azure.cn/translate?api-version=3.0&to=zh-Hans",
    );
    const headers = calls[0]?.init?.headers as Record<string, string>;
    expect(headers["Ocp-Apim-Subscription-Key"]).toBe("key");
    expect(headers["Ocp-Apim-Subscription-Region"]).toBe("chinaeast2");
  });

  it("libretranslate：地址来自配置，未填地址时不发请求", async () => {
    const fetchImpl = vi.fn(
      async (_url: RequestInfo | URL, _init?: RequestInit) =>
        new Response(JSON.stringify({ translatedText: "甲" }), { status: 200 }),
    );
    const service = createReasoningTranslationService({
      fetch: fetchImpl as typeof fetch,
      credentials: createCredentialStore({
        "reasoning-translation.libretranslate.baseUrl": "http://127.0.0.1:5000/",
      }),
    });

    await expect(
      service.translate({
        requestId: "r1",
        text: "hello world",
        targetLanguage: "zh-Hans",
        provider: "libretranslate",
      }),
    ).resolves.toEqual({ ok: true, text: "甲" });
    expect(String(fetchImpl.mock.calls[0]?.[0])).toBe("http://127.0.0.1:5000/translate");
    expect(JSON.parse(String(fetchImpl.mock.calls[0]?.[1]?.body))).toMatchObject({
      q: "hello world",
      source: "auto",
      target: "zh",
    });
  });

  it("baidu：签名为 md5(appid+q+salt+secret)，语言代码走百度体系", async () => {
    let body = "";
    const fetchImpl = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
      body = String(init?.body);
      return new Response(
        JSON.stringify({ from: "en", to: "cht", trans_result: [{ src: "a", dst: "甲" }] }),
        { status: 200 },
      );
    });
    const service = createReasoningTranslationService({
      fetch: fetchImpl as typeof fetch,
      credentials: createCredentialStore({
        "reasoning-translation.baidu.appId": "app",
        "reasoning-translation.baidu.secretKey": "secret",
      }),
    });

    await expect(
      service.translate({
        requestId: "r1",
        text: "hello world",
        targetLanguage: "zh-Hant",
        provider: "baidu",
      }),
    ).resolves.toEqual({ ok: true, text: "甲" });

    const params = new URLSearchParams(body);
    expect(params.get("to")).toBe("cht");
    expect(params.get("appid")).toBe("app");
    const expectedSign = createHash("md5")
      .update(`apphello world${params.get("salt")}secret`, "utf8")
      .digest("hex");
    expect(params.get("sign")).toBe(expectedSign);
  });

  it("tencent：带 TC3 鉴权头与 Action，按 TargetText 取译文", async () => {
    const calls: { url: string; init?: RequestInit }[] = [];
    const fetchImpl = vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
      calls.push({ url: String(url), init });
      return new Response(JSON.stringify({ Response: { TargetText: "甲" } }), { status: 200 });
    });
    const service = createReasoningTranslationService({
      fetch: fetchImpl as typeof fetch,
      credentials: createCredentialStore({
        "reasoning-translation.tencent.secretId": "id",
        "reasoning-translation.tencent.secretKey": "key",
      }),
    });

    await expect(
      service.translate({
        requestId: "r1",
        text: "hello world",
        targetLanguage: "zh-Hant",
        provider: "tencent",
      }),
    ).resolves.toEqual({ ok: true, text: "甲" });

    expect(calls[0]?.url).toBe("https://tmt.tencentcloudapi.com");
    const headers = calls[0]?.init?.headers as Record<string, string>;
    expect(headers["X-TC-Action"]).toBe("TextTranslate");
    expect(headers["X-TC-Region"]).toBe("ap-guangzhou");
    expect(headers.authorization.startsWith("TC3-HMAC-SHA256 Credential=id/")).toBe(true);
    expect(JSON.parse(String(calls[0]?.init?.body))).toMatchObject({
      SourceText: "hello world",
      Source: "auto",
      Target: "zh-TW",
    });
  });

  it("aliyun：GET 查询串带签名与 Action，按 Data.Translated 取译文", async () => {
    const urls: string[] = [];
    const fetchImpl = vi.fn(async (url: RequestInfo | URL) => {
      urls.push(String(url));
      return new Response(JSON.stringify({ Code: "200", Data: { Translated: "甲" } }), {
        status: 200,
      });
    });
    const service = createReasoningTranslationService({
      fetch: fetchImpl as typeof fetch,
      credentials: createCredentialStore({
        "reasoning-translation.aliyun.accessKeyId": "id",
        "reasoning-translation.aliyun.accessKeySecret": "secret",
      }),
    });

    await expect(
      service.translate({
        requestId: "r1",
        text: "hello world",
        targetLanguage: "zh-Hant",
        provider: "aliyun",
      }),
    ).resolves.toEqual({ ok: true, text: "甲" });

    const url = new URL(urls[0] ?? "");
    expect(url.searchParams.get("Action")).toBe("TranslateGeneral");
    expect(url.searchParams.get("TargetLanguage")).toBe("zh-tw");
    expect(url.searchParams.get("SourceText")).toBe("hello world");
    expect(url.searchParams.get("Signature")?.length).toBeGreaterThan(0);
  });

  it("鉴权失败映射到 configuration_required，引导用户去设置里改", async () => {
    const service = createReasoningTranslationService({
      fetch: vi.fn(async () => new Response("{}", { status: 401 })) as unknown as typeof fetch,
      credentials: createCredentialStore({ "reasoning-translation.deepl.apiKey": "bad" }),
    });
    await expect(
      service.translate({
        requestId: "r1",
        text: "hello world",
        targetLanguage: "zh-Hans",
        provider: "deepl",
      }),
    ).resolves.toEqual({ ok: false, code: "configuration_required" });
  });
});
