# 远端 workspace 的自动执行属主与能力分级

- 状态：Accepted
- 日期：2026-11-09
- 配套台账：[docs/architecture/remote-workspace-capability-ledger.md](../architecture/remote-workspace-capability-ledger.md)

## Context

远端 workspace（SSH / WSL / Docker / server）与桌面共用同一份 services：云机 server 跑
`createServerHostServices`，桌面 host 通过 `REMOTE_WORKSPACE_RPC_REGISTRATIONS`（38 项）转发，
agent 进程、终端、git、文件监听、技能、MCP 全部在云机执行；`agent-process-idle-reclaim.md`
还证明云机 server 是**按长期常驻设计**的。

但「到点自动唤起」这件事只有一个属主：桌面 main fork 的 scheduler utility process
（`packages/desktop/src/scheduler/index.ts:95,103` 是全仓仅有的两处 `claimDue` 调用）。
由此产生三类症状：

1. **A 类｜点火器在桌面**：远端 tab 里创建的 automation 落在云机自己的 `tasks-index`，
   而云机上没有任何消费者 → 行永远不触发；多窗口时 `resolveCronDispatchHost`
   （`packages/desktop/src/main/index.ts:723`）恒取 Map 首项，远端会话在别的窗口就派发失败。
2. **B 类｜能力一刀切**：桌面 Electron 专属能力（CUA、浏览器执行器、插件 UI 沙箱、通知、
   托盘、更新）在云机上确实没有实现，但界面用「看到 remote 就关掉」的方式处理，
   30+ 处散落 `!isRemoteWorkspaceIdentity(...)`，既有关错（插件面板、产物 reveal）
   也有关不全（远端 tab 仍对远端 host 发查询）。
3. **C 类｜Host 归属用错**：`useServices()`（跟随当前 tab）与 `useBaseWorkspaceServices()`
   （永远本机）用混，且表单提交按「当前 tab」而非「目标项目」解析 ——
   在远端 tab 里选一个本机项目，会把本机路径发给云机 host。

共同根因是**「谁执行、谁点火、谁承载 UI」三件事没有分别建模**，于是「是不是远端」
成了唯一判据。参考 VS Code Remote SSH 的不变式：workspace-scoped 的一切在目标机执行、
UI 侧能力留在窗口、远端 server 持久常驻、能力用 `extensionKind` 显式声明而不是靠判据推断。

需要点明的是：**「远端 cron automation」此前是被显式排除的范围**，不是漏写 ——
R3 测试方案把「远端 cron automation」列在「不扩展的产品范围」里
（[docs/testing/r3-remote-automation-plan.md](../testing/r3-remote-automation-plan.md) §2）。
本 ADR 是把这一项**重新纳入范围**的决定，同时给出它该遵循的属主规则。

## Decision

**1. 执行属主 = 目标环境；点火属主 = 调度器所在环境。**

- **automation 是「跨环境派发记录」**：~~CRUD 一律落**本机权威库**~~（**2026-11-27 起改为
  行落在目标环境的库**：远端项目写云机 `tasks-index`，由云机循环点火；本机项目仍写本机库。
  过渡期那版「一律落本机库」已作废，见文末「实施结果」）。`workspacePath` + `workspaceIdentity`
  作为数据承载目标；派发时按 target 解析执行服务 —— 这条路径已存在（`packages/desktop/src/host/index.ts:873`
  `resolveAutomationTargetServices`：命中远端 logical session 就用远端 scoped services，
  找不到且 identity 是远端身份就明确报错，**不回落本地**）。
- **任务 / 会话 / goal 是「执行期事实」**：跟随**目标环境**的 host。

automation 与 goal 现在同向：都跟随目标环境。自动化面板在远端 tab 下读写该环境的库，
行自带 `workspacePath` + `workspaceIdentity` 标明目标；本机旧行（目标已是远端、行还在本基库）
由本机点火，用户下次保存时单行迁移。

**2. UI 只允许两条服务通道，边界写死。**

现有两个 hook 已经覆盖全部场景，**不新造第三套解析器**：

