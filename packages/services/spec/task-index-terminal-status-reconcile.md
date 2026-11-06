# 任务索引的终态收敛：进程异常退出后不留下永久 `running`（spec）

涉及包：`packages/services`（主责：`src/task-facts/index.ts` 的 CLI 事实摄入、`src/zcode-agent/zcodeTaskIndexSyncer.ts` 的 phase 判据）、`packages/shared`（`SessionPhase` 的终态判据单一实现）。

## 背景与问题

宿主进程异常退出（崩溃 / 被强杀 / 断电）时，正在跑的会话不会再有收口机会：`TurnComplete`
不落盘，`session.last_outcome` 保持 `NULL`。桌面任务索引里那条行的 `tasks.task_status` 就停在
`running`，而且**永远没人回写**。

实测（2026-11-05 数据根 `~/.zcode-rayn/v2/tasks-index.sqlite`）：

```
task_id:          sess_1363ad73-e48c-4367-b90f-9dcf7b506583
title:            AI助手消息宽度不适配容器
task_status:      running          ← 卡了 19 天
cli_last_outcome: NULL
updated_at:       2026-10-17 18:40:21
```

### 为什么已有的收敛路径治不了它

1. **终态收敛要求「本进程观察到迁移」**。`zcodeTaskIndexSyncer.ts` 的
   `becameTerminal = previous !== undefined && !isTerminalPhase(previous.phase) && isTerminalPhase(next.phase)`
   只在同一进程里先后看到「非终态 → 终态」时才写出终态。进程崩溃把 `previous` 基线带走了，
   冷启动第一帧 `previous === undefined`，这条判据结构性不成立。
2. **首帧被刻意设计成静默基线**。`applySessionsIndexFrame` 的 `!state.seeded` 分支只补缺失行、
   不回放历史终态——这是为了不把整库历史任务当成「刚刚完成」刷一遍未读。代价是 `running` 无人收敛。
3. **写入侧用 `coalesce` 只保留旧值**。`applyCliFacts` 的
   `task_status=coalesce(?,task_status)` 在入参为 `null` 时保持原值，而 `ingest` 只在
   `summary.lastOutcome` 存在时才写 `status`。这条会话的 `lastOutcome` 恰好是 `NULL`。

### 关键事实：CLI 其实已经知道它是终态

`v4-bridge.ts` 的 `loadStoredSessionSummaries` 对 `lastOutcome` 缺席的会话，按「成功轮收口」
给出 `phase: "completedSuccess"`：

```ts
phase: session.lastOutcome === "error"
  ? "error"
  : session.lastOutcome === "interrupted"
    ? "completedInterrupted"
    : "completedSuccess";
```

也就是说**终态事实在 snapshot 里是有的，只是 `ingest` 没有消费它**。这是本 spec 修的缺口。

## 设计决策

### D1 · `status` 的取值改为「`lastOutcome` 优先，phase 终态兜底」

`ingest` 构造 `ZCodeTaskMeta` 时：

```
lastOutcome 存在 → 沿用既有映射（error→error，completed/interrupted→completed）
lastOutcome 缺席且 phase 是终态 → 按 phase 映射（error→error，completedSuccess/completedInterrupted→completed）
其余（draft / prewarming / running）→ 不写 status（保持 coalesce 的既有语义）
```

`applyCliFacts` 写 `task_status` 列时：

```
lastOutcome 存在 → 原样落库（含 interrupted；与索引历史口径一致，读取侧再映射成 completed）
lastOutcome 缺席 → 用 ingest 填好的 meta.status 兜底
两者都缺席 → 保持索引原值（coalesce）
```

两段一起才闭合缺口：`ingest` 只在「有终态事实」时给 status，写侧只在「没有 lastOutcome」时接受它。
理由：终态是**幂等可收敛**的事实，迟到写出不会改变语义；而非终态不写，避免把「正在跑」的
会话钉成 `completed`。这也让冷启动首帧（静默基线）能顺带修好历史遗留的 `running` 行——
`seedMissingRowsFromInitialSnapshot` 调用的正是 `ingest`，且它不广播、不触发终态事件。

### D1b · `meta_json.status` 副本同步收敛

`tasks.meta_json` 里另存了一份 `status`，远端 workspace 身份合并（`sourceServerWorkspaceAliasRepo`
的 `project("status", …)`）会**优先读副本**。只改列不同步副本，下次身份合并会把 `running`
投影回列，本 spec 要防的问题会原地复发。

