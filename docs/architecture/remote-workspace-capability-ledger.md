# 远端 workspace 能力台账

## 文档状态

- 状态：Open
- 建立日期：2026-11-09
- 原始审阅基线：`main@d7b8006a`
- 配套决策：[docs/adr/0005-remote-workspace-execution-ownership.md](../adr/0005-remote-workspace-execution-ownership.md)
- 用途：记录「云机（远端 workspace）上做不到 / 会做错」的能力缺口，按稳定 ID 修复、验证、关闭
- 与 R3 台账的关系：[r3-source-server-remote-open-issues.md](r3-source-server-remote-open-issues.md)
  记录远端主链（连接、恢复、身份、生命周期）的问题；本文只记录**能力覆盖面与属主归属**，
  不重复主链问题

## 2026-11-27 4.0 后复核

当前复核基线：`main@2de173d8`；4.0 同步 `a4b44451`（v4.0.0），fork 合入 `ae3475cf`。
本轮只对照当前 HEAD 的实际代码校正证据路径、行号与 4.0 差异；**静态调用链不等于运行验收**，
状态定义不因源码核对而升级。

结论：

- 台账**未关闭**。RWS-002 的按 target 选 host、RWS-007～012 的远端通道、RWS-017 的搜索口径
  仍挂着，门槛未跨过去，不能把「4.0 同步了代码」写成「能力修好了」。
- RWS-016 **已按「按设备查看」落地**（2026-12-01）：本机仍是默认与权威来源；账本页新增设备选择器，
  选中远端时经 source-settings attachment 的只读 facade 读取该设备自己的账本，不做跨设备合并，
  远端价格写操作在服务端被拒绝。UI 不再误报「不支持用量账本」，也不再需要产品裁决。
- 4.0 没有做跨 host 执行器、reveal / open-with 通道、loopback 代理或插件 UI 沙箱的打通；
  新增的 Gen UI 远端读取只是把「读端落在执行端」这件事补齐，别把它当成插件面板也能跨 host。

**4.0 变化对照**（只列本台账覆盖的条目，"改"指 `a4b44451..ae3475cf` 的实际 diff）：

| 条目    | 目标文件是否改                  | 影响                                                       | 动作                             |
| ------- | ------------------------------- | ---------------------------------------------------------- | -------------------------------- |
| RWS-002 | main/host/卡片都改了            | 新增 `objective` / `deadlineMs` 载荷，选 host 策略没动     | 更新路径和行号，派发策略保持未修 |
| RWS-007 | 面板改、插件 UI 适配没改        | 新增辅助对话历史等 UI，远端仍不满足插件沙箱条件            | 更新门的行号，不升级状态         |
| RWS-008 | 产物打开/展示两个文件没改       | 无                                                         | 保持                             |
| RWS-009 | 文件操作/文件树没改             | 无                                                         | 保持                             |
| RWS-010 | 编辑器选择逻辑一行括号格式变化  | 无语义变化                                                 | 更新行号                         |
| RWS-011 | host 文件改，代理判据未改       | 新增子代理同步等逻辑，`server` 仍不启用 loopback 代理      | 更新行号                         |
| RWS-012 | 录制器、host 上传路径仅格式变化 | 无语义变化                                                 | 更新行号                         |
| RWS-016 | 设置页、合并层、账本 hook 新增  | 本机权威已定；远端服务端显示 unavailable，不是按 host 分账 | 改口径，归入工程债               |
| RWS-017 | 搜索弹窗只改打开时加载          | `host` 仍是 host-only，两处口径没统一                      | 更新行号，保持未修               |

## 状态定义

| 状态     | 含义                                       |
| -------- | ------------------------------------------ |
| `待修复` | 问题已登记，尚未开始修改                   |
| `修复中` | 已有对应实现或测试工作正在进行             |
| `待验证` | 实现已完成，仍缺自动化或运行时证据         |
| `已关闭` | 根因修复、相关测试与必要运行时验证均已完成 |
| `不修复` | 经产品或架构决策接受现状，必须记录决策依据 |

严重度：`P0` 发布阻断/数据安全/主链不可用；`P1` 高影响功能或归属错误；`P2` 中低影响、债务、文档缺口。

置信度：`已确认`（静态调用链足以证明）；`高风险待复现`（结构允许发生，缺运行时证据）。

## 总览

