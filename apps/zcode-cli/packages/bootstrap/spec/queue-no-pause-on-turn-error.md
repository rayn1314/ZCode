# TurnError 不再暂停队列

涉及包：`apps/zcode-cli/packages/bootstrap`（本 spec 主责，v4 投影与 auto-drain 桥接）。
引用包：`apps/zcode-cli/packages/core`（runtime drain 门同步）、`packages/shared`
（`queue.pauseReason` schema）、`packages/ui`（暂停提示条与文案）。

## 背景与问题

`TurnError` 会把整个队列切成 error-paused（`product-projection.ts` 的 `onTurnError`
写 `autoDrain=false` + `pauseReason="error"`），runtime 侧同步关闭行内 drain 门
（`core/src/runtime/methods/turn.ts`）。这条规则在实践中产生了三类故障：

1. **跨 Provider 污染**。队列项在入队那一刻冻结 `modelSelection`
   （`packages/shared/src/zcode-protocol-v4/input-intent.ts` 的 `conversationInputIntentSchema`），
   切换 Provider 只改“会话后续选择”，明确不碰队列里已冻结的项
   （`commands/handlers/model-config.ts` 的注释“不修改运行轮和队列已冻结的 Model”）。
   旧 Provider 入队的消息在恢复后仍用旧 Provider 重放，必然再次失败。
2. **恢复动作变成重试坏项**。点「继续」只是 `setAutoDrain(true)` 再提升队首，队首还是那条
   旧 Provider 的项，失败后自动提升失败路径又把队列重新暂停
   （`zcode-protocol/v4-bridge.ts` 的 `setQueueAutoDrain(false)`）。每点一次就是拿坏凭据再撞一次墙，
   表现为“停滞是长久的”。
3. **暂停颗粒度过粗**。任何 `TurnError` 都暂停整队，包括已经内部重试过的瞬时 5xx/429。

## 设计决策

- **D1 错误只结束当前轮，不改队列授权位**。`onTurnError` 不再写 `queue`，
  与 `TurnComplete(success)` 一致：队列原样保留、`autoDrain` 保持原值。
  新 CLI 写入的 `pauseReason` 收敛为 `"stopped" | "manual"` 两值；schema 保留 `"error"`
  作为兼容值（见迁移边界）。
- **D2 runtime drain 门与投影同源**。删除 `turn.ts` 中“非取消错误 + 有 pendingInputs
  → `queueAutoDrain=false`”的分支；`TurnCancelled`（用户 Stop）分支保持原样。
  两侧不再可能分叉成“投影允许续跑、runtime 关闭 drain”。
- **D3 不丢消息的不变量保持不变**。错误路径依旧不发 `TurnSteerDiscarded`；
  已 accepted 的队列项留在投影里，由 `onTurnTerminal` 触发的自动续跑按 FIFO 消费。
- **D4 保留自动提升失败的自保**。`sendQueuedNow` 本身抛错时仍走
  `setQueueAutoDrain(false)` 并记 warn（`v4-bridge.ts`），因为那是“这一项推不动”，
  与“轮次失败”不是同一件事。该暂停落 `pauseReason="manual"`，UI 显示通用文案。
- **D5 Stop 语义不动**。用户主动停止仍是 held 队列（`autoDrain=false` +
  `pauseReason="stopped"`），继续需要显式恢复。

## 行为

| 轮次结束方式 | queue 非空时 | autoDrain | pauseReason |
| --- | --- | --- | --- |
| `TurnComplete(success)` | 保留 | 不变 | 不变 |
| `TurnComplete(cancelled)`（用户 Stop） | 保留 | `false` | `stopped` |
| `TurnComplete(cancelled)`（立即发送抢占） | 保留 | 不变 | 不变 |
| `TurnError` | 保留 | **不变（本 spec 改动）** | 不变 |
| 自动提升本身抛错 | 保留 | `false` | `manual` |

`TurnError` 之后：`onTurnTerminal` → `autoDrainV4QueueIfReady` → `shouldAutoDrainV4QueueHead`
（`autoDrain=true`、队首 `queued`、非编辑锁、空闲、目标为空或 complete）→ 提升队首。

## 所有权与不变式

- 队列授权位的唯一写入方仍是 `setAutoDrain` 命令与 `TurnComplete(cancelled)` 的 held 派生；
  `TurnError` 不再是写入方。
- 投影 `queue.autoDrain` 与 runtime `queueAutoDrain` 必须同源，改动任一侧都要同步另一侧。
- `TurnSteerDiscarded` 仍只在用户删除、编辑提交、立即发送提升、session resume 时产生；
  错误路径禁止用它来“清理”队列。

## 失败语义

- 队列项持续失败会逐项被消费成失败轮，直到队列为空。这是“错误不暂停”的已知代价：
  用户选的是“失败不阻塞队列”，而不是“失败自动跳过坏项”。
- 若队列项在 `sendQueuedNow` 阶段就抛错（凭据失效、reservation 冲突等），队列回到
  `autoDrain=false` + `pauseReason="manual"`，交用户重试。

## 迁移边界

- `queue.pauseReason` 的 `"error"` 成员保留为 schema 兼容值，但新 CLI 不再写入。
  旧远端产物（未升级的 CLI 或云端 server）仍可能下发 `pauseReason="error"`，
  `queueStateSchema` 必须继续接受；UI 把它与缺省值合并到通用暂停文案
  （`chat.queue.paused.generic`），不再展示“由于当前响应出错”的专属文案。
- `chat.queue.paused.error` 文案已从全部 locale 删除。新 CLI 永远不再产出
  `pauseReason="error"`，所以新客户端不会走到该文案；旧客户端遇到新 CLI 也收不到该值。
- 无持久化格式变更，无数据迁移。队列本身仍不持久化（CLI 进程死亡即丢）。
- 协议面指纹只覆盖命令名与方法名，不含 schema 内部结构，因此本改动不构成硬门禁变更。

## 验收

- A1 `TurnError` 且队列非空 → 快照 `queue.autoDrain` 保持 `true`、无 `pauseReason`、
  队列项原样保留。
- A2 `TurnError` 后空闲 → 队首被自动提升并发送，不再需要点「继续」。
- A3 `TurnComplete(cancelled)` 仍产生 `autoDrain=false` + `pauseReason="stopped"`。
- A4 自动提升失败 → `autoDrain=false` + `pauseReason="manual"`。
- A5 `queueStateSchema` 继续接受 `"error"`（旧远端产物兼容）；UI 对 `"error"` 渲染
  `chat.queue.paused.generic`，且 `chat.queue.paused.error` 文案已从所有 locale 删除。