因此 `applyCliFacts` 在写完列后，用 `json_set` 把 `meta.status`（`ZCodeTaskMeta` 的取值，
只有 `completed` / `error` / `running`）写进副本；`meta.status` 缺席、`meta_json` 为 `NULL`
或非合法 JSON 时保持原样。取 `meta.status` 而不是 `lastOutcome` 原值，是因为 `interrupted`
不在 metajson 的 status 枚举内；真实库里已有的 8 行 `interrupted` 会话正是
`meta_json.status='completed'` + `task_status='interrupted'`，本改动沿用这一既有口径。

### D2 · 终态判据只有一份实现

phase 的终态集合（`completedSuccess` / `completedInterrupted` / `error`）原本只在
`zcodeTaskIndexSyncer.ts` 里作为私有函数 `isTerminalPhase` 存在。本 spec 需要第二个消费者，
因此提升到 `packages/shared/src/zcode-protocol-v4/sessions-index.ts` 并删除本地副本。

仓库反复付代价的「枚举副本静默失效」陷阱（见 `core/spec/subagent-lifecycle-orphan-reconciliation.md`
D5 的同款教训）：新增 phase 词时只改一处，不允许两处判据分叉。

### D3 · 不动广播与未读

收敛只写 sqlite 事实，**不**触发 `workspace_task_list_changed`，**不**发
`turn.completed` / `prompt.completed`，**不**制造未读提醒。历史任务被收敛成已完成时，
用户的列表不应该因此冒出红点或整体重拉。

理由：`applyCliFacts` 本身不广播（广播由调用方显式 `emitWorkspaceTaskListChanged`）；
`seedMissingRowsFromInitialSnapshot` 也已在注释里承诺「不回放历史终态」。本改动不改变这一点。

### D4 · 只收敛 `status`，不触碰时间与标题

`updatedAt` / `title` / `cli_*` 字段语义不变。收敛后的行在列表里的排序位置不变
（`updated_at` 仍是 CLI 的最后活动时刻）。

## 行为

1. **新会话正常收口**：`lastOutcome` 由 `TurnComplete` 写入，D1 走第一分支，行为与改动前完全一致。
2. **崩溃遗留行**：下次 workspace 首次建立 index 订阅（首帧静默基线）时，`seedMissingRowsFromInitialSnapshot`
   遍历 store 摘要 → `ingest` 看到 `phase: completedSuccess` → 写出 `task_status='completed'`。
3. **正在跑的会话**：`phase: running`，D1 不写 `status`，`coalesce` 保留原值，不产生假完成。
4. **曾经 `interrupted` 的会话**：`lastOutcome="interrupted"` → `completed`（与 `rowToMeta` 的既有映射一致）。

## 所有权与不变式

- `tasks.task_status` 的写侧仍是 `applyCliFacts` 单一入口；本 spec 只改它收到的 `meta.status` 来源。
- 终态判据的唯一实现在 `@zcode/shared`；`services` 不再持有副本。
- **不新增对账表、不新增启动扫描**：收敛复用既有的首帧种子路径，不引入第二份状态机。
- 收敛幂等：已 `completed` 的行再次 `ingest` 仍是 `completed`，不产生额外写入差异。

## 失败语义

沿用既有：`applyCliFacts` 抛错由调用方 `catch` 并 `warn`（`seedMissingRowsFromInitialSnapshot`
聚合为一条日志），不阻断订阅建立。本改动不新增错误面。

## 迁移边界

- 历史 `running` 行在**该 workspace 下次建立 index 订阅时**自动收敛；不主动全库扫描。
- 收敛同时改 `task_status` 列与 `meta_json.status` 副本，两者在真实库里原本就同源（迁移时从列写入），
  同步后不会出现「列表读一份、alias 合并读另一份」的分叉。
- `task_status` 不被 UI 直接读取（列表展示走 `cli_last_outcome` 投影），因此收敛不改变既有列表行的状态展示；
  它影响的是 `archiveStaleTasks` 这类「只归档 `task_status='completed'`」的后台判定——
  收敛后这些卡住的老任务才可能进入自动归档。

## 验收

- **A1** `lastOutcome` 缺席 + `phase=completedSuccess` → `task_status` 与 `meta_json.status` 收敛为 `completed`。
- **A2** `lastOutcome` 缺席 + `phase=error` → `task_status` 与 `meta_json.status` 收敛为 `error`。
- **A3** `lastOutcome` 缺席 + `phase=running` → 不写 `status`，列与副本都保持原值。
- **A4** `lastOutcome="interrupted"` → 列原样落库 `interrupted`，副本不写（既有 8 行口径不回归）。
- **A5** `lastOutcome="error"` → `error`（既有映射不回归）。
- **A6** 收敛不产生 `workspace_task_list_changed` 广播、不产生未读提醒。
- **A7** `isTerminalSessionPhase` 对六种 phase 的取值与 `zcodeTaskIndexSyncer` 原私有实现逐项一致。
