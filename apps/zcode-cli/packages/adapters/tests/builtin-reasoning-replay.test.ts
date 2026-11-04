import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import { parseZCodeBuiltinModelConfigRules } from "@zcode/provider";

// DeepSeek 的 thinking mode 在带 tools 的请求里要求历史中每一条 assistant 消息都
// 回传 reasoning_content（官方文档明示「even for turns where the model did not
// perform a tool call」），缺失即 400。ZCode 是 Agent，每轮都带 tools，因此
// 所有 DeepSeek 的 openai-chat-completions 规则都必须声明回放。
//
// 声明必须挂在 modelApiRules 而不是 modelRules：DeepSeek 同时走 anthropic-messages
// （thinking block + signature），在那种协议下补 reasoning_content 会破坏签名回放。
describe("builtin provider config reasoning replay", () => {
  const releaseUrl = new URL(
    "../../../../../config/provider/zcode-builtin.json",
    import.meta.url,
  );
  const testUrl = new URL(
    "../../../../../config/provider/zcode-builtin.test.json",
    import.meta.url,
  );

  async function resolveFor(url: URL, modelId: string, apiType: string) {
    const release = JSON.parse(await readFile(url, "utf8"));
    return parseZCodeBuiltinModelConfigRules(release.config.modelConfigRules).resolve({
      providerId: "fixture",
      baseUrl: "https://api.example.com/v1",
      modelId,
      apiType,
    });
  }

  it.each([
    "deepseek-v4-flash",
    "deepseek-v4-pro",
    "deepseek-flash",
    "deepseek-v4.1-flash",
    "deepseek-v4-1-flash",
  ])("declares reasoning replay for %s over chat-completions", async (modelId) => {
    const config = await resolveFor(releaseUrl, modelId, "openai-chat-completions");
    expect(config.properties.toJSON().reasoningReplay).toEqual({
      field: "reasoning_content",
      required: true,
    });
  });

  it("does not declare reasoning replay for the same model over anthropic-messages", async () => {
    // 同一个 DeepSeek 走 Anthropic 协议时用 thinking block + signature，
    // 补 reasoning_content 既无意义也会破坏签名回放。
    const config = await resolveFor(releaseUrl, "deepseek-v4.1-flash", "anthropic-messages");
    expect(config.properties.toJSON().reasoningReplay).toBeUndefined();
  });

  it("keeps the test-environment variant in sync", async () => {
    const config = await resolveFor(testUrl, "deepseek-v4.1-flash", "openai-chat-completions");
    expect(config.properties.toJSON().reasoningReplay).toEqual({
      field: "reasoning_content",
      required: true,
    });
  });
});
