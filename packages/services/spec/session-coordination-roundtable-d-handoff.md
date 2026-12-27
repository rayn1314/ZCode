# 圆桌工作台 D 阶段｜交接文档（C 结束、D 未启动）

> 2026-12-27。本文件服务于「C 阶段已落地并暂停、D 阶段尚未启动」的交接点，只写可执行事实。
> 先读本文件 + [C 阶段规格](./session-coordination-roundtable-c.md)（含 §9 Errata）+ [D 阶段调研快照](./session-coordination-roundtable-d-research.md)（历史调研，行号以该文件顶部声明为准）+ [跨会话统筹蓝图](./session-coordination-roundtable.md)。

## 1. 起点状态

### 1.1 工作区事实

- 分支 `main`，最近提交为 B 阶段 `ff1322fc feat(roundtable): 落地圆桌工作台 B 阶段自主组队与派发`；**C 阶段全部改动未提交**。
- `git status --porcelain -uall` 排除 `.trae/` 后共 **137 个文件**（112 修改 + 25 新增；`git diff --stat`：112 files changed, 3851 insertions(+), 355 deletions(-)），不含本文件。`.trae/` 另有 39 个未跟踪附件，保留不动，不提交。
- 规格文档未跟踪：`session-coordination-roundtable-c.md`、`session-coordination-roundtable-c-handoff.md`、`session-coordination-roundtable-d-research.md`（本文件写入后未跟踪 spec 为 4 份）。

| 分组                                          | 修改 | 新增 | 合计 | 主要内容                                                                                                                                                                                             |
| --------------------------------------------- | ---: | ---: | ---: | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `packages/shared`                             |    4 |    1 |    5 | coordination schemas/contract/CONTRACT、`control-methods.ts`、`zcode-protocol/index.ts`（+2 协议方法）                                                                                               |
| `packages/services/src/session-coordination`  |   15 |   12 |   27 | C 契约/引擎/隔离/资源租约/检查配置/工单运行时/人类接口/投影/新测试（含 `human-work-orders.ts`、`work-order-logs.ts`）                                                                                |
| `packages/services/src/session/tasksDatabase` |    1 |    1 |    2 | `migrations.ts` 登记 0015；新增 `coordination-schema-v15.ts`                                                                                                                                         |
| `packages/services/src`（其它）               |    2 |    0 |    2 | `node.ts` 装配；`process/processTreeSnapshot.ts` 固定 `LC_ALL=C`                                                                                                                                     |
| `packages/services/test`                      |    3 |    1 |    4 | `coordination-test-support.ts`、`coordinationIntegration.test.ts`、`coordinationReverseRpc.test.ts` 修改；新增 `coordination-roundtable-c.test.ts`                                                   |
| `packages/services/spec`                      |    0 |    3 |    3 | C 规格、C 交接、D 调研（本文件另计）                                                                                                                                                                 |
| `packages/ui/src/roundtable`                  |    6 |    4 |   10 | `RoundtableDetailsPane/Workspace`、`contract/operations/errorIds`、`roundtable.test.ts`；新增 `executionPure.ts`、`RoundtableExecutionPanel.tsx`、`RoundtableWorkOrders.tsx`、`roundtable-c.test.ts` |
| `packages/ui/src/i18n/locales`                |   10 |    0 |   10 | 10 个 locale 的 C 阶段文案（zh-CN 中文，其余英文占位）                                                                                                                                               |
| `apps/zcode-cli/packages/core`                |   64 |    3 |   67 | 护栏/成员边界/执行边界/工具元数据能力声明/可见性/handler/测试；新增 `execution-boundary.ts`、`member-boundary.ts`、`coordination-execution-handlers.test.ts`                                         |
| `apps/zcode-cli/packages/bootstrap`           |    4 |    0 |    4 | `session-coordination/index.ts`、`CONTRACT.md`、桥与换班测试                                                                                                                                         |
| `scripts` + `vitest.config.ts`                |    3 |    0 |    3 | `engineering-test-files.json`、`engineering-tests/scope.mjs`（Windows 路径正斜杠归一）、`vitest.config.ts`                                                                                           |
| **合计**                                      |  112 |   25 |  137 | 以上统计不含本文件与 `.trae/`                                                                                                                                                                        |

### 1.2 已真实可用的能力

- **Host 数据与迁移**：迁移 `0015_session_coordination_roundtable_c` 建 `coord_leader_workspaces`、`coord_check_configs`，并为 `coord_work_orders` / `coord_work_order_runs` 补 C 列；仓储写者集中在 `repo/execution.ts`。
- **能力探测与降级**：`executionIsolation` 默认 `createPlatformIsolationPort()`，可注入覆盖；不可用时 `executionAvailable=false`、`workOrdersAvailable=false`，UI 显示「当前环境只能协调，不能自动执行命令」。
- **受管副本**：每桌独立 `git clone --no-hardlinks` 副本，路径由 Host 解析并落库；模型不能传路径；结束时 physical 删除未实现（按蓝图保留）。
- **隔离执行端口**：`CoordinationExecutionIsolationPort`（`probe` + `run`）与平台实现（Linux `bwrap` / macOS `sandbox-exec` / Windows 返回 `no_platform_isolation`）；`run` 等整棵进程树结束，正常退出与超时/取消都做进程组归属校验（创建时间窗口判 `owned/reused/unknown`）。
- **资源租约与工单**：`coord_resources` 槽位 + `fencing_token` + 心跳 + 过期回收；`coord_work_orders` / `coord_work_order_runs` 支持 `command` / `check` 工单、逐步骤申请/释放、日志文件、退出码分类、幂等键、取消、重启恢复与 fencing 结算。
- **门禁配置**：`.zcode/roundtable-checks.json` 严格校验 + `config_version=sha256(canonical JSON)` + 人类 `approveCheckConfig`；未配置/无效/待复核分别返回稳定原因，`check` 工单不接受 argv。
- **Host 与 CLI 工具面**：`coordinationProtocol` 17 entry（13 工具 + 4 桥）；`CoordRequestWorkOrder` / `CoordGetWorkOrder`；人类接口 `getCheckConfigStatus` / `approveCheckConfig` / `listWorkOrders` / `cancelWorkOrder`。
- **CLI 护栏与边界**：组长仅在 `executionAvailable && leaderWorkspaceRealPath` 时允许 `Bash/Write/Edit/ApplyPatch`，写入路径必须在受管副本内且非敏感；执行不可用时隐藏这四个工具；成员圆桌委派轮在 `memberExecution !== "isolated"` 时 fail-closed 拒绝非只读工具（错误码 `coord.writeBoundary.readOnly`），人工轮与组长协调来源轮不受影响；隔离不可用时 `CoordDelegate(requirement.kind="code")` 返回 `unavailable`。
- **UI**：执行降级提示、门禁状态与「批准此配置」按钮、工单/步骤证据、等待/结果原因映射（含 `lease_expired`、`orphaned_run`、`process_tree_not_exited`、`revoked`）、10 个 locale。

