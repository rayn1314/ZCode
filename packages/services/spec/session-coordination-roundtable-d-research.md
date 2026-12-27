# 圆桌工作台 C 阶段之后（D 阶段）调研与契约草案

> 2026-12-27。**历史调研快照（只读留档）**：不改实现代码，不提交；文中行号与 C 阶段缺口状态记录的是第三轮复审前的调研时点，后续事实以最新 [C 阶段规格](./session-coordination-roundtable-c.md)（含 §9 Errata）与代码为准。承接 [C 阶段规格](./session-coordination-roundtable-c.md)、[C 阶段交接](./session-coordination-roundtable-c-handoff.md) 与 [跨会话统筹蓝图](./session-coordination-roundtable.md)。
> 结论先说：仓库里**没有**下一阶段的实施规格或冻结契约（「未定义」）；下文先盘点 C 阶段落地后的真实状态与缺口，再基于蓝图第 5、6、7 节给出候选范围与**可直接落到 `packages/shared` 的契约草案**，供下一轮先冻结 spec、再开工。

---

## 0. 结论摘要

1. **下一阶段的目标有，规格没有。** 蓝图第 6 节只有一行「D · 多分支统一验收」目标（依次试合、自动返修、复验、按授权合入，通过 RT13–RT16），仓库内没有 `session-coordination-roundtable-d*.md`，`docs/` 下也没有其它 D 阶段契约或路线图。因此下一阶段范围在文档层面是**未定义**，必须先写 `session-coordination-roundtable-d.md` 冻结命名、字段、状态机与失败语义。
2. **C 阶段代码已落在工作区但未提交。** 新增 10 个 Host 文件、迁移 0015、CLI 护栏/成员边界、UI 执行与工单区块、测试；核心契约基本对齐 §8，但有 4 个必须先处理的未闭合缺口：
   - **G1（阻塞）组长 Bash 没有真正走隔离端口**：C 规格 §3.9 要求「CLI 装配处把隔离端口包装注入 `executionPort`」，但 §8.1/§8.3 没给注入通道，`shared` 还明确声明隔离端口「不走 RPC」，CLI `bootstrap` 也没有任何注入；实际组长 Bash 走的是普通无沙箱 `ExecutionPort`，只覆盖了 cwd。
   - **G2（已知限制，历史引用已过期）`processTreeExited === false` 之后没有「再次确认」通道**：端口只有一个一次性返回值，实现会一直续心跳、占用资源槽位直到人工取消/租约回收；最新 C 规格 §3.6/§5 已明确「端口没有事后复查接口，唯一正常收口入口是取消，失联/租约过期按 `lease_expired` 收口」，不再声称「等待端口确认结束」；D0 仍建议补 `reconcile`。
   - **G3（已对齐，历史引用已过期）`memberExecution` 下发条件**：最新 C 规格 §3.10 已与实现一致——对启用组的启用非组长成员下发该字段，满足 `delegated + active + auto + execution.available` 才为 `isolated`，否则为 `read_only`；非成员或 `enabled=false` 不下发。
   - **G4（风险放大）组长 Bash 仍允许 `run_in_background` 与 `dangerouslyDisableSandbox`**，在 G1 未修复前等于绕过唯一的软边界。
3. **D 阶段会直接踩到 C 留下的 3 个结构缺口**：受管副本不能按基线前移刷新（`ensureLeaderWorkspace` 命中 ready 就复用）；`coord_work_orders`/`coord_work_order_runs` 没有候选版本、门禁版本、执行键、`run_token` 字段；`coord_check_configs` 按 `workspace_key` 全局批准，跨组共享。这三项必须在 D 的迁移 0016 与契约里一起解决。
4. 本文第 5 节给出可直接落到 `packages/shared` 的完整命名与 schema 草案：集成计划 / 候选 / 落地三层投影、`CoordGetIntegration` 等工具、`bridgeRunLeaderCommand` 注入通道、人类授权与冲突决策接口、错误码与 `result_code`、隔离端口 `reconcile` 扩展。

---

## 1. 调研依据与检索结果

### 1.1 已读文档

| 文档                                                                                                                                                                                                                                                                                   | 覆盖内容                                                                                          | 与下一阶段关系                           |
| -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------- | ---------------------------------------- |
| [session-coordination-roundtable.md](./session-coordination-roundtable.md)                                                                                                                                                                                                             | 产品蓝图：§3 授权、§4 事实与派发、§5 收口六步、§6 分期（L223–237）、§7 验收 RT01–RT16（L239–260） | **唯一**定义 D 阶段目标与验收的文档      |
| [session-coordination-roundtable-c.md](./session-coordination-roundtable-c.md)                                                                                                                                                                                                         | C 阶段实施规格与 §8 冻结契约（L209–264）                                                          | C 的冻结依据；本文逐条对照               |
| [session-coordination-roundtable-c-handoff.md](./session-coordination-roundtable-c-handoff.md)                                                                                                                                                                                         | C 开工前的交接说明（写于 C 落地之前，现已过时）                                                   | 仅作背景；其「C 代码尚未开工」已不成立   |
| [session-coordination-roundtable-a.md](./session-coordination-roundtable-a.md)、[b.md](./session-coordination-roundtable-b.md)                                                                                                                                                         | A/B 实施规格                                                                                      | 了解命名与写法模板；B 明确「不包含 C/D」 |
| [packages/shared/src/coordination/CONTRACT.md](../src/coordination/CONTRACT.md)、[bootstrap CONTRACT.md](../../../apps/zcode-cli/packages/bootstrap/src/session-coordination/CONTRACT.md)、[core CONTRACT.md](../../../apps/zcode-cli/packages/core/src/tool/coordination/CONTRACT.md) | 反向协议、CLI 桥、工具与护栏契约                                                                  | 已同步到 C 阶段；下一阶段需更新          |

### 1.2 检索结论：下一阶段「未定义」

- `packages/services/spec/` 下只有 `session-coordination-roundtable{,-a,-b,-c,-c-handoff}.md`，**没有 D 阶段文件**。
- 全仓库检索 `RT13`、`roundtable-d`、`D 阶段`：除蓝图（L230、L257–L260）与 D 阶段模板文字外，没有其它定义；`docs/` 中无圆桌路线图。
- 因此能确认的只有蓝图给出的 D 阶段一句话目标与 4 条验收；**命名、字段、错误码、状态机、迁移编号、协议命令全部未定义**。

### 1.3 C 阶段实现落点（工作区现状）

`git status` 显示 C 阶段全部改动尚未提交（分支 `main`，最近提交为 B 阶段 `ff1322fc`）。主要新增：

- Host（`packages/services/src/session-coordination/`）：`execution-contracts.ts`、`execution-isolation.ts`、`resource-admission.ts`、`leader-workspace.ts`、`check-config.ts`、`work-order-engine.ts`、`work-order-runtime.ts`、`work-order-tools.ts`、`human-work-orders.ts`、`repo/execution.ts`；迁移 `coordination-schema-v15.ts`（登记在 `migrations.ts:260-271`）。
- Shared：`packages/shared/src/coordination/{schemas.ts,contract.ts}`、`packages/shared/src/zcode-protocol/index.ts:4899-4900`。
- CLI：`core/src/tool/coordination/{index.ts,leader-policy.ts,execution-boundary.ts}`、`core/src/hooks/session-coordination.ts`、`core/src/runtime/methods/{turn.ts,turn-tool-visibility.ts,...}`、`core/src/tool/handlers/{bash,write,edit,apply-patch}.ts`、`core/src/tool/executor/call-runner.ts`、`bootstrap/src/session-coordination/index.ts`。
- UI：`packages/ui/src/roundtable/{executionPure.ts,RoundtableExecutionPanel.tsx,RoundtableWorkOrders.tsx,...}`、10 个 locale、`roundtable-c.test.ts`。
- 测试：`packages/services/test/coordination-roundtable-c.test.ts`（7 组用例）、`core/test/coordination-execution-handlers.test.ts`、`core/test/coordination-leader-guard.test.ts`（C1–C7）、`roundtable-c.test.ts`。

> 注意：工作区同时存在其它任务的门禁修复改动（用户已说明）。D 阶段开工前应先等 C 提交/基线稳定，避免在未提交的 C 上再叠一层。

---

## 2. 下一阶段范围与目标

### 2.1 文档层面：D 阶段目标（蓝图原文摘要）

蓝图 L230 定义的 D 阶段：

