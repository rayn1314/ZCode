# 远端环境的模型目录只读与凭据脱敏

涉及包：`packages/desktop`（主责）、`packages/ui`、`packages/provider`、`packages/services`

## 背景与问题

设置页 → 子智能体（以及其它需要模型候选的入口）依赖 `IModelSelectionService.getView()` 拿到当前环境的模型目录。当前实现里：

- 本机环境读本地 registry，候选正常。
- 远端设备的「用户」级设置经 `source-settings` attachment 暴露服务，而 `createSourceSettingsServiceCollection` 刻意不注册 `IModelSelectionService`（依据 R3 §8.2「远端 Provider 事实只经 Provisioning 单向下发」）。UI 据此把 `modelCatalogStatus` 判成 `missing-target`，`modelGroups` 为空，内置子智能体的行内模型下拉只剩「继承父会话」，且不报错、不提示。
- 远端「项目」scope 走 `remoteWorkspaceServiceCollection`，已注册 `IModelSelectionService`，但 `ModelSelectionProviderView.config` 由 `serializeRegistryProviderConfig` 生成，**包含明文 `access.apiKey`、`api.baseUrl`、`api.headers`**，等于远端凭据被读回桌面。

结论：把「写 Provider 配置」与「读候选目录」混成同一类权限，导致真正需要的读能力被一并禁掉；同时已有的远端项目路径存在凭据回流。

## 设计决策

1. **读写分权。** Provider 配置与凭据仍只有一个写权威（桌面，经 Provisioning 单向下发）；`getView` 是派生读视图，不构成配置事实，允许跨环境读取。
2. **凭据在 Host 边界脱敏。** 不在 `packages/provider` 改公共投影（设置页 provider 卡片复用同名字段，改动面过大），而是在桌面 Host 包装远端 `IModelSelectionService`，剥离敏感字段。脱敏是 Host 的边界职责，两个方向共用同一实现。
3. **只读代理。** `source-settings` attachment 注册脱敏后的 model-selection 只读代理。写侧 `IProviderSettingsService` 继续不注册。
4. **失败语义显式。** UI 不再用「是否远端用户 scope」推断目录存在性，改用服务真实生命周期：`loading` / `offline`（设备离线或 attachment 未就绪）/ `unavailable`（读取失败或无目录）。三者都不静默降级成空列表。

## 行为

- `redactModelSelectionView(view)` 保留：`revision`、`preferredSelection`、`providers[].providerId/providerName/templateId/logo/group`、`providers[].config.access.{type,mode,entitled,accountType}`、`config.api.type`、`config.builtinModelIds/personalModelIds`、`models[].{modelId,config}`。
- 剥离：`config.access.apiKey`、`config.access.apiKeyManagementUrl`、`config.api.baseUrl`、`config.api.headers`、`config.requestPolicy`。
- 脱敏后的服务必须原样转发 `onDidChange`，且每次回调的 view 同样脱敏。
- `source-settings` attachment 的 model-selection 只读代理只注册 `getView` 与 `onDidChange`；任何写入类方法不存在于该接口，不做占位实现。

## 所有权与不变式

- 不变式 1：凭据只在 Provisioning 方向（桌面 → 远端）流动；任何从远端读回桌面的模型视图不得含凭据与自定义 endpoint。
- 不变式 2：模型候选的 owner 是「执行环境」的 registry；桌面只做展示与脱敏，不缓存为第二份事实。
- 不变式 3：remote 与 source-settings 两条链路使用同一个脱敏实现，不允许各自实现一份。

## 失败语义

- 设备离线：Host 已 detach attachment，UI 显示「设备离线，模型目录不可用」并禁用控件；恢复在线后重读。
- `getView` 读取失败：显示错误态并提供重试，不退化为空候选项。
- 目标环境没有 registry（理论上不再出现）：`unavailable`，文案同「不可用」。

## 迁移边界

- 不改 `ModelSelectionView` 的 schema 与 `packages/provider` 的投影函数；不迁移已有数据。
- 既有远端项目 scope 的凭据回流随本 spec 一并修复，属于同一边界。
