# 工作流手动启动的模型与权限选择前置

涉及包：`packages/shared`（协议）、`apps/zcode-cli/packages/bootstrap`（命令 handler）、
`apps/zcode-cli/packages/core`（启动实现）、`packages/ui`（启动窗与启动器，主责包）。

## 背景与问题

自动化页面（中枢）手动「运行」一个已保存的工作流时，GUI 直接启动：
建一个空会话（不带 config，落 runtime 缺省模型与权限模式）→ 发 `startSavedWorkflow` →
跳转到新会话。启动前有两个配置不可见也不可控：

- 会话模型与权限模式：新会话落 runtime / 项目缺省值。用户在原对话选择「完全访问」后，
  从中枢启动工作流仍可能建成 `build` 会话，导致工作流子代理逐项请求确认。
- 子代理模型：run 未指定 `subagentModel` 时子代理继承会话模型，用户无从前置干预。
- 唯一的 GUI 选模入口在 run 详情侧板的「配置」弹层，只在**启动后**可用。

## 设计决策

1. **选择器放在启动窗**（`SavedWorkflowLaunchDialog`），不在确认窗：中枢启动是纯 GUI
   发起，不存在「批准的输入 ≠ 配置提交的输入」的一致性问题；模型发起的
   `CreateWorkflow` 确认窗加选择器需要权限协议支持「带修订的批准」，另立任务。
2. **无实参项目档一律弹窗**：模型与权限选择前置后，启动窗是每次手动启动的唯一入口，
   一致性优先于省一次点击。
3. **会话模型与权限模式走既有协议面**：`createSession.config.modelSelection` 与
   `createSession.config.mode` 早已存在，启动器负责接上，协议零改动。
4. **权限模式默认继承当前对话或新对话草稿**：仅当目标就是当前活动 workspace 时，启动窗
   读取同一 workspace 身份桶里的当前 mode；没有活动会话时读取新对话草稿。跨项目、跨环境
   或无法确认目标身份时不得继承本机 `yolo`，选择器回落到目标项目 / runtime 的安全缺省。
5. **权限模式在启动窗可见、可改**：选项与 Composer 使用同一模式目录（`build` / `guarded`
   / `plan` / `yolo`，历史 `edit` 值仍可回显）。选择 `yolo` 时复用现有风险确认；
   `plan` 是工作流启动会话的只读计划模式，run 仍可执行，actor 按既有规则回退 `build`。
6. **子代理模型走协议增量**：`startSavedWorkflow` payload 新增可选 `subagentModel`
   （规范串 `providerId/modelId[$level]`）。语义与 `amendWorkflowRunSettings.subagentModel`
   同形，但 start 没有「回到默认」的三态，不收 `null`。
7. **校验 fail-closed**：core 在启动的零副作用窗口用模型目录端口解析
   `subagentModel`，解不出来（含目录缺席）即在**任何持久化之前**拒绝
   （`model_unavailable`），绝不静默回落会话模型。
8. **模型缺省保持现状**：模型清单不可用、无 preferred 时不带模型字段；权限模式来源
   不可确认时也不带 mode 字段，保持目标环境既有缺省。旧 GUI 不发新键；新 GUI 使用
   既有 `config.mode` 与 `startSavedWorkflow.subagentModel`，旧 CLI 对后者静默剥离。

## 行为

### 启动窗（SavedWorkflowLaunchDialog）

布局（自上而下）：标题区（图标 + 名字 + 作用域徽标 + 说明）→「运行于」（仅全局档）→
**会话模型选择器** → **权限模式选择器** → **子代理模型选择器** → 实参表 →
「将立即在 X 的新会话中运行」提示 → 行内错误区（如有）→ 取消 / 运行。

- **会话模型**：`useModelSelectionView`（项目档 = 所属项目坐标 `modelCatalogTarget`；
  全局档 = 窗内「运行于」选中的目标，随切换刷新；窗关着 = null 不订阅）。
  默认值 = 工作区 `preferredSelection`（与 composer 新会话同源）；选定即补注册表默认
  思考档（`completeNewModelSelection`）。提交时作为 `createSession.config.modelSelection`。
- **权限模式**：默认值来自当前活动 workspace 的会话 config option；没有活动会话时读取
  该 identity 下的新对话草稿。来源不可确认或目标不是当前活动 workspace 时，选择器显示
  目标缺省 `build`，但不自动发送 mode。用户手动选择任何模式后，以用户选择为准。
  选择 `yolo` 必须经过现有完全访问风险确认。pending 时禁用。
- **子代理模型**：同一份清单；菜单首项「跟随会话模型」（哨兵
  `workflow-launch:follow-session`，值域与真实模型不相交），为缺省选中项。选定具体模型
  即补默认思考档，提交时规范化为 `providerId/modelId[$level]` 串随
  `startSavedWorkflow.subagentModel` 下发。
- **状态**：清单加载中两个模型选择器禁用；清单不可用（unavailable/error）→ 两个模型
  字段退成一句提示（`workflows.hub.launch.modelUnavailable`），权限模式字段仍可使用，
  提交照常可用；启动 pending 期间三个字段一并禁用。
- 测试 id：`workflow-launch-session-model` / `workflow-launch-permission-mode` /
  `workflow-launch-subagent-model` / `workflow-launch-model-unavailable`。

### 事件顺序

