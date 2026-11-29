import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { isStartPlanModelProviderId } from "@zcode/shared";
import type { AccountProviderStates } from "../src/account-provider-state.js";
import {
  ModelConfigRules,
  ProviderConfigMap,
  ProviderConfigResolver,
  ProviderRegistry,
  parseAccountProviderConfigMap,
  parseZCodeBuiltinModelConfigRules,
  parseZCodeBuiltinProviderConfigRules,
  resolveEffectiveModelSelection,
  type ProviderRegistryView,
} from "../src/index.js";
import type { ModelSelectionProviderKind } from "../src/effective-model-selection.js";

// 预约期模型目录的裁决口径是静态 built-in 配置（spec 开放问题 1），
// 直接用仓库里的 zcode-builtin.json 作为夹具，模型配置解析与 Registry 同源。
const builtinConfig = JSON.parse(
  readFileSync(
    fileURLToPath(new URL("../../../config/provider/zcode-builtin.json", import.meta.url)),
    "utf8",
  ),
) as {
  config: {
    providerConfigRules: unknown;
    modelConfigRules: unknown;
  };
};

function builtinLayers() {
  const { providers, providerTemplates } = parseZCodeBuiltinProviderConfigRules(
    builtinConfig.config.providerConfigRules,
  );
  const modelRules = parseZCodeBuiltinModelConfigRules(builtinConfig.config.modelConfigRules);
  return { providers, providerTemplates, modelRules };
}

function classify(providerId: string): ModelSelectionProviderKind {
  if (isStartPlanModelProviderId(providerId)) return "start-plan";
  return providerId.startsWith("account:") ? "account-plan" : "ordinary";
}

interface AccountOverlay {
  readonly builtinModelIds?: readonly string[];
  readonly entitled?: boolean;
}

function buildRegistryView(
  states: AccountProviderStates,
  overlays: Readonly<Record<string, AccountOverlay>> = {},
): ProviderRegistryView {
  const { providers, providerTemplates, modelRules } = builtinLayers();
  const resolution = new ProviderConfigResolver().resolve({
    zcodeBuiltinProviders: providers,
    zcodeBuiltinProviderTemplates: providerTemplates,
    personalProviders: ProviderConfigMap.empty(),
    zcodeBuiltinModelRules: modelRules,
    personalModels: ModelConfigRules.empty(),
    accountProviders: parseAccountProviderConfigMap(
      Object.fromEntries(
        Object.keys(states).map((providerId) => [
          providerId,
          {
            builtinModelIds: overlays[providerId]?.builtinModelIds ?? [],
            access: { type: "zhipu-account", entitled: overlays[providerId]?.entitled ?? false },
          },
        ]),
      ),
    ),
    accountStates: states,
  });
  const registry = new ProviderRegistry();
  registry.replace(resolution.registryProviders, "test");
  return registry.getView();
}

function resolve(
  states: AccountProviderStates,
  selection: { providerId: string; modelId: string; reasoningLevel?: string },
  options: {
    overlays?: Readonly<Record<string, AccountOverlay>>;
    reservationCatalog?: boolean;
  } = {},
) {
  const { providers } = builtinLayers();
  return resolveEffectiveModelSelection({
    selection: {
      providerId: selection.providerId,
      modelId: selection.modelId,
      ...(selection.reasoningLevel
        ? { options: { reasoningLevel: selection.reasoningLevel } }
        : {}),
    },
    registry: buildRegistryView(states, options.overlays),
    accountStates: states,
    classifyProvider: classify,
    // 预约目录与 ModelSelectionFacade.getView 同源：静态 built-in 的 builtinModelIds。
    ...(options.reservationCatalog === false
      ? {}
      : {
          startPlanReservationModels: (providerId: string) =>
            providers.get(providerId)?.builtinModelIds ?? undefined,
        }),
  });
}

const EFFECTIVE_AT = 1_900_000_000;

const pendingStartPlan: AccountProviderStates = {
  "account:zai-start-plan": {
    availability: "pending",
    entitled: false,
    current: true,
    effectiveAt: EFFECTIVE_AT,
  },
};

