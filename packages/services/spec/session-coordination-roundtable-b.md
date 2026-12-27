# 圆桌工作台 B 阶段｜自主组队与派发（实施规格）

> 本文件是 [跨会话统筹蓝图](./session-coordination-roundtable.md) 第 6 节 B 阶段的可执行契约，取代 [A 阶段规格](./session-coordination-roundtable-a.md) 中「新桌一律 advisory」的临时约束。
> 主责 `packages/services/src/session-coordination`；涉及 `packages/shared`、`packages/ui`、`apps/zcode-cli`（`core` / `bootstrap`）。跨端 RPC 按 channel 自动转发，无需逐方法登记。
> 行为覆盖 B 阶段（RT06–RT09）：统筹通过工具调用直接新建成员会话并自动入组、委派与依赖、授权版本、真实轮次关联、排队/暂停/停止/接管/交还/换人/移出；Host、CLI `CommandInbox` 与工具执行入口共同复核。**不包含** C/D 阶段：统筹仍不能使用 Bash/Write/Edit，成员不获得新的自主写入能力，不做集成副本、正式检查与合入。

## 1. 背景与问题

A 阶段（RT01–RT05）已落地开桌、章程就绪、成员资格、快照投影与圆桌 UI，但对照蓝图 B 阶段存在硬缺口：

1. **只能挑已有会话**：`createGroup` 只接收 `memberSessionIds`；统筹没有任何工具能新建成员会话，空桌只给目标时无法组队。目标也未在章程后交付给统筹。
2. **没有委派事实**：`CoordSendMember` / `CoordRetryMember` 直接发文本，只记录审计，没有委派编号、尝试号、授权版本、依赖、交付要求与真实轮次关联；结果无法追溯，重复调用会重复发。
3. **没有撤权模型**：暂停、接管、换统筹、移出、停用、结束都不递增授权版本；已入队的旧文本仍会被 CLI `autoDrain` 提升执行；`removeMember` 直接删行，不撤回委派；组长工具可把人类停用的成员重新启用。
4. **无法精确停止**：没有面向「当前轮/工单」的停止入口；`stop` 协议已支持 `expectedForegroundExecutionId` 防误杀新轮，但 Host 未使用。
5. **没有依赖推进**：没有「最后一份必需交付到齐 → 自动推进既定下一步」的幂等机制，也没有重启复算。

## 2. 设计决策

