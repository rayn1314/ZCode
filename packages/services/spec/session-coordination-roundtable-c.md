# 圆桌工作台 C 阶段｜下场干活与统一排队（实施规格）

> 本文件是 [跨会话统筹蓝图](./session-coordination-roundtable.md) 第 6 节 C 阶段的可执行契约，承接 [B 阶段规格](./session-coordination-roundtable-b.md)。
> 主责 `packages/services/src/session-coordination`；涉及 `packages/shared`、`packages/ui`、`apps/zcode-cli`（`core` / `bootstrap`）。
> 行为覆盖 C 阶段（RT10–RT12）：统筹在受管独立副本中用 Bash / 编辑工具；成员圆桌委派轮具备写入边界；重任务统一排队（资源租约、步骤记录、退出码与日志证据）；项目检查（门禁）受保护配置与独立复核。**不包含** D 阶段：多分支集成批次、自动返修、按授权合入与落地复核。

## 1. 背景与问题

B 阶段（RT06–RT09）已落地自主建员、委派、依赖推进、暂停/恢复、精确停止、接管与换人。对照蓝图 C 阶段存在硬缺口：

1. **统筹不能下场干活**：CLI 组长护栏零 Bash、非只读白名单一律拒；没有受管副本，模型也不知道能在哪写。
2. **没有隔离执行端口**：没有任何执行边界可注入，也没有能力探测与降级；平台不具备隔离时无法明确告知「只能协调，不能自动执行命令」。
3. **没有资源租约与统一排队**：`coord_resources`、`coord_work_orders`、`coord_work_order_runs` 只有 P1 只读查询，没有写入、申请、释放、步骤执行与退出码/日志记录。
4. **没有项目检查（门禁）**：`coord_recipes` 只有 Repo 读写与参数校验，没有受保护配置、门禁版本、独立复核与「缺少验收规则」语义；模型也没有请求正式检查的入口。
5. **成员委派轮没有写入边界**：成员会话在收到圆桌委派后仍是普通可写会话，无法区分「人工轮」与「圆桌委派轮」，不能隔离写入时也没有降级为只读工作。

## 2. 设计决策

- **能力驱动、默认降级**：Host 是执行能力的唯一权威。隔离端口（`CoordinationExecutionIsolationPort`）未注入或探测不可用时，`executionAvailable=false`，统筹维持 A/B 能力（只读 + 协调），CLI 护栏维持拒绝 Bash/写工具，UI 明确提示降级；不提供失效按钮。
- **受管副本不交给模型填路径**：每桌一个独立仓库副本（独立 `git clone --no-hardlinks` 到受管根目录，不使用共享元数据的 worktree），路径由 Host 解析并落库（迁移 0015 `coord_leader_workspaces`）；`bridgeResolve` 只向组长下发受管副本真实路径，模型不能指定或越界。
- **隔离执行端口**：`probe()` + `run()` 两个方法。`run` 只接收 argv 数组（不经 shell）、cwd、允许读写的目录根、超时、取消信号与禁网标志；端口保证 resolve 前整棵进程树已结束。平台实现：Linux 探测 `bwrap`、macOS 探测 `sandbox-exec`，Windows 与探测失败明确返回不可用；装配方可注入自定义端口覆盖。测试注入 fake 端口覆盖可用/不可用/延迟退出/预算拒绝。
- **资源租约与统一排队**：复用 `coord_resources` 作为租约槽位（`resource_key = "<pool>:<slot>"`，池容量由策略给出，默认 `heavy: 1`），带 `fencing_token`、心跳与过期回收；`coord_work_orders` 是重任务唯一载体（`kind: command | check`），`coord_work_order_runs` 记录每个步骤的 argv、cwd、退出码、日志路径、状态与时间。**每个步骤单独申请资源、单独释放，不跨步骤持额**；步骤之间释放后再申请下一步。
- **失败分类不盲重试**：退出码 0 → 成功；资源准入拒绝或带明确拒绝原因的 exit 78 → `waiting_resource`（确认尚未执行才等待可用信号重新准入）；exit 78 无原因 → `needs_review`（原因待查，不重试）；其它非 0 → 正式检查 `failed`（可归因失败）、自由命令 `failed`；超时/取消/spawn 失败/结果解析缺失 → `needs_review` 或 `failed` 按明确分类，**缺失、跳过或未知绝不结算为通过**。自由命令成功仅供排障，不产生「验证通过」结论。
- **项目检查受保护配置 + 独立复核**：项目根 `.zcode/roundtable-checks.json`（严格 schema，argv 数组、相对 cwd 不含 `..`、最多 20 步、超时上限）是唯一检查来源；按 `workspaceKey` 计算 `config_version = sha256(canonical JSON)`。只有人类通过 `approveCheckConfig` 批准当前版本后才导入执行（`coord_check_configs` 按 `workspace_key` 存已批准版本）；未配置 → `configured=false`（显示「缺少验收规则」），版本变化未批准 → `pendingApproval=true` 且正式检查工单被拒。统筹没有任何写配置的接口，`kind=check` 工单只引用已批准配置中的 `checkId`，不接受模型传 argv。
- **组长护栏放开条件**：仅当 `stateCache.executionAvailable === true` 且拿到 `leaderWorkspacePath` 时，组长会话允许 `Bash`、`Write`、`Edit`、`ApplyPatch`；所有路径必须落在受管副本内且非敏感路径；Bash 的 cwd 由 Host 下发的受管副本覆盖（`ToolExecutionContext.coordinationExecutionRoot`），不由模型指定；**Errata**：C 阶段未在 CLI 注入隔离端口（见 §9），组长 Bash 仅在受管副本 cwd 下直接执行，隔离执行边界由 D0 补契约通道后清账。advisory 组、隔离不可用、越界、敏感路径仍拒绝。
- **权限模式不绕过**：组长护栏与权限系统同时生效。Plan 下仍拒写/拒命令；guarded 保留危险命令单次确认；yolo 也受角色护栏、受管副本与隔离边界约束；高权限成员不能调用组长工具或代批。
- **成员圆桌委派轮写入边界**：`bridgeResolve` 对成员返回 `memberExecution: "read_only" | "isolated"`（隔离不可用为 `read_only`，非成员不下发）。只有「本轮来源为协调委派（`clientId = session-coordination`）」的轮次受此边界约束：`read_only` 时写/命令类工具被拒并提示由人工在原会话执行；人工轮与已在运行的人工命令不受影响。Host 侧对明确声明 `requirement.kind = "code"` 的委派在隔离不可用时返回 `unavailable`（不降级为普通输入）。

### 机制清单与不做清单