| ID      | 严重度 | 类别      | 问题摘要                                                                                              | 置信度 | 状态                 |
| ------- | ------ | --------- | ----------------------------------------------------------------------------------------------------- | ------ | -------------------- |
| RWS-001 | P0     | 点火属主  | 远端项目的 automation 现已落云机库并由云机循环点火；桌面只做查询                                      | 已确认 | 已修复               |
| RWS-002 | P1     | 点火属主  | 多窗口派发恒取首个 host，远端会话在别窗即失败                                                         | 已确认 | 修复中               |
| RWS-003 | P1     | 点火属主  | 无窗口时派发停摆且界面无提示                                                                          | 已确认 | 待验证               |
| RWS-004 | P2     | 点火属主  | 云机循环与派发执行器已落地，行归属按环境写入；只剩同机共库边界说明                                    | 已确认 | 已修复               |
| RWS-005 | P2     | 点火属主  | 闲时任务入口隐藏但资格查询仍打到远端 host                                                             | 已确认 | 待验证               |
| RWS-006 | P2     | UI 专属   | CUA 在远端 workspace 关闭                                                                             | 已确认 | 不修复               |
| RWS-007 | P2     | UI 专属   | 插件 UI 面板在远端 workspace 整体关闭                                                                 | 已确认 | 待修复               |
| RWS-008 | P2     | UI 专属   | 工作流产物「在工作区显示 / 浏览器打开」远端不可用                                                     | 已确认 | 待修复               |
| RWS-009 | P2     | UI 专属   | 「在文件管理器中显示」对 SSH/Docker 关闭（WSL 例外）                                                  | 已确认 | 待修复               |
| RWS-010 | P2     | UI 专属   | 「打开方式」按远端类型收窄，Docker 全空                                                               | 已确认 | 待修复               |
| RWS-011 | P2     | UI 专属   | 媒体预览 loopback 代理对 `server` 型远端不启用                                                        | 已确认 | 待修复               |
| RWS-012 | P2     | UI 专属   | Browser 录制本身在桌面，只有产物上传可走远端                                                          | 已确认 | 待修复               |
| RWS-013 | P0     | Host 归属 | 自动化创建按「目标项目所属环境」提交，行归属跟随环境（2026-11-27 已切换）                             | 已确认 | 已修复               |
| RWS-014 | P0     | Host 归属 | Goal 创建同款：本机路径发给远端 host                                                                  | 已确认 | 待验证               |
| RWS-015 | P1     | Host 归属 | 压缩设置注释称 Local Host，实现随远端漂移                                                             | 已确认 | 待验证               |
| RWS-016 | P1     | Host 归属 | 用量账本已支持按设备查看：本机默认，远端经 attachment 只读，不做跨设备合并                            | 已确认 | 已关闭               |
| RWS-017 | P2     | Host 归属 | 命令中心会话搜索 `scope:"host"` 只匹配本机会话                                                        | 已确认 | 待修复               |
| RWS-018 | P1     | 协议面    | 自动化协议 create/update 丢弃 `catchUpMissed`，回读投影也丢 `objective`/`deadlineMs`                  | 已确认 | 待验证               |
| RWS-019 | P1     | 协议面    | 历史缺口：协议 create 不接受 `scheduleRule`；当前协议能力已补齐，有回归测试，待运行验证               | 已确认 | 待验证               |
| RWS-020 | P2     | 协议面    | 历史缺口：协议 update 缺 `modelSelection`/`mode`、create/update 缺 `endAt`；当前已补齐，待运行验证    | 已确认 | 待验证               |
| RWS-021 | P2     | 协议面    | CLI `automation-port` 通道比协议 schema 更窄（不发 `catchUpMissed`/`objective`/`deadlineMs`/`endAt`） | 已确认 | 已修复（2026-12-07） |

---

## A 类：执行在云机，点火器在桌面

### RWS-001 远端 tab 创建的 automation 落在云机库，无人消费

**证据**

- 界面在远端 tab 下取的是远端 host 的服务：`packages/ui/src/settings/AutomationsSection.tsx:547`
  `const { ..., zcodeAgentService } = useServices();`；`useServices` 在远端 tab 返回远端 host
  （`packages/ui/src/hooks/useWorkspaceServices.tsx:129-148` 的注释明确这一点）。
- `zcodeAgentService` 是远端 RPC 注册项：`packages/desktop/src/host/remoteWorkspaceServiceCollection.ts:81`。
- 云机侧只有 schema 迁移与 `AutomationService` 构造，没有消费者：
  `packages/services/src/node.ts:3334`（`automations.ensureReady()`）、
  `packages/services/src/zcode-agent/zcodeAgentService.ts:1390`。
- `claimDue` 的循环本体已下沉到 `packages/services/src/session/automationSchedulerLoop.ts:485,493`
  （cron / off-peak 两处调用）；当前只有桌面 `packages/desktop/src/scheduler/index.ts:91-118`
  注入 executor 并装配该循环，云机仍无消费者。

