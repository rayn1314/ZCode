import { describe, expect, it } from "vitest";
import { ZCODE_AGENT_PROVIDER } from "@zcode/shared";
import type { ModelSelectionView } from "@zcode/services";
import {
  buildAutomationModelSelectGroups,
  completeAutomationModelSelection,
} from "../src/settings/automationAgentConfigOptions.js";
import { resolveModelThoughtOption } from "../src/lib/modelThoughtOption.js";
import { resolveAutomationSubmitDisabledReason } from "../src/settings/automationFormat.js";
import {
  parseSessionModelEffectiveLaterDetail,
  resolveSessionModelUnavailable,
} from "../src/v4/composer/composerSubmissionConfig.js";
import { decodeCustomModelValue } from "../src/lib/zcodeCustomModelValue.js";

const START_PLAN_ID = "account:zai-start-plan";
const EFFECTIVE_AT_SECONDS = 1_900_000_000;

// 与 Registry 序列化产物同构的最小模型配置：思考档位是预约补全的关键事实。
function modelConfig(reasoningValues: readonly string[]) {
  return {
    enabled: true,
    properties: {
      requiresMfjsToolSchema: false,
      contextWindow: 200000,
      inputFormat: {
        supportsText: true,
        supportsImage: true,
        supportsVideo: false,
        supportsAudio: false,
        supportsPdf: false,
      },
      outputFormat: { supportsText: true },
      supportsToolCall: true,
      supportsJsonSchemaOutput: false,
      supportsNativeWebSearch: false,
      supportsMidConversationSystem: false,
    },
    optionSpecs: {
      reasoningLevel: { values: [...reasoningValues], map: "{}" },
      maxOutputTokens: { max: 64000, map: "{}" },
    },
  };
}

const reservableStartPlanView: ModelSelectionView = {
  revision: 1,
  providers: [],
  selectionIssue: "start-plan-effective-later",
  effectiveAt: EFFECTIVE_AT_SECONDS,
  reservableStartPlans: [
    {
      providerId: START_PLAN_ID,
      providerName: "Start Plan",
      effectiveAt: EFFECTIVE_AT_SECONDS,
      models: [
        { modelId: "GLM-5.3-Flash", config: modelConfig(["low", "high", "max"]) },
        { modelId: "GLM-5-Turbo", config: modelConfig(["disabled", "enabled"]) },
      ],
    },
  ],
};