### 1.3 平台限制与未验证项

- **Windows 开发机**：`createPlatformIsolationPort().probe()` 返回 `{ available: false, reason: "no_platform_isolation" }`；默认配置下 Host 处于降级，工单请求返回 `unavailable`，组长 Bash/写工具被隐藏/拒绝；隔离可用分支只能用注入的 fake 端口在单测覆盖。
- **Linux / macOS 实机未验证**：`bwrap` / `sandbox-exec` 参数构造与降级分支有单测，但本机无法真实执行；发布前需在独立 Linux/macOS 实例做真实隔离验证。
- **G1 使组长 Bash 边界仍是纸面**：C 阶段没有 CLI 注入隔离端口的通道，`bash.ts` 实际走普通 `context.executionPort`，仅把 cwd 覆盖为受管副本（`coordinationExecutionRoot`）；禁网、只读根、进程树保证均未生效。见 §3 的 G1 与 C 规格 §9.1 Errata。
- **B/C 真实桌面端跨进程 E2E 未跑**：当前覆盖到 Host/CLI/UI 单测 + fake 端口，未做真实桌面端跨进程验收（RT06–RT12）。
- **工单/检查执行实际可用范围**：默认仅 Linux（bwrap）/ macOS（sandbox-exec）的 delegated 组可用；Windows 只能验证降级路径。

### 1.4 最后两轮修复未经过独立复审（重要标注）

> 以下五项是第三轮复审之后、最后两轮追加的修复，均只有单测与静态核对，**尚未经过独立复审**；D0 开工前应安排一次针对性 delta 复审。

1. **组长回归**：`call-runner.ts:461-498` 成员只读边界增加 `isLeader !== true` 排除，组长经协调来源收到的章程/目标/成员知会不再被误判为只读委派；回归测试 `coordination-leader-guard.test.ts:1455`（C5c）。
2. **I3 归属**：`execution-isolation.ts:100-146,269-325` 进程组归属按成员创建时间窗口判 `owned/reused/unknown`，只在 `owned` 时终止；`processTreeSnapshot.ts:84` 固定 `LC_ALL=C`；覆盖测试 `coordination-roundtable-c.test.ts:1748`。
3. **isolated 过期**：`bootstrap/src/session-coordination/index.ts:98-104,166-207` 解析缓存过期或 resolve 失败立即回落 `memberExecution="read_only"`，成功解析后恢复；测试 `coordination-bridge.test.ts:356`。
4. **环境失败收口**：`work-order-runtime.ts:192-226,255-268` 环境失败只收口第一个非 `succeeded` 步骤，全部已成功时直接补写成功终态、不覆盖成功步骤；`repo/execution.ts` 无 fencing 结算不得改写 `succeeded`；测试 `coordination-roundtable-c.test.ts:1620`。
5. **TaskOutput 声明**：`core/src/tool/handlers/task-output.ts:96-100` 声明 `readOnlyDelegation: false`（handler 的 `markTaskNotified` 有副作用）；工具能力判定统一走 `member-boundary.ts`，缺声明默认拒绝；覆盖在 `coordination-leader-guard.test.ts:1555`（C5b）。

## 2. 门禁现状（2026-12-27 实测）

| 门禁                                   | 结果                                                                                                                                                                                                                                                         |
| -------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `pnpm typecheck`                       | **通过**（exit 0）                                                                                                                                                                                                                                           |
| `pnpm lint`                            | **通过**（exit 0）：0 errors，556 warnings（均为存量）；session-control 边界检查、Document LibreOffice/Python 检查通过；警告文件未命中本次非 CLI 改动文件                                                                                                    |
| `pnpm fmt:check`                       | **通过**（10944 files，全部格式正确）                                                                                                                                                                                                                        |
| CLI `core` typecheck / lint            | typecheck **通过**；lint **0 errors、21 warnings**（既有，含已登记超限文件的 max-lines 告警）                                                                                                                                                                |
| CLI `bootstrap` typecheck / lint       | typecheck **通过**；lint **0 errors、39 warnings**（既有）                                                                                                                                                                                                   |
| CLI `coordination` 工具契约测试        | `node --import tsx --test test/coordination-tools-contract.test.ts`：2/2 通过                                                                                                                                                                                |
| CLI `coordination-execution-handlers`  | `node --import tsx --test test/coordination-execution-handlers.test.ts`：2/2 通过（C6/C7）                                                                                                                                                                   |
| CLI core 三个 coordination 测试文件    | 合计 **21 个用例：19 通过，2 失败**；2 个失败都在 `coordination-leader-guard.test.ts` 的 Windows `symlinkSync` EPERM（第 144、678 行），其余 C1–C7 与 C5b/C5c 通过                                                                                           |
| CLI `bootstrap` 桥与换班               | `vitest run tests/coordination-bridge.test.ts tests/coordination-live-handover.test.ts`：**18/18 通过**（9+9）                                                                                                                                               |
| services C 相关单测                    | `coordination-roundtable-c.test.ts` 14 + `coordination-roundtable-b.test.ts` 9 + `execution-contracts.test.ts` 4：**27/27 通过**                                                                                                                             |
| services 集成/反向 RPC/契约            | `coordinationIntegration.test.ts` 17 + `coordinationReverseRpc.test.ts` 3 + `contract.test.ts` 7：**27/27 通过**                                                                                                                                             |
| UI 圆桌单测                            | `roundtable.test.ts` 20 + `roundtable-c.test.ts` 14：**34/34 通过**                                                                                                                                                                                          |
| `pnpm architecture:check -- --changed` | **失败**（exit 1）：violations 60，baseline 1，new 59；其中与 C 相关的只有 1 条 `max-file-lines`：`packages/services/src/session-coordination/repo/execution.ts` 808 行 > 800 上限；其余 58 条为 `unmanaged-new-file` 存量（不在本次改动范围，与本任务无关） |

