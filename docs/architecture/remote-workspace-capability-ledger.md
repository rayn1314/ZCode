# 远端 workspace 能力台账

## 文档状态

- 状态：Open
- 建立日期：2026-11-09
- 审阅基线：`main@d7b8006a`
- 配套决策：[docs/adr/0005-remote-workspace-execution-ownership.md](../adr/0005-remote-workspace-execution-ownership.md)
- 用途：记录「云机（远端 workspace）上做不到 / 会做错」的能力缺口，按稳定 ID 修复、验证、关闭
- 与 R3 台账的关系：[r3-source-server-remote-open-issues.md](r3-source-server-remote-open-issues.md)
  记录远端主链（连接、恢复、身份、生命周期）的问题；本文只记录**能力覆盖面与属主归属**，
  不重复主链问题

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

| ID      | 严重度 | 类别      | 问题摘要                                                                                              | 置信度       | 状态      |
| ------- | ------ | --------- | ----------------------------------------------------------------------------------------------------- | ------------ | --------- |
| RWS-001 | P0     | 点火属主  | 远端 tab 创建的 automation 落在云机库，无人消费                                                       | 高风险待复现 | 待验证    |
| RWS-002 | P1     | 点火属主  | 多窗口派发恒取首个 host，远端会话在别窗即失败                                                         | 已确认       | 修复中    |
| RWS-003 | P1     | 点火属主  | 无窗口时派发停摆且界面无提示                                                                          | 已确认       | 待验证    |
| RWS-004 | P2     | 点火属主  | 云机缺打卡循环与进程内执行器（常驻已成立，原「stdio 随连接退出」判断被取证推翻）                      | 已确认       | P1 已实施 |
| RWS-005 | P2     | 点火属主  | 闲时任务入口隐藏但资格查询仍打到远端 host                                                             | 已确认       | 待验证    |
| RWS-006 | P2     | UI 专属   | CUA 在远端 workspace 关闭                                                                             | 已确认       | 不修复    |
| RWS-007 | P2     | UI 专属   | 插件 UI 面板在远端 workspace 整体关闭                                                                 | 已确认       | 待修复    |
| RWS-008 | P2     | UI 专属   | 工作流产物「在工作区显示 / 浏览器打开」远端不可用                                                     | 已确认       | 待修复    |
| RWS-009 | P2     | UI 专属   | 「在文件管理器中显示」对 SSH/Docker 关闭（WSL 例外）                                                  | 已确认       | 待修复    |
| RWS-010 | P2     | UI 专属   | 「打开方式」按远端类型收窄，Docker 全空                                                               | 已确认       | 待修复    |
| RWS-011 | P2     | UI 专属   | 媒体预览 loopback 代理对 `server` 型远端不启用                                                        | 已确认       | 待修复    |
| RWS-012 | P2     | UI 专属   | Browser 录制本身在桌面，只有产物上传可走远端                                                          | 已确认       | 待修复    |
| RWS-013 | P0     | Host 归属 | 自动化创建按「当前 tab」提交，不按「目标项目」（含远端 projectId 归属）                               | 已确认       | 已修复    |
| RWS-014 | P0     | Host 归属 | Goal 创建同款：本机路径发给远端 host                                                                  | 已确认       | 待验证    |
| RWS-015 | P1     | Host 归属 | 压缩设置注释称 Local Host，实现随远端漂移                                                             | 已确认       | 待验证    |
| RWS-016 | P1     | Host 归属 | 用量账本未固定本机 host（语义待定）                                                                   | 高风险待复现 | 待修复    |
| RWS-017 | P2     | Host 归属 | 命令中心会话搜索 `scope:"host"` 只匹配本机会话                                                        | 已确认       | 待修复    |
| RWS-018 | P1     | 协议面    | 自动化协议 create/update 丢弃 `catchUpMissed`，回读投影也丢 `objective`/`deadlineMs`                  | 已确认       | 待验证    |
| RWS-019 | P1     | 协议面    | 协议 create 不接受 `scheduleRule`，手机/协议侧无法表达起始时刻与一次性                                | 已确认       | 已修复    |
| RWS-020 | P2     | 协议面    | 协议 update 缺 `modelSelection`/`mode`，create/update 都缺 `endAt`                                    | 已确认       | 已修复    |
| RWS-021 | P2     | 协议面    | CLI `automation-port` 通道比协议 schema 更窄（不发 `catchUpMissed`/`objective`/`deadlineMs`/`endAt`） | 已确认       | 待修复    |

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
- 全仓 `claimDue` 只有两处调用，均在桌面 scheduler：`packages/desktop/src/scheduler/index.ts:95,103`。

