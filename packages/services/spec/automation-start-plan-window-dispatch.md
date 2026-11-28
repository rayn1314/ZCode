# 定时任务：Start Plan 生效窗口感知的派发

状态：提案（设计决策待评审）

涉及包：`shared`（模型选择结果类型）、`provider`（模型解析来源）、`services`（调度 / 仓储 / 派发）、`ui`（编辑页模型选择与状态展示）。

相关 spec：`automation-schedule-start-and-oneshot.md`、`automation-scheduler-loop.md`、`automation-remote-ownership.md`。

## 背景与问题

Start Plan 是**按时间窗口开放**的账号套餐：`effective_at` 之前只返回 `pending`，服务端到点才建额度桶；到期后由客户端过滤。产品侧的时间门控本身是正确的——

- `AccountProviderState.availability` 有 `pending` 档，且带 `effectiveAt`（Unix 秒，`packages/provider/src/account-provider-state.ts`）。
- `account-provider-service` 在 `effective_at` 到点时自动重算（`resolvePendingEffectiveAtSeconds` + `#refreshAtEffectiveTime`），不需要用户重启。
- 过期套餐由 `codingPlanOwnedEntryPlans` 在 `expireTime <= now` 时剔除。

所以「不到时间不显示、到时间才显示」是设计行为，不是缺陷。

但它带来一个真实且高频的场景：**用户想在套餐还没生效时，就把它排进一条定时任务**（例如「明早 7 点用今天下午才生效的体验套餐跑一次」）。当前实现不支持这个场景，断点有四处：

1. **创建不拦**：`AutomationService.create` 只校验 cron / `scheduleRule` / interval carrier，不校验模型权益，所以带 Start Plan 的 automation 在窗口前**能建出来**。
2. **派发会拦**：`automationRunDispatch` 在创建 / 恢复会话、发送 prompt 之前先调 `resolveAutomationSubmissionModelSelection`（`packages/services/src/session/automationModelSelection.ts`），只要 `modelSelectionService.getView({ selection })` 返回 `selectionIssue` 或缺少 reasoningLevel，就抛 `Error("Automation 模型选择不可用，请重新选择模型与思考档位")`。
3. **退避太短**：失败按 `DISPATCH_MAX_ATTEMPTS = 5`、`computeRetryAt = now + min(30s · 2^(n-1), 15min)` 重试（`packages/services/src/session/automationRepo.ts`）。一次性任务大约 8 分钟就转 `failed`，**等不到数小时后才到的 `effective_at`**。
4. **UI 选不到**：`AutomationEditView` 的模型选择来自 `buildAutomationModelSelectGroups`（`packages/ui/src/settings/automationAgentConfigOptions.ts`），pending 期该套餐连接不在可选项里；且 `selectionInvalid` 直接由 `modelSelectionView.selectionIssue != null` 推出（`AutomationEditView` 内 `selectionInvalid: Boolean(modelSelectionView?.selectionIssue)`），把「尚未生效」误当成「配置失效」。

结论：原生把「套餐尚未生效」和「模型不可用 / 配置失效」混成一类，因此在窗口前预约必然失败。这正是一个外部投递工具唯一不可替代的能力——**跨窗口预布防（一直重试到套餐生效再发）**。本 spec 把这个能力收敛成产品内的正确形态，而不是允许任意模型 id 注入。

## 设计决策

### D1 新增模型选择问题码 `account-plan-effective-later`（携带 `effectiveAt`）

- 在 `packages/shared/src/model-selection.ts` 的 `EffectiveModelSelectionResult.selectionIssue` 联合里新增一项 `"account-plan-effective-later"`，并在结果里新增可选字段 `effectiveAt?: number`（Unix 秒，与 `AccountProviderState.effectiveAt` 同单位）。
- 产生处：`packages/provider/src/effective-model-selection.ts` 的 `resolveEffectiveModelSelection`。当 `kind === "account-plan"` 且目标 provider 的 `accountStates[id].availability === "pending"` 且 `effectiveAt` 是有限正数时，返回新码 + `effectiveAt`；不要继续退化成笼统的 `account-connection-unavailable`。
- 判据：**只有「明确 pending 且给出可信生效时刻」才返回新码**。`available` / `unknown` / 缺 `effectiveAt` 一律维持原错误，避免把「读不到」伪装成「等到某时就好」。
- 纯增量、可选字段，不破坏既有消费点；但所有把 `selectionIssue` 当布尔用的地方需要补分支（见 D4）。

### D2 派发把「等套餐生效」从「失败」里独立出来

