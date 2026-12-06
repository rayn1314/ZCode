import { describe, expect, it } from "vitest";

import type { ProviderSettingsView } from "@zcode/services";
import { buildContextWindowPersistDraft } from "../src/lib/contextWindowPersist.js";

function createView(): ProviderSettingsView {
  return {
    revision: 17,
    providerTemplates: [],
    providerOrder: [],
    providers: [
      {
        providerId: "p1",
        providerName: "P1",
        templateId: "custom",
        enabled: true,
        executable: true,
        effectiveConfig: { id: "p1" },
        issues: [],
        models: [
          {
            kind: "model",
            modelId: "m1",
            builtin: false,
            effectiveBuiltinConfig: { id: "m1" },
            personalExactConfig: {
              id: "m1",
              properties: { contextWindow: 100_000, maxOutputTokens: 8_000 },
            },
            useRecommendedConfig: false,
            effectiveConfig: { id: "m1" },
            enabled: true,
            executable: true,
            selectable: true,
            issues: [],
          },
        ],
      },
    ],
  } as unknown as ProviderSettingsView;
}

describe("buildContextWindowPersistDraft", () => {
  it("overwrites only contextWindow and keeps other personal fields", () => {
    const view = createView();
    const draft = buildContextWindowPersistDraft({
      view,
      providerId: "p1",
      modelId: "m1",
      windowTokens: 200_000,
    });
    expect(draft).not.toBeNull();
    expect(draft?.personalConfig).toEqual({
      id: "m1",
      properties: { contextWindow: 200_000, maxOutputTokens: 8_000 },
    });
    expect(draft?.basedOnRevision).toBe(17);
    expect(draft?.useRecommendedConfig).toBe(false);
    expect(draft?.originalModelId).toBe("m1");
    expect(draft?.nextModelId).toBe("m1");
  });

  it("creates a sparse overlay when the model has no personal config", () => {
    const view = createView();
    delete (view.providers[0].models[0] as { personalExactConfig?: unknown }).personalExactConfig;
    const draft = buildContextWindowPersistDraft({
      view,
      providerId: "p1",
      modelId: "m1",
      windowTokens: 42_500.9,
    });
    expect(draft?.personalConfig).toEqual({ properties: { contextWindow: 42_500 } });
    // 无 personal overlay 时仍沿用 View 的推荐配置开关，不能在这里改语义。
    expect(draft?.useRecommendedConfig).toBe(false);
  });

  it("does not mutate the source view", () => {
    const view = createView();
    buildContextWindowPersistDraft({
      view,
      providerId: "p1",
      modelId: "m1",
      windowTokens: 200_000,
    });
    expect(
      (view.providers[0].models[0].personalExactConfig as { properties: { contextWindow: number } })
        .properties.contextWindow,
    ).toBe(100_000);
  });

  it("refuses unknown models and invalid tokens", () => {
    const view = createView();
    expect(
      buildContextWindowPersistDraft({
        view,
        providerId: "p1",
        modelId: "missing",
        windowTokens: 1,
      }),
    ).toBeNull();
    expect(
      buildContextWindowPersistDraft({
        view,
        providerId: "missing",
        modelId: "m1",
        windowTokens: 1,
      }),
    ).toBeNull();
    expect(
      buildContextWindowPersistDraft({ view, providerId: "p1", modelId: "m1", windowTokens: 0 }),
    ).toBeNull();
    expect(
      buildContextWindowPersistDraft({
        view,
        providerId: "p1",
        modelId: "m1",
        windowTokens: Number.NaN,
      }),
    ).toBeNull();
  });
});
