# V4 detached 子代理 publisher 回收与非瞬态事件保留上限

涉及包：

- `bootstrap`（本 spec 主责）：`src/zcode-protocol-v4/v4-gateway.ts`（detached child 回收）、
  `src/zcode-protocol-v4/conversation-topic-publisher.ts`（只读确认快照/续传语义，无改动）。
- `contracts`：`src/events/session-event-retention.ts`、`src/events/in-memory-session-event-store.ts`
  （非瞬态事件整轮淘汰）。
- `shared`：`src/zcode-protocol-v4/core.ts` 的 `PROTOCOL_V4_LIMITS`（既有 `eventRetentionPerSession: 2000`
  是 publisher delta 日志窗，**不是**本次的事件驻留上限；本次不修改它）。
- `server`：`zcode-protocol/server.ts` 的 60s 资源采样节拍复用为兜底淘汰入口（无接口改动）。

## 背景与问题

自建版云机的 agent worker 撞到 V8 堆上限静默退出。崩溃前采样：

| 指标 | 实测 |
| --- | --- |
| 常驻会话 | 21 |
| publisher | 33 |
| **detachedLive 子代理 publisher** | **126** |
| 子代理座位闸门（同时在飞） | 10 |
| 非瞬态事件行 | 约 18.4 万 |

两个缺陷叠加：

1. **detached child publisher 只按终态回收。** `ingestDetachedLiveSession` 只在
   `TurnComplete` / `TurnError` 记录终态时间，`pruneDetachedChildPublishers` 只释放
   「已终态 + >120s + 无 record + 无订阅者」的 child。崩溃或 parked 的子代理**永远不会有
   turn_complete**，于是永远不回收；每个 child 还留着 publisher 投影与最多 2000 条 delta 日志。
   126 个 detachedLive 里绝大多数并不是真在跑——闸门只放 10 个同时在飞，其余都是残留。

2. **非瞬态事件无上限。** `session-event-retention.ts` 只淘汰瞬态事件（流式 delta / 工具进度 /
   网络状态）并对单 turn 做 2000 行封顶；`SessionCreated`、`TurnStarted`、`ModelComplete`、
   `ToolCall*`、`TurnComplete`、permission、background task、workflow progress 等非瞬态行只增不减。
   单个 4000+ 条消息的会话，驻留 event store 就是几百 MB。

## 设计决策

### 1. detached child publisher 三档回收（`v4-gateway.ts`）

每个 child 在 `ingestDetachedLiveSession` 里记录 `detachedLastActivityAt`（每次 ingest 刷新）；
`detachedTerminalAt` 语义保持不变（TurnComplete/TurnError 写入，TurnStarted 撤销）。
`pruneDetachedChildPublishers` 按顺序执行：

| 原因 | 判据 | 默认阈值 | 说明 |
| --- | --- | --- | --- |
| `terminal` | 已终态 + 无 record + 无订阅者 | `DETACHED_CHILD_PUBLISHER_GRACE_MS = 120s` | 既有语义，不变 |
| `idle` | **非终态** + idle 超时 + 无 record + 无订阅者 | `DETACHED_CHILD_IDLE_TTL_MS = 10min` | 崩溃 / parked 的唯一识别路径 |
| `pressure` | 同 idle，但堆压力 >0.85 | idle 收紧到 `60s` | `DETACHED_PRESSURE_IDLE_TTL_MS` |
| `cap` | `detachedLive > 64` | 释放最久无活动的，直到 `floor(64*0.8)=51` | 滞回，避免阈值抖动 |

阈值理由：

- **10 分钟 idle**：正常工具调用期间持续有事件（包括瞬态 tool progress）刷新心跳；10 分钟远大于
  任何单个工具调用的静默窗口，误杀正在跑的长任务的风险足够低，又能在一个采样周期级别内收敛
  崩溃残留。
