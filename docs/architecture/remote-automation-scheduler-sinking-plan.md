# 云机常驻与定时任务调度下沉：实施方案

- 状态：已实施（P1–P4 于 2026-11-27 落地，结果与偏差见第七节）
- 日期：2026-11-09
- 配套决策：[ADR 0005](../adr/0005-remote-workspace-execution-ownership.md)
- 配套台账：[远端 workspace 能力台账](remote-workspace-capability-ledger.md) RWS-004

## 已拍定（2026-11-09）

用户对第五节三条全部采纳：

1. **存量行不迁移**：新行落云机库，旧行继续由桌面跑，用户下次保存该任务时自然迁过去。
2. **不做「云机重启后无人登录也跑」**：本轮只打通「桌面关着但云机还在跑」；改成系统级服务
   或 systemd lingering 涉及机器权限，另议。
3. **同机 WSL / Docker 项目按执行环境算远端**（在 WSL 侧跑），互斥靠 P2 的持有者列。

## 摘要

ADR 0005 第 4 条当初把「调度器下沉」推迟，理由是「SSH 默认走 stdio 形态，server 随连接退出，
下沉没有语义」。**取证结果推翻了这条理由**：桌面连接远端的生产路径是「probe `status.json`
→ 必要时执行 `serve --daemon`」，从头到尾收口到 daemon；stdio 入口仍在源码里但已无调用点。
daemon 由 OS 用户服务（systemd `--user` / launchd `KeepAlive` / schtasks 登录触发）或脱离式
supervisor 保活，撕开桌面连接不会杀掉它。

于是这项工作的性质变了：**常驻前置基本已经成立，缺的只是「云机上没人敲钟」**。而状态机、
认领、退避、结算原语全部在 `@zcode/services`（进程无关），云机库与 `automations` 表随
daemon 启动即迁移就绪。所以不是重写，是**搬循环 + 接线 + 换数据归属**。

## 一、现状事实（全部带证据）

| 事实                                                                                                                                                               | 证据                                                                                                                                                                                                    |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 调度器是 desktop main fork 的 app 级单例，随「本地数据库就绪」启动，随 app 退出屏障销毁                                                                            | `packages/desktop/src/main/desktopCronScheduler.ts:61-69`；`packages/desktop/src/main/index.ts:2232-2245`、`:1277-1302`                                                                                 |
| 轮询 20s、错过宽限 5 分钟；重试 30s 起、上限 15 分钟、5 次；认领僵尸阈值 10 分钟                                                                                   | `packages/desktop/src/scheduler/index.ts:33,38`；`packages/services/src/session/automationRepo.ts:39-43`                                                                                                |
| 全仓只有两处 `claimDue`（cron / off-peak），都在桌面 scheduler                                                                                                     | `packages/desktop/src/scheduler/index.ts:95,103`                                                                                                                                                        |
| 派发目标恒取「第一个窗口 host」，不看该 host 有没有远端能力                                                                                                        | `packages/desktop/src/main/index.ts:723-726`                                                                                                                                                            |
| 无窗口时按 transient 失败退避，不静默成功                                                                                                                          | `packages/desktop/src/main/desktopCronScheduler.ts:120-130`                                                                                                                                             |
| 远端连接：probe `status.json`（PID 存活才可信）→ ready 复用端口，否则 `serve --daemon`                                                                             | `packages/desktop/src/host/sourceServerConnectionManager.ts:1490-1494`、`packages/server/src/source-server/sourceServerProbe.ts:51-56`、`packages/server/src/source-server/transportAdapter.ts:431-446` |
| SSH 信道优先 direct-tcpip，失败回退 `proxy-stdio`；后者也只是「读 status.json → 连 daemon 端口」的代理                                                             | `packages/server/src/source-server/transportAdapter.ts:494-508`、`packages/zcode-server-cli/src/server-core/proxyStdio.ts:22-53`                                                                        |
| daemon 常驻链：CLI 注册 OS 用户服务 / detached supervisor → supervisor 持 `server.lock` 单实例锁 → fork Core 并按 crash budget 重启（1s/2s/4s/8s/16s，5 分钟窗口） | `packages/zcode-server-cli/src/cli.ts:278-285,298-381`、`.../supervisor/supervisor.ts:98-108,455-475`、`.../contracts.ts:6-7`                                                                           |
| Core 假死看门狗：ready 后 6×10s 无 IPC 即 SIGKILL                                                                                                                  | `packages/zcode-server-cli/src/contracts.ts:25-27`、`.../supervisor.ts:550-574`                                                                                                                         |
| daemon 的 authority mode 是 `standalone-server`（不是 `desktop-attached-remote`），所以云机上**已有**后台循环在跑：任务自动归档 5 分钟、Bot 私聊恢复 10 秒         | `packages/services/src/node.ts:3402-3407,3109-3120,2833`；`packages/services/src/project/autoArchiveScheduler.ts:9,101`                                                                                 |
| 云机上 `automations` / `automation_runs` 表存在，迁移随 daemon 启动执行，`AutomationRepo`/`AutomationService` 在远端装配里已被构造                                 | `packages/services/src/session/tasksDatabase/schema-v1.ts:81-141`、`packages/services/src/node.ts:3328-3350,3385`                                                                                       |
| 但 server / server-cli 包自身**零** automation 代码：没有循环、没有派发执行器                                                                                      | `packages/server/src`、`packages/zcode-server-cli/src` 全量 grep 无命中                                                                                                                                 |
| 认领是 `BEGIN IMMEDIATE` + `running` 0→1 CAS，但**没有持有者标识**；僵尸回收按 10 分钟时间抢锁                                                                     | `packages/services/src/session/automationRepo.ts:783-831`                                                                                                                                               |
| 同一台机器上桌面与 Source Server 可能共用一份 `tasks-index`                                                                                                        | `packages/services/src/project-storage/legacy-tasks.ts:178`                                                                                                                                             |

