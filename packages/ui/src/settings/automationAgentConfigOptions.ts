import {
  getZCodeAgentModeSelectOptions,
  type ModelSelection,
  type ZCodeConfigOption,
  type ZCodeProvider,
} from "@zcode/shared";
import type { ModelSelectionView } from "@zcode/services";
import type { ModelSelectGroup, ModelSelectGroupItem } from "@/ModelConfigSelect.js";
import {
  buildRegistryModelSelectGroups,
  buildReservableStartPlanSelectGroups,
  type ModelProviderGroupLabelOptions,
} from "@/lib/modelSelectionGroups.js";
import { decodeCustomModelValue, encodeCustomModelValue } from "@/lib/zcodeCustomModelValue.js";
import { resolveV4ModelTriggerLabel } from "@/v4/composer/modelTriggerDisplay.js";

// 定时任务表单必须是纯本地草稿，不能借用 workspace 默认配置写接口来获取选项；
// 否则仅打开或取消编辑也会改掉当前项目和 draft session 的运行配置。

/** 权限模式默认值：Ask before changes。 */
export const AUTOMATION_DEFAULT_MODE = "build";

/** 新建任务必须把目标 Host 的 preferredSelection 固化为具体模型，而不是保存虚拟“默认模型”。 */
export function resolveAutomationPreferredModelValue(
  view: Pick<ModelSelectionView, "preferredSelection">,
): string | null {
  const preferred = view.preferredSelection;
  return preferred ? encodeCustomModelValue(preferred.providerId, preferred.modelId) : null;
}

export function buildAutomationModelSelectGroups(params: {
  selectedProvider: ZCodeProvider;
  labels: ModelProviderGroupLabelOptions;
  registrySelectionView: ModelSelectionView;
}): ModelSelectGroup[] {
  return [
    ...buildRegistryModelSelectGroups(
      params.selectedProvider,
      params.registrySelectionView,
      params.labels,
    ),
    // 预约期 Start Plan 只进自动化编辑页：会话 composer 等共享入口不得出现选不了的模型。
    ...buildReservableStartPlanSelectGroups(params.registrySelectionView, params.labels),
  ];
}

export function buildAutomationModeOption(currentValue: string): ZCodeConfigOption {
  return {
    id: "mode",
    name: "Mode",
    category: "mode",
    type: "select",
    currentValue,
    options: getZCodeAgentModeSelectOptions(),
  };
}

function findDirectModelItem(
  modelGroups: readonly ModelSelectGroup[],
  modelValue: string,
): ModelSelectGroupItem | null {
  for (const group of modelGroups) {
    const item = group.items.find((candidate) => candidate.value === modelValue);
    if (item) return item;
  }
  return null;
}

/**
 * 自动化专用补全：先在 Registry `providers` 里找，再在预约期 `reservableStartPlans.models` 里找；
 * 默认思考档取静态 `optionSpecs.reasoningLevel.values` 的最高档。
 * 不能复用共享 `completeNewModelSelection`——它只认 Registry，pending Start Plan 会被当成
 * 无思考档位，预约模型的保存按钮因此永远灰掉；也不能给共享函数加预约语义影响 composer。
 */
export function completeAutomationModelSelection(
  view: ModelSelectionView,
  selection: ModelSelection,
): ModelSelection | undefined {
  const registryModel = view.providers
    .find((provider) => provider.providerId === selection.providerId)
    ?.models.find((candidate) => candidate.modelId === selection.modelId);
  const reservableModel = registryModel
    ? undefined
    : view.reservableStartPlans
        ?.find((plan) => plan.providerId === selection.providerId)
        ?.models.find((candidate) => candidate.modelId === selection.modelId);
  const reasoningLevel =
    registryModel?.config.optionSpecs.reasoningLevel.values.at(-1) ??
    reservableModel?.config.optionSpecs.reasoningLevel.values.at(-1);
  if (!reasoningLevel) return undefined;
  return {
    providerId: selection.providerId,
    modelId: selection.modelId,
    options: { reasoningLevel },
  };
}

