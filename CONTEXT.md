# ZCode 领域词汇

本文件统一定义 ZCode 的领域术语，供页面、服务和文档使用。新增或修改行为前先对照本表，避免同一概念出现多个名字。

插件设置页及其市场浏览/安装体验的领域词汇表。2026-07 商店化重设计引入了一批容易混淆的术语，本文件是唯一裁决来源。

## 核心域

**Workspace（工作区）**:
用户打开的本地项目目录，或通过 remote 接入的远端目标。
_Avoid_: 项目、仓库（口语可用，文档统一"工作区"）

**workspacePath**:
workspace 的本地文件系统路径。用于文件操作、命令 cwd、Git 和路径展示。
_Avoid_: 拿它当身份键

**workspaceIdentity**:
workspace 的身份键，用于去重、绑定、缓存、队列、持久化和请求关联的身份隔离。身份键统一为 `workspaceIdentity?.trim() || workspacePath`，本地保留路径 fallback；远端 identity 由 `packages/shared/src/remote-workspace-identity.ts` 的 `buildRemoteWorkspaceIdentity` / `parseRemoteWorkspaceIdentity` 构造和解析，不在业务代码里手写格式。
_Avoid_: 远端链路只按路径匹配

**Remote Workspace Identity Merge（远程身份归并）**:
历史条目按「同 kind + 同 authority（仅 WSL 放宽 user 段通配）+ 同归一化路径」把 canonical 化后的连接 target 归并回既有条目并沿用其存量 identity；身份是数据归属键，不得因 target 格式演进静默升级，格式升级走显式迁移。规则见 `packages/ui/spec/remote-workspace-identity-merge.md`。
_Avoid_: 按 target 现算身份逐字比对历史条目、连接时静默换身份 key

**Task（任务）**:
可被调度、恢复和归档的工作单元，持久化在 `tasks-index.sqlite`。
_Avoid_: 把一次会话当成一个任务

**任务 / 自动化（Task Automation）**:
任务**定义**实体，持久化在 `automations` 表。一组可执行定义 + 三组可选配置互不排斥：开始调度（`cronExpr`，空串 = 纯模板仅手动运行）、截止时间（`deadlineMs` 墙钟，到点先放行一轮收尾再硬停）、会话目标（`objective` + 挂会话 `targetTaskId`，触发时经 `session/goal set` 落到 `session_target`）。四种形态：仅定时开始（= 原自动化）/ 仅截止（= 原目标任务）/ 纯模板 / 组合。任务**定义**在 automations，**执行状态**在 `session_target`（见 Session Goal 词条），两库以 targetTaskId/sessionId 关联，不双写、不物理合并。
_Avoid_: 把执行状态（`session_target` 行）当任务实体；把「任务」与 Task（`tasks-index.sqlite` 的工作单元）混用

**调度规则（Schedule Rule）**:
automation 的权威调度描述，`scheduleRule` 字段承载首轮时刻（`startAt`）、真实间隔（每 N 小时 / N 天这类 cron 表达不了的）、`recurring` / `maxRuns` 与 `endAt`；`cronExpr` 只是兼容展示，两者冲突时以 `scheduleRule` 为准。`deadlineMs` 是**会话执行**截止（触发后那轮什么时候硬停），`endAt` 是**重复**截止（此后不再产生新的一次），两个截止不同义，不可互相替代。`catchUpMissed` 决定错过窗口后是否补跑一次。
_Avoid_: 用 `cronExpr` 反推间隔与首轮时刻；把 `endAt` 当 `deadlineMs`

