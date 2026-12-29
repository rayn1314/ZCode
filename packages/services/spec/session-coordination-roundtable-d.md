# 圆桌工作台 D 阶段｜多分支统一验收（实施规格）

> 2026-12-28。本文件是 [跨会话统筹蓝图](./session-coordination-roundtable.md) 第 6 节 D 阶段的可执行契约，承接 [C 阶段规格](./session-coordination-roundtable-c.md)（含 §9 Errata）与 [D 阶段调研快照](./session-coordination-roundtable-d-research.md)。
> 主责 `packages/services/src/session-coordination`；涉及 `packages/shared`、`packages/ui`、`apps/zcode-cli`（`core` / `bootstrap`）。
> 行为覆盖 D 阶段（RT13–RT16）：先收口 C 遗留缺口（D0），再引入独立于投递批次的集成计划、输入快照、候选、自动返修、按授权落地与回执对账（D1–D4）。**不包含**推送/发布/删用户数据/强推/reset/搬走用户改动、通用工作流 DAG、跨设备分布式调度、物理删除、成员互转派。

## 1. 背景与问题

C 阶段（RT10–RT12）已落地受管副本、隔离执行端口、资源租约与工单、门禁复核、组长/成员边界。对照 D 阶段目标存在两类缺口：

1. **C 遗留缺口（D0 必须收口，否则 D1–D3 带着无隔离的组长 Bash 去做试合与合入）**：
   - **G1（阻塞）**：组长 Bash 仍走 CLI 本地 `ExecutionPort`，只覆盖了 cwd；没有禁网、只读根、进程树保证，写工具路径护栏可被 Bash 绕过。
   - **G2**：隔离端口 `run()` 一次性返回，`processTreeExited !== true` 后无复查通道，资源槽位被永久占用，直到取消/租约过期。
   - **G4**：组长 Bash 透传 `run_in_background` / `dangerouslyDisableSandbox`，且不经过资源准入。
   - **G5**：受管副本命中 ready 就复用，不能随基线前移刷新或按固定基线准备干净副本。
   - **G8**：C 规格 §3.5 与 §4 对「暂停期间在途步骤」的表述相反。
   - **G9**：全局能力、组快照、bridgeResolve 各算一套执行能力口径。
   - **H1–H5**：成员只读委派轮不隐藏写工具；隔离可写面含整个系统临时目录；资源探测池容量与组策略不一致；`repo/execution.ts` 超过 800 行红线；组长执行能力在 bridge 解析失败时沿用缓存。
2. **D 阶段新缺口**：没有集成计划/输入快照/候选/落地的数据与状态机；工单/步骤没有候选版本、门禁版本、执行键、`run_token` 关联；没有冲突处理、返修派发、授权落地、回执丢失对账与落地后复核；没有集成相关的工具、人类接口与投影。

## 2. 设计决策

### 2.1 待拍板项的结论（已按仓库建议与安全优先原则拍板）

| 编号                          | 结论                                                                                                                                                                                                                                | 依据与代价                                                                                                      |
| ----------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------- |
| Q1 组长 Bash 边界路线         | **A. Host 桥执行**：新增 `sessionCoord/bridgeRunLeaderCommand`，Host 解析受管副本内 cwd 并调用隔离端口；CLI 无 `leaderCommandViaHost` 握手时隐藏/拒绝组长 Bash                                                                      | 隔离边界唯一、复用 Host 端口与进程树保证；代价是失去 CLI 流式输出/自动转后台（受管副本内一律前台）；D0 独立先行 |
| Q2 落地授权与复核             | **A. 授权逐计划版本绑定**：`planVersion + targetBranch + expectedBaseCommit` 任一变化、撤回、换组长、停用、结束即失效；落地后复核由检查配置 `checks[].postMerge === true` 决定，**默认 false**                                      | 旧结论与旧授权不复用；仓库要求合入后再验时在配置里显式声明                                                      |
| Q3 自动返修上限与停止判据     | **保守默认**：`maxReworkAttempts` 默认 2（范围 0..3，只能收紧）；同一失败重复且**无新线索**判定为：失败步骤 id 相同 + 涉及文件集合相同 + 候选提交未变化（无新提交）；达到上限 `blocked + rework_limit_reached`                      | 自动循环有限、噪声小；环境抖动可能提前转人工                                                                    |
| Q4 候选验证环境与门禁批准粒度 | **A. 候选在受管副本内重新检出/重置到候选提交后验证**；门禁批准保持 `workspace_key` 级，但把批准来源（groupId、人、时间、rationale）随批准记录落库并在候选固定 `gate_config_version`                                                 | 符合蓝图「干净候选版本」；同一工作区多桌共享批准，通过来源审计与候选固定版本防误用                              |
| Q5 资源池与工具集             | **A. `merge`/`land` 与工单共用 `heavy` 池**（不新增策略字段）；**最小集工具**：只保留 `CoordGetIntegration`（只读）+ `CoordResolveIntegrationConflict`（写），不提供 `CoordProposeIntegration`，合并顺序由委派依赖/创建顺序自动推导 | 调度简单、协议面最小；重任务与落地互相排队等待                                                                  |

### 2.2 分层顺序与准出

