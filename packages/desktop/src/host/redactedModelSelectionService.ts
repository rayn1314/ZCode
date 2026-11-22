import type { IModelSelectionService, ModelSelectionView } from "@zcode/services";

/**
 * 远端环境的模型目录只读视图必须脱敏：`ModelSelectionProviderView.config` 由
 * `serializeRegistryProviderConfig` 生成，含明文 `access.apiKey` 与自定义 `api.baseUrl/headers`。
 * 凭据只能在 Provisioning 方向（桌面 → 远端）流动，任何反读回桌面的视图都要在 Host 边界删掉这些字段。
 *
 * 保留 UI 展示与过滤所需的最小集合：group / logo / access.type|mode|entitled|accountType /
 * api.type / 模型列表。实现采用「展开后抹掉敏感值」而非白名单，避免上游新增展示字段时被静默丢空。
 */
export function redactModelSelectionView(view: ModelSelectionView): ModelSelectionView {
  return Object.freeze({
    ...view,
    providers: Object.freeze(
      view.providers.map((provider) =>
        Object.freeze({
          ...provider,
          config: Object.freeze({
            ...provider.config,
            ...(provider.config.access
              ? {
                  access: Object.freeze({
                    ...provider.config.access,
                    apiKey: undefined,
                    apiKeyManagementUrl: undefined,
                  }),
                }
              : {}),
            ...(provider.config.api
              ? {
                  api: Object.freeze({
                    ...provider.config.api,
                    baseUrl: undefined,
                    headers: undefined,
                  }),
                }
              : {}),
            requestPolicy: undefined,
          }),
        }),
      ),
    ),
  });
}

/** 只读代理：只转发读路径，且每个 View（含事件）都经过同一处脱敏。 */
export function createRedactedModelSelectionService(
  inner: IModelSelectionService,
): IModelSelectionService {
  return {
    onDidChange: (listener) =>
      inner.onDidChange((view) => listener(redactModelSelectionView(view))),
    getView: async (input) => redactModelSelectionView(await inner.getView(input)),
  };
}