**执行属主 / 点火属主（Execution vs Ignition Ownership）**:
automation 行同时携带两个环境概念：**目标 workspace**（`workspacePath` + `workspaceIdentity`，任务在哪台机器/哪个目录执行）与**点火者**（跑 `claimDue` 的那个进程）。规则是「执行属主 = 目标环境，点火属主 = 调度器所在环境」：**行落在目标环境的库里，由该环境的循环点火**（远端项目 → 云机 `tasks-index`，桌面关着也照跑）。同一环境通常只有一个 dispatch 循环；同机桌面与 Source Server 共用一份 `tasks-index` 是例外，互斥靠 `claim_owner` + `claim_heartbeat_at` 心跳租约而不是「应该只有一个」。判据详见 [ADR 0005](docs/adr/0005-remote-workspace-execution-ownership.md)。
_Avoid_: 把「在远端执行」当成「在远端点火」；用「是不是远端」当唯一判据决定能力开关

**服务通道（Service Channel）**:
UI 取服务只有两条通道：`useBaseWorkspaceServices()` = **本机环境**（本机 automation 行、off-peak、跨 workspace 查询、全局设置），`useWorkspaceServices(target)` = **目标 workspace 的执行服务**（任务/会话/goal/文件/终端/模型目录）。automation 的写通道按**行/目标的归属环境**选，不按当前 tab。提交路径禁止「用当前 tab 的服务 + 参数里塞别的 workspace 路径」。
_Avoid_: 新造第三套解析器；用 `useServices()` 写跨环境数据

**环境（Host Environment）**:
一台承载执行的主机及其身份数据根，以 `hostId` 标识：`"local"` = 本机（数据根 `~/.zcode-rayn`），远端 = `remote:ssh:…` / `remote:wsl:…` / `remote:server:…`（数据根 `<serverRoot>/.zcode`）。**「全局」是每环境一份档案**，不是跨环境共享：全局工作流的文件落在各自环境的数据根 `workflows/` 下，`scope: "global"` 的协议请求由**接收方**解析它自己的根，`workspace` 只当路由载体。跨环境复用只能显式「复制到环境」（逐字节副本），不做隐式同步或迁移。GUI 的统揽式页面（工作流中枢、自动化页）按环境分列，内容不随外层当前打开的项目变化。
注意这里「全局工作流」的「全局」指**环境内的用户级作用域（相对项目）**，与「设置项归属」里的**全局执行策略**（本机一份、自动覆盖所有环境）是两个不同概念；同名不同义，判断时看它描述的是「文件放哪」还是「使用习惯」。
_Avoid_: 把「全局」理解成跨机器共享；用 `workspacePath` 判断环境（同一路径在本地与远端是两个项目）；把跨环境复制写成移动；混淆两种「全局」

**设置项归属（Settings Ownership）**:
设置页先按「这个东西描述谁」分三类，再决定读写目标。**全局执行策略**（上下文压缩、工具搜索、原生搜索增强、问答自动选择、授权超时自动拒绝、model IO 保留、插件自动推荐）描述使用习惯与成本偏好，由**本机一份权威**自动下发到所有在线执行环境，不提供设备选择器；**设备/项目内容**（记忆、指令、技能、MCP、插件、命令、子智能体、钩子）描述某台机器或仓库里存了什么，用 `settings-scope` 显式选择；**本机界面偏好**（主题、语言、字体、快捷键、消息流展示）只影响这台电脑，不参与任何同步。判据三问与成员清单见 [packages/ui/spec/settings-scope-model.md](packages/ui/spec/settings-scope-model.md)。
_Avoid_: 给全局策略加设备选择器（会造成同一策略多处漂移）；把设备/项目内容钉死本机；让本机界面偏好进入同步路径

**光说不做自动继续（Intent Continuation Guard）**:
模型输出一句「接下来要做某事」却在零工具调用处结束（`finishReason=stop`）时，运行时追加一条隐藏续跑提醒，让它接着做。判定是「五组可调词表 + 固定句子规则」，词表可在设置页编辑、默认开启；子代理不生效，每个用户轮最多自动催一次。设置归属全局执行策略（本机一份权威，自动下发）。判定入口在 core `turn-stop.ts` 的纯文本收尾分支，续跑提醒复用输出截断续写的隐藏提醒落库形态。规则见 [apps/zcode-cli/packages/core/spec/intent-continuation-guard.md](apps/zcode-cli/packages/core/spec/intent-continuation-guard.md)。
_Avoid_: 把它当成提示词问题（提示词已尽力）；用界面提示代替续跑；对子代理生效