| 层  | 范围                                                                                                                                                                                     | 准出                                                                                          |
| --- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------- |
| D0  | C 缺口收口：G1/G2/G4/G5/G8/G9 + H1–H5；迁移 0016 仅补 `run_token`                                                                                                                        | 补强 RT10–RT12 回归；组长 Bash 只能经 Host 隔离端口执行；`architecture:check` 相关文件 0 违规 |
| D1  | 集成计划与候选：迁移 0017（集成表 + 工单绑定列 + 门禁批准来源列）、输入快照、受管副本顺序试合、冲突路径与提交图、`merge` 工单、`CoordGetIntegration` / `CoordResolveIntegrationConflict` | RT13、RT14 前半                                                                               |
| D2  | 候选验证与自动返修：工单绑定候选/执行键/门禁版本，已验证结论仅对当前候选有效、失败分类、可归因失败只派责任成员、重复失败停止循环                                                         | RT13                                                                                          |
| D3  | 按授权落地与对账：人类授权/撤权限/决策/取消接口、`land` 工单固定 argv、前置条件校验、`git merge --ff-only --no-overwrite-ignore`、回读与 `outcome_unknown` 对账、落地后复核              | RT14、RT15                                                                                    |
| D4  | 投影、界面与全链路验收：快照 `integration`、UI 面板/弹窗、10 locale、RT13–RT16 单测 + 真实环境验证、升级/关能力回归                                                                      | RT16 及全链路                                                                                 |

### 2.3 机制清单与不做清单

| 机制                                              | 来源                            | 说明                                                                     |
| ------------------------------------------------- | ------------------------------- | ------------------------------------------------------------------------ |
| `bridgeRunLeaderCommand` + `leaderCommandViaHost` | 需求（蓝图 §3、G1/G4）          | 组长 Bash 唯一执行通道；旧 Host 缺字段按 false，fail-closed              |
| 端口 `runToken` + `reconcile`                     | 需求（G2）                      | `processTreeExited=false` 不再永久占额；无法确认时保持原「TTL/取消」收口 |
| `refreshLeaderWorkspace`                          | 需求（G5）                      | 按固定基线重建/检出受管副本；旧基线不覆盖历史由调用方记录                |
| 统一能力口径 `capabilities.ts`                    | 需求（G9）                      | 全局能力、组快照、bridgeResolve 共用                                     |
| 迁移 0016（D0）                                   | 需求（G2）                      | 仅 `coord_work_order_runs.run_token`                                     |
| 集成计划/输入/候选/落地表（0017）                 | 需求（蓝图 §4/§5、RT13–RT15）   | 唯一写者 `repo/integration.ts`                                           |
| `merge` / `land` 工单                             | 需求（蓝图 §5.2/§5.6）          | 走同一工单状态机，固定 argv，不接受模型参数                              |
| 失败分类与返修                                    | 需求（蓝图 §5.5、RT13）         | 只派责任成员；重复失败停止循环                                           |
| 授权落地与对账                                    | 需求（蓝图 §3/§5.6、RT14/RT15） | 至多一次落地；回执丢失先对账；不破坏用户现场                             |

明确不做：推送/发布/删用户数据；强推/reset/搬走用户改动；通用工作流 DAG；跨设备分布式调度；物理删除；成员互转派；`CoordProposeIntegration`。

## 3. 行为

### 3.1 D0｜Shared 契约（冻结）

- 新增桥 action `bridgeRunLeaderCommand: "sessionCoord/bridgeRunLeaderCommand"`（`coordinationProtocol` 变为 **18 entry** = 13 工具 + 5 桥；`zcodeProtocolMethods` 追加 `sessionCoordBridgeRunLeaderCommand`）。
- 桥执行输入/输出 schema（`packages/shared/src/coordination/schemas.ts`）：
  - `coordBridgeRunLeaderCommandInputSchema`：`{ argv: string[](1..50，每项 1..4000 且禁 NUL), cwd?: string(1..4096，相对受管副本内路径，拒绝绝对路径/盘符/`..`/NUL，缺省 "."), timeoutMs: int(1000..3_600_000) }`。
  - `coordBridgeRunLeaderCommandResultSchema`：`{ status: "exited"|"timed_out"|"cancelled"|"spawn_failed", exitCode: number|null, signal?: string|null, stdout: string, stderr: string, processTreeExited: boolean, startedAt: number, finishedAt: number }`。
- `coordBridgeResolveResultSchema.execution` 追加可选 `leaderCommandViaHost: boolean`；`LeaderStateCache` 追加 `leaderCommandViaHost?: boolean`；`CoordinationBridgeClient` 追加 `runLeaderCommand(input, options?: { signal?: AbortSignal }): Promise<CoordBridgeRunLeaderCommandOutput>`。
- 隔离端口扩展：`CoordinationIsolationRunResult.runToken?: string`（端口在 run 开始时生成，`processTreeExited=false` 时供 Host 落库复查）；`CoordinationIsolationReconcileResult = "exited" | "still_running" | "unknown"`；`CoordinationExecutionIsolationPort.reconcile?(input: { runToken: string }): Promise<CoordinationIsolationReconcileResult>`。
- 资源端口：`CoordinationResourceAdmissionPort.probe(input?: { groupId?: string })`；传入组时按组策略容量返回，未传按默认策略并仅作默认池展示。
- 文档：`packages/shared/src/coordination/CONTRACT.md` 同步协议数量、桥 action 与隔离端口说明（端口本身仍不走 RPC）。

### 3.2 D0｜Host 桥执行组长命令（G1/G4）