- **模式**：新桌默认 `mode = "delegated"`（可委派）；存量 `advisory` 组不自动扩权，仍禁止派发类工具。`getCapabilities` 返回 `advisoryOnly: false` 与 `delegationAvailable: true`（旧 Host 缺该字段按 false 处理）。
- **唯一事实源**：组授权版本、暂停态、成员控制态、预留态、委派全部落在 `tasks-index.sqlite`（迁移 0014），唯一写者是 `CoordinationRepo`（新增 `repo/delegations.ts`）。Host 是授权判定的唯一权威。
- **委派模型**：每次派发是一条 `coord_delegations` 记录，关联工作区/桌/授权版本/成员版本/来源/目标会话/任务/尝试编号/命令编号/依赖/交付要求。命令编号按 `delegationId + attempt` 稳定派生，重发复用同编号同载荷；新尝试递增 `attempt` 并换新命令编号。
- **建员先预留再创建**：`CoordCreateMember` 先在 `coord_members` 落 `state='reserved'` 行（稳定 `sessionId` 由 `operationId` 派生），再以 `createSession` 命令（`sessionId` + `firstInput` = 任务说明，`clientId=session-coordination`）创建并启动首轮；首轮索引可见（任务索引出现 `cli_created_at`）后转 `state='active'`。限额按 `origin='leader'` 的成员数在事务内校验（`policy.maxMembers` 默认 8、`policy.maxAutoCreatedMembers` 默认 4）。失败保留预留记录可恢复，不重复建员。
- **撤权优先于旧消息**：`coord_groups.auth_version` 与 `coord_members.member_auth_version` 在换统筹、接管、交还、移出、停用、结束、收紧权限时递增；每条委派记录派发时的两个版本。Host 工具入口、投递引擎、运行时推进与 CLI 队列提升前都复核版本与现场。CLI 通过新增反向桥 action `sessionCoord/bridgeDelegationCheck` 向 Host 核对委派是否仍有效。
- **CLI 复核点**：`CommandInbox` 新增异步 `guardAsync`（在 `decide` 前执行，覆盖迟到的 `sendText` / `createSession`）；队列提升（`sendQueuedNow` 自动续跑与手动、`guideQueueItem`）在提升前复核，失效的统筹队列项直接移除并继续评估下一条，不暂停 `autoDrain`、不改人工队列顺序。
- **停止精确到轮**：停止只针对本桌在当前授权下派发且仍归本桌的委派；运行中的停止必须携带快照 `control.activeWorks` 中与委派 `commandId` 匹配的 `foregroundExecutionId`；匹配不到不发 `stop`（记为 `not_matched`），旧停止请求不误停新轮。收到终态证据前状态为 `stopping`。
- **接管与交还**：接管把成员置为 `taking_over`（有在途委派待停）或 `human`（已静止），递增成员版本，撤回未执行委派、仅停止本桌派发的在途轮；不停止人工轮。交还置回 `auto` 并再次递增版本，旧委派不会复活。
- **依赖推进幂等**：委派可声明 `dependsOn`（同组委派编号，禁止成环）。全部依赖 `delivered` 时由持组租约的后台循环直接派发，不依赖知会开关、界面或统筹发言；用委派状态迁移 + 唯一 `idempotency_key` 保证重复上报与 Host 重启后只触发一次。
- **真实轮次关联**：投递只记 `accepted`；`running` 需 `readSession` 快照 `control.activeWorks.sourceCommandId === delegation.commandId`（摘要 `activeInputClientId` 仅作提示）；`delivered/failed/stopped` 以任务终态事件 `onDynamicTaskTerminalOutcome` 的 `inputId === commandId` 为准；重启后按持久记录复算依赖推进。
- **人类管理面**：新增 `pauseGroup` / `resumeGroup` / `takeoverMember` / `releaseMember` / `stopGroupWork`，全部支持 `operationId` 幂等。暂停撤回的委派带 `resume_after_pause=1`，恢复前核对撤回确认状态，未确认（`unknown` / `in_flight`）拒绝恢复。

### 机制清单与不做清单

| 机制                                                | 来源                                                              | 说明                                                      |
| --------------------------------------------------- | ----------------------------------------------------------------- | --------------------------------------------------------- |
| `coord_delegations` 表 + 迁移 0014                  | 需求（蓝图 §4「派发、撤权与交付」）                               | 委派、版本、依赖、轮次关联的唯一载体                      |
| `auth_version` / `member_auth_version`              | 需求（蓝图 §3「授权如何生效」第 3 条）                            | 撤权判据，递增点固定                                      |
| `bridgeDelegationCheck` + `CommandInbox.guardAsync` | 需求（蓝图 B「Host、CLI 的 CommandInbox、工具执行入口共同复核」） | 复用现有反向桥与 CommandInbox 扩展点                      |
| `coord_members.state/reserved` + 限额               | 需求（蓝图 §4 建桌、RT06）                                        | 复用 `createSession.sessionId` 预留语义，不新建任务预留表 |
| `dependsOn` + `resume_after_pause`                  | 需求（蓝图 §4、RT07、RT09）                                       | 最小依赖字段，不做通用工作流 DAG                          |

明确不做（B 阶段外）：统筹 Bash/Write/Edit、独立集成副本、正式检查/门禁、资源租约、合并/推送、通用 DAG 编排、成员工牌/群聊、自动重试失败委派、物理删除。

## 3. 行为

### 3.1 数据与公开契约（迁移 `0014_session_coordination_roundtable_b`）