describe("resolveEffectiveModelSelection 的 start-plan 分支", () => {
  it("pending + effectiveAt 且 Registry 无该 provider 时返回新码与生效时间", () => {
    const result = resolve(pendingStartPlan, {
      providerId: "account:zai-start-plan",
      modelId: "GLM-5.3-Flash",
    });
    expect(result.effectiveSelection).toBeNull();
    expect(result.selectionIssue).toBe("start-plan-effective-later");
    expect(result.effectiveAt).toBe(EFFECTIVE_AT);
  });

  it("Start Plan 分类独立于付费连接：存在唯一 current 付费套餐时不改写解析", () => {
    const states: AccountProviderStates = {
      ...pendingStartPlan,
      "account:bigmodel-individual-coding-plan": {
        availability: "available",
        entitled: true,
        current: true,
      },
    };
    const result = resolve(states, { providerId: "account:zai-start-plan", modelId: "GLM-5.2" });
    // 若被并入 account-plan，选择会被改写到付费套餐连接并丢掉 effectiveAt。
    expect(result.selectionIssue).toBe("start-plan-effective-later");
    expect(result.effectiveAt).toBe(EFFECTIVE_AT);
  });

  it("pending 缺 effectiveAt 时不返回新码，维持原 Registry 错误", () => {
    const result = resolve(
      {
        "account:zai-start-plan": { availability: "pending", entitled: false, current: true },
      },
      { providerId: "account:zai-start-plan", modelId: "GLM-5.3-Flash" },
    );
    expect(result.selectionIssue).toBe("provider-not-found");
  });

  it("unknown / unavailable 维持原 Registry 校验", () => {
    for (const availability of ["unknown", "unavailable"] as const) {
      const result = resolve(
        { "account:zai-start-plan": { availability, entitled: false, current: true } },
        { providerId: "account:zai-start-plan", modelId: "GLM-5.3-Flash" },
      );
      expect(result.selectionIssue).toBe("provider-not-found");
    }
  });

  it("available 且 Registry 发布该 provider 时正常解析", () => {
    // 档位从同一份 built-in 规则解析，避免硬编码跟随配置漂移。
    const { providers, modelRules } = builtinLayers();
    const resolved = modelRules.resolve({
      providerId: "account:zai-start-plan",
      templateId: providers.getRule("account:zai-start-plan")?.templateId,
      modelId: "GLM-5.3-Flash",
      apiType: providers.get("account:zai-start-plan")?.api?.type,
      baseUrl: providers.get("account:zai-start-plan")?.api?.baseUrl,
    });
    const level = resolved.optionSpecs?.reasoningLevel?.values.at(-1);
    expect(level).toBeTruthy();
    const result = resolve(
      {
        "account:zai-start-plan": {
          availability: "available",
          entitled: true,
          current: true,
          effectiveAt: EFFECTIVE_AT,
        },
      },
      {
        providerId: "account:zai-start-plan",
        modelId: "GLM-5.3-Flash",
        reasoningLevel: level,
      },
      {
        overlays: {
          "account:zai-start-plan": { builtinModelIds: ["GLM-5.3-Flash"], entitled: true },
        },
      },
    );
    expect(result.selectionIssue).toBeUndefined();
    expect(result.effectiveSelection).toEqual({
      providerId: "account:zai-start-plan",
      modelId: "GLM-5.3-Flash",
      options: { reasoningLevel: level },
    });
  });

  it("预约模型不在静态目录时返回 model-not-found，不进入等待", () => {
    const result = resolve(pendingStartPlan, {
      providerId: "account:zai-start-plan",
      modelId: "GLM-NOPE-9",
    });
    expect(result.selectionIssue).toBe("model-not-found");
  });

  it("未提供预约目录读取器时只返回待生效，不做模型存在性校验", () => {
    const result = resolve(
      pendingStartPlan,
      { providerId: "account:zai-start-plan", modelId: "GLM-NOPE-9" },
      { reservationCatalog: false },
    );
    expect(result.selectionIssue).toBe("start-plan-effective-later");
    expect(result.effectiveAt).toBe(EFFECTIVE_AT);
  });
});