- **64 / 80%**：真在跑的 child 最多受座位闸门限制（默认 10），64 留出多父会话并行的余量；
  一次回收到 80% 而不是刚好 64，避免在阈值附近反复触发无意义扫描。
- **0.85 / 60s**：V8 堆上限是崩溃的直接信号；压力态只缩短 idle TTL，不改 cap 与终态语义。
- **采样节流 30s**：`v8.getHeapStatistics().heap_size_limit` + `process.memoryUsage().heapUsed`
  本身很便宜，但不应跟着每条事件跑；采样函数通过 `ConversationV4GatewayOptions.heapPressureRatio`
  注入，测试用假采样器，不真的吃内存。

**释放不伪造终态**：所有回收都走 `releaseDetachedChild` → `cleanupSessionRuntime`，只清内存运行态，
不向客户端发任何 `TurnComplete` / `TurnError`。被回收 ≠ 任务正常完成。释放后再被订阅，
走既有冷恢复（child 的正文在持久化 transcript 里）。

每条实际发生释放的 prune 打一条 info 级审计日志（`reason`、`childCount`、`released`、
`idleTtlMs`、`heapRatio`）；`collectMemoryDiagnostics()` 增加按原因累计的 gauge：
`detachedPrunedTerminal` / `detachedPrunedIdle` / `detachedPrunedCap` / `detachedPrunedPressure`，
随既有 60s 资源采样的 info 日志上报。

### 2. 非瞬态事件整轮淘汰（`contracts/events/session-event-retention.ts`）

新增 `SessionEventRetentionPolicy.collectRetainedTurnOverflow`：

- 每会话非瞬态行超过 `RETAINED_EVENT_TURN_LIMIT = 4000` 时触发；淘汰到
  `RETAINED_EVENT_TURN_TARGET = 3200`（80%）留滞回。
- **淘汰单位是整轮**，不是行。一行 tool result 与它所属的轮次、后续轮的重放顺序耦合；
  按行切会留下孤儿行（例如删掉 `TurnStarted` 却留下 tool result）。
- 从旧到新选轮，直到回到目标以下。

**为什么整轮淘汰是安全的（证据）**：

1. `zcode-protocol/v4-bridge.ts::loadPersistedEvents` 冷恢复同时读两路：持久化 message/part
   （sqlite transcript）与内存 `record.eventStore`。
2. `zcode-protocol-v4/cold-event-merge.ts` 以 **durable transcript 为正文权威**：`TurnStarted`、
   `ModelStreaming`、`ModelComplete`、`ToolCall*`、`TurnComplete`、`TurnError`、`Subagent*` 等
   `TRANSCRIPT_DERIVED_EVENT_TYPES` 在 durable 存在时直接丢弃内存副本（`cold_merge.durable_event_suppressed`），
   正文行由 transcript 重新合成。
3. 内存事件仅作补充：`MEMORY_ONLY_EVENT_TYPES`（permission、background task、workflow progress、
   target、rewind 等）走 supplements。其中 workflow 进度有 dwf journal 冷回放，
   background task 在本实现里单独保护（见下），其余都是「最新态覆盖旧态」的运行期状态。
4. 淘汰只发生在**已有后继 `TurnStarted`** 的已终态轮：后继轮开始意味着上一轮已持久化
   （与既有一 turn 滞后瞬态淘汰同一证据链）。最后一轮、未终态轮永不淘汰。
5. publisher 的 live 投影是增量推进的，不会在运行期从 event store 重放；event store 淘汰
   不影响已连接客户端，只影响下一次冷恢复的输入——而冷恢复有 durable transcript 兜底。

**永远保留**（行数上限路径）：

- 会话首轮（定位会话起点）；
- 最后一个 `TurnStarted` 的轮次（用户当前上下文），含已终态但仍是最后一轮的；
- 所有未终态轮（`TurnStarted` 后没有 `TurnComplete` / `TurnError`）；
- 拥有运行中 `background_task_*`（`status === "running"`）的轮次：这类事实是 memory-only，
  冷恢复没有其它来源；任务进入终态后该轮恢复可淘汰。