| 机制                                          | 来源                                      | 说明                                                                                               |
| --------------------------------------------- | ----------------------------------------- | -------------------------------------------------------------------------------------------------- |
| 迁移 `0015_session_coordination_roundtable_c` | 需求（蓝图 C 阶段）                       | `coord_leader_workspaces`、`coord_check_configs`、`coord_work_orders`/`coord_work_order_runs` 补列 |
| `CoordinationExecutionIsolationPort`          | 需求（蓝图 §3「真正的 Bash 与正式检查」） | 能力探测 + 隔离运行；默认平台探测，测试注入 fake                                                   |
| 资源租约 + 工单执行器                         | 需求（蓝图 §5 第 3、4 条、RT11）          | 复用 `coord_resources`/`coord_work_orders`/`coord_work_order_runs`                                 |
| 检查配置复核                                  | 需求（蓝图 §3、RT12）                     | 受保护配置 + 版本指纹 + 人类批准                                                                   |
| `CoordRequestWorkOrder` / `CoordGetWorkOrder` | 需求（蓝图 C 阶段、RT11/RT12）            | 组长请求重任务与查看步骤证据                                                                       |
| 组长护栏能力驱动                              | 需求（蓝图 §3、RT10）                     | 能力协商 + 受管副本内写 + 执行 cwd 覆盖                                                            |
| 成员委派轮只读边界                            | 需求（蓝图 §3「成员的自主委派」、RT10）   | 仅协调委派轮生效，不改写人工轮                                                                     |

明确不做（C 阶段外）：D 阶段多分支集成计划/试合/返修/按授权合入与落地复核；代码级敏感文件变更保护与测试保护规则复核（仅做检查配置版本复核）；资源池的跨设备分布式调度（仅本机端口 + 可注入实现）；成员之间互相转派；通用工作流 DAG；自动重试失败工单；物理删除。

## 3. 行为

### 3.1 数据与公开契约（迁移 `0015_session_coordination_roundtable_c`）

- 新表 `coord_leader_workspaces`：`group_id TEXT PRIMARY KEY`、`workspace_key TEXT NOT NULL`、`workspace_path TEXT NOT NULL`、`repo_root TEXT NOT NULL`、`leader_workspace_path TEXT NOT NULL`、`base_commit TEXT`、`status TEXT NOT NULL DEFAULT 'ready'`（`ready|missing`）、`created_at`、`updated_at`。
- 新表 `coord_check_configs`：`workspace_key TEXT PRIMARY KEY`、`config_path TEXT NOT NULL`、`config_version TEXT NOT NULL`、`config_json TEXT NOT NULL`、`approved_by TEXT NOT NULL DEFAULT 'human'`、`approved_at INTEGER NOT NULL`。
- `coord_work_orders` 追加（`PRAGMA table_info` 判存在后 ALTER）：`requested_by_session_id TEXT`、`resource_pool TEXT`、`waiting_reason TEXT`、`attempt_count INTEGER NOT NULL DEFAULT 0`、`log_root TEXT`。
- `coord_work_order_runs` 追加：`pool_slot TEXT`、`fencing_token INTEGER`、`log_bytes INTEGER`、`result_code TEXT`。
- 公开投影：`CoordinationCapabilities` 追加可选 `executionAvailable`、`workOrdersAvailable`、`checkConfigAvailable`、`leaderWorkspaceAvailable`（旧 Host 缺省按 false）。
- `CoordinationRoundtableSnapshot` 追加 `execution`（`{ available, isolationKind?, degradationReasons[], leaderWorkspaceAvailable, checkConfig: { configured, valid, currentVersion?, approvedVersion?, approved, pendingApproval } }`）与 `workOrders`（最近 10 条工单 + 步骤证据）。
- `getCapabilities` 恒返回 `advisoryOnly: false`、`delegationAvailable: true`，并按探测结果填 C 字段。
- 策略追加（只能收紧）：`resourcePools: { heavy: number }`（默认 1，范围 1..4）、`maxWorkOrderSteps`（默认 20）、`workOrderStepTimeoutMs`（默认 30 分钟，上限 2 小时）。

### 3.2 能力探测与降级

- `node.ts` 装配 `executionIsolation`（默认 `createPlatformIsolationPort()`，可被选项覆盖）、`resourceAdmission`（默认 `createLocalResourceAdmissionPort(policy)`）、`leaderWorkspaceRoot`（默认 `<dataDir>/coordination/leader-workspaces`）、`workOrderLogRoot`（默认 `<dataDir>/coordination/work-orders`）。
- 探测结果按需缓存（默认 30s）：`probe()` 返回 `{ available, kind?, reason? }`。
- 能力组合：
  - `executionAvailable = probe.available && groupMode === "delegated"`（advisory 组恒 false）；
  - `leaderWorkspaceAvailable = executionAvailable`（副本只在执行可用时创建）；
  - `workOrdersAvailable = executionAvailable`（工单执行依赖隔离端口）；
  - `checkConfigAvailable = true`（读取与复核不依赖隔离；能否执行仍看 `executionAvailable`）。
- 快照投影 `getExecutionStatus`：`available = probe.available && groupMode === "delegated" && 受管副本记录非 missing`；`leaderWorkspaceAvailable = available`。仅因受管副本记录 `missing` 降级时，`degradationReasons` 只报 `no_leader_workspace`（不同时报 `isolation_unavailable`），使 UI 的「统筹工作副本尚未就绪」提示在真实 Host 输出下可达；此时 `bridgeResolve` / 请求工单仍会在下次需要时重建副本，能力探测 `isExecutionAvailable` 不把副本缺失当作隔离不可用。
- `bridgeResolve` 结果追加 `execution: { available, isolationKind?, leaderWorkspacePath?, checkConfigReady?, workOrderAvailable? }`（仅组长且可用时下发路径）；成员追加 `memberExecution`（见 3.10）。

### 3.3 统筹受管副本

- 首次需要时（组长请求工单、或 `bridgeResolve` 且组为 delegated + 执行可用）由 Host 在 `leaderWorkspaceRoot/<groupHash>/repo` 创建独立仓库副本：校验项目是 Git 仓库 → `git clone --no-hardlinks <workspacePath> <dest>`（失败则 `unavailable`，不创建半成品，残留目录清理）→ 检出源仓库当前 `HEAD` 提交（`base_commit`）→ 写 `coord_leader_workspaces`（幂等，已有记录且目录存在直接复用）。
- 路径只由 Host 解析与落库；模型不能传路径。副本目录缺失时记录置 `missing` 并在下次需要时重建（不删除原记录历史）。
- 结束/停用组不物理删除副本（蓝图：上述操作均不调用物理删除），仅停止后续写入；副本清理不在 C 阶段。

### 3.4 隔离执行端口

