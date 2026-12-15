# 远端宿主创建定时任务必须保留目标 workspaceIdentity

- 主责包：`packages/services`
- 跨包影响：`packages/ui`（自动化表单传入 `workspaceIdentity` 的协议不变）、`packages/server` 与 `packages/zcode-server-cli`（云机 Source Server 的 `projectStorageHostId` 是自身 `remote:server:<id>`）。

## 背景与问题

在云机（Source Server）的 workspace 页创建「自动新建会话」定时任务时：

- 保存出的 automation 行 `workspace_key` 是裸路径、`workspace_identity` 为 NULL、`location_kind` 为 `local`；
- 到点派发后新建的会话任务行同样以裸路径为 `workspace_key`、`workspace_identity` 为 NULL；
- 桌面端打开该会话订阅会话时，远端 `resolveSessionDirectories` 按带前缀的 workspace identity 查不到任务行，`assertRemoteTaskDirectories` 抛出 `project.remote-project-required`。

绑定已有会话的定时任务不受影响：该分支跳过项目执行解析，`workspaceIdentity` 原样进入行数据；只有「每次触发新建会话」路径会命中。

根因有两处：

1. `createLocalServices` 的 `prepareProjectExecution` 用 `hostId !== ownerHostId` 决定是否返回 `workspaceIdentity`。云机 Source Server 的 `ownerHostId` 本身就是目标 identity 解析出的 hostId，条件为假后返回的是 `workspaceIdentity: undefined`。
2. `AutomationService.create` 以 `{ ...createParams, ...execution }` 合并快照，执行结果里的 `undefined` 覆盖了调用方传入的真实 `workspaceIdentity`。

## 设计决策

1. **identity 只看事实来源，不按 Host 是否是自己丢弃。** 快照身份取 `prepared.workspaceIdentity ?? target?.workspaceIdentity`；有值才写入快照。本机项目两者都没有，自然不带 identity，不编造；云机 Source Server 的目标本身就是远端 Host，必须保留。
2. **快照省略字段不得回写覆盖调用方身份。** `AutomationService.create` 合并执行快照时，快照未给出 `workspaceIdentity` 则沿用 `createParams.workspaceIdentity`，防止同一路径再被抹掉。
3. **不改远端单根不变式与 UI 协议。** `project.remote-project-required` / `remote-single-root-required` 判据不变；表单与 RPC 继续传真实 `workspaceIdentity`。

## 行为

- 云机页新建（`projectId`，无 `targetTaskId`）：automation 行的 `workspace_key` 与 `workspace_identity` 均为 `remote:server:<id>:<workspacePath>`，`location_kind=remote`。
- 派发新建的会话任务行：`workspace_key` / `workspace_identity` 与 automation 行同值，UI 打开会话可正常订阅。
- 本机项目新建：仍不带 `workspaceIdentity`，`location_kind=local`，行为不变。
- 绑定已有会话新建：行为不变，仍跳过 `prepareProjectExecution`。

## 所有权与不变式

- `workspaceIdentity` 的唯一事实来源是项目解析结果或调用方传入的目标身份；不得由 hostId 比较结果推断或清除。
- `automation.workspace_key` 始终由 `resolveWorkspaceKey({ workspacePath, workspaceIdentity })` 派生；存在远端 identity 时必须与 identity 一致。
- 远端任务的 `tasks` 行必须属于同一 workspace identity，否则 `resolveSessionDirectories` 继续 fail closed。

## 失败语义

| 场景                                       | 出口                                   |
| ------------------------------------------ | -------------------------------------- |
| `prepareSession` 失败                      | 错误照常冒泡，不写行                   |
| 本机项目无 identity                        | 不编造 identity，按本地行保存          |
| 调用方带远端 identity、快照未返回 identity | 保留调用方 identity，禁止写成裸路径    |
| 远端任务行确实没有项目归属                 | 仍抛 `project.remote-project-required` |

## 迁移边界

- 代码修复只影响此后创建的行。
- 已落库的受损行需要数据修复（automation 行缺失除外：一次性任务完成后已按清理规则删除；其新建的会话 `tasks` 行修正 `workspace_key` 与 `workspace_identity`，会话库 `session.workspace_id` 按同一 identity 补齐）。修复后旧会话可正常打开，无需改远端不变式或增加读路径兜底。

## 验收

- `packages/services/test/automationTargetProjectBinding.test.ts`：执行快照省略 `workspaceIdentity` 时仍保留调用方传入的远端 identity 并落库；本机项目不编造 identity。
- 云机受损行修复后，桌面端打开目标会话不再报 `project.remote-project-required`。