### 环境限制（必须知道，不是代码回归）

1. **Windows 软链 EPERM**：`coordination-leader-guard.test.ts` 有两个用例需要创建符号链接（第 144 行 `escape-link`、第 678 行 `env-alias`），本机无 symlink 权限报 `EPERM`；属于 Windows 环境既有失败，不能写成通过。开启开发者模式/管理员权限后可跑，或保留该 2 项已知失败。
2. **Node 22 解析 `using`**：本机 Node `v22.23.5`，仓库 `mise.toml` 要求 `24.14.0`。CLI `bootstrap` 的 vitest 在解析 `@zcode/core` dist 的 `using` 语法时可能启动失败；本次直接运行 18/18 通过（未触发），但如遇解析失败，沿用 B/C 阶段方案：临时 vitest 别名 `@zcode/core → ../core/src/index.ts`，跑完删除临时配置，不要提交。
3. **CLI 未装 turbo**：`apps/zcode-cli/node_modules/.bin/turbo` 不存在（`pnpm --dir apps/zcode-cli exec turbo` 报 not recognized），因此 `pnpm --dir apps/zcode-cli typecheck / lint / test` 不可用；必须逐包执行 `pnpm --dir apps/zcode-cli/packages/<pkg> typecheck` 与 `lint`（只对有对应脚本的子包），CLI 测试按包用各自的 runner（见 §6）。

## 3. 残余债务清单

### 3.1 G1–G9（逐项核对当前代码后的现状）

| 编号 | 现状（代码证据）                                                                                                                                                                                                                                                                                                                                                                                              | 影响                                                                                                                                                                    | 建议修法                                                                                                                                                                                                                                                                                                                                                      | 建议归属                                |
| ---- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------- |
| G1   | **阻塞**。CLI 未实现隔离端口注入：`shared` 契约声明隔离端口不走 RPC，`bootstrap/src/session-coordination/index.ts` 只缓存能力与受管副本路径，`core/src/tool/handlers/bash.ts:558-583` 走普通 `context.executionPort`，只由 `coordinationExecutionRoot` 覆盖 cwd；C 规格 §9.1 已登记 Errata。                                                                                                                  | 组长 Bash 实际无禁网、无只读根、无进程树保证，可写副本外路径、访问网络、拉起后台进程；`Write/Edit/ApplyPatch` 的路径护栏可被 Bash 绕过。仅 delegated 且执行可用时触发。 | D0 新增桥执行通道 `sessionCoord/bridgeRunLeaderCommand`（入参 argv、相对 cwd、timeoutMs；Host 解析副本内 cwd 并调隔离端口），`LeaderStateCache.leaderCommandViaHost` 握手（旧 Host 缺字段按 false，CLI 隐藏/拒绝组长 Bash），CLI `bash.ts` 有 `coordinationExecutionRoot` 时路由到该桥，拒绝后台与关沙箱；完成后删除「cwd 覆盖 + 本地 ExecutionPort」旧路径。 | **D0（硬门禁）**                        |
| G2   | **已知限制**。端口 `run()` 一次性返回；`work-order-runtime.ts:482-486` 收到 `processTreeExited !== true` 后置 `entry.unconfirmed=true` 并保持租约与步骤 `running`，tick 续心跳等待；取消时 `abortEntry`（L228-243）标 `needs_review`（`process_tree_not_exited`）并停止续租，等 60s TTL 回收；无事后 `reconcile`。C 规格 §3.6/§5 已按此收口。                                                                 | 不人工取消则 `heavy:1` 可能被永久占用；取消后还要等 TTL；RT15 的落地前/后对账也需要同一类复查能力。                                                                     | D0 给隔离端口加 `reconcile(runToken)`（返回仍在运行的成员/是否已退出）并在 `coord_work_order_runs` 落 `run_token`，tick 复查后再续租或释放；若不做，D 规格必须保持「取消 + TTL」语义并明确 RT15 对账只读目标 Git 现场。                                                                                                                                       | **D0（推荐）**，最晚 D3 落地前          |
| G3   | **已对齐、关闭**。Host 对启用组启用非组长成员下发 `memberExecution`（`delegated + active + auto + execution.available` 才 `isolated`，否则 `read_only`；非成员/停用不下发）；CLI 初始 `read_only`、快照过期或 resolve 失败立即回落、仅成功解析明确返回 `isolated` 才放开，且成员边界要求 `stateCache.isLeader !== true`；测试覆盖 C5/C5c/桥缓存过期。                                                         | 无遗留；回归时守住即可。                                                                                                                                                | 无需新改动；D0 复核时跑 C5/C5c 与 bridge 过期用例。                                                                                                                                                                                                                                                                                                           | D0 回归验证                             |
| G4   | **存在**。`leader-policy.ts:98-99` 对 Bash 仅按工具名放行不看输入；`bash.ts` 仍透传 `run_in_background` 与 `dangerouslyDisableSandbox`；组长 Bash 不经过资源租约（只有工单在 `work-order-runtime` 申请 `heavy`）。                                                                                                                                                                                            | G1 未修前后台进程不在「整棵进程树结束」保证内，模型可自行关闭隔离；蓝图 §5.3 要求统筹临时命令也经设备资源准入。                                                         | 在 D0 桥执行契约中固定：协调执行一律前台、忽略或拒绝 `dangerouslyDisableSandbox`；桥执行同步申请/释放 `heavy` 槽位（或明确独立额度策略并在规格冻结）。                                                                                                                                                                                                        | **D0（与 G1 同批）**                    |
| G5   | **存在**。`leader-workspace.ts:123-135` 只要记录 `status=ready` 且目录存在直接复用，不校验源仓库 HEAD 是否前移；无 refresh/rebase 入口，`base_commit` 不更新；目录缺失才标 `missing` 重建。                                                                                                                                                                                                                   | D 阶段基线前移后旧副本/旧候选继续被复用，旧候选无法失效，RT14/RT15 的「基线变化即停」无法实现。                                                                         | D0 或 D1 增加 `refreshLeaderWorkspace(group, { expectedBaseCommit })`（或 `prepareCandidateWorkspace`）：按固定基线重建/检出候选，旧记录保留历史不覆盖 `base_commit`，每次候选生成前校验基线。                                                                                                                                                                | **D0/D1 边界**（D1 输入快照前必须可用） |
| G6   | **存在**。迁移 0015 未给 `coord_work_orders` 加 `plan_id/candidate_id/execution_key/gate_config_version`，未给 `coord_work_order_runs` 加 `run_token`；`check` 工单只绑定 `checkId` 与受管副本当前工作树，无法证明验证的是哪个 commit。                                                                                                                                                                       | 缺蓝图 §5.4 的唯一执行键；D 的候选验证、返工复验、过期结论失效都缺关联字段。                                                                                            | 迁移 0016 按 d-research §5.6 补表补列与唯一索引（`coord_candidates.execution_key UNIQUE`、`(group_id, plan_version, candidate_id)` 至多一次落地），`executionKey = sha256(stableStringify({ planVersion, candidateCommit, gateConfigVersion, baseCommit, isolationKind }))`。                                                                                 | **D1**                                  |
| G7   | **存在**。`coord_check_configs` 主键 `workspace_key`，`check-config.ts:179-246` 按组的 `workspaceKey` 读写；同一工作区多桌共享批准结果；`human-work-orders.ts` 审计只记 `args.version` 与 rationale，表里只有 `approved_by='human'` 与时间。                                                                                                                                                                  | 甲桌批准会同时成为乙桌已批准版本；D 候选固定门禁版本时无法追溯批准来源，存在跨组误用风险。                                                                              | 先拍板（见 §5 Q4）：保持工作区级但补批准来源（groupId/人/时间）审计并在候选固定 `gate_config_version`；或改为 `group_id` 级主键（需迁移与旧数据归属规则）。                                                                                                                                                                                                   | **D0 拍板，D1 迁移落库**                |
| G8   | **规格歧义**。§3.5 写「暂停不启动新工单、不推进下一步，已执行步骤可收尾」；§4 写「暂停…运行中步骤按取消收口」。实现取 §3.5：`work-order-runtime.ts:760` 在 `pausedAt !== null` 时续心跳/回收后直接 return；`human-control.ts:267-302` `pauseGroup` 不调用 `cancelGroupWorkOrders`（结束/停用/换组长/移出/停止工作才取消）。                                                                                   | D 的 `merge`/`land` 若沿用该语义，暂停期间可能继续推进在途试合/落地收尾，产生不可逆副作用；两处文本不一致会导致实现与验收各执一词。                                     | 先统一文本再改代码：建议「暂停只阻止新步骤，在途步骤允许收尾」，并明确 merge/land 工单暂停期间不得启动、在途 land 不取消但也不启动下一步；或反向选择「暂停取消在途」。改完补测试。                                                                                                                                                                            | **D0（文本 + 测试统一）**；D3 前必须定  |
| G9   | **部分已修**。`ISessionCoordinationRoundtableCCommands` 已被 `contract.ts:197-198` 继承（不再是未被引用的重复定义）。仍存在：`human-work-orders.ts:56-73` 的全局 `getCapabilities` 用 `coordinationEnabled && probe.available`，不含组模式；`work-order-engine.ts:311-343` 的组快照另按 `group.mode === "delegated"` + 副本 missing 计算；`work-order-engine.ts` 与 `repo/execution.ts` 有同构映射/常量重复。 | D 新增 `integrationAvailable` 时全局能力、组快照、bridgeResolve 各算一套，易出现「能力说可用、操作返回 unavailable」；重复映射易漂移。                                  | D0 抽统一能力计算函数（输入 group/probe/workspace，输出全局与组级字段）供三处共用；D 规格冻结 `integrationAvailable` 口径；后续收敛同构映射。                                                                                                                                                                                                                 | **D0（能力口径）**                      |

