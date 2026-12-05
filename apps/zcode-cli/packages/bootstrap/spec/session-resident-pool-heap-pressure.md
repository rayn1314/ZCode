# 常驻会话池的堆压力回收

涉及包：`bootstrap`（本 spec 主责，代码与测试都在 `packages/bootstrap`）。复用 `@zcode/contracts`
的 `Logger` / `LogContext` 类型，未改动；未涉及协议 schema，`@zcode/shared` 无改动。

## 背景与问题

自建版云机上，承载全部会话的 agent worker 撞到 V8 堆上限后静默退出：上限约 2096MB
（被 systemd `MemoryHigh=8G` 压出来的 Node 默认值），5 个根会话 + 1 个子代理停在半截。
崩溃前采样：21 个常驻会话、33 个 publisher、126 个 detachedLive 子代理 publisher、
约 18.4 万条非瞬态事件行。

当时的常驻池只有一条回收通道：

1. **只有 idle TTL。** 默认 30 分钟空闲才回收。堆用到 95% 也照样等满 30 分钟，没有任何
   内存压力通道可以把「先保进程」置于「保热窗口」之前。
2. **一条长操作冻结全进程回收。** `rebalance()` 在全局 `activeOperationCount > 0` 时直接
   `return`。一个跨多轮、长时间持有 operation lease 的操作，会让所有会话的 TTL / 高水位
   回收同时停摆——即使其它会话早已空闲、完全可回收。

结果是：可回收的会话一直留在内存里，回收器在等两个都不会先到的东西（TTL 到期 / 长操作结束）。

## 设计决策

1. **堆占用比作为第二条回收通道，阈值 0.85，解除阈值 0.75。**
   0.85 给冷恢复与新分配留出余量；0.75 与进入阈值留 10 个百分点形成滞回，避免在阈值附近
   抖动时反复进入/退出、把刚热起来的会话来回踢。

2. **采样依赖注入，业务代码不散落 `process.memoryUsage()`。**
   `SessionResidentPoolHeapSampler.sampleHeapUsage()` 是唯一注入点；默认实现用
   `v8.getHeapStatistics().heap_size_limit` 与 `process.memoryUsage().heapUsed` 求比值。
   测试注入假采样器，不依赖真实进程堆。

3. **采样节流 30s。**
   `rebalance()` 会被每个协议请求的 operation release 触发，`v8.getHeapStatistics()` 有固定
   开销。两次采样最小间隔 `heapSampleIntervalMs`（默认 30s），中间复用上一轮采样与压力状态。
   不新增定时器，沿用现有 60s 资源采样节拍与请求释放两个入口。

4. **压力期间按 LRU 收到 target，不等 idle TTL。**
   target 沿用 `targetCount`（默认 3）。压力回收的目标是真实内存而不是主会话配额，因此
   与高水位不同，**不区分配额**：子代理子会话同样占本进程 JS 堆，最久未用的会话先走。
   压力通道是**叠加**而不是替代：已过 idle TTL 的会话仍由 TTL 通道回收（它允许降到 target
   以下），未到期的才由压力通道提前收走。压力解除后回到原来的 TTL / 高水位语义。

5. **保护判据一条不放松。**
   有 blocking work / pending interaction / queued command / subscribers / legacy
   subscriber / resident children / 非 persisted / operation lease / 去激活在飞，一律不动。
   压力只改变「何时动手」，不改变「谁能动」。执行前仍重读 fresh facts，过期快照不能取消
   仍在运行的工作。

6. **压力下无可回收对象必须留下结构化取证日志。**
   `onHeapPressureBlocked` 回调由 host 落
   `zcode_protocol.session.resident_heap_pressure_blocked`（warn），带 `heapUsedBytes` /
   `heapLimitBytes` / `heapUsageRatio` / `residentCount` / `capResidentCount` / `targetCount`
   以及 `blockedBy*` 保护原因分布（同一会话可命中多条，计数会重叠）。日志按采样间隔节流，
   不随每个请求刷屏。这条日志就是事故里最缺的「为什么没回收」。

