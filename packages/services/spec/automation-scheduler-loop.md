# 定时任务调度循环下沉到 services（P1：零行为变化的重构）

涉及包：`services`（本 spec 主责，新增循环本体与调度常量）、`desktop`（scheduler utility process 退化为薄壳）。
后续阶段（不在本 spec 范围）：`server` / `zcode-server-cli` 的云机 Core 接线，实施阶段见
[云机常驻与定时任务调度下沉方案](../../../docs/architecture/remote-automation-scheduler-sinking-plan.md) P2。

## 背景与问题

「到点唤醒」这条链路一直是两截拼起来的：

- **状态机原语在 services**：`AutomationRepo.claimDue` / `claimManualRuns` / `markDispatched` /
  `markDispatchFailed` / `skipAndReschedule`，`OffPeakTaskRepo.claimDue` 等，全部是进程无关的 SQL 状态迁移。
- **循环本体在桌面**：`packages/desktop/src/scheduler/index.ts` 决定「这一轮认领谁、是 misfire 还是补跑、
  派发结果怎么写回、下一轮什么时候再来」，并且是**全仓仅有的两处 `claimDue` 调用点**。

于是「什么时候该跑」这件事被锁死在 Electron 的 utility process 里，带来三个具体问题：

1. **点火器无法换进程**：云机（远端 workspace 的执行环境）上已经有 `AutomationRepo`、有迁移就绪的
   `automations` 表，却没有循环 —— 行躺着永不触发。要接云机就得把这段循环再抄一遍，抄完两边漂移。
2. **调度参数双份漂移风险**：20 秒轮询、5 分钟 misfire 宽限这类「语义常量」写在桌面进程的模块级，
   云机接进来时只能复制。
3. **循环与传输管道耦合**：循环直接 `parentPort.postMessage` 发 Electron 私有消息，
   「派发」这一步被迫和「桌面 main → window host」的实现绑在一起，无法进程内直连任务服务。

本轮只做**搬运**：把循环本体和调度常量搬进 `@zcode/services`，桌面改成薄壳。派发链本身
（scheduler → `desktopCronScheduler.ts` → window host）**一行不动**，因此桌面行为零变化。

## 设计决策

### 1. 循环入口是「有状态实例 + 注入执行器」，不导出无状态的单轮函数

```ts
export interface AutomationSchedulerLoopDeps {
  automationRepo: AutomationSchedulerRepo; // 只取循环用到的仓储方法（Pick<AutomationRepo, ...>）
  offPeakRepo?: AutomationSchedulerOffPeakRepo; // 缺省时整段 off-peak 跳过（云机不跑闲时任务，见 P2 spec D4）
  executor: AutomationSchedulerExecutor; // 由调用方注入
  log: (level: "info" | "warn" | "error", message: string) => void;
  now?: () => number; // 时钟唯一来源，默认 Date.now
  onOffPeakActiveCountChanged?: (count: number) => void; // 执行中计数变化（桌面切 powerSaveBlocker）
}

export interface AutomationSchedulerLoop {
  start(): Promise<void>; // 就绪 → off-peak 中断恢复 → 首轮 tick → 按 POLL 间隔轮询
  runTick(): Promise<void>; // 单轮：认领 → 派发 → 结算（供测试或自有时钟的调用方驱动）
  requestTick(): void; // 请求一轮；忙碌时合流到本轮之后立刻补跑
  idle(): Promise<void>; // 等在途派发与结算全部结束
  dispose(): Promise<void>; // 停轮询 + 释放在途认领（幂等）
}

export function createAutomationSchedulerLoop(deps): AutomationSchedulerLoop;
```

**为什么不导出 `runAutomationSchedulerTick({ ... })` 这种无状态函数**：循环有两类跨轮状态必须存活——
在途派发表（退出时要据此释放认领）与 off-peak 进程内退避表（退避中不许重复派发）。无状态函数每次调用
都会重置这两张表：一次 transient 失败后 off-peak 任务会在下一轮被立刻重新派发，退避形同虚设。
所以入口是**实例**，单轮入口是实例的 `runTick()`；云机接线（P2）拿到的是同一个实例。

### 2. executor 注入契约

```ts
export interface AutomationSchedulerExecutor {
  dispatchAutomation(request: {
    automation: ZCodeAutomation;
    runId: string;
    trigger: "schedule" | "manual";
    modelSelection?: ModelSelection; // run 台账已固定时带上，否则由目标 Host 首次选择时固定
  }): Promise<
    | { ok: true; sessionId?: string | null }
    | { ok: false; error?: string; failureKind?: "transient" | "permanent" }
  >;

  dispatchOffPeakTask(request: {
    task: ZCodeOffPeakTask;
    modelSelection: ModelSelection; // 循环已保证非空
  }): Promise<
    | { ok: true; lifecycleManaged?: true; conversationId?: string; sessionId?: string }
    | { ok: false; error?: string; failureKind?: "transient" | "permanent" }
  >;
}
```