**行为**：远端 tab → 自动化 → 新建，保存成功、列表可见，到点不触发。

**范围史**：这不是漏写。「远端 cron automation」被 R3 测试方案显式列在「不扩展的产品范围」
（[r3-remote-automation-plan.md](../testing/r3-remote-automation-plan.md) §2「Feature Summary 与范围发现」）。
本条登记的是「现在决定纳入范围」之后的实现缺口，处置依据见 ADR 0005。

**处置（2026-11-27 已修复）**：两半都补齐了——
(1) 云机侧有了消费者：`createServerAutomationRuntime` 在 `standalone-server` 装配循环，
执行器直接调本进程 `IZCodeTaskService`（见 [automation-remote-ownership.md](../../packages/services/spec/automation-remote-ownership.md)）；
(2) 行归属改为跟随目标环境：远端项目的行写云机库并由云机点火，桌面与手机只做查询与派发记录。
中间那版「CRUD 一律打本机权威」是过渡修法，已被 P3 取代，不要再照它实现。

### RWS-002 多窗口派发恒取首个 host

**证据**：派发入口仍是 `packages/desktop/src/main/index.ts:808-811` 的
`resolveCronDispatchHost()`：取 `windowHostProcessMap.values().next()`，即**恒取首个 host**，
不按 automation target 选窗口。调度器侧在 `packages/desktop/src/main/desktopCronScheduler.ts:119-130`
拿不到 host 就回 `no local host available` + `transient`；其中无 host 分支在 `:120-125`。
同一份载荷现在还会把 `objective` / `deadlineMs` 一起转给 host
（`desktopCronScheduler.ts:136-147`，host 侧 `packages/desktop/src/host/index.ts:924-928,1210-1227`），
但**选 host 的策略没变**。host 侧 `resolveAutomationTargetServices`（`host/index.ts:939-958`）仍只在
**接收 host 自己的** registry 里 `findSessionForWorkspace`，找不到就抛
`"Automation 目标 Remote Host 当前不可用"` 并按 transient 退避重试。卡片把错误显示出来
（`packages/ui/src/settings/AutomationsSection.tsx:1929-1930`），但派发目标仍可能选错。

**处置**：派发按 target 选 host（持有该 workspace 的窗口），全部未命中时区分
「无窗口」与「项目未连接」两种错误并报到 UI；本轮先做错误可观测，选 host 留待 RWS-002 后续。
2026-11-27 复核：4.0 只扩了载荷，没有补这个策略，状态保持修复中。

### 其他派发证据（2026-11-27 校正）

- 任务循环已从桌面 scheduler 薄壳下沉到 `packages/services/src/session/automationSchedulerLoop.ts:485,493`
  （cron / off-peak 两处 `claimDue`）；桌面 `packages/desktop/src/scheduler/index.ts` 只负责进程与消息。
  这与 RWS-002 的「选哪个窗口 host 接收」是两件事：循环有 owner 不等于派发路由正确。

### RWS-003 无窗口时派发停摆且界面无提示

**证据**：`desktopCronScheduler.ts:120-130` 回执 `no local host available` + transient；
托盘常驻但窗口全关时 scheduler 仍在跑、`resolveCronDispatchHost()`（`main/index.ts:808-811`）
返回 `null`。4.0 未改变这条失败语义，卡片沿用 `last_error` 展示。

**处置**：错误落到 automation 行并显示在卡片上，避免「列表躺着不动」。

### RWS-004 云机循环与派发执行器（2026-11-27 已修复；原题：SSH stdio server 随连接退出）

**历史问题与当前进度**：原题“SSH stdio server 随连接退出”已被取证推翻。
`packages/server/src/stdio-lifecycle.ts:100-106` 表明 stdio 不按空闲退出，且生产连接根本不走前台
stdio：桌面连接是 probe `status.json` → 必要时 `serve --daemon`
（`packages/desktop/src/host/sourceServerConnectionManager.ts:1490`、
`packages/server/src/source-server/transportAdapter.ts:431`），daemon 由 OS 用户服务或脱离式
supervisor 保活（`zcode-server-cli/src/cli.ts:298-381`）。

**修复结果**：云机侧有了消费者——`createServerAutomationRuntime`
（`packages/services/src/session/automationRuntime.ts`）在 `createLocalServices` 里按
`automationSchedulerEnabled` 装配（缺省 `standalone-server` 为真，stdio 入口显式关闭），
执行器直接调本进程 `IZCodeTaskService`；派发参数整形与桌面共用
`packages/services/src/session/automationRunDispatch.ts`。同机共库的互斥由
`claim_owner` + `claim_heartbeat_at` 心跳租约承担（迁移 `0011_automation_claim_lease`）。