- 新增类型化错误 `AutomationModelEffectiveLaterError { effectiveAt }`；`resolveAutomationSubmissionModelSelection` 命中 D1 时抛它，替换现在的笼统 `Error`。
- **权益预检提前到创建 run 台账之前**：在 `automationSchedulerLoop.dispatchClaimedAutomation` 里、`upsertRunClaimed` 之前调用一个注入的 `resolveDispatchEntitlement(automation)`（由 runtime 用 `IModelSelectionService` 装配）。命中待生效时**不创建 run 行**，避免等待期留下 `claimed` 台账、也保证「认领前无 run」的幂等边界不被污染。
- **一次性任务**（`isOneShotAutomation`）进入等待：新增仓储方法 `deferDispatchUntil({ automationId, effectiveAt })`，语义为
  - `dispatch_status = 'waiting_entitlement'`（新值）；
  - `next_run_at = effectiveAt`、`retry_at = NULL`；
  - `running = 0`、`claimed_at = NULL`；
  - **`dispatch_attempts` 不变**（等待不是失败）；
  - `last_error` 记可诊断原因（如 `waiting-until:<iso>`），不记为失败。
  这样 `claimDue` 在 `effective_at` 到点会按 `next_run_at` 重新认领；`resolveScheduledAt = nextRunAt ?? retryAt ?? now` 得到 `effectiveAt`，runId 以生效时刻生成，且不会触发 misfire（`nextRunAt` 与认领时刻接近）。
  > 关键：**必须把 `next_run_at` 前推到 `effectiveAt`**。若只设 `retry_at` 而保留旧的 `next_run_at`，认领时 `scheduledAt` 仍是过去时刻，会命中 `AUTOMATION_SCHEDULER_MISFIRE_GRACE_MS = 5min` 的 misfire 分支，把一次性任务直接终结。
- **重复任务**不进入等待：命中待生效时记 `skipped`（reason `entitlement-pending`）并按现有 `skipAndReschedule` 推进下一周期——它本来就会再来，不必挂起，也避免改变相位。
- `dispatch_status` 列是无 CHECK 的 `TEXT NOT NULL DEFAULT 'idle'`（`packages/services/src/session/tasksDatabase/schema-v1.ts`），加新值**不需要迁移**；同时给 `ZCodeAutomationDispatchStatus` 联合加 `waiting_entitlement`。

### D3 边界与失败语义

- `effectiveAt <= now`：不进入等待；同 tick 触发一次账号权益刷新后重新解析，仍 pending 则按普通 transient 退避。
- `endAt` 早于 `effectiveAt`：直接永久失败，错误写明「套餐将于 X 生效，但任务在 Y 结束」，不进入等待。
- 等待上限：新增常量 `MAX_ENTITLEMENT_WAIT_MS`（建议 30 天），`effectiveAt - now` 超过即永久失败并给出诊断，防止异常快照把任务挂死。
- 手动「立即运行」：不等待。命中 D1 时立即返回类型化错误，UI 提示「该套餐将于 X 生效」，不改 automation 的 `retry_at` / `next_run_at`。
- 等待期间被暂停 / 关闭：沿用现有 `enabled` / `lifecycle_status` 规则；`claimDue` 只在 `enabled = 1` 时认领，暂停即不再唤醒。

### D4 UI 允许「预约未生效的 Start Plan」

- `AutomationEditView` 的模型选择（`buildAutomationModelSelectGroups`）要把 `availability === "pending"` 且带 `effectiveAt` 的 account-plan 连接以「将于 X 生效」的形态列出并允许选中；选中后保存原始 `modelSelection`，不因当前不可用而清空。
- `selectionIssue === "account-plan-effective-later"` 在编辑页**不算 `selectionInvalid`**，而是一档「可预约、待生效」；只有 `provider-not-found` / `model-not-found` / reasoningLevel 类问题才算失效。
- 任务卡片 / 列表：等待期展示「待生效」和生效时刻，数据从 `dispatch_status = 'waiting_entitlement'` + `next_run_at` 派生，**不新增持久列**。

### D5（可选，独立分期）回合真开工确认

- 现状已具备「先校验模型、再建 / 恢复会话、再 `sendPrompt`」，缺口是「已接受但模型没开工」要等回合结束才可见（run outcome 在结束时落库）。
- 建议：派发成功即维持 `dispatch_status = 'dispatched'`，并补一条「started」观测（首个 assistant part 产出或 provider 立即报错）用于诊断与告警；不改变终端语义、不改结算。列为 P3，单独评审。

## 行为

