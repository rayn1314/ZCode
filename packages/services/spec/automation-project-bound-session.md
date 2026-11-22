# 定时任务：目标项目与绑定会话可以共存

- 主责包：`packages/services`
- 跨包影响：
  - `packages/ui`：新建表单同时提交 `projectId` 与 `targetTaskId`（`AutomationEditView` 的「目标项目 + 执行会话」）。
  - `packages/desktop`：派发路径已经以 `targetTaskId` 优先，`projectId` 只在「未绑定会话」分支被使用（`packages/desktop/src/host/index.ts` 的 `dispatchCronRun`）。

## 背景与问题

管理页允许用户同时选择目标项目和「执行会话」（绑定一个既有会话）。服务端 `AutomationService.create` 在两者同时存在时抛 `project.bound-task`：

```ts
if (createParams.projectId) {
  if (createParams.targetTaskId) throw new Error("project.bound-task");
```

这条禁令与系统的实际执行语义不一致：

1. 派发时只要 `targetTaskId` 存在，就 `resumeTask(targetTaskId)`，`projectId` 完全不参与，也不创建新会话；
2. 编辑路径（`AutomationService.update`）没有同样的校验，用户可以先创建任务、再进入编辑补绑会话并保存成功；
3. 云端项目都是有 `projectId` 的真实项目，所以「云机任务 + 绑定既有云会话」在创建时 100% 失败，错误又被 UI 统一显示成「创建失败，请重试」，用户无法知道原因。

结论：这是创建路径独有的、与派发语义矛盾的限制，不是业务不变式。

## 设计决策

1. **允许 `projectId` 与 `targetTaskId` 共存。** 绑定会话是执行落点；`projectId` 降级为「行归属 / 列表分组 / 编辑回填」用的元数据。
2. **绑定会话时跳过 `prepareProjectExecution`。** 该回调会解析项目主目录并可能因「项目不存在 / 主目录缺失 / Host 离线」失败；绑定会话的执行完全不依赖这次解析，不能让它阻断一个本可正常触发/立即运行的任务。
3. **`hostId` 仍要正确落库。** 跳过快照时由 `resolveAutomationProjectHostId({ workspaceIdentity })` 派生（远端身份取 Host 前缀，本机回落 `local`），保证 `(hostId, projectId)` 二元组的归属口径与未绑定路径一致。
4. **不重写调用方给的 workspace 字段。** 绑定会话时 `workspacePath` / `workspaceIdentity` / `additionalDirectories` 原样落库，服务端不从项目主目录反推——避免把绑定的远端会话改写到另一个路径上。
5. **未绑定会话的路径保持不变。** `projectId` 且无 `targetTaskId` 时，仍要求 `prepareProjectExecution` 并以其快照为准（`project.creation-unavailable` 等错误语义不变）。

## 行为

| 创建入参                       | 处理                                                                     |
| ------------------------------ | ------------------------------------------------------------------------ |
| 无 `projectId`                 | 现状：只落调用方给的 workspace 字段                                      |
| `projectId`，无 `targetTaskId` | 现状：调用 `prepareProjectExecution`，快照覆盖 workspace 字段与 `hostId` |
| `projectId` + `targetTaskId`   | 跳过 `prepareProjectExecution`；`hostId` 由 identity 派生；其余字段原样  |
| `targetTaskId`，无 `projectId` | 现状（会话内创建）                                                       |

- `scheduleRule` / `endAt` / `catchUpMissed` / 生命周期计算不受影响。
- 运行次数、错过补跑、一次性判定等既有语义不变。

## 所有权与不变式

- **唯一所有者**：自动化行的 `(hostId, projectId, workspaceKey)` 仍由 `AutomationService.create` 一次写入。
- **单一真源**：绑定会话任务在派发时的执行落点只由 `targetTaskId` 决定（已实现），本次不改派发。
- **不变式**：`targetTaskId` 存在时，`projectId` 只用于展示/分组，不得用于创建会话或改写路径。
- **一致性责任**：UI 的会话候选按当前目标项目读取，因此绑定的会话天然属于所选项目；服务层不额外做跨项目会话归属校验。

## 失败语义

- 绑定会话时不再产生 `project.bound-task`。
- 绑定会话时不再因项目解析失败（`project.not-found` / `project.primaryRootMissing` / `project.host-offline`）而失败。
- 未绑定会话的失败语义与错误码保持不变。

## 迁移边界

- 不新增列、不写迁移；`project_id` / `host_id` / `target_task_id` 已能表达该组合。
- 存量「已完成 / 已失败」的任务不受影响。
- 旧客户端仍可能因为自己的校验不提交该组合；服务端向后兼容。