- 新增 `leader-command.ts` 的 `createLeaderCommandRunner`，作为 `createCoordinationBridgeHandlers` 的可选依赖；`node.ts` 装配真实端口与资源准入。
- 执行前置校验（全部 fail-closed，稳定错误）：
  1. 总开关关闭 → `disabled`；调用会话不是本桌当前组长、组非 active/enabled 或 advisory → `forbidden`/`disabled`；
  2. 组已暂停 → `conflict`「圆桌已暂停调度，不能执行命令」（暂停只阻止新步骤）；
  3. 隔离探针不可用 → `unavailable`「当前环境未开启隔离执行，只能协调」；
  4. `cwd` 由 Host 按受管副本根解析并做 realpath 越界校验，模型/CLI 不能传绝对路径。
- 执行流程：确保受管副本 → 每次执行创建独立临时目录 `<tempRoot>/coordination/leader-commands/<callId 安全化>` → 申请 `heavy` 资源槽位（`work_order_id` 记 `leader-command:<callId>`；无槽位 → `conflict`「设备资源池忙碌，请稍后重试」，不等待）→ 运行期间每 15s 续租 → 调用隔离端口 `run({ argv, cwd, allowedRoots: [leaderWorkspacePath, runTempDir], denyNetwork: true, timeoutMs, signal })` → `processTreeExited === true` 时按 fencing 释放租约，否则停止心跳、保留租约等 TTL 回收 → 清理临时目录（尽力而为）。
- 一律前台：桥协议没有后台参数；CLI 拒绝 `run_in_background` 与 `dangerouslyDisableSandbox`。`bridgeResolve` 组长响应 `execution.leaderCommandViaHost = true` 当且仅当执行可用且受管副本已就绪（旧 C Host 缺字段 → CLI 按 false）。
- CLI 接入：
  - `bootstrap`：`stateCache.leaderCommandViaHost` 初始 false；`applySuccess` 随 `execution.leaderCommandViaHost === true` 整体改写；**fail-closed（H5）**：resolve 快照过期或本轮 resolve 失败时同时回落 `executionAvailable=false`、`leaderCommandViaHost=false`、`leaderWorkspacePath/leaderWorkspaceRealPath=undefined`、`checkConfigReady=false`、`workOrderAvailable=false`，下一次成功解析再恢复；`allowedRealRoots`（只读访问）仍按既有语义保留。
  - `bash.ts`：`coordinationExecutionRoot` 存在时不再走本地 `executionPort`；校验 `stateCache.leaderCommandViaHost === true` 后调用 `context.coordination.bridge.runLeaderCommand`，由 CLI 按会话 shell 选择构造 argv `[shellPath, "-c", command]`（POSIX bash/sh；cmd/git-bash 或超长命令直接拒绝），`cwd` 传相对 `.`，超时钳制到 1s..1h；拒绝 `run_in_background` 与 `dangerouslyDisableSandbox`；结果转换为既有 Bash 输出（无流式进度）。删除「cwd 覆盖 + 本地 ExecutionPort」旧路径。
  - `leader-policy.ts`：`LeaderToolExecutionPolicy` 追加 `leaderCommandViaHost?: boolean`；`Bash` 仅在 `execution.available && execution.leaderWorkspaceRealPath && execution.leaderCommandViaHost === true` 时放行，且输入含 `run_in_background: true` 或 `dangerouslyDisableSandbox: true` 时 deny；`Write/Edit/ApplyPatch` 维持 C 规则（执行可用 + 受管副本内 + 非敏感）。
  - `turn-tool-visibility.ts`：组长且执行不可用或 advisory → 隐藏 `Bash/Write/Edit/ApplyPatch`；执行可用但 `leaderCommandViaHost !== true` → 只隐藏 `Bash`（旧 C Host 的 Write/Edit/ApplyPatch 仍可用）。

### 3.3 D0｜隔离端口对账（G2）

- 平台端口 `createPlatformIsolationPort` 实现 `runToken`（每次 run 生成的不可复用标识）与可选 `reconcile`：登记 run 的 pgid 与退出观察时间；`reconcile` 查询进程组存活并按同一创建时间归属判定返回 `exited`（组不存在/已复用，清登记）/`still_running`（明确 owned）/`unknown`（无法判定）；`processTreeExited === true` 的 run 不保留登记。
- 迁移 0016（D0）：`0016_session_coordination_roundtable_d` 为 `coord_work_order_runs` 追加 `run_token TEXT`（`PRAGMA table_info` 判存在后 ALTER，幂等）；导出 `applyCoordinationRoundtableDMigration` 与 `COORDINATION_ROUNDTABLE_D_CHECKSUM_INPUT`。
- 工单执行器：
  - 隔离端口返回 `processTreeExited !== true` 时：若 `result.runToken` 存在则落库到该步骤 `run_token`；保持租约、步骤 `running` 与心跳，持有本次运行结果等待复查。
  - 后续 tick 对未确认条目调用 `port.reconcile({ runToken })`：`exited` → 按 fencing 释放租约并走与原结算一致的步骤分类/日志/终态写入（取消请求存在时按 `cancelled` 收口），然后继续推进后续步骤；`still_running`/`unknown` 或无 `reconcile` 能力 → 维持原语义（续心跳等待取消/TTL 回收）。
  - 取消未确认条目：先尝试一次 `reconcile`；明确 `exited` 则按取消正常收口并释放租约，否则维持 `needs_review`（`process_tree_not_exited`）与等待 TTL。
  - 取消/TTL/撤权的既有收口边界不变；迟到结算仍由 fencing 条件丢弃。