- `coord_groups` 追加：`auth_version INTEGER NOT NULL DEFAULT 1`、`paused_at INTEGER`、`pause_reason TEXT`。
- `coord_members` 追加：`origin TEXT NOT NULL DEFAULT 'human'`（`human|leader`）、`state TEXT NOT NULL DEFAULT 'active'`（`reserved|active`）、`control_mode TEXT NOT NULL DEFAULT 'auto'`（`auto|taking_over|human`）、`member_auth_version INTEGER NOT NULL DEFAULT 1`、`disabled_by TEXT`（`human|leader|null`）、`reserved_at INTEGER`、`registered_at INTEGER`、`taken_over_at INTEGER`。
- 新表 `coord_delegations`：`delegation_id`、`group_id`、`session_id`、`leader_session_id`、`kind`（`create|assign|followup|retry`）、`status`（`pending|accepted|running|stopping|delivered|failed|interrupted|stopped|withdrawn|cancelled|blocked`）、`attempt`、`auth_version`、`member_auth_version`、`command_id`、`withdraw_state`（`not_queued|withdrawn|in_flight|unknown`）、`stop_state`（`requested|confirmed|not_matched`）、`stopped_by`（`human|leader|system`）、`execution_id`、`idempotency_key`、`content_preview`、`requirement_json`、`depends_on_json`、`resume_after_pause`、`error_json`、`created_at/updated_at/accepted_at/started_at/delivered_at/finished_at`；索引：`(group_id,status)`、`(session_id,created_at)`、唯一 `command_id`、唯一 `(group_id,idempotency_key)`。
- `policy` 追加 `maxMembers`（默认 8）、`maxAutoCreatedMembers`（默认 4），只能收紧。
- 公开投影：`CoordinationGroupPublic` 追加 `paused`、`pausedAt?`、`authVersion`；`CoordinationMemberPublic` 追加 `origin`、`state`、`controlMode`、`takenOverAt?`、`disabledBy?`；新增 `CoordinationDelegationPublic`；`getRoundtableSnapshot` 追加 `delegations`（按 `created_at` 升序）。
- `getCapabilities` 返回 `advisoryOnly: false`、`delegationAvailable: true`。

### 3.2 自主建员（`CoordCreateMember`）

- 输入：`rationale`、`brief`（首轮任务说明 1..4000）、`title?`、`batchLabel?`、`modelSelection?`、`mode?`、`operationId?`（缺省 `member:${callId}`）。
- 校验：调用者是本桌当前组长 → 组 `active/enabled` → 非 `advisory` → 未暂停；`operationId` 幂等（同哈希重放已完成结果，不同哈希 `conflict`）；限额（`origin='leader'` 成员数 < `maxAutoCreatedMembers` 且总成员 < `maxMembers`）在预留事务内校验，超限抛 `quota_exceeded` 且不创建会话（同 `operationId` 重试命中既有预留时跳过限额）。
- 预留：稳定 `sessionId` 由 `operationId` 派生 UUID；事务内插入 `coord_members(state='reserved', origin='leader', ...)` 与 `coord_delegations(kind='create', status='pending', command_id='coord-member-<hash>')`。
- 创建：向成员工作区发送 `createSession`（`clientId=session-coordination`、`payload.sessionId=预留 id`、`payload.firstInput.text=brief`、`firstInput.source={kind:'session',sessionId:leader}`、`config` 带 model/mode）。ACK `accepted/duplicate` → 委派 `accepted`，完成操作并返回 `{ sessionId, state, delegationId, commandId }`；若任务索引已可见则当场转 `active`。
- 回执丢失/超时：同 `operationId` 重试复用同 `sessionId`、同 `commandId`、同载荷，绝不创建第二个会话；失败保留预留成员与委派记录（可恢复）。
- 首轮索引延迟：成员保持 `reserved`；`runtime` tick 检测到任务索引可见（资格校验通过）后转 `active` 并写 `registered_at`。`reserved` 成员不接受 `CoordDelegate`（`conflict`），不计入进度分母。
- 首次命令即 `brief`，不再额外发业务指令；建员成功后不自动追加委派。

### 3.3 委派（`CoordDelegate` / `CoordSendMember` / `CoordRetryMember`）