- **用户拿到什么**：依次试合、自动返修、复验、按授权合入，最后一条线交付后无需手动催促。
- **实施范围与准出**：引入独立于投递批次的集成计划、输入快照和落地复核。通过 RT13–RT16，并重跑全链路。满足灰度条件后才可申请上线。

配套的行为约束（蓝图 §3–§5）：

| 蓝图位置                | 约束                                                                                                                                                                                                                          |
| ----------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| §3 授权（L112–117）     | 明确要求合入时把目标分支写进用户可见的计划和授权记录；含糊时停在待合入；执行权限取交集；撤权优先于旧消息；Plan/guarded/yolo 不绕过                                                                                            |
| §3 正式检查（L119–126） | 正式检查在干净的候选版本上运行、使用受保护的检查定义；模型不能改检查标准/跳过复核；自由命令不能抵扣正式检查                                                                                                                   |
| §4 谁保存事实（L138）   | Host 保存目标、依赖、候选版本、工单、分步执行和结果；持组租约的调度器独占后台推进权；Git 是提交与分支事实                                                                                                                     |
| §5 收口六步（L192–199） | 核对输入快照 → 副本依次试合 → 逐步申请资源 → 只验证当前候选版本（记录唯一执行键）→ 按原因处理失败（有证据才返修、重复失败停止循环）→ 按授权落地（条件失效即停、不推/不重置/不搬走用户改动、落地后回读、落地后复核失败不回滚） |
| §7 验收（L257–260）     | RT13 失败归因与返修只发责任成员、旧批不再有效通过、新候选只收口一次；RT14 冲突/目标前移/脏文件/忽略文件同名/未授权合入；RT15 落地前或落地后回执前执行器退出、旧租约迟到；RT16 旧实例升级、结束圆桌、关闭能力                  |

### 2.2 基于 C 阶段遗留缺口的候选范围（建议分层）

因为 D 规格未定义，建议把下一阶段拆成「先收口、再闭环」两层，避免带着 C 的缺口去做更危险的 Git 合入：

| 子阶段                          | 范围                                                                                                                                                                                                                                                                              | 依赖         | 对应验收        |
| ------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------ | --------------- |
| **D0 · C 缺口收口**             | ① 组长 Bash 走 Host 隔离端口（新增桥执行通道 + CLI 能力握手，拒绝后台/关闭沙箱）；② 隔离端口补 `reconcile`，解决 `processTreeExited=false` 永久占额；③ 统一 `memberExecution` 条件；④ 统一「暂停」语义；⑤ 受管副本支持按基线刷新/重建                                             | C 提交后开工 | 补强 RT10–RT12  |
| **D1 · 集成计划与候选**         | `coord_integration_plans` / `coord_integration_inputs` / `coord_candidates`；输入快照（目标仓库/分支/基线、成员顺序、交付提交、门禁版本）；受管副本按顺序试合、记录冲突路径与提交图；`merge` 工单类型                                                                             | D0           | RT13、RT14 前半 |
| **D2 · 候选验证与自动返修**     | 候选绑定工单（`candidate_commit` / `gate_config_version` / `execution_key`）；已验证结论只对当前候选有效；失败分类（code/environment/baseline_changed/gate_changed/unknown）；可归因失败只派回责任成员并附证据；重复失败无新线索停止循环并找人                                    | D1           | RT13            |
| **D3 · 按授权落地与对账**       | 人类 `authorizeLanding` / `submitIntegrationDecision`；`land` 工单（固定 argv：`git merge --ff-only --no-overwrite-ignore`）；落地前置条件校验（授权版本、目标基线、脏文件、同名未跟踪/忽略文件、目录被占、仓库规则）；落地后回读与可选的落地后复核；回执丢失先对账、至多一次落地 | D2           | RT14、RT15      |
| **D4 · 投影、界面与全链路验收** | 快照追加 `integration`；UI 集成计划/候选/冲突/授权/落地状态与人类操作；10 locale；RT13–RT16 单测 + 真实环境验证；旧实例升级与关能力回归                                                                                                                                           | D1–D3        | RT16 及全链路   |

明确不做（沿用蓝图边界）：推送/发布/删用户数据；强推、reset、搬走用户改动；通用工作流 DAG；跨设备分布式调度；物理删除；成员互转派。

---

## 3. C 阶段落地与冻结契约的偏差、未闭合缺口

### 3.1 已对齐的部分（抽样核对）

| 契约项                                                          | 落地证据                                                                                                                     |
| --------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| 迁移 0015、策略 C 字段、工具/状态/执行投影 schema               | `coordination-schema-v15.ts`、`policy.ts:24-29`、`shared/coordination/schemas.ts:340-545`                                    |
| 17 个协议 entry、2 个新工具、2 个新协议方法                     | `shared/coordination/contract.ts:74-116`、`zcode-protocol/index.ts:4899-4900`、`core/src/tool/coordination/index.ts:187-205` |
| 隔离端口默认平台实现（bwrap / sandbox-exec / Windows 不可用）   | `execution-isolation.ts:36-101`                                                                                              |
| 受管副本 `clone --no-hardlinks`、路径 Host 解析、模型不能填     | `leader-workspace.ts:52-63,135-173`、`work-order-engine.ts:479-514`                                                          |
| 资源租约 fencing、过期回收、逐步骤申请/释放                     | `repo/execution.ts:711-824`、`work-order-runtime.ts:434-549`                                                                 |
| 检查配置严格 schema、版本 sha256、人工批准、`check` 不接受 argv | `check-config.ts:24-150,214-246`、`shared/coordination/schemas.ts:473-491`                                                   |
| 组长护栏、工具可见性、写 handler 纵深防御、成员只读错误码       | `leader-policy.ts:75-161`、`turn-tool-visibility.ts:24-50`、`write.ts:96-109`、`call-runner.ts:460-491`                      |
| UI 降级提示、门禁批准、工单证据折叠与 i18n 回退                 | `executionPure.ts:44-228`、`RoundtableDetailsPane.tsx:93-100,303-325`、`errorIds.ts:100-120`                                 |

### 3.2 偏差与未闭合缺口（按严重度）

#### G1（阻塞）组长 Bash 未接入隔离端口——规格与冻结契约自相矛盾

- **规格要求**：C 规格 §3.9（`session-coordination-roundtable-c.md:154`）明确「CLI 装配处把隔离端口包装注入 `executionPort`（可用时），使组长 Bash 在隔离边界内运行；不可用时不注入（护栏已拒）」。
- **冻结契约**：§8.1（L226）把 `CoordinationExecutionIsolationPort` 定义为 Host 内部端口；`shared/coordination/schemas.ts:609` 与 `shared/coordination/CONTRACT.md:12` 明确「**不走 RPC，不经 zod 序列化**」；§8.3 CLI 清单（L248–258）没有给任何注入接口或通道。
- **实际落地**：
  - `bootstrap/src/session-coordination/index.ts:67-137` 只缓存了 `executionAvailable`/`leaderWorkspaceRealPath`，没有创建或包装任何 `ExecutionPort`。
  - `turn.ts:896-915` 只注入 `coordinationExecutionRoot`；`bash.ts:558-583` 仍把请求交给普通 `context.executionPort`（`NodeExecutionAdapter`，`adapters/src/exec/node-execution-adapter-run.ts:399-402` 注释写明「sandbox 撤除后」）。
  - 也就是说：组长 Bash 只被改了 cwd，**没有禁网、没有只读根、没有允许目录限制、没有进程树保证**，可以写副本外的任意路径、访问网络、拉起后台进程。
- **本质原因**：隔离端口在 Host 进程，`ExecutionPort` 在 CLI 进程，两者跨进程且没有契约；C 规格只写了「包装注入」没有定义通道，实施时被跳过。
- **建议**：D0 先补通道（见 §5.3 的 `bridgeRunLeaderCommand` 与 §4.1 的握手字段），并把它列为 D 开工前的硬门禁。

#### G2（已知限制）`processTreeExited === false` 无后续确认通道，资源槽位可能被永久占用

> 历史调研快照注：下文「规格要求直到端口确认结束」的旧引用已过期；最新 C 规格 §3.6/§5 已明确端口没有事后复查接口，现状收口为「续心跳等待取消 → `process_tree_not_exited`/`lease_expired` 转 `needs_review`」，D0 仍建议补 `reconcile`。