契约的边界：

- **命令式、一次一个请求**：executor 只负责「把这一次派发送到目标环境」，`resolve` 的时机是**派发结果可达**
  （桌面 = 收到 main 的 `cron-dispatch-result`；云机 = `createTask + sendPrompt` 返回），**不是任务跑完**。
- **结果结构就是现有三态**：`ok` / `failureKind: "transient" | "permanent"`，循环据此走「成功结算 / 退避重试 /
  终态失败」，不引入第四种形态。
- **循环不 await 派发**：`runTick()` 把请求发出去就继续下一行（与桌面现状一致：tick 只负责 post，
  结果回来再结算）。一个卡住的 Host 不会阻塞同一轮的其它 automation。结算跑在 executor 的 promise 之后，
  由循环内部收口；结算完成后再 `requestTick()`（现状的「结算释放 single-flight 锁后先择机补跑」）。
- **不传传输细节**：上下文只有 automation/runId/trigger 与模型选择。消息字段怎么拼、
  打给哪个 Host、是否跨进程，全是 executor 实现方的事。

### 3. 谁拥有时钟

**循环拥有时钟**：`now()` 注入一次，到期判定（`claimDue`、misfire 比较）、结算时间戳（`dispatchedAt`、
`failedAt`）、off-peak 退避基准全部取自它。executor 不参与时间判定，也不允许自己算 misfire 或退避。
`start()` 里的轮询定时器同样属于循环：调用方不持有 interval，只持有循环实例。

这样云机接线时不需要再想一遍「哪一层的 now 才算数」，测试也能用假时钟把 misfire 与退避跑到边界上。

### 4. 调度常量单源

| 常量                                          | 迁移前                                                                                | 迁移后                                                     |
| --------------------------------------------- | ------------------------------------------------------------------------------------- | ---------------------------------------------------------- |
| `AUTOMATION_SCHEDULER_POLL_INTERVAL_MS`       | `packages/desktop/src/scheduler/index.ts` 的 `POLL_INTERVAL_MS = 20_000`              | `packages/services/src/session/automationSchedulerLoop.ts` |
| `AUTOMATION_SCHEDULER_MISFIRE_GRACE_MS`       | `packages/desktop/src/scheduler/index.ts` 的 `MISFIRE_GRACE_MS = 5 * 60_000`          | 同上                                                       |
| `OFF_PEAK_DISPATCH_RETRY_BASE_MS` / `_CAP_MS` | `packages/desktop/src/scheduler/offPeakDispatchSettlement.ts`（30 s 起，15 min 上限） | 同上                                                       |

桌面侧不再有这些常量，也不再有第二个定义点。语义注释随常量一起搬：

- **20 秒**：cron 的最小粒度是分钟，20 秒轮询足以按时命中，开销可以忽略；更密没有收益，
  更疏会让「分钟级」任务明显延后。
- **5 分钟宽限**：`next_run_at` 早于 `now` 超过该值才算 misfire（关机 / 休眠 / 退出期间错过的窗口）。
  取值必须明显大于一次正常轮询延迟（不该把正常到点误判成错过），又要短到能覆盖短暂卡顿。

## 行为

### 一轮 tick 的顺序（与迁移前逐条一致）

1. `automationRepo.claimDue(now)` → 对每条：
   - 算 `scheduledAt = nextRunAt ?? retryAt ?? now`，`runId = "${automationId}:${scheduledAt}"`；
   - **misfire 判定**：非重试（`dispatchAttempts === 0`）且 `nextRunAt <= now - 宽限`；
     - `catchUpMissed === true` → 打 info 日志后照常派发（runId 仍按原计划时刻，幂等边界不变）；
     - 否则 `skipAndReschedule`（一次性任务 `finalize`，其余前移 `nextRunAt`），不打派发。
   - 正常路径：`upsertRunClaimed` → 记在途 → 读 run 台账拿已固定的模型选择 → `executor.dispatchAutomation`。
2. `automationRepo.claimManualRuns(now)` → 逐条 `executor.dispatchAutomation({ trigger: "manual" })`
   （manual 不写 run 台账、不推进 cron 节奏，与现状一致）。
3. `offPeakRepo.claimDue(now)` → 逐条：
   - 进程内退避未到期 → `releaseClaim` 等下轮（每轮 claim + release 两次写，任务量小，WAL 下可忽略）；
   - 缺 `modelSelection`（理论上不可达，仓库只认领 `schedulable=1`）→ `releaseClaim` + warn；
   - 否则记在途 → `executor.dispatchOffPeakTask`。
4. `offPeakRepo.countActive()` → 值变化时回调 `onOffPeakActiveCountChanged`（keep-awake）。

轮询本身：`start()` 后先立刻跑一轮，再按 20 秒间隔 `requestTick()`；tick 进行中收到请求时记 pending，
本轮结束后立刻补跑（不丢唤醒，也不并发两轮）。

### 结算

