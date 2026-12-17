# 定时任务：Start Plan 生效窗口感知的预约与派发

状态：已实施（P1 允许预约 `77b36c67`、P2 到点未生效顺延 `70c2fb4e`，均为 2026-11-30；运行时手动验收未做，需重新构建桌面）

涉及包：`shared`（模型选择结果类型 / automation 状态类型）、`provider`（模型解析与选择视图）、`provider-node`（Provider 分类）、`services`（调度 / 仓储 / 派发 / 预检）、`desktop`（scheduler 与 host 的预检通道）、`ui`（编辑页与卡片）。

相关 spec：`automation-schedule-start-and-oneshot.md`、`automation-scheduler-loop.md`、`automation-remote-ownership.md`。

## 背景与问题

Start Plan 是**按时间窗口开放**的账号套餐：`effective_at` 之前服务端只返回 `pending`，到点才建额度桶；到期后由客户端过滤。

产品侧的时间门控本身正确：

- `AccountProviderState.availability` 有 `pending` 档并带 `effectiveAt`（Unix 秒，`packages/provider/src/account-provider-state.ts`）。
- `AccountProviderService` 在 `effective_at` 到点自动重查，不需要用户重启。
- 过期套餐由 `codingPlanOwnedEntryPlans` 在 `expireTime <= now` 时剔除。

现状把两件不同的事混在一起，导致「窗口前预约」不可用：

1. **创建时选不到**：`ModelSelectionView.providers` 只来自 Registry；pending 的 Start Plan `entitled=false`，resolver 不发布任何可执行模型，所以编辑页的模型选择器里根本没有它（`packages/provider/src/resolver.ts:275-281`、`packages/provider/src/facades.ts:547-551`）。
2. **派发时被当成失效**：`resolveAutomationSubmissionModelSelection` 只要 `selectionIssue` 非空就抛「模型选择不可用」。pending 的 Start Plan 实际会落到 `provider-not-found`——不是原提案写的 `account-connection-unavailable`：Start Plan 在 `packages/provider-node/src/model-selection-facade.ts:15-18` 被刻意归类为 `ordinary`，不会进入 `account-plan` 的当前账号分支；随后 Registry 又找不到该 provider（`packages/provider/src/effective-model-selection.ts:41-46`）。
3. **窗口前没有模型白名单**：pending 结果明确是 `models: []`（`packages/services/src/model-provider/codingPlanProviderAvailability.ts:509-521`），`resolveAccountProviderConfigs` 又把该 provider 的 `builtinModelIds` 显式覆盖为空（`packages/provider/src/account-provider-resolution.ts:139-144`）。所以「预约」不能从当前 Registry 拿候选，也不能用 Registry 校验模型。
4. **到点未生效的退避太短**：派发失败按 5 次、约 8 分钟放弃（`packages/services/src/session/automationRepo.ts:1152-1195`），等不到数小时后的 `effective_at`；一次性任务还会被 5 分钟 misfire 宽限直接终结。

另外要拆清两个目标：

- **A. 允许预约**：套餐还没生效时，用户就能把它选进定时任务并保存；任务时刻在 `effective_at` 之后时，到点自然派发。spec 的原始例子「明早 7 点用今天下午生效的套餐」属于这一类，根本不需要等待状态。
- **B. 到点未生效顺延**：任务时刻早于 `effective_at` 时，不按失败退避，而是等到套餐生效再派发。这一类才需要 `waiting_entitlement`。

本 spec 先落 A，再把 B 作为独立阶段；两期都不允许任意模型 id 注入，也不绕过权益规则。

## 设计决策

### D1｜把 Start Plan 变成独立的模型解析分支

**分类**：`ModelSelectionProviderKind` 增加 `"start-plan"`。

- `packages/provider-node/src/model-selection-facade.ts` 在 `isStartPlanModelProviderId(providerId)` 时返回 `"start-plan"`，不再返回 `"ordinary"`。
- 这不是把 Start Plan 并入 `account-plan`：它仍不参与付费连接唯一性判断，也不会被映射到付费额度；只是让解析器能识别「这是 Start Plan 的真实 providerId」。

**解析**：`resolveEffectiveModelSelection` 在 `kind === "start-plan"` 时，先按**原始 providerId** 读 `accountStates[original.providerId]`，且必须在 Registry 查找之前：