describe("自动化编辑页的 Start Plan 预约", () => {
  it("buildAutomationModelSelectGroups 合并预约分组：项徽标带生效时间、可选中", () => {
    const groups = buildAutomationModelSelectGroups({
      selectedProvider: ZCODE_AGENT_PROVIDER,
      labels: {
        startPlanBadgeLabel: "Free",
        startPlanEffectiveLaterBadge: ({ effectiveAt }) =>
          `将于 ${new Date(effectiveAt * 1000).toISOString()} 生效`,
      },
      registrySelectionView: reservableStartPlanView,
    });
    expect(groups).toHaveLength(1);
    const group = groups[0]!;
    expect(group.key).toBe(`reservable-start-plan:${START_PLAN_ID}`);
    expect(group.label).toBe("Start Plan");
    expect(group.labelBadge).toBe("Free");
    expect(group.items.map((item) => item.name)).toEqual(["GLM-5.3-Flash", "GLM-5-Turbo"]);

    const flash = group.items[0]!;
    const decoded = decodeCustomModelValue(flash.value);
    expect(decoded).toMatchObject({ providerId: START_PLAN_ID, modelName: "GLM-5.3-Flash" });
    expect(flash.badgeLabel).toContain("生效");
    // 展示例外只针对精确的 GLM-5.3；Flash 与其它型号正常显示图片徽标。
    expect(flash.supportsVisionInput).toBe(true);
    expect(group.items[1]!.supportsVisionInput).toBe(true);
  });

  it("completeAutomationModelSelection 对预约模型取静态 optionSpecs 最高档", () => {
    expect(
      completeAutomationModelSelection(reservableStartPlanView, {
        providerId: START_PLAN_ID,
        modelId: "GLM-5.3-Flash",
      }),
    ).toEqual({
      providerId: START_PLAN_ID,
      modelId: "GLM-5.3-Flash",
      options: { reasoningLevel: "max" },
    });
    expect(
      completeAutomationModelSelection(reservableStartPlanView, {
        providerId: START_PLAN_ID,
        modelId: "GLM-NOPE-9",
      }),
    ).toBeUndefined();
  });

  it("completeAutomationModelSelection 仍以 Registry providers 优先", () => {
    const view: ModelSelectionView = {
      ...reservableStartPlanView,
      providers: [
        {
          providerId: "glm",
          providerName: "ZCode Agent",
          templateId: "glm",
          config: { access: { type: "api-key" } },
          models: [{ modelId: "GLM-5.3-Flash", config: modelConfig(["disabled", "enabled"]) }],
        },
      ],
    } as ModelSelectionView;
    expect(
      completeAutomationModelSelection(view, { providerId: "glm", modelId: "GLM-5.3-Flash" }),
    ).toEqual({
      providerId: "glm",
      modelId: "GLM-5.3-Flash",
      options: { reasoningLevel: "enabled" },
    });
  });

  it("待生效不算失效：三个闸门的输入组合放行保存", () => {
    // submissionContextReady / submitDisabledReason 的纯函数契约：
    // selectionInvalid=false + 预约分组可解析候选 + 静态最高档 → 无禁用原因。
    expect(
      resolveAutomationSubmitDisabledReason({
        workspaceTargetRequired: false,
        hasWorkspace: true,
        environmentOffline: false,
        createLimitReached: false,
        modelStatus: "ready",
        selectionInvalid: false,
        modelMissing: false,
        reasoningLevel: "max",
      }),
    ).toBeNull();
    expect(
      resolveAutomationSubmitDisabledReason({
        workspaceTargetRequired: false,
        hasWorkspace: true,
        environmentOffline: false,
        createLimitReached: false,
        modelStatus: "ready",
        selectionInvalid: true,
        modelMissing: false,
        reasoningLevel: "max",
      }),
    ).toEqual({ id: "automations.form.submit.selectionInvalid" });
  });

  it("预约模型的思考档候选来自静态 optionSpecs，不依赖 Registry", () => {
    const option = resolveModelThoughtOption({
      modelSelectionView: reservableStartPlanView,
      providerId: START_PLAN_ID,
      modelId: "GLM-5.3-Flash",
      currentValue: "high",
    });
    expect(option).not.toBeNull();
    expect(option!.options.map((entry) => entry.value)).toEqual(["low", "high", "max"]);
    expect(option!.currentValue).toBe("high");
  });
});

describe("会话 composer 的待生效横幅", () => {
  it("pending Start Plan 产生带生效时间的横幅错误", () => {
    const result = resolveSessionModelUnavailable({
      sessionId: "session-1",
      modelSelection: { providerId: START_PLAN_ID, modelId: "GLM-5.3-Flash" },
      modelSelectionState: { status: "ready", view: reservableStartPlanView },
    });
    expect(result).not.toBeNull();
    expect(result!.key).toBe(`start-plan-effective-later:${START_PLAN_ID}/GLM-5.3-Flash`);
    expect(result!.error.code).toBe("ZCODE_RUNTIME_MODEL_UNAVAILABLE");
    expect(result!.error.detail).toBe(`start-plan-effective-at:${EFFECTIVE_AT_SECONDS}`);
    expect(parseSessionModelEffectiveLaterDetail(result!.error.detail)).toBe(EFFECTIVE_AT_SECONDS);
  });

  it("档位类问题与缺可信时间不进入该横幅", () => {
    expect(
      resolveSessionModelUnavailable({
        sessionId: "session-1",
        modelSelection: { providerId: START_PLAN_ID, modelId: "GLM-5.3-Flash" },
        modelSelectionState: {
          status: "ready",
          view: { ...reservableStartPlanView, selectionIssue: "reasoning-level-missing" },
        },
      }),
    ).toBeNull();
    expect(parseSessionModelEffectiveLaterDetail(undefined)).toBeNull();
    expect(parseSessionModelEffectiveLaterDetail("start-plan-effective-at:0")).toBeNull();
  });
});
