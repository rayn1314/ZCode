# 定时任务列表跟随当前 workspace，并保留「全部项目」总览

- 主责包：`packages/ui`
- 跨包影响：无协议改动。行归属切换（多源合并、按行来源路由）见
  [services 侧 spec](../../services/spec/automation-remote-ownership.md) D5–D7；本 spec 只描述视图作用域。

## 背景与问题

产品依据：[ADR 0005 决策补充（2026-11-09）](../../../docs/adr/0005-remote-workspace-execution-ownership.md) 与
[远端 workspace 能力台账](../../../docs/architecture/remote-workspace-capability-ledger.md) 遗留节的「已拍定，待排期」：

> 远端 tab 的自动化列表：改为按当前 workspace 过滤，顶部保留「全部项目」开关。

第一性原则是「本机是遥控器，执行在远端计算机上」：进了哪个环境，就看哪个环境的定时任务。
但旧行为是**反过来的**——

- `automationManagementStore` 的 `loadInto` 并行读取**本机库 ∪ 各在线远端库**的
  `listAllAutomations()`，把合并后的行灌进 `state.automations`（来源随行记在 `originByAutomationId`）；
  视图作用域只决定展示哪些行，不改变行归属。
- `AutomationsSection` 直接渲染这份（按作用域过滤后的）列表，于是站在项目 A 的 tab 里，会看到项目 B、C 的任务，
  还能点开编辑；远端项目与本地项目的行混在一起，用户无法从列表判断「现在这个环境有哪些任务」；
- 无 workspace 上下文的挂载点（未打开项目的全局设置页）只落一张「打开一个工作区以管理它的定时任务」
  提示卡，连全局总览都看不到。

因此需要：**视图层按当前 workspace 过滤，同时保留一键切到「全部项目」的总览**。

## 设计决策

1. **过滤在视图层。** 数据源是各来源环境的 `listAllAutomations()`（并行、`Promise.allSettled` 合并），
   过滤只做前端投影，不新增服务端参数。行携带 `workspacePath` + `workspaceIdentity` 标明目标 workspace；
   行的**归属环境**另由 `originByAutomationId` 记录，写操作按归属路由，与当前 tab 无关。
   单源失败只把该源标成离线并在面板提示，不清空其它来源的行。
2. **匹配口径沿用全仓唯一的 workspace 身份 key：`workspaceIdentity?.trim() || workspacePath`。**
   直接调用 `@zcode/shared` 的 `resolveWorkspaceKey`，不另发明比较方式，也不只按 path 匹配：
   远端行（如 `remote:ssh:<host>:<port>:<user>:<path>`）与同一个远端 tab 的 `workspaceIdentity` 必须能对上，
   而同一个 `/srv/app` 在本地与远端是**两个不同的项目**。
3. **顶部开关「当前项目 / 全部项目」，状态只存组件本地。** 默认「当前项目」（跟随传入的 workspace）。
   开关是列表视图偏好，不是设置项：不写进 settings 持久化，不引入新的状态所有者。
4. **没有 workspace 上下文就不显示开关，也不过滤。** 三个挂载点逐个核对：
   - `WorkspaceShellLayout` 两处（`:2466`、`:2908`）传 `workspaceAbsPath` + `workspaceIdentity`，是当前 workspace → 默认过滤；
   - `SettingsPage:2299` 传 `activeWorkspacePath` + `activeWorkspaceIdentity`，有活动 tab 时同样是明确 workspace → 默认过滤；
   - `SettingsPage` 在**未打开任何项目**（`Root.tsx` 的独立设置页分支）时 `activeWorkspacePath === null`：
     没有「当前项目」可跟随，此时显示**全部项目的只读总览**，并且**不渲染开关**——
     不给用户一个永远切不动、或切了也不生效的控件。
5. **写入口跟着 workspace 走。** 创建/编辑/启停/删除都需要一个目标项目，`automationManagementStore`
   的写动作也以当前列表作用域为前置条件；无 workspace 上下文的全局总览因此只做浏览：
   收起刷新、创建入口、模板区、卡片点击与行内操作菜单，避免按钮点了必然失败。
6. **空态分三档，不能把「过滤后为空」显示成「没有数据」。** 见下节。

## 行为

作用域判定（`packages/ui/src/settings/automationWorkspaceScope.ts`）：

- 当前身份 key = `resolveCurrentWorkspaceKey({ workspacePath, workspaceIdentity })`，即
  `workspaceIdentity?.trim() || workspacePath`，两者都为空（trim 后）时为 `null` → 无上下文；
- 行身份 key = `resolveAutomationRowWorkspaceKey(row)`，用行上的 `workspacePath` / `workspaceIdentity` 同口径计算；
- `filterAutomationsByWorkspaceScope(rows, { scope, workspacePath, workspaceIdentity })`：
  `scope === "all"` 或当前 key 为 `null` 时原样返回全部行；否则只保留行 key 与当前 key 相等的行。

列表行为（`AutomationsSection`）：

| 场景                                 | 列表内容                           | 顶部开关   | 写入口 |
| ------------------------------------ | ---------------------------------- | ---------- | ------ |
| 明确 workspace，「当前项目」（默认） | 只含本项目的行                     | 显示       | 正常   |
| 明确 workspace，「全部项目」         | 所有项目的行（保持服务端返回顺序） | 显示       | 正常   |
| 无 workspace 上下文（全局设置页）    | 所有项目的行                       | **不显示** | 收起   |

空状态：