- `availability === "pending"` 且 `effectiveAt` 是有限正数 → 返回
  `{ effectiveSelection: null, selectionIssue: "start-plan-effective-later", effectiveAt }`。
- `availability === "pending"` 但缺可信 `effectiveAt` → 不返回新码，继续走原错误；不得把「读不到时间」伪装成「等到某时就好」。
- `availability` 为 `available` / `unavailable` / `unknown` → 维持原逻辑，继续 Registry 校验。
- 若调用方提供了预约期模型目录（见 D2），且 `original.modelId` 不在目录里 → 返回 `model-not-found`，不进入等待。

`resolveEffectiveModelSelection` 的输入增加一个可选读取器 `startPlanReservationModels?: (providerId) => readonly string[] | undefined`，由 `ModelSelectionFacade` 用 D2 的静态目录提供；没有提供时只返回「待生效」而不做模型存在性校验（其它调用方不需要预约能力）。

`EffectiveModelSelectionResult` 增量：

```ts
readonly selectionIssue?:
  | "selection-missing"
  | "account-connection-unavailable"
  | "provider-not-found"
  | "model-not-found"
  | "reasoning-level-missing"
  | "reasoning-level-not-supported"
  | "start-plan-effective-later";
/** Unix 秒，与 AccountProviderState.effectiveAt 同单位；仅 start-plan-effective-later 携带。 */
readonly effectiveAt?: number;
```

**所有布尔消费点必须同步补分支**，不能只改自动化编辑页：

- `apps/zcode-cli/packages/core/src/runtime/helpers/subagent-selection.ts` 的穷举表新增文案，否则 CLI 编译失败。
- `packages/ui/src/v4/composer/composerSubmissionConfig.ts` 的 `SESSION_MODEL_UNAVAILABLE_ISSUES` 纳入新码，避免会话绑定 pending 套餐时「发送被禁用但没有横幅解释」；横幅消息带上生效时间。
- `packages/services/src/bots/*` 等把 `selectionIssue` 当布尔用的路径按「暂不可用」处理，不静默成功。
- 自动化编辑页按 D4 的「可预约」语义处理，不当作失效。

### D2｜预约期模型目录单独投影，不污染共享 providers

`ModelSelectionView` 增加一个**只给自动化预约用**的可选字段：

```ts
readonly reservableStartPlans?: readonly {
  providerId: string;
  providerName: string;
  /** Unix 秒。 */
  effectiveAt: number;
  /** 预约期候选；来自静态 built-in 配置，不来自本轮 Registry。 */
  models: readonly ModelSelectionModelView[];
}[];
```

构造规则（`ModelSelectionFacade.getView`）：

- 只收集 `accountStates` 里 `availability === "pending"`、`current === true`、`effectiveAt` 有限且为正的 Start Plan。
- 模型候选来自该 provider 的静态 `zcodeBuiltinProviders.config.builtinModelIds`，用与 Registry 相同的模型配置解析生成 `ModelSelectionModelView`（保留 `optionSpecs.reasoningLevel`）。
- 静态候选为空时不暴露该项，避免给出无法执行的模型。
- **不把这些 provider 加进 `providers`**：`providers` 仍是「当前可执行的 Registry 模型」，否则会话 composer 也会出现选不了的模型。

候选的权威性：预约期目录只是「按套餐固定提供的模型清单预填」；`effective_at` 到点后仍以真实 Registry 校验为准。若预约的模型在生效后不存在，按 permanent 失败并给出「预约模型未在套餐生效后出现」的诊断。

### D3｜桌面与云机共用同一个预检入口

新增一个进程无关的预检函数（放在 `packages/services/src/session/automationModelSelection.ts`，与现有派发解析同源）：

```ts
type AutomationDispatchEntitlement =
  | { ok: true; selection: ModelSelection }
  | { ok: false; kind: "defer"; effectiveAt: number; reason: string }
  | { ok: false; kind: "permanent" | "transient"; error: string };

resolveAutomationDispatchEntitlement(params: {
  automationId: string;
  workspaceKey: string;
  modelSelection?: ModelSelection;
  repo: Pick<AutomationRepo, "getModelSelectionForDispatch">;
  modelSelectionService: Pick<IModelSelectionService, "getView">;
}): Promise<AutomationDispatchEntitlement>;
```