**收窄补充：会话级空闲清理**（`collectIdleSessionTurns`，60s tick 触发）

上面的保护规则带来一个覆盖盲区：一次性 subagent child 只有一轮，「首轮 = 最后一轮」，
永远不会满足整轮淘汰条件。而 child 的事件由 core runtime 以 **child sessionId** append 到
**父 record 的 event store**（`script-workflow-child-runtime.ts` 注释与
`core/runtime/methods/events.ts::appendEvent` 是证据），publisher 释放（任务 A）不会带走这些行；
126 个 child × 每 child 上千行正是该盲区的量级。

因此补一条更窄的路径：当**整个会话** 10 分钟没有新 append、没有运行中后台任务、且队列里
没有未消费的用户输入时，把这一个 session 的全部轮次事件一起清掉。
阈值 `RETAINED_EVENT_SESSION_IDLE_MS`。

未终态轮次单独一档：默认视为「正在跑」，但崩溃 / 被遗弃的 child 不会再有 `TurnComplete`，
无条件保护会让它们留下的行永远无法回收。因此未终态轮只在**整个会话连续 30 分钟没有任何
append** 时（`RETAINED_EVENT_STALE_OPEN_TURN_MS`）才随会话一起清，长于正常空闲阈值，
给「静默但确实在跑」的工具留出余量。

为什么安全：

- 正文仍以 sqlite transcript 为准，冷恢复可完整重建（证据同上）；
- 已连接订阅者读的是 publisher **投影**，不读 event store；`rowsRange` / command 查询同样读投影，
  所以清理对在线界面无感；
- 未终态轮的额外静默期（30 分钟）显著长于单条工具的正常事件间隔，运行中后台任务被显式排除；
- 排队中的用户输入是 memory-only 事实（冷恢复靠 `queueStateEventIndexes` 从内存事件重建），
  因此 `TurnSteerQueued` 未 drain/discard/promote 时也禁止清理，避免排队项凭空消失；
- 与 detached publisher 的 10 分钟 idle 回收同一时间尺度，两条路径在同一采样节拍附近收敛。

这条路径是任务要求的「仅在会话已非活跃时生效」的收窄实现，代价是：长时间静止的老会话再被
打开时，memory-only 的旧轮状态（例如已结束的 permission 记录、旧 background task 摘要）
不再从内存补回，只保留 transcript 能重建的正文。

**截断起点如何被消费方读到**：

- 用户可见 snapshot **不因该淘汰而截断**：正文由 sqlite transcript 重建，`rows.totalCount` /
  `rows.firstRowId` 仍是全序口径；因此**不新增** `prunedBeforeSeq` 之类的 wire 字段
  （没有真实截断，硬造字段只会制造第二套语义）。
- 客户端可感知的既有截断边界仍由 publisher delta 日志承担：`ConversationTopicPublisher`
  的 `log` 有 `eventRetentionPerSession = 2000` 上限，`base.seq < floorSeq` 时订阅直接回
  snapshot（`conversation-topic-publisher.ts` 的 `subscribe` 分支）。本次不改这条路径。
- 内存事件层新增 `InMemorySessionEventStore.getPrunedBeforeSequenceNumber(sessionId)`：
  被整轮删除事件里的最大 seq，供重放/诊断消费者判断「内存事件从哪个游标之后才连续」。
  这是诊断/重放 API，不是协议字段。

### 3. 兜底节拍

既有 60s `startProtocolResourceSampler` 节拍已调用 `server.pruneSessionEventStores()`
（内部 `record.eventStore.pruneTransientEvents`）与 `server.pruneDetachedChildPublishers()`。
本次让 `pruneTransientEvents` 顺带执行一次非瞬态整轮淘汰，覆盖「升级前已越线、之后不再有新
append」的老会话。record 被 idle 回收时整个 event store 一起释放，另有结构性兜底。

## 不变式

**detached child**