- cron/manual `ok`：manual → `markManualRunDispatched`（不释放 manual claim，真实终态仍由 host 收口）；
  schedule → `markRunDispatch(dispatched)` + 读 automation 重算 `nextRunAt` + `markDispatched`。
- cron/manual 失败：`markRunDispatch(failed_to_dispatch)`；manual 额外释放 manual claim（run 台账 → automation
  兜底取 `workspaceKey`）；schedule 走 `markDispatchFailed({ kind })`，transient 达上限时把循环任务推到下一个
  正常 `nextRunAt`。
- off-peak `ok`：清退避；`lifecycleManaged` 时只清退避不覆写状态；否则 `markRunning`，失败（行已离开 queued）则
  `releaseClaim` + warn。
- off-peak `permanent`：清退避 + `markTerminal(failed)`，行已变更则 `releaseClaim` + warn。
- off-peak `transient`：attempts+1，退避 `min(30s * 2^(attempts-1), 15min)`，`releaseClaim({ error })`。

日志文案、结算顺序、幂等边界（`runId = automationId:scheduledAt`）全部保持原样。

## 所有权与不变式

- **单库单调度器**：`automations` / `off_peak_tasks` 所在库同一时刻只允许一个循环实例在做认领。
  本轮的桌面形态由「utility process 是 app 级单例」保证；跨环境互斥（持有者列 + 心跳租约）由
  [automation-remote-ownership.md](./automation-remote-ownership.md) 的迁移 0011 承接。
  循环模块自身不做互斥：单发由 `AutomationRepo` 的持有者 + 心跳租约保证（每轮先续租自己的行，
  僵尸回收不碰自己的行），调用方仍不应重复启动同一循环。
- **`AutomationRepo` / `OffPeakTaskRepo` 是唯一状态所有者**：循环只调用它们的方法，不直接写 SQL，
  也不缓存 automation 状态（除在途上下文与 off-peak 退避这两张纯进程内表）。
- **在途派发表是「进程内租约」**：`dispose()` 必须释放其中的认领（`releaseClaim` / `releaseManualClaim`），
  否则下次启动要等租约到期（`CLAIM_LEASE_MS`，心跳停止后才计时）才回收。进程崩溃时释放不了，靠仓库的僵尸回收兜底。
- **桌面行为不变**：桌面侧只替换「谁执行循环」，消息字段、派发链、日志、心跳、退出顺序保持不变。

## 失败语义

| 情形                                                       | 语义                                                                                                                             |
| ---------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| executor 回报 `ok: false, failureKind: "transient"`        | 记 `failed_to_dispatch`，按退避重试（automation：30 s 起、上限 15 min、最多 5 次；off-peak：30 s 起、上限 15 min、无次数上限）。 |
| executor 回报 `ok: false, failureKind: "permanent"`        | automation 直接 `failed` 终态并停用（不重试）；off-peak 直接 `failed` 终态并清空退避。                                           |
| executor 没有任何回报（Promise 永挂）                      | 认领保持在途，直到 `dispose()` 释放或仓库按心跳过期（`CLAIM_LEASE_MS`）判僵尸回收——与迁移前「post 之后没结果」完全一致。         |
| executor 的 Promise reject                                 | 记 `settle dispatch result failed runId=...`（error 级）后照常继续；不会让循环本身崩掉。                                         |
| 派发时无可用 Host（桌面目前表现为 `ok:false + transient`） | 由 executor 决定，循环不感知；这就是「无 host」保持不变的原因——它仍在 main 侧回执。                                              |
| 结算失败（仓储抛错）                                       | 同上记 error，不重试、不吞认领（等僵尸回收）。                                                                                   |
| `claimDue` / `claimManualRuns` 抛错                        | 整轮记 `tick failed: ...`，本轮剩余步骤跳过，下一轮重新来。                                                                      |

## 迁移边界

- **本轮只搬循环**：`packages/desktop/src/main/desktopCronScheduler.ts`、`main/index.ts` 的 fork / 销毁时机、
  `schedulerProtocol.ts`、`host` 侧 `CronRun` 处理全部不动。
- **桌面薄壳保留的职责**：构造 executor（`cron-dispatch-request` / `offpeak-dispatch-request` 消息字段拼接）、
  `parentPort` 消息路由、`scheduler-wake` / `scheduler-dispose` 处理、日志落点、资源遥测、退出时关库与 `process.exit`。
- **「桌面行为零变化」的证据口径**：① 消息字段与顺序不变（含 `projectId` 透传）；② 结算走同一个仓储方法序列；
  ③ 现有 automation / off-peak 单测与 E2E 场景全绿；④ 新增「薄壳仍按原样调用 executor」的桌面测试；
  ⑤ 本轮不开新的行为开关，出问题可整条回滚。
- **已知遗留（本轮不动）**：`packages/desktop/src/scheduler/manualClaimRelease.ts` 与
  `offPeakDispatchSettlement.ts` 的语义已由本模块承接，二者在生产路径上不再被引用；
  其删除需要另一个允许改这些文件的批次。