**决策依据**：ADR 第 4 条已更正原判断；终局形态、实施结果与偏差见
[云机常驻与调度下沉方案](remote-automation-scheduler-sinking-plan.md) 第七节，
契约见 [automation-remote-ownership.md](../../packages/services/spec/automation-remote-ownership.md)。

### RWS-005 闲时任务：入口隐藏但查询仍打到远端 host

**证据**：`AutomationsSection.tsx:651-663`（`offPeakVisible` / `offPeakCreationEnabled` 均按 remote 关闭）；
`packages/ui/src/hooks/useOffPeakEligibility.ts:11-22` 仍用 `useServices()` 初始化并刷新资格 store。

**处置（本轮）**：资格查询固定本机 host；入口保持隐藏（调度与执行都要求本机资源）。

---

## B 类：桌面 Electron 专属能力

> 这一类的共同问题是缺少 `execution` 标签（ADR 第 3 条），判断散落在各调用点。
> 关闭本身多数合理，但「该换通道的」和「该关的」被同样处理了。

### RWS-006 CUA 在远端关闭（不修复）

**证据**：`packages/ui/src/hooks/useCuaComposerEntry.ts:62-66`（`isLocalWorkspace`）、
`packages/ui/src/settings/computerUseAvailability.ts:41-53`；云机无实现
（`packages/services/src/node.ts:829-841` 仅 desktop-local 注入 helper）。
**依据**：CUA 操作的是这台机器的屏幕，操作云机屏幕无产品意义。

### RWS-007 插件 UI 面板整体关闭

**证据**：`packages/ui/src/app-shell/AnimatedSidePanePanel.tsx:604-607`
（`canOpenSites` 仍要求非 remote session 且非远端 identity）、
`packages/ui/src/plugin-ui/adapters/usePluginUiHost.ts:20-31`、
`packages/ui/src/plugin-ui/adapters/pluginUiBackground.ts:20`（远端结果**静默丢弃**）。
**性质**：沙箱在桌面 main、数据在远端，本是 `hybrid`；静默丢弃尤其不可接受。
2026-11-27 复核：4.0 给面板加了辅助对话历史等 UI，并增强了 Gen UI 远端文件读取
（`packages/ui/src/hooks/useGenUiRemoteIdentity.ts`、`packages/desktop/src/renderer/src/remoteWorkspaceSessionServices.ts:40-45`），
但插件 UI 适配与后台投递的远端分支没改；这两件事不是一回事，不能据此关闭本条。

### RWS-008 工作流产物「在工作区显示 / 浏览器打开」

**证据**：`packages/ui/src/lib/workflowArtifactOpen.ts:17-30`、
`packages/ui/src/app-shell/workflow-artifacts/artifactPresentation.tsx:238-248`。
**性质**：远端路径本机不存在，缺的是「在远端打开」通道，不是必然缺失。
2026-11-27 复核：4.0 未改这两个文件。

### RWS-009 「在文件管理器中显示」对 SSH/Docker 关闭

**证据**：`packages/ui/src/hooks/useFileContextActions.ts:44-50`（WSL 例外走 UNC）、
`packages/ui/src/workspace-file-tree/WorkspaceFileTree.tsx:132-151`。
**性质**：同 RWS-008，缺远端 reveal 通道。2026-11-27 复核：4.0 未改这两个文件。

### RWS-010 「打开方式」按远端类型收窄

**证据**：`packages/ui/src/lib/workspaceEditorSelection.ts:47-58`（SSH 仅 VS Code、
Docker 全空）、`packages/ui/src/OpenSplitButton.tsx:103-123`。
2026-11-27 复核：4.0 只把 :64 的括号表达式换成了带括号格式，过滤逻辑未变。

### RWS-011 媒体预览 loopback 代理对 `server` 型不启用

**证据**：`packages/desktop/src/host/index.ts:2310-2312`（仍排除 `target.kind === "server"`）、
`host/remoteMediaPreviewProxy.ts:45`。4.0 给 host 加了子代理配置同步等逻辑，把这段判据整体
下移，但没有放开 `server`。

### RWS-012 Browser 录制本身在桌面

**证据**：`packages/desktop/src/main/browserView/electronBrowserWebmRecorder.ts:274-299` 仍用
Electron `BrowserWindow` + Chromium 捕获指定 WebFrameMain；产物上传可走远端
（`packages/desktop/src/host/index.ts:400-419` 从 registry 取 `browserRecordingUploader`）。
4.0 这两处只有格式变化，没有改执行位置。

