# 队列自动续跑重入死锁与超时租约回收

涉及包：`apps/zcode-cli/packages/bootstrap`（本 spec 主责：`src/zcode-protocol/v4-bridge.ts`、`src/zcode-protocol-v4/v4-gateway.ts`、`src/zcode-protocol-v4/commands/`）。
引用包：`apps/zcode-cli/packages/core`（复用既有 `releaseForegroundPromotionLease`，不改接口）。
相关 spec：`command-inbox-timeout.md`（命令 execute deadline）、`queue-auto-drain-any-turn-terminal.md`（自动续跑触发点与单飞）。

## 背景与问题

云机实证（2026-12-26，`sess_e6fb0a60-8336-4304-b5d9-553be0db1874`）：

1. 08:52 用户运行 `/compact` 时 turn 1 仍在跑，compact 以队列项入队。
2. 09:02:54 turn 1 结束触发 auto-drain：`evaluateAutoDrainV4QueueIfReady` 经
   `nativeExecutor.execute(sendQueuedNow, { autoDrainPromotion: true })` 提升 compact 队首。
   handler 在 `removeQueueItem` 之后按既有语义执行
   `await host.afterLegacyStateMutation(record, "queue_compact_promoted")`；该钩子内部
   `await autoDrainV4QueueIfReady(record)`，而此刻同一会话的单飞 `autoDrainInFlight`
   正是**自己这次评估**的 promise——handler 等待自己 → 永久死锁，
   `autoDrainInFlight` 的 `finally` 永不执行，条目永不删除。
3. 同型路径：`sendGoalCommand` 提升经 `applyGoalCommand` → `continueGoalAfterChange`
   也 `await afterLegacyStateMutation`（`goal_set` / `goal_replaced` / `goal_resumed`），
   自动提升 goal 队首同样自等。
4. 死锁后普通 `sendText` 不经过 `afterLegacyStateMutation`，会话表面还能继续用 2.5 小时；
   所有经过该 mutation 边界的路径都挂死。
5. 11:36:05 用户编辑消息重发（`editUserQuery`）：rewind 成功后卡在
   `submitConversationRewind` 的 `afterLegacyStateMutation`；11:37:05 网关 60s execute
   deadline 只释放 CommandInbox gate 与 ledger，**handler 仍挂起，其 `finally` 不执行，
   `edit:<commandId>` 前台提升租约永久泄漏**。
6. 后果：普通发送因 `hasActiveOrQueuedTurnWork()` 恒真被入队（删掉队列再发仍进队列）；
   `sendQueuedNow`（立即发送）报 `v4 queue promotion is owned by another lease: edit:…`；
   `editQueueItem` / `releaseQueueItemEdit` 在核心改写完成后卡在同一
   `afterLegacyStateMutation` 并 60s 超时；`deleteQueueItem` 不经过该边界所以正常。

## 设计决策

- **D1 自动续跑单飞必须重入安全**：`autoDrainV4QueueIfReady` 用 `AsyncLocalStorage` 记录
  「本次评估派生」的异步上下文。同会话已有 in-flight 时：
  - 重入调用（当前异步上下文属于该 in-flight run）只登记 `autoDrainQueued` 并立即
    resolve，由外层 `do/while` 在本次评估结束后统一重评；
  - 非重入调用保持既有合并语义：登记一次后续重评并等待该 in-flight promise。
- **D2 每次 run 用独立 entry 标识**：单飞表存 `{ promise }` entry 对象，`AsyncLocalStorage`
  里放同一个 entry；只有 `store === 当前 in-flight entry` 才判重入。run 结束 `finally`
  删除 entry 后，派生出的后台任务（如 compact 后台轮）持有的旧上下文不会误命中后续 run。
- **D3 超时回收 command-scoped 前台提升租约**：网关在 `V4CommandExecuteTimeoutError`
  分支 settle 前调用宿主钩子 `releaseCommandForegroundLeases(sessionId, commandId)`；
  bootstrap 按 `edit:<commandId>` / `send-now:<commandId>` / `queue-promotion:<commandId>`
  三个 ID 调用既有 `releaseForegroundPromotionLease`。租约 ID 的唯一构造点在
  `commands/input-admission.ts`，handler 与超时回收共用，禁止各自拼字符串。
- **D4 不改队列消费规则与命令 deadline**：`shouldAutoDrainV4QueueHead`、60s deadline、
  CommandInbox 裁决、handler 契约与投影语义全部保持原样；只修单飞重入与超时回收。

## 行为

| 场景 | 修复前 | 修复后 |
| --- | --- | --- |
| auto-drain 提升 compact 队首 | handler 在 `queue_compact_promoted` 自等，会话单飞永久卡死 | mutation 边界立即返回并把重评排进外层循环；compact 启动、队列项移除、触发命令正常 ACK |
| auto-drain 提升 goal 队首 | `continueGoalAfterChange` 自等，同样卡死 | 同上，不挂起 |
| 外部 mutation 与 auto-drain 并发 | 等待 in-flight（既有语义） | 不变；仍合并成一次后续重评 |
| 命令 execute 超时且 handler 持有 `edit:` / `send-now:` / `queue-promotion:` 租约 | 租约永久泄漏，会话被判忙、立即发送被租约拒绝 | 超时 ACK 前回收该命令派生租约；后续发送/立即发送恢复正常 |
| 超时 handler 迟到恢复 | — | `finally` 里的重复 release 幂等（leaseId 不匹配返回 false）；重新 admission 按当时真实状态裁决 |

## 所有权与不变式

- 自动续跑评估仍唯一由 `autoDrainV4QueueIfReady` 持有单飞；重入安全不引入第二把锁或
  第二个评估器，同会话同一时刻最多一个评估在跑。
- 前台提升租约仍唯一归 Core runtime 持有与释放；网关只调用既有
  `releaseForegroundPromotionLease`，不复制租约状态。
- 超时回收只释放由该 commandId 派生的三个租约 ID，不触碰其他命令或自动续跑
  （`queue-promotion:auto-…`）持有的租约。
- 重入触发仍会把 `autoDrainQueued` 置位，保证外层循环至少再评估一次（快照与后续
  drain 都不丢失）。

## 失败语义

- 重入触发的 mutation/重评异常按既有路径告警；单飞 run 的 `finally` 仍会删除 entry，
  不会把异常变成永久占位。
- `releaseCommandForegroundLeases` 抛错只记 `v4.command.execute.timeout.lease`，
  不覆盖超时终态 ACK。
- 超时后 handler 迟到完成不改写 ACK（`settleOnce` 幂等，见 `command-inbox-timeout.md`）；
  其副作用按各命令既有幂等边界处理。

## 迁移边界

无持久化格式、协议字段、环境变量与公共接口变化；仅进程内调度与超时回收。旧会话冷恢复、
既有队列操作与 held/goal 语义不变，无需数据迁移。

## 验收

- A1 经真实 v4 bridge 单飞自动提升 compact 队列项：触发命令在有限时间内返回 accepted，
  compact 被启动、队列项被移除，无挂起。
- A2 经真实 v4 bridge 单飞自动提升 `sendGoalCommand` 队列项：同样不挂起。
- A3 命令超时且 handler 持有 `edit:` / `send-now:` / `queue-promotion:` 之一：超时 ACK 后
  租约已释放（不同 leaseId 可再 acquire，或 sendQueuedNow 不再报租约冲突）。
- A4 非重入并发触发仍合并为一次后续重评，不重复提升、不误暂停队列。
