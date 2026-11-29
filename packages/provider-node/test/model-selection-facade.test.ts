import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  ModelConfigRules,
  ModelSelectionFacade,
  ProviderConfigMap,
  ProviderConfigResolver,
  ProviderRegistry,
  parseAccountProviderConfigMap,
  parseZCodeBuiltinModelConfigRules,
  parseZCodeBuiltinProviderConfigRules,
  type ProviderRegistryFacadeSource,
  type ProviderRegistryServiceSnapshot,
} from "@zcode/provider";
import { createNodeModelSelectionFacade } from "../src/index.js";

// 分类契约：Start Plan 命中 "start-plan" 分支（不是 ordinary / account-plan），
// 且不参与付费连接唯一性判断——pending + effectiveAt 直接给出「待生效」。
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

function buildSnapshot(): ProviderRegistryServiceSnapshot {
  const parsed = parseZCodeBuiltinProviderConfigRules(builtinConfig.config.providerConfigRules);
  const states = {
    // 同时存在唯一 current 付费套餐连接；Start Plan 不得被改写或要求付费唯一性。
    "account:bigmodel-individual-coding-plan": {
      availability: "available",
      entitled: true,
      current: true,
    },
    [START_PLAN_ID]: {
      availability: "pending",
      entitled: false,
      current: true,
      effectiveAt: EFFECTIVE_AT,
    },
  } as const;
  const resolution = new ProviderConfigResolver().resolve({
    zcodeBuiltinProviders: parsed.providers,
    zcodeBuiltinProviderTemplates: parsed.providerTemplates,
    personalProviders: ProviderConfigMap.empty(),
    zcodeBuiltinModelRules: parseZCodeBuiltinModelConfigRules(
      builtinConfig.config.modelConfigRules,
    ),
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
      zcodeBuiltinProviders: parsed.providers,
      zcodeBuiltinProviderTemplates: parsed.providerTemplates,
      personalProviders: ProviderConfigMap.empty(),
      zcodeBuiltinModelRules: parseZCodeBuiltinModelConfigRules(
        builtinConfig.config.modelConfigRules,
      ),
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

function createFacade(): ModelSelectionFacade {
  const snapshot = buildSnapshot();
  const source: ProviderRegistryFacadeSource = {
    getSnapshot: () => snapshot,
    getView: () => snapshot.registry,
    refresh: async () => snapshot,
    onDidChange: () => () => {},
  };
  return createNodeModelSelectionFacade(source);
}

describe("createNodeModelSelectionFacade 的 Start Plan 分类", () => {
  it("pending Start Plan 选择命中 start-plan 分支，返回待生效而不是付费连接错误", () => {
    const view = createFacade().getView(undefined, undefined, {
      selection: { providerId: START_PLAN_ID, modelId: "GLM-5.3-Flash" },
    });
    expect(view.selectionIssue).toBe("start-plan-effective-later");
    expect(view.effectiveAt).toBe(EFFECTIVE_AT);
    expect(view.effectiveSelection).toBeNull();
  });

  it("普通付费套餐选择仍按 account-plan 语义解析", () => {
    // 没有 current 付费连接时，付费套餐选择必须给出连接不可用（证明 classifier 未被整体改动）。
    const snapshot = buildSnapshot();
    const onlyStartPlan = {
      ...snapshot,
      account: {
        ...snapshot.account,
        states: {
          [START_PLAN_ID]: {
            availability: "pending",
            entitled: false,
            current: true,
            effectiveAt: EFFECTIVE_AT,
          },
        },
      },
    } as ProviderRegistryServiceSnapshot;
    const source: ProviderRegistryFacadeSource = {
      getSnapshot: () => onlyStartPlan,
      getView: () => onlyStartPlan.registry,
      refresh: async () => onlyStartPlan,
      onDidChange: () => () => {},
    };
    const view = createNodeModelSelectionFacade(source).getView(undefined, undefined, {
      selection: {
        providerId: "account:bigmodel-individual-coding-plan",
        modelId: "GLM-5.3",
      },
    });
    expect(view.selectionIssue).toBe("account-connection-unavailable");
  });
});