- 类型（`@zcode/shared` 的 coordination 契约）：
  - `CoordinationIsolationProbe = { available: boolean; kind?: string; reason?: string }`
  - `CoordinationIsolationRunInput = { argv: string[]; cwd: string; env?: Record<string,string>; allowedRoots: string[]; denyNetwork: boolean; timeoutMs: number; signal?: AbortSignal }`
  - `CoordinationIsolationRunResult = { status: "exited" | "timed_out" | "cancelled" | "spawn_failed"; exitCode: number | null; signal?: string | null; stdout: string; stderr: string; processTreeExited: boolean; startedAt: number; finishedAt: number }`
  - `CoordinationExecutionIsolationPort = { probe(): Promise<CoordinationIsolationProbe>; run(input): Promise<CoordinationIsolationRunResult> }`
- 默认平台实现 `createPlatformIsolationPort()`：
  - Linux：探测 `bwrap` 可执行；可用则用 `bwrap` 挂载只读根 + 仅 `allowedRoots` 可写 + `--unshare-net` + `--unshare-pid` + `--die-with-parent` + `--chdir <cwd>` 执行 argv；探测失败返回 `{ available: false, reason: "bwrap_unavailable" }`；
  - macOS：探测 `sandbox-exec`；用 profile 允许默认执行、拒绝网络、仅 `allowedRoots` 可写；探测失败返回 `{ available: false, reason: "sandbox_exec_unavailable" }`；
  - Windows（无平台隔离实现）或其它不支持的平台：`probe()` 返回 `{ available: false, reason: "no_platform_isolation" }`。
  - 端口实现必须等待子进程及其整棵进程树结束（超时/取消时先终止进程树再 resolve），输出有上限截断（默认 1MB）。
  - 正常退出路径同样要确认进程树已结束：POSIX 平台根进程退出后探测进程组是否仍存活（跨平台可探测的 `process.kill(-pid, 0)`，`EPERM` 视为存活）；仍存活时先做归属校验：**任一成员的创建时间窗口右端不晚于子进程退出时间（明确早于退出）即判 `owned`**；**只有全部成员都明确晚于退出（含容差）且无不可读/跨窗成员才判 `reused`**（不终止并视为原进程组已退出）；其余情况判 `unknown`（保守不终止并返回 `processTreeExited=false`）。成员为空时先复测进程组是否仍存活，已消失按组已退出处理。创建时间必须取真实创建时间的下界（Linux 先读墙钟再读 `/proc/uptime` 反推 boot，避免 createdAtMs 偏晚；`ps lstart` 固定 `LC_ALL=C` 解析）。归属明确属于本次执行才终止并复查，确认无残留才返回 `processTreeExited=true`，否则返回 `false`。macOS `sandbox-exec` 没有 PID namespace，不能仅凭根进程退出判成功；超时/取消分支在终止后同样等待 close 并走同一套进程组复查。
- 测试通过注入 fake 端口覆盖：立即退出、延迟退出（`processTreeExited=false` 直到外部信号）、超时、取消、exit 78、spawn 失败。

### 3.5 资源租约与统一排队

- 资源池容量来自策略 `resourcePools`（默认 `heavy: 1`）。`coord_resources` 行表示一个已占用槽位：`resource_key = "<pool>:<slotIndex>"`，字段写 `owner_token`（执行器实例）、`work_order_id`、`group_id`、`fencing_token`（每次获取 +1）、`acquired_at`、`heartbeat_at`。
- 获取（事务内）：先清理 `heartbeat_at` 超过 TTL（默认 60s）的过期行（对应工单若仍 `running` 由 tick 标 `needs_review`，不自动重跑）；再找 `<pool>` 下第一个空闲槽位；无空闲 → 返回 `rejected { reason: "budget_exhausted", retryable: true }`；成功 → 写入槽位并递增 `fencing_token`，返回 `{ slot, fencingToken }`。
- 释放：按 `resource_key + fencing_token` 条件删除，旧租约不能删除新租约。心跳：执行中每 15s 由执行器更新 `heartbeat_at`（带 fencing 校验）。
- 资源准入端口 `CoordinationResourceAdmissionPort`：`probe()` 返回 `{ available, pools }`；`acquire({ pool, ownerToken, workOrderId, groupId, timeoutMs })` 返回 `granted { slot, fencingToken } | rejected { reason, retryable }`。默认 `createLocalResourceAdmissionPort()` 直接使用上述 `coord_resources` 事务；装配方可注入自定义实现（例如外部 lane 管理器，exit 78 语义由端口报告）。
- 排队：工单入队为 `queued`；执行器 tick（持组租约）按 `created_at` 升序推进；组暂停时不启动新工单、不推进下一步（已执行步骤可收尾）；`waiting_resource` 工单在资源可用信号（下一次 tick）时重新申请，不重复执行已成功步骤。

### 3.6 工单执行器与失败分类