### 3.4 D0｜资源、能力口径、暂停语义与受管副本刷新（G4/G5/G8/G9/H1–H4）

- **H2 独立临时目录**：工单每步与组长桥命令都在 `tempRoot/coordination/...` 下创建唯一子目录，仅该目录加入 `allowedRoots`，执行结束后尽力清理；不再把整个系统临时目录加入可写面。
- **H3 资源探测池**：`probe({ groupId })` 读取该组策略的 `resourcePools`；不传组时返回默认池并仅作默认展示。
- **G8 暂停语义统一**：暂停只阻止新工单与新步骤，**在途步骤允许收尾**，不取消在途步骤；结束、停用、换组长、移出成员才取消未开始工单并中止在途步骤。C 规格 §4 与本节同步改写，补测试覆盖「暂停期间在途步骤收尾、下一步不启动，恢复后继续」。
- **G9 能力口径统一**：新增 `capabilities.ts` 纯函数：`baseExecutionAvailable = coordinationEnabled && probe.available`；`groupExecutionAvailable = baseExecutionAvailable && group.mode === "delegated"`；快照 `available = groupExecutionAvailable && workspace 非 missing`。全局能力（无组上下文）用 `baseExecutionAvailable`；组级快照与 `bridgeResolve` 用 `groupExecutionAvailable`。D 阶段 `integrationAvailable` 冻结为组级 `groupExecutionAvailable`（旧 Host 缺省 false）。
- **G5 受管副本刷新**：`leader-workspace.ts` 追加 `refreshLeaderWorkspace(group, { expectedBaseCommit? })`：缺省取源仓库当前 `HEAD`；若现有记录 ready、目录存在且 `baseCommit === 目标` 直接复用；否则清理副本目录并按目标提交重新 `clone --no-hardlinks` + `checkout --detach`，成功后更新记录；失败清理残留并保持旧记录不变（不写半成品）。返回值携带 `previousBaseCommit` 供调用方记录历史。`ensureLeaderWorkspace` 行为不变（仍复用 ready 副本）；D1 在准备候选前调用刷新/固定基线。
- **H4 行数红线**：先拆分 `repo/execution.ts`（受管副本/门禁配置留在 `repo/execution.ts`，工单/步骤/资源租约移到 `repo/execution-work-orders.ts`，类继承链保持 `CoordinationRepo` 公开方法不变），再在拆出的模块与新文件中实现 D0 逻辑。
- **H1 成员只读委派轮隐藏工具**：`turn-tool-visibility.ts` 复用 `isAllowedInReadOnlyCoordinationDelegation`（同一判定源）；当 `coordinationDelegationTurn === true && isLeader !== true && memberExecution !== "isolated"` 时，仅保留 `Coord*` 与显式声明只读委派能力的工具。
- **G7 门禁批准粒度（决定）**：保持 `workspace_key` 级共享批准；D0 在 `approveCheckConfig` 审计参数中补充 `groupId/workspaceKey`；D1 迁移 0017 为 `coord_check_configs` 追加批准来源列（`approved_group_id TEXT`、`approval_rationale TEXT`），候选与工单固定 `gate_config_version`。

### 3.5 D1｜集成计划与候选（迁移 0017）

- 迁移 `0017_session_coordination_roundtable_d_integration`（`coord_integration_plans`、`coord_integration_inputs`、`coord_candidates`、`coord_landings`；`coord_work_orders` 追加 `plan_id/plan_version/candidate_id/execution_key/gate_config_version`；`coord_check_configs` 追加 `approved_group_id/approval_rationale`）。
- 实体 ID：`plan-<uuid>` / `in-<uuid>` / `cand-<uuid>` / `land-<uuid>`；`coordinationWorkOrderKindSchema = command|check|merge|land`；`recipeId`：`builtin:merge`、`builtin:land`。
- 执行键：`executionKey = sha256(stableStringify({ planVersion, candidateCommit, gateConfigVersion, baseCommit, isolationKind }))`；`coord_candidates.execution_key UNIQUE`。
- 计划状态机：`collecting → merging → merge_conflict → verifying → verified → rework_pending / pending_landing → landing → landed / landed_recheck_failed`，旁路 `blocked`、`stale`、`cancelled`；候选 `building → ready → verifying → verified/failed/needs_review/superseded/invalidated`；`coord_work_orders` 枚举不扩状态值。
- 输入快照：目标仓库/分支/基线提交、成员顺序（按委派依赖与创建顺序推导）、各成员交付提交、门禁版本；输入提交必须可解析或 `git fetch --no-tags` 取到，否则 `blocked + commit_missing`，不猜分支、不回退旧提交。
- 试合：在受管副本内按顺序逐个 `git merge --no-ff`（或等价试合）生成候选提交，记录每个输入的输出提交与冲突路径；冲突现场保留，统筹在副本内用 Bash/Edit 处理后调用 `CoordResolveIntegrationConflict`；业务行为互斥时 `needs_human` 等人类决策。
- 工具：`CoordGetIntegration`（只读）、`CoordResolveIntegrationConflict`（写；`COORD_ADVISORY_FORBIDDEN_TOOL_NAMES` 追加）；协议 entry `getIntegration`、`resolveIntegrationConflict`（总计 15 工具 + 5 桥 = 20）；`zcodeProtocolMethods` 同步 `sessionCoordGetIntegration`、`sessionCoordResolveIntegrationConflict`。
- 新改写/失效：目标基线前移、门禁版本变化、输入变化任一发生 → 旧计划/候选 `stale/invalidated`，旧验证结论禁止用于落地；新计划版本不继承旧 `verified`。