---

## C 类：Host 归属混用

### RWS-013 自动化创建按「当前 tab」提交（P0）

**证据**：`AutomationsSection.tsx:547,1116-1128` 用 `useServices()` 的 `zcodeAgentService` 提交；
候选项目来自 `packages/ui/src/hooks/useAutomationProjectOptions.ts:21-28`（base host、仅
`hostId === "local"`、不带 identity）；`AutomationEditView.tsx:1379,1406-1412` 的
`reconcileAutomationWorkspaceSelectionKey` 在候选里找不到首选时回落到 `options[0]`
（第一个本地项目）。
**行为**：远端 tab 新建 → 目标静默变成第一个本机项目；或选中本机项目 → 本机路径发往云机。
**处置（2026-11-27 已修复）**：提交按「选中项目所属环境」选通道，先在远端解出 projectId 归属
再写对应库；候选项目来自项目目录（含离线项目），当前 tab 只作补充。行归属跟着目标环境走，
本机不再假装是唯一权威。中间那版「打本机权威 host + 候选放宽」已被 P3 取代。

### RWS-014 Goal 创建同款（P0）

**证据**：`packages/ui/src/app-shell/GoalsPanel.tsx:59`（`useServices()`）+
`GoalEditView.tsx:122-130`（选本机项目时丢弃 identity）。
**处置（本轮）**：按 target 解析 host（goal 属执行期事实，跟随目标环境）。

### RWS-015 压缩设置注释与实现矛盾（P1）

**证据**：`packages/ui/src/settings/SettingsPage.tsx:2199-2205` 注释称「与设置数据同源（Local Host），
不随远程 workspace 漂移」，但 `ContextCompactionSection.tsx:34` 的 `useSettings()` 未被
`localHostServices` 包裹。
**处置（本轮）**：按注释对齐实现。

### RWS-016 用量账本固定本机 host（已修复）

**证据（修复前）**：`packages/ui/src/hooks/useLedgerStats.ts:34`、`useUsageStats.ts:83,192,253`
仍从当前 tab 的 `useServices()` 取账本/统计服务；`packages/ui/src/SettingsPage.tsx:2317-2324`
的 Usage 区块没有用 `localHostServices` 包裹，而相邻的数据迁移面板用了
（`:2282-2287`，注释也写着「与用量账本同一份探测」）。
`packages/desktop/src/renderer/src/remoteWorkspaceSessionServices.ts:99-107` 已在 4.0 显式剥掉
远端的 `usageLedgerService`，避免惰性代理落到远端报 `Unknown channel`。
**已定口径**：这不是「按 host 分账」的待定语义。ADR 0005 第 2 条已把用量账本列为本机权威；
`packages/services/spec/usage-ledger.md` 与 `contract.ts` 进一步写死「服务只在桌面本地 host 注册，
远端为空态」。远端显示的是 `unavailable`，不是远端账号自己的账本。
**修复动作（2026-11-29）**：账本两个 hook 改走 `useBaseWorkspaceServices()`，不再依赖当前
workspace 的 service accessor；Usage 区块不做整块包裹（套餐用量 tab 仍需目标环境 provider）。
同时新增 `listLedgerSources` 手动探测，来源勾选确认后才聚合读取；未选来源不参与聚合。
**后续（2026-12-01）**：在“本机权威”之上补了明确的「按设备查看」——账本页顶部可选本机或在线远端，
远端复用 source-settings attachment 并套只读 facade；来源偏好按设备隔离；远端不自动刷新、不暴露价格写入口。
跨设备总账仍未做，也不建议在价格/时区/截断口径统一前做。
状态：已关闭。

### RWS-017 命令中心会话搜索 `scope:"host"` 只匹配本机（P2）

**证据**：`packages/ui/src/command-center/CommandCenterDialog.tsx:476-488`（`scope: "host"`）
对照 `packages/ui/src/v4/windowControllerTaskListRegistry.ts:69`（`host` 只匹配
`!sourceServerId && !remoteSessionId`）；空 query 的「最近」列表（`:486-496`）却包含远端任务
—— 前后不一致。对照正确做法：`packages/ui/src/TaskSearchDialog.tsx:104-115` 传真实 workspaceTabs。
2026-11-27 复核：4.0 只改了 TaskSearch 打开时才加载列表（`searchWorkspaceTabs`），
两处对 host 范围的定义没有统一。

---

## D 类：协议面不完整