- 工单字段：`work_order_id`（`wo-<uuid>`）、`group_id`、`kind`（`command|check`）、`title`、`recipe_id`（`command` 为内置 `builtin:command`；`check` 为 `check:<checkId>`）、`status`（`queued|waiting_resource|running|succeeded|failed|needs_review|cancelled`）、`idempotency_key`（唯一）、`params_json`（`command` 存 `argv`、`cwd`（相对副本根）、`timeoutMs`；`check` 存 `checkId`）、`requested_by_session_id`、`resource_pool`（默认 `heavy`）、`waiting_reason`、`attempt_count`、`log_root`、`result_json`、`created_at/started_at/finished_at`。
- 校验（入队事务）：组长身份（工具入口）或人类管理接口 → 组 active/enabled、非 advisory、未暂停 → `executionAvailable` 为真（否则 `unavailable`「当前环境未开启隔离执行，只能协调」）→ `command` 需 argv 非空数组（≤50 项，每项 ≤2000 字符，不经 shell）、cwd 必须解析在受管副本内；`check` 需 `checkId` 存在于已批准配置，且配置 `configured && approved`（否则 `conflict`「缺少验收规则」/「门禁配置待复核」），`check` 不接受 argv；`idempotency_key` 重复时返回原工单（同载荷重放），不同载荷 `conflict`。
- 执行（持组租约 tick）：
  1. 取 `queued` 或到期的 `waiting_resource` 工单，按 `created_at` 升序；
  2. 构造步骤列表：`command` 单步（argv、cwd=副本根/相对 cwd、timeoutMs）；`check` 为已批准配置中的步骤序列（每步独立）；
  3. 对当前步骤：申请资源 → 拒绝则工单 `waiting_resource`（`waiting_reason=budget_exhausted`），不执行、不写步骤失败；成功则写步骤 `running`、工单 `running`（首步写 `started_at`、`attempt_count+1`），调用隔离端口 `run({ argv, cwd, allowedRoots: [leaderWorkspacePath, tempRoot], denyNetwork: true, timeoutMs, signal })`；
  4. 端口返回后校验 `processTreeExited === true` 才释放租约；`processTreeExited !== true` 时不释放租约、不写步骤终态也不推进下一步，runtime 标记为未确认并由后续 tick 继续续心跳（端口没有事后复查接口，唯一正常收口入口是取消：`cancelWorkOrder` / 撤权 / 结束会将其收口为 `needs_review`、`waiting_reason=process_tree_not_exited` 并停止续租；执行器失联或租约过期回收按 `lease_expired` 收口），不会自动重试或结算为通过；释放后写步骤终态与退出码、日志文件（`<log_root>/<workOrderId>/<stepIndex>.log`，含 stdout/stderr 截断与元信息）、`result_code`、`summary_json`；运行中步骤的结算必须带本步骤租约的 `fencing_token`，仅当 run 仍为 `running` 且 `fencing_token` 匹配、工单仍处于 `queued|running|waiting_resource` 时才写入终态，`completeWorkOrderStep` 返回本次结算是否套用，被丢弃时 runtime 不得继续推进下一步；租约过期被回收标 `needs_review` 后，旧执行器的迟到结算整体丢弃，不得覆盖工单或步骤状态；回收按租约的 `pool_slot` + `fencing_token` 精确标记对应 running 步骤，不按 `work_order_id` 误标后续步骤；**不带 fencing 的结算**只用于不持有租约的收口（步骤间隙取消、环境不可用、恢复补写）：只能作用于 `pending`/`waiting_resource` 步骤，不得改写 `succeeded` 或已被回收的步骤状态；全部步骤已成功时直接补写工单成功终态、不做环境探测；环境失败收口取第一个非 `succeeded` 步骤；
  5. 退出码分类：
     - `0`：步骤 `succeeded`；
     - `78` 且端口/输出给出明确拒绝原因（`resource_rejected`）：步骤 `waiting_resource`，释放租约，工单 `waiting_resource`（`waiting_reason=resource_rejected`），下一次 tick 重新准入；已成功的前序步骤不重跑；
     - `78` 无原因：步骤 `needs_review`，工单 `needs_review`（`waiting_reason=exit_78_unknown`），**不重试**；
     - 其它非 0：步骤 `failed`（`result_code=exit_nonzero`），正式检查工单 `failed`（`result_code=check_failed`），自由命令 `failed`；
     - `timed_out` / `cancelled` / `spawn_failed` / 输出无法按 `resultParser` 解析（含未实现的 `luosheng-gate-runs`）：步骤 `needs_review` 或 `failed`（`spawn_failed` → `failed`），工单对应终态，不结算为通过。
  6. 所有步骤成功：`command` 工单 `succeeded`（`result_json.evidenceKind="diagnostic"`，不产生「验证通过」）；`check` 工单 `succeeded`（`result_json.evidenceKind="check_passed"`）。
- 取消：`cancelWorkOrder`（人类）或 `stopGroupWork` / 结束 / 暂停撤回：`queued`/`waiting_resource` → `cancelled`；`running` 步骤通过 abort signal 取消，端口返回后按 `cancelled` 收口（`needs_review` 若无法确认进程树已结束）。
- 重启恢复：Host 重启后，`running` 且租约已过期或步骤无终态的工单标 `needs_review`（不自动重跑）；`queued` 工单继续排队；`waiting_resource` 重新申请。

### 3.7 项目检查配置与复核

- 配置文件 `<workspacePath>/.zcode/roundtable-checks.json`：
  ```json
  {
    "version": 1,
    "checks": [
      {
        "id": "typecheck",
        "title": "类型检查",
        "argv": ["pnpm", "typecheck"],
        "cwd": ".",
        "timeoutMs": 600000
      }
    ]
  }
  ```
  严格校验：`checks` 1..20 项，`id` 唯一且 `^[a-zA-Z0-9_-]{1,64}$`，`argv` 非空数组（每项字符串，禁止 `\0`），`cwd` 为相对路径且不含 `..` 与绝对路径，`timeoutMs` 1..7_200_000；未知字段拒绝。读取失败/文件不存在 → `configured=false`；schema 非法 → `configured=true` 但 `invalid=true` 且不可执行（`pendingApproval` 不适用，正式检查返回 `conflict`「检查配置无效」）。
- `config_version = sha256(JSON.stringify(canonical(parsed)))`。
- 已批准版本按 `workspace_key` 存 `coord_check_configs`。`getCheckConfigStatus({ groupId })` 返回 `{ configured, valid, currentVersion?, approvedVersion?, approved, pendingApproval, checks: [{ id, title }] }`；`approveCheckConfig({ groupId, version, rationale? })` 仅人类接口：`version` 必须等于当前 `config_version`（否则 `conflict`「配置已变化，请刷新后重新复核」），写入/更新已批准记录并审计。
- 正式检查工单只读取已批准版本的 `config_json`（不是实时文件），保证「在受保护检查定义上运行」；配置变化后旧批准版本保留但 `pendingApproval=true`，新的正式检查被拒，直到重新批准。

### 3.8 组长工具与人类管理接口

- 共享协议 `coordinationProtocol` 扩为 17 entry（13 工具 + 4 桥）；`CoordinationControlMethods` 增加 `requestWorkOrder`、`getWorkOrder`；`zcodeProtocolMethods` 补 `sessionCoordRequestWorkOrder`、`sessionCoordGetWorkOrder`。
- 工具 `CoordRequestWorkOrder`：输入 `{ rationale, kind: "command"|"check", title, argv?, cwd?, checkId?, timeoutMs?, idempotencyKey? }`；返回 `{ workOrderId, status, kind, steps: [{ index, label, status }], waitingReason?, resultCode? }`。校验见 3.6；能力不可用 → `unavailable`；advisory/暂停/非组长 → `forbidden|conflict`。
- 工具 `CoordGetWorkOrder`：输入 `{ workOrderId? }`；返回本组最近工单与步骤证据（`runId, stepIndex, label, status, exitCode, resultCode, logPath?, startedAt, finishedAt, summary`），不返回完整 stdout。
- 人类管理接口 `ISessionCoordinationCommandService` 追加：`getCheckConfigStatus`、`approveCheckConfig`、`listWorkOrders({ groupId, limit? })`、`cancelWorkOrder({ groupId, workOrderId, rationale? })`。
- 投影 `getRoundtableSnapshot` 追加 `execution` 与 `workOrders`（见 3.1）。

### 3.9 CLI 组长护栏、工具可见性与执行边界