### 3.6 D2｜候选验证与自动返修

- 迁移 `0018_session_coordination_roundtable_d_verification` 为 `coord_candidates` 追加 `rework_delegation_id`、`rework_attempt` 与内部失败签名列 `failure_signature`。
- 验证工单绑定 `plan_id / plan_version / candidate_id / execution_key / gate_config_version`；每个候选在受管副本内重新检出/重置到候选提交后跑已批准门禁（Q4-A）。
- 已验证结论只对 `(planVersion, candidateCommit, gateConfigVersion, baseCommit, isolationKey)` 有效；候选记录 `failure_kind`（`code|environment|baseline_changed|gate_changed|unknown`）、`rework_delegation_id`、`rework_attempt`。
- 失败分类：断言/类型检查等可定位到改动 → `code`，只向责任成员派返修（复用 `CoordDelegate` followup + `requirement.kind=code`，附失败步骤、文件、脱敏日志片段、复现与期望）；环境/不可归因 → `blocked/needs_review`，不群发。
- 重复失败：相同失败步骤 + 相同文件集合 + 无新提交（Q3 口径）即停止自动循环并 `blocked + rework_limit_reached`；`maxReworkAttempts` 默认 2、范围 0..3、只能收紧。
- 策略追加：`maxReworkAttempts`（默认 2，0..3）、`maxIntegrationInputs`（默认 20）。

### 3.7 D3｜按授权落地与对账

- 人类管理接口：`getIntegrationStatus`、`authorizeLanding`、`revokeLandingAuthorization`、`submitIntegrationDecision`、`cancelIntegration`；统筹无授权入口。实现见 `human-integration.ts`（输入/结果 schema 在 `human-integration-contracts.ts`），写操作经 `coord_operations` 幂等并以 `actorKind=human_rpc` 落 `coord_decisions` 审计。
- 授权记录绑定 `planVersion + targetBranch + expectedBaseCommit`；计划版本/目标分支/基线变化、撤回、换组长、停用、结束即失效 → `pending_landing + authorization_stale`；未授权 → `pending_landing + authorization_missing`。撤权/停用/结束/换组长由 `invalidateGroupAuthorization` 写入 `authorization_stale` 标记并清空 `authorization_json`；校验时 `authorization_stale` 标记优先于缺失判断，避免后续 tick 退化为 `authorization_missing`，重新授权后清空标记并从 `authVersion+1` 继续。
- `land` 工单固定 argv：`git merge --ff-only --no-overwrite-ignore <candidateCommit>`，不接受模型参数；`coord_landings (group_id, plan_version, candidate_id)` 唯一保证至多一次落地；工单幂等键 `integration:land:<planId>:<version>:<candidateId>`，`kind=land`、`recipeId=builtin:land`、`resourcePool=heavy`，并绑定计划/候选/执行键/门禁版本。`params_json` 记录 `planId/planVersion/candidateId/commit/targetBranch/expectedBaseCommit` 与可选的落地后复核步骤（stepIndex 从 1 起）。
- 落地前置条件（事务校验）：授权有效、计划为当前最新 verified 候选且未失效、目标基线未变、目标工作树清洁（`status --porcelain --untracked-files=no` 为空）、无人占写（`.git/index.lock`/`HEAD.lock`）、保护同名未跟踪与被忽略文件；不满足按 `dirty_worktree` / `untracked_conflict` / `ignored_conflict` / `target_busy` / `not_git` / `target_branch_missing` / `isolation_unavailable` / `commit_missing` 停在 `blocked`，`baseline_changed`/`gate_changed` 停在 `blocked`（对应失败类型），`non_fast_forward` 停在 `pending_landing`；目标引用不变、草稿保留。执行步骤前还需由 `prepareLandingExecution` 复核计划/授权/候选与目标状态，stepIndex>0 时要求目标 HEAD 已等于候选提交。
- 回读与对账：落地后读取目标分支实际 `HEAD` 记录 `before_commit/after_commit`；落地前后执行器崩溃/失联先对账（读目标分支是否等于候选提交）再决定 `landed` 或 `outcome_unknown`（顶层 `CoordinationErrorCode` 追加 `outcome_unknown`；计划 `blocked + outcome_unknown + failureKind=unknown`，落地记录 `needs_review + blockedReason=outcome_unknown + resultCode=landing_unknown`），不靠超时重放。回执成功但 HEAD 非候选同样按 `outcome_unknown`；非终态工单且 HEAD 已是候选时按实际结果收口（配置了复核步骤或 `landing_recheck_failed` 记 `landed_recheck_failed`，否则记 `landed`）。
- 落地后复核：检查配置 `checks[].postMerge === true`（默认 false，旧配置哈希不变）的门禁在目标工作树（`resolveCwdInsideLeaderWorkspace(repoRoot, check.cwd)`）完成才报成功；复核步骤失败/超时/启动失败/解析器不支持 → 工单 `landing_recheck_failed`，计划与落地均记 `landed_recheck_failed`（「已合入，复核失败」），不自动回滚，目标 HEAD 保持候选。
- 结果码追加：`merge_conflict`、`merge_failed`、`commit_missing`、`baseline_changed`、`gate_changed`、`landing_blocked`、`landing_unknown`、`landing_recheck_failed`、`rework_limit_reached`。
- 暂停语义：暂停期间不得启动 merge/land 新工单；在途 land 不取消但不启动下一步（合入动作本身不可中断，回执与回读完成收尾）；对账绕过暂停早退。
- 人类决策：`accept_recommendation` 仅在 `merge_conflict` 且受管副本冲突已解决时复核提交、把冲突输入置 `merged` 并回到 `merging`；`request_rework` 复用 `delegate(kind=followup, requirement.kind=code)` 向责任成员（冲突输入或唯一/待返修输入）派发返修；`cancelIntegration` 取消非终态关联工单、使最新候选失效并把计划/落地置 `cancelled`，已落地或落地执行中拒绝取消。