**行为**：远端 tab → 自动化 → 新建，保存成功、列表可见，到点不触发。

**范围史**：这不是漏写。「远端 cron automation」被 R3 测试方案显式列在「不扩展的产品范围」
（[r3-remote-automation-plan.md](../testing/r3-remote-automation-plan.md) §2「Feature Summary 与范围发现」）。
本条登记的是「现在决定纳入范围」之后的实现缺口，处置依据见 ADR 0005。

**处置（本轮）**：按 ADR 第 1 条，automation CRUD 一律打本机权威 host，target 作为数据；
远端 tab 的面板读写的就是本机库（沿用 `listAllAutomations` 的全局视图，行自带目标身份）。
云机库里已存在的历史行不迁移，随云机数据根自身生命周期（登记在下方「遗留」）。

### RWS-002 多窗口派发恒取首个 host

**证据**：`packages/desktop/src/main/index.ts:723` `const first = windowHostProcessMap.values().next();`
→ `desktopCronScheduler.ts:120-131`；host 侧 `packages/desktop/src/host/index.ts:877-897`
只在**接收 host 自己的** registry 里 `findSessionForWorkspace`，找不到就抛
`"Automation 目标 Remote Host 当前不可用"` 并按 transient 退避重试。

**处置**：派发按 target 选 host（持有该 workspace 的窗口），全部未命中时区分
「无窗口」与「项目未连接」两种错误并报到 UI；本轮先做错误可观测，选 host 留待 RWS-002 后续。

### RWS-003 无窗口时派发停摆且界面无提示

**证据**：`desktopCronScheduler.ts:121-131` 回执 `no local host available` + transient；
托盘常驻但窗口全关时 scheduler 仍在跑、`resolveCronDispatchHost()` 返回 `null`。

**处置**：错误落到 automation 行并显示在卡片上，避免「列表躺着不动」。

### RWS-004 云机上的打卡循环缺失（原题：SSH stdio server 随连接退出）

**证据**：`packages/server/src/stdio-lifecycle.ts:100-106`（stdio 形态不按空闲退出，只在
stdio 关闭/报错时结束）。**但生产连接路径根本不走 stdio**：桌面连接是 probe `status.json`
→ 必要时 `serve --daemon`（`packages/desktop/src/host/sourceServerConnectionManager.ts:1490`、
`packages/server/src/source-server/transportAdapter.ts:431`），daemon 由 OS 用户服务或脱离式
supervisor 保活（`zcode-server-cli/src/cli.ts:298-381`）。真正缺的是：`packages/server/src`
与 `packages/zcode-server-cli/src` 里 automation 相关代码为零（无循环、无进程内执行器），
行仍写在桌面库。

**决策依据**：ADR 第 4 条已更正原判断；终局形态与实施阶段见
[云机常驻与调度下沉方案](remote-automation-scheduler-sinking-plan.md)。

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

**证据**：`packages/ui/src/app-shell/AnimatedSidePanePanel.tsx:598-602`、
`packages/ui/src/plugin-ui/adapters/usePluginUiHost.ts:20-31`、
`packages/ui/src/plugin-ui/adapters/pluginUiBackground.ts:20`（远端结果**静默丢弃**）。
**性质**：沙箱在桌面 main、数据在远端，本是 `hybrid`；静默丢弃尤其不可接受。

### RWS-008 工作流产物「在工作区显示 / 浏览器打开」