- 选择来源必须与派发一致：优先 `repo.getModelSelectionForDispatch`（`SQL NULL` 表示跟随 Workspace，返回 `undefined` 再由 Host 取 preferred），不能只看 `automation.modelSelection`。
- 命中 `start-plan-effective-later` 时返回 `defer`；`AutomationModelEffectiveLaterError` 携带 `effectiveAt`（Unix 秒）。
- 其他选择问题按现有 `PERMANENT_DISPATCH_ERROR_MARKERS` 口径分类；传输/超时类按 transient。
- `resolveAutomationSubmissionModelSelection` 在真正派发路径仍保留抛错语义，预检只是把同一次解析提前到建 run 行之前。

`AutomationSchedulerExecutor` 增加可选预检方法：

```ts
preflightAutomation?(request: {
  automation: ZCodeAutomation;
  modelSelection?: ModelSelection;
}): Promise<
  | { ok: true; selection: ModelSelection }
  | { ok: false; kind: "defer"; effectiveAt: number; reason: string }
  | { ok: false; kind: "transient" | "permanent"; error: string }
>;
```

**桌面通道**（scheduler 进程没有 `IModelSelectionService`）：

- `packages/desktop/src/scheduler/schedulerProtocol.ts` 增加：
  - `automation-preflight-request { preflightId, automationId, workspacePath, workspaceIdentity?, hostId?, modelSelection? }`
  - `automation-preflight-result { preflightId, ...AutomationDispatchEntitlement }`
- `packages/desktop/src/scheduler/index.ts` 的 executor 增加 `preflightAutomation`：用 `preflightId` 维护配对表，像 `cron-dispatch-request` 一样发给 main，等结果回来。
- main 按既有 host 解析规则转发给目标 window host；host 用本进程的 `AutomationRepo` + `IModelSelectionService` 调用上面的预检函数。host 侧已有 `cronAutomationRepo`，不需要新开库。
- 预检请求必须有超时（建议 30s）；超时按 transient 处理，不能把 automation 永久挂在 running。
- **wire schema 约束**：`hostAutomationPreflightResultResponseSchema` 三态共用布尔判别键 `ok`（`true` / 两个 `false`）；不得把三个分支放进同一个 `z.discriminatedUnion("ok", …)`——Zod 构建判别表时会因重复的 `false` 抛 `Duplicate discriminator value`，且该异常从 `safeParse` 冒出、在 main 的 host message 监听里成为 uncaughtException 打崩主进程（2026-12-17 定时任务预检崩溃根因）。正确形状是顶层 `ok` 两支（`true` / `false` 各唯一），`false` 分支再按 `kind` 二级判别（`defer` / `transient` / `permanent` 各唯一）；`packages/shared/test/validation.test.ts` 覆盖全部四类合法形状与非法形状。

**云机通道**：`packages/services/src/session/automationRuntime.ts` 的 executor 直接拿本进程 `IModelSelectionService` 调用同一个预检函数，不经过 RPC。

**循环顺序**（`dispatchClaimedAutomation`）：

1. 计算 `scheduledAt` / `runId` / `isRetry`。
2. 若 `automation.dispatchStatus === "waiting_entitlement"`：跳过 misfire 判定（等待型任务按「补跑」语义处理，见 D5）。
3. 若 `isRetry` 且同 `runId` 的 run 已存在：**跳过预检**，直接按固定 `run.modelSelection` 派发（固定执行事实不能被当前权益重新解释）。
4. 读 `selection`（`getModelSelectionForDispatch`；读取失败按 permanent）。
5. 调 `executor.preflightAutomation`（未实现时视为 `ok`，兼容旧宿主）。
6. `defer`：一次性 → `deferDispatchUntil`；重复 → `skipAndReschedule(reason: "entitlement-pending")`。**不建 run 行**。
7. `transient` / `permanent`：不建 run 行，直接 `markDispatchFailed`（它按 automation 行结算，不依赖 run 台账）。
8. `ok`：`upsertRunClaimed` → 现有派发与结算不变；派发请求使用预检返回的 `selection`（而不是重新从 automation 取），保证预检与真正派发解析的是同一份选择。