| 场景 | 期望 |
| --- | --- |
| 窗口前创建一次性任务，模型 `pending` | automation 保持 `active`、进入 `waiting_entitlement`；到 `effectiveAt` 自动派发；不到 `endAt` 不判失败 |
| 窗口前创建重复任务，模型 `pending` | 本轮记 `skipped (entitlement-pending)`，按规则推进下一周期；窗口开后正常跑 |
| `effectiveAt` 到点但仍 `pending` | 同 tick 刷新权益后按普通 transient 退避；超过上限或 `endAt` 则永久失败 |
| 窗口内创建 / 运行 | 与现状一致，直接派发 |
| 手动立即运行（`pending`） | 立即报「将于 X 生效」，不排队、不改调度状态 |
| `endAt < effectiveAt` | 立即永久失败，诊断明确 |
| 模型真不存在（`provider-not-found` / `model-not-found`） | 维持现状：判失败，不等待 |
| 等待期间用户暂停 / 关闭 | 停止唤醒；恢复后按 `next_run_at` 继续 |

## 所有权与不变式

- **时间真源**：套餐生效时刻的唯一真源是账号事实 `AccountProviderState.effectiveAt`（服务端下发）。调度器不得本地外推、不得用轮询间隔近似。
- **解析真源**：`resolveEffectiveModelSelection` 是模型可执行性的唯一解析入口，调度器与派发器不得绕过它直接读 registry 判可用。
- **幂等**：等待不产生 run 行、不改变一次性判据；“同一 automation 的同一计划时刻只有一行 run”仍由 runId 保证。
- **单一判据**：`isOneShotAutomation` 继续作为一次性 / 重复的唯一判据，不为「等待」引入第二套生命周期标志。
- **不新增持久列**：等待态由 `dispatch_status` + `next_run_at` 派生。

## 失败语义

| 分类 | 触发 | 处理 |
| --- | --- | --- |
| deferred（新） | 模型 `pending` 且 `effectiveAt` 可信（一次性） | `waiting_entitlement`，不计 `dispatch_attempts`，不算失败 |
| transient | 一般派发失败 | 既有 5 次退避（`computeRetryAt`） |
| permanent | `provider-not-found` / `model-not-found`；`endAt < effectiveAt`；等待超上限；手动运行命中 `pending` | 立即 `failed` / 返回错误，不重试 |

## 迁移边界

- **无 SQLite 迁移**：`dispatch_status` 是无 CHECK 的 TEXT，新值直接可用；不新增列。
- **协议增量**：`selectionIssue` 新增枚举值、结果新增可选 `effectiveAt`。若协议层对未知枚举严格，则按协议版本 / capability 披露；旧客户端遇到未知值时按「失效」降级展示，不能崩。
- **旧数据**：既有 `failed_to_dispatch` 不回溯成等待态。
- **回滚**：新状态只在派发路径写入；回滚代码后若读到未知 `dispatch_status`，UI 必须降级为只读展示（列为验收项）。

## 验收与测试面

- `provider` 单测：`resolveEffectiveModelSelection` 对 `pending + effectiveAt` 返回新码与时间；`unknown` / 缺 `effectiveAt` 仍返回原错误。
- `services` 单测：预检命中 → `deferDispatchUntil` 写 `next_run_at = effectiveAt`、`dispatch_attempts` 不变、不建 run 行；到点重新认领并成功；`endAt < effectiveAt` 直接 permanent；手动立即运行不等待。
- `repo` 单测：`claimDue` 在 `waiting_entitlement + next_run_at` 下正确唤醒；暂停不唤醒；`resolveScheduledAt` 取到 `effectiveAt` 而非过去时刻（防 misfire）。
- `ui` 测试：编辑页可选中 pending start-plan 并显示「将于 X 生效」；`selectionInvalid` 不误报。
- 端到端（真机，需服务端部署含本改动）：窗口前建任务 → 到 `effectiveAt` 自动派发 → 回合真开工。

## 分期

- **P1**：D1 + D2 + D3（服务端能力；即使 UI 未改，也可经既有接口 / 工具验证）。
- **P2**：D4（UI 可预约 + 等待态展示）。
- **P3**：D5（开工确认）另行评审。

## 非目标

- 不做任意模型 id 注入，不绕过权益 / 窗口规则。
- 不改 off-peak 任务（云机不跑闲时任务，见 `automationSchedulerLoop` 的 `dispatchOffPeakTask` 注释与 off-peak spec）。
- 不做外部文件改写式自愈（改 `setting.json` / `provider_config` 换序触发重算）——权益刷新已有正规通道 `account-provider-service.refresh()`。
- 不改变一次性 / 重复的唯一判据，不新增第二个「是否重复」标志。

## 开放问题（评审时定）

1. 等待态是否也要进入 `ZCodeAutomationRunDispatchStatus`（run 级）？本 spec 采用「预检早于建 run 行」，故 run 级无需新值；若评审选择「先建 run 再 defer」，则需同时扩 run 级状态并让 `upsertRunClaimed` 幂等重置。
2. 协议对未知 `dispatch_status` / `selectionIssue` 的容错策略（严格 vs 宽松），决定是否走 capability 披露。
3. `MAX_ENTITLEMENT_WAIT_MS` 取 30 天是否合适（可配置常量，人工调）。