- `useBaseWorkspaceServices()`（`packages/ui/src/hooks/useWorkspaceServices.tsx:129`）
  = **本机环境**：本机 automation 行、off-peak、跨 workspace 查询、管理面
  （模型配置、迁移、压缩偏好、用量账本的本机来源）。用量账本默认仍是本机权威；用户在账本页
  显式选择远端设备时，只经 source-settings attachment 的**只读 facade** 查看该设备自己的账本，
  不做跨设备合并，也不新造第三个服务解析器。automation 的写通道不固定走它，
  而是按行/目标归属环境选（远端行列在 `packages/ui/src/settings/automationEnvironments.ts`）。
- `useWorkspaceServices(workspacePath, remoteSessionId, workspaceIdentity, remoteTarget)`
  （同文件 `:223`）= **目标 workspace 的执行服务**：任务/会话/goal、文件、终端、模型目录。

纪律：提交路径禁止「用当前 tab 的服务 + 参数里塞别的 workspace 路径」；
表单必须先确定 target，再按 target 取通道。判断「这次请求属于权威还是目标」是唯一需要想的事。

代价说明：这条纪律无法靠类型系统强制，靠的是表单里显式写出 target 并注释归属；
复审时把「服务来源 ≠ 参数目标」当作缺陷处理。

**3. 能力分级集中声明。**

每个能力打 `execution: "workspace" | "ui-local" | "hybrid"` 标签，UI 只读表决定
隐藏 / 降级 / 换通道，替换现有散落判断：

- `workspace`：文件、终端、git/checkpoint、agent/会话、技能、MCP、插件安装、automation、off-peak（限本机）。
- `ui-local`：CUA（操作本机屏幕）、浏览器执行器（WebContentsView/CDP）、插件 UI 沙箱、
  系统通知、托盘、自动更新、在文件管理器打开本机路径。
- `hybrid`：媒体预览（远端读 + 本机播放代理）、Gen UI sandbox、Bot 投递、插件面板 UI。

`hybrid` 里当前被一刀切关掉的三项（插件面板、工作流产物 reveal、远端 reveal 通道）
登记为待修复，不是必然缺失。

**4. 调度器本轮不下沉到云机（过渡期结论，终局见文末「决策补充」）。**

云机 server 本轮不引入 `claimDue`。当初的理由是「SSH 默认走 stdio 形态，server 随连接退出
（`packages/server/src/stdio-lifecycle.ts:100`），下沉没有语义」。**该理由已被取证推翻**：
桌面连接远端的生产路径是「probe `status.json`（PID 存活才可信）→ 必要时 `serve --daemon`」
（`packages/desktop/src/host/sourceServerConnectionManager.ts:1490`、
`packages/server/src/source-server/transportAdapter.ts:431`），全程收口到 daemon；stdio 入口
仍在源码里但已无生产调用点。daemon 由 OS 用户服务或脱离式 supervisor 保活
（`packages/zcode-server-cli/src/cli.ts:298-381`），撕开桌面连接不会杀它。

因此下沉的真实缺口不是「常驻」，而是**云机上没有循环、没有进程内派发执行器、行还写在桌面库**。
按本 ADR 第 1 条的属主规则（下行属主跟数据所在环境）推出的终局形态与实施阶段，见
[云机常驻与调度下沉方案](../architecture/remote-automation-scheduler-sinking-plan.md)；
第 1～3 条不因该方案改变。

## Consequences

- **远端 workspace 的定时任务可用**：桌面开着 + 该项目连着时可触发；未连接时报明确错误，
  不再静默躺在列表里。
- **「远端 tab 建的任务永不触发」消失**：2026-11-27 起远端项目的行直接落云机库并由云机点火
  （过渡期那版「行落本机库」已被取代）；列表是本机库 ∪ 各在线远端库的合并视图。
- **off-peak 仍限本机**：调度与执行都要求本机资源，远端 tab 继续隐藏入口；
  但入口隐藏不等于允许查询 —— 资格查询同样要按 target 解析，不得打到远端 host。
- **关闭桌面后云机继续跑任务**（2026-11-27 起）：云机 Core 自己有循环与派发执行器；
  未连接时桌面只是看不到行与记录，不是任务停了。历史结论「关闭桌面后云机不会继续跑」
  已作废，见文末「实施结果」。
- 新增能力时应先补 `execution` 标签再写 UI 判据；再出现「看到 remote 就关掉」的散落代码
  视为违反本 ADR。

## 决策补充（2026-11-09）

**第一性原则：本机是遥控器，执行在远端计算机上。** 远端项目的能力面应当与「人坐在那台
机器前操作」等价；任何「看到 remote 就关掉」的差异都必须能在 `execution` 标签里读出理由，
读不出理由的一律按缺陷处理。

