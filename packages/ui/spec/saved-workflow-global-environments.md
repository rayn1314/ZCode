# 全局工作流按环境分列，跨环境复用只走显式复制

- 主责包：`packages/ui`
- 跨包影响：`packages/shared`（`zcodeWorkflowsSaveParamsSchema` 增加 `script` 变体）、`packages/services`
  （`saveSavedWorkflowFromRun` 透传正文来源）、`apps/zcode-cli/packages/bootstrap`（`workflows/save` 处理器的正文来源分支）

## 背景与问题

工作流中枢与自动化页是**统揽式页面**：它们要回答「这台机器上有什么」，与「我此刻打开了哪个项目」
无关。旧实现反过来——

- 全局工作流组只有一个，数据源固定是**承载 GUI 的本机**数据根；远端会话里保存的全局档（落在远端
  数据根 `workflows/`）在中枢里完全不可见，成为孤儿文件，只能在远端会话的完成卡上看到芯片。
- 「运行于」候选被硬过滤成本机项目，「移到项目」同款。远端 run 的完成卡点「再次运行」，会把
  全局档**静默改投第一个本机项目**——用户以为在远端跑，实际在本机跑。
- 无本地项目时整组动作不可用，哪怕远端环境有项目。

代码事实（本轮核实）：协议八个 `workflows/*` 方法的 `workspace` 本就必填；CLI 对 `scope: "global"`
固定操作**自己进程**数据根下的 `workflows/`（`apps/zcode-cli/packages/bootstrap/src/zcode-protocol/saved-workflows.ts`），
`workspace` 只当路由载体。也就是说「按环境寻址」是纯路由层改动，读路径现成。缺的只有写入口：
`workflows/save` 只认 `runId`（从本进程 journal 取正文），无法把别的环境已有的正文写进来。

## 设计决策

1. **「全局」= 每环境（host）一份档案，不做跨环境同步。** 全局档的语义本来就是「这份 CLI 的身份数据
   根里的文件」；两台的机器各有各的 home。跨机器搬文件是运维动作，不是产品行为。
2. **跨环境复用 = 显式「复制到环境…」，逐字节复制。** 正文由 GUI 从源环境的 `workflows/get` 拿到，
   再写给目标环境的 `workflows/save`（新增 `script` 变体）。否决「让模型按定义重建」：重建会漂移，
   而用户要的是同一份脚本。
3. **不引入页级环境切换器，改为按环境分列组。** 用户的原话是「应该能一起显示或者当场切换」；
   并列展示比切换器少一步记忆，也直接回答「哪台机器上有什么」。组标题带环境名（本机 / 设备名），
   离线环境整组保留置灰，不消失。
4. **「运行于」跟随所在组的环境，活动项目只作初始默认值。** 活动项目与组同 host 才当默认落点，
   否则交给 reconciler 落首候选；候选不再跨环境混排（运行的目标环境 = 组的环境）。
5. **移到项目与复制都限同环境 / 目标在别的环境，但语义不同。** `workflows/move` 是「载体 CLI 自己的
   全局根 → 给定 workspace 的项目根」，跨环境坐标会搬错根，因此「移到项目」的候选仍是**本组**的项目；
   复制则必须跨组（否则没必要）。

## 行为

### 环境派生（`savedWorkflowEnvironments.ts`，纯函数）

- 按 `project.hostId` 聚合目录项目；**本机环境恒在**（哪怕没有项目），远端环境只列已登记 ≥1 个项目的 host。
- 环境 key = `hostId`（`"local"` 或 `remote:ssh|wsl|server:…`）；显示名 = 设备名注册表 → 远端 host
  target → 原 hostId。本机显示名取 i18n `workflows.hub.global.env.local`。
- `online`：本机恒 true；远端 = 该 host 有任一在线项目。
- `representative`（路由载体）：远端取首个项目；本机为 null（本机组走纯 `{scope:"global"}` 的 base 载体）。
  复制写入需要 workspace 坐标，本机回落到首个项目（`savedWorkflowEnvRouteProject`）。

### 中枢列表

| 场景                 | 全局组                  | 「运行于」候选                  | 「移到项目」候选 | 「复制到环境…」        |
| -------------------- | ----------------------- | ------------------------------- | ---------------- | ---------------------- |
| 本机组               | 恒显示（含空态）        | 本机项目                        | 本机项目         | 其它在线且可路由的环境 |
| 远端组               | 在线显示 / 离线置灰提示 | 该 host 的项目                  | 该 host 的项目   | 同上（排除自身）       |
| 候选里没有可路由项目 | 创建按钮禁用 + 提示     | 提交禁用 + `noAvailableProject` | 提交禁用 + 提示  | 该环境不出现在候选里   |

- 候选里的离线项**保留可见但置灰**（`online === false`），不再静默剔除。选择器的默认值只在在线
  候选里 reconcile。
- 组内列表 / 运行历史 / 详情（`workflows/get`、`updateMeta`、`delete`）全部走组的 target：
  本机 `{ scope: "global" }`，远端 `{ scope: "global", workspacePath, workspaceIdentity?, remoteSessionId? }`。