```
启动窗「运行」
  → createSession { workspaceId, config?{ modelSelection, mode } }
      ← 会话模型与权限模式在此生效；未明确选择的权限不发送 mode
  → startSavedWorkflow { name, scope, args?, subagentModel? }
      → core.startSavedWorkflowRun：
          (0) 忙碌检查
          (1) 解析 saved 工作流 + 实参校验
          (1b) subagentModel 经 modelCatalogPort.resolveModelReference 解析
          (2) 编译诊断检查
          (3) port.submit({ …, subagentModel?: ModelSelection })
              ← 子代理权限取建 run 这一刻新会话的 mode
  → accepted：导航到新会话；rejected：deleteSession 回收空会话 + 行内错误
```

子代理模型生效优先级：run 显式 `subagentModel` > journal pin > 父会话当前模型。
子代理权限生效优先级：建 run 时新会话 mode > 旧 run 的无记录兼容值；`plan` 按既有规则
映射为 `build`，不把只读计划模式带进执行 actor。

### 全局组 / 项目组

- 项目组：`handleRun` 一律 `setLaunchEntry(entry)`；`modelCatalogTarget={project}`。
- 全局组：`onSubmit` 透传模型与权限载荷；切换「运行于」后，模型清单跟随目标刷新，
  权限继承只在目标与当前活动 workspace 身份一致时成立。
- 「再次运行」沿用同一条启动器和启动窗，用户可以调整本次权限后重新启动，不修改已保存
  工作流。无实参项目档走窗外捷径：权限取 `host.sessionId` 对应 task 的快照，而不是活动
  task 或 workspace 快照。只有该会话确实属于来源 workspace、且重新启动目标仍是同一身份时
  才下发 `config.mode`；来源缺失、归属不符或跨环境时一律不发。
- 完成卡 / run 侧板打开启动窗时把 `host.sessionId` 作为 `sourceSessionId` 传入；权限字段的
  显式选择优先于继承值，且仍受同源判定约束。

## 所有权与不变式

- 模型清单的订阅所有者是启动窗自身（`useModelSelectionView`），只在窗开着时活跃；
  调用组只递坐标（`AutomationWorkspaceOption`），不传清单数据。
- 权限模式来源按 `workspaceIdentity?.trim() || workspacePath` 分桶。当前会话读取
  workspace `configOptions`；草稿读取必须带同一 identity 与 client namespace，禁止用本机
  草稿给远端目标兜底。
- `SavedWorkflowLaunchModels` 是启动窗 → 启动器的载荷形状：
  `sessionModel?: ModelSelection`、`permissionMode?: string`、`subagentModel?: string`。
- 启动器（`useSavedWorkflowLauncher`）是 GUI 侧唯一的 createSession /
  startSavedWorkflow 发起点；`permissionMode` 只在明确选择或确认可继承时落进
  `config.mode`，不得把显示用的安全缺省当成用户授权。
- 「失败在会话存在之前」不变式不变：create 被拒不启动，start 被拒即回收空会话。
- core 的 `startSavedWorkflowRun` 仍是 `port.submit` 的第二个调用方；actor 权限继续从
  建 run 那一刻的会话读取，不新增第二份权限状态。

## 失败语义

| 失败                                 | 表现                                                                    |
| ------------------------------------ | ----------------------------------------------------------------------- |
| 模型清单不可用                       | 模型字段退成一句提示；提交不带模型字段；权限字段不受影响                |
| 权限来源不可确认 / 跨环境目标        | 显示安全缺省，不自动发送 mode；用户可手动选择                           |
| `createSession.config.mode` 应用失败 | 既有 v4 语义：非 guarded 模式 warn 降级；guarded 失败回收会话并拒绝启动 |
| `subagentModel` 解析失败             | ACK `model_unavailable`，诊断进行内错误区；空会话被 GUI 回收            |
| 其它启动失败                         | 既有拒绝词表不变                                                        |

## 迁移边界

- 旧 GUI + 新 CLI：不发新键，行为不变。
- 新 GUI + 旧 CLI：`subagentModel` 被旧 schema 静默剥离；`config.mode` 是既有字段。
- `model_unavailable` 为增量拒绝原因，旧 GUI 对未知 reasonCode 走 `generic` 兜底。
- 已有工作流文件、run journal 与 automation 行不做迁移；本次只改变手动启动的新会话配置。

## 验收路径

1. 当前会话为完全访问 → 项目工作流「运行」→ 启动窗权限显示「完全访问」→ 直接运行 →
   新会话与 workflow actor 都是 `yolo`，不再逐项确认。
2. 新对话草稿为完全访问、没有活动会话 → 启动窗默认完全访问；运行后新会话为 `yolo`。
3. 启动窗把权限改为「变更前确认」→ 新会话与 actor 都是 `build`，确认门按预期出现。
4. 选择「完全访问」→ 出现既有风险确认；取消后保持原选择，不创建会话。
5. 全局工作流从本机切到远端项目 → 不继承本机完全访问；显示安全缺省，用户可显式选择。
6. 权限来源不可确认 → 不发送 mode，目标沿用自身缺省；不得伪造完全访问。
7. 子代理选具体模型 → run 详情显示该模型；保持「跟随会话模型」→ 继承会话模型。
8. 无实参项目档 → 仍弹启动窗；全局档切换「运行于」后模型清单跟随刷新。
9. 启动失败 → 空会话回收，权限选择保留，可修改后重试。
