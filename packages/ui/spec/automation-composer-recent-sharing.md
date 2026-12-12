# 新建定时任务共享「新建对话」的权限与模型记忆

- 主责包：`packages/ui`
- 跨包影响：无。只复用 `lib/composerRecent.ts` 的现有 localStorage 记忆与 `shared` 的模式/模型类型，
  不改协议、service、数据库结构。

## 背景与问题

新建对话的权限模式与模型选择不仅记在草稿里，还会在发送被接纳后写入 `composerRecent`
（`zcode-composer-recent:v2:<scope>`，按 `clientNamespace + hostId + projectId` 隔离）：
新任务草稿用 `initializeNewTaskDraft` 读回来，所以用户选过一次「完全访问权限」后，
之后每次新建对话都自动带上。

新建定时任务没有接这条链路：`AutomationEditView` 的权限模式写死为 `AUTOMATION_DEFAULT_MODE = "build"`，
模型默认取目标 Host 的 `preferredSelection`。用户反馈每次新建定时任务（尤其一次性任务）都要
重新选一遍权限和模型，很麻烦。两个表单虽然共用 `ConfigSelect` / `ModelConfigSelect` 与同一份模式目录，
但状态完全不共享。

## 设计决策

### 1. 复用 composerRecent，不新建 automation 偏好键

权限与模型都是「下一次 Submission」的属性，新建对话与新建定时任务属于同一类选择。
再建一份 automation 专属 localStorage 会产生两套记忆、两套失效处理；直接读写 composerRecent
才能让两边互相带出，符合用户「共享」的预期。

### 2. 读取作用域：目标项目优先，回退未归属项目

scope 取 `resolveComposerScope(selectedWorkspace.projectId, workspaceIdentity, clientNamespace)`，
`clientNamespace` 来自 `useComposerClientNamespace()`（桌面为 `desktop`，手机端同源）。
这样「在当前项目对话里选的偏好」会带进「目标为同一项目的定时任务」。

对话侧 scope 用的是 composer 的 `draftProjectId`；当用户在对话里没有归属项目时它是 `null`。
为覆盖这种常见情况，读取时若目标项目 scope 没有记录，再读一次 `projectId: null` 的 scope；
只读不写，不破坏 scope 隔离。

### 3. 写回只在新建成功后，且只写目标项目 scope

创建定时任务成功后，把本次实际提交的 `mode` 与 `modelSelection` 经
`prepareComposerRecentReceipt` + `acceptComposerRecentReceipt` 写回，顺序号由回执推进，
避免迟到的 ACK 回滚较新的偏好。编辑已有任务以任务自身配置为准，不读也不写 recent。

### 4. 与新建对话保持相同的降级规则

- `mode === "plan"` 回落 `build`：定时任务无人值守，不适合需要交互审批的计划模式，
  与 `initializeNewTaskDraft` 同一规则；
- 模型失效时走自动化专用的 `completeAutomationModelSelection`（含预约期 Start Plan），
  补不到则回落目标 Host 的 `preferredSelection`；不能用共享的 `completeNewModelSelection`，
  否则预约模型会被当成无思考档位；
- 加速轮 Provider 仍由 composerRecent 自身拦截，不写入记忆。

### 5. 手动选择优先于记忆

用户打开新建页后手动改过权限或模型，就不用 recent 再覆盖。切换目标项目时重置手动标记，
让新项目重新带出它自己的偏好。

## 行为

- 打开新建定时任务页、或切换目标项目后：权限下拉与模型下拉默认显示上次对话（或上次新建定时任务）
  在该项目下的选择。
- 提交创建成功：该选择写回同一份记忆，下次新建对话与新建定时任务都会带出。
- 编辑已有任务：显示任务已保存的配置，不读 recent，保存也不写 recent。
- 记忆缺失、损坏、模型已下架：静默回落到 `build` + 目标 Host 首选模型，不弹通知、不阻断创建。

## 所有权与不变式

- 唯一所有者是 `composerRecent` 的 localStorage 记录；表单仍是纯本地草稿，不调用 workspace
  默认配置写接口（保持 `automationAgentConfigOptions.ts` 头部约束）。
- key 格式不变：`zcode-composer-recent:v2:<composerScopeKey>`；不新增存储键。
- `mode` 与 `modelSelection` 必须成对写入，避免只有模型时丢失新任务种子的权限。
- 提交成功是写回边界；创建失败、取消编辑、仅打开表单都不写。

## 失败语义

- localStorage 不可用 / 数据损坏：`readComposerRecent` 已自愈，回落默认，不抛错。
- 写回失败：`acceptComposerRecentReceipt` 只记 warn，不影响已成功的创建结果。
- 目标项目离线：表单既有闸门禁止提交，不涉及 recent 读写。
- 模型不在目标 Host 目录：补全思考档后仍无效时回落首选模型，按钮保持可用。

## 迁移边界与遗留

- 存量定时任务库里的 `mode` / `modelSelection` 字段不变，无需迁移。
- 错峰任务（`OffPeakEditView`）本轮不覆盖：它有自己的 `permissionMode` 字段与默认值，
  后续可直接复用同一 helper，不在此轮扩大战线。
- 关键假设（供事后否决）：
  1. 「共享」按双向理解——定时任务读对话的偏好，也把成功创建的选择写回让对话读到；
  2. 回退 `projectId: null` 仅用于对话未归属项目的场景；
  3. 写回只发生在新建成功，编辑不回写。