### RWS-018 `automation/create|update` 协议处理丢弃 `catchUpMissed`，回读投影也丢字段（P1）

**证据**：`packages/services/src/zcode-agent/zcodeAgentService.ts:3401-3459`（create handler）
与 `:3676-3690`（update handler）映射到 `automationService` 时未传 `catchUpMissed`；
直接通道方法 `:5863-5910` 是传的。协议 schema 本身已有该字段
（`packages/shared/src/zcode-protocol/index.ts:4189-4190`）。
同一处 `toProtocolAutomation` 也没输出 `objective` / `deadlineMs` / `catchUpMissed`，
于是「写得进、读不出」。

**处置（已实施）**：两条 handler 与回读投影一并补齐；新增
`packages/services/test/automationProtocolCatchUp.test.ts`（3 例，走真实协议入口 + 直接读
`automations` 行，红绿对照已验证：移除映射即 3 红）。

### RWS-019 协议 create 不接受 `scheduleRule`（P1，历史问题已补齐）

**历史影响**：协议 create 曾经只接受 `intervalUnit + interval` 长间隔 carrier，手机/协议侧
无法表达「一次性任务」与「首次触发时刻」，与
`packages/services/spec/automation-schedule-start-and-oneshot.md` 的能力面不一致。

**当前实现**：`packages/shared/src/zcode-protocol/index.ts:4348-4378` 的回读投影已含
`scheduleRule`，`:4380-4447` 的 create params 已接受该字段，并与 `intervalUnit`、
`relativeDelayMinutes` 等载体在 schema refine 中互斥校验。服务入口
`packages/services/src/zcode-agent/zcodeAgentService.ts:3672-3729` 已透传 create 参数并返回
`toProtocolAutomation` 投影，后者在 `:1320-1346` 输出 `scheduleRule`。
`packages/services/test/automationProtocolScheduleRule.test.ts` 已有真实协议入口、落库与回读用例，
覆盖未来 `startAt`、一次性规则、字段保真和冲突载体拒绝。

**状态：待验证。** 协议能力和回归测试已补齐，不再需要决定是否暴露 `scheduleRule`；但本次只核对
源码与测试内容，没有运行该测试或做手机端运行验收，因此不标为“已关闭”。

### RWS-020 协议 update 缺 `modelSelection` / `mode`，create/update 都缺 `endAt`（P2，历史问题已补齐）

**历史影响**：协议 update 曾经改不了模型与权限模式，create/update 也无法设结束时刻，
`endAt` 只能由 UI 直连通道写。

**当前实现**：`packages/shared/src/zcode-protocol/index.ts:4348-4378` 的回读投影已含
`modelSelection` / `mode` / `endAt`；create params `:4380-4447` 与 update params `:4449-4539`
均已声明这些字段，并保留 update 的 `null=清空`、`undefined=不修改` 语义。服务入口
`zcodeAgentService.ts:3684-3729,3954-3985` 已把字段传给 `automationService` 并返回统一投影。
同一份 `automationProtocolScheduleRule.test.ts` 已覆盖 update 的 `modelSelection` / `mode` /
`endAt` 落库与回读，以及 create 侧 `scheduleRule`、legacy `cronExpr` 和参数冲突。

**状态：待验证。** 扩大协议面的决策已在第二轮实施中落地，旧的“尚未修复原因”已不成立；
当前缺少的是运行验证证据，不能仅凭测试文件存在就记为“已关闭”。

### RWS-021 CLI `automation-port` 通道比协议更窄（P2）

**证据**：`apps/zcode-cli/packages/bootstrap/src/zcode-protocol/automation-port.ts` 的
create/update 从不发送 `catchUpMissed` / `objective` / `deadlineMs` / `endAt` / `scheduleRule`。
回读侧仅 `scheduleRule` 已带（`:290-292`，开源初版即有），缺的是 `objective` /
`deadlineMs` / `catchUpMissed` / `endAt`（`CronAutomationSchema` 本也不含这些字段，
`apps/zcode-cli/packages/contracts/src/tools/automation.ts:274-294`）。
2026-11-27 复核：原「回读也不带 scheduleRule」的措辞不准确，已按代码更正。
**影响**：模型侧（CronCreate/CronUpdate 工具）表达不了「错过补跑」「会话目标」「截止」，
与桌面 UI 的能力面不一致。