**编辑对象（Settings Edit Target）**:
设置页里「改的是哪台机器、哪个项目的哪份配置」。它是**分区自己的状态**（`settings-scope` 的设备 + 项目选择器），不是外层当前打开的对话：页面只把当前 workspace 所在设备/项目当初始默认值，之后由用户的选择决定。**只有设备/项目内容类分区**（插件、MCP、技能、命令、子智能体、钩子、记忆、指令）按这个目标解析服务与读写文件；选中设备离线时 fail-closed。规则见 [packages/ui/spec/settings-scope-target.md](packages/ui/spec/settings-scope-target.md)。
_Avoid_: 用 `activeWorkspacePath` 当编辑目标；在分区内另建第二套项目选择器

**Session（会话）**:
一次可恢复的对话与执行上下文，归属于某个 workspace；一个 workspace 下可有多个 session。
_Avoid_: 与 Task 混用

**Session Goal（会话目标）**:
任务的**执行状态**行，挂在一个 session 上，持久化在 `session_target` 表（一个 session 至多一个目标，`session_id` 即主键）。定义来源有两个：automation 的「挂会话目标」配置（触发桥接经 `session/goal set` 落下，见「任务 / 自动化」词条）与会话内 `/goal` 命令。`objective` 是目标正文，`status`（`active` / `paused` / `budget_limited` / `deadline_reached` / `complete`）是权威事实，`tokenBudget` 与 `endAtMs` 是两个相互独立的退出条件（任一触发即停，状态记录先触发者）。运行期由「每轮结束跑一次 LLM 完成校验器 → 未达成则注入续跑提醒」驱动，因此目标会自行循环到达成或触发退出条件为止。到点（`endAtMs`）采用**两段式**：先放行**一轮**收尾回合（`deadlineGraceUsed` 只在行上记一次，resume 与 set/replace 都会重置），再硬停结算 `deadline_reached` 并注入一次性提醒。规则见 `apps/zcode-cli/packages/core/spec/goal-task-panel-and-deadline.md`。
_Avoid_: 把它当成 hook / Stop 事件（`Stop` 是模型输出纯文本时的用户脚本钩子，硬上限 3 次）；把它当成每轮注入的系统提示（目标正文不进上下文前缀，只在续跑/校验/状态变更这几个既有时刻出现）；把它当成 Task（Task 在 `tasks-index.sqlite`，目标是目标的行级投影）

**Task Panel / Goals Panel（任务面板）**:
workspace 主视图「任务」= 统一面板（`AutomationsSection`），是任务定义的**管理入口 + 执行状态投影**：automation 卡片按形态（定时/目标/模板）聚合展示，挂会话目标的任务在卡片上显示执行状态徽标；升级前遗留的 `session_target`（无 automation 定义）在「目标」筛选下作为独立行展示（打开详情/清除），不搬数据。所有写入发 `session/goal` 命令族给唯一的写者（session store），面板只做投影与派生显示。当 `status === "active"` 且已过 `endAtMs` 时，按 `deadlineGraceUsed` 显示派生的「已到截止时间 · 收尾中 / 待结算」徽标，**该徽标永不写库、不参与续跑判定**。`"goals"` 主视图保留为遗留目标详情承载界面，不再从侧栏直达。数据源是 automation 列表 + workspace 级只读查询 `session/goalList`。
_Avoid_: 把它当成独立任务系统（面板按「一任务一卡片 + 一目标一会话」呈现，不触碰存储形状）；在面板里直接写状态而不是发命令

**圆桌工作台（Roundtable）**

