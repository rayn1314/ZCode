import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { isStartPlanModelProviderId } from "@zcode/shared";
import type { AccountProviderStates } from "../src/account-provider-state.js";
import {
  ModelConfigRules,
  ModelSelectionFacade,
  ProviderConfigMap,
  ProviderConfigResolver,
  ProviderRegistry,
  parseAccountProviderConfigMap,
  parseZCodeBuiltinModelConfigRules,
  parseZCodeBuiltinProviderConfigRules,
  type ModelSelectionView,
  type ProviderRegistryFacadeSource,
  type ProviderRegistryServiceSnapshot,
} from "../src/index.js";
import type { ModelSelectionProviderKind } from "../src/effective-model-selection.js";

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

const START_PLAN_ID = "account:zai-start-plan";
const EFFECTIVE_AT = 1_900_000_000;

function classify(providerId: string): ModelSelectionProviderKind {
  if (isStartPlanModelProviderId(providerId)) return "start-plan";
  return providerId.startsWith("account:") ? "account-plan" : "ordinary";
}

interface SnapshotOverrides {
  readonly states?: AccountProviderStates;
  readonly clearStartPlanBuiltinModels?: boolean;
}

function buildSnapshot(overrides: SnapshotOverrides = {}): ProviderRegistryServiceSnapshot {
  const parsed = parseZCodeBuiltinProviderConfigRules(builtinConfig.config.providerConfigRules);
  const providers = overrides.clearStartPlanBuiltinModels
    ? parsed.providers.set(
        START_PLAN_ID,
        parsed.providers.get(START_PLAN_ID)!.withBuiltinModelIds([]),
      )
    : parsed.providers;
  const modelRules = parseZCodeBuiltinModelConfigRules(builtinConfig.config.modelConfigRules);
  const states = overrides.states ?? {
    [START_PLAN_ID]: {
      availability: "pending",
      entitled: false,
      current: true,
      effectiveAt: EFFECTIVE_AT,
    },
  };
  const resolution = new ProviderConfigResolver().resolve({
    zcodeBuiltinProviders: providers,
    zcodeBuiltinProviderTemplates: parsed.providerTemplates,
    personalProviders: ProviderConfigMap.empty(),
    zcodeBuiltinModelRules: modelRules,
    personalModels: ModelConfigRules.empty(),
    accountProviders: parseAccountProviderConfigMap(
      Object.fromEntries(
        Object.keys(states).map((providerId) => [
          providerId,
          { builtinModelIds: [], access: { type: "zhipu-account", entitled: false } },
        ]),
      ),
    ),
    accountStates: states,
  });
  const registry = new ProviderRegistry();
  registry.replace(resolution.registryProviders, "test");
  return {
    sourceRevisions: { config: "cfg-1", account: "acc-1" },
    config: {
      revision: "cfg-1",
      zcodeBuiltinRevision: "builtin-1",
      personalRevision: "personal-1",
      zcodeBuiltinProviders: providers,
      zcodeBuiltinProviderTemplates: parsed.providerTemplates,
      personalProviders: ProviderConfigMap.empty(),
      zcodeBuiltinModelRules: modelRules,
      personalModels: ModelConfigRules.empty(),
    },
    account: {
      revision: "acc-1",
      basedOnZCodeBuiltinRevision: "builtin-1",
      providers: ProviderConfigMap.empty(),
      states,
    },
    resolution,
    registry: registry.getView(),
  };
}

function createFacade(snapshot: ProviderRegistryServiceSnapshot): ModelSelectionFacade {
  const source: ProviderRegistryFacadeSource = {
    getSnapshot: () => snapshot,
    getView: () => snapshot.registry,
    refresh: async () => snapshot,
    onDidChange: () => () => {},
  };
  return new ModelSelectionFacade(source, classify);
}

function getView(
  snapshot: ProviderRegistryServiceSnapshot,
  selection?: {
    providerId: string;
    modelId: string;
  },
): ModelSelectionView {
  return createFacade(snapshot).getView(
    undefined,
    undefined,
    selection ? { selection } : undefined,
  );
}