- 有行 → 正常渲染卡片网格（状态筛选、形态筛选、`hasAnyTasks` 派生的 tab / 模板 / keep-awake 全部按**过滤后**的行数判断）；
- 「当前项目」过滤后为 0 行，但本机库里还有其它项目的行 → 显示
  `data-automations-workspace-scope-empty` 空态：标题「当前项目还没有定时任务」、
  提示「其它项目可能还有任务，切到「全部项目」可以查看。」，并给出直接切到「全部项目」的按钮
  （`automations.workspaceScope.empty.*`，中英双语）；
- 「全部项目」也为 0 行（或全局总览为空）→ 沿用现有空态卡 `data-automations-empty-state`
  （`automations.empty.title`）。

离线环境提示：

- 条件：远端端点自身判定离线，或最近一次列表读取把该环境标成失败
  （`environmentStatus[key].online === false`）。本机不参与——本机没有「连接」这回事。
- **提示范围必须跟列表作用域一致。**
  - 「全部项目」：报出所有离线环境——这些环境的行本应出现在总览里，缺了是信息损失；
  - 「当前项目」：只报**当前 workspace 所属环境**。其它环境的行本来就会被作用域过滤掉，
    把它们点名成「未连接」放在当前项目页面上，会被读成「当前项目自己断开了」
    （实测：站在本机项目看到无关的 WSL 设备离线提示）。当前环境是本机时因此不出现提示。
- 文案必须**点名到环境**（`automations.environment.offlineHint`，占位符 `{names}`）：
  设备名来自端点 `label`（设备名 → host target 兜底），只报数量用户无法判断是哪个环境、也无从处理。
- 多个环境时用 `Intl.ListFormat`（按当前语言连接，中文为「A、B和C」）；同一台设备的多个项目
  label 相同，去重后只出现一次。
- 只占一行紧凑提示，不弹框、不伪造空列表；行本身仍然不可见，也不提供「重连」按钮
  （连接入口在设备/项目侧，不在这里复制第二套）。

其它约束：

- 创建数量上限按**库（来源环境）**判断（`AUTOMATION_CREATE_LIMIT` 是每个库 20 条），
  不能拿合并后的总数去卡某一来源；表单按目标项目所属环境计数，store 与服务端事务做最终校验；
- 深链定位（`openAutomationId`）仍对全量行解析，不受视图作用域影响；
- **遗留目标与定时任务共用同一套作用域与来源标识。** 遗留目标是"未被任何目标形态
  automation 引用的 `session_target`"，数据源是 `listSessionGoals({ scope: "all" })`，
  一次取当前环境的跨项目全量目标。三处口径必须一致：
  1. **被引用判定基于全量 automation，不看视图 scope。** `referencedGoalSessionIds` 必须从
     `state.automations`（本机 ∪ 各在线远端的合并行）收集，不能从过滤后的 `scopedAutomations`
     收集——否则站在项目 A 时，项目 B 里被活跃定时任务引用的目标因为它的 automation 不在
     当前 scope 里而减不掉，被误列为"遗留目标"。
  2. **展示按列表 scope 过滤。** 遗留目标与定时任务卡同样过 `filterAutomationsByWorkspaceScope`，
     身份 key 仍是 `workspaceIdentity?.trim() || workspacePath`。「当前项目」只显示本项目的
     遗留目标；「全部项目」显示全部（范围仍是目标数据源所在的当前环境）。无 workspace 上下文
     时整段不渲染（沿用 `hasWorkspaceContext` 前置条件）。
  3. **行上必须标出所属项目。** 遗留目标卡复用定时任务卡的**项目徽标**（同一
     `resolveProjectDisplay` 口径，解析不到项目名时退化为可读的 workspace 路径）。条目本身带
     `workspacePath` / `workspaceIdentity`，不能出现"有数据但不标来源"的裸卡。遗留目标的数据源
     是当前 tab 环境的 `goalAgentService`（单个来源），每行环境相同，故**不重复渲染环境徽标**——
     那只会给本已拥挤的列表再加零信息量的噪声。顶部「未连接的环境」提示已经承担环境级说明。

## 所有权与不变式

- **数据源所有者不变**：`automationManagementStore` 持有合并后的全量行与每行来源环境，
  `AutomationsSection` 只读投影；不新增第二份列表状态、不新增服务端查询参数。
- **身份比较只有一个口径**：视图过滤与全仓其它 workspace 作用域逻辑共用 `resolveWorkspaceKey`；
  禁止在这里出现「按 path 前缀比较」「按 host 比较」等第二套判定。
- **作用域状态的所有者是组件本体**：`useState` 本地状态，跟随传入 workspace 变化时保持用户选择，
  不落盘、不进 settings、不跨挂载点共享。
- **无上下文 ⇒ 不过滤 + 无开关**：两者必须同时成立，不能出现「显示全部但仍有一个切不动的开关」。
- 挂载点只通过已有的 `workspacePath` / `workspaceIdentity` props 表达上下文，不新增 props。

## 失败语义

- 某个来源的 `listAllAutomations()` 失败：只把该环境标成离线（`environmentStatus` + 面板「未连接」提示），
  其它来源的行照常展示；不允许因一个来源失败清空整张列表。本机来源失败同样按此处理。
- 行缺少 `workspacePath`（历史数据脏行）：`resolveAutomationRowWorkspaceKey` 得到空串，
  「当前项目」视图不会把它算到任何项目下；「全部项目」视图仍能看到它——宁可让用户在总览里发现脏数据，
  也不要静默丢弃。
- 无 workspace 上下文的只读总览不会发起写操作：即使底层 `automationManagementStore` 的写动作
  在空作用域下会被前置条件拦下，界面也不提供会失败的入口。
- 本 spec 不引入重试、超时或兜底分支：过滤是纯函数，空结果是正常状态而不是错误。