- `LeaderStateCache` 追加：`executionAvailable?: boolean`、`isolationKind?: string`、`leaderWorkspacePath?: string`、`leaderWorkspaceRealPath?: string`、`checkConfigReady?: boolean`、`workOrderAvailable?: boolean`、`memberExecution?: "read_only" | "isolated"`；`LeaderMemory` 追加 `leaderWorkspaceRealPath?: string`。只由成功的 `bridgeResolve` 整体改写（旧 Host 缺字段按不可用/复位）。
- `evaluateLeaderToolPolicy(toolName, toolInput, allowedRealRoots, cwd, advisoryOnly, execution?)`：
  - `execution = { available, leaderWorkspaceRealPath }`；`available && leaderWorkspaceRealPath` 时才进入下场分支；
  - `Bash`：放行（实际 cwd 由 runtime 覆盖为受管副本，见下）；不可用仍拒绝；
  - `Write`、`Edit`、`ApplyPatch`：放行，但目标路径（相对路径以受管副本为基准，绝对路径直接解析）必须落在 `leaderWorkspaceRealPath` 内且非敏感路径（`.git`、`.env*`、`provider_config.json`、`*.pem`、`*.key` 仍拒）；越界拒绝；
  - `Read`/`Grep`/`Glob`：维持现有只读根校验（受管副本内亦可读，受管副本加入允许根）；
  - `COORD_TOOL_NAMES`：不变；`advisoryOnly` 禁止派发类工具不变。
- 工具可见性（`turn-tool-visibility.ts`）：组长且 `executionAvailable !== true` 时把 `Bash`、`Write`、`Edit`、`ApplyPatch` 加入 disallowed（隐藏，避免模型看到不可用动作）；`executionAvailable === true` 时不隐藏。非组长会话不受影响。
- 执行边界：`ToolExecutionContext` 追加 `coordinationExecutionRoot?: string`；`turn.ts` 组装上下文时若 `runtime.coordinationLeaderStateCache?.isLeader === true && executionAvailable === true && leaderWorkspaceRealPath` 则注入。`Bash` handler 的 cwd 优先取 `coordinationExecutionRoot`；`Write`/`Edit`/`ApplyPatch` handler 在存在 `coordinationExecutionRoot` 时以它为相对路径基准并拒绝解析后越界路径（与护栏同源，纵深防御）。**Errata**：C 阶段未实现「CLI 装配处把隔离端口包装注入 `executionPort`」——隔离端口在 Host 进程、`shared` 契约明确其不走 RPC，C 阶段没有定义注入通道；实际组长 Bash 使用普通 `ExecutionPort`（仅 cwd 覆盖为受管副本），隔离边界暂缓，由 D0 补 `bridgeRunLeaderCommand` 契约通道后清账（见 §9 与 d-research G1）。
- 权限模式：Plan 仍拒写/命令（`mode.plan.nonReadOnly`）；guarded 保留危险命令单次确认；yolo 仍受组长护栏与受管副本约束。五种模式均有测试。

### 3.10 成员自主写入边界

- Host `bridgeResolve` 对非组长但属于某启用且 `status='active'` 组、且成员 `enabled=true` 的会话返回 `memberExecution`：仅当 `group.mode === "delegated"`、`member.state === "active"`、`member.controlMode === "auto"` 且 `execution.available === true` 时为 `isolated`，否则为 `read_only`；非成员或成员 `enabled=false` 不下发该字段。
- CLI `turn.ts` 在本轮输入来源为协调委派（`options.intent?.clientId === "session-coordination"`）时，给工具执行上下文标记 `coordinationDelegationTurn = true`。
- **成员边界只作用于成员身份（组长不适用）**：Host 给组长下发章程（`human-leader.ts`）、目标（`human-control.ts`）与成员知会（`delivery.ts`）同样使用 `clientId = "session-coordination"`，不能只凭来源 clientId 判定成员。工具执行入口的成员写入边界必须同时满足 `stateCache.isLeader !== true`；组长轮受组长护栏与受管副本边界约束（见 §3.9），即使 `memberExecution !== "isolated"` 也不得被成员只读边界拒绝 Bash/Write/Edit/ApplyPatch。
- **成员边界 fail-closed 与旧 Host 兼容**：CLI 启动时 `stateCache.memberExecution` 初始即为 `read_only`；每次成功 `bridgeResolve` 只有明确返回 `isolated` 才写 `isolated`，其余（`read_only`、缺字段、非成员）一律写 `read_only`。判定条件采用「非 `isolated` 即只读」：协调委派轮首次 resolve 失败、旧 Host 不带 `memberExecution`、响应异常或字段缺失时，写入/派生能力都会被拒绝，绝不因为字段未定义而放行；**resolve 快照过期或本轮 resolve 失败时也必须立即按非 `isolated` fail-closed（`read_only`），下一次成功解析再恢复**，不能沿用之前解析到的 `isolated`；人工轮（非协调委派来源）与已在运行的人工命令不受影响。
- 工具能力声明与判定：`ToolMetadata` 增加显式 `coordinationCapabilities: { readOnlyDelegation, spawnsExecutionSession, modifiesWorkspace }`，由每个内置工具在自己的真实 entry 元数据里声明；缺少该字段（MCP、插件、App 提供工具以及任何未来新注册但未声明的工具）视为能力不可判定。工具执行前（权限判定前、`call-runner` 统一入口）：若 `coordinationDelegationTurn === true` 且 `stateCache.memberExecution !== "isolated"`（含缺省/未定义），不是 `Coord*`（成员也不可用）且工具未显式声明 `readOnlyDelegation === true && spawnsExecutionSession === false && modifiesWorkspace === false` → 拒绝，稳定错误码 `coord.writeBoundary.readOnly`，文案「当前环境不能隔离写入，圆桌委派只允许只读工作；请在原会话由人工执行写入」。判定不读取工具自报的 `metadata.readOnly`（MCP/插件的 `readOnlyHint` 不可信，`SendMessage` / `Agent` / `Task` 即使 `readOnly: true` 也能唤醒或派生执行会话，必须在元数据声明为 `spawnsExecutionSession: true` 并在只读委派轮拒绝）。`TaskOutput` 的 handler 会 `markTaskNotified` 改写任务通知状态，保守声明 `readOnlyDelegation: false`、在只读委派轮拒绝。`AskUserQuestion` 保持现状允许在只读委派轮使用（需要人类澄清时允许打断人类，不修改工作区、不派生执行会话，声明 `readOnlyDelegation: true`）。
- Host `CoordDelegate`：`requirement.kind === "code"` 且执行隔离不可用时返回 `unavailable`「当前环境不能隔离写入，不能派发代码写入委派」；未声明 requirement 的委派行为不变。

### 3.11 UI 投影与降级提示

- 圆桌详情/状态区展示执行能力降级：`executionAvailable=false` → 「当前环境只能协调，不能自动执行命令」；`checkConfig.configured=false` → 「缺少验收规则」；`pendingApproval=true` → 「门禁配置待复核」+ 人类「批准此配置」按钮（调 `approveCheckConfig`）。
- 工单进度区展示：工单标题、状态（待排队/等待资源/执行中/已通过/失败/需核实/已取消）、步骤列表（状态、退出码、日志引用可复制路径）、等待原因；等待原因/结果码映射包含租约回收与失联类 `lease_expired`、`orphaned_run`、`process_tree_not_exited`、`revoked`；错误文案走 i18n，不暴露内部 code。
- 工单区默认只展示标题、类型、状态、等待/结果原因，步骤证据收在二级展开中；在途优先（执行中 > 等待资源 > 待排队），终态按创建时间从新到旧。自由命令成功只标「已完成 / 仅排障参考」，仅正式检查成功标「已通过」，避免把排障结果误读为验证通过；未知内部 code 一律回退通用文案。
- 新增文案 10 个 locale（zh-CN 中文，其余英文占位）；`roundtable.test.ts` 补投影与文案测试（C 阶段用例在 `roundtable-c.test.ts`，避免单文件超过 800 行上限）。