- `CoordDelegate` 输入：`rationale`、`sessionId`、`task`（1..4000）、`kind?`（默认 `assign`）、`dependsOn?`（同组委派编号，≤20）、`requirement?`（`{kind: code|research|review, summary?}`）、`batchLabel?`。返回 `{ delegationId, status: sent|pending|rate_limited|unavailable, attempt, commandId? }`。
- 前置校验：组 active/enabled/非 advisory/未暂停；成员存在、`enabled`、`state='active'`、`control_mode='auto'`、非组长；`dependsOn` 存在且无环；同 `callId` 重放返回原委派（`idempotency_key = call:${callId}`）。
- 依赖未全部 `delivered`：只落 `pending` 委派（不发送、不占配额），返回 `status='pending'`；依赖全部 `delivered` 时立即派发。
- 派发：走既有配额预扣与冷却（`preDeductMemberSendQuota`），`sendText`（`requestedDelivery='queue'`、`clientId=session-coordination`、`source={kind:'session',sessionId:leader}`、`commandId='coord-deleg-<hash(delegationId:attempt)>'`）。受理 → `accepted`；`rate_limited/unavailable` → 委派 `failed` 并记录原因，返回对应状态。
- `CoordSendMember` 等价 `CoordDelegate(kind='assign')`，`CoordRetryMember` 等价 `kind='retry'`（保留固定自查模板与权限等待拒绝），输出契约不变。
- `CoordUpdateMember`：`enabled=false` 允许（`disabled_by='leader'`）；`enabled=true` 仅当 `disabled_by !== 'human'`，否则 `forbidden`（统筹不能自行恢复被人停用的成员）；`control_mode !== 'auto'` 时拒绝改 `enabled`。

### 3.4 真实轮次与状态推进

- `accepted`：CLI 受理命令。`running`：持组租约的 `runtime.tickOnce` 读取成员摘要（`phase='running'` 且 `activeInputClientId=session-coordination`）后用 `readSession` 快照确认 `control.activeWorks` 存在 `sourceCommandId === delegation.commandId`，记录 `started_at` 与 `execution_id`。
- `delivered/failed/interrupted/stopped`：成员任务终态事件（`onDynamicTaskTerminalOutcome`，`inputId === delegation.commandId`）写入终态与 `finished_at`；`stopped` 需 `stop_state='confirmed'`。旧 `inputId` 不匹配当前委派时不改状态。
- 成员被移出/停用/接管/换统筹后到达的旧结果不计入（版本不匹配 → 保持原终态或 `interrupted`）。
- 摘要终态但无终态事件的兜底：仅当快照 `activeWorks` 无该 `commandId` 且摘要终态发生在 `started_at` 之后时，按 `lastOutcome` 映射 `delivered/failed/interrupted`（重启恢复用，不替代终态事件）。

### 3.5 暂停与恢复（`pauseGroup` / `resumeGroup`）

- `pauseGroup`：仅 active 且 enabled 的组；幂等。写 `paused_at/pause_reason='manual'`；立即阻止所有新派发（工具入口 `conflict`「已暂停调度」）；对 `accepted` 委派逐个尝试撤回（读快照 → `deleteQueueItem`（带 `baseRevision/baseLogEpoch`）→ 复读确认无该 `sourceCommandId`）并置 `resume_after_pause=1`；`running` 委派不打断，可收尾；`pending` 委派保留。
- 撤回结果：确认无该队列项且不在执行 → `withdrawn`（委派 `withdrawn`）；仍在执行 → `in_flight`（委派保持 `running`，不设恢复标记）；读取失败/无法确认 → `unknown`（委派保持 `stopping` 或 `accepted` 并标 `withdraw_state='unknown'`）。
- `resumeGroup`：核对所有 `resume_after_pause=1` 委派的 `withdraw_state ∈ {withdrawn, not_queued}`（或已终态）；任一 `unknown/in_flight` → `conflict`「无法确认旧委派已撤回」，不改 `paused_at`。核对通过后清 `paused_at`，逐条 `attempt+1`、新 `commandId`、清标记后重新派发（配额重新预扣）；审计。
- 暂停期间成员运行中的委派完成 → 正常记 `delivered`，但不触发依赖推进（暂停阻止后续步骤）；恢复后由 tick 复算推进。

