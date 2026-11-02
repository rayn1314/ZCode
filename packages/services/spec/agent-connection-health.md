# Agent 连接健康与缓存复用

> 涉及其它包：`packages/ui`（订阅失败的错误分类清单）、`packages/server` 与桌面 Host（都跑同一份 services 代码）。

## 背景与问题

2026-11-02 实测：在 WSL 远端工作区点「运行已保存的全局工作流」，连续 4 次失败并提示
`ZCode agent stdio transport is closed`，期间没有任何新 Agent 进程被拉起，只能重启 App 才恢复。
同一时段 `listSavedWorkflows`、`project.readTree` 等不经过 Agent 的调用全部正常。

失败点与链路（日志与代码逐项对得上）：

1. 工作流「运行」= 给目标项目建空会话 → 发 `startSavedWorkflow`，走 `sendConversationCommandV4`
   （同时刷新命令目录走 `queryConversationCommandsV4`）。
2. 两个 RPC 都在 `getOrStartReadOnlyClient()` 的**第一条请求**（`runtimeCapabilities`）上抛错，
   耗时 8–28ms，说明 `processManager.getClient()` 交回来的 client 拿到手时传输已经关了。
3. 之前的 Agent 进程 3 秒就优雅退出（`dynamic_workflow.service.closing`），Host 却把这条连接留在缓存里。

根因是**"连接还能不能用"这件事没有被建模**：

- `ZCodeProtocolClient` 只在被主动 `dispose()` 时才有 `isDisposed`；transport 关闭（子进程退出、
  stdio 断开、远端换代）只是 reject 在飞请求 + fire 一次 `onClose`，**不会置位任何状态**。
- 所有复用判据都只问 `isDisposed`：
  `zcodeAgentService.isReusableActiveClientEntry`、`zcodeAgentProcessManager.getClient`、
  `getExistingClient`、`publishAvailable`。
- 于是只要 `onClose` 这一发事件没有落到服务层，`activeClientsByWorkspaceKey` 就永久缓存一条死连接：
  后续每个请求都在 `transport.send` 处抛同一句错误，又因为"缓存命中"永远不重新拉起进程。
- 事件会丢的原因：`getOrStartReadOnlyClient()` 是「先 `getClient()` 拿 client，再 `wireClient()` 订阅
  `onClose`」。子进程在这两步之间退出时，事件当场丢失，迟到订阅者再也等不到。

## 设计决策

一句话原则：**"能不能干活"是连接自己的事实，缓存复用先问它；问到不能用就当场作废并重开，
用户永远不该看见"连接是关的"这种内部状态。**

1. **状态层（唯一判据）**：`ZCodeProtocolClient.isClosed = disposed || transportClosed`。
   被动关闭与主动回收语义相同——都表示"这条连接不能再用"。`isDisposed` 收窄为只回答"谁关的"，
   不再作为复用判据。
2. **复用层（一处判定、处处生效）**：服务层与进程管理器的所有复用入口统一用 `isClosed`；
   命中关闭态时清 stale entry 并返回"不可用"，让调用方按 start-if-needed 重新拉起，
   或按 existing-only 退化为"无运行时"。
3. **事件补齐层**：`wireClient()` 订阅后立刻补检一次 `isClosed`，让迟到订阅者立即走与
   `onClose` 完全相同的清理路径（同一份 `handleClientClosed`），堵住丢事件窗口。
4. **自愈层**：`withClientRecovery(params, acquire, operation)` 把「取连接 → 发送」当成一个可重试动作。
   只对 `isZCodeProtocolClientUnavailableError`（发出前就发现连接没了）重取一次；其余错误原样上抛。
   `readWorkspacePresentation` 原先的局部重试循环改为复用该封装（旧实现已删除）。

## 行为

| 场景                                              | 期望行为                                       |
| ------------------------------------------------- | ---------------------------------------------- |
| 缓存连接已关闭（是否 dispose 都一样）             | 复用判据返回 false，清理 entry，重新拉起进程   |
| 子进程在 `getClient()` 到 `wireClient()` 之间退出 | 订阅后补检触发清理，下一次请求重开进程         |
| 关闭事件先于 `onClose` 清理到达（发送时才暴露）   | `withClientRecovery` 作废该连接并重发一次      |
| 连续两次拿到的都是关闭态连接                      | 按原始错误上抛，不无限重试                     |
| 连接健康                                          | 行为与改动前完全一致，不额外重试、不额外 spawn |

## 所有权与不变式

- 关闭态的唯一来源是 `ZCodeProtocolClient`（transport `onClose` 或自身 `dispose`）；不允许上层各写一份字面量判断。
- 错误文案的两处（`ZCode agent stdio transport is closed` / `ZCode Protocol client is disposed`）
  由 `isZCodeProtocolClientUnavailableError` 单点分类。
- 缓存清理只有一条路径：`invalidateWorkspaceClient(workspaceKey, client)`，带 identity 守卫，
  不会误删同 workspace 的更新一代 client。
- 重试上限为 1 次；`command` 类信封在重试期间保持不变（commandId 不变，CLI 按 commandId 幂等）。

## 失败语义

- 关闭态是**可恢复事实**，不是错误：不写 error 日志，按 info/warn 记录"作废并重取"。
- 只有第二次仍不可用、或错误与连接无关时才上抛给调用方。
- 在飞请求被打断（`ZCode agent transport closed: <reason>`）仍按失败上抛：请求可能已写出，
  不满足"重试无副作用"的前提。

## 迁移边界

- 不改协议、不改 RPC 表面，桌面/远端两端各自升级即生效；旧 Host + 新 CLI 或反之都不受影响。
- `packages/ui/src/v4/conversationProjectionStore.ts` 的 `isRuntimeRecycleError` 文案清单保持不变：
  本次没有改任何错误文案。
- 不属于本 spec 的范围：跨服务器（WSL / SSH / 本地）之间 `workflows/` 目录监听的路径串台
  （表现为 `file-watcher.watch FAIL ... ENOENT/EACCES` 噪音），与本问题无关，单独治理。

## 验收

- `packages/services/test/zcodeProtocolClient.closedState.test.ts`：关闭态与不可用错误分类的核心契约。
- `packages/services/test/zcodeAgentProcessManager.test.ts`「已有连接被对方关闭后，下一次 getClient
  重新拉起进程而不是交出死连接」：复用判据的契约。