export function resolveAutomationModelItem(
  modelGroups: readonly ModelSelectGroup[],
  modelValue: string,
): ModelSelectGroupItem | null {
  const direct = findDirectModelItem(modelGroups, modelValue);
  if (direct) return direct;

  const separator = modelValue.indexOf("/");
  const qualifiedProviderId = separator > 0 ? modelValue.slice(0, separator) : null;
  const qualifiedModelId = separator > 0 ? modelValue.slice(separator + 1) : modelValue;
  const modelMatches = modelGroups.flatMap((group) =>
    group.items.filter((item) => {
      const decoded = decodeCustomModelValue(item.value);
      return decoded?.modelName === qualifiedModelId;
    }),
  );
  if (qualifiedProviderId) {
    const providerMatches = modelMatches.filter(
      (item) => decodeCustomModelValue(item.value)?.providerId === qualifiedProviderId,
    );
    if (providerMatches.length === 1) return providerMatches[0] ?? null;
  }
  // 历史 automation 可能只保存纯模型名；同名模型跨 provider 时不能猜测来源。
  // workspace runtime 也可能返回 zcode-openai-compatible/model 这类包装值，provider 对不上时
  // 只有模型名全局唯一才允许回填菜单项，避免默认模型丢失对应的 think 元数据。
  return modelMatches.length === 1 ? (modelMatches[0] ?? null) : null;
}

export function resolveAutomationModelTriggerLabel(params: {
  modelGroups: readonly ModelSelectGroup[];
  modelSelectionView?: ModelSelectionView | null;
  modelValue: string;
  fallbackLabel: string;
}): string {
  const selectedItem = resolveAutomationModelItem(params.modelGroups, params.modelValue);
  if (!selectedItem) {
    const decodedModel = decodeCustomModelValue(params.modelValue);
    if (decodedModel?.modelName) {
      // 仅展示层保留历史模型名；模型不回填到当前候选列表，也不改变保存或派发逻辑。
      return decodedModel.modelName;
    }

    const separator = params.modelValue.indexOf("/");
    return separator > 0
      ? params.modelValue.slice(separator + 1)
      : params.modelValue.trim() || params.fallbackLabel;
  }

  const selectedModel = decodeCustomModelValue(selectedItem.value);
  const providerId = selectedModel?.providerId;
  // 预约期 Start Plan 不在 providers 里；providerName 从 reservableStartPlans 补齐。
  const providerName =
    params.modelSelectionView?.providers.find((provider) => provider.providerId === providerId)
      ?.providerName ??
    params.modelSelectionView?.reservableStartPlans?.find((plan) => plan.providerId === providerId)
      ?.providerName ??
    undefined;

  // Automations 曾自行截断 provider/model 协议值，只显示最后一级模型名，
  // 导致同一模型在会话侧和定时任务侧身份文案不一致。这里直接复用会话侧规则，
  // 同时保留内置 family 与失效值的统一裁剪语义。
  return resolveV4ModelTriggerLabel({
    modelGroups: params.modelGroups,
    normalizedValue: selectedItem.value,
    fallbackLabel: params.fallbackLabel,
    providerId,
    providerName,
  });
}

export function buildAutomationThoughtLevelOption(
  runtimeOption: ZCodeConfigOption | undefined,
  currentValue: string,
): ZCodeConfigOption | null {
  const options = runtimeOption?.options ?? [];
  if (options.length === 0) return null;
  const validCurrentValue = options.some((option) => option.value === currentValue);
  // 原因：候选刷新不是用户选择，不能把失效档位改成默认/最高档并保存。
  const resolvedValue = validCurrentValue ? currentValue : "";

  return {
    id: "thought_level",
    name: runtimeOption?.name ?? "Effort",
    category: "thought_level",
    type: "select",
    currentValue: resolvedValue,
    options: options.map((option) => ({ ...option })),
  };
}

/**
 * 更新已有定时任务时必须用 null 显式清掉不支持 Think 的目标模型旧值；
 * undefined 在 update 协议里表示“不修改”，会把源模型的档位残留到下次派发。
 */
export function resolveAutomationThoughtLevelUpdate(params: {
  editing: boolean;
  explicitlyChanged: boolean;
  modelChanged: boolean;
  persistedReasoningLevel?: string;
  resolvedThoughtLevel: string;
  thoughtLevel: string;
}): string | null | undefined {
  if (params.resolvedThoughtLevel) {
    if (params.explicitlyChanged) return params.thoughtLevel;
    if (params.editing && !params.modelChanged) {
      return params.persistedReasoningLevel?.trim() || params.resolvedThoughtLevel;
    }
    return params.resolvedThoughtLevel;
  }
  return params.editing ? null : undefined;
}

/** Automation 只持久化模型选择；输出预算由执行链按本次请求决定。 */
export function buildAutomationModelSelection(params: {
  selected: ModelSelection;
  reasoningLevel?: string | null;
  previous?: ModelSelection;
}): ModelSelection {
  const reasoningLevel = params.reasoningLevel?.trim();
  const options = reasoningLevel ? { reasoningLevel } : {};
  return {
    providerId: params.selected.providerId,
    modelId: params.selected.modelId,
    ...(Object.keys(options).length > 0 ? { options } : {}),
  };
}