### 3.2 第三轮复审提示项（未在最后两轮修复中处理的剩余小项）

> 以下为第三轮复审提示级、按当前代码复核仍存在的项；均不阻塞 D0，但建议随 D0 一并处理或写进 D 规格。

| 编号 | 现状（代码证据）                                                                                                                                                                                                                                                                                                                    | 影响                                                                                                                                                        | 建议修法                                                                                                                                                                                                | 建议归属                |
| ---- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------- |
| H1   | **成员只读委派轮不隐藏写/执行类工具**：`turn-tool-visibility.ts:24-50` 只处理组长隐藏 Coord\* 与执行不可用时的本地工具，没有成员委派轮分支；成员 `read_only` 轮仍能看到 Bash/Write/Agent/Task 等，只在 `call-runner.ts:467-498` 执行前拒绝（`coord.writeBoundary.readOnly`）。                                                      | 模型会试探被拒工具，浪费轮次/上下文；安全上 fail-closed 不受影响。                                                                                          | 在 `turn-tool-visibility` 复用 `isAllowedInReadOnlyCoordinationDelegation`（同一判定源），对 `coordinationDelegationTurn && !isLeader && memberExecution !== "isolated"` 隐藏未声明只读委派能力的工具。 | D0 或 D4（体验）        |
| H2   | **隔离可写面包含整个系统临时目录**：`work-order-runtime.ts:140` `tempRoot = options.tempRoot ?? os.tmpdir()`，L462 `allowedRoots: [leaderWorkspacePath, tempRoot]`；没有每次运行独立临时目录与清理。                                                                                                                                | 隔离可写面比「本次副本 + 本次运行临时目录」大，多个任务/其它进程共享临时目录，隔离强度打折。                                                                | 每次执行创建唯一子目录（如 `<tempRoot>/coordination/<workOrderId>/<stepIndex>`），只把该目录加入 `allowedRoots`，结束时清理。                                                                           | D0（隔离加固）          |
| H3   | **资源探测池容量与组策略不一致**：`resource-admission.ts:41,45` `probe().pools` 返回默认策略或构造时传入值，不读组策略；`acquire`（L51-54）才读组策略。当前 `probe` 未被 Host 调度使用。                                                                                                                                            | 后续 UI/调度若消费 `probe().pools` 会显示与实际准入不一致的容量，产生「显示有空槽但 acquiring 被拒」。                                                      | 给 `probe` 增加组上下文或标注「仅默认池」；在 Host 侧按组策略派生展示容量，不把默认值当组事实。                                                                                                         | D0/D1（暴露资源面板前） |
| H4   | **行数已越过架构红线**：`pnpm architecture:check -- --changed` 报 `max-file-lines packages/services/src/session-coordination/repo/execution.ts`（808 行 > 800 上限，是本次唯一与 C 相关的架构违规）；`work-order-runtime.ts` 788 行临近上限；`call-runner.ts` 1037→1121、`turn.ts` 1277→1306（两者是已登记的存量 max-lines 告警）。 | 不拆分则 `verify:pre-push` 的架构检查持续失败；D 再往这些文件加桥执行/对账/候选字段会继续放大违规和影响面。                                                 | D0 开工第一步把 `repo/execution.ts` 按职责拆分（如租约/资源与步骤/工单查询拆成两个子模块，保持 `repo.ts` 导出面不变），并在新文件放 D0 桥执行/对账逻辑；CLI 新增逻辑放小模块。                          | **D0（提交前必须）**    |
| H5   | **组长执行能力在桥解析失败时沿用缓存**：`bootstrap/src/session-coordination/index.ts:166-207` 失败只回落 `memberExecution`，`stateCache.executionAvailable` / `leaderWorkspaceRealPath` 保留上次成功值（C2 用例名即为「失联沿用缓存」）。                                                                                           | 若圆桌在 Host 侧已停用/撤权而 Host 暂时不可达，组长 CLI 仍会按旧缓存放行本地 Bash/写工具；与成员边界 fail-closed 不一致，且叠加 G1 时本地 Bash 可直接执行。 | D0 拍板失联语义：建议组长在 bridge 解析失败时同时回落执行能力（fail-closed，与成员一致），或明确「沿用缓存且下一轮必须先成功 resolve 才允许执行」；与 `leaderCommandViaHost` 握手一并测试。             | D0（与 G1 同批）        |

