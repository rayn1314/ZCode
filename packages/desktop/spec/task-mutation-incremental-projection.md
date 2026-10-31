# 任务变更的增量投影落地

涉及包：`packages/desktop`（主责）、`packages/services`（任务服务契约）、`packages/shared`（V4 帧）。

## 背景与问题

`window-controller.mutateTask` 是侧栏所有任务写操作的唯一入口（标已读、重命名、置顶、归档、
删除、项目级全部已读）。原实现无论哪种 mutation，写完都执行一次
`refreshSource(resolved, true)`：重读远端完整 task-index（`listTasks` / `listPinnedTasks` /
`listArchivedTasks` 三份列表）再整体重建投影。

在本地 workspace 上这次重读是毫秒级；在远程 workspace（WSL / relay）上要跨进程往返，
实测「点一下会话行」阻塞 1.6~7.2 秒（2026-10-31 日志，重启桌面端后仍然复现）。用户感知为
「远程内的会话特别卡」，且刷新桌面端无效——因为瓶颈在远端读取，不在渲染进程。

## 设计决策

1. **写入回包优先于重读。** 多数 mutation 的返回值已经描述了本次写入的结果：
   `setTaskUnread` 返回写入后的权威 `ZCodeTaskMeta`；批量删除返回 `deletedTaskIds`；
   项目级全部已读返回 `clearedTaskIds`。这些足够推导行状态时，投影直接增量落地。
2. **投影仍是行状态的唯一 owner。** 增量落地放在 `windowHostControllerProjection` 内，
   通过既有的 `publishTaskDeltas` 发帧；调用方不自行改行，避免出现第二条写入路径。
3. **权威刷新降级为后台对账。** 增量成功后仍触发一次 `refreshSource(..., true)`，但不
   `await`：它只负责收拢远端并发写（其它客户端改了同一任务），不参与本次交互等待。
   失败只走 `onSourceError`，不影响已提交的写操作。
4. **回包不足以推导时保留原路径。** `rename` / `pin` / `archive` / `delete` 的服务端返回值
   是 `void`，没有权威 meta。这些 mutation 在投影里按已知意图本地落地（标题、成员标记、
   行删除），同时**仍等待**一次权威刷新，保持原有语义。
5. **`open` / `resume` 不改行。** 它们只验证唯一 source，增量落地直接返回 `true`。

## 行为

`applyTaskMutation({ scope, address, mutation, result })`：

| mutation                     | 落地方式                                                  | 是否跳过等待刷新 |
| ---------------------------- | --------------------------------------------------------- | ---------------- |
| `mark-read` / `mark-unread`  | 用回包 meta 覆盖该行（保留 membership 与 searchSnippets） | 是               |
| `rename`                     | 本地写 title + `titleOverridden`                          | 是（另后台对账） |
| `pin`                        | 本地写 `membership.pinned`                                | 是（另后台对账） |
| `archive`                    | 本地写 `membership.archived` / `active`                   | 是（另后台对账） |
| `delete`                     | 本地摘除该行                                              | 是（另后台对账） |
| `delete-archived` / `-batch` | 按 `deletedTaskIds` 摘行；`skipped` / `failed` 保留       | 是               |
| `mark-workspace-read`        | 按 `clearedTaskIds` 清 `unreadAt`                         | 是               |
| `open` / `resume`            | 不改行                                                    | 是               |

返回 `false` 表示回包不描述逐行结果（例如批量接口没返回 id，或投影里缺该行），调用方
退回 `await refreshSource(..., true)` 的原路径。

## 所有权与不变式

- 行状态只由投影写；`applyTaskMutation` 与 `replaceSourceSnapshot` 共用同一套
  `buildSourceRows` + delta 发布，二者不会产出不同形状的帧。
- 增量落地只改本次 mutation 涉及的 membership，不触碰其它行、不重置 overlay
  （live status / activity / pendingInteraction 仍由 sessions-index overlay 决定）。
- `mark-read` 的 CAS 语义不变：写入 marker 仍取自本次回包，不被重查投影替换。

## 失败语义

- 增量落地抛错（未知 mutation 分支）与原有 exhaustive 检查一致，属于编程错误。
- 后台对账失败只上报 `onSourceError(scope, "refresh", error)`；已提交的写操作不回滚，
  也不会被伪装成可重试失败。

## 迁移边界

无持久化或协议字段变更。旧 renderer / 旧 host 组合仍按原路径全量刷新，行为不变。

一处可观察的行为变化：`mark-read` / `mark-unread` 的回包不再等待权威刷新，因此「写入已提交、
但后台对账期间 source 被替换」这种竞态不再以 `未读写入期间 source 已失效` 拒绝回包，而是
直接返回本次写入的权威 marker。写入本身仍作用于写入时解析到的 source；后台刷新仍受
`refreshSource` 内部的 source 身份校验保护（`sourceTaskServices.get(key) === taskService`），
不会把旧 source 的快照写进新 source。写入**提交前**发生的 source 替换仍会拒绝（前置断言未变）。