### 3.6 停止（`stopGroupWork` / `CoordStopMember`）

- 人类 `stopGroupWork({groupId, sessionId?, delegationId?})` 与组长 `CoordStopMember({sessionId, delegationId?})`：组长只能停本组、当前授权有效、`leader_session_id` 等于自己的委派；人类可停本组任意非终态委派。
- `pending` → `cancelled`。`accepted` → 撤回队列项：确认移除 → `stopped`（`withdraw_state='withdrawn'`）；未确认 → `stopping` + `unknown`。
- `running` → 读快照：`activeWorks` 中 `sourceCommandId === commandId` 时发 `stop{expectedForegroundExecutionId}` → `stopping`（`stop_state='requested'`）；无匹配（旧请求/已结束）不发 `stop`，记 `stop_state='not_matched'` 并置 `stopped`；读快照失败 → `stopping`（`unknown`）。
- 终态事件 `stopped` → `stopped` + `stop_state='confirmed'`；若先到 `succeeded` 则 `delivered`，先到 `failed` 则 `failed`。
- 停止后委派为终态：后台不自动重派、不自动续跑；`autoDrain` 设置保持不变。

### 3.7 接管、交还与换人/移出/停用/结束

- `takeoverMember({groupId, sessionId})`：成员存在且组 active/enabled；`control_mode='human'` 时幂等返回。递增 `member_auth_version`；`control_mode='taking_over'`；撤回未执行委派、仅对本桌派发的在途轮发停止；若已无 `accepted/running/stopping` 委派 → 直接 `human` 并写 `taken_over_at`。`runtime` tick 在在途委派全部终态后把 `taking_over` 收口为 `human`。
- `releaseMember({groupId, sessionId})`：`control_mode='auto'`、清 `taken_over_at`、递增 `member_auth_version`（旧委派不复活）；返回成员。
- `reassignLeader`：递增 `group.auth_version`；撤回/停止旧组长名下非终态委派（`stopped_by='system'`）；章程就绪后向新组长重发目标与当前计划摘要。
- `removeMember`：删除前撤回/停止该成员非终态委派（`stopped_by='system'`），保留委派历史；依赖未交付委派的后续委派置 `blocked`。
- `upsertMember(enabled=false)`（人类）：`disabled_by='human'`，递增成员版本并撤回/停止其委派；`enabled=true` 清 `disabled_by` 并递增版本。
- `updateGroup`：仅改名不撤权；`enabled` 变化或 policy 变化时递增 `group.auth_version`，撤回 `accepted` 委派并作废尚未派发的 `pending` 委派；停用同时停止在途委派。
- `endGroup`：递增版本、撤回/停止全部非终态委派后转只读；`closeHumanRequest` 等既有只读规则不变。

### 3.8 依赖推进（RT09）

- 委派可声明 `dependsOn`；运行时在以下时机复算：委派终态写入后、`tickOnce` 每个持租组、Host 重启后的首次 tick。
- 规则：所有依赖均 `delivered` 且组 active/enabled/未暂停且授权版本未变 → 将该委派从 `pending` 迁到 `accepted` 并派发（`attempt=1` 的稳定 `commandId`；已派发过则跳过，靠状态 + 唯一 `command_id` 幂等）；任一依赖为 `failed/stopped/interrupted/withdrawn/cancelled/blocked` → 委派置 `blocked`（不自动重试、不唤醒统筹）；否则保持 `pending`。
- 不因依赖到齐创建普通知会或额外唤醒统筹；`notifyOnComplete=false` 不影响推进；重复上报/重启不重复派发。

### 3.9 目标交付与章程