### 3.8 D4｜投影、界面与全链路验收

- 快照 `CoordinationRoundtableSnapshot` 追加可选 `integration`（`coordinationIntegrationPublicSchema`，取组最新集成计划及其输入、最新候选、最新落地记录；无计划时缺省省略，旧 Host 不返回本字段）。能力 `integrationAvailable` 已有（旧 Host 缺省 false）。
- UI 契约（`packages/ui/src/roundtable/contract.ts`）：追加集成公开类型别名、`RoundtableIntegrationControlService` 与 `getRoundtableIntegrationControlService`（要求 5 个集成方法存在，否则返回 null）；`RoundtableCapabilityView` 追加 `integrationAvailable`，取值 `Boolean(capabilities?.integrationAvailable)`。
- UI 派生视图（`integrationPure.ts`）：`resolveRoundtableIntegrationView(integration)` 缺省返回 null；计划/候选/输入/落地状态与领域原因全部映射 i18n key 与色调（neutral/progress/warning/success/danger），未知状态/原因回退通用 key，不暴露内部 code；`resolveRoundtableIntegrationActions` 给出授权/撤权/决策/取消可用性：授权仅 `pending_landing + landing.status=pending_authorization` 且同时具备 `candidate.baseCommit` 与 `landing.targetBranch` 时可用；撤权仅存在有效授权且未进入 `landing`/终态时可用；冲突决策仅 `merge_conflict` 时可用；取消在 `landed`/`landed_recheck_failed`/`cancelled`/`landing` 之外可用。
- 集成面板（`RoundtableIntegrationPanel.tsx`）：区块标题「集成与落地」，展示计划版本/状态/原因、输入列表（成员简称、提交短哈希、输入状态）、候选（状态、候选提交短哈希、冲突文件列表、返修次数）、落地（状态、目标分支、before→after 短哈希、授权版本/基线短哈希、尝试次数、阻断原因与结果说明）。无集成计划且能力可用时显示一行空位提示；旧 Host（`integrationAvailable` 缺省）只读展示已有 `integration`、无则隐藏整块。按钮仅在 `canManage` 且 Host 支持写接口时显示；点击打开弹窗。
- 弹窗（`RoundtableIntegrationDialogs.tsx`）：授权落地确认（展示目标分支、基线与计划版本，提交时绑定 `planId/planVersion/targetBranch/expectedBaseCommit`）、撤回授权确认、冲突决策（接受建议 / 要求返修并填写必填说明 / 取消集成）、取消集成确认。写操作复用 `runRoundtableOperation` 幂等（同一提交重试复用 operationId），错误走 `errorIds` 映射，成功后 `requestRoundtableRefresh(workspaceKey)`。
- 详情面板（`RoundtableDetailsPane.tsx`）：在「执行与验收」「工单进度」之后挂载集成区块；展示条件为快照存在 `integration` 或（`capability.integrationAvailable` 且桌为 active 的 delegated 桌），结束/只读桌仍能查看历史。
- 文案：`roundtable.integration.*`（标题/空位/状态/输入状态/候选状态/原因/按钮/弹窗），`roundtable.landing.*`（落地状态/字段/结果），10 locale 全部非空（zh-CN 中文，其余英文占位）；错误映射在 `errorIds.ts` 补充 `outcome_unknown` 与已知领域结果码，不暴露内部 code。
- 验收：RT13–RT16 单测（服务端 D0–D3 回归 + UI 新 `roundtable-d.test.ts` 覆盖缺省隐藏、状态/原因映射与未知回退、动作可用性、操作透传与错误、10 locale 非空、快照投影）；真实环境验证（候选发布包、独立 server-root/端口/测试仓库，至少三分支闭环）；旧实例升级、结束圆桌、关闭能力回归；按蓝图 §7 登记用例目录与覆盖矩阵。

## 4. 所有权与不变式

- **唯一事实源**：集成计划/输入/候选/落地/授权全部落 `tasks-index.sqlite`（迁移 0017），唯一写者 `repo/integration.ts` 事务；Git 提交与目标分支以实际仓库回读为准。
- **Host 唯一执行边界**：组长命令与工单都只经 Host 的隔离端口执行；CLI 不存第二套隔离实现。
- **旧结论不复用**：基线/门禁/输入任一变化即 `stale/invalidated`；新计划版本不继承旧 `verified`；已验证结论绑定唯一执行键。
- **至多一次落地**：`coord_landings (group_id, plan_version, candidate_id)` 唯一；落地前后崩溃都先对账；不靠超时推进状态。
- **授权只归人类**：授权绑定 `planVersion + targetBranch + expectedBaseCommit`，变化或撤权即失效；模型无授权入口。
- **不破坏用户现场**：只允许快进合入；不推送、不强推、不 reset、不搬走未跟踪/被忽略文件。
- **撤权优先**：暂停阻止新步骤（在途允许收尾）；结束/停用/换组长/移出成员取消未开始工单并中止在途步骤；暂停期间不启动 merge/land 新工单。
- **人工轮不变**：D 新增能力不改变普通会话与人工轮；成员写入边界按 C 契约，只读委派轮隐藏不可用工具（H1）。