## 4. 所有权与不变式

- **唯一事实源**：受管副本、已批准门禁配置、工单、步骤、资源租约全部落 `tasks-index.sqlite`（迁移 0015），唯一写者是 `CoordinationRepo` 新模块（`repo/execution.ts`）事务；Host 是执行能力与授权的唯一权威。
- **资源租约**：`coord_resources` 一行一槽位；获取/释放/心跳全部带 `fencing_token` 条件；步骤结束（或取消）后必须释放；`processTreeExited !== true` 时不得释放。
- **不跨步骤持额**：步骤之间释放资源，下一步重新申请。
- **门禁保护**：模型没有修改检查配置的路径；`check` 工单只读已批准配置；未配置/未批准/配置无效/解析缺失一律不显示通过。
- **副本边界**：组长 Bash/Write/Edit/ApplyPatch 只作用于受管副本；不得直写项目主目录或成员活跃目录。
- **暂停与撤权分级**：暂停只阻止新工单与新步骤，在途步骤允许收尾（不取消）；结束、停用、换组长、移出成员时，已入队未开始的工单不再启动，运行中步骤按取消收口；旧组长的工单请求被拒。
- **人工轮不变**：成员写入边界只作用于协调委派轮；普通会话的权限、工具与人工命令不被改写。

## 5. 失败语义

| 场景                                           | 结果                                                                                                                                                                                                                                                                                                                       |
| ---------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 隔离端口未注入/探测不可用                      | `executionAvailable=false`；工单请求 `unavailable`；组长 Bash/写工具维持拒绝并隐藏；UI 显示降级                                                                                                                                                                                                                            |
| 受管副本创建失败（非 Git、clone 失败）         | 工单请求 `unavailable`；清理残留目录；不写半成品记录                                                                                                                                                                                                                                                                       |
| 资源预算耗尽                                   | 工单 `waiting_resource`（`budget_exhausted`）；不写步骤失败；下一 tick 重试                                                                                                                                                                                                                                                |
| exit 78 带明确原因                             | 步骤 `waiting_resource`（`resource_rejected`）；释放租约；下一 tick 重新准入；前序成功步骤不重跑                                                                                                                                                                                                                           |
| exit 78 无原因                                 | `needs_review`（`exit_78_unknown`）；不重试                                                                                                                                                                                                                                                                                |
| 子进程延迟退出（`processTreeExited !== true`） | 不释放租约、不写步骤终态也不推进下一步；tick 续心跳等待取消（取消后按 `process_tree_not_exited` 转 `needs_review`），或由执行器失联/租约过期回收按 `lease_expired` 收口；不自动重试、不显示通过                                                                                                                            |
| 超时/取消/spawn 失败                           | 步骤 `needs_review`/`failed`；不结算为通过                                                                                                                                                                                                                                                                                 |
| 未配置门禁/配置无效/待复核                     | `check` 工单拒绝：`conflict`「缺少验收规则」/「检查配置无效」/「门禁配置待复核」                                                                                                                                                                                                                                           |
| 结果解析器未实现（`luosheng-gate-runs`）       | 步骤 `needs_review`，不显示通过                                                                                                                                                                                                                                                                                            |
| Host 重启时步骤无终态                          | 工单 `needs_review`，不自动重跑                                                                                                                                                                                                                                                                                            |
| 租约过期回收后旧执行器迟到结算                 | 丢弃结算，工单与步骤保持 `needs_review`（`lease_expired`），不覆盖终态                                                                                                                                                                                                                                                     |
| 隔离端口正常退出但进程组仍有残留               | 先做创建时间归属校验：任一成员明确早于退出（窗口右端不晚于退出时间）即 `owned`；全部成员明确晚于退出（含容差）且无可读/跨窗成员才 `reused`（不终止且按原组已退出）；其余 `unknown` 保守不终止。`owned` 才终止并复查，确认无残留才 `processTreeExited=true`，`unknown` 或复查仍有残留则为 `false`；成员为空先复测进程组存活 |
| 路径越界/敏感路径（组长工具）                  | CLI 护栏 deny（稳定原因），handler 同源拒绝                                                                                                                                                                                                                                                                                |

## 6. 迁移边界

- 保留 0012–0014；新增 `0015_session_coordination_roundtable_c`（`PRAGMA table_info` 判存在后 ALTER，幂等）。`coord_recipes` 保留只读兼容，C 阶段检查配置以 `.zcode/roundtable-checks.json` + `coord_check_configs` 为准。
- 存量组：`coord_leader_workspaces` 无记录时首次需要再创建；已有 B 阶段委派/工单不受影响。旧 Host 缺 C 字段时 CLI 按不可用/复位处理。
- 圆桌默认常开；仅显式 `ZCODE_COORDINATION_ENABLED=0|false` 时关闭，关闭时工单不启动、能力字段为 false。

## 7. 验收映射（RT10–RT12）

- **RT10**：Host 能力与 `bridgeResolve` 在隔离可用/不可用下的字段；CLI 护栏在 Plan/build/edit/guarded/yolo 五种模式下对组长合法写入（受管副本内）、越界写入、隔离不可用、advisory 组的判定；工具可见性随能力切换；成员委派轮 `read_only` 拒绝写工具且人工轮不受影响；成员不能调用组长工具/代批；`CoordDelegate(requirement.kind=code)` 在隔离不可用时 `unavailable`。
- **RT11**：资源池容量 1 时三个成员 + 统筹的工单按序排队、逐步骤申请/释放、无跨步骤持额；预算拒绝进入 `waiting_resource` 并在可用后继续；exit 78 有原因等待、无原因 `needs_review` 不重试；延迟退出时租约不释放、确认后按序释放；fencing 防旧租约误删。
- **RT12**：自由命令成功仅 `diagnostic`；正式检查失败 `failed` 且模型正常结束不影响状态；未配置/无效/待复核/解析缺失均不显示通过；模型无法修改检查配置（`check` 工单不接受 argv、无写配置接口）；配置变化后需重新批准，旧批准版本不被新检查使用。

## 8. 冻结契约（接口与命名清单）

> 2026-12-27 冻结。以下命名与字段为实现与测试的共同依据；改动需先改本节。

### 8.1 共享 schema（`packages/shared/src/coordination/schemas.ts`）

