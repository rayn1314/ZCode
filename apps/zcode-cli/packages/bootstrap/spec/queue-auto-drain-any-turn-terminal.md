# 队列自动续跑覆盖所有轮次终态

涉及包：`apps/zcode-cli/packages/bootstrap`（本 spec 主责，v4 gateway 与 legacy bridge）。
引用包：`apps/zcode-cli/packages/core`（后台任务通知轮在 runtime command queue 中执行，
不经过 bootstrap `startPromptTurn`；本轮不改 core）。

## 背景与问题

普通 queue 的自动提升由 `v4-bridge.ts` 的 `autoDrainV4QueueIfReady` 负责，但它的触发点只有两处：

1. 用户 prompt 轮结束时 `prompt-turn.ts` 的 `finally` 调 `afterLegacyStateMutation`；
2. goal 目标变成 `complete` 时的 `onTargetCompleted`。

当排队消息是在**后台任务通知轮**（subagent 完成后由 core `runTaskNotificationBatch`
起的轮次）运行期间发出的，这一轮结束后既不经过 `startPromptTurn`，目标也不存在，
于是没有任何地方重新评估队列。用户消息会一直留在队列里，直到下一次用户 prompt 轮结束
或手动“立即发送”。

云机实证（2026-12-18，`sess_9c524410`）：16:38:00 入队的 `sendText`（queue），
入队时正在跑 16:37:35 由 `background_task` 通知触发的轮次；16:38:14
`turn.completed` 与 `background_task.notification.batch_completed` 后队列没有提升，
中间又跑完多轮后台通知轮次仍不提升，直到 17:26:58 才被手动/后续轮次提升（等待 49 分钟）。
该会话 `session_target` 为空，排除 goal gate。

## 设计决策

- **D1 轮次终态统一重评队列**：`ConversationV4Gateway` 在 live 投影提交
  `TurnComplete` / `TurnError` 后调用宿主钩子 `onTurnTerminal(sessionId, event)`；
  `v4-bridge` 收到后走同一个 `autoDrainV4QueueIfReady`。用户 prompt 轮、后台通知轮、
  goal 续跑轮共用这一条重评边界，不按轮次来源分叉。
- **D2 不新增消费规则**：自动提升与否仍只由 `shouldAutoDrainV4QueueHead` 裁决
  （`autoDrain`、`dispatchState=queued`、非编辑锁、空闲、目标为空或 complete）。
  Stop/取消形成的 held 队列不会因此被自动恢复；目标未完成的 goal gate 保持原样。
  `TurnError` 不再暂停队列（见 [queue-no-pause-on-turn-error.md](./queue-no-pause-on-turn-error.md)），
  因此轮次失败后队列按原 `autoDrain` 正常续跑。
- **D3 同会话自动提升单飞**：所有触发点（`afterLegacyStateMutation`、`onTargetCompleted`、
  `onTurnTerminal`、retry timer）都经过同一单飞包装。评估进行中到达的新触发只登记一次
  后续重评，等当前评估结束后再跑一次；避免两个 `sendQueuedNow` 并发导致后到者收到
  `V4QueueItemReservedError` 并把队列误暂停。
- **D4 宿主动作 detached**：`onTurnTerminal` 回调只发起 detached 评估，任何异常记日志，
  禁止阻塞 gateway 事件投影或反向影响轮次收口。

## 行为

| 轮次结束方式 | autoDrain=true + queued 消息 | 备注 |
| --- | --- | --- |
| 用户 prompt 轮正常结束 | 自动提升队首 | 原有路径保留 |
| 后台任务通知轮正常结束 | 自动提升队首 | 本轮新增覆盖 |
| goal 验证完成 | 自动提升队首 | 原有 onTargetCompleted 路径 |
| goal 仍 active/paused/verifying | 不提升 | D2 goal gate |
| 停轮/取消且队列 held | 不提升 | `autoDrain=false` 由投影先落定 |
| 轮次失败（`TurnError`）且队列非空 | 自动提升队首 | 错误不再暂停队列，见 [queue-no-pause-on-turn-error.md](./queue-no-pause-on-turn-error.md) |
| 队首编辑锁定 | 不提升 | 解锁后既有 mutation 触发重评 |

## 所有权与不变式

- 队列消费决策仍唯一归 `shouldAutoDrainV4QueueHead`；gateway 只提供“轮次终态已入投影”的观测点。
- 投影先应用终态事件（含 held 的 `autoDrain=false`），再通知宿主；宿主读到的是终态后的权威快照。
- 历史 hydration 重放不触发 `onTurnTerminal`（与 highspeed 终态钩子同边界），冷恢复不会凭回放事件自动发消息。
- 同会话同一时刻最多一个自动提升评估在跑。

## 失败语义

- `readTarget` 失败维持原降级：不提升、已告警，由后续轮次/目标完成重评。
- 自动提升本身失败维持原语义：记录 warn 并 `setQueueAutoDrain(false)`，保留队列项待用户重试；
  单飞保证该暂停不会由本模块自身的并发触发造成。
- 宿主钩子抛错只记 `v4.projection.turnTerminal` 错误日志，不阻断 ingest。

## 迁移边界

无持久化格式或协议变更。仅新增 gateway 宿主钩子与 bootstrap 内部触发接线；旧会话冷恢复、
既有队列操作和 held/goal 语义保持不变。无需数据迁移。

## 验收

- A1 后台任务通知轮 `TurnComplete` 后，空闲时队列队首被自动提升（不再需要下一次 prompt 轮）。
- A2 `TurnError` 后队列保持原 `autoDrain`，空闲时队首被自动提升（错误不再暂停队列）。
- A3 同一会话在 busy 期间收到轮次终态触发，空闲后由 retry 完成提升且只提升一次（不误暂停队列）。
- A4 用户 prompt 轮原有 `afterLegacyStateMutation` 触发与新钩子并发时，不产生重复提升或误暂停。