预检发生在 `claimDue` 之后，因此 automation 已被置为 `running=1`；defer/失败路径必须复位 `running` 与 claim owner，见 D4。

### D4｜仓储：等待是独立状态，不是失败

新增 `AutomationRepo.deferDispatchUntil`：

```ts
deferDispatchUntil(params: {
  automationId: string;
  nextRunAt: number; // 毫秒
  reason: string;
  now: number;
}): Promise<boolean>
```

语义：

- `dispatch_status = 'waiting_entitlement'`；
- `next_run_at = nextRunAt`（**毫秒**，由调用方把 `effectiveAt * 1000`）；
- `retry_at = NULL`；
- `running = 0`、`claimed_at = NULL`、`claim_owner = NULL`、`claim_heartbeat_at = NULL`；
- **`dispatch_attempts` 不变**（等待不是失败）；
- `last_error = NULL`；原因只进日志，不写 `last_error`。原因：`packages/ui/src/settings/automationFormat.ts:25-30` 把任意非空 `lastError` 当失败态，写进去会让卡片同时显示「待生效」和「失败」。
- 只更新本实例持有的认领：`WHERE automation_id = @id AND running = 1 AND claim_owner = @owner`；changes=0 时记 warn，不覆盖别人的状态。

`claimDue` 必须保留等待标记：

```sql
SET running = 1, claimed_at = @now, claim_owner = @owner, claim_heartbeat_at = @now,
    dispatch_status = CASE WHEN dispatch_status = 'waiting_entitlement'
                           THEN 'waiting_entitlement' ELSE 'claimed' END
```

这样循环在认领后仍能识别「这是从等待中被唤醒的」，从而跳过 misfire。`claimDue` 返回的 `ZCodeAutomation` 对象也必须保留这个值——当前实现会在 `rowToAutomation({ ...row, dispatch_status: "claimed" })` 里硬写成 `claimed`，必须同步改掉，否则 SQL 保留了、循环仍看不到。其余认领语义不变。

`ZCodeAutomationDispatchStatus` 增加 `waiting_entitlement`；`dispatch_status` 是无 CHECK 的 `TEXT`，不需要 SQLite 迁移。UI 侧 `AutomationFailureLike.dispatchStatus` 的本地联合也要同步扩展。

### D5｜行为与时间边界

- **一次性任务**：预检 `defer` 时进入等待，`next_run_at = effectiveAt * 1000`。`claimDue` 到点后保留等待标记，循环跳过 misfire，重新预检；生效则派发。
- **等待跨休眠**：等待型一次性任务按「补跑一次」处理，不沿用 5 分钟 misfire 跳过；否则 App 恰好在 `effectiveAt` 没开就会把预约任务永久终结。`endAt` 已过时仍由 `claimDue` 的既有终态规则完成，不补跑。
- **到点仍 pending**：不要求调度器主动 refresh（`IModelSelectionService` 只有 `getView`/`onDidChange`，没有 refresh）；依赖 `AccountProviderService` 既有的到点自动重查。预检仍返回 `defer` 且 `effectiveAt <= now` 时：
  - 在 `effectiveAt * 1000 + ENTITLEMENT_ACTIVATION_GRACE_MS`（建议 30 分钟）内：`deferDispatchUntil({ nextRunAt: now + ENTITLEMENT_RECHECK_MS })`，建议 2 分钟一档；**不增加 `dispatch_attempts`**。
  - 超过宽限：permanent，错误写明「套餐在 X 后仍未生效 / 额度未同步」。
- **`endAt < effectiveAt * 1000`**：permanent，错误写明套餐生效与任务截止的先后；不进入等待。
- **等待上限**：`effectiveAt * 1000 - now > MAX_ENTITLEMENT_WAIT_MS`（建议 30 天）→ permanent，防止异常快照把任务挂死。
- **重复任务**：不进入等待；命中 pending 时用现有 `skipAndReschedule` 记 `skipped (entitlement-pending)` 并推进下一周期。它本来会再来，不改相位；若 `endAt < effectiveAt` 仍按 permanent 处理。
- **手动立即运行**：不等待。命中 D1 时由派发路径抛 `AutomationModelEffectiveLaterError`，UI 提示「该套餐将于 X 生效」；不改 automation 的 `retry_at` / `next_run_at`。manual run 台账仍按现有路径落库并标记失败，这是用户主动触发的执行记录。
- **等待期间暂停 / 关闭**：`claimDue` 只在 `enabled = 1` 时认领，暂停即不再唤醒；恢复后按 `next_run_at` 继续。
- **编辑等待中的任务**：只改标题/提示词不会重算 `next_run_at`；改调度规则会按现有 `AutomationService.update` 重算并清 retry 态。若新时刻仍早于生效时间，下一次预检会重新进入等待；若已晚于生效时间，则正常派发。不需要额外持久字段。