7. **去掉 `activeOperationCount` 全局闸门，改为逐会话判断。**
   每个会话的 operation lease 与 residency facts 已是权威判据。保留「同一次 rebalance 不重入」
   （`rebalancing`）。进程关闭（`ZCodeProtocolAgentServer.shutdown`）自己按 record 收口，
   不依赖 rebalance，也没有向 pool 暴露全局关闭/换代状态，因此不虚构第二个全局阻断条件。
   持有 lease 的会话仍逐会话被保护；没有 sessionId 的进程级 lease 不再保护任何会话——
   它不指向任何具体会话，也就没有可推导的保护对象。

## 行为

- 堆占用比 ≥ 0.85：进入压力模式。已过 idle TTL 的会话先按 TTL 通道回收；其余可回收会话按
  `lastUsedAt` LRU 排序，从最久未用的开始去激活，直到常驻总数 ≤ target 或候选耗尽；
  压力通道的决策 `reason = "heap_pressure_lru"`，并附带当时的 `heap` 采样值。
- 堆占用比 ≤ 0.75：解除压力模式，恢复 idle TTL 与高水位语义。
- 占用比在 (0.75, 0.85) 之间：保持上一轮状态（滞回）。
- 采样失败/抛错：沿用上一轮已知状态；从未采样成功时按无压力处理，不影响 TTL 回收。
- 压力下本轮（TTL 通道与压力通道合计）一条都没回收：按采样间隔最多每 30s 一条 warn，
  内容是保护原因分布；`residentCount` 已 ≤ target 时同样记录，用来区分「池子已到下限、
  内存压力在别处」与「全被保护卡住」。
- 常态（无压力）行为与改动前一致：TTL、per-session TTL 覆盖、高水位只统计占配额会话、
  受保护会话允许超额。

## 所有权与不变式

- `SessionResidentPool` 仍是 TTL / 水位 / 压力状态的唯一所有者；host 只提供事实与执行面，
  不参与计时或压力判定。
- 压力状态只由采样驱动（`rebalance` 内），没有独立定时器。
- `isEligible` 与取证报告的 `blockedBy*` 共用同一份保护判据（`protectionReasons`），
  不会出现「日志说被订阅者挡住、资格判断却说可回收」的两份规则。
- 回收仍是单会话、不级联：父会话由 `hasResidentChildren` 保护，子会话被回收后父自然解锁。
- 去激活的同步片（摘除 registry、拆订阅、gateway 去激活）不变；`waitForDeactivation` 闸门不变。

## 失败语义

- 单个会话去激活失败：沿用 `resident_deactivation_failed`，下一次 rebalance 重试；压力模式下
  其它候选继续处理，不因一个失败中断。
- 压力下无候选：warn 一次（30s 节流），不扩容、不取消工作、不降级保护判据。
- 采样不可用：不进入压力模式（或维持已进入的状态），进程继续按 TTL 回收。
- 压力回收不删除持久 session/task 事实，不发 `session.removed`，与 idle 回收一致。

## 与子代理座位闸门的关系

座位闸门限制的是**同时在飞**的子代理数量（10 个）。它约束派发，不约束**常驻状态**：
子代理回合结束后，`taskType === "subagent_child"` 的 record 仍留在 `context.sessions` 里，
父 runtime 还可能保留 detached child publisher。事故里的 126 个 detachedLive 子代理 publisher
与大量常驻 child record 都不受座位闸门约束，是内存大头之一。

本 spec 的池只能回收**常驻 record**（包括不占配额的子会话）：压力模式下不区分配额，
把子会话与主会话放在同一个 LRU 里收到 target，因为两者都占本进程 JS 堆。detached
publisher 不在常驻池的管辖范围，仍由 `pruneDetachedChildPublishers` 在资源采样节拍处理；
事件行的淘汰属于事件库保留策略。三者共同构成「常驻状态」的内存治理，但各自拥有自己的
所有权与判据，不互相替代。

## 迁移边界

- 不新增配置项：`SessionResidentPoolOptions` 增加可选的 `heapPressureRatio` /
  `heapReleaseRatio` / `heapSampleIntervalMs` / `heapSampler`，默认值写在 pool 文件里，
  与现有 `DEFAULT_*` 同风格；`contracts` 配置 schema 不动。
- 不改 idle TTL 默认值、高水位默认值、high/low water 语义。
- 不取消任何运行中的工作：压力回收只去激活已 eligible 且无保护事实的会话。
- 不改 detached publisher 与事件库保留策略（见上节），它们是独立议题。