[跨会话统筹蓝图](packages/services/spec/session-coordination-roundtable.md)中的工作区入口。一个圆桌对应一个协调组，统筹是组长会话，正式成员是可分别接管的独立根会话。圆桌负责协调这些会话的工作，原会话保留各自的消息和运行状态。当前后台能力见 [P1 契约](packages/services/src/session-coordination/CONTRACT.md)。

**Subagent Session（子代理会话）**:
子代理的会话记录，与正式会话同构（同一 AgentRuntime、同一 sessionStore、同一 `sess_*` 体系、同一条会话构造路径），以 `taskType = "subagent_child"` 与指向父会话的 `parentSessionId` 区分身份。它是可输入、可续聊、可被单独唤醒的**附属**会话：输入与正式会话走同一条准入（`packages/shared/src/zcode-protocol-v4/input-role-policy.ts`），只有**受限模式**（冷恢复时读不到 launch spec、工具面身份未还原）的会话恒拒对话输入类命令；**用户配置的工具级 hook 与 hook 信任照常生效，与正式会话同形**（hook 是用户对 Agent 施加的规则，不是会话能力，故不随会话角色收窄）；删除父会话时递归删除，中止父会话运行轮时沿树级联，关闭标签页与空闲回收不级联；它**不进入任务索引**，永不作为左栏顶层行出现，也不得再派生子代理。规则见 `apps/zcode-cli/packages/core/spec/subagent-session-as-first-class.md`。
_Avoid_: 把子代理当一次性执行体，或当与父会话平级的独立会话；把目标态当作现状；把"子会话"与 fork / 选段侧聊混为一谈（树边只认 `parentSessionId` + `taskType === "subagent_child"`）；把用户级规则（hook / 信任）当成子会话能力面去收窄

**Session Role Policy（会话角色策略）**:
以 `taskType` 为主键、输出该会话能力面（可用命令集、工具面修正、嵌套闸、交互归属、列表归属、usage 归属）的策略表，集中一处便于审查；运行期条件（身份是否已还原、目标是否可达、是否闲时轮）作为叠加项，不塞回业务代码。它的价值是"不漂移"，不是"减少分支"——把散落的分支收成一张同样复杂的表并不降低复杂度。
_Avoid_: 在业务代码里散落 `if (taskType === "subagent_child")`；把策略表当成复杂度削减

**Host（宿主）**:
承载本地 workspace 会话运行时的进程。每个窗口一个 window-scoped Local Host，本地 workspace 共享该 Host。
_Avoid_: 远端 Host、手机专用 Host

**Remote Connection Registry（远端连接注册表）**:
窗口内管理远端 workspace 连接的注册表，是全部远端 connection 的唯一 owner。远程 workspace 由它管理，不另建 Desktop Remote Host。
_Avoid_: 与 Host 混为一谈

**Attachment（挂载）**:
客户端接入 Host 的会话级资源，运行时以 `attachmentId`（`base-<uuid>`）标识。手机远控连接桌面已有 Host attachment 并复用会话运行时。
_Avoid_: 把 attachment 当成一份独立的快照或队列

**Remote Session（远程会话）**:
由 `remoteSessionId` 标识的远端连接会话，与 `workspaceIdentity` 一起贯穿远程链路传递。
_Avoid_: 只按 workspacePath 关联远端请求

**Owner / Lease（归属与租约）**:
远端 connection 的归属关系，由窗口内的连接注册表持有。切换 workspace 时释放旧 ownership；最后一个 logical owner 取消后，迟到的成功结果必须立即释放，不能复活旧连接。
_Avoid_: 多路径同时写入同一 connection

**CommandInbox（命令收件箱）**:
CLI/runtime 中对已接受的 busy/running 输入做 per-session FIFO 串行 admission 的组件，位于 `apps/zcode-cli/packages/bootstrap/src/zcode-protocol-v4/command-inbox.ts`；可对过期命令给出 `"stale"` 裁决。Renderer 只保留未提交草稿与 pending optimistic overlay。
_Avoid_: 在 Renderer 侧自行排队已提交的输入