**证据**：`packages/ui/src/lib/workflowArtifactOpen.ts:17-30`、
`packages/ui/src/app-shell/workflow-artifacts/artifactPresentation.tsx:236-250`。
**性质**：远端路径本机不存在，缺的是「在远端打开」通道，不是必然缺失。

### RWS-009 「在文件管理器中显示」对 SSH/Docker 关闭

**证据**：`packages/ui/src/hooks/useFileContextActions.ts:46-51`（WSL 例外走 UNC）、
`packages/ui/src/workspace-file-tree/WorkspaceFileTree.tsx:129-145`。
**性质**：同 RWS-008，缺远端 reveal 通道。

### RWS-010 「打开方式」按远端类型收窄

**证据**：`packages/ui/src/lib/workspaceEditorSelection.ts:28-56`（SSH 仅 VS Code、
Docker 全空）、`packages/ui/src/OpenSplitButton.tsx:107-123`。

### RWS-011 媒体预览 loopback 代理对 `server` 型不启用

**证据**：`packages/desktop/src/host/index.ts:2214-2216`、`host/remoteMediaPreviewProxy.ts:46`。

### RWS-012 Browser 录制本身在桌面

**证据**：`packages/desktop/src/main/browserView/electronBrowserWebmRecorder.ts:177`；
产物上传可走远端（`host/index.ts:344-354` 取 `browserRecordingUploader`）。

---

## C 类：Host 归属混用

### RWS-013 自动化创建按「当前 tab」提交（P0）

**证据**：`AutomationsSection.tsx:547,1116-1128` 用 `useServices()` 的 `zcodeAgentService` 提交；
候选项目来自 `packages/ui/src/hooks/useAutomationProjectOptions.ts:21-28`（base host、仅
`hostId === "local"`、不带 identity）；`AutomationEditView.tsx:1379,1406-1412` 的
`reconcileAutomationWorkspaceSelectionKey` 在候选里找不到首选时回落到 `options[0]`
（第一个本地项目）。
**行为**：远端 tab 新建 → 目标静默变成第一个本机项目；或选中本机项目 → 本机路径发往云机。
**处置（本轮）**：提交打本机权威 host；候选放宽为「本机项目 + 在线远端项目（带 identity）」，
off-peak 表单保持仅本机。

### RWS-014 Goal 创建同款（P0）

**证据**：`packages/ui/src/app-shell/GoalsPanel.tsx:59`（`useServices()`）+
`GoalEditView.tsx:122-130`（选本机项目时丢弃 identity）。
**处置（本轮）**：按 target 解析 host（goal 属执行期事实，跟随目标环境）。

### RWS-015 压缩设置注释与实现矛盾（P1）

**证据**：`packages/ui/src/settings/SettingsPage.tsx:2199-2205` 注释称「与设置数据同源（Local Host），
不随远程 workspace 漂移」，但 `ContextCompactionSection.tsx:34` 的 `useSettings()` 未被
`localHostServices` 包裹。
**处置（本轮）**：按注释对齐实现。

### RWS-016 用量账本未固定本机 host（P1，语义待定）

**证据**：`packages/ui/src/hooks/useUsageStats.ts:83,192,253` 全部 `useServices()`；
`SettingsPage.tsx:2275-2286` 未包 `localHostServices`，而同类 DataMigrationPanel 包了
（`:2253-2256`，注释「迁移探测并搬的是本机的其它身份数据根」）。
**待定**：账本是否按 host 分别记账。倾向「本机权威」，待确认后修。

### RWS-017 命令中心会话搜索 `scope:"host"` 只匹配本机（P2）

**证据**：`packages/ui/src/command-center/CommandCenterDialog.tsx:476-485`（`scope: "host"`）
对照 `v4/windowControllerTaskListRegistry.ts:60-62`（`host` 只匹配 `!sourceServerId && !remoteSessionId`）；
空 query 的「最近」列表（`:486-494`）却包含远端任务 —— 前后不一致。
对照正确做法：`TaskSearchDialog.tsx:108-118` 传真实 workspaceTabs。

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

### RWS-019 协议 create 不接受 `scheduleRule`（P1）

