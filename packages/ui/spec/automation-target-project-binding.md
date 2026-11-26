# 远端目标的定时任务绑定它自己的项目

- 主责包：`packages/ui`
- 跨包影响：
  - `packages/services`：`AutomationService.create` 把目标身份传给 `prepareProjectExecution`；Host 侧按 `workspaceIdentity` 做 host-scoped 项目解析（`packages/services/src/node.ts`）。
  - `packages/desktop`：派发路径把 `automation.projectId` 交给**目标 Host** 的 task service（本轮只补契约测试，不改派发逻辑）。
  - `packages/shared`：未改动（协议面不承载 `projectId`，见「迁移边界」）。

## 背景与问题

产品依据：[ADR 0005 决策补充（2026-11-09）](../../../docs/adr/0005-remote-workspace-execution-ownership.md)
与能力台账 RWS-013：

> 远端目标的 automation 绑定远端项目：服务层补 host-scoped project 解析，界面上的项目分组、筛选、统计与本地一致。

第一性原则是「本机是遥控器，执行在远端计算机上」。但上一轮刻意只在**本机目标**写 `projectId`：

- `AutomationEditView` 的提交只在 `isLocalAutomationWorkspaceTarget(...)` 为真时才带 `projectId`；
- 行上只留 `workspacePath` + `workspaceIdentity`，注释理由是「远端虚拟项目 id 属于云机项目表，
  带进本机库会解析到不存在的项目」。

后果：远端任务卡片、全部项目视图、编辑页都**看不出这条任务属于哪个项目**，与本机项目行为不一致。
根因不是「不该存」，而是**缺少 host 归属规则**：`projectId` 必须在**它所属的 Host 的项目表**里解析，
不能一律当本机项目解析。

## 设计决策

### 1. `projectId` 是「目标 Host 命名空间里的项目 id」

行的项目归属恒为 `(hostId, projectId)` 二元组。`hostId` 的来源优先级固定为：

1. 行上已固化的 `hostId`（本轮新写入的行都有）；
2. 否则由 `workspaceIdentity` 用仓库统一解析工具 `remoteHostIdFromWorkspaceIdentity()` 取；
3. 两者都没有 → `"local"`。

禁止手写字符串切分 identity；禁止用 `workspacePath` 猜测 Host（同一个 `/srv/app` 在本机与远端是两个项目）。

**不新增数据库列、不写迁移**：`automations.project_id`（可空 TEXT，无外键）与 `host_id`
（可空 TEXT）已能表达该二元组。

### 2. 创建时按目标身份解析，解析在目标 Host 内进行

`AutomationService.create` 收到 `projectId` 时调用 `prepareProjectExecution(projectId, { workspaceIdentity })`。
Host 的装配层（`packages/services/src/node.ts`）据此决定解析范围：

- 无远端身份 → 在本机项目表解析（与旧行为一致），快照 `hostId = "local"`；
- 有远端身份 → 把 `hostId` 路由给 `projectService.prepareSession({ projectId, hostId })`，
  由目标 Host 的 `IProjectService` 在自己的项目表里解析，快照记录该 `hostId` 与目标身份。

解析失败（项目不存在、目标 Host 离线）是**显式错误**：创建失败并回传原因，不静默回落本机项目，
也不把远端 `projectId` 交给本机表。

### 3. 派发沿用「目标 Host 解析」，不新增 host 参数

`packages/desktop/src/host/index.ts` 的 `dispatchCronRun` 先 `resolveAutomationTargetServices(request)`
（按 `workspacePath` + `workspaceIdentity` 命中远端 scoped services；命中不到且身份是远端就抛错、不回落本机），
再在**目标 services** 上 `zcodeTaskService.createTask({ projectId })`。因此 `projectId` 天然在目标 Host 内解析，
本轮不改派发实现，只补契约测试守住「远端身份不回落本机」。

`prepareProjectExecution` 原先无条件 `hostId: "local"`，会把远端项目快照改写成「本机 + 项目不存在」，
并抹掉 `workspaceIdentity`。这是本轮必须修的根因；修法见决策 2，不靠 try/catch 兜底。

### 4. 界面候选与展示都按 `(hostId, projectId)` 解析

- 候选项目来源改为**项目目录树**（本机项目 + 已登记远端项目及其在线状态），
  不再只读本机 `readProjects()`；远端候选仍要求「在线 + 有主目录」，才能生成可派发的身份。