### D6｜UI：允许预约，但不把 pending 当失效

**编辑页**：

- `buildAutomationModelSelectGroups` 合并 `reservableStartPlans`：分组标签/项徽标显示「将于 X 生效」，项可选中。
- 新增自动化专用的 `completeAutomationModelSelection`：先在 `providers` 里找，再在 `reservableStartPlans.models` 里找；默认思考档取静态 `optionSpecs.reasoningLevel.values` 的最高档。不要改共享 `completeNewModelSelection` 的语义，避免 composer 受影响。
- `selectionInvalid` 只对真正的失效码为真；`start-plan-effective-later` 是「可预约、待生效」，不算失效。三个闸门都要改：
  - `persistedSelectionInvalid` 的告警 toast（待生效时改为 info「将于 X 生效」）；
  - `submissionContextReady` 里的 `!selectionIssue`；
  - `submitDisabledReason` 的 `selectionInvalid`。
- `submissionContextReady` 还要求 `selectedModelItem !== null` 且 `effectiveReasoningLevel` 非空；预约项必须能通过这两条，否则保存按钮仍会灰。思考档候选来自预约模型目录的静态 `optionSpecs`，不能依赖 Registry。
- 选中后保存原始 `modelSelection`（providerId/modelId/reasoningLevel），不因当前不可用而清空。

**卡片 / 列表**：

- `dispatchStatus === "waiting_entitlement"` 时展示「待生效」+ `nextRunAt` 对应时刻；数据只从 `dispatch_status + next_run_at` 派生，不新增列。
- `hasAutomationFailureState` 必须排除 `waiting_entitlement`（`last_error` 已置空，双保险）；`AutomationStatusKind` 仍是 `active`，等待不是失败。
- 重复任务的 `skipped` 记录按现有 skipped 展示，不显示「待生效」。

### D7｜协议边界：v1 不把新状态带出本机

- `zcodeAutomationProtocolSchema` / `toProtocolAutomation` 当前不含 `dispatchStatus` 或 `lastError`；本 spec 不新增协议字段。
- 远端/手机端仍按既有 `nextRunAt` 展示「下次运行」；不显示「待生效」徽标。
- 如果后续产品要求远端也显示等待态，再单独做 capability 协商后的协议增量；不要直接把 `waiting_entitlement` 塞进现有严格 enum，否则旧客户端解析整张列表会失败。
- `ModelSelectionView.reservableStartPlans` 只走本机 Host RPC；不进入 CLI 协议。

## 行为

| 场景                                             | 期望                                                                        |
| ------------------------------------------------ | --------------------------------------------------------------------------- |
| 窗口前创建、任务时刻在 `effectiveAt` 之后        | 允许选中 pending Start Plan 并保存；到点按正常流程派发，不进入等待          |
| 窗口前创建、任务时刻早于 `effectiveAt`（一次性） | 进入 `waiting_entitlement`；到 `effectiveAt` 重新预检并派发；跨休眠补跑一次 |
| 窗口前创建、任务时刻早于 `effectiveAt`（重复）   | 本轮记 `skipped (entitlement-pending)`，按规则推进下一周期；窗口开后正常跑  |
| `effectiveAt` 到点但仍 pending                   | 在 30 分钟宽限内每 2 分钟重检，不计失败次数；超宽限 permanent               |
| `endAt < effectiveAt`                            | 立即 permanent，诊断明确                                                    |
| 等待期间暂停 / 关闭                              | 停止唤醒；恢复后按 `next_run_at` 继续                                       |
| 手动立即运行（pending）                          | 立即报「将于 X 生效」，不排队、不改调度状态                                 |
| 模型真不存在 / provider 不存在                   | 维持 permanent，不等待                                                      |
| 已有 run 的 transient 重试                       | 跳过预检，复用固定 `run.modelSelection`                                     |
| 旧宿主未实现 preflight                           | 视为 `ok`，行为与当前一致                                                   |