- `createGroup`：新桌 `mode='delegated'`；章程接纳后若存在 `goal`，以稳定 `commandId='coord-goal-<groupId>'` 向统筹发送目标与 B 阶段工作指引（创建成员/委派/依赖/暂停语义）；章程未接纳不发目标。
- `reassignLeader`：新组长章程接纳后以 `coord-goal-<groupId>-<leaderSessionId 尾段>` 发送目标与当前计划摘要。
- `LEADER_CHARTER_PROMPT` 按模式区分：`delegated` 描述可建员、可委派、可停本桌委派、依赖与暂停边界；`advisory` 保持 A 阶段只读文案。

### 3.10 CLI 复核与工具面

- 共享协议新增 action：`createMember`、`delegate`、`stopMember`、`bridgeDelegationCheck`；工具名 `CoordCreateMember`、`CoordDelegate`、`CoordStopMember`；`coordBridgeResolveResultSchema` 追加 `delegationGuard?`、`paused?`。
- 工具可见性：`advisoryOnly` 组隐藏并拒绝 `CoordCreateMember` / `CoordDelegate` / `CoordStopMember`（并入 `COORD_ADVISORY_FORBIDDEN_TOOL_NAMES`）；`delegated` 组允许。
- `CommandInbox`：`CommandInboxHost` 新增 `guardAsync?(envelope): Promise<GuardDecision>`，在 `prepareDecision` 之后、`decide` 之前执行；拒绝返回 `rejected` + 稳定 `reasonCode`。CLI host 对 `clientId === session-coordination` 的 `sendText` / `createSession` 调 `bridgeDelegationCheck`，失败返回 `guard.coordinationRevoked`。
- 队列提升：`sendQueuedNow`（自动续跑与手动）与 `guideQueueItem` 在提升前对 `clientId === session-coordination` 的队列项调用同一核对；失效时移除该队列项（core 事件 reason 沿用 `user_removed`，错误码 `guard.coordinationRevoked`）并抛出可判别错误 `guard.coordinationRevoked`；自动续跑捕获后记录并重新评估下一条，不暂停 `autoDrain`、不动人工队列。
- Host `bridgeDelegationCheck` 判定：按 `commandId` 查委派；存在则要求组 active/enabled/未暂停、组版本与委派一致、成员存在且 `enabled`、`control_mode='auto'`、成员版本一致、组长未变、会话匹配，且委派仍可执行（`pending` 为 Host 刚发出命令尚未 ACK、`accepted/running` 为在途、`kind='create'` 允许 `failed` 以便同编号重试；`withdrawn/stopped/cancelled/blocked` 等拒绝）；记录不存在时：`coord-deleg-` / `coord-member-` 前缀直接拒绝（已被新尝试替换或成员已移出），当前活跃组长放行其章程/目标/知会，其余按活跃成员资格与组/成员状态判定，不属于任何活跃圆桌则拒绝。返回 `{ allowed, reasonCode?, message?, delegationId? }`，拒绝 reasonCode 固定 `guard.coordinationRevoked`。

### 3.11 UI（B 阶段）

- 头部：`delegationAvailable && group.status==='active' && !advisoryOnly` 显示主按钮「暂停调度／恢复调度」；暂停态展示「已暂停 · 仍有 N 项运行」（N=运行中委派数）。提交中禁用防双击。
- 右栏新增「进度」：按非 `create` 委派统计「已交付 x/y」、运行/待处理/阻塞数、下一步（最早的 pending/accepted/running/stopping 委派）与最近失败原因；`reserved` 成员标「准备中」且不计入分母。
- 成员行：显示控制态与状态徽标（`reserved` 准备中、`taking_over` 接管中、`human` 你在负责、`disabledBy='human'` 已停用）；菜单新增「由我接管」「交还统筹」「停止」，保留「移出圆桌」；接管中显示「停止中」不可重复提交。
- 错误文案：`quota_exceeded` 等新错误走既有 `resolveRoundtableErrorDetail` 映射，不暴露内部 code；新增 10 个 locale 文案（zh-CN 中文，其余英文占位）。

## 4. 所有权与不变式