- **规格要求（历史记录）**：§3.5/§3.6 要求「未结束则保持租约、下一次 tick 继续等待，直到端口确认结束或取消」「延迟退出时租约不释放、确认后按序释放」。
- **实际落地**：`work-order-runtime.ts:535-539` 收到 `processTreeExited !== true` 后把 `entry.unconfirmed=true` 直接 return，步骤保持 `running`；`tickGroup`（`work-order-runtime.ts:773-782`）只对仍 `active` 的条目续心跳，而 `CoordinationExecutionIsolationPort.run()`（`shared/schemas.ts:642-645`）是一次性 Promise，**没有再次查询或确认的接口**。
- **后果**：只要不人工取消，`active` 条目 + 心跳会一直续下去，`heavy:1` 资源池被永久占满；取消后（`work-order-runtime.ts:269-282`）转 `needs_review`，仍要等 60s TTL 才释放（测试 `coordination-roundtable-c.test.ts:1054-1067` 正是这么断言的）。
- **建议**：端口扩展 `reconcile`（见 §5.5）并把 `runToken` 落库；或明确改契约为「`processTreeExited=false` 立即记 `needs_review` + 保持租约直到 TTL，不再声称等待确认」。推荐前者，D3 的 RT15 对账也要用同一机制。

#### G3（已对齐）`memberExecution` 下发条件与 §3.10

> 历史调研快照注：该偏差已消除。最新 C 规格 §3.10 与实现一致（对启用组的启用非组长成员下发；满足 delegated/active/auto/execution.available 才为 `isolated`，否则 `read_only`；非成员或 `enabled=false` 不下发），并以「`stateCache.isLeader !== true`」保证组长协调来源轮不被误伤。

- **规格（已更新）**：§3.10 对非组长、属于启用且 `status='active'` 组、且成员 `enabled=true` 的会话返回 `memberExecution`；仅当 `delegated + state='active' + controlMode='auto' + execution.available` 时为 `isolated`，否则 `read_only`。
- **实际落地**：`tool-service.ts` 与最新 §3.10 一致；CLI 成员写入边界增加了组长身份排除。

#### G4（风险放大）组长 Bash 允许后台执行与 `dangerouslyDisableSandbox`

- `leader-policy.ts:98-99` 对 `Bash` 只按工具名放行，不看输入；`bash.ts:558-583` 仍透传 `input.run_in_background` 与 `input.dangerouslyDisableSandbox`。
- 即使 G1 补了 Host 桥执行，也必须定契约：**协调委派/组长执行一律前台、忽略或拒绝 `dangerouslyDisableSandbox`**（否则模型可自行关闭隔离），并且后台进程不在 `run()` 的「整棵进程树结束」保证内。
- 另外 C 组长 Bash 目前不经过资源租约（蓝图 §5.3 要求「统筹临时命令」也经设备资源准入），D0 建议一起补：经 Host 桥执行时同步申请/释放 `heavy` 槽位。

#### G5（结构缺口）受管副本不能随基线前移刷新

- `leader-workspace.ts:121-133` 只要记录 `ready` 且目录存在就直接复用，不会检查源仓库 `HEAD` 是否已前移；目录缺失才重建。
- D 阶段必须固定「目标基线」并在基线前移时让旧候选失效、重建候选（RT14/RT15）。当前没有 `refresh`/`rebaseTo(commit)` 入口，也没有记录基线的变更事件。
- 建议：`ensureLeaderWorkspace(group, { expectedBaseCommit?, refresh?: boolean })` 或独立的 `prepareCandidateWorkspace`；旧记录保留历史，不覆盖原 `base_commit`。

#### G6（结构缺口）工单/步骤与候选版本、门禁版本、执行键无关联

- 迁移 0015 的 `coord_work_orders` 只有 `requested_by_session_id / resource_pool / waiting_reason / attempt_count / log_root`（`coordination-schema-v15.ts:5-11`），没有 `plan_id / candidate_id / execution_key / gate_config_version`；`coord_work_order_runs` 没有 `run_token`。
- 蓝图 §5.4 要求「同一批次版本、候选提交、门禁配置和执行环境对应一次有效收口，系统记录唯一执行键」；当前 `check` 工单只绑定 `checkId` 与受管副本当前工作树，无法证明「验证的是哪个 commit」。
- 这决定 D 的迁移 0016 必须补列并给唯一索引。

#### G7（结构缺口）检查配置批准按 `workspace_key` 全局共享

- `coord_check_configs` 主键是 `workspace_key`（`coordination-schema-v15.ts:33-40`），`getCheckConfigStatusForGroup` / `approveCheckConfigForGroup`（`check-config.ts:188-246`）都按组的 `workspaceKey` 读写。
- 同一工作区开多桌时，甲桌批准会同时成为乙桌的已批准版本；D 的「门禁版本」是候选执行键的一部分，需明确是「工作区级批准」还是「按组批准」。蓝图说「按配置版本」未细化，建议保持工作区级但把「批准时的集团/人/时间」记审计，并在候选上固定 `gate_config_version`。

#### G8（规格歧义）暂停期间的工单语义

- §3.5（L93）：「组暂停时不启动新工单、不推进下一步（已执行步骤可收尾）」；§4（L178）：「组暂停、结束、停用、换组长、移出成员时，已入队未开始的工单不再启动；运行中步骤按取消收口」。
- 实现取 §3.5：`tickGroup` 在 `pausedAt !== null` 时先续心跳/回收，再在 `work-order-runtime.ts:805` 直接 return；运行中步骤继续跑完；`pauseGroup`（`human-control.ts:267-302`）不调用 `cancelGroupWorkOrders`，只有结束/停用/换组长/移出/停止工作会调用。
- D 阶段处理返修/落地时必然要再次遇到「暂停是否取消在途」，必须先统一文本与实现（建议：暂停只阻止新步骤，在途步骤允许收尾但不再落新步骤；落地与合并步骤不允许在暂停期间启动）。

#### G9（次要）能力字段与类型清理

- `getCapabilities`（`human-service.ts:221-238`）的 `executionAvailable = coordinationEnabled && probe.available`，不含组模式；`getExecutionStatus` 才按组算 `probe.available && group.mode === 'delegated'`。全局能力与组能力口径不同，UI 与桥各自解释，D 新增 `integrationAvailable` 时要统一口径。
- `execution-contracts.ts:191-204` 的 `ISessionCoordinationRoundtableCCommands` 没有被 `contract.ts` 的 `ISessionCoordinationCommandService` 继承，属于重复定义（实际方法写在 `contract.ts:224-239`）。
- `work-order-engine.ts` 中 `freeze` 类常量与 `repo/execution.ts` 里的 `mapRun` 等存在轻微重复，不属于阻塞项，但 D 新增同构字段时容易漂移。

---

## 4. 下一阶段必须先定下来的契约项

### 4.1 命名与协议命令

| 类别         | 必须定下的命名                   | 草案（见第 5 节）                                                                                                                                                            |
| ------------ | -------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 实体 ID      | 计划 / 候选 / 落地 / 输入        | `plan-<uuid>` / `cand-<uuid>` / `land-<uuid>` / `in-<uuid>`                                                                                                                  |
| 工单类型     | 新增 `merge`、`land`             | `coordinationWorkOrderKindSchema = command\|check\|merge\|land`                                                                                                              |
| `recipeId`   | 两类新工单的稳定配方名           | `builtin:merge`、`builtin:land`                                                                                                                                              |
| 工具         | 统筹只读/冲突处理                | `CoordGetIntegration`、`CoordResolveIntegrationConflict`（可选 `CoordProposeIntegration`）                                                                                   |
| 反向协议     | tool action 与桥 action          | `sessionCoord/getIntegration`、`sessionCoord/resolveIntegrationConflict`、`sessionCoord/bridgeRunLeaderCommand`（对应 `zcodeProtocolMethods.sessionCoordGetIntegration` 等） |
| 人类管理接口 | 读状态、授权、撤授权、决策、取消 | `getIntegrationStatus`、`authorizeLanding`、`revokeLandingAuthorization`、`submitIntegrationDecision`、`cancelIntegration`                                                   |
| 协议方法总数 | C=17（13 工具+4 桥）→ D 数量     | 最小 15 工具 + 5 桥 = 20；含 `proposeIntegration` 则 21                                                                                                                      |
| 执行键       | 唯一收口键                       | `executionKey = sha256(stableStringify({ planVersion, candidateCommit, gateConfigVersion, baseCommit, isolationKind }))`                                                     |
| 分支/提交    | 候选如何进入受管副本             | 候选提交为受管副本内的本地提交（不新增远端分支）；输入提交必须已在源仓库或可 `git fetch --no-tags` 取到                                                                      |