**处置（2026-12-07 已修复）**：`CronCreateInputSchema` / `CronUpdateInputSchema` /
`CronAutomationSchema` 补齐 `objective` / `deadlineMs` / `catchUpMissed` / `endAt`；
`automation-port` 的 create/update 载荷按 undefined=保留、null=清除透传，回读投影
`toCronAutomation` 与工具输出 `toModelAutomation` 同步带上四字段。回归测试在
`apps/zcode-cli/packages/contracts/tests/automation.test.ts` 与
`apps/zcode-cli/packages/bootstrap/tests/automation-port.test.ts`。

---

## 本轮已实施（2026-11-09，`main` 之上）

范围：RWS-001 / 002(部分) / 003 / 005 / 013 / 014 / 015 / 018。

| 项            | 落地内容                                                                                                                                                                           | 验证                                                               |
| ------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------ |
| RWS-001 / 013 | ~~`AutomationsSection` 的 automation 通道固定本机权威~~（**已被 2026-11-27 的 P3 取代**：写通道按行来源/目标环境路由）；候选项目放宽为「本机 + 在线远端（带 identity）」这一点保留 | `automationEnvironmentRouting`、`automationsPopulatedListFidelity` |
| RWS-013       | 首选目标不在候选里时**明确置空**并禁用提交，不再回落第一个本地项目（`reconcileAutomationWorkspaceSelectionKey` 新增 `"none"` 档）                                                  | `automationWorkspaceSelection`                                     |
| RWS-013       | 会话候选与模型目录按 **target** 取服务，不再用当前 tab 的服务配别的路径                                                                                                            | `automationAuthorityOwnership`                                     |
| RWS-014       | Goal 表单按 target 解析服务列表并把 `agentService` 随提交载荷下发；选中本机项目不再丢 identity                                                                                     | `automationAuthorityOwnership`                                     |
| RWS-015       | 压缩设置显式注入本机权威通道，与既有注释一致                                                                                                                                       | 同上                                                               |
| RWS-005       | off-peak 资格查询固定本机权威                                                                                                                                                      | `useOffPeakEligibility`                                            |
| RWS-018       | 协议 create/update 与回读投影补齐字段                                                                                                                                              | `automationProtocolCatchUp`（3 例）                                |
| RWS-002/003   | 卡片显示派发失败原因（`automation.last_error` 已有，不新增字段），远端未连接/无可用窗口映射成可读文案                                                                              | `automationFailureReason`                                          |

**未做（登记如上）**：RWS-002 的「派发按 target 选窗口」仍在 `packages/desktop/src/main/index.ts`，
本轮只做了错误可观测。RWS-019/020 的协议能力决策已在第二轮实施中落地，不再待决策；
两者有回归测试但仍待运行验证。RWS-021 的 CLI 通道已于 2026-12-07 对齐。

**已知取舍（2026-11-09 已解除）**：本轮把 `prepareProjectExecution` 改成 host-scoped
（`resolveAutomationProjectHostId` 按 `workspaceIdentity` 取归属，路由到目标 Host 的
`IProjectService`），远端目标的 automation 行现在带远端项目 id 且只在它所属 Host 内解析。
旧代码「只查本机项目表且强制 `hostId: "local"`」的两条错误路径（解析到不存在项目 /
静默绑成「本机 + 丢失身份」）已消除，边界与失败语义见
[远端任务的项目绑定 spec](../../packages/ui/spec/automation-target-project-binding.md)。
存量远端行不打算回填 projectId（`update` 不承载该字段），继续按身份承载。

## 决策补充后实施（2026-11-09，第二轮）

范围：ADR 0005 决策补充拍定的三项（列表口径、协议面、项目绑定），外加 P1（调度循环下沉）。

| 项                      | 落地内容                                                                                                                                                                                                        | 验证                                                                                                 |
| ----------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| 列表口径                | 自动化列表按当前 workspace 过滤（身份 key = `workspaceIdentity?.trim() \|\| workspacePath`），顶部「当前项目 / 全部项目」开关；无 workspace 上下文时只读总览、不渲染开关                                        | `automationWorkspaceScope`（10 例）                                                                  |
| RWS-019 / 020           | 协议 create/update 承载结构化 `scheduleRule`，补 `endAt` / `modelSelection` / `mode` 与回读投影；两种周期载体互斥在 schema refine 直接拒（避免落成 -32603）                                                     | 已有 `automationProtocolScheduleRule` 回归测试；本次静态核对，未运行验收                             |
| RWS-013                 | 远端目标的 automation 写远端 projectId；`prepareProjectExecution` 改 host-scoped（`resolveAutomationProjectHostId`）；卡片与编辑页按 `(hostId, projectId)` 解析项目名，解析不到退化为路径、不上屏 identity 原文 | `automationTargetProjectBinding`、`automationDispatchProjectBinding`、`automationProjectDisplay`     |
| RWS-004（原 P1，现 P2） | P1 调度循环已从桌面进程抽到 services，executor 注入；桌面 scheduler 已改为薄壳。**2026-11-27 补完 P2–P4**：云机循环、共享派发执行器、行归属切换                                                                 | `automationClaimLease`、`automationRuntime`、`automationRunDispatch`、`automationEnvironmentRouting` |