## 二、目标态

1. **归属规则：行跟环境。** 远端项目（真的在另一台机器上执行）的 automation 行落**云机**库，
   由云机的循环点火；本机项目的行继续落桌面库，由桌面循环点火。
2. **云机点火在进程内完成。** 不再走「scheduler → main → window host → CronRun 消息」三段；
   云机 Core 里直接调 `IZCodeTaskService` createTask + sendPrompt，结算复用 services 原语。
3. **桌面与手机只做查询与派发记录。** 关掉电脑，云机照跑；结果留在云机会话与云机库，
   下次上线补看，手机远控在线时实时收。
4. **UI 不新造通道。** 沿用 ADR 0005 第 2 条已经写死的两条通道：远端目标的 automation CRUD
   走 `useWorkspaceServices(target)` 到云机，本机目标走 `useBaseWorkspaceServices()`。

## 三、分四个阶段，每阶段可独立上线与回滚

### P1｜把调度循环从桌面进程抽到 services（零行为变化）

现状是「循环在桌面 utility process、原语在 services」，两层已经分层，但循环本体没有落进
共享层。把 `packages/desktop/src/scheduler/index.ts` 的 tick 逻辑（选 due → claim → 派发 →
结算 → 计算下一轮）整理成 services 导出的一个可注入的执行器：

- 新增服务侧入口：`runAutomationSchedulerTick({ repo, executor, now })`，`executor` 由调用方注入。
- 桌面 scheduler utility process 改为**薄壳**：构造 executor（现状的 CronRun 消息派发）后循环调用。
- 20s / 5 分钟宽限常量随迁（落到 services，桌面与云机共用一份，避免两处漂移）。
- 验收：桌面行为不变，现有 automation 相关单测全绿；这是纯重构，出问题可整条回滚。

### P2｜云机接线 + 双重点火门控

1. 云机 Core（`packages/zcode-server-cli/src/server-core/core.ts`）在 `createServerHostServices`
   之后启动循环；stdio 遗留形态不启动（它随连接存亡，没有意义）。