- 枚举：`coordinationWorkOrderKindSchema = z.enum(["command", "check"])`、`coordinationWorkOrderStatusSchema = z.enum(["queued", "waiting_resource", "running", "succeeded", "failed", "needs_review", "cancelled"])`、`coordinationWorkOrderStepStatusSchema = z.enum(["pending", "running", "succeeded", "failed", "waiting_resource", "needs_review", "cancelled"])`。
- 公开投影：
  - `coordinationWorkOrderStepPublicSchema`：`{ runId, stepIndex, label, status, exitCode?: number|null, resultCode?: string, logPath?: string, startedAt?: number, finishedAt?: number, summary?: string }`
  - `coordinationWorkOrderPublicSchema`：`{ workOrderId, groupId, kind, title, status, recipeId, requestedBySessionId?: string, resourcePool, waitingReason?: string, attemptCount: number, resultCode?: string, evidenceKind?: "diagnostic"|"check_passed", createdAt, startedAt?, finishedAt?, steps: CoordinationWorkOrderStepPublic[] }`
  - `coordinationExecutionStatusSchema`：`{ available: boolean, isolationKind?: string, degradationReasons: Array<"isolation_unavailable"|"no_leader_workspace"|"check_config_missing"|"check_config_invalid"|"check_config_pending">, leaderWorkspaceAvailable: boolean, checkConfig: { configured, valid, currentVersion?, approvedVersion?, approved, pendingApproval } }`
- 工具：
  - `coordRequestWorkOrderInputSchema`：`{ rationale: string(1..500), kind: "command"|"check", title: string(1..200), argv?: string[1..50]（每项 1..2000）, cwd?: string(相对路径), checkId?: string, timeoutMs?: int(1000..7_200_000), idempotencyKey?: string(1..200) }`
  - `coordRequestWorkOrderResultSchema`：`{ workOrderId, status, kind, steps: Array<{ index: number, label: string, status }>, waitingReason?: string, resultCode?: string }`
  - `coordGetWorkOrderInputSchema`：`{ workOrderId?: string }`
  - `coordGetWorkOrderResultSchema`：`{ workOrders: CoordinationWorkOrderPublic[] }`
- 桥：`coordBridgeResolveResultSchema` 追加可选 `execution: { available: boolean, isolationKind?: string, leaderWorkspacePath?: string, checkConfigReady?: boolean, workOrderAvailable?: boolean }` 与 `memberExecution: "read_only"|"isolated"`。
- 端口类型（同文件导出）：`CoordinationIsolationProbe`、`CoordinationIsolationRunInput`、`CoordinationIsolationRunResult`、`CoordinationExecutionIsolationPort`、`CoordinationResourceAcquireInput`、`CoordinationResourceAcquireResult`（`{ granted: true, slot: string, fencingToken: number } | { granted: false, reason: "budget_exhausted"|"rejected", retryable: boolean }`）、`CoordinationResourceAdmissionPort`（`probe()` + `acquire(input)` + `release(input)` + `heartbeat(input)`）。
  - 落地补全（原清单未列形状，在此补全以免 Host 与测试各自发明）：`probe()` 返回 `CoordinationResourceProbeResult = { available: boolean, pools: Record<string, number> }`（池名→容量，与策略 `resourcePools` 对齐）；`release`/`heartbeat` 入参为 `CoordinationResourceLeaseRef = { slot: string, fencingToken: number }`，`slot` 即 `coord_resources.resource_key`（`<pool>:<slotIndex>`），fencing 不匹配时静默不生效。
  - schema 层同步约束（§3.6 的输入形态前移）：`coordRequestWorkOrderInputSchema` 中 `command` 必填 `argv` 且不接受 `checkId`，`check` 必填 `checkId` 且不接受 `argv`；`cwd` 拒绝绝对路径与 `..` 越级；`argv` 项与 `cwd` 禁止 NUL；`checkId` 匹配 `^[a-zA-Z0-9_-]{1,64}$`。
- `contract.ts`：`coordinationProtocol` 扩为 17 entry（`requestWorkOrder`、`getWorkOrder` + 原有 15）；`CoordinationControlMethods` 追加 `requestWorkOrder`、`getWorkOrder`；`LeaderStateCache` 追加 `executionAvailable?`、`isolationKind?`、`leaderWorkspacePath?`、`leaderWorkspaceRealPath?`、`checkConfigReady?`、`workOrderAvailable?`、`memberExecution?`；`LeaderMemory` 追加 `leaderWorkspaceRealPath?`。
- `packages/shared/src/zcode-protocol/index.ts`：`zcodeProtocolMethods` 追加 `sessionCoordRequestWorkOrder`、`sessionCoordGetWorkOrder`（紧跟 `sessionCoordStopMember`）。

### 8.2 Host 契约（`packages/services/src/session-coordination/`）

- 迁移：`coordination-schema-v15.ts`，导出 `applyCoordinationRoundtableCMigration`、`COORDINATION_ROUNDTABLE_C_CHECKSUM_INPUT`；`migrations.ts` 登记 id `0015_session_coordination_roundtable_c`，`touchedTables: ["coord_leader_workspaces", "coord_check_configs", "coord_work_orders", "coord_work_order_runs"]`。
- `roundtable-query.ts`：`coordinationCapabilitiesSchema` 追加可选 `executionAvailable`、`workOrdersAvailable`、`checkConfigAvailable`、`leaderWorkspaceAvailable`；`coordinationRoundtableSnapshotSchema` 追加 `execution: coordinationExecutionStatusSchema`、`workOrders: z.array(coordinationWorkOrderPublicSchema)`。
- `contract.ts` / `ISessionCoordinationCommandService` 追加：
  - `getCheckConfigStatus({ groupId }) → { status: CoordinationCheckConfigStatus }`
  - `approveCheckConfig({ groupId, version, rationale? }) → { status: CoordinationCheckConfigStatus }`
  - `listWorkOrders({ groupId, limit? }) → { workOrders: CoordinationWorkOrderPublic[] }`
  - `cancelWorkOrder({ groupId, workOrderId, rationale? }) → { workOrder: CoordinationWorkOrderPublic }`
  - `CoordinationCheckConfigStatus = { configured, valid, currentVersion?, approvedVersion?, approved, pendingApproval, checks: Array<{ id, title }> }`