### 4.2 字段与状态机

- 三张新事实表：`coord_integration_plans`（按 `(group_id, version)` 保留历史）、`coord_integration_inputs`、`coord_candidates`、`coord_landings`（见 §5.6）。
- 三个状态机：计划（collecting → merging → merge_conflict → verifying → verified → rework_pending/pending_landing → landing → landed/landed_recheck_failed → stale/cancelled/blocked）、候选（building → ready → verifying → verified/failed/needs_review/superseded/invalidated）、落地（pending_authorization → pending_landing → landing → landed/landed_recheck_failed/blocked/needs_review）。
- 现有 `coord_work_orders` 状态机不扩枚举；`merge`/`land` 工单走同一套 `queued|waiting_resource|running|succeeded|failed|needs_review|cancelled`，结果落 `result_code`。

### 4.3 错误码与结果码

- 顶层 `CoordinationErrorCode` 保持 9 个（`disabled|forbidden|invalid_input|conflict|not_found|rate_limited|unavailable|quota_exceeded|internal_error`），**新增 `outcome_unknown`** 专表「结果未知，先对账」（蓝图 §接口顺序要求响应区分「结果未知」）。
- 领域原因统一进 `coordinationIntegrationReasonSchema`（下表），不再往顶层错误码里堆业务词；界面按 reason 映射 i18n，未知 reason 回退通用文案。
- `WORK_ORDER_RESULT_CODES` 追加：`merge_conflict`、`merge_failed`、`commit_missing`、`baseline_changed`、`gate_changed`、`landing_blocked`、`landing_unknown`、`landing_recheck_failed`。

### 4.4 所有权与唯一写者

| 事实                                     | 唯一所有者/写入方                                                | 说明                                                            |
| ---------------------------------------- | ---------------------------------------------------------------- | --------------------------------------------------------------- |
| 集成计划、输入快照、候选、落地、授权记录 | Host（`repo/integration.ts` 事务）                               | 持组租约的 `integration-runtime` 推进；非持租窗口只读           |
| Git 提交/分支事实                        | 受管副本与目标工作树本身                                         | Host 只记录可核对的提交 ID，以回读结果为准                      |
| 门禁批准版本                             | Host（`coord_check_configs`，人类接口）                          | 候选固定 `gate_config_version`；模型无写入口                    |
| 落地执行                                 | Host 受控落地器（`land` 工单）                                   | 固定 argv，不接受模型参数；只在授权、基线、清洁度全部满足时执行 |
| 人类决策与授权                           | 人类管理接口（`coord_operations` 幂等 + `coord_decisions` 审计） | 统筹只能提议/报告，不能授权或替人决定                           |

### 4.5 失败语义（必须写进 D 规格）

| 场景                                       | 结果                                                                                                                            |
| ------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------- |
| 输入未齐 / 必需交付未到                    | 计划 `collecting`，不启动合并与验证                                                                                             |
| 输入提交取不到                             | `blocked` + `commit_missing`，不猜分支、不回退旧提交                                                                            |
| 试合冲突（机械可解）                       | `merge_conflict` + `conflictPaths`，保留冲突现场；统筹在副本内用 Bash/Edit 处理并 `resolveIntegrationConflict`                  |
| 业务行为互斥                               | `merge_conflict` + 人类决策请求；等 `submitIntegrationDecision`，不自动选边                                                     |
| 目标基线前移 / 门禁版本变化 / 输入变化     | 计划 `stale`，旧候选与验证结论失效，禁止用于落地                                                                                |
| 检查失败可归因到责任成员                   | `failureKind=code` → `rework_pending`，只向责任成员派返修（附失败步骤、文件、日志片段、复现与期望）；新提交到来生成新候选并复验 |
| 同一失败重复且无新线索                     | 停止自动返修，`blocked` + `rework_limit_reached`，请人处理                                                                      |
| 检查失败不可归因/环境问题                  | `blocked`/`needs_review`，不群发返修、不显示通过                                                                                |
| 授权缺失或含糊                             | `pending_landing` + `authorization_missing`（界面「已验证，待合入」），绝不自动合入                                             |
| 授权过期/目标分支或基线不一致              | `pending_landing` + `authorization_stale`，需重新授权                                                                           |
| 目标工作树脏 / 同名未跟踪 / 同名被忽略文件 | `blocked` + `dirty_worktree` / `untracked_conflict` / `ignored_conflict`，目标引用不变、草稿原样保留                            |
| 无法快进或仓库规则不允许                   | `pending_landing` + `non_fast_forward`，不强推、不 reset                                                                        |
| 落地前执行器退出                           | 未落地；重试前先对账，状态不明保持 `needs_review`                                                                               |
| 落地后、回执前执行器退出                   | `landing` + `outcome_unknown` → 对账读目标分支实际提交：等于候选记 `landed`，否则恢复；至多一次落地                             |
| 落地后复核失败                             | `landed_recheck_failed`，明示「已合入，复核失败」，不自动回滚                                                                   |
| 隔离不可用 / 资源不足                      | 不进入合并验证与落地；工单等待资源，绝不显示通过                                                                                |

---

## 5. `packages/shared` 契约草案（可直接落地）

> 以下均为**建议草案**，命名沿用现有 camelCase / `coord*` / `coordination*` 前缀；冻结前以 D 阶段 spec 为准。schema 全部使用 `z.strictObject`，与现有文件风格一致。

### 5.1 枚举与公开投影（追加到 `packages/shared/src/coordination/schemas.ts`）