- 缓存分片键：本机 `"global"`，远端 `global <workspaceKey>`（`savedWorkflowStore`），绝不与项目档混片。
- 组内动作改动别的组时（移动成功、复制成功）页级 `refreshSeq` 自增，各组绕缓存重拉。

### 完成卡的「再次运行」

候选 = **这次 run 自己的环境**（`resolveHostIdFromWorkspace(run.workspaceIdentity)`），默认落点 =
这次 run 的项目。远端 run 不再被改投本机项目。

### GUI 直接启动的落点命令

启动编排（`useSavedWorkflowLauncher`，全局组与「再次运行」共用）= 在「运行于」项目里建空会话
（`createSession`）→ 向它发 `startSavedWorkflow`。`createSession` 的 RPC context **必须携带目标项目
的 `projectId`**：远端 host（`projectStorageHostId ≠ local`）的会话预订（`reserveCreatedTask` →
`assertRemoteTaskDirectories`）在目录副作用之前就要求项目归属，缺了直接拒
`project.remote-project-required`；本机 owner=local 放行无项目创建，所以漏传只在远端环境暴露。
远端项目的 `projectId` 与目标 host 的项目库同库同名（目录树按 `hostId` 路由到远端读取），可安全下发；
`remoteSessionId` 只决定连接 endpoint，不进命令参数。

### 「提升为全局」的环境范围

项目档 → 全局档始终发生在**该项目所在环境**：GUI 在该项目建会话、自动发概括提示，模型经
`SaveWorkflow(scope: "global")` 落到那个 host 自己的数据根。远端项目同样提供这个动作——旧版以
「远端 home 不进中枢」为由禁用，环境分列后这个理由不成立（提升结果就出现在该环境的全局组里）。

### 复制到环境

1. 打开窗：目标下拉 = `selectSavedWorkflowCopyTargets(environments, sourceHostId)`（排除源、离线、不可路由）。
2. 提交：源环境 `getSavedWorkflow` 取 `meta` + `script` → 目标环境 `saveSavedWorkflowFromRun({ script, meta, name, scope: "global" })`。
3. 目标环境 `target_exists` 不明文覆盖：错误原文透出（「目标环境已有同名工作流」），用户改名或删掉再来。
4. 成功后 toast 报目标环境名，并让两组重拉。

## 所有权与不变式

- **文件所有权 = 环境**：一份全局档只属于一个 host 的数据根，没有「多环境共享的一份」。任何一次写都由
  接收方 agent 按自己的根落盘。
- **GUI 不缓存跨环境正文**：复制是「读一次 → 写一次」，GUI 不保存脚本副本，也不做后台同步。
- **路由载体 ≠ 数据归属**：`workspace` 在全局档请求里只决定打到哪个 agent 进程；数据处理一律按
  `scope: "global"` 走 carrier 自己的根（CLI 侧不变式）。
- **唯一写入口**：`workflows/save` 的两条变体（`runId` / `script`）共用同一套名字校验、覆盖判定、
  类型检查与写盘；GUI 不自己拼 frontmatter。
- **默认落点只来自用户或活动项目**：reconcile 的 `first-candidate` 回退仍然允许，但它只在**在线**候选里选，
  不会是静默的跨环境改投。
- **启动 target 必须携带目标项目的 `projectId`**：直接启动（全局组）与「再次运行」（`useWorkflowRunSave`）
  构造 launch target 时不得丢弃调用方解析出的项目 id；远端 host 的 createSession 预订必填。

## 失败语义

| 失败                                                         | 表现                                                                                                                                            |
| ------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| 环境离线 / 远端连接未就绪                                    | 组内显示「连接该环境后才能读写它的全局工作流」+「连接」按钮（设备连接原语；在线态由目录广播推回），卡片与创建入口不出现；复制候选里不出现该环境 |
| 源环境读取失败（`not_found` / `parse_error` / `read_error`） | 复制窗行内错误，窗不关                                                                                                                          |
| 目标已存在（`target_exists`）                                | 复制窗行内错误「目标环境已有同名工作流」，不覆盖                                                                                                |
| 编译失败（`compile_failed`）                                 | 复制窗行内错误，带 agent 给的诊断摘要                                                                                                           |
| 写入失败（`write_error`，只读挂载 / 权限）                   | 复制窗行内错误，原文透出                                                                                                                        |
| 本机无任何项目                                               | 本机组仍显示（全局载体不依赖项目），但创建 / 运行 / 移动 / 复制入口禁用并给提示                                                                 |

## 迁移边界

- **不迁移存量文件**：远端数据根里已有的全局档，新版本打开中枢即按环境组显示；本机原有一份仍然在本机组，
  位置不变，路径也不变。
- **不做自动跨环境同步**：同一份工作流在两个环境里就是两个文件，可以各自演化。要一致就再复制一次
  （当前 `target_exists` 会拒绝，需先删旧的）。
- **协议兼容**：`workflows/save` 新增的 `script` 变体是**可选**形状；旧 GUI 只发 `runId`，旧 agent 只认 `runId`，
  互不发对方没有的字段。`zcodeWorkflowsSaveParamsSchema` 是 strict union，混发两个来源会被拒绝。
- **设置页**的分区编辑对象另见 `packages/ui/spec/settings-scope-target.md`：项目相关分区（含「指令」）
  各自持有设备/项目选择器，不继承外层活动项目。