| 事实                                  | 唯一负责方                                          |
| ------------------------------------- | --------------------------------------------------- |
| 组/成员/委派/授权版本/暂停态/操作幂等 | `CoordinationRepo`（`tasks-index.sqlite` 事务）     |
| 后台推进权与依赖复算                  | 组租约 + `runtime` tick / 终态事件订阅              |
| 队列顺序、`autoDrain`、真实执行轮     | CLI `CommandInbox` / Core runtime / 原会话 owner    |
| 委派有效性判定                        | Host `bridgeDelegationCheck`；CLI 只消费结果        |
| 停止终态证据                          | 任务终态事件 `inputId === commandId` + `stop_state` |

不变式：

- 新桌默认 `delegated`；`advisory` 组任何入口都不能建员、委派、停止或改启用状态。
- 委派状态迁移前必须复核：组 active/enabled/未暂停、组与成员版本等于委派记录、成员 `enabled` 且 `control_mode='auto'`（停止/接管/撤回除外）。
- 同 `operationId` / 同 `callId` 不产生第二个成员或第二份委派；同 `commandId` 不重复执行。
- 撤权后旧委派在 Host 与 CLI 两侧都不能出队执行；人工队列顺序与 `autoDrain` 不被改动。
- 停止请求必须匹配 `sourceCommandId` 对应执行的 `foregroundExecutionId`，不误停新轮；停止/暂停后不自动续跑。
- 依赖推进对同一委派至多派发一次，重复上报与重启不重复。

## 5. 失败语义

- `quota_exceeded`：成员数或自主建员数超限；不创建会话/成员/委派。
- `conflict`：暂停中派发、成员 `reserved`、成员被接管、恢复时撤回未确认、依赖成环、旧版本委派、组长忙/被占用。
- `forbidden`：advisory 组调用派发类工具、统筹试图恢复 `disabled_by='human'` 的成员、组长停不属于自己的委派。
- `disabled` / `unavailable` / `not_found` / `invalid_input` 沿用 A 阶段语义。
- 建员 ACK 丢失：操作保持可重试，重试复用同编号同载荷；创建被 CLI 明确拒绝 → 委派 `failed`、成员保留 `reserved` 可恢复，返回 `unavailable`。
- 快照读取失败：撤回记 `unknown`，恢复被 `conflict` 阻止；停止保持 `stopping` 直至终态证据；不把未知当成功。

## 6. 迁移边界

- 新增 `0014_session_coordination_roundtable_b`（新表 + `PRAGMA table_info` 补列，幂等）；不改 0012/0013 冻结 SQL。
- 存量组：`mode` 保持原值（多为 `advisory`），`auth_version` 默认 1，`paused_at` 为空；存量成员 `origin='human'`、`state='active'`、`control_mode='auto'`、`member_auth_version=1`；不补造委派，不自动扩权。
- 旧队列中的 P1 统筹文本（无委派记录）：CLI 核对按调用者组/成员状态放行或拒绝，不补造授权。

## 7. 验收映射

- RT06：空桌只发目标 → 统筹调 `CoordCreateMember`；模拟建员 ACK 丢失（同 `operationId` 重试）只产生一个会话与一条创建委派；首轮索引延迟期间成员 `reserved`、不派后续业务任务、索引出现后转 `active`；限额耗尽返回 `quota_exceeded` 且未发 `createSession`。
- RT07：成员忙时人工输入排在委派前后；暂停/换人/移出后旧委派版本失效，CLI `CommandInbox` 拒绝迟到旧命令，自动续跑移除失效委派项且不改人工顺序与 `autoDrain`；统筹不能重新启用 `disabled_by='human'` 的成员。
- RT08：直接回复/立即发送不改变接管态；接管持续撤权并只停本桌派发的在途轮；交还后旧委派不复活；给旧轮发停止不误停新轮（`not_matched`/`guard.stopTargetChanged`）；进程未结束保持 `stopping`；停止后不自动续跑。
- RT09：`notifyOnComplete=false` 且统筹空闲；依赖 A 交付后 B 只派发一次；重复上报终态不重复；重启 Host 后 tick 复算不重复派发，无额外普通唤醒。