## 5. 失败语义

| 场景                               | 结果                                                                                                            |
| ---------------------------------- | --------------------------------------------------------------------------------------------------------------- |
| 旧 Host 无 `leaderCommandViaHost`  | CLI 隐藏/拒绝组长 Bash（fail-closed），不回落本地无隔离执行                                                     |
| bridge resolve 失联/快照过期       | `executionAvailable/leaderCommandViaHost` 立即回落 false，下一次成功解析恢复；只读根仍按缓存                    |
| 组长命令资源忙                     | `conflict`「设备资源池忙碌，请稍后重试」，不排队等待（由模型稍后重试或改用工单排队）                            |
| 组长命令 `processTreeExited=false` | 返回 `processTreeExited=false`；Host 保留租约待 TTL 回收并清理临时目录                                          |
| 工单 `processTreeExited=false`     | 落 `run_token`，保持租约与心跳；tick `reconcile=exited` 后正常结算；取消先复查一次；无法确认保持原取消/TTL 收口 |
| 暂停期间工单                       | 新工单/新步骤不启动；在途步骤允许收尾；merge/land 不在暂停期间启动                                              |
| 输入提交缺失                       | `blocked + commit_missing`，不猜分支、不回退旧提交                                                              |
| 试合冲突                           | `merge_conflict` + `conflictPaths`，保留冲突现场；业务互斥等人类决策                                            |
| 基线/门禁/输入变化                 | `stale`，旧候选与验证结论失效，禁止用于落地                                                                     |
| 可归因代码失败                     | `rework_pending`，只派责任成员；重复无新线索达上限 `blocked + rework_limit_reached`                             |
| 授权缺失/过期                      | `pending_landing + authorization_missing / authorization_stale`，不自动合入                                     |
| 目标工作树脏/同名未跟踪/同名被忽略 | `blocked + dirty_worktree / untracked_conflict / ignored_conflict`，目标引用不变、草稿原样保留                  |
| 无法快进或仓库规则不允许           | `pending_landing + non_fast_forward`，不强推/reset                                                              |
| 落地前后执行器退出                 | 先对账；读目标分支实际提交，等于候选记 `landed`，否则 `outcome_unknown`/待核实；至多一次落地                    |
| 落地后复核失败                     | `landed_recheck_failed`，「已合入，复核失败」，不自动回滚                                                       |

## 6. 迁移边界

- D0 新增 `0016_session_coordination_roundtable_d`（仅 `coord_work_order_runs.run_token`），`PRAGMA table_info` 判存在后 ALTER，幂等；存量数据不动。
- D1 新增 `0017_session_coordination_roundtable_d_integration`（集成四表 + 工单绑定列 + 门禁批准来源列），幂等；存量组不预置计划。
- 保留 0012–0015；旧 Host 缺 D 字段时 CLI/UI 按 false/隐藏处理；圆桌默认常开，`ZCODE_COORDINATION_ENABLED=0|false` 仅作紧急制动。

## 7. 验收映射（RT13–RT16 + D0 回归）

- **D0 回归（补强 RT10–RT12）**：隔离可用时组长 Bash 经 Host 桥执行且申请/释放 `heavy`（fake 端口验证 argv/cwd/allowedRoots 仅副本+本次临时目录/denyNetwork/前台）；`run_in_background`/`dangerouslyDisableSandbox` 被拒；旧 Host 缺 `leaderCommandViaHost` 时 Bash 拒绝/隐藏而 Write/Edit/ApplyPatch 仍受副本护栏约束；resolve 失败/过期后执行能力回落 false；工单延迟退出经 `reconcile=exited` 结算并释放租约、`still_running` 保持、取消先复查；暂停期间在途步骤收尾、下一步不启动；`refreshLeaderWorkspace` 按固定基线重建且失败不写半成品；成员只读委派轮隐藏写/执行工具；`repo/execution.ts` 拆分后架构检查无 `max-file-lines` 违规。
- **RT13**：三条测试分支重演，先让一处断言失败，再由对应成员提交修复；只有责任成员收到返修，旧批不再显示有效通过；新候选只完成一次有效收口；核对提交图、工单与实际目标。
- **RT14**：分别制造冲突、目标前移、脏文件、被忽略草稿与候选新增文件同名、未授权合入；受阻时目标引用不变，草稿内容原样保留，无推送；核对文件内容、分支与操作审计。
- **RT15**：执行器在落地前或落地后回执前退出，旧租约结果迟到；先对账，最终至多一次落地；状态不明保持待核实；核对进程、执行键、Git 记录与租约版本。
- **RT16**：从含旧队列和未结请求的 P1 实例升级，结束圆桌，再关闭能力；不续跑旧单，不丢历史和原会话；核对数据库、CLI 队列与持续运行的非圆桌任务。

## 8. 冻结契约（命名与字段清单）