**仍未做**：RWS-002 多窗口派发选择策略；RWS-004 残留的
「同机 Source Server 环境里的行是否搬到 WSL 侧」——需要先有产品定论，本轮按已拍板的
「同机 WSL 算远端、互斥靠认领持有者列」处理（见[下沉方案](remote-automation-scheduler-sinking-plan.md) 第七节）。

## 同轮附带修复（非远端范围）

**services 单测污染真实数据根**：`setDataBaseDir()` 压不过 env `ZCODE_DATA_ROOT`
（数据根解析顺序 `setDataRootDir > ZCODE_DATA_ROOT > {baseDir}/.zcode`），
`zcodeAgentService.test.ts:1479,1519` 与新增的 `automationProtocolCatchUp.test.ts`
都在「以为封住了」的状态下写进真实用户库。实测后果：真实 `automations` 表被写满 20 条测试行，
直接占住 `AUTOMATION_CREATE_LIMIT`，用户再也建不了定时任务。

修法：改用 `packages/services/test/helpers/sealedDataRoot.ts`（或 `setDataRootDir`）并成对复位；
`Run Now` 用例补上服务释放，否则 sqlite 句柄让 afterEach 删目录重试到 hook 超时。
污染行已按 workspace 前缀逐条清理（清理前已确认 20 行全部来自 `%Temp%\zcode-*` 夹具目录，
`tasks` 表 588 行真实数据未受影响）。

**仍存在的既存失败（非本轮引入）**：`zcodeAgentService.test.ts` 的
`automation/checkTaskBinding` 在本机 `packages/ui/vitest.config.ts` 下 5s 超时
（假 CLI 不答 `runtime/capabilities`，host 就绪路径等 3 分钟默认超时）—— 已用
`git checkout -- <file>` 跑 HEAD 原版复现，确认是基线问题；顺手保留下来的封根修改让它可以
"红但不污染"。规则文档：`packages/services/spec/test-data-root-isolation.md`。

## 遗留（分类，不需要立即决策）

**能力缺口，待排期**
RWS-007 / 008 / 009 / 010 / 011 / 012 都是「缺一条远端通道」，共享同一个前置动作：
把 `execution` 标签表落地（ADR 第 3 条）。建议作为下一轮，一次做完，不要逐个补判据。
**但标签表只是统一判据，不是通道本身**：它不能替代 reveal / open-with / loopback proxy /
browser 执行器 / 插件沙箱这些实际执行面的实现，标签对齐后各条仍需单独验收。

**工程债，待排期**

- RWS-002 的后半段：`resolveCronDispatchHost` 应按 target 选窗口，而不是恒取 Map 首项。
- RWS-021：CLI `automation-port` 与协议 schema 的能力面已经分叉两处，值得一次对齐。
- RWS-017：命令中心两处会话来源不一致（host-only 与全 workspace），属独立小修。

**已拍定，待排期**（2026-11-09 决策补充，见 [ADR 0005 文末](../adr/0005-remote-workspace-execution-ownership.md#决策补充2026-11-09)）

- RWS-004：调度器下沉已决策，P1 循环本体已实现；下行属主跟数据所在环境（远端行落云机库、
  云机自 claim）。**常驻前置已成立**（生产连远端走 probe → `serve --daemon`，daemon 由 OS 服务/
  supervisor 保活），但循环目前仅由桌面 scheduler 装配。剩余工程项是云机装配循环、注入进程内
  executor，以及切换行归属，见[下沉方案](remote-automation-scheduler-sinking-plan.md)。凭据沿用
  现有 Provisioning（用户自己的 key / 登录态），**不存在「谁付费」的产品问题**；执行记录留在
  执行环境，不回抄本机库。

**已接受现状**

- RWS-006：CUA 在远端 workspace 关闭 —— 操作的是本机屏幕，无产品意义。
- 关闭桌面后云机不继续跑任务 —— **过渡期现状**（云机常驻已成立，但云机上没有打卡循环；
  RWS-004 已排期）。
- off-peak 不支持远端（调度与执行都要求本机资源）。
- 远端目标的 automation 行现在带远端 projectId，且只在所属 Host 内解析（见上「已知取舍」）。