```ts
// ── D 阶段：集成计划、候选与落地 ──

/** 工单类型扩展：merge（副本试合）、land（授权落地）由 Host 生成，不接受模型传 argv。 */
export const coordinationWorkOrderKindSchema = z.enum(["command", "check", "merge", "land"]);
export type CoordinationWorkOrderKind = z.infer<typeof coordinationWorkOrderKindSchema>;

export const coordinationIntegrationPlanStatusSchema = z.enum([
  "collecting", // 等待必需交付/输入快照未固定
  "merging", // 受管副本依次试合
  "merge_conflict", // 冲突现场保留，等统筹处理或人类决定
  "verifying", // 当前候选正式检查执行中
  "verified", // 仅当前候选通过正式检查才可为 true 语义，不等于可合入
  "rework_pending", // 可归因失败已派回责任成员
  "pending_landing", // 已验证，缺授权或目标条件不满足
  "landing", // 受控落地执行中
  "landed", // 已落地并回读确认
  "landed_recheck_failed", // 已合入但落地后复核失败（不回滚）
  "blocked", // 环境/基线/仓库规则阻塞
  "stale", // 基线/门禁/输入变化，旧结论失效
  "cancelled",
]);
export type CoordinationIntegrationPlanStatus = z.infer<
  typeof coordinationIntegrationPlanStatusSchema
>;

export const coordinationCandidateStatusSchema = z.enum([
  "building",
  "merge_conflict",
  "ready",
  "verifying",
  "verified",
  "failed",
  "needs_review",
  "superseded", // 被新候选替换
  "invalidated", // 基线/门禁/输入变化作废
]);
export type CoordinationCandidateStatus = z.infer<typeof coordinationCandidateStatusSchema>;

export const coordinationLandingStatusSchema = z.enum([
  "pending_authorization",
  "pending_landing",
  "landing",
  "landed",
  "landed_recheck_failed",
  "blocked",
  "needs_review",
  "cancelled",
]);
export type CoordinationLandingStatus = z.infer<typeof coordinationLandingStatusSchema>;

export const coordinationIntegrationFailureKindSchema = z.enum([
  "code", // 可归因到成员改动
  "environment", // 环境/依赖/资源问题
  "baseline_changed", // 目标基线变化
  "gate_changed", // 门禁版本变化/未批准
  "conflict", // 合并冲突
  "unknown",
]);
export type CoordinationIntegrationFailureKind = z.infer<
  typeof coordinationIntegrationFailureKindSchema
>;

/** 领域原因码：界面按它映射文案；未知值回退通用文案，不暴露内部 code。 */
export const coordinationIntegrationReasonSchema = z.enum([
  "inputs_incomplete",
  "commit_missing",
  "merge_conflict",
  "base_changed",
  "gate_missing",
  "gate_pending",
  "gate_changed",
  "check_failed",
  "check_parser_unsupported",
  "resource_waiting",
  "rework_limit_reached",
  "authorization_missing",
  "authorization_stale",
  "dirty_worktree",
  "untracked_conflict",
  "ignored_conflict",
  "non_fast_forward",
  "target_busy",
  "not_git",
  "target_branch_missing",
  "isolation_unavailable",
  "executor_lost",
  "outcome_unknown",
  "draft_recheck_failed",
]);
export type CoordinationIntegrationReason = z.infer<typeof coordinationIntegrationReasonSchema>;

export const coordinationIntegrationInputPublicSchema = z.strictObject({
  inputId: z.string(), // in-<uuid>
  order: z.number().int().positive(), // 1 起，试合顺序
  sessionId: z.string(),
  delegationId: z.string().optional(),
  commit: z.string(), // 交付提交 SHA（必填）
  branchName: z.string().optional(),
  status: z.enum(["pending", "merged", "conflict", "rework_required", "skipped"]),
  mergedCommit: z.string().optional(),
  createdAt: z.number(),
  updatedAt: z.number(),
});
export type CoordinationIntegrationInputPublic = z.infer<
  typeof coordinationIntegrationInputPublicSchema
>;

export const coordinationCandidatePublicSchema = z.strictObject({
  candidateId: z.string(), // cand-<uuid>
  planId: z.string(),
  planVersion: z.number().int().positive(),
  status: coordinationCandidateStatusSchema,
  baseCommit: z.string(),
  candidateCommit: z.string().optional(),
  gateConfigVersion: z.string().optional(),
  executionKey: z.string().optional(),
  inputCommits: z.array(z.string()),
  conflictPaths: z.array(z.string()),
  failureKind: coordinationIntegrationFailureKindSchema.optional(),
  createdAt: z.number(),
  updatedAt: z.number(),
});
export type CoordinationCandidatePublic = z.infer<typeof coordinationCandidatePublicSchema>;

export const coordinationLandingAuthorizationSchema = z.strictObject({
  targetBranch: z.string(),
  expectedBaseCommit: z.string(),
  planVersion: z.number().int().positive(),
  authVersion: z.number().int().positive(),
  authorizedBy: z.literal("human"),
  authorizedAt: z.number(),
});
export type CoordinationLandingAuthorization = z.infer<
  typeof coordinationLandingAuthorizationSchema
>;

export const coordinationLandingPublicSchema = z.strictObject({
  landingId: z.string(), // land-<uuid>
  planId: z.string(),
  candidateId: z.string(),
  planVersion: z.number().int().positive(),
  status: coordinationLandingStatusSchema,
  targetBranch: z.string(),
  beforeCommit: z.string().optional(),
  afterCommit: z.string().optional(),
  authorization: coordinationLandingAuthorizationSchema.optional(),
  blockedReason: coordinationIntegrationReasonSchema.optional(),
  resultCode: z.string().optional(),
  attempts: z.number().int().nonnegative(),
  startedAt: z.number().optional(),
  finishedAt: z.number().optional(),
  updatedAt: z.number(),
});
export type CoordinationLandingPublic = z.infer<typeof coordinationLandingPublicSchema>;

export const coordinationIntegrationPublicSchema = z.strictObject({
  planId: z.string(),
  groupId: z.string(),
  version: z.number().int().positive(),
  status: coordinationIntegrationPlanStatusSchema,
  failureKind: coordinationIntegrationFailureKindSchema.optional(),
  reason: coordinationIntegrationReasonSchema.optional(),
  inputs: z.array(coordinationIntegrationInputPublicSchema),
  candidate: coordinationCandidatePublicSchema.optional(),
  landing: coordinationLandingPublicSchema.optional(),
  reworkDelegationId: z.string().optional(),
  createdAt: z.number(),
  updatedAt: z.number(),
});
export type CoordinationIntegrationPublic = z.infer<typeof coordinationIntegrationPublicSchema>;
```

现有投影追加（保持可选，兼容旧 Host / 旧 UI）：

```ts
// coordinationWorkOrderPublicSchema 追加可选字段
  planId: z.string().optional(),
  planVersion: z.number().int().positive().optional(),
  candidateId: z.string().optional(),
  executionKey: z.string().optional(),
  gateConfigVersion: z.string().optional(),

// CoordinationRoundtableSnapshot 追加
  /** D 阶段：当前集成计划（候选/落地）；旧 Host 不返回。 */
  integration: coordinationIntegrationPublicSchema.optional(),

// CoordinationCapabilities 追加
  /** D 阶段能力握手：Host 支持集成计划/试合/落地；旧 Host 缺省按 false。 */
  integrationAvailable: z.boolean().optional(),
```

### 5.2 模型工具输入/输出

```ts
/** D 阶段：读取当前集成计划、候选与落地状态（只读）。 */
export const coordGetIntegrationInputSchema = z.strictObject({
  planId: z.string().min(1).max(200).optional(),
});
export const coordGetIntegrationResultSchema = z.strictObject({
  integration: coordinationIntegrationPublicSchema.optional(),
});
export type CoordGetIntegrationInput = z.infer<typeof coordGetIntegrationInputSchema>;
export type CoordGetIntegrationOutput = z.infer<typeof coordGetIntegrationResultSchema>;

/** D 阶段：统筹处理机械冲突后通知 Host 复核冲突现场（不提交 argv / 路径）。 */
export const coordResolveIntegrationConflictInputSchema = z.strictObject({
  rationale: rationaleSchema,
  planId: z.string().min(1).max(200),
  resolution: z.enum(["resolved", "needs_human"]),
  note: z.string().trim().max(1000).optional(),
});
export const coordResolveIntegrationConflictResultSchema = z.strictObject({
  integration: coordinationIntegrationPublicSchema,
});
export type CoordResolveIntegrationConflictInput = z.infer<
  typeof coordResolveIntegrationConflictInputSchema
>;
export type CoordResolveIntegrationConflictOutput = z.infer<
  typeof coordResolveIntegrationConflictResultSchema
>;

/** 可选（最小集可不做）：统筹提交合并顺序/必需输入；目标分支与授权只能由人类接口写。 */
export const coordProposeIntegrationInputSchema = z.strictObject({
  rationale: rationaleSchema,
  order: z
    .array(
      z.strictObject({
        sessionId: z.string().min(1).max(4096),
        delegationId: z.string().min(1).max(200).optional(),
        commit: z
          .string()
          .regex(/^[0-9a-f]{7,64}$/i)
          .optional(),
      }),
    )
    .min(1)
    .max(50),
});
export const coordProposeIntegrationResultSchema = z.strictObject({
  integration: coordinationIntegrationPublicSchema,
});
export type CoordProposeIntegrationInput = z.infer<typeof coordProposeIntegrationInputSchema>;
export type CoordProposeIntegrationOutput = z.infer<typeof coordProposeIntegrationResultSchema>;
```

### 5.3 桥 action 与协议方法（D0 核心）

```ts
// ── 桥 action：组长 Bash 经 Host 隔离端口执行（解决 G1） ──

/** CLI 把已解析好的 argv（shell 由 CLI 按会话 shell 选择构造，不经字符串二次拼接）交给 Host。 */
export const coordBridgeRunLeaderCommandInputSchema = z.strictObject({
  argv: z
    .array(
      z
        .string()
        .min(1)
        .max(4000)
        .refine((item) => !item.includes("\0"), "argv 参数不能包含 NUL 字符"),
    )
    .min(1)
    .max(50),
  /** 相对受管副本根的 cwd；默认 "."；Host 仍做副本内解析与 realpath 校验。 */
  cwd: z
    .string()
    .min(1)
    .max(4096)
    .refine(isSafeRelativeWorkOrderCwd, "cwd 必须是受管副本内的相对路径")
    .optional(),
  timeoutMs: z.number().int().min(1000).max(3_600_000),
});
export const coordBridgeRunLeaderCommandResultSchema = z.strictObject({
  status: z.enum(["exited", "timed_out", "cancelled", "spawn_failed"]),
  exitCode: z.number().int().nullable(),
  signal: z.string().nullable().optional(),
  stdout: z.string(),
  stderr: z.string(),
  processTreeExited: z.boolean(),
  startedAt: z.number(),
  finishedAt: z.number(),
});
export type CoordBridgeRunLeaderCommandInput = z.infer<
  typeof coordBridgeRunLeaderCommandInputSchema
>;
export type CoordBridgeRunLeaderCommandOutput = z.infer<
  typeof coordBridgeRunLeaderCommandResultSchema
>;
```