**证据**：`packages/shared/src/zcode-protocol/index.ts:4198-4241`（create params 只有
`intervalUnit + interval` 长间隔 carrier，无 `scheduleRule`）；update params `:4248-4310` 同。
**影响**：手机/协议侧无法表达「一次性任务」与「首次触发时刻」，与
`packages/services/spec/automation-schedule-start-and-oneshot.md` 的能力面不一致。
**待决策**：直接暴露 `scheduleRule` 会把 cron 语义固化进协议；也可只补「一次性」一个能力位。

### RWS-020 协议 update 缺 `modelSelection` / `mode`，create/update 都缺 `endAt`（P2）

**证据**：`packages/shared/src/zcode-protocol/index.ts:4248-4310`（update params）与
`:4198-4241`（create params）对照直接通道 `zcodeAgentService.ts:5863-5910`。
**影响**：手机/协议侧改不了模型与权限模式，也无法设结束时刻（`endAt` 只能由 UI 直连通道写）。
**未修原因**：扩大协议面属于能力决策，与 RWS-019 一起判。

### RWS-021 CLI `automation-port` 通道比协议更窄（P2）

**证据**：`apps/zcode-cli/packages/bootstrap/src/zcode-protocol/automation-port.ts` 的
create/update 从不发送 `catchUpMissed` / `objective` / `deadlineMs` / `endAt` / `scheduleRule`。
回读侧仅 `scheduleRule` 已带（`:290-292`，开源初版即有），缺的是 `objective` /
`deadlineMs` / `catchUpMissed` / `endAt`（`CronAutomationSchema` 本也不含这些字段，
`apps/zcode-cli/packages/contracts/src/tools/automation.ts:274-294`）。
2026-11-27 复核：原「回读也不带 scheduleRule」的措辞不准确，已按代码更正。
**影响**：模型侧（CronCreate/CronUpdate 工具）表达不了「错过补跑」「会话目标」「截止」，
与桌面 UI 的能力面不一致。

---

## 本轮已实施（2026-11-09，`main` 之上）

范围：RWS-001 / 002(部分) / 003 / 005 / 013 / 014 / 015 / 018。

| 项            | 落地内容                                                                                                                                                                    | 验证                                                                                           |
| ------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| RWS-001 / 013 | `AutomationsSection` 的 automation 通道固定本机权威（CRUD/列表/运行/启停/删除/runs），目标只作为数据；候选项目放宽为「本机 + 在线远端（带 identity）」，off-peak 保持仅本机 | `automationAuthorityOwnership`、`automationProjectOptions`、`automationsPopulatedListFidelity` |
| RWS-013       | 首选目标不在候选里时**明确置空**并禁用提交，不再回落第一个本地项目（`reconcileAutomationWorkspaceSelectionKey` 新增 `"none"` 档）                                           | `automationWorkspaceSelection`                                                                 |
| RWS-013       | 会话候选与模型目录按 **target** 取服务，不再用当前 tab 的服务配别的路径                                                                                                     | `automationAuthorityOwnership`                                                                 |
| RWS-014       | Goal 表单按 target 解析服务列表并把 `agentService` 随提交载荷下发；选中本机项目不再丢 identity                                                                              | `automationAuthorityOwnership`                                                                 |
| RWS-015       | 压缩设置显式注入本机权威通道，与既有注释一致                                                                                                                                | 同上                                                                                           |
| RWS-005       | off-peak 资格查询固定本机权威                                                                                                                                               | `useOffPeakEligibility`                                                                        |
| RWS-018       | 协议 create/update 与回读投影补齐字段                                                                                                                                       | `automationProtocolCatchUp`（3 例）                                                            |
| RWS-002/003   | 卡片显示派发失败原因（`automation.last_error` 已有，不新增字段），远端未连接/无可用窗口映射成可读文案                                                                       | `automationFailureReason`                                                                      |

**未做（登记如上）**：RWS-002 的「派发按 target 选窗口」仍在 `packages/desktop/src/main/index.ts`，
本轮只做了错误可观测；RWS-019/020/021 需能力决策。