## 4. D 阶段入口

> 仓库内没有 D 实施规格；开工前第一件事是写 `packages/services/spec/session-coordination-roundtable-d.md`（含冻结契约与 RT13–RT16 验收映射），并把 C 规格 §9 的 G1/G2/G8 表述同步到 D 规格。以下分层顺序与理由沿用 d-research §2.2 / §7.2，并结合当前代码事实更新。

### 4.1 分层顺序与理由

| 层  | 范围                                                                                                                                                                                                                                                                                    | 为什么在这个位置                                                                                                                   |
| --- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| D0  | C 缺口收口：G1 组长 Bash 走 Host 隔离端口、G2 端口 `reconcile`、G4 后台/关沙箱/资源租约、G3/G8/G9 语义统一、G5 基线刷新入口、G7 粒度拍板、H1–H5                                                                                                                                         | 不先补隔离边界，D1–D3 就会在「组长 Bash 无隔离」的状态下做试合与合入；D0 单独提交便于独立回归与复测 RT10–RT12                      |
| D1  | 集成计划与候选：迁移 0016、`coord_integration_plans` / `coord_integration_inputs` / `coord_candidates` / `coord_landings`、受管副本按顺序试合、冲突路径与提交图、`merge` 工单、`CoordGetIntegration` / `CoordResolveIntegrationConflict`（可选 `CoordProposeIntegration`）              | 先有「候选是什么、固定哪个基线/门禁版本、输入提交有哪些」的事实表，才谈验证与落地；对应 RT13、RT14 前半                            |
| D2  | 候选验证与自动返修：工单绑定 `candidate_id` / `execution_key` / `gate_config_version`、已验证结论只对当前候选有效、失败分类（`code/environment/baseline_changed/gate_changed/unknown`）、可归因失败只派回责任成员、重复失败停止循环                                                     | 验证只对「当前候选」有效，必须等 D1 的候选与执行键；返修复用 B 的 `CoordDelegate` + `requirement.kind=code`（依赖隔离可用，见 G1） |
| D3  | 按授权落地与对账：人类 `authorizeLanding` / `revokeLandingAuthorization` / `submitIntegrationDecision`、`land` 工单固定 argv、落地前置条件（授权/基线/清洁/同名未跟踪/同名忽略文件/无占写）、`git merge --ff-only --no-overwrite-ignore`、回读与 `outcome_unknown` 对账、可选落地后复核 | 落地是唯一不可逆副作用，必须最后做；依赖 D2 的 verified 候选与 G2/G5 的基线/进程对账能力；对应 RT14、RT15                          |
| D4  | 投影、界面与全链路验收：快照 `integration`、UI 集成计划/候选/冲突/授权/落地面板与人类操作、10 locale、RT13–RT16 单测与真实环境验证、旧实例升级/关能力回归                                                                                                                               | 契约与状态机定稿后再做 UI；真实环境验收与升级回归收口；对应 RT16 及全链路                                                          |

### 4.2 每层先要冻结的契约项

**D0**

- **命名/协议**：`coordinationProtocol` 追加 `bridgeRunLeaderCommand: "sessionCoord/bridgeRunLeaderCommand"`；`zcodeProtocolMethods` 追加 `sessionCoordBridgeRunLeaderCommand`；`CoordinationBridgeClient.runLeaderCommand(input, { signal? })`。
- **字段/schema**：`coordBridgeRunLeaderCommandInputSchema = { argv: string[](1..50, 每项 1..4000, 禁 NUL), cwd?: 相对受管副本内路径, timeoutMs: int(1000..3_600_000) }`；`Result = { status: exited|timed_out|cancelled|spawn_failed, exitCode, signal?, stdout, stderr, processTreeExited, startedAt, finishedAt }`；`coordBridgeResolveResultSchema.execution` 追加 `leaderCommandViaHost?: boolean`；`LeaderStateCache` 追加 `leaderCommandViaHost?`。
- **端口扩展**：`CoordinationExecutionIsolationPort` 追加可选 `reconcile(runRef)`（或独立接口），`coord_work_order_runs` 追加 `run_token TEXT`（需先有迁移 0016 或独立 0016 前置迁移，冻结编号）。
- **语义**：组长桥命令一律前台、拒绝/忽略 `dangerouslyDisableSandbox`、申请/释放 `heavy`；桥解析失败时的组长能力语义（沿用缓存 vs fail-closed）；暂停语义二选一；门禁批准粒度二选一；能力口径统一函数。
- **文件/模块**：`packages/shared/src/coordination/{schemas,contract}.ts`、`zcode-protocol/index.ts`、`CONTRACT.md`；`packages/services/src/session-coordination/{execution-isolation,work-order-runtime,work-order-engine,leader-workspace,resource-admission,human-work-orders,node,index}.ts`、`repo/execution.ts`；`apps/zcode-cli/packages/bootstrap/src/session-coordination/index.ts`、`core/src/tool/handlers/bash.ts`、`core/src/tool/coordination/leader-policy.ts`、`core/src/tool/{types.ts,executor/call-runner.ts}`、`runtime/methods/{turn,turn-tool-visibility}.ts`；测试：services `coordination-roundtable-c.test.ts` + core `coordination-leader-guard.test.ts` / `coordination-execution-handlers.test.ts` / bootstrap `coordination-bridge.test.ts`。