协议与握手字段：

```ts
// coordinationProtocol 追加（按最小集）：
//   getIntegration: "sessionCoord/getIntegration"
//   resolveIntegrationConflict: "sessionCoord/resolveIntegrationConflict"
//   bridgeRunLeaderCommand: "sessionCoord/bridgeRunLeaderCommand"
// 可选：proposeIntegration: "sessionCoord/proposeIntegration"
//
// packages/shared/src/zcode-protocol/index.ts 的 zcodeProtocolMethods 同步追加：
//   sessionCoordGetIntegration
//   sessionCoordResolveIntegrationConflict
//   sessionCoordBridgeRunLeaderCommand
//   （可选 sessionCoordProposeIntegration）

// CoordinationControlMethods 追加：
//   getIntegration(trusted, input): Promise<CoordGetIntegrationOutput>
//   resolveIntegrationConflict(trusted, input): Promise<CoordResolveIntegrationConflictOutput>
//   （可选 proposeIntegration）

// CoordinationBridgeClient 追加：
//   runLeaderCommand(input: CoordBridgeRunLeaderCommandInput, options?: { signal?: AbortSignal }):
//     Promise<CoordBridgeRunLeaderCommandOutput>

// coordBridgeResolveResultSchema.execution 追加能力握手（版本协商必需）：
  leaderCommandViaHost: z.boolean().optional(),
// 旧 Host（C）没有该字段 → 新 CLI 必须按 false 处理并隐藏/拒绝组长 Bash，
// 不能回退到本地无隔离执行（fail-closed）。

// CoordBridgeResolveOutput 其他追加（可选）：
  integration: z
    .strictObject({
      available: z.boolean(),
      planId: z.string().optional(),
      status: coordinationIntegrationPlanStatusSchema.optional(),
    })
    .optional(),
```

> CLI 接入要点：`bash.ts` 在存在 `coordinationExecutionRoot` 时改走 `context.coordination.bridge.runLeaderCommand`（不再走 `context.executionPort.run`）；强制前台，忽略 `dangerouslyDisableSandbox` 与 `run_in_background`；`LeaderStateCache` 增加 `leaderCommandViaHost?: boolean`。`leaderMemory` 与 `stateCache` 仍只由成功的 `bridgeResolve` 整体改写。

### 5.4 人类管理接口（`ISessionCoordinationCommandService` 追加）

```ts
export const getIntegrationStatusInputSchema = z.strictObject({
  groupId: z.string().min(1),
});
export const authorizeLandingInputSchema = z.strictObject({
  groupId: z.string().min(1),
  planId: z.string().min(1).max(200),
  planVersion: z.number().int().positive(),
  targetBranch: z.string().min(1).max(300),
  expectedBaseCommit: z.string().regex(/^[0-9a-f]{7,64}$/i),
  rationale: z.string().trim().max(500).optional(),
});
export const revokeLandingAuthorizationInputSchema = z.strictObject({
  groupId: z.string().min(1),
  planId: z.string().min(1).max(200),
  rationale: z.string().trim().max(500).optional(),
});
export const submitIntegrationDecisionInputSchema = z.strictObject({
  groupId: z.string().min(1),
  planId: z.string().min(1).max(200),
  decision: z.enum(["accept_recommendation", "request_rework", "cancel_integration"]),
  note: z.string().trim().min(1).max(1000),
  rationale: z.string().trim().max(500).optional(),
});
export const cancelIntegrationInputSchema = z.strictObject({
  groupId: z.string().min(1),
  planId: z.string().min(1).max(200),
  rationale: z.string().trim().max(500).optional(),
});
export const coordinationIntegrationStatusResultSchema = z.strictObject({
  integration: coordinationIntegrationPublicSchema.nullable(),
});
```

对应 `ISessionCoordinationCommandService` 方法名：

- `getIntegrationStatus({ groupId }) → { integration: CoordinationIntegrationPublic | null }`
- `authorizeLanding({ groupId, planId, planVersion, targetBranch, expectedBaseCommit, rationale? }) → { integration }`
- `revokeLandingAuthorization({ groupId, planId, rationale? }) → { integration }`
- `submitIntegrationDecision({ groupId, planId, decision, note, rationale? }) → { integration }`
- `cancelIntegration({ groupId, planId, rationale? }) → { integration }`

> 人类写接口沿用 `operationId` / `coord_operations` 幂等与 `coord_decisions` 审计；`authorizeLanding` 必须校验 `planVersion` 与 `expectedBaseCommit` 等于当前计划快照，否则 `conflict`（授权过期走 `authorization_stale`）。

### 5.5 端口类型扩展（Host 内部，`shared/coordination/schemas.ts`）

```ts
/** 隔离执行结果追加可核对 token：未确认进程树退出时，后续用 token 再对账。 */
export interface CoordinationIsolationRunResult {
  status: "exited" | "timed_out" | "cancelled" | "spawn_failed";
  exitCode: number | null;
  signal?: string | null;
  stdout: string;
  stderr: string;
  processTreeExited: boolean;
  startedAt: number;
  finishedAt: number;
  /** D0：端口在 run 开始时生成，processTreeExited=false 时 Host 落库并用于 reconcile。 */
  runToken?: string;
}

/** D0：进程树再对账结果。 */
export type CoordinationIsolationReconcileResult = "exited" | "still_running" | "unknown";

export interface CoordinationExecutionIsolationPort {
  probe(): Promise<CoordinationIsolationProbe>;
  run(input: CoordinationIsolationRunInput): Promise<CoordinationIsolationRunResult>;
  /** D0：可选；端口无法再确认时返回 unknown，由 Host 按 needs_review + TTL 回收处理。 */
  reconcile?(input: { runToken: string }): Promise<CoordinationIsolationReconcileResult>;
}
```

`CoordinationResourceAdmissionPort` 不改形状；D 的 `merge` / `land` / 组长桥命令统一申请 `heavy` 池（是否需要独立 `landing` 池留作开放问题）。

### 5.6 迁移 0016 草案（`packages/services/src/session/tasksDatabase/coordination-schema-v16.ts`）

建议表结构（列名与现有 snake_case 保持一致）：

| 表                           | 关键列                                                                                                                                                                                                                                                                                                                         | 约束/索引                                                                                   |
| ---------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------- |
| `coord_integration_plans`    | `plan_id TEXT`、`group_id TEXT`、`version INTEGER`、`status TEXT`、`target_branch TEXT`、`base_commit TEXT`、`gate_config_version TEXT`、`failure_kind TEXT`、`reason TEXT`、`rework_delegation_id TEXT`、`created_at`、`updated_at`                                                                                           | `PRIMARY KEY (plan_id)`、`UNIQUE (group_id, version)`                                       |
| `coord_integration_inputs`   | `input_id TEXT`、`plan_id TEXT`、`plan_version INTEGER`、`order_index INTEGER`、`session_id TEXT`、`delegation_id TEXT`、`commit_sha TEXT`、`branch_name TEXT`、`status TEXT`、`merged_commit TEXT`、`created_at`、`updated_at`                                                                                                | `PRIMARY KEY (input_id)`、`UNIQUE (plan_id, order_index)`                                   |
| `coord_candidates`           | `candidate_id TEXT`、`plan_id TEXT`、`plan_version INTEGER`、`status TEXT`、`base_commit TEXT`、`candidate_commit TEXT`、`gate_config_version TEXT`、`execution_key TEXT`、`input_commits_json TEXT`、`conflict_paths_json TEXT`、`failure_kind TEXT`、`created_at`、`updated_at`                                              | `PRIMARY KEY (candidate_id)`、`UNIQUE (execution_key)`、`INDEX (plan_id, created_at)`       |
| `coord_landings`             | `landing_id TEXT`、`plan_id TEXT`、`candidate_id TEXT`、`plan_version INTEGER`、`group_id TEXT`、`status TEXT`、`target_branch TEXT`、`authorization_json TEXT`、`before_commit TEXT`、`after_commit TEXT`、`blocked_reason TEXT`、`result_code TEXT`、`attempts INTEGER DEFAULT 0`、`started_at`、`finished_at`、`updated_at` | `PRIMARY KEY (landing_id)`、`UNIQUE (group_id, plan_version, candidate_id)`（至多一次落地） |
| `coord_work_orders` 追加     | `plan_id TEXT`、`plan_version INTEGER`、`candidate_id TEXT`、`execution_key TEXT`、`gate_config_version TEXT`                                                                                                                                                                                                                  | `PRAGMA table_info` 判存在后 `ALTER`                                                        |
| `coord_work_order_runs` 追加 | `run_token TEXT`                                                                                                                                                                                                                                                                                                               | 同上                                                                                        |

