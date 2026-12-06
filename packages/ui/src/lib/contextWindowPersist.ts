/**
 * 「持久应用」把面板里的窗口值写回模型设置：只构造设置页同一个 savePersonalModelDraft
 * 入参（spec: apps/zcode-cli/packages/core/spec/session-context-window-override.md D6）。
 *
 * 严禁在这里另造配置写入路径：以 View 的 personalExactConfig 为基底，只覆盖 contextWindow，
 * 否则会把用户在设置页填过的其它 personal 字段抹掉。revision 必须来自点击时读到的 View。
 */
import type { ModelConfigObject } from "@zcode/provider";
import type { ProviderSettingsView } from "@zcode/services";

export interface ContextWindowPersistDraft {
  providerId: string;
  originalModelId: string;
  nextModelId: string;
  personalConfig: ModelConfigObject;
  useRecommendedConfig?: boolean;
  basedOnRevision: number;
}

export function buildContextWindowPersistDraft(params: {
  view: ProviderSettingsView;
  providerId: string;
  modelId: string;
  windowTokens: number;
}): ContextWindowPersistDraft | null {
  const { view, providerId, modelId, windowTokens } = params;
  if (!Number.isFinite(windowTokens) || windowTokens <= 0) return null;
  const provider = view.providers.find((entry) => entry.providerId === providerId);
  const model = provider?.models.find((entry) => entry.modelId === modelId);
  if (!model) return null;

  // structuredClone 断开 View 的冻结引用；写入只改 contextWindow 一个叶子。
  const personal = structuredClone(model.personalExactConfig ?? {});
  const personalConfig: ModelConfigObject = {
    ...personal,
    properties: {
      ...personal.properties,
      contextWindow: Math.floor(windowTokens),
    },
  };

  return {
    providerId,
    originalModelId: modelId,
    nextModelId: modelId,
    personalConfig,
    ...(model.useRecommendedConfig === undefined
      ? {}
      : { useRecommendedConfig: model.useRecommendedConfig }),
    basedOnRevision: view.revision,
  };
}
