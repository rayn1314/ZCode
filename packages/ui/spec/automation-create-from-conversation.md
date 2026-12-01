# 会话右键菜单直接创建定时任务

- 主责包：`packages/ui`
- 跨包影响：无。复用既有 `automations.target_task_id`（承载会话）与 `automation/list`、`automation/create` 协议；
  不改 `packages/services`、`packages/shared` 与数据库结构。

## 背景与问题

定时任务的创建页已有「目标会话」下拉（`AutomationEditView`），选中的会话会写入 `targetTaskId`，
到点后直接在该会话里执行（见 [services 侧 spec](../../services/spec/automation-project-bound-session.md)）。
但入口只在自动化主视图里：用户想「针对当前这个对话」建任务，必须先离开对话、进入自动化页、
手动在几十个会话里找到它。这是纯粹的入口缺失，不是能力缺失。

## 设计决策

### 1. 侧栏只写一次性意图，创建页消费

右键菜单不直接打开表单（表单挂在自动化主视图里，侧栏无法就地渲染）。采用与
`OffPeakNewTaskEntry` 相同的做法：

- 侧栏写 `automationManagementStore.pendingCreateTarget = { taskId, workspacePath, workspaceIdentity? }`；
- 再调用既有的 `onOpenAutomations()` 切到自动化主视图；
- `AutomationsSection` **订阅** `pendingCreateTarget`（而不是只在挂载时读一次），
  消费后打开 `{ mode: "create" }` 并把它交给 `AutomationEditView`。

订阅而不是挂载一次的原因：用户可能已经停在自动化页，此时导航状态不变、组件不会重新挂载，
只在挂载时消费会让右键失效。

### 2. 预选「目标会话」并预填会话标题，调度保持未添加

- 标题预填为该会话的标题（取 `task.title` 原值；会话无标题时回落新建默认值
  「未命名定时任务」），避免每条从会话发起的任务都叫同一个名字；
- 调度保持「未添加」状态（`scheduleRemoved = true`）；
- `prompt` 必须由用户填写；
- 与模板草稿（`AutomationDraft`）分开传递，避免模板语义强制要求 `cronExpr` 或把调度标成已存在：
  标题经 `AutomationCreateTarget.title` → `initialTitle` 这条窄通路传递，不合成草稿。

### 3. 默认目标项目 = 该会话所属项目

`AutomationsSection` 创建页的 `defaultWorkspacePath` / `defaultWorkspaceIdentity` 优先取
`pendingCreateTarget` 上的值，而不是当前自动化列表所在项目。这样从「全部项目」视图或其他项目
右键创建时，落点仍然是该会话的真实项目；远端会话仍按既有环境路由写目标环境。

## 行为

| 场景                                     | 表现                                                                                                   |
| ---------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| 会话列表（项目 / 时间线 / 未读视图）右键 | 菜单出现「为此对话创建定时任务」，点击后切到自动化创建页                                               |
| 分组视图右键                             | 同上，两个菜单实现保持同一语义                                                                         |
| 创建页打开                               | 目标项目默认为该会话项目；「目标会话」已选中该会话；标题预填为该会话标题（无标题则用默认值）、调度为空 |
| 标题预填后的语言切换                     | 预填标题视为业务数据，切界面语言不覆盖；仅自动填入的默认值跟随 locale 更新                             |
| 只读工作区 / 归档等禁用态                | 菜单项禁用，与其它任务动作同口径                                                                       |
| 手机远控（`isWebRemoteControl`）         | 不显示该菜单项：该壳层不渲染自动化主视图                                                               |
| 自动化主视图已打开时再次右键             | 仍会打开新的创建页（靠订阅态生效）                                                                     |

## 所有权与不变式

- **唯一所有者**：待消费意图归 `automationManagementStore.pendingCreateTarget`；侧栏只写一次，
  创建页消费即清空，不落盘、不跨窗口同步。
- **不新建第二条写入路径**：创建仍走 `AutomationEditView` → `createAutomation`，
  `targetTaskId` 仍由表单提交链路写入，侧栏不直接调用服务。
- **能力判定单一来源**：菜单项是否出现由 `ProjectTaskListContext` 上的 `onOpenAutomations`
  与 `isWebRemoteControl` 决定，不在各个菜单里手写环境判断。

## 失败语义

- 目标会话在创建页打开前被删除：会话下拉仍按目标项目重新读取，选中值可能不在候选中；
  用户重新选择或提交沿用既有校验，不静默换成「每次新建会话」。
- 目标项目离线：沿用既有「目标环境不可用禁止提交」；不回落本机项目。
- 意图未被消费（自动化主视图不可达）：`pendingCreateTarget` 保持到下一次消费，
  不产生副作用；不弹窗、不 toast。

## 迁移边界

- 无数据迁移、无协议变更。用户已有的定时任务不受影响。
- 该入口只负责「预选会话」；会话内通过 `CronCreate` 工具创建任务的原路径不变。