- 卡片/列表展示项目名：先用 `(hostId, projectId)` 在目录树里找；找不到再退化到可读的 `workspacePath`。
  **永远不把 `remote:ssh:...` 身份串当项目名显示**。
- 编辑页回填：行的选择键是 `[hostId, projectId]`；老行没有 `projectId` 时按 `workspacePath + identity`
  匹配到同一候选（`findAutomationWorkspaceOptionForWorkspace`），不回落 `options[0]`。

### 5. 过滤口径不变

`automationWorkspaceScope.ts` 的身份 key（`workspaceIdentity?.trim() || workspacePath`）是上一轮刚合入的产品决定，
本轮只补展示，不改过滤实现与「当前项目 / 全部项目」开关语义。

## 行为

### 创建

| 目标                         | 落库                                                           | Host 解析                                        |
| ---------------------------- | -------------------------------------------------------------- | ------------------------------------------------ |
| 本机项目                     | `project_id` = 本机项目 id，`host_id` = `local`                | 本机项目表                                       |
| 在线远端项目                 | `project_id` = 目标 Host 的项目 id，`host_id` = 远端 Host 身份 | 目标 Host 项目表（路由到远端 `IProjectService`） |
| 目标 Host 离线 / 项目已删除  | 不落库；错误回传                                               | 失败即报错，不回落本机                           |
| 仅 workspace、无 `projectId` | `project_id` 为空                                              | 不解析项目（身份承载）                           |

### 展示

- 卡片（`AutomationsSection`）：在「全部项目」视图（或无 workspace 上下文的全局总览）显示项目标签；
  项目名按 `(hostId, projectId)` 解析，远端项目附带设备名。
- 解析不到项目：标签显示 `workspacePath`（如 `/srv/app`），tooltip 给出完整路径与目标身份；
  不显示空、不显示 id、不显示原始身份串。
- 项目在线状态不可用（离线缓存 / 已从列表移除）：仍显示缓存项目名或路径，不抛错、不崩溃。

### 编辑

- 打开已有任务时把 `[hostId, projectId]` 作为首选键；命中候选即回填该候选，标签用候选项目名。
- 远端任务的项目选择器保持只读（编辑锁定原项目），但标签必须是可读项目名或路径。

## 所有权与不变式

- **唯一所有者**：`automations` 表行持有 `(hostId, projectId, workspacePath, workspaceIdentity)`；
  行落在哪个库由目标环境决定（本机目标进本机库，远端目标进远端库，见
  [services 侧 spec](../../services/spec/automation-remote-ownership.md) D5）。UI 不缓存第二份归属，
  展示与编辑都从行派生，写操作按行来源环境路由。
- **解析口径唯一**：Host 归属只由 `hostId` 或 `workspaceIdentity` 推导；`projectId` 只在其宿主目录里解析。
- **派发不跨环境回落**：远端身份找不到 logical session 必须报错（`resolveAutomationTargetServices` 既有语义）。
- **上限口径按库**：`AUTOMATION_CREATE_LIMIT` 是**每个库** 20 条；表单按目标项目所属环境计数，
  store 与服务端事务做最终校验（不拿合并后总数卡某一来源）。

## 失败语义

| 场景                                | 表现                                                             |
| ----------------------------------- | ---------------------------------------------------------------- |
| 创建时目标 Host 离线                | 创建失败，toast 给出错误原因；不写行、不改选项目                 |
| 创建时远端 projectId 在目标表不存在 | 创建失败（`project.not-found` 语义）；不回落本机项目             |
| 展示时项目已从目录消失              | 标签退化为 `workspacePath`；卡片可正常打开                       |
| 展示时远端项目离线                  | 显示目录缓存的项目名；派发时由既有失败原因提示「目标不可用」     |
| 老行没有 `hostId` / `projectId`     | 展示与编辑按 `workspacePath + identity` 匹配；匹配不到则显示路径 |

## 迁移边界

- 历史远端行（只带 `workspacePath` + `workspaceIdentity`）**不回填** `projectId`：项目归属在当时未记录，
  推断会写错账。它们继续以身份承载，展示退化为路径；用户重新保存该任务时本轮不改变其项目归属
  （编辑页锁定原项目）。需要绑定时按「新建任务」重新建立。
- 协议面（`zcodeAutomationCreateParamsSchema`）不承载 `projectId`，手机/CLI 创建的远端任务没有项目绑定；
  本轮不改协议（RWS-018/020 的协议扩展与本条独立）。
- 云机库历史行不迁移，随云机数据根自身生命周期。