- `detachedLastActivityAt` 在每次 `ingestDetachedLiveSession` 刷新；只有 `terminal` 原因依赖
  `detachedTerminalAt`，`idle` / `cap` 只认活动心跳。
- 任何回收都要求「无 record（`host.sessionExists === false`）且无 conversation 订阅者」。
- 回收路径绝不产生 wire frame；客户端不会收到伪造的 turn 终态。
- `detachedLive` 的释放会摘除父子归属映射，父 record 释放时的连带释放保持一致。

**事件保留**

- 整轮淘汰只认 `TurnStarted → TurnComplete/TurnError` 的显式终态，且轮次索引必须早于最后
  一个 `TurnStarted`。
- 行数上限路径：首轮、最后一轮、未终态轮、有运行中后台任务的轮次永不被整轮删除。
- 会话级空闲清理路径：整个会话静止 ≥10 分钟、无运行中后台任务、无未消费排队输入时才允许
  清空全部轮次；若仍有未终态轮，则要求整体静止 ≥30 分钟（被遗弃 child 的唯一回收入口），
  这是唯一可以清掉首轮/最后一轮的路径（见上文收窄理由）。
- seq 高水位（`latestSequenceNumber`）只增不减；淘汰不改变后续 `append` 的编号。
- 同一轮内的瞬态行仍由既有 turn 窗口 + 单 turn 2000/1000 行兜底独立处理。

## 失败语义

- **`heapPressureRatio` 抛错 / 返回非有限值**：按「未知」处理，不进入压力态；正常 idle/cap
  回收照常执行。压力只是加速器，不是前置条件。
- **info 日志宿主未接线**（`V4GatewayHost.onInfo` 缺席）：退化为 `onDebug` 一行结构化文本，
  回收本身不受影响；累计 gauge 仍随资源采样 info 日志上报。
- **整轮淘汰后仍超上限**（例如只剩首轮/最后一轮/受保护轮）：退避 1000 行再扫，不做无效全表扫描，
  也不破坏保护规则；极端情况下由 record 空闲回收整体释放。
- **单轮超长会话**（一个 turn 内非瞬态行就超 4000）：行数上限路径按规则不淘汰该轮；若会话随后
  整体静止 ≥10 分钟，由会话级空闲清理整体释放，否则属于已知残余风险。
- **child 被回收后仍有事件到达**：`ingestDetachedLiveSession` 重新登记并重建 publisher；
  历史正文由冷恢复从持久化 transcript 补齐（与既有行为一致）。

## 与座位闸门的关系

子代理座位闸门（默认 10）只约束**同时在飞**的 child，不跟踪崩溃、parked、父会话先退出等
残留状态。一个 child 可能在内存里留下 publisher 却再也不会产生事件。因此 detached publisher
必须有独立于闸门的兜底（idle + 压力 + 硬上限）；闸门管「能开几个」，本机制管「没人管的怎么收」。

## 验证

- `packages/contracts/tests/session-event-retention.test.ts`（RET-030..033）：整轮选择、
  首轮/最后一轮/未终态/后台任务保护、unbounded 逐行保真。
- `packages/contracts/tests/in-memory-session-event-store.test.ts`（RET-034..040）：整轮移除、
  序号不回退、`getPrunedBeforeSequenceNumber`、最后一轮不被行数上限淘汰、unbounded、
  一次性单轮会话的空闲清理、未终态/后台任务/未消费排队输入阻止空闲清理、
  被遗弃 child（永不 TurnComplete）在 30 分钟静默后随会话清空。
- `packages/bootstrap/tests/v4-detached-publisher-prune.test.ts`：idle 释放 / 有订阅者不释放 /
  硬上限回收到 80% / 终态 grace 语义不变 / 压力态收紧 TTL（注入假采样器）。
- 既有 `v4-gateway.test.ts`、`v4-cold-resume.test.ts`、`session-event-store-retention.protocol.test.ts`
  保持通过。