**clientMode（客户端模式）**:
实时链路的语义开关，只有两个取值：`desktop-continuous`（桌面本地与 relay 的连续链路，配套 role `trusted-host-relay`）与 `web-remote-replayable`（手机远控的可恢复链路）。两者在 stream、snapshot、queue 和重连语义上不同。
_Avoid_: 把两条链路当成同一套恢复语义

**Product Identity（产品身份）**:
官方与自建两套并排存在的产品身份，由编译期常量 `ZCODE_DATA_ROOT_SUFFIX` 派生数据根后缀。远端 Server 的代码安装根（`~/.zcode/server<suffix>`）与业务数据根（`~/.zcode<suffix>`）**都按身份隔离**：代码隔离保证连过去跑的是匹配的构建，数据隔离保证两侧 schema 不必永远兼容。用户资产共享域（skills/commands/plugins/AGENTS.md）例外，两个身份就是同一份目录。
_Avoid_: 只隔离代码却共用后缀规则，或反过来隔离数据；把「远端历史属于该环境」当成共享数据根的理由（自建版与官方版在远端看到的是两份会话历史）

**Data Migration（数据迁移）**:
把另一个产品身份数据根里的数据按**域**搬进当前身份的产品能力，域如界面设置、服务商配置、登录凭据、会话与任务历史、用户级工作流、hooks 声明。域内策略固定（目标已有则跳过，不做覆盖开关）；来源根自动探测本机全部数据根而非写死官方；共享域（skills/commands/plugins/AGENTS.md）与权限边界（hook 信任）不在迁移内。规则见 `packages/services/spec/identity-data-migration.md`。
_Avoid_: 用"迁移"泛指改数据根指针（那是 `dataBaseDir`）、或把整根目录拷贝当成数据迁移

## 插件商店（Plugin Store）

插件设置页及其市场浏览/安装体验的领域词汇。

### 市场与来源

**Official Marketplace（官方市场）**:
ZCode 官方运营的唯一分发渠道，市场 id 为 `zcode-plugins-official`，内容 = 内置插件 + CDN 插件。是"分发渠道"而非"作者归属"——其中可以收录社区作者的插件。
_Avoid_: 把 claude-plugins-official 称作"官方市场"；"官方"泛指一切受信市场

**Builtin Plugin（内置插件）**:
随应用包一起分发、启动时播种进官方市场的插件。是官方插件的子集。
_Avoid_: 预装插件、bundled plugin（口语可用，文档统一"内置"）

**CDN Plugin（CDN 插件）**:
官方市场中通过官方 CDN 以 sha256 校验的 zip 包分发、按需下载安装的插件。
_Avoid_: 网络插件、在线插件

**Personal Source（个人来源）**:
用户自行添加的一切插件来源：claude-plugins-official、git/GitHub/URL/本地目录市场、inline 插件。
_Avoid_: 第三方市场（claude-plugins-official 也归此类，"第三方"名不副实）

**Catalog Auto-Refresh（目录自动刷新）**:
进入商店页时对 Official Marketplace 目录的节流后台刷新，用户无感知；只覆盖官方市场。
_Avoid_: 与 Manual Refresh 混用；把它称作"检查更新"（更新角标只是刷新的副产物）

**Manual Refresh（手动刷新）**:
商店页顶栏刷新按钮触发的全市场刷新，不受自动刷新节流影响。
_Avoid_: 刷新、检查更新（口语可用，文档统一"手动刷新"）

**Session Reload（会话重载）**：重建同一任务的运行实例，保留任务身份与历史。安装后的自动重载等待当前工作安全结束；不重放上一条请求。与刷新市场目录分别表述。

**Plugin Readiness（插件就绪）**：当前会话实际可以使用插件能力。安装成功、已启用和会话实例 ready 均不能独立证明插件就绪。