据此拍定四项，把台账里的待决策项收口：

- **远端目标的 automation 绑定远端项目**（原 RWS-013 留白的 projectId）：服务层补
  host-scoped project 解析，界面上的项目分组、筛选、统计与本地一致。
- **协议面扩展**（RWS-019 / 020）：协议直接承载结构化 `scheduleRule`，并补 `endAt`、
  `modelSelection`、`mode`。原则是「把界面已有的旋钮搬进协议」，不发明新语义；
  也不在协议里用 cron 字符串再把同一份时间语义表达一遍。
- **自动化列表按当前 workspace 过滤**，顶部保留「全部项目」开关，全局总览不丢。
- **调度器下沉是目标态**：本文第 4 条降级为过渡期结论。目标态的属主规则由第 1 条直接推出
  ——**下行属主跟数据所在环境**：远端项目的 automation 行落**云机** `tasks-index`，由云机
  自己的 `claimDue` 点火；桌面与手机是查询与派发记录端，不参与点火。两台机器各自只 claim
  自己库里的行，不存在双调度器抢同一行。

### 「云机上跑的任务谁付费」——撤回这个提法

本文第 4 条原文写「谁付费、谁收结果」，措辞不准，回收。ZCode 是自带 Provider 的设计
（用户自己的 key 或账号登录态），软件里没有「额度」这一层。远端设备上线时 Provisioning
已把 provider 配置下发到云机：**手工 Provider 的 Key 随 Personal Config 同步，OAuth 登录态
走 allowlist 同步**，云机用自己的凭据库重新加密落盘
（[provider-provisioning.md](../remote/provider-provisioning.md) §同步范围、§凭据）。
因此云机夜间跑任务用的是**用户本人的同一份凭据**，不存在「算谁的账」这个问题，
也不需要新增计费决定。

于是第 4 条剩下的只是工程前置，不再需要产品抉择。**取证后修正一处判断**：原来写「SSH 默认
形态要从 stdio 改为 `serve --daemon`」——其实生产路径早就是 daemon（见第 4 条的更正），
常驻这条前置**已经成立**。真正缺的三样是：

1. **云机上没有打卡循环**：`packages/server/src` 与 `packages/zcode-server-cli/src` 里
   automation 相关代码为零，`claimDue` 只在桌面 scheduler。状态机、认领、退避、结算原语
   全在 `@zcode/services`（进程无关），所以是把循环搬过去，不是重写。
2. **云机上没有进程内派发执行器**：现在派发走「scheduler → main → window host → CronRun
   消息」三段，云机侧要改成直接调 `IZCodeTaskService`。
3. **行还写在桌面库**：云机的 `automations` 表与迁移已就绪，缺的是写入路径与归属切换。

4. **结果归属跟随执行环境**：执行记录留在云机会话与云机库，桌面与手机是查询端；桌面离线
   期间的结果下次上线补看，手机远控在线时实时收。不把执行记录复制回本机权威库，
   避免同一事实两份账。

实施阶段、风险与需要用户点头的事项见
[云机常驻与调度下沉方案](../architecture/remote-automation-scheduler-sinking-plan.md)。

## 实施结果（2026-11-27）

上文三处缺口的修复已落地，契约见
[packages/services/spec/automation-remote-ownership.md](../../packages/services/spec/automation-remote-ownership.md)：

- 云机 Core 装配 `createServerAutomationRuntime`，执行器直接调本进程 `IZCodeTaskService`；
  桌面 scheduler 循环保留，两者不会在同一进程内同时存在。
- 行归属随目标环境：远端项目的行写云机 `tasks-index` 并由云机 `claimDue` 点火，
  桌面与手机只查询与派发记录；存量行不搬迁，用户下次保存时单行切换（先写后删）。
- **补充一条本文没写的不变式**：同机桌面与 Source Server 共用 `tasks-index` 是真实形态
  （`packages/services/src/project-storage/legacy-tasks.ts` 的 `reconcileLegacy` 注释即证据），
  所以「各自只 claim 自己库里的行」不足以保证互斥。实际实现加 `claim_owner` +
  `claim_heartbeat_at` 心跳租约（迁移 `0011_automation_claim_lease`）：持有者持续续租，
  另一侧拿不到；崩溃后最多一个租约周期被回收。「本机是遥控器」不变。
