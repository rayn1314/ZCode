import { describe, expect, it } from "vitest";

import type { Model } from "../src/runtime/deps.js";
import { getAutoCompactThreshold } from "../src/compact/index.js";
import { resolveRuntimeCompactPolicyConfig } from "../src/runtime/methods/compact-policy-config.js";
import {
  getContextWindowState,
  normalizeContextWindowOverride,
  setContextWindowOverride,
  withContextWindowOverride,
} from "../src/runtime/methods/model-context-window.js";
import { setSessionModelSelection } from "../src/runtime/methods/config.js";
import type { AgentRuntimeInternal } from "../src/runtime/internal.js";

function createBaseModel(contextWindow: number): Model {
  const model = {
    providerId: "test-provider",
    modelId: "test-model",
    properties: { contextWindow },
    optionSpecs: {
      maxOutputTokens: { max: 64_000 },
      reasoningLevel: { values: [], defaultLevel: "" },
    },
    options: {},
    bind: () => model,
    generateText: async () => ({ content: "ok" }),
    streamText: async function* streamText() {
      // 空流即可：本用例只断言委托关系。
    },
  } as unknown as Model;
  return model;
}

function createInternalStub(overrides: Partial<AgentRuntimeInternal> = {}) {
  const internal = {
    sessionContextWindowOverride: null as number | null,
    sessionModelSelection: { providerId: "test-provider", modelId: "test-model" },
    modelFactory: ({ selection }: { selection: { providerId: string; modelId: string } }) =>
      createBaseModel(selection.modelId === "test-model" ? 200_000 : 64_000),
    ...overrides,
  };
  return internal;
}

describe("context window override wrapper", () => {
  it("replaces only properties.contextWindow and keeps identity and delegation", async () => {
    const base = createBaseModel(200_000);
    const wrapped = withContextWindowOverride(base, 220_000);
    expect(wrapped).not.toBe(base);
    expect(wrapped.properties.contextWindow).toBe(220_000);
    expect(wrapped.providerId).toBe(base.providerId);
    expect(wrapped.modelId).toBe(base.modelId);
    expect(wrapped.optionSpecs).toBe(base.optionSpecs);
  });

  it("keeps the override after bind()", () => {
    const base = createBaseModel(200_000);
    const bound = withContextWindowOverride(base, 220_000).bind({ maxOutputTokens: 8_000 });
    // 内层 bind 返回新句柄时必须延续覆盖；返回同一句柄时直接复用包装。
    expect(bound.properties.contextWindow).toBe(220_000);
  });

  it("feeds the overridden window into compact policy composition", () => {
    const config = { compact: { bufferTokens: 13_000 } };
    const wrapped = withContextWindowOverride(createBaseModel(200_000), 220_000);
    const policy = resolveRuntimeCompactPolicyConfig(config, wrapped);
    expect(policy.contextWindow).toBe(220_000);
    // 阈值公式与 compact/policy 同源：220000 − min(64000, 21000) − 13000。
    expect(getAutoCompactThreshold(policy)).toBe(186_000);
  });
});

describe("normalizeContextWindowOverride", () => {
  it("treats null and invalid values as no override", () => {
    expect(normalizeContextWindowOverride(null)).toBeNull();
    expect(normalizeContextWindowOverride(Number.NaN)).toBeNull();
    expect(normalizeContextWindowOverride(0)).toBeNull();
    expect(normalizeContextWindowOverride(-1)).toBeNull();
  });

  it("floors positive values", () => {
    expect(normalizeContextWindowOverride(123_456.9)).toBe(123_456);
  });
});

describe("runtime session context window state", () => {
  it("reports model window and override-first effective window", () => {
    const internal = createInternalStub();
    const state = getContextWindowState.call(internal as unknown as AgentRuntimeInternal);
    expect(state.modelWindow).toBe(200_000);
    expect(state.effectiveWindow).toBe(200_000);

    setContextWindowOverride.call(internal as unknown as AgentRuntimeInternal, 220_000);
    expect(internal.sessionContextWindowOverride).toBe(220_000);
    const overridden = getContextWindowState.call(internal as unknown as AgentRuntimeInternal);
    expect(overridden.effectiveWindow).toBe(220_000);
  });

  it("clears the override when the session model identity changes", () => {
    const internal = createInternalStub({ sessionContextWindowOverride: 220_000 });
    setSessionModelSelection.call(internal as unknown as AgentRuntimeInternal, {
      providerId: "other-provider",
      modelId: "other-model",
    });
    expect(internal.sessionContextWindowOverride).toBeNull();
  });

  it("keeps the override when only the reasoning level changes", () => {
    const internal = createInternalStub({ sessionContextWindowOverride: 220_000 });
    setSessionModelSelection.call(internal as unknown as AgentRuntimeInternal, {
      providerId: "test-provider",
      modelId: "test-model",
      options: { reasoningLevel: "high" },
    });
    expect(internal.sessionContextWindowOverride).toBe(220_000);
  });
});