- 新文件：`execution-contracts.ts`、`execution-isolation.ts`、`resource-admission.ts`、`leader-workspace.ts`、`check-config.ts`、`work-order-engine.ts`、`work-order-runtime.ts`、`work-order-tools.ts`、`repo/execution.ts`；`index.ts` 导出新增公开项；`runtime.ts` tick 接入 `workOrderRuntime.tickGroup(group, at)`（需 `delegation` 同样可选注入，缺省不启用）。
- 工具名：`CoordRequestWorkOrder`（method `requestWorkOrder`，非只读）、`CoordGetWorkOrder`（method `getWorkOrder`，只读）；`COORD_ADVISORY_FORBIDDEN_TOOL_NAMES` 追加 `CoordRequestWorkOrder`。
- `result_code` 取值：`budget_exhausted`、`resource_rejected`、`exit_78_unknown`、`exit_nonzero`、`check_failed`、`spawn_failed`、`timed_out`、`cancelled`、`parser_unsupported`、`isolation_unavailable`、`check_config_missing`、`check_config_invalid`、`check_config_pending`。
- `waiting_reason` 取值（与 `execution-contracts.ts` 的 `WORK_ORDER_WAITING_REASONS` 同步）：`budget_exhausted`、`resource_rejected`、`exit_78_unknown`、`timed_out`、`parser_unsupported`、`isolation_unavailable`、`lease_expired`、`orphaned_run`、`process_tree_not_exited`、`revoked`。
- 策略新增：`resourcePools: { heavy: number }`（默认 1，1..4）、`maxWorkOrderSteps`（默认 20）、`workOrderStepTimeoutMs`（默认 1_800_000，上限 7_200_000），只能收紧。
- `node.ts` 装配：`executionIsolation`（默认 `createPlatformIsolationPort()`）、`resourceAdmission`（默认 `createLocalResourceAdmissionPort`）、`leaderWorkspaceRoot`（默认 `<dataDir>/coordination/leader-workspaces`）、`workOrderLogRoot`（默认 `<dataDir>/coordination/work-orders`）。

### 8.3 CLI 契约（`apps/zcode-cli`）

- `bootstrap/src/session-coordination/index.ts`：`stateCache` 初始 `executionAvailable: false`、`checkConfigReady: false`、`workOrderAvailable: false`、`memberExecution: "read_only"`（fail-closed，仅成功响应明确返回 `isolated` 才放开）；`applySuccess` 整体改写新增字段，并把 `leaderWorkspacePath` realpath 后写入 `leaderWorkspaceRealPath` 与 `leaderMemory.leaderWorkspaceRealPath`。
- `core/src/tool/coordination/index.ts`：新增 2 个工具定义（工具名、schema 名见 8.1/8.2）。
- `core/src/tool/coordination/leader-policy.ts`：签名扩为 `evaluateLeaderToolPolicy(toolName, toolInput, allowedRealRoots, cwd, advisoryOnly?, execution?)`，`execution?: { available: boolean; leaderWorkspaceRealPath?: string }`；执行可用时允许 `Bash`、`Write`、`Edit`、`ApplyPatch`，写路径必须落在受管副本内且非敏感。
- `core/src/hooks/session-coordination.ts`：调用处传入 `stateCache` 的 `execution`；成员写入边界在工具执行统一入口判定，稳定错误码 `coord.writeBoundary.readOnly`；仅当 `stateCache.isLeader !== true` 且 `memberExecution !== "isolated"` 时按只读处理（`bootstrap/src/session-coordination/index.ts` 初始值 `memberExecution: "read_only"`；resolve 失败或快照过期立即回落 `read_only`，下一次成功解析再恢复）；只读成员委派轮按 `ToolMetadata.coordinationCapabilities` 显式声明放行，缺声明（MCP/插件/未来新工具）默认拒绝，`Agent`/`Task`/`SendMessage` 声明 `spawnsExecutionSession: true` 并在委派轮拒绝，不依赖 `metadata.readOnly`；`TaskOutput` 因 `markTaskNotified` 副作用声明 `readOnlyDelegation: false`，`AskUserQuestion` 允许在只读委派轮使用。
- `core/src/tool/types.ts`：`ToolExecutionContext` 追加 `coordinationExecutionRoot?: string`、`coordinationDelegationTurn?: boolean`；`ToolMetadata` 追加 `coordinationCapabilities?: { readOnlyDelegation: boolean; spawnsExecutionSession: boolean; modifiesWorkspace: boolean }`，内置工具在真实 entry 元数据声明，MCP/插件/App 提供工具与未声明的新工具缺省按不可判定拒绝。
- `core/src/runtime/methods/turn.ts`：组长且执行可用时注入 `coordinationExecutionRoot = stateCache.leaderWorkspaceRealPath`；`options.intent?.clientId === "session-coordination"` 时注入 `coordinationDelegationTurn = true`。
- `core/src/runtime/methods/turn-tool-visibility.ts`：组长且 `executionAvailable !== true` 时隐藏 `Bash`/`Write`/`Edit`/`ApplyPatch`。
- `core/src/tool/handlers/{bash,write,edit,apply-patch}.ts`：存在 `coordinationExecutionRoot` 时以其为 cwd/相对路径基准并拒绝越界。
- 测试：core `coordination-leader-guard.test.ts`、`coordination-tools-contract.test.ts`、工具可见性测试、成员写入边界测试；bootstrap `coordination-bridge.test.ts`、`coordination-live-handover.test.ts`。

### 8.4 UI 契约（`packages/ui/src/roundtable/`）

- `contract.ts` / `operations.ts` 同步 `execution`、`workOrders` 投影与 `approveCheckConfig` 操作；`errorIds.ts` 补 C 阶段错误映射（不暴露内部 code），其中等待原因/结果码映射覆盖 `lease_expired`、`orphaned_run`、`process_tree_not_exited`、`revoked`；状态与降级文案派生放在 `executionPure.ts`（`pure.ts` 已接近 800 行上限，避免触发架构行数红线）。
- 组件：`RoundtableDetailsPane.tsx` 展示执行降级、门禁状态与批准入口、工单/步骤证据；`RoundtableWorkspace.tsx` 按需接操作。
- 文案 key 前缀：`roundtable.execution.*`、`roundtable.workOrder.*`、`roundtable.checkConfig.*`，10 个 locale（zh-CN 中文，其余英文占位）。

## 9. Errata（第三轮复审后）

1. **§3.9 隔离端口注入暂缓（已由 D0 清账）**：原「CLI 装配处把隔离端口包装注入 `executionPort`」在 C 阶段未实现（隔离端口在 Host 进程、`shared` 契约声明其不走 RPC，C 阶段缺少注入通道）。C 阶段现状：组长 Bash 仅把 cwd 覆盖为受管副本后走普通 `ExecutionPort`。D0 已补 `bridgeRunLeaderCommand` 契约通道，改由 Host 隔离执行端口执行组长命令，正式行为见 [D 阶段规格 §3.2/§3.3](./session-coordination-roundtable-d.md)（对应 d-research G1）。
2. **AskUserQuestion 在只读委派轮保持允许**：允许打断人类以澄清，声明 `readOnlyDelegation: true`（不改工作区、不派生执行会话）。
3. **成员边界身份判据**：成员写入边界仅作用于成员身份（要求 `stateCache.isLeader !== true`）；组长经协调来源收到的章程/目标/成员知会不按成员只读处理。