## 所有权与不变式

- **时间真源**：套餐生效时刻只来自 `AccountProviderState.effectiveAt`（Unix 秒，服务端下发）；调度器不得本地外推或用轮询间隔近似。
- **解析真源**：`resolveEffectiveModelSelection` 是模型可执行性的唯一解析入口；预检与派发共用 `resolveAutomationSubmissionModelSelection`，不得绕过它直接读 Registry 判可用。
- **选择来源单源**：预检、派发、run 固定值都以 `getModelSelectionForDispatch` / `run.modelSelection` 为准；不能只看 `automation.modelSelection`。
- **幂等**：等待不产生 run 行；同一 automation 的同一计划时刻仍只有一行 run，由 runId 保证。
- **单一判据**：`isOneShotAutomation` 继续作为一次性 / 重复的唯一判据，不为等待引入第二套生命周期标志。
- **不新增持久列**：等待态由 `dispatch_status` + `next_run_at` 派生；`last_error` 保持 NULL。
- **状态所有权**：`AutomationRepo` 是唯一状态所有者；循环只调方法，不直接写 SQL。预检不得修改 automation 状态，defer / 失败由循环调仓储完成。
- **认领所有权**：defer / release 只清理本实例持有的 claim（`claim_owner` 守卫），不得覆盖其它实例。
- **模型目录权威性**：`reservableStartPlans` 只是预约期候选；生效后真实 Registry 是执行权威。

## 失败语义

| 分类                   | 触发                                                                                                                         | 处理                                                         |
| ---------------------- | ---------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------ |
| deferred（新）         | Start Plan `pending` 且 `effectiveAt` 可信；一次性任务                                                                       | `waiting_entitlement`，不计 `dispatch_attempts`，不建 run 行 |
| deferred-recheck（新） | 已到 `effectiveAt` 但仍 pending，在激活宽限内                                                                                | 2 分钟一档重检，不计失败次数                                 |
| transient              | 预检传输超时 / 宿主暂不可用 / 一般派发失败                                                                                   | 既有 5 次退避（`computeRetryAt`）                            |
| permanent              | `provider-not-found` / `model-not-found` / reasoning 类；`endAt < effectiveAt`；等待超上限或超激活宽限；手动运行命中 pending | 立即 `failed` / 返回错误，不重试                             |

预检阶段不建 run，因此 transient/permanent 直接调 `markDispatchFailed`；进入 fetch/派发后的失败仍走现有 run 台账结算，不产生第二套失败记录。

**schema 自身不得抛错**：host→main 的预检结果由 main 在 host message 监听里直接 `safeParse`，没有接管异常抛出的 catch 边界；schema 内部抛出非 ZodError 会直接成为 main 的 uncaughtException（2026-12-17 三次定时任务崩溃即此）。三态 schema 按 `ok` 由外到内二级判别，并在共享测试里覆盖 `ok:true`、`defer`、`transient`/`permanent` 四类合法形状与非法形状。

## 迁移边界

- **无 SQLite 迁移**：`dispatch_status` 是无 CHECK 的 `TEXT`，新值直接可用；不新增列。
- **类型增量**：`ZCodeAutomationDispatchStatus` 增加 `waiting_entitlement`；UI 本地联合同步；`selectionIssue` 增加 `start-plan-effective-later`，CLI 穷举表与 composer 不可用集合同步。
- **视图增量**：`ModelSelectionView.reservableStartPlans` 为可选字段，旧 UI 忽略即可。
- **协议不变**：本机 Host RPC 之外的 CLI 协议不新增字段；远端继续用 `nextRunAt`。
- **旧数据**：既有 `failed_to_dispatch` 不回溯成等待态；已有 `skipped` 记录不改写。
- **回滚**：回滚代码后若读到未知 `dispatch_status`，UI 降级为只展示 `nextRunAt`；旧循环在 `effectiveAt` 到点仍会按普通派发尝试，套餐已生效时行为正常，未生效时按旧 5 次退避失败。该降级可接受，但需在验收中覆盖。

## 验收与测试面