### 商店页结构

**Public Segment（公开）**:
商店列表页的分段之一，展示官方市场中由产品团队维护的条目；发布字段 `publisherType` 为 `official`，旧目录未提供时默认公开。
_Avoid_: 官方 tab、商店 tab

**Community Segment（社区）**:
官方市场收录的外部维护插件；从 `external_plugins/` 发布为 `publisherType: community`，与用途分类独立。

**Personal Segment（个人）**:
商店列表页的另一分段，展示全部个人来源的目录，按市场分组。
_Avoid_: 第三方 tab、我的 tab

**Featured（精选）**:
公开分段顶部的策展区，名单由官方 CDN 目录的 `featured` 字段远程控制。仅存在于公开分段。
_Avoid_: 与 Recommended 混用

**Recommended（推荐）**:
个人分段顶部的策展区，名单由仓内 `recommendedPlugins.json` 维护（当前推 claude-plugins-official 的精选插件）。仅存在于个人分段。
_Avoid_: 与 Featured 混用

**Manage Installed View（插件管理）**:
市场右上角的“插件管理”进入同一页面内的管理视图；保留全局默认和项目覆盖，可返回浏览并保留搜索、来源与管理范围。更多菜单仅暂停/启用与卸载，更新和恢复继承使用独立操作。

**UI Plugin（界面插件）**:
清单声明有效的 `ui.surfaces`，发布目录携带 `componentTypes: ["ui", …]`。未安装时使用目录能力，安装后以实际清单为准；暂停不改变分类。归属、用途和 UI 能力是独立维度。UI 专区和搜索均限定当前来源分段。

**Default UI Recommendations（默认界面推荐）**:
Side Pane 的独立精选名单，由客户端配置接口的 `uiPluginRecommendations` 下发，关联完整市场目录展示，未安装、未启用也可推荐；点击后分别安装、启用或打开真实面板。开发安装和用户安装不自动加入，与市场内完整 UI 专区不同。

### 元数据

**Store Listing（商店信息）**:
目录条目携带的展示性元数据：显示名、icon、分类、开发者、网站/隐私政策/服务条款链接、hero 图、示例提示词。描述"如何在商店里呈现"，不影响插件功能。
_Avoid_: 插件元数据（含糊，可能指 manifest）

**Plugin Manifest（插件清单）**:
插件包内 `plugin.json` 的功能性定义（commands/agents/skills/hooks/mcpServers/userConfig…）。描述"插件是什么、做什么"。
_Avoid_: marketplace.json（那是目录，不是清单）

**Example Prompt（示例提示词）**:
Store Listing 提供的可点击提示词，点击后新建会话并预填（不自动发送）。是详情页唯一的"新建会话"入口（原「立即试用」按钮已于 2026-07-14 移除）。
_Avoid_: 快捷指令、prompt 模板、立即试用

### 生命周期状态

**Plugin Lifecycle（插件生命周期）**:
用户从发现插件开始，经过查看、安装、配置、启停、使用、检查更新、升级、持久化恢复，直到卸载或恢复内置插件的完整产品路径。每个阶段都必须同时验证可见 UI 状态和对应的持久化或运行时结果。
_Avoid_: 仅把“安装成功”称为完整生命周期

**Restorable Builtin（可恢复内置插件）**:
被用户卸载并进入持久化抑制状态的 Builtin Plugin。应用重启不得自动重新播种；它继续出现在 Public Segment，并通过“安装”入口执行干净恢复。
_Avoid_: 未安装 CDN 插件、临时禁用的内置插件

**Orphaned Installed Plugin（孤立已安装插件）**:
对应 Personal Source 已被删除、但安装目录和用户数据仍保留的插件。它仍可使用、配置、启停和卸载；来源重新添加前不能更新，重新添加同一来源后恢复目录关联。
_Avoid_: 安装损坏、manifest 缺失、已卸载插件