迁移登记：`migrations.ts` id `0016_session_coordination_roundtable_d`，`touchedTables: ["coord_integration_plans", "coord_integration_inputs", "coord_candidates", "coord_landings", "coord_work_orders", "coord_work_order_runs"]`；导出 `applyCoordinationRoundtableDMigration` 与 `COORDINATION_ROUNDTABLE_D_CHECKSUM_INPUT`。存量组不预置计划，C 数据不动。

### 5.7 业务与协议命名汇总（必须冻结）

- **工具**：`CoordGetIntegration`（只读，method `getIntegration`）、`CoordResolveIntegrationConflict`（写，method `resolveIntegrationConflict`）；可选 `CoordProposeIntegration`。
- **advisory 禁止清单**：`COORD_ADVISORY_FORBIDDEN_TOOL_NAMES` 追加 `CoordResolveIntegrationConflict`、`CoordProposeIntegration`（`CoordGetIntegration` 保持只读可用）。
- **协议**：`coordinationProtocol` 追加 `getIntegration`、`resolveIntegrationConflict`、`bridgeRunLeaderCommand`（+ 可选 `proposeIntegration`）；`zcodeProtocolMethods` 同名 Pascal 化 `sessionCoordGetIntegration` 等。
- **错误码**：`CoordinationErrorCode` 追加 `outcome_unknown`；角色/权限/冲突沿用 `forbidden` / `conflict` / `unavailable` / `invalid_input` / `not_found` / `disabled`。
- **`result_code` 追加**：`merge_conflict`、`merge_failed`、`commit_missing`、`baseline_changed`、`gate_changed`、`landing_blocked`、`landing_unknown`、`landing_recheck_failed`。
- **`LeaderStateCache` 追加**：`leaderCommandViaHost?: boolean`、`integrationAvailable?: boolean`（只做工具可见性/路由，安全边界在 Host）。
- **策略追加建议**：`maxReworkAttempts`（默认 2，只能收紧）、`landingRecheckEnabled`（默认 true？需产品拍板）、`mergeTimeoutMs`（默认与 `workOrderStepTimeoutMs` 同）、`maxIntegrationInputs`（默认 20）。

---

## 6. 状态机、所有权与失败语义

### 6.1 计划 / 候选 / 落地状态机

```mermaid
stateDiagram-v2
    [*] --> collecting: 计划创建/新版本
    collecting --> merging: 必需输入到齐并固定快照
    merging --> merge_conflict: 试合冲突
    merging --> verifying: 全部输入试合成功生成候选
    merge_conflict --> merging: 冲突已解决/人类决策
    merge_conflict --> rework_pending: 需责任成员修复
    verifying --> verified: 正式检查全部通过
    verifying --> rework_pending: 可归因代码失败
    verifying --> blocked: 环境/不可归因/重复失败
    rework_pending --> collecting: 新提交到达，生成新计划版本
    verified --> pending_landing: 缺授权或目标条件不满足
    pending_landing --> landing: 人类授权且全部前置条件满足
    landing --> landed: 落地并回读确认
    landing --> landed_recheck_failed: 已合入但复核失败
    landing --> blocked: 前置条件失效/被拒
    landing --> pending_landing: 授权过期/基线变化
    verified --> stale: 基线/门禁/输入变化
    collecting --> cancelled: 人类取消/结束圆桌
    merging --> cancelled
    verifying --> cancelled
    rework_pending --> cancelled
    pending_landing --> cancelled
    landed --> [*]
    landed_recheck_failed --> [*]
    cancelled --> [*]
```

候选状态变化：`building → ready → verifying → verified`；冲突 `merge_conflict`；失败 `failed`；需核实 `needs_review`；新候选生成时旧候选 `superseded`；基线/门禁/输入变化时 `invalidated`。**任何 `verified` 只对同一个 `(planVersion, candidateCommit, gateConfigVersion, baseCommit, executionKey)` 有效**。

### 6.2 落地时序（含回执丢失对账）

```mermaid
sequenceDiagram
    actor U as 用户
    participant H as Host（integration-runtime / 受控落地器）
    participant C as 受管副本（leader workspace）
    participant T as 目标工作树
    U->>H: authorizeLanding(planId, planVersion, targetBranch, expectedBaseCommit)
    H->>H: 事务校验：计划=verified、候选未失效、授权绑定 planVersion+base
    H->>H: 入队 land 工单（固定 argv，不接受模型参数）
    H->>C: 读取候选提交与门禁证据
    H->>T: 校验基线、清洁度、同名未跟踪/忽略文件、无占写
    alt 任一条件失效
        H-->>U: pending_landing / blocked（目标引用不变）
    else 条件满足
        H->>T: git merge --ff-only --no-overwrite-ignore <candidateCommit>
        H->>T: 回读 HEAD，记录 before/after 提交
        alt 回读前/后进程丢失
            Note over H: 状态记为 landing + outcome_unknown<br/>下次只做对账，不重放
        else 回读成功
            H->>H: 落地后可选复核
            H-->>U: landed 或 landed_recheck_failed（已合入，复核失败，不回滚）
        end
    end
```

### 6.3 不变式

- **唯一事实源**：集成计划/输入/候选/落地/授权全部落 `tasks-index.sqlite`（迁移 0016），唯一写者 `repo/integration.ts` 事务；Git 提交与目标分支以实际仓库回读为准。
- **旧结论不复用**：基线前移、门禁版本变化、输入变化任一项发生即 `stale`，旧候选不得用于落地；新计划版本不继承旧 `verified`。
- **至多一次落地**：`coord_landings (group_id, plan_version, candidate_id)` 唯一；落地前/落地后崩溃都先对账再决定；不靠超时推进状态。
- **授权绑定**：授权必须携带 `planVersion + targetBranch + expectedBaseCommit`；计划版本/目标分支/基线任一变化或 `revokeLandingAuthorization`/换组长/停用/结束都使授权失效；统筹没有授权入口。
- **不破坏用户现场**：只允许 `git merge --ff-only --no-overwrite-ignore`；不推送、不强推、不 reset、不搬走未跟踪/被忽略文件；条件不满足停在 `pending_landing`。
- **返修有边界**：只对 `failureKind=code` 且能定位到责任成员的失败返修；附证据；同一失败重复且无新线索停止循环交人。
- **人工轮不变**：D 新增的能力不改变普通会话与人工轮；成员写入边界仍按 C 契约。
- **撤权优先**：结束/停用/换组长/移出成员时取消未开始工单、中止在途步骤，并使进行中的合并/落地停在安全边界（见 §4.5）。

---

## 7. 实现落点、顺序与风险

### 7.1 预计触碰的文件（只读盘点，未修改）

**Shared（先改，其他块并行依赖）**

- `packages/shared/src/coordination/schemas.ts`：D 枚举、投影、工具 schema、桥 schema、端口扩展。
- `packages/shared/src/coordination/contract.ts`：`coordinationProtocol` 扩 entry、`CoordinationControlMethods`、`CoordinationBridgeClient.runLeaderCommand`、`LeaderStateCache`、`LeaderMemory`（如需）。
- `packages/shared/src/zcode-protocol/index.ts`：`zcodeProtocolMethods` 追加 3–4 个 `sessionCoord*`。
- `packages/shared/src/coordination/CONTRACT.md`：协议数量、桥 action 固定数量的规则改写。

**Host（`packages/services`）**

- 迁移：`src/session/tasksDatabase/coordination-schema-v16.ts`、`migrations.ts`（登记 0016）。
- 新增：`src/session-coordination/integration-contracts.ts`、`integration-engine.ts`、`integration-runtime.ts`、`landing-engine.ts`、`repo/integration.ts`、`human-integration.ts`、`integration-tools.ts`。
- 改动：`work-order-engine.ts`（kind `merge`/`land`、候选绑定、`recipeId`）、`work-order-runtime.ts`（`run_token`、reconcile、候选/门禁/基线执行前校验）、`execution-isolation.ts`（`runToken`、`reconcile`、落地步骤 allowedRoots）、`leader-workspace.ts`（基线刷新/重建）、`human-service.ts` / `human-projection.ts` / `human-public.ts` / `roundtable-query.ts`、`contract.ts`、`reverseRpc.ts`、`tool-service.ts`、`tool-service.ts` 桥 handler、`runtime.ts`（tick 接入 integration/landing）、`node.ts`（装配与 options 扩展）、`index.ts`。
- 测试：`test/coordination-roundtable-d.test.ts`，登记 `scripts/engineering-test-files.json`。