### 8.1 D0 Shared / 协议

- `coordinationProtocol` 18 entry（13 工具 + 5 桥，add `bridgeRunLeaderCommand`）；`CoordinationBridgeAction` 追加 `"bridgeRunLeaderCommand"`。
- `zcodeProtocolMethods` 追加 `sessionCoordBridgeRunLeaderCommand`。
- Schema：`coordBridgeRunLeaderCommandInputSchema`、`coordBridgeRunLeaderCommandResultSchema`（见 §3.1）。
- `CoordBridgeResolveOutput.execution.leaderCommandViaHost?: boolean`；`LeaderStateCache.leaderCommandViaHost?: boolean`；`CoordinationBridgeClient.runLeaderCommand(input, { signal? })`。
- 端口：`CoordinationIsolationRunResult.runToken?: string`；`CoordinationIsolationReconcileResult`；`CoordinationExecutionIsolationPort.reconcile?`；`CoordinationResourceAdmissionPort.probe(input?: { groupId?: string })`。

### 8.2 D0 Host

- 新文件：`leader-command.ts`（`createLeaderCommandRunner`）、`capabilities.ts`（统一能力计算）、`work-order-step-settlement.ts`（步骤结算抽取）、`repo/execution-work-orders.ts`（工单/步骤/租约仓储拆分）；迁移 `coordination-schema-v16.ts` + `migrations.ts` 登记 `0016_session_coordination_roundtable_d`。
- 改：`execution-isolation.ts`（runToken/reconcile）、`work-order-runtime.ts`（run_token、reconcile 复查、独立临时目录、结算抽取）、`work-order-engine.ts`（能力口径、getBridgeExecution 返回 `leaderCommandViaHost`）、`leader-workspace.ts`（`refreshLeaderWorkspace`）、`resource-admission.ts`（probe groupId）、`human-work-orders.ts`（能力口径、批准审计补 groupId）、`tool-service.ts`（桥 handler 接入 `runLeaderCommand`）、`reverseRpc.ts`（分发新桥 action，传入 AbortSignal）、`contract.ts`/`contracts` 类型、`node.ts`（装配 leader command runner）、`index.ts`（导出）。
- 新增类型：`CoordinationWorkOrderRunRow.runToken`、`CoordinationCheckConfigRow`（D1 追加来源列）。
- 测试：`packages/services/test/coordination-roundtable-c.test.ts` 扩充（或新增 `coordination-roundtable-d0.test.ts` 并登记 `scripts/engineering-test-files.json`）。

### 8.3 D0 CLI

- `bootstrap/src/session-coordination/index.ts`：`stateCache.leaderCommandViaHost`（初始 false、applySuccess 整体改写、resolve 失败/过期 fail-closed 回落执行能力）；`bridge.runLeaderCommand` 调 `coordinationProtocol.bridgeRunLeaderCommand`（超时按 `timeoutMs + 30s`，透传 signal）。
- `core/src/tool/handlers/bash.ts`：受管副本路径改走桥执行；拒绝后台/关沙箱；argv 构造与超时钳制；输出转换。
- `core/src/tool/coordination/leader-policy.ts`：`LeaderToolExecutionPolicy.leaderCommandViaHost`；Bash 握手与输入拒绝；Write/Edit/ApplyPatch 规则不变。
- `core/src/hooks/session-coordination.ts`：`leaderExecutionPolicy` 透传 `leaderCommandViaHost`。
- `core/src/runtime/methods/turn-tool-visibility.ts`：Bash 受握手控制；成员只读委派轮按 `isAllowedInReadOnlyCoordinationDelegation` 隐藏工具（需要 loopState 携带 `coordinationDelegationTurn` 与 stateCache 身份）。
- 测试：core `coordination-leader-guard.test.ts` / `coordination-execution-handlers.test.ts`、bootstrap `coordination-bridge.test.ts`。

### 8.4 D1–D4 契约（沿用 d-research §5，按本文件 §2.1 拍板冻结）

- D1：`coord_integration_plans`、`coord_integration_inputs`、`coord_candidates`、`coord_landings`、工单绑定列、门禁来源列；`CoordGetIntegration`、`CoordResolveIntegrationConflict`；`getIntegration`、`resolveIntegrationConflict` 协议 entry；执行键公式。
- D2：`failure_kind`、`rework_delegation_id`、`rework_attempt`；策略 `maxReworkAttempts=2`、`maxIntegrationInputs=20`。
- D3：人类接口 `getIntegrationStatus/authorizeLanding/revokeLandingAuthorization/submitIntegrationDecision/cancelIntegration`；顶层错误码 `outcome_unknown`；结果码扩展；`coord_landings` 唯一约束；检查配置 `checks[].postMerge`（默认 false）。
- D4：快照 `integration`、能力 `integrationAvailable`、UI 文件与 10 locale。

## 9. 与 C 规格的同步

1. C 规格 §4「撤权优先」中「组暂停…运行中步骤按取消收口」改为与 §3.5 一致：暂停只阻止新步骤、在途步骤允许收尾；结束/停用/换组长/移出成员时运行中步骤按取消收口。
2. C 规格 §9 Errata 第 1 条（组长 Bash 隔离边界暂缓）由 D0 清账：本文件 §3.2 为正式通道。
3. G7 决定（保持 `workspace_key` 级批准 + 来源审计 + 候选固定门禁版本）在 D0 审计与 D1 迁移落地。