**D1**

- **命名**：实体 ID `plan-<uuid>` / `in-<uuid>` / `cand-<uuid>` / `land-<uuid>`；`coordinationWorkOrderKindSchema = command|check|merge|land`；`recipeId`：`builtin:merge`、`builtin:land`；工具 `CoordGetIntegration`（只读）、`CoordResolveIntegrationConflict`（写）、可选 `CoordProposeIntegration`；协调日志协议 entry `getIntegration` / `resolveIntegrationConflict` /（可选 `proposeIntegration`）；`zcodeProtocolMethods` 同步 `sessionCoord*`；`CoordinationControlMethods` 同步。
- **字段/表**：迁移 0016（`migrations.ts` 登记 `0016_session_coordination_roundtable_d`）新建 `coord_integration_plans`、`coord_integration_inputs`、`coord_candidates`、`coord_landings`；`coord_work_orders` 追加 `plan_id/plan_version/candidate_id/execution_key/gate_config_version`；`coord_work_order_runs` 追加 `run_token`；`executionKey` 公式见 G6；公开投影 `coordinationIntegrationPublicSchema`（见 d-research §5.1，冻结前逐字段确认）。
- **状态机**：计划 `collecting → merging → merge_conflict → verifying → verified → pending_landing → landing → landed/landed_recheck_failed`，旁路 `rework_pending`、`stale`、`blocked`、`cancelled`；候选 `building → ready → verifying → verified/failed/needs_review/superseded/invalidated`；落地 `pending_authorization → pending_landing → landing → landed/landed_recheck_failed/blocked/needs_review`。现有 `coord_work_orders` 枚举不扩状态值。
- **错误码/结果码**：顶层 `CoordinationErrorCode` 是否新增 `outcome_unknown`（建议 D3 用，D1 冻结）；`result_code` 追加 `merge_conflict`、`merge_failed`、`commit_missing`、`baseline_changed`、`gate_changed`、`landing_blocked`、`landing_unknown`、`landing_recheck_failed`；领域原因统一进 schema，不堆顶层错误码。
- **文件/模块**：Shared `schemas.ts` / `contract.ts` / `zcode-protocol/index.ts` / `CONTRACT.md`；Host 迁移 `coordination-schema-v16.ts` + `migrations.ts`、新增 `integration-contracts.ts`、`integration-engine.ts`、`integration-runtime.ts`、`landing-engine.ts`、`repo/integration.ts`、`human-integration.ts`、`integration-tools.ts`，改 `work-order-engine.ts` / `work-order-runtime.ts` / `leader-workspace.ts` / `runtime.ts` / `node.ts` / `human-service.ts` / `human-projection.ts` / `human-public.ts` / `roundtable-query.ts` / `contract.ts` / `reverseRpc.ts` / `tool-service.ts`；CLI `bootstrap/src/session-coordination/index.ts`、`core/src/tool/coordination/index.ts`；测试 `packages/services/test/coordination-roundtable-d.test.ts`（登记 `scripts/engineering-test-files.json`）。

**D2**

- **字段**：工单/步骤绑定 `plan_id`、`plan_version`、`candidate_id`、`execution_key`、`gate_config_version`；候选记录 `failure_kind`（`code|environment|baseline_changed|gate_changed|unknown`）、`rework_delegation_id`、`rework_attempt`；`coord_work_orders` 不扩状态值，结果落 `result_code`。
- **策略**：冻结 `maxReworkAttempts` 默认值与上限（只能收紧）、重复失败判定口径（相同失败步骤 + 相同文件 + 无新提交等，需拍板）、`maxIntegrationInputs`。
- **状态机**：计划 `verifying → verified / rework_pending / blocked`；`stale` 触发条件（基线/门禁/输入任一变化）；候选 `verified` 仅对 `(planVersion, candidateCommit, gateConfigVersion, baseCommit, executionKey)` 有效；新提交生成新计划版本/候选，旧候选 `superseded`/`invalidated`。
- **失败语义**：可归因失败只向责任成员派返修（附失败步骤、文件、脱敏日志片段、复现与期望）；不可归因/环境问题 `blocked/needs_review` 不群发；同一失败重复且无新线索停止自动循环并 `blocked + rework_limit_reached`。
- **文件/模块**：`integration-engine.ts`（失败分类/返修生成）、`integration-runtime.ts`、`work-order-engine.ts` / `work-order-runtime.ts`（候选绑定与执行前校验）、`delegation-engine.ts`（复用 `CoordDelegate` followup + `requirement.kind=code`）、`human-projection.ts`、`shared/schemas.ts`；测试补 RT13 返修与旧结论失效。

**D3**

- **人类接口命名**：`getIntegrationStatus`、`authorizeLanding`、`revokeLandingAuthorization`、`submitIntegrationDecision`、`cancelIntegration`（参数冻结 `planId`、`planVersion`、`targetBranch`、`expectedBaseCommit`、`rationale` 等）。
- **落地产物**：`land` 工单（固定 argv，不接受模型参数）；`coord_landings` 唯一约束 `(group_id, plan_version, candidate_id)` 保证至多一次落地；`authorizeLanding` 授权记录绑定 `planVersion + targetBranch + expectedBaseCommit`，任一变化/撤回/换组长/停用/结束即失效。
- **错误码/结果码**：`outcome_unknown`（落地后回执前崩溃/失联先对账，读目标分支实际提交，等于候选记 `landed`，否则恢复/待核实）；结果码 `landing_blocked`、`landing_unknown`、`landing_recheck_failed`、`baseline_changed`、`gate_changed`、`commit_missing`；`pending_landing` 原因 `authorization_missing` / `authorization_stale`，`blocked` 原因 `dirty_worktree` / `untracked_conflict` / `ignored_conflict` / `non_fast_forward`。
- **状态机**：`verified → pending_landing → landing → landed | landed_recheck_failed | blocked | pending_landing(授权/基线失效)`；落地前置条件事务校验（授权有效、目标基线未变、目录清洁、无人占写、保护同名未跟踪与被忽略文件）；只允许 `git merge --ff-only --no-overwrite-ignore`，不推送/不强推/不 reset/不搬走用户改动；落地后回读实际提交，若仓库要求合入后再验则完成该门禁才报成功；落地已发生但复核失败明示「已合入，复核失败」不自动回滚。
- **文件/模块**：`landing-engine.ts`、`human-integration.ts`、`integration-runtime.ts`、`work-order-runtime.ts`、`repo/integration.ts`、`contract.ts`、`human-projection.ts`、`roundtable-query.ts`、`reverseRpc.ts`、`node.ts`、`index.ts`；测试用临时 Git 仓库覆盖 RT14/RT15（冲突/目标前移/脏文件/忽略文件同名/未授权/崩溃对账）。