**CLI（`apps/zcode-cli`）**

- `bootstrap/src/session-coordination/index.ts`：`stateCache.leaderCommandViaHost`、桥 `runLeaderCommand`（带 AbortSignal）、`resolve` 结果字段。
- `core/src/tool/coordination/index.ts`：D 工具定义（`CoordGetIntegration` / `CoordResolveIntegrationConflict`）、`COORD_ADVISORY_FORBIDDEN_TOOL_NAMES` 追加。
- `core/src/tool/handlers/bash.ts`：存在 `coordinationExecutionRoot` 时走 Host 桥执行；拒绝后台与 `dangerouslyDisableSandbox`。
- `core/src/runtime/methods/turn.ts`、`turn-tool-visibility.ts`、`turn-loop-state.ts`、`turn-tools.ts`、`streaming-tool-coordinator.ts`、`core/src/tool/types.ts`、`executor/{types.ts,call-runner.ts}`、`streaming-tool-coordinator.ts`：`leaderCommandViaHost` / 新能力透传。
- `core/src/hooks/session-coordination.ts`、`leader-policy.ts`：新工具放行/拒绝；Bash 仍只在 `executionAvailable && leaderWorkspaceRealPath && leaderCommandViaHost` 时放行。
- 测试：`core/test/coordination-leader-guard.test.ts`、`coordination-tools-contract.test.ts`、`bootstrap/tests/coordination-bridge.test.ts` 等。

**UI（`packages/ui`）**

- 新增：`src/roundtable/integrationPure.ts`（派生视图，避免 `pure.ts` 超过 800 行）、`RoundtableIntegrationPanel.tsx`、`RoundtableIntegrationDialogs.tsx`（冲突决策/授权）、`roundtable-d.test.ts`。
- 改动：`contract.ts`、`operations.ts`、`errorIds.ts`、`RoundtableDetailsPane.tsx`、`RoundtableWorkspace.tsx`，10 个 `i18n/locales/*.ts`（新 key 前缀 `roundtable.integration.*`、`roundtable.landing.*`）。

**Spec / 文档**

- 新增 `packages/services/spec/session-coordination-roundtable-d.md`（实施规格 + 冻结契约；本文是其输入）。
- 修订 C 规格或新增 errata：G1/G2/G8（G3 已随 §3.10 对齐而关闭；G1 已落入 C 规格 §9 Errata，由 D0 清账）。

### 7.2 建议实施顺序

1. **先冻结 D 规格**：以本文 §4/§5 为底稿，明确「最小集 vs 可选」、开放问题拍板，同步修订 C 规格的 G1/G2/G8 表述（G3 已关闭）。
2. **Shared 契约 + 契约测试**：`schemas.ts` / `contract.ts` / `zcode-protocol`；先写 schema 单测（含旧字段缺省兼容）。
3. **D0 C 收口**（独立提交，便于单独回归）：
   - `bridgeRunLeaderCommand` + `leaderCommandViaHost` 握手 + CLI `bash.ts` 路由/前台限制 + Host 资源租约；
   - 隔离端口 `runToken` / `reconcile` + 迁移列 + runtime 续查；
   - `memberExecution` 条件、暂停语义二选一落代码与测试；
   - 受管副本基线刷新入口。
4. **Host 迁移 0016 + 集成引擎 + 试合工单**：计划和输入快照、候选生成、冲突路径、`merge` 工单、`resolveIntegrationConflict`；`runtime.tickGroup` 接入 `integrationRuntime.tickGroup`。
5. **候选验证与返修**：工单绑定 `candidate_id`/`execution_key`/`gate_config_version`；失败分类、返修委派（复用 `CoordDelegate` `followup` + `requirement.kind=code`）、重复失败停止。
6. **授权落地与对账**：人类授权/撤授权/决策接口、`land` 工单与固定 argv、前置条件与回读、`outcome_unknown` 对账、可选落地后复核；UI 随之接入（可并行）。
7. **UI 投影与文案**、**RT13–RT16 回归**、根/CLI 类型检查与 lint、架构检查、独立审计（重点审越权授权、重复落地、误报通过、旧候选复用、人工轮误伤）。

### 7.3 风险点

- **基线风险**：C 全部在工作区未提交，且存在并行门禁修复；D 开工前应先固定 C 基线，D0 与 D1 分提交，避免混入别人的改动。
- **真实 Git 落地是唯一不可逆副作用**：目标分支是用户主工作树；必须用固定 argv、前置条件事务、回读、禁推/禁 reset；测试用临时 Git 仓库，真实环境验证前先备份与灰度。
- **Windows 开发机无法真实执行 bwrap / sandbox-exec**：G1 的隔离通道、`reconcile` 与 RT15 只能在 fake 端口下验证参数与状态机；真实 Linux/macOS 隔离必须列入发布前验证（C 已遗留同类风险）。
- **行数红线**：`repo/execution.ts`（已 825 行）、`work-order-engine.ts`（724 行）、`human-service.ts`（844 行+）、`RoundtableWorkspace.tsx`（690 行）、`pure.ts`（697 行）都接近或超过 800 行上限；D 必须新建文件，不要继续堆。
- **协议兼容**：`coordinationProtocol` 是严格 schema。旧 Host + 新 CLI、新 Host + 旧 CLI 都要跑：新能力一律可选字段 + capability 握手；`leaderCommandViaHost` 缺省按 false（fail-closed）；新 UI 按 `integration` / `integrationAvailable` 缺省隐藏区块。
- **工单复用风险**：`merge`/`land` 放进 `coord_work_orders` 后，UI 的 `kind` 映射、`errorIds`、`executionPure` 与既有测试都要同步；`check` 的「同一候选只收口一次」需要唯一 `execution_key` 与状态机共同保证，不能只靠幂等键。
- **门禁范围**：`coord_check_configs` 是 `workspace_key` 级，跨组共享；D 的候选固定门禁版本，需明确「工作区批准、组内使用」的边界，并防止 A 组批准被 B 组误用。
- **`executionPort` 语义变化**：组长 Bash 改走 Host 桥后失去流式输出/自动转后台；需产品确认可接受，或在「流式体验」与「Host 唯一权威」之间做取舍（可选方案是 CLI 侧共用平台隔离模块，但会偏离 C §8.1「端口不走 RPC」的现状，需要重新冻结）。

---

## 8. 待拍板的开放问题

1. **D0 是否先作为独立阶段？** 建议先修 G1/G2 再开放 D 的合并与落地，否则「隔离边界」在组长 Bash 上仍是纸面约束。
2. **组长 Bash 走 Host 桥（推荐）还是 CLI 本地隔离？** 前者安全边界唯一、实现复用，但失去流式与自动后台；后者保留体验但需要把平台隔离实现下沉/共享，并调整「Host 唯一权威」的表述。
3. **落地授权是否逐计划版本？** 建议：授权绑定 `(planVersion, targetBranch, expectedBaseCommit)`；任何变化自动失效，重新授权。
4. **落地后复核默认开不开？** 蓝图说「若仓库要求合入后再验，则完成该门禁才报成功」；需确定配置来源（例如检查配置里增加 `postMerge` 标记，或策略开关）。
5. **自动返修的上限与停止条件**：`maxReworkAttempts` 默认值、重复失败的判定口径（相同失败步骤 + 相同文件 + 无新提交？）。
6. **候选验证环境**：是继续复用受管副本当前工作树，还是每个候选在副本内重新检出干净的候选提交再跑门禁？蓝图要求「干净的候选版本」，建议重新检出/重置副本到候选提交后验证，并在契约里固定。
7. **检查配置批准粒度**：保持 `workspace_key` 级（现状）还是改为 `group_id` 级？建议保持工作区级但把批准绑定进候选执行键与审计。
8. **`merge`/`land` 是否共用 `heavy` 资源池？** 建议共用，避免再引入策略字段；若需要独立调度，再在 D 规格新增 `resourcePools.integration`。
9. **`CoordProposeIntegration` 是否需要？** 若合并顺序完全由委派依赖/创建顺序自动推导，则最小集不需要该工具，只保留 `CoordGetIntegration` 与 `CoordResolveIntegrationConflict`。