2. **互斥必须显式**，不能靠「应该只有一个」。给 `automations` 加持有者列（迁移 0009，
   例如 `claimed_by TEXT`，写「机器标识 + 进程 generation」），把僵尸回收从「按时间抢」改成
   「按持有者 + 心跳过期」，彻底消灭 10 分钟窗口被另一台机器二次派发的可能。
   - 理由：同机共库的情形是真实存在的（本机 Source Server 与桌面共用 `tasks-index`，
     见 `legacy-tasks.ts:178`），只靠 authority mode 门控会漏这一种。
3. 停机要释放 in-flight 认领（现状桌面 scheduler 的 dispose 路径已有对应逻辑），
   Core `shutdown` 时挂上。
4. 验收：模拟两个 claimer 指向同一库文件，断言同一行不会被二次派发；云机重启后僵尸认领能被回收。

### P3｜切换行归属（这一步动产品行为，最需要谨慎）

1. 远端目标的 automation 新建/编辑/启停，改走目标通道写**云机库**（UI 已经有这条通道）。
2. 桌面列表在远端 tab 下改为查询目标环境（跨 workspace 汇总仍是桌面本机库 + 远端查询两源合并）。
3. **存量行的处置**（见第五节第 1 条）：建议不迁移，新行新规则；用户下次保存该任务时自然落到
   云机库。迁移存量行要处理「两边都有一份、谁算准」，风险大于收益。
4. 验收：远端项目任务在桌面关闭状态下仍按点触发；桌面重开后能看到最近运行记录。

### P4｜收尾与边界

- 本机 Source Server（WSL / Docker / localhost）的专门规则：它「执行在远端、库和桌面共用」，
  是唯一同时命中两种归属的情形，靠 P2 的持有者列互斥；是否要把这类项目的行也搬到 WSL 侧
  单独看，列入下一轮。
- 离线结果可见性：桌面离线期间跑完的任务，上线后补看；手机远控在线时实时收。
- 云机重启后无人登录的形态（是否要「开机即跑」）见第五节第 2 条。

## 四、风险与对策

| 风险                                      | 现实情况                                                                                   | 对策                                         |
| ----------------------------------------- | ------------------------------------------------------------------------------------------ | -------------------------------------------- |
| 双调度器抢同一行                          | 两台机器的库是两个文件，天然互斥；同机共库才会撞                                           | P2 的持有者列 + 心跳租约                     |
| 认领后派发超 10 分钟被当僵尸重派          | 现状就有这个窗口（租约设计使然），双调度器会放大                                           | 同上；心跳续租而不是只靠固定超时             |
| 同一逻辑任务在两台机器各有一份            | 跨库没有 runId 去重                                                                        | P3 只允许一个归属写入；不做双向同步          |
| 云机重启 / 未登录时循环不在               | systemd `--user` 需 lingering，schtasks 是登录触发                                         | 接受现状：不做「开机即跑」，见第五节         |
| daemon 集群里 Core 被 supervisor 反复重启 | crash budget 与看门狗已覆盖                                                                | 循环启动要幂等，重复启动不产生第二个 claimer |
| 凭据                                      | Provisioning 已把手工 Provider Key 随 Personal Config、OAuth 登录态随 allowlist 下发到云机 | 无新增机制；不需要计费决策                   |

## 五、需要你点头的三件事（已于 2026-11-09 全部采纳，见文首「已拍定」）

1. **存量行迁不迁**：我建议不迁。新行落云机库，旧行继续由桌面跑，用户下次保存时自然迁过去。
   迁存量要处理双份对账，风险大于收益。
2. **「关机也能跑」的边界**：daemon 现在靠用户级系统服务保活（登录后才起）。要做到
   「云机重启后没人登录也跑」，得改成系统级服务或开启 systemd lingering，涉及机器权限。
   我建议这一轮**不做**，先把「桌面关着但云机还在跑」这条打通；「云机自己重启过」另议。
3. **同一台 PC 上的 WSL / Docker 项目算哪边**：执行确实在 WSL 里，但库和桌面共用一个文件。
   我建议**按执行环境算远端**（它就该在 WSL 侧跑），互斥靠持有者列解决。