**D4**

- **投影字段**：`CoordinationRoundtableSnapshot` 追加 `integration`（当前计划/候选/冲突/授权/落地摘要）；UI `contract.ts` / `operations.ts` / `errorIds.ts` 同步。
- **命名/文案**：`roundtable.integration.*`、`roundtable.landing.*`，10 locale（zh-CN 中文，其余英文占位）；领域原因映射 i18n，未知原因回退通用文案，不暴露内部 code。
- **UI 组件**：新增 `integrationPure.ts`（派生视图，避免 `pure.ts` 超 800 行）、`RoundtableIntegrationPanel.tsx`、`RoundtableIntegrationDialogs.tsx`（冲突决策/授权/取消），修改 `RoundtableDetailsPane.tsx`、`RoundtableWorkspace.tsx`；`roundtable-d.test.ts`。
- **验收**：RT13–RT16 单测 + 真实环境验证（候选发布包、独立 server-root/端口/测试仓库，至少三分支闭环）；旧实例升级、结束圆桌、关闭能力回归；按蓝图 §7 把 RT13–RT16 登记进会话用例目录与覆盖矩阵。

### 4.3 建议的并行拆分方式

1. **先单点冻结 Shared（不可并行）**：由主代理一次改完 `packages/shared`（D0/D1 的 schema、协议 entry、桥/控制方法、CONTRACT.md）并跑契约测试；下游以本次提交为共同基线。
2. **冻结后分三块并行**（与 C 阶段相同方式）：
   - **块 A · Host**：迁移 0016 + `repo/integration.ts` + integration/landing engine/runtime + work-order 绑定 + 能力口径 + Host 测试（登记 engineering-test-files）。
   - **块 B · CLI**：D0 桥执行与 `bash.ts` 路由/前台限制、`leaderCommandViaHost` 握手、新工具定义与 `COORD_ADVISORY_FORBIDDEN_TOOL_NAMES`、成员工具可见性、CLI 测试。
   - **块 C · UI**：等 Host 投影 schema 定稿后做 `executionPure/integrationPure`、面板/弹窗、10 locale、UI 测试；D0 阶段 UI 改动很少，可先只跟随能力字段。
3. **避免同文件并行编辑**：`packages/shared/**` 单写者；`apps/zcode-cli/packages/core/src/tool/handlers/bash.ts` 与 `leader-policy.ts` 单写者；D2/D3 的 `work-order-engine.ts` / `work-order-runtime.ts` 改动建议串行在 Host 块内，避免与 D0 桥/对账改动冲突。
4. **提交与验证节奏**：D0 单独提交与回归（C 的 G1–G4/G8/G9 收口），D1 迁移 0016 单独提交，D2 验证/返修，D3 落地，D4 投影/UI/验收；每层过根 typecheck/lint/fmt、CLI 逐包检查、受影响单测、`architecture:check -- --changed` 后再进下一层。
5. **D0 独立复审**：对 §1.4 的五项未复审修复 + D0 新通道做一次独立 delta 复审（重点：隔离不可用时是否仍能写、组长能否越界、桥失败是否 fail-closed、工单是否跨步持额或误报通过、成员人工轮是否误伤）。

## 5. 待拍板问题（由产品/负责人决定，不替拍板）

> 把 d-research §8 的 9 项收敛为 5 组必须拍板的问题，每组给选项与后果。

| 编号 | 问题（对应 d-research 项）                                                             | 选项与后果                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| ---- | -------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Q1   | 组长 Bash 的边界路线与 D0 排期（§8.1、§8.2）                                           | **A. 走 Host 桥并让 D0 独立先行**：隔离边界唯一、复用 Host 端口与进程树保证；代价是失去 CLI 流式输出/自动转后台体验，D1 开工前多一段 D0 工期。<br>**B. CLI 本地共享隔离模块**：保留流式/自动后台体验；代价是把平台隔离实现下沉/共享到 CLI，出现两份隔离实现，偏离「Host 唯一权威」，需重新冻结 C §8.1「端口不走 RPC」。<br>**C. 暂不开放组长 Bash**：维持只读协调 + 工单执行；代价是 D0 可缩小，但蓝图 C 阶段「统筹用真正的 Bash」能力继续缺失。                                     |
| Q2   | 落地授权粒度与落地后复核（§8.3、§8.4）                                                 | **A. 授权逐计划版本绑定**（`planVersion + targetBranch + expectedBaseCommit`，任一变化自动失效需重新授权）：安全、旧结论不复用；代价是用户需在基线/计划变化后再次操作。<br>**B. 授权按分支/长期有效**：操作少；代价是基线前移或计划变化后可能把旧授权用于新候选，需要额外的显式失效规则。<br>落地后复核：**默认开启**（需定配置来源：检查配置增加 `postMerge` 标记或策略开关）→ 更可信但增加每次落地耗时；**默认关闭** → 落地更快，但「合入后再验」的仓库要求要靠仓库配置/人工补偿。 |
| Q3   | 自动返修上限与停止判据（§8.5）                                                         | **A. 保守默认**（如 `maxReworkAttempts=1` 或 2；相同失败步骤+相同文件+无新提交即停）：自动循环有限、噪声小；代价是偶发环境抖动也可能提前转人工。<br>**B. 较宽默认**（如 2–3 次或由策略按组收紧）：减少人工打断；代价是重复失败可能消耗更多资源与轮次，需明确封顶。<br>同时需确定「无新线索」的判定口径（步骤/文件/提交是否变化），否则无法落 `rework_limit_reached`。                                                                                                                |
| Q4   | 候选验证环境与门禁批准粒度（§8.6、§8.7）                                               | 验证环境：**A. 每个候选在受管副本内重新检出/重置到候选提交后跑门禁**（符合蓝图「干净候选版本」；代价是每次验证有检出/清工作树开销，需定义允许的忽略文件）vs **B. 复用副本当前工作树**（快；代价是残留文件/未提交改动可能污染验证结论）。<br>批准粒度：**A. 保持 `workspace_key` 级**（现状，实现少；代价是同工作区多桌共享批准，需补批准来源审计并在候选固定版本）vs **B. 改为 `group_id` 级**（不共享；代价是迁移与旧数据归属规则，每桌都要重新批准）。                             |
| Q5   | D 阶段最小集与资源调度：`merge`/`land` 资源池、`CoordProposeIntegration`（§8.8、§8.9） | 资源池：**A. `merge`/`land` 与工单共用 `heavy` 池**（不再加策略字段，排队简单；代价是重任务与落地互相排队等待）vs **B. 新增独立 `resourcePools.integration`**（隔离调度；代价是新策略字段、容量与 UI 展示）。<br>工具：**A. 最小集**（只保留 `CoordGetIntegration` + `CoordResolveIntegrationConflict`，合并顺序由依赖/创建顺序自动推导；代价是统筹不能显式调整顺序）vs **B. 增加 `CoordProposeIntegration`**（统筹可提议顺序；代价是协议/工具/测试面扩大，仍需人类授权）。          |