- `provider` 单测：
  - Start Plan 分类为 `"start-plan"`，不参与付费连接唯一性判断；
  - `pending + effectiveAt` 且 Registry 无该 provider 时返回新码与时间；
  - `pending` 缺 `effectiveAt` / `unknown` / `unavailable` 维持原错误；
  - 预约模型不在静态目录时返回 `model-not-found`。
- `provider` / `ui` 视图单测：
  - `reservableStartPlans` 只含 `pending + current + effectiveAt` 的 Start Plan；
  - 该 provider 不出现在 `providers`；
  - 静态模型目录带正确 `optionSpecs`。
- `services` 单测：
  - 预检 `defer` → `deferDispatchUntil` 写 `next_run_at = effectiveAt * 1000`、`dispatch_attempts` 不变、`last_error = NULL`、不建 run 行；
  - `claimDue` 保留 `waiting_entitlement`；重新认领后跳过 misfire；
  - 到点仍 pending 的宽限重检与超限 permanent；
  - `endAt < effectiveAt` permanent；等待超 30 天 permanent；
  - 重复任务 skip + 推进下一周期；
  - 已有 run 的 transient 重试不预检；
  - 手动立即运行不 defer。
- `repo` 单测：
  - `deferDispatchUntil` 的 owner 守卫与 changes=0 不覆盖；
  - `claimDue` 在 `waiting_entitlement + next_run_at` 下正确唤醒；
  - `resolveScheduledAt` 取到生效时刻而不是过去时刻，防 misfire。
- `desktop` 单测 / 集成：
  - scheduler → main → host 的 preflight 往返与超时；
  - 预检结果分类正确映射到 defer / transient / permanent。
- `ui` 测试：
  - 编辑页可选中 pending Start Plan，显示「将于 X 生效」；
  - `selectionInvalid` 不误报，保存按钮可用；
  - 卡片等待态不显示失败；
  - 会话 composer 遇到 pending 套餐时有横幅而不是静默禁用。
- CLI：`subagent-selection` 穷举表编译通过；新码有稳定文案。
- 端到端（可用假时钟/夹具，不必依赖真实套餐）：
  - 窗口前建一次性任务 → 到 `effectiveAt` 自动派发 → 回合真开工；
  - App 在 `effectiveAt` 期间关闭、之后启动 → 等待型一次性任务补跑一次；
  - 旧宿主未实现 preflight → 行为不变。

## 分期

- **P1（A：允许预约）**：D1 + D2 + D4 的编辑页部分 + 所有 `selectionIssue` 消费点修补。不引入 `waiting_entitlement`，覆盖「窗口前创建、任务时刻在生效后」的主场景。
- **P2（B：顺延等待）**：D3 + D4 仓储/claim 部分 + D5 + 卡片等待态。需要桌面 preflight 通道与云机直连两条路径同时落地。
- **P3（可选）**：远端/手机等待徽标（capability 协商后的协议增量）；D5 的回合真开工确认另行评审。

## 非目标

- 不做任意模型 id 注入，不绕过权益 / 窗口规则。
- 不改 off-peak 任务（云机不跑闲时任务）。
- 不做外部文件改写式自愈（改 `setting.json` / `provider_config` 换序触发重算）；权益刷新已有正规通道。
- 不改变一次性 / 重复的唯一判据，不新增第二个「是否重复」标志。
- v1 不把 `waiting_entitlement` 带进 CLI 协议，也不把 pending provider 塞进共享 `providers`。

## 开放问题（评审时定）

1. **预约期模型目录来源**：推荐使用静态 built-in 的 Start Plan 模型列表（当前为 `GLM-5.3-Flash / GLM-5.2 / GLM-5-Turbo`），生效后再以真实白名单校验。若产品不接受静态清单，则只能走「占位模型、生效时再解析」，需要改 `ModelSelection` 契约，成本显著更高。
2. **激活宽限**：建议 `ENTITLEMENT_ACTIVATION_GRACE_MS = 30 分钟`、`ENTITLEMENT_RECHECK_MS = 2 分钟`、`MAX_ENTITLEMENT_WAIT_MS = 30 天`；按真实服务端建桶延迟可调。
3. **远端等待徽标**：建议 v1 不做，远端只显示 `nextRunAt`；若必须做，另立 capability 协议。