describe("ModelSelectionFacade.getView 的 reservableStartPlans 投影", () => {
  it("只收 pending + current + effectiveAt 有限为正的 Start Plan", () => {
    const view = getView(buildSnapshot());
    expect(view.reservableStartPlans).toHaveLength(1);
    const plan = view.reservableStartPlans![0]!;
    expect(plan.providerId).toBe(START_PLAN_ID);
    expect(plan.providerName).toBe("Start Plan");
    expect(plan.effectiveAt).toBe(EFFECTIVE_AT);
  });

  it("current 缺失或 effectiveAt 无效时不暴露预约项", () => {
    for (const state of [
      { availability: "pending", entitled: false },
      { availability: "pending", entitled: false, current: false, effectiveAt: EFFECTIVE_AT },
      {
        availability: "pending",
        entitled: false,
        current: true,
        effectiveAt: Number.POSITIVE_INFINITY,
      },
      { availability: "pending", entitled: false, current: true, effectiveAt: 0 },
    ] as const) {
      const view = getView(
        buildSnapshot({ states: { [START_PLAN_ID]: { ...state, entitled: false } } }),
      );
      expect(view.reservableStartPlans).toBeUndefined();
    }
  });

  it("非 Start Plan 的账号 provider 不进入预约投影", () => {
    const view = getView(
      buildSnapshot({
        states: {
          "account:bigmodel-individual-coding-plan": {
            availability: "pending",
            entitled: false,
            current: true,
            effectiveAt: EFFECTIVE_AT,
          },
        },
      }),
    );
    expect(view.reservableStartPlans).toBeUndefined();
  });

  it("pending Start Plan 不进 providers，静态候选带与 Registry 同源的 optionSpecs", () => {
    const snapshot = buildSnapshot();
    const view = getView(snapshot);
    expect(
      view.providers.find((provider) => provider.providerId === START_PLAN_ID),
    ).toBeUndefined();

    const plan = view.reservableStartPlans![0]!;
    const staticModelIds =
      snapshot.config.zcodeBuiltinProviders.get(START_PLAN_ID)!.builtinModelIds!;
    expect(plan.models.map((model) => model.modelId)).toEqual([...staticModelIds]);

    // 模型配置与 Registry 同一规则解析：思考档位来自静态 optionSpecs。
    const resolved = snapshot.config.zcodeBuiltinModelRules.resolve({
      providerId: START_PLAN_ID,
      templateId: snapshot.resolution.effectiveProviders.getRule(START_PLAN_ID)?.templateId,
      modelId: "GLM-5.3-Flash",
      apiType: snapshot.resolution.effectiveProviders.getRule(START_PLAN_ID)?.config.api?.type,
      baseUrl: snapshot.resolution.effectiveProviders.getRule(START_PLAN_ID)?.config.api?.baseUrl,
    });
    const flash = plan.models.find((model) => model.modelId === "GLM-5.3-Flash")!;
    expect(flash.config.optionSpecs.reasoningLevel.values).toEqual(
      resolved.optionSpecs?.reasoningLevel?.values,
    );
    expect(flash.config.optionSpecs.reasoningLevel.values.length).toBeGreaterThan(0);
    // ModelSelectionCompletionView 契约：默认思考档取静态 values 最高档是可执行的。
    expect(flash.config.enabled).toBe(true);
  });

  it("静态候选为空时不暴露该项，避免给出无法执行的模型", () => {
    const view = getView(buildSnapshot({ clearStartPlanBuiltinModels: true }));
    expect(view.reservableStartPlans).toBeUndefined();
  });

  it("预约解析：pending 选择返回新码与生效时间，目录外模型返回 model-not-found", () => {
    const pending = { providerId: START_PLAN_ID, modelId: "GLM-5.3-Flash" };
    const view = getView(buildSnapshot(), pending);
    expect(view.selectionIssue).toBe("start-plan-effective-later");
    expect(view.effectiveAt).toBe(EFFECTIVE_AT);

    const outside = getView(buildSnapshot(), {
      providerId: START_PLAN_ID,
      modelId: "GLM-NOPE-9",
    });
    expect(outside.selectionIssue).toBe("model-not-found");
  });
});