## 6. 验证与已知坑

### 6.1 开工前按顺序执行

1. `node scripts/check-workspace-freshness.mjs`（仓库规则要求）。
2. `pnpm typecheck`（根 workspace；当前通过）。
3. `pnpm lint`（根；当前 0 errors / 556 warnings）。
4. `pnpm fmt:check`（当前通过；写完文档后至少对受影响文件跑 `pnpm exec oxfmt --check <file>`）。
5. CLI 逐包（本机无 turbo，不要跑 `pnpm --dir apps/zcode-cli typecheck`）：
   - `pnpm --dir apps/zcode-cli/packages/core typecheck` / `lint`
   - `pnpm --dir apps/zcode-cli/packages/bootstrap typecheck` / `lint`
   - 其他被改动的 CLI 包同样逐包跑（仅对有 `typecheck`/`lint` 脚本的包）。
6. 受影响单测（按包的真实 runner）：
   - services：`pnpm vitest run packages/services/test/coordination-roundtable-c.test.ts packages/services/test/coordination-roundtable-b.test.ts packages/services/src/session-coordination/execution-contracts.test.ts packages/services/test/coordinationIntegration.test.ts packages/services/test/coordinationReverseRpc.test.ts packages/services/src/session-coordination/contract.test.ts`
   - UI：`pnpm vitest run packages/ui/src/roundtable/roundtable.test.ts packages/ui/src/roundtable/roundtable-c.test.ts`
   - CLI core（**用的是 `node:test`，不是 vitest；用 vitest 跑会报 `No test suite found`**）：在 `apps/zcode-cli/packages/core` 下 `node --import tsx --test test/coordination-tools-contract.test.ts test/coordination-execution-handlers.test.ts test/coordination-leader-guard.test.ts`
   - CLI bootstrap：`pnpm --dir apps/zcode-cli/packages/bootstrap exec vitest run tests/coordination-bridge.test.ts tests/coordination-live-handover.test.ts`
7. `pnpm architecture:check -- --changed`（只检查改动范围；当前已因 `repo/execution.ts` 808 行 > 800 失败，另有 58 条与本任务无关的 `unmanaged-new-file` 存量导致整体 exit 1；按本次相关文件是否 0 违规判断，D0 提交前必须消掉 `max-file-lines` 这条）。
8. 用户明确要求提交时再跑 `pnpm verify:pre-push`；本次交接不改实现、不 commit、不动 `.trae/`。

### 6.2 存量失败与 Windows 特有坑

- **存量失败（不要修成“通过”）**：
  - CLI core `coordination-leader-guard.test.ts` 的 2 个 Windows symlink EPERM 失败（行 144、678）；Linux/macOS 或有 symlink 权限的 Windows 可过。
  - 根 lint 556 warnings（406 个文件）、CLI core lint 21 warnings、CLI bootstrap lint 39 warnings 均为存量告警（0 errors）；不要把它们算作 C 阶段回归，也不要机械修改无关文件。
  - `pnpm architecture:check -- --changed` 当前退出 1：1 条 C 相关（`repo/execution.ts` 808 行 max-file-lines，需 D0 拆） + 58 条无关的 `unmanaged-new-file` 存量；只看本次相关文件违规数，不要顺手改无关模块。
- **Windows 特有**：
  - `symlinkSync` 需要开发者模式/管理员权限，否则 EPERM。
  - `createPlatformIsolationPort().probe()` 固定返回 `no_platform_isolation`；隔离可用路径只能用 fake 端口单测，不能声称 Windows 实机跑通工单/检查执行。
  - `scripts/engineering-tests/scope.mjs` 与 `vitest.config.ts` 已做 Windows 正斜杠归一（`replaceAll("\\", "/")`），改动这两个文件时不要回退该修复，否则 affected 选测精确比较会失配。
  - 终端命令用 argv 数组、`shell: false`；路径与引号按 Windows 处理（`git clone` 在 Windows 上可能需要 git 在 PATH 且注意 CRLF/符号链接权限）。
- **Node / 依赖环境**：
  - 本机 Node `v22.23.5`（仓库要求 `24.14.0`）：CLI bootstrap vitest 若报 `using` 语法解析错，临时用 vitest 别名 `@zcode/core → ../core/src/index.ts`，用完删除临时配置。
  - 本机 `apps/zcode-cli` 无 `turbo`（根 `node_modules/.bin/turbo` 存在但独立 workspace 不解析），不能依赖 turbo 包装脚本；根 lint 的 `ignorePatterns` 忽略 `apps/zcode-cli`，CLI lint 必须单独跑。
- **不要做的事**：不改实现代码、不执行 git commit、不动 `.trae/`（39 个未跟踪附件保留）；C 阶段未提交前，不要在其上混入 D0 改动再让 C 一并评审——D0 开工前应先固定 C 基线或按用户要求提交 C。