## 六、明确不做的事

- 不引入云侧配额 / 计费（ZCode 是自带 Provider，没有这一层）。
- 不做云机之间的多副本调度（一台环境一个循环）。
- 不改协议面字段（本轮协议改的是 `scheduleRule` 等，与归属无关）。
- 不动 `resolveCronDispatchHost` 的多窗口选择策略——P1 之后桌面的派发链仍在，那条缺口
  （RWS-002）继续由台账跟踪，不和本方案混在一起。

## 七、实施结果（2026-11-27）

契约与不变式以 [packages/services/spec/automation-remote-ownership.md](../../packages/services/spec/automation-remote-ownership.md)
为准，本节只记录「方案怎么落到代码、哪里与原文不同」。

| 阶段 | 落点                                                                                                                  |
| ---- | --------------------------------------------------------------------------------------------------------------------- |
| P1   | `packages/services/src/session/automationSchedulerLoop.ts`；桌面 scheduler 为薄壳（既有）                             |
| P2   | `packages/services/src/session/automationRuntime.ts`（云机运行时）、`automationRunDispatch.ts`（共享派发）            |
| P2   | 装配：`createLocalServices` 按 `automationSchedulerEnabled` 门控；`createServerHostServices` 传 `standalone-server`   |
| P3   | `packages/ui/src/settings/automationEnvironments.ts` + `store/automationManagementStore.ts`（多源合并、按行归属路由） |
| P4   | 本节边界说明；台账 RWS-004 状态更新                                                                                   |

**与原文的三处偏差**（均已验证，非妥协）：

1. **迁移号是 `0011_automation_claim_lease`，不是 0009。** 0009 已被目标合并占用；列名收缩为
   `claim_owner` + `claim_heartbeat_at`（原文示例 `claimed_by`）。租约 10 分钟，每轮 tick
   续租自己持有的行，回收条件读心跳，老行回退 `claimed_at`。
2. **off-peak 不进云机**：`offPeakRepo` 在循环里改为可选，云机不传，整段闲时认领/恢复跳过。
3. **stdio 入口显式关闭**：`packages/server/src/stdioServices.ts` 传 `automationSchedulerEnabled: false`，
   不能只靠 authority mode 推导（stdio 随桌面连接存亡）。

**P4 边界（本轮的实际结论）**：

- **本机 Source Server 与桌面共用 `tasks-index` 是真实形态**（`packages/services/src/project-storage/legacy-tasks.ts`
  `reconcileLegacy` 的注释与 owner 行补齐逻辑即为证据）。两进程指向同一文件时，互斥只剩
  「认领持有者 + 心跳租约」一道门：先到者写 owner 并持续续租，另一侧永远拿不到；持有者崩溃
  最多一个租约周期后被回收。**这类项目的行仍不做搬迁**——要搬得先有产品定论「这台设备上的
  WSL 项目算谁的环境」，本轮按已拍板的「同机 WSL 算远端、互斥靠持有者列」处理。
- **离线结果可见性**：行、运行记录、会话都是云机库/云机会话的事实，桌面不复制回本机。
  远端离线期间该来源不可读，界面给「未连接，其中的定时任务不可见」而不是空列表；重连后
  环境端点身份变化会触发按来源重读，运行记录随行从云机重新取，即「上线后补看」。手机远控
  在线时实时收，沿用既有远端 attachment 链路，不新增通道。
- **不做「云机重启后无人登录也跑」**（第五节第 2 条，已拍板）。

**验收证据**：`packages/services/test/automationClaimLease.test.ts`（双 claimer 指向同一库、
崩溃后按租约回收、释放后立即可认领）、`automationRuntime.test.ts`（运行时就绪/幂等/失败分类/
manual 派发）、`automationRunDispatch.test.ts`；UI 侧 `automationEnvironmentRouting.test.ts`
（多源合并、单源失败不清空、按来源路由、旧行先写后删）。