**已知取舍（2026-11-09 已解除）**：本轮把 `prepareProjectExecution` 改成 host-scoped
（`resolveAutomationProjectHostId` 按 `workspaceIdentity` 取归属，路由到目标 Host 的
`IProjectService`），远端目标的 automation 行现在带远端项目 id 且只在它所属 Host 内解析。
旧代码「只查本机项目表且强制 `hostId: "local"`」的两条错误路径（解析到不存在项目 /
静默绑成「本机 + 丢失身份」）已消除，边界与失败语义见
[远端任务的项目绑定 spec](../../packages/ui/spec/automation-target-project-binding.md)。
存量远端行不打算回填 projectId（`update` 不承载该字段），继续按身份承载。

## 决策补充后实施（2026-11-09，第二轮）

范围：ADR 0005 决策补充拍定的三项（列表口径、协议面、项目绑定），外加 P1（调度循环下沉）。

| 项            | 落地内容                                                                                                                                                                                                        | 验证                                                                                             |
| ------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------ |
| 列表口径      | 自动化列表按当前 workspace 过滤（身份 key = `workspaceIdentity?.trim() \|\| workspacePath`），顶部「当前项目 / 全部项目」开关；无 workspace 上下文时只读总览、不渲染开关                                        | `automationWorkspaceScope`（10 例）                                                              |
| RWS-019 / 020 | 协议 create/update 承载结构化 `scheduleRule`，补 `endAt` / `modelSelection` / `mode` 与回读投影；两种周期载体互斥在 schema refine 直接拒（避免落成 -32603）                                                     | `automationProtocolScheduleRule`（4 例）                                                         |
| RWS-013       | 远端目标的 automation 写远端 projectId；`prepareProjectExecution` 改 host-scoped（`resolveAutomationProjectHostId`）；卡片与编辑页按 `(hostId, projectId)` 解析项目名，解析不到退化为路径、不上屏 identity 原文 | `automationTargetProjectBinding`、`automationDispatchProjectBinding`、`automationProjectDisplay` |
| RWS-004（P1） | 调度循环从桌面进程抽到 services，executor 注入；桌面 scheduler 改为薄壳                                                                                                                                         | 见 `packages/services/spec/automation-scheduler-loop.md`                                         |

**仍未做**：RWS-002 多窗口派发选择策略；RWS-021 CLI `automation-port` 对齐；RWS-004 的 P2–P4
（云机接线、行归属切换，见[下沉方案](remote-automation-scheduler-sinking-plan.md)）。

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

**工程债，待排期**

- RWS-002 的后半段：`resolveCronDispatchHost` 应按 target 选窗口，而不是恒取 Map 首项。
- RWS-021：CLI `automation-port` 与协议 schema 的能力面已经分叉两处，值得一次对齐。
- RWS-017：命令中心两处会话来源不一致（host-only 与全 workspace），属独立小修。

**已拍定，待排期**（2026-11-09 决策补充，见 [ADR 0005 文末](../adr/0005-remote-workspace-execution-ownership.md#决策补充2026-11-09)）

- RWS-004：调度器下沉为目标态，下行属主跟数据所在环境（远端行落云机库、云机自 claim）。
  **常驻前置已成立**（生产连远端走 probe → `serve --daemon`，daemon 由 OS 服务/supervisor 保活），
  缺的是循环 + 进程内执行器 + 行归属切换，见
  [下沉方案](remote-automation-scheduler-sinking-plan.md)。凭据沿用现有 Provisioning
  （用户自己的 key / 登录态），**不存在「谁付费」的产品问题**；执行记录留在执行环境，
  不回抄本机库。

**需要决策才能动**

- RWS-016：账本按 host 还是本机权威。

**已接受现状**

- 关闭桌面后云机不继续跑任务 —— **过渡期现状**（云机常驻已成立，但云机上没有打卡循环；
  RWS-004 已排期）。
- off-peak 不支持远端（调度与执行都要求本机资源）。
- 远端目标的 automation 行现在带远端 projectId，且只在所属 Host 内解析（见上「已知取舍」）。
