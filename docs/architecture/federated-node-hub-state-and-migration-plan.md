# Federated ZCode Node / Hub 状态与迁移规划

## 状态

- 文档状态：架构草案。范围事实与 Group 权威已于 2026-11-30 会话裁决（见「2026-11-30 裁决记录」）；本文主体没有宣称已批准或已实现。
- 2026-12-03 核对：裁决最小集三项中，离线摘要 catalog（`73a60fde`）与 NodeId 克隆检测/一键重置（`e5b267a1`）已在代码落地；Lite Hub 手机 relay role 仅有 spec（`packages/server/spec/lite-hub-mobile-relay-role.md`，提交 `69892acf`），无实现。
- 复核基线：2026-11-27；4.0 同步 `a4b44451`、fork 合入 `ae3475cf`，当前代码 `main@2de173d8`，工作分支 `docs/4.0-plan-reassessment-20261127`
- 范围：同一 Desktop 或 Browser Web 同时管理本机与多个 ZCode Lite / Server Node。
- 本文规划统一进程模型、通信栈、状态权威、任务聚合、扩展能力和旧数据迁移；不修改现有产品代码。
- 已确认的上层架构边界：
  - Desktop UI 和 Browser Web 都是统一 UI。
  - TUI 是 Node 本地能力，不作为跨远端 UI。
  - SSH / WSL / Docker 负责 bootstrap、发现和 transport；业务协议最终连接同一个 Node Runtime。
  - 手机 `/remote` 附着已有 Desktop Host；未来若引入 Hub，只能附着该 Hub 的 logical attachment，不独立创建 Node runtime。
  - Desktop `desktop-continuous` 与手机 `web-remote-replayable` 保持不同 delivery 语义；Browser 目标角色仍需单独裁决。

### 2026-11-27 复核结论

目标仍是草案，但现状必须按 4.0 后代码重写。当前不是“renderer 把各 endpoint 全量拉回后再聚合”的旧世界：

- Desktop 已有 per-window Controller：`packages/desktop/src/host/windowHostControllerService.ts` 导出
  `createWindowHostControllerRuntime`，`packages/desktop/src/host/index.ts:2583` 在 window-scoped
  Local Host 内创建实例 `windowHostControllerRuntime`；该实例聚合 local/remote Source，按 Source
  重建投影，离线时冻结最后成功快照，重连成功后替换旧投影，任务动作回原 Source。
- 这个 Controller 不是 app-wide Hub。每个窗口有自己的 source 注册表、连接 owner 和 attachment；未来 Hub 要跨窗口共享，必须另立 owner 与生命周期合同。
- Source Server 已有稳定 `serverId`、workspace alias 和七阶段迁移 ledger；它们目前只解决单 Server 内的身份与历史 key 归并，不是 Hub 级 `NodeId/WorkspaceId` registry。
- SSH 生产链已是 probe `status.json` → 必要时 `serve --daemon`；常驻 daemon、Supervisor 和 Core 已存在。
- 普通 Browser Web 仍直连同源 `/ws`，没有 Lite Controller。手机 `/remote` 则已经附着 Desktop 窗口已有 Host，relay/main 只透传。
- 仍缺 Hub/Node 协议、Hub 级 registry、持久离线 catalog、Node keyset 分页、Hub k-way merge、Account Control Plane 和附件 Resource Store。

因此，本文后续把工作分为“复用现有领域内核、扩展现有 Source 身份与迁移、新建 Hub/账户/资源能力”。Secret、Group、离线策略等产品选择不能被工程默认值偷偷替代。

### 2026-11-30 裁决记录

标注「已裁决」的是用户确认的事实；标注「暂定」的是会话结论，对应 Phase 开工前仍需正式复核。

- **范围事实（已裁决）**：无多人协作计划；无 Browser Web 日常入口计划。手机远控是 Mobile remote attachment（经 relay 附着 Desktop），不属于 Browser Web，与裁决 8 不冲突。
- **裁决 2（Group 权威）：已裁决为 Hub-device-local**（用户确认不会在手机/浏览器端整理分组）：
  - Phase 5 与 FED-06 冻结；Account View Profile 不建设；旧 Group 多来源合并 UI 不建设。
  - 分组继续存于各设备既有 `task_groups` 表，无迁移、无新表；对现状零改动（现有 Grouped 视图本就不聚合远端 endpoint）。
  - device-local 不等于「分组只能包含本机任务」：Desktop 分组仍可经 `GlobalTaskRef` 引用跨 Node 任务，只是成员表不跨设备同步。
  - 已知耦合：手机直连 Lite Hub（见最小集第 2 项）后，控制云机时展示的是云机本机分组（预期为空）；Desktop 分组不受影响。未来若需要跨端一致分组，再按「旧 Group 以 `legacyViewOrigin` 导入」路径升级账户级。
- **派生方向（暂定）：冻结完整 Hub 建设，最小集保留三项**：
  1. 持久化离线摘要 catalog（裁决 3 选「显示 stale 摘要」）；
  2. Lite Hub 注册手机 relay device role（裁决 7，显式开启、默认关闭）；
  3. NodeId 克隆检测（裁决 5，默认按克隆处理并强制生成新 NodeId）。
- **裁决 1/3/4/6/8/9/10（暂定）**，按 2026-11-29 会话建议执行：1 选「Secret 全部 Node-local」简化方案，Control Plane 以离线本地 Profile 顶位；3 显示 stale 摘要；4 采纳 `deleted > archived > pinned > normal`；6 采纳推荐值并为 WSL/Docker 节点补 idle 退出（防常驻内存失控）；8 Browser 固定 replayable；9 允许预授权自动重连；10 保留 per-window Controller、仅共享底层连接池，不建 app-wide Hub 进程。

## Feature Impact Brief

### 变更层

| 层            | 本规划的变化                                                                         |
| ------------- | ------------------------------------------------------------------------------------ |
| option-source | 模型目录改为账户级期望配置；Skill / Plugin / Subagent 候选改为目标 Node 实际能力。   |
| draft-default | 新任务模型默认值来自账户级模型 Profile；已有 Session 继续使用自己的运行时配置。      |
| validation    | 创建和发送前校验目标 Node 的模型与凭据 readiness；扩展操作校验目标 Node 能力。       |
| commit-effect | Task / Session 命令只路由到任务来源 Node；Hub 不执行业务命令。                       |
| persistence   | 扩展现有稳定 Source 身份与迁移 ledger；新建 Hub registry、跨节点视图配置和目录缓存。 |
| recovery      | 多 Node 游标、节点离线、拓扑变化、双数据库迁移和旧 identity alias 都需要恢复协议。   |

### 当前事实

以下事实以 `main@2de173d8` 为准；描述的是已存在能力，不是目标态。

1. Desktop 已有窗口级多 Source Controller。`packages/desktop/src/host/windowHostControllerService.ts` 与 `windowHostControllerProjection.ts` 在 Local Host 内维护每个 Source 的任务投影：
   - 在线查询按 Source 读取 active/pinned/archived，重建该 Source 的 membership 与 live overlay；
   - 一个 Source 读取失败不会清空其他 Source；
   - Source 离线时冻结最后一次成功的内存快照，并标记 offline；
   - 重连必须等新 Source 首份快照成功，再在一个 delta frame 中替换旧 scope；失败时继续展示上一代可信投影；
   - rename/pin/archive/delete/open/resume 等动作按完整 Source address 回源。
     它由 `packages/desktop/src/host/index.ts` 在每个窗口的 Local Host 中装配，不是 renderer 聚合，也不是 app-wide Hub。
2. Desktop Controller 当前仍拉取 Source 的列表并在窗口内排序、筛选、裁剪；`ZCodeTaskListQuery` 没有 Node keyset cursor。Hub k-way merge、拓扑 epoch 和持久离线 catalog 均未实现。窗口内冻结快照不能解决 App 重启后的离线浏览。
3. Source Server 已有稳定 `serverId`：生产 Core 从安装 ownership 的 `installationId` 读取身份，HTTP server-info 暴露该值。URL、hostname、SSH alias、端口和用户不是永久身份。
4. Source Server 已有 workspace alias 与迁移 ledger：
   - `packages/services/src/session/tasksDatabase/source-server-schema-v5.ts:21-78` 定义 `workspace_alias`、`workspace_migration_ledger`、冲突表与版本；
   - `packages/services/src/session/sourceServerWorkspaceAliasRepo.ts:34-44` 定义七阶段顺序；
   - 同文件 `:559-609` 写冻结 ledger 与 preflight，`:693-866` 执行可恢复迁移，`:1008-1029` 维护 session database generation 和阶段提交。
     这些实现解决**单 Server 内**多个历史 workspace key 的 alias 解析、双库合并、备份、冲突与幂等恢复，不是跨 Node registry。
5. Task 列表持久行来自各 Server 的 `tasks-index.sqlite`，Session runtime 和正文仍由 CLI Session Store 权威持有。普通 Browser Web 只读取一个初始 workspace，没有多 Source Controller。
6. 自定义分组当前存于单个 `tasks-index.sqlite` 的 `task_groups / task_group_members / task_group_view_node_orders`，排序是用户显式顺序；当前 Grouped 视图不聚合 remote endpoint。账户级 Group 尚未实现。
7. App 模型配置仍由各 Environment/Server 自己持有。远端 daemon 以 `standalone-server` 运行，已有首连/重连时的单向 Provider Provisioning；Account Model Profile 与 Credential Binding/Lease 尚未实现。
8. SSH / WSL / Docker 的当前生产连接已复用 `IRemoteBackend` 与 Source Server Adapter，先 probe `status.json`，必要时执行 `serve --daemon`。SSH 优先 direct-tcpip，失败时 `proxy-stdio` 只连接 daemon 端口并转发字节；Desktop 不再持有前台 stdio 业务 Server。
9. `packages/zcode-server-cli` 已有稳定 `bin/zcode` CLI、Supervisor、`server-core/core.ts`、单实例锁、release/update 与崩溃恢复。`packages/server/src/entry-http.ts` 和 `entry-stdio.ts` 仍各自创建单 Source services，尚未收敛为同一组合根。
10. 旧 SSH workspace key 仍可能是 `remote:ssh:<host>:<port>:<username>:<workspacePath>`。同一目标机经不同地址连接会产生多个历史 key；现有 Server alias/ledger 负责在目标 Server 内归并，而不是在 renderer 中重新合并。
11. 当前手机 `/remote` 经 relay 附着 Desktop 窗口已有 Local/Remote Host。relay 和 Desktop main 只透传 `rpc-frame` 与 attachment 控制，不拥有 task/session/stream/queue/snapshot。手机使用 `web-remote-replayable`；Desktop 保持 `desktop-continuous`，两者不能混用恢复语义。
12. 附件仍走现有 prompt attachment transfer/eager stage 链路；Source Server Resource Store 与 `resourceId` 协议尚未实现。

### 必须保留的不变量

1. Task / Session / Stream / Queue / Snapshot 的业务真相只在任务来源 Node；Controller/Hub 只持有投影、目录与路由。
2. Hub、relay 和 Desktop main 不持有 conversation 业务状态。
3. 全局 Task 身份不能只用 `taskId`。现有 Desktop Controller 使用
   `sourceServerId + workspaceIdentity + taskId` 做 Source 隔离；本文目标使用：

```text
GlobalTaskRef = { nodeId, workspaceId, taskId }
```

未来映射到 Hub 身份时必须保持一对一，不能重新按路径去重。

4. 现有 per-window Controller 与未来 app-wide Hub 是两个不同 owner：

- per-window Controller 的生命周期、source 注册表和 attachment 跟随窗口 Local Host；
- app-wide Hub 若被采用，必须由 Electron Main 监督，跨窗口共享连接池，但每个 UI/logical attachment 仍有独立订阅与 delivery buffer；
- 不能把现有窗口级单例直接提升为全局单例，也不能让两个 owner 同时写同一连接目录或投影。

5. 现有 Source Server alias/ledger 不等于 Node registry：
   - `serverId` 可以复安装级身份作为 NodeId 的候选；
   - `workspace_alias` 只记录单 Server 内历史 key 到 canonical key 的映射；
   - Hub registry 还要保存跨 Node catalog、连接状态、topology、WorkspaceId 与 tombstone，不能塞进 alias 表或迁移 ledger。
6. `workspacePath` 只用于目标 Node 上的 IO 和展示，不能继续承担跨机器永久身份。
7. 已有 Session 的 provider / model / thought 仍由该 Session runtime 权威持有；账户模型配置只提供目录、默认值和新 Session 种子，不能批量改写历史 Session。
8. Node 本地 Skill / Plugin / Subagent 不得被多个节点的候选并集伪装成“当前任务可用”。
9. 手机 `/remote` 只看到已配对控制端已连接或已缓存的 Node；不能绕过 Hub/Controller attachment 直接创建 Node runtime。
10. UI 不得自行声明可信 `clientMode`；Desktop continuous、Browser/Mobile replayable 都必须由已认证的 attachment 角色注入。当前 Browser 仍使用既有 Web delivery profile，不能提前宣称已拆分。
11. SSH / WSL / Docker bootstrap 只负责“到达 Node”，不得拥有 workspace、Agent 或 conversation 生命周期。
12. Secret 不进入日志、任务事件、snapshot、迁移报告或离线 catalog；Hub 只保存凭据引用。

## 目标架构

```text
                         Account Control Plane
                  ┌────────────────────────────────┐
                  │ Model Profile                  │
                  │ Credential policy / bindings   │
                  │ Federated Task View Profile    │
                  └───────────────┬────────────────┘
                                  │ revision sync
                  ┌───────────────┴────────────────┐
                  │                                │
          Browser Web on A                  Desktop UI on C
                  │                                │
             Federated Hub A                  Federated Hub C
             ┌────┴────┐                    ┌──────┼──────┐
             │         │                    │      │      │
          Node A     Node B               Node A Node B Node C
             ▲
             │ local/in-process
          TUI on A

Mobile /remote
  -> relay
  -> Hub C attachment
  -> 已连接的 Node A / B / C
```

约束：

- 本节的 Hub 与 Account Control Plane 都是**目标草案**，尚未实现或批准。
- Hub 只连接 Node plane，不递归连接另一个 Hub，避免环路、重复聚合和身份歧义。
- Browser Web 的 Hub 位于它所连接的 Lite / Server 进程；Desktop 的 Hub 是由 Electron Main 监督、
  供多个窗口共享的 app-wide 独立进程，不属于任一 per-window Host。
- Node 是本机 workspace、task、session、file、git、terminal、resource 和 extension inventory 的权威。
- Account Control Plane 是一个逻辑接口，可以由 ZCode 账户服务、自托管同步服务或离线本地 Profile
  实现；不把云实现细节写死到 Node RPC。

## 统一进程与通信模型

### 一句话模型

```text
Desktop / Browser / Mobile UI 只连接 Hub
TUI 只连接本机 Node
Hub 只连接 Node
Node 持有本机业务服务和 workspace runtime
Node 按 workspaceKey 懒启动 ZCode Agent
SSH / WSL / Docker 只是 bootstrap + tunnel adapter
```

目标不是把所有东西塞进一个进程，而是让不同部署形态复用同一组逻辑角色和协议合同。当前 Desktop 只有 per-window Controller，Lite 只有单 Source HTTP/WS Server；下面的 Hub/Node 拆分是待建设目标。

### 逻辑角色

| 角色                       | 数量与位置                                           | 职责                                                                                                  | 明确不负责                                                          |
| -------------------------- | ---------------------------------------------------- | ----------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------- |
| UI Client                  | Desktop Renderer、Browser Web、Mobile Web            | 展示统一 Node / Workspace / Task 视图，提交用户意图                                                   | 不持有业务权威，不直接 SSH，不直接启动 Agent                        |
| ZCode Hub                  | 每个 Desktop 实例一个；每个 Lite Web origin 一个     | Node registry、连接管理、Task Summary 聚合、离线目录缓存、账户 Profile 同步、UI attachment            | 不执行文件命令，不拼 conversation，不拥有 queue / stream / snapshot |
| ZCode Node                 | 每台目标机器、WSL distro 或容器一个稳定实例          | Workspace Registry、file/git/terminal、Task Index、Resource Store、Agent manager、extension inventory | 不聚合其他 Node，不递归充当远端 Hub                                 |
| ZCode Agent                | 每个活跃 workspaceKey 最多一个主聊天 runtime         | Session、V4 CommandInbox、projection、stream、permission、tool、model runtime                         | 不管理跨 Node 连接或 UI 布局                                        |
| Bootstrap / Tunnel Adapter | 每条 SSH / WSL / Docker 连接一个短生命周期 connector | 安装、升级、发现 Node，建立到 Node endpoint 的字节隧道                                                | 不创建第二套 ServiceCollection，不保存业务状态                      |
| Relay                      | 外部可选基础设施                                     | 手机与 Hub 的鉴权、配对、心跳、opaque frame 透传                                                      | 不解析 Node / task / session，不做 replayable snapshot              |
| Account Control Plane      | 账户服务、自托管服务或离线实现                       | Model Profile、Credential policy、Federated View revision                                             | 不承载实时 conversation                                             |

### Desktop 进程模型

```text
Desktop machine C
┌─────────────────────────────────────────────────────────────────────┐
│ Electron Main                                                       │
│ - 窗口、native API、进程监督、MessagePort 分发                      │
│ - 不拥有 Node registry / task / session                             │
│                                                                     │
│ ├─ Renderer Window 1 ─┐                                             │
│ ├─ Renderer Window 2 ─┼─ MessagePort ──> App-wide ZCode Hub Process │
│ └─ Mobile relay ──────┘                         │                    │
│                                                ├─ local connector   │
│                                                ├─ direct WSS        │
│                                                ├─ SSH tunnel        │
│                                                ├─ WSL tunnel        │
│                                                └─ Docker tunnel     │
└────────────────────────────────────────────────┼────────────────────┘
                                                 │
                         ┌───────────────────────┼──────────────────────┐
                         ▼                       ▼                      ▼
                      Node A                  Node B                 Node C
```

目标态不再按窗口为每个 SSH / Docker workspace 创建一套业务 Remote Host。Desktop main 只监督一个
app-wide Hub；多个窗口和手机 attachment 都复用 Hub 的 Node connection pool。每个 UI attachment
仍有独立 connection / subscription scope，不能因物理连接复用而共享 delivery buffer。

Desktop 本机能力也通过同一个 Node 合同访问：

```text
Desktop Hub
  -> 发现已有 local Node daemon
  -> 若不存在，则由 Main 监督启动 embedded Node Process
  -> MessagePort / named pipe / loopback socket
  -> Local Node Core
```

Node 数据目录必须有 single-owner lock。若用户已经通过 ZCode Lite 启动同一数据目录的 Node，
Desktop 必须复用它，不能再启动第二个 SQLite / Agent owner。

### ZCode Lite / Browser Web 进程模型

```text
zcode-lite serve
┌──────────────────────────────────────────────────────────────┐
│ Lite Supervisor                                              │
│ ├─ Node Core / Node Process                                  │
│ │   ├─ Workspace Registry / Task Index / Resource Store      │
│ │   └─ Agent A / Agent B ...                                 │
│ ├─ Hub Core / Hub Gateway                                    │
│ │   ├─ local Node A connection                               │
│ │   └─ remote Node B / C connections                         │
│ └─ HTTP Gateway                                              │
│     ├─ /                 Web 静态资源                         │
│     ├─ UI <-> Hub endpoint                                   │
│     └─ authenticated Hub <-> Node endpoint                   │
└──────────────────────────────────────────────────────────────┘
        ▲                                  ▲
        │ same-origin WSS                  │ HTTPS/WSS
   Browser Web on A                   Desktop Hub C
```

Lite 对外可以只暴露一个端口，但端口内必须按角色分开：

```text
Browser UI role  -> Hub endpoint
Remote Hub role  -> Node endpoint
Admin/bootstrap  -> 有限的 Node discovery / pairing endpoint
```

同一个 HTTP listener 不等于同一个权限。Browser session cookie 不能自动获得 Hub-to-Node 的可信权限；
Desktop Hub 需要独立 token、mTLS 或一次性 capability。

MVP 可以让 Node Core、Hub Core 和 HTTP Gateway 同处一个 Node.js 进程以降低安装复杂度，但必须使用
独立 service collection、身份和生命周期接口。长期可以拆进程而不改变协议。

### 当前入口到目标入口的映射

| 当前实现                                      | 当前语义                                                                                      | 目标迁移                                                                            |
| --------------------------------------------- | --------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------- |
| `entry-http.ts -> createServerHostServices()` | Lite HTTP 进程直接持有单 Source Node services                                                 | 以现有 `server-core/core.ts` 为起点抽出 Node Core；同 listener 增加独立 Hub Gateway |
| `/ws`                                         | 普通 Browser 直接连接 Node services，使用既有 Web delivery                                    | Browser 改连 Hub endpoint；Hub 再路由 local / remote Node                           |
| `server-core/core.ts`                         | 生产 SSH 链的常驻 Core，已有稳定 serverId、Supervisor 与 HTTP/WS ingress                      | 复用为 Node Core；补 Hub-to-Node trusted endpoint、稳定身份与重连                   |
| `entry-stdio.ts -> createStdioServices()`     | 旧源码仍可启动单 Source stdio 业务 Server；生产 SSH 已不走这条主链                            | 只保留 transport 兼容或删除，不再作为 Node daemon 起点                              |
| per-window `windowHostControllerRuntime`      | `createWindowHostControllerRuntime` 在窗口级 Local Host 内聚合多个 Source，冻结离线投影并回源 | 复用 Controller 内核；app-wide Hub 需另立 owner 与 connection pool                  |
| Desktop Main mobile bridge                    | relay frame 接到某个窗口已有 Host                                                             | relay device transport 接到 Hub logical attachment                                  |

当前 Browser Web 只读取一个 `ZCODE_SERVER_WORKSPACE`，不能管理动态 workspace catalog；普通 Web
也不能完整处理长文本临时附件。目标 Hub / Workspace Registry 和 Resource Store 必须先补齐这些合同，
再开放跨 Node Web 管理，不能只把 UI 入口显示出来。

### TUI

TUI 是 Lite / Node 安装包的本机客户端，不参与跨 Node 聚合：

```text
TUI on A
  -> local socket / in-process adapter
  -> Node A
  -> workspace Agent
```

它可以复用 Node API 和 V4 conversation protocol，但不提供 SSH 管理入口，也不作为其他机器的 Hub。

### 一个二进制，多种角色

建议最终发布同一套 runtime，以子命令区分角色：

```text
zcode node serve       # 长期 Node daemon
zcode node connect     # 只做 stdio <-> local Node socket 字节桥
zcode hub serve        # 可独立运行的 Hub Gateway
zcode lite serve       # 监督 local Node + Hub + Web 静态入口
zcode tui              # 本机 UI，直接连接 local Node
```

`zcode node connect` 不调用 `createLocalServices()`，也不启动 Agent；它只是 SSH / WSL / Docker 无法直接转发本地 socket 时的 transport shim。当前生产实现对应 `packages/zcode-server-cli/src/server-core/proxyStdio.ts`，读取 daemon `status.json` 后转发到 Core 端口；目标命令名可以调整，但这层职责已经存在。

### Authority 与 Transport 正交

`ssh`、`direct URL` 或 `local socket` 只说明如何到达 Node，不能继续隐式决定模型、凭据和设置的权威。

```text
Transport:
  local | direct-wss | ssh-tunnel | wsl-tunnel | docker-tunnel

Authority profile:
  account-managed
  hub-attached-compat
  node-standalone
```

- `account-managed`：账户 Model Profile 是期望配置，Node 使用自己的 credential binding / lease。
- `hub-attached-compat`：仅表示已经退出的历史 Desktop Registry 下发方案，不是当前兼容模式。
- `node-standalone`：离线或自托管 Node 使用本机 Profile / vault。

同一个 Node 从 SSH tunnel 改为 direct WSS 后，不得因此换一套 task、workspace、model 或 extension 身份。

## 通信栈

### 协议层与载体层分离

```text
业务层
├─ Hub Protocol
│  ├─ Node registry / connection status
│  ├─ federated Task Summary query
│  ├─ account profile / view profile
│  └─ route(GlobalWorkspaceRef / GlobalTaskRef)
├─ Node Service Protocol
│  ├─ workspace / file / git / terminal / task index
│  ├─ extension inventory / readiness
│  └─ resource begin / chunk / commit
├─ ZCode Protocol V4
│  ├─ command ACK / query
│  ├─ conversation / sessions-index / workspace-config topic
│  └─ snapshot / delta / gap recovery
└─ Bootstrap Protocol
   ├─ install / upgrade / discover
   └─ NodeId / version / capability / endpoint

统一 RPC / frame 层
└─ @zcode/rpc IMessagePassingProtocol + typed runtime schema

Transport adapter
├─ MessagePort
├─ local socket / named pipe
├─ HTTPS + WSS
├─ SSH direct-tcpip / stdio tunnel
├─ WSL stdio tunnel
├─ Docker exec stdio tunnel
└─ mobile relay acknowledged rpc-frame
```

“SSH 发送的内容和 WS 差不多”应落实为：两者承载完全相同的 Node RPC / V4 frame，
而不是在 SSH 代码里维护另一套 service 方法。WebSocket 是一种 carrier；SSH / Docker 的 stdio
也只是 carrier。业务 schema、connection scope、命令幂等、资源协议和恢复语义必须相同。

### 各链路推荐 Transport

| 链路                              | 物理 Transport                                       | 逻辑协议                  | 默认 delivery              |
| --------------------------------- | ---------------------------------------------------- | ------------------------- | -------------------------- |
| Desktop Renderer -> Desktop Hub   | Electron MessagePort                                 | Hub RPC                   | `desktop-continuous`       |
| Browser Web -> Lite Hub           | same-origin WSS                                      | Hub RPC                   | `browser-replayable`       |
| Mobile -> Hub                     | WSS relay + acknowledged opaque `rpc-frame`          | Hub RPC                   | `mobile-remote-replayable` |
| Desktop / Lite Hub -> direct Node | authenticated WSS                                    | Node RPC + multiplexed V4 | 由 logical attachment 决定 |
| Hub -> local embedded Node        | MessagePort / named pipe / local socket              | Node RPC + multiplexed V4 | 由 logical attachment 决定 |
| Hub -> SSH Node                   | SSH tunnel 中的 socket frames                        | 与 direct Node 完全相同   | 由 logical attachment 决定 |
| Hub -> WSL Node                   | stdio connector -> distro local socket               | 与 direct Node 完全相同   | 由 logical attachment 决定 |
| Hub -> Docker Node                | `docker exec -i` connector -> container local socket | 与 direct Node 完全相同   | 由 logical attachment 决定 |
| Node -> Agent                     | child-process stdio NDJSON                           | ZCode Protocol V4         | Node 内部连接              |

`browser-replayable` 和 `mobile-remote-replayable` 可以复用同一种 replayable 算法，但必须保留不同
client role，避免把手机 pairing、Hub attachment 和 Browser same-origin 权限混成一个模式。
迁移期可以映射到现有 `web-remote-replayable`。

### 一个物理 Node link，多个逻辑 attachment

Hub 与同一 Node 只需维护少量物理连接，但物理复用不能吞掉现有 connection 隔离：

```text
Hub C == one authenticated physical link ==> Node A
          │
          ├─ attachment d1
          │   role=desktop
          │   profile=continuous
          │   connectionId=node-assigned-1
          │
          ├─ attachment b1
          │   role=browser
          │   profile=replayable
          │   connectionId=node-assigned-2
          │
          └─ attachment m1
              role=mobile-remote
              profile=replayable
              connectionId=node-assigned-3
```

每个 logical attachment 必须独立拥有：

- `connectionId`
- subscription registry
- buffer / saturation state
- fragment assembly
- resync flight
- permission / elicitation visibility

Node 只接受已认证 Hub 打开的 attachment role；UI payload 不能直接指定 `clientMode`。MVP 可先为每个
attachment 打开独立 WebSocket，等合同稳定后再做物理 multiplex。

Hub 只路由 frame 和管理 connection；conversation 的 seq、snapshot、queue 和 command lookup
仍由来源 Node / Agent 权威持有。

## SSH / WSL / Docker bootstrap 与 tunnel

### 统一时序

```text
Hub Connector        Bootstrap Adapter          Target Node
     |                       |                       |
     |-- detect/install ---->|                       |
     |                       |-- install/upgrade --->|
     |                       |-- ensure daemon ----->|
     |                       |<-- bootstrap result --|
     |<-- NodeId/endpoint ---|                       |
     |                                               |
     |==== authenticated Node Protocol over tunnel ==|
     |-- hello(nodeId, protocol range, role) -------->|
     |<-- capability / bootId / workspace registry --|
     |-- open logical attachment -------------------->|
     |<== Node RPC / V4 / resource frames ===========>|
```

Bootstrap 返回至少包含：

```ts
interface NodeBootstrapResult {
  nodeId: string;
  bootId: string;
  nodeVersion: string;
  protocolRange: { min: number; max: number };
  capabilities: string[];
  endpoint: {
    kind: "loopback-tcp" | "unix-socket" | "named-pipe" | "direct-url";
    address: string;
  };
  connectionChallenge: string;
}
```

`connectionChallenge` 只能兑换短期 Hub-to-Node capability，不能成为长期明文凭据。

### SSH

```text
ssh2
  1. 上传/升级统一 Node runtime
  2. 启动或发现 zcode node serve
  3. Node 仅监听远端 loopback
  4. ssh2.forwardOut 建 direct-tcpip tunnel
  5. tunnel 上运行与 direct WSS 相同的 Node frame
```

若目标环境无法使用 direct-tcpip，则执行 transport shim（当前为 `zcode server proxy-stdio`），把 SSH stdio 纯转发到已存在的 Node daemon 端口。旧 `entry-stdio.ts -> createStdioServices()` 只保留一个迁移周期，不作为长期架构，也不再是 SSH 生产起点。

### WSL

```text
wsl.exe ... zcode node connect
  -> distro 内 Unix socket
  -> persistent Node daemon
```

这样 Windows localhost forwarding 差异只影响 adapter，不影响 Node RPC。WSL distro 不因 Desktop
窗口关闭而被 terminate。

### Docker

```text
docker exec -i <container> zcode node connect
  -> container 内 Unix socket
  -> persistent Node daemon
```

如果容器已显式暴露并保护 Node HTTPS / WSS 端口，Hub 可以 direct URL 连接；否则默认使用 exec
tunnel，不要求用户重建容器增加 `-p`。Node 生命周期跟随容器，workspace / Agent 生命周期由统一
`WorkspaceLeaseManager` 决定，不再每个 UI session 重启整套 Server。

### 手动安装的 Lite / Headless Node

用户通过 `zcode lite serve` 或 `zcode node serve` 启动后：

- Browser Web 连接本机 Hub endpoint；
- Desktop 使用 direct URL 连接同端口的 Node endpoint；
- 本机 TUI 走 local socket；
- SSH / Docker bootstrap 发现相同 NodeId 时直接复用，不启动第二个 runtime。

连接 URL、SSH alias、Docker container name 和 WSL distro 只进入 `ConnectionProfile`，不进入 Node /
Workspace / Task 永久身份。

## 文件与外部资源传输

长文本自动转文件、拖入图片和任意外部资源必须走同一个目标 Node Resource Store：

```text
Desktop / Browser / Mobile bytes
            |
            v
Hub route(GlobalWorkspaceRef)
            |
            v
Node resource/begin
  -> resource/chunk*
  -> resource/commit
            |
            v
ResourceRef { nodeId, workspaceId, resourceId, sha256, mediaType, size }
            |
            v
Prompt 只携带 ResourceRef
            |
            v
目标 Node materialize / stream 给 workspace Agent
```

规则：

1. UI 本地路径永远不能直接发给远端 Agent。
2. Hub 不把资源落成业务权威文件；它只流式路由并维护传输进度。
3. Node 在 `commit` 前校验长度、hash、配额和目标 workspace lease。
4. ResourceRef 必须包含 `nodeId + workspaceId`，禁止在 Node 之间误复用。
5. 连接中断后按 upload id / committed chunks 恢复；禁止在 conversation RPC 中 base64 整个大文件。
6. 长文本临时文件、截图、拖拽图片、浏览器 `File` 对象共享同一 API。
7. Node 负责生成 Agent 可读的本地路径或 byte stream；CLI 不感知原文件来自 Desktop、Web 还是手机。

因此 Browser A 管理 Node B 时，资源链路是
`Browser A -> Hub A -> Node B Resource Store`，不是把 Node A 的临时路径写进 prompt。

## 手机 Remote Controller

### 架构位置

手机是控制端的远程 UI attachment。当前它附着 Desktop 窗口已有 Local/Remote Host；目标态再附着 Hub：

```text
Mobile Browser
  -> external relay
  -> selected Desktop Host（当前）或 Hub device transport（目标）
  -> 现有 Host attachment（当前）或 Hub node registry / router（目标）
  -> source workspace Agent
```

目标态把 relay device transport 和 shared attachment manager 收敛到 Hub Gateway。Desktop main
只保留二维码、窗口和进程调度；Lite Hub 也可以在用户显式开启后注册 relay device role。当前不把
“已有 Host attachment”写成“已有 Hub attachment”。

### 能力边界

- 手机可以浏览 Hub 已知的 Node A / B / C 和聚合 Task Summary。
- 手机打开 Task 时，Hub 向来源 Node 创建 `mobile-remote-replayable` logical attachment。
- 手机断线、刷新或 relay 重连只重建 attachment，不停止 Hub、Node 或 Agent。
- relay 继续只看 opaque `rpc-frame`；replay / gap / snapshot 在 Node / Agent 与手机 UI 两端。
- 第一阶段手机不能安装 Node、输入 SSH 凭据或启动新的 SSH / WSL / Docker bootstrap。
- Hub 已有连接离线时，手机只能看到 stale summary；是否允许 Hub 按预授权 profile 自动重连是独立产品策略。
- 手机命令与 Desktop / Browser 命令进入同一个来源 Agent `CommandInbox`；不新增 mobile queue。

### 与 Browser Web 的区别

```text
Browser Web:
  same-origin WSS -> Lite Hub -> one or more Nodes

Mobile Remote:
  relay WSS -> 已配对 Hub -> one or more Nodes
```

两者可以渲染同一套 UI 组件，也都使用 replayable delivery，但认证、入口和连接 owner 不同。

## 生命周期与故障边界

```text
UI attachment lifetime       = 页面 / 窗口 / 手机 bridge
Hub lifetime                 = Desktop App 或 Lite Hub service
Tunnel lifetime              = Hub 到 Node 的一次物理连接
Node daemon lifetime         = 节点级，独立于 UI 和 tunnel
Workspace lease lifetime     = attachment + running task + policy / idle TTL
Agent lifetime               = workspaceKey 级，由 Node WorkspaceLeaseManager 管理
Conversation lifetime        = Agent session store，不等于任何进程连接
```

必须满足：

1. 关闭一个 UI tab 只释放自己的 logical attachment。
2. Browser refresh / Mobile reconnect 不重启 Node 或 Agent。
3. Hub 崩溃重启后，从 Node registry、Task Summary、V4 snapshot 恢复；不重放私有业务日志。
4. SSH tunnel 断开不立即杀死 Node daemon；Agent 是否继续由 running task / lease policy决定。
5. 容器 stop、WSL shutdown 或机器关机导致 Node `bootId` 变化；Hub 必须使旧 attachment /
   subscription / cursor 失效并重新握手。
6. Node shutdown 先停止新命令、关闭 attachment、等待 Agent process tree 和数据库 checkpoint，
   再退出。
7. Account Control Plane、relay 或 Hub 暂时不可用不能破坏 Node 本地 Task / Session 数据。

### 安全边界

- Node 默认只监听 loopback / Unix socket / named pipe；公开地址必须显式开启 TLS 和 token / mTLS。
- UI token、Hub-to-Node capability、bootstrap credential、账户 credential 使用不同 audience。
- Node 分配 `connectionId`，并根据已认证 role 注入 delivery profile。
- Hub 只保存 Connection Profile 和可撤销 credential 引用，不把 SSH 密码、API Key 写入 task catalog。
- direct URL、SSH tunnel 和 relay 都必须进行协议版本与 capability negotiation。
- 资源上传、terminal、file write、bootstrap 和账户 Secret 下发分别授权，不能只靠“已连上 Node”。

## 状态作用域

| Scope      | 权威数据                                                                              | 同步语义                                                            |
| ---------- | ------------------------------------------------------------------------------------- | ------------------------------------------------------------------- |
| account    | Provider / Model metadata、展示顺序、默认模型、全局最近显式模型元组、可选跨端分组视图 | revision 化，同一账户各 Hub / Node 收敛                             |
| credential | API Key、OAuth token、Coding Plan key、runtime header                                 | 与 metadata 分离；按策略使用 E2E 同步、Node 本地 vault 或短期 lease |
| hub/device | Node connection profile、连接状态、UI 布局、持久化离线目录缓存                        | 设备本地；不能成为 Task / Session 权威                              |
| node       | Plugin 实际安装、user Skill / Subagent、工具链、Node capability、runtime cache        | 每台机器独立，可显式复制，不自动求并或覆盖                          |
| workspace  | Repo 内 `.zcode/*` / `.agents/*`、workspace extension、项目设置                       | 位于目标 Node 的 workspace；由 Git / 文件系统自然传播               |
| session    | 当前 provider / model / thought / mode、消息、queue、owner、stream、permission        | 只在执行该 Session 的 Node runtime                                  |

## 模型配置

### 目标拆分

历史 `ZCodeProviderRegistrySnapshot` 曾同时包含 metadata 和 raw secret；该快照链已经删除。当前各 Server/Environment 自己持有 Provider 与凭据，并已有单向 Provisioning。多 Node 目标设计仍需把期望配置、Credential Binding 和执行时 Lease 保持为三条独立链；以下是待产品裁决后的目标模型，不是当前实现。

```text
Account Model Profile
  ProviderCatalogSnapshot
  - provider / model / capability / baseURL / order / defaults
  - metadataRevision
                  │
             ▼
Node Runtime Binding
  - providerId / modelId / metadataRevision
  - credentialBindingId
                  │
                  ▼
Credential Plane
  - encrypted Node secret 或短期 credential lease
  - audience = nodeId + workspaceId + sessionId
  - credentialRevision / expiry / revocation
```

建议类型：

```ts
interface ModelProfile {
  profileId: string;
  revision: string;
  providers: ProviderMetadata[];
  defaultModelRef?: string;
  lastExplicitSelection?: {
    modelRef: string;
    thoughtLevel?: string;
  };
}

interface NodeModelReadiness {
  nodeId: string;
  profileRevision: string;
  providers: Array<{
    providerId: string;
    status: "ready" | "missing-credential" | "unsupported" | "stale";
    reason?: string;
  }>;
}
```

规则：

1. 所有端展示同一 `ModelProfile`。
2. Node 单独上报 readiness；“配置相同”与“目标 Node 已能执行”不混成一个字段。
3. 新建 Session 前，Node 必须先应用目标 Profile revision，再解析默认模型。
4. 已有 Session 保留自己的 provider / model / thought；打开历史 Session 不反写全局偏好。
5. 目标 Node 缺凭据时，默认阻止创建 / 发送并给出明确修复入口，不静默切换成另一台机器可用的模型。
6. 当前已有的是 Server 自权威与首连/重连时的单向 Provisioning；账户 Model Profile、Secret E2E 同步、
   Node-local vault 与短期 lease 都尚未实现，不能把任一策略写成默认事实。

### 待裁决

2026-11-30 暂定采纳下方「简化方案」（Secret 全部 Node-local），见「2026-11-30 裁决记录」。

- 自定义 API Key 是否必须做到跨端 E2E 加密同步：
  - 推荐：Provider metadata 强同步；Secret 支持账户 E2E 同步，并允许 Provider 级设置为 Node-local。
  - 简化方案：Secret 全部 Node-local；此时各端模型目录相同，但 readiness 可能不同。

## Skill / Plugin / Subagent

### 产品语义

1. Extension inventory 按 `nodeId + workspaceId` 查询，不能使用所有 Node 的并集作为当前任务候选。
2. 当前任务来自 Node B 时：
   - Composer / Slash command / Agent picker 使用 B 的能力；
   - Settings 中的 Skill / Plugin / Subagent 编辑也提交给 B；
   - Node A / C 的安装状态不能影响 B 的 runtime。
3. 全局设置页需要 Node 选择器；可提供“所有节点”矩阵，但矩阵只用于比较，不可作为执行目录。
4. 用户级 Skill / Plugin / Subagent 是 Node-local。
5. Repo 内 workspace Skill / Subagent 随目标 Node 上的 checkout 发现。
6. “复制到其他节点”是显式动作，需要 preview、目标选择和冲突处理；不做后台自动同步。
7. Subagent profile 里引用的是账户 Model Profile 的 model ref，但 profile 文件和 enabled / override
   状态仍属于 Node 或 Workspace。

### 当前实现差距

- SSH / WSL 的 Skills / Plugins / Subagents 已走目标 Source 的远端服务，设置页在连接恢复前暂停 RPC，
  不借用其他 Host 的服务；剩余缺口是跨 Source 的一致性、覆盖范围和运行时验证。
- Plugin 的 `workspace` 字段当前还没有形成完整的 workspace 隔离语义，不能直接当作目标设计已完成。

## Session / Task 聚合

### 不拉取所有 Session 正文

Hub 只聚合 Task Summary；用户打开任务后才从来源 Node 读取 snapshot / conversation page。

```text
Node A sorted TaskSummary page ─┐
Node B sorted TaskSummary page ─┼─ Hub k-way merge ── unified task list
Node C sorted TaskSummary page ─┘

select {nodeId, workspaceId, taskId}
  -> route to origin Node
  -> subscribe continuous / replayable
  -> on-demand session snapshot and rows
```

### 新查询协议

```ts
interface FederatedTaskQuery {
  kind: "timeline" | "workspace" | "pinned" | "archived";
  sortBy: "created" | "updated";
  search?: string;
  workspaceIds?: string[];
  pageSize: number;
  cursor?: string;
}

interface NodeTaskSummaryPage {
  nodeId: string;
  taskIndexRevision: string;
  sessionIndexRevision: {
    logEpoch: string;
    seq: number;
  };
  items: TaskSummary[];
  nextCursor?: string;
}
```

协议要求每个 Node 使用完全相同的 total order。全局 tie-break 必须包含
`nodeId + workspaceId + taskId`，不能继续假设 `taskId` 跨 endpoint 不冲突。

### Running 与历史分页分离

推荐把易变的 running task 从历史 cursor 中拆出：

```text
有界、实时、全量的 running overlay
                 +
稳定 keyset 分页的 terminal / history rows
```

当前排序语义保持：

- running 整体置顶；
- running 内按 `createdAt DESC`，再按全局 Task ref；
- 非 running：
  - created：`createdAt DESC, updatedAt DESC, GlobalTaskRef`
  - updated：`updatedAt DESC, createdAt DESC, GlobalTaskRef`

历史页 cursor 至少绑定：

```text
queryHash
topologyEpoch
nodeId -> taskIndexRevision / sessionIndexRevision / shardCursor
after -> primaryTime / secondaryTime / GlobalTaskRef
```

节点集合或 revision 变化时返回 `cursor-stale` 并刷新，不静默跳项。

### 跨机器时间

MVP 可以沿用 `createdAt / updatedAt`，并以全局 Task ref 做稳定 tie-break；这只能保证确定性，
不能消除机器时钟漂移。

长期建议增加：

```text
ActivityStamp = { physicalMs, logical, nodeId }
```

旧数据迁移为 `{ updatedAt, 0, nodeId }`。Node 握手时交换时钟诊断，严重漂移时在 UI 标记，
不能用 Hub 收到消息的时间篡改历史创建时间。

### 离线

当前 renderer cache 不持久化；Desktop Controller 也没有持久离线 catalog，只在窗口 Host 内冻结最后成功快照。Federated Hub 需要一个只读 materialized catalog：

- key：`GlobalTaskRef`
- 内容：Task Summary、membership、tombstone、来源 revision、lastSeenAt
- Node 离线时显示 stale / offline
- 离线目录只允许浏览摘要；打开正文、发送、stop、permission 等命令必须等待来源 Node 在线
- Node 回来后按 revision / tombstone 增量收敛

## “分组”视图

### 两种分组不能混用

1. Workspace 分组：由 `GlobalWorkspaceRef` 派生，任务仍按时间分页。
2. 用户自定义“分组”：是 UI 组织数据，排序来自显式 `sortOrder`，不是 Task 时间。

### 推荐权威

跨 Node 的自定义分组不能把每个 Node 的 `task_groups` 直接求并。推荐由账户级
`FederatedTaskViewProfile` 单一持有：

```ts
interface FederatedTaskViewProfile {
  revision: string;
  groups: Array<{
    groupId: string;
    title: string;
    color: string;
    sortOrder: number;
  }>;
  members: Array<{
    groupId: string;
    task: GlobalTaskRef;
    sortOrder: number;
  }>;
  topLevel: Array<
    | { type: "group"; groupId: string; sortOrder: number }
    | { type: "task"; task: GlobalTaskRef; sortOrder: number }
  >;
}
```

所有成员和顶层节点必须持久化显式顺序；新架构不能再依赖客户端扫描全量后用
`max + 1000` 补序。

因此：

- Timeline 不需要拉全量，走 Node 分页 + Hub k-way merge。
- 自定义 Group 先读取轻量 View Profile，再按可见 `GlobalTaskRef` 向对应 Node 批量取 Summary。
- Group 分页 cursor 使用 `viewRevision + groupId + sortOrder + GlobalTaskRef`。
- Node 离线时成员仍保留，显示离线摘要，不从 Group 自动删除。

### 待裁决

2026-11-30 已裁决为 Hub-device-local，见「2026-11-30 裁决记录」；以下原始选项保留作背景。

- A Web 与 C Desktop 是否必须共享完全相同的自定义 Group / 手工顺序：
  - 推荐：账户级同步，所有 UI 相同。
  - 可选：Hub-device-local，各 UI 可有不同布局，但不再满足严格的“大一统分组”。

## 身份模型

### 目标

以下身份是 Hub 目标模型；现有 Source Server 已提供稳定的 `serverId` 与单 Server canonical workspace key，但尚无 Hub registry：

```text
NodeId       = 复用并核验 Node 安装 ownership 的持久 UUID
WorkspaceId  = Hub Registry 为 Node 内 canonical workspace 分配的稳定引用

GlobalWorkspaceRef = { nodeId, workspaceId }
GlobalTaskRef      = { nodeId, workspaceId, taskId }
```

- Node URL、hostname、SSH alias、端口、用户名是 connection route，不是 NodeId。
- `workspacePath` 是 Workspace Registry 的可变属性，不是 WorkspaceId。
- `remoteSessionId` 仍是某个 Hub attachment 的短期句柄，不进入全局身份。
- SSH / WSL / Docker / direct URL adapter 在 Node ingress 把旧 `workspaceIdentity` 翻译成
  Node-local WorkspaceId；Node 数据库不应因为访问方式不同产生多套 Task。

渐进式 MVP 可以先用 Node 内规范化路径作为 canonical workspace key，但 RPC 必须先引入
`WorkspaceRef`，给稳定 WorkspaceId 留出升级位置。

### Stable NodeId 前置

当前生产 Core 已能返回安装级稳定 `serverId`，不能再写成“HTTP 回退 hostname、SSH 没有身份”。Hub 化之前仍需补齐以下边界：

1. 复用并核验 Node 数据目录/安装 ownership 中的 UUID，不另造第二套永久身份。
2. 让 HTTP、SSH stdio shim、WSL、Docker bootstrap 与 Hub ingress 返回同一个 NodeId。
3. Hub 检测重复 NodeId；VM 克隆后不得静默把两台机器当成同一 Node。
4. 重装时提供“认领旧 Node”流程，不用 hostname 自动合并。
5. Hub registry 单独保存 NodeId/WorkspaceId 与连接状态；现有 Source alias/ledger 只作为 Node 内迁移内核复用。

## 旧数据迁移

### 迁移面

```text
目标 Node
├─ ~/.zcode/v2/tasks-index.sqlite
│  ├─ tasks
│  ├─ task_group_members
│  ├─ task_group_view_node_orders
│  ├─ task_group_workspace_bootstraps
│  ├─ automations
│  └─ automation_runs
├─ ~/.zcode/cli/db/db.sqlite
│  └─ session.workspace_id
├─ ~/.zcode/v2/sessions/<legacyWorkspaceHash>/
├─ workspace config / provider isolation hash directories
└─ Hub / Desktop lastWorkspaceSession 与 connection credentials
```

`messages / parts / todos / targets` 等通过 `session_id` 关联，无需改 workspace key。

### Alias 与 ledger

**扩展现有 Source Server alias/ledger，不新建第二套表。** 当前已有实现：

- `packages/services/src/session/tasksDatabase/source-server-schema-v5.ts:21-78`：`workspace_alias`、`workspace_migration_ledger`、`workspace_migration_conflicts` 与 schema version；
- `packages/services/src/session/sourceServerWorkspaceAliasRepo.ts:34-44`：七阶段顺序；
- 同文件 `:559-609`：冻结 migration plan、写 preflight ledger；
- 同文件 `:693-866`：备份、task/session 双库合并、config 目录合并、alias 发布、冲突与幂等恢复；
- 同文件 `:1008-1029`：session database generation 与逐阶段提交。

现有表的核心语义如下；括号里是当前真实列，不是建议另建的字段：

```text
workspace_alias(
  path,                 -- 历史 alias key
  canonical_key,
  created_at,
  updated_at
)

workspace_migration_ledger(
  migration_id,
  path,
  canonical_key,
  variant_keys_json,
  status,               -- running / completed / failed / abandoned
  phase,                -- preflight / backups-created / task-db-merged /
                        -- session-db-merged / config-dirs-merged /
                        -- alias-published / completed
  task_backup_path,
  session_backup_path,
  session_db_generation,
  error,
  created_at,
  updated_at,
  ...
)

workspace_migration_conflicts(
  migration_id,
  path,
  conflict_kind,
  conflict_key,
  source_key,
  canonical_key,
  reason,
  ...
)
```

Hub 化只扩展三处：

1. ingress 继续把旧 `remote:ssh:*` 等 alias 解析到 canonical workspace，避免旧客户端重新写旧 key；
2. Hub registry 保存 `WorkspaceId <-> serverId + canonical workspace key` 的映射与 tombstone，不把 Hub 目录写进 Source ledger；
3. 若未来 WorkspaceId 不再是 canonical key，迁移器新增一个显式阶段/schema version，保持旧版本可读与可恢复。

现有 alias/ledger 是单 Server 内的迁移事实；`verified_node_id`、跨 Node catalog 和 Hub topology 不属于这两张表。

### 幂等 saga

两个 SQLite 不能跨库事务，迁移必须可恢复。现有 `SourceServerWorkspaceAliasRepo` 已实现七阶段；下面是其真实阶段与目标 saga 的对应关系，不是重新设计一套状态机：

```text
preflight
   -> backups-created
   -> task-db-merged
   -> session-db-merged
   -> config-dirs-merged
   -> alias-published
   -> completed
```

1. `preflight`
   - handshake 获取稳定 `serverId`；
   - 只接受能够证明属于当前 Server 的精确 legacy alias；
   - 校验 identity path 与行内 workspace path；
   - 冻结 variant plan，记录 session database generation；
   - 对两个 WAL 数据库分别做一致性备份，并写 alias/ledger 前置状态。
2. `backups-created`
   - 复用现有 task/session 备份目录与 generation 校验；
   - 备份未完成不得进入数据合并。
3. `task-db-merged`
   - 合并 `tasks`，同步改标量列与 `meta_json`；
   - 更新 group member；
   - 更新 automation / automation run；
   - 保留旧 alias 与冲突记录。
4. `session-db-merged`
   - 只更新迁移清单中的精确 `session.id`；
   - 同时验证 `directory/path == canonicalPath` 和旧 `workspace_id`；
   - 禁止按目录全表更新；generation 变化时 fail-closed。
5. `config-dirs-merged`
   - legacy hash 目录先 copy/alias 并校验，不移动或删除原目录；
   - `lastWorkspaceSession` 改为 GlobalWorkspaceRef；
   - SSH 地址和认证信息迁到 Connection Profile，不再混入 workspace identity；
   - 不复制、删除或记录明文 secret。
6. `alias-published`
   - 发布 canonical alias，旧客户端再次访问仍解析到同一 workspace；
   - 新出现的 variant 不能静默并入已完成计划，必须另开可审计的 follow-up migration。
7. `completed`
   - Task 列表行都能打开对应 Session；
   - Group、pin、archive、deleted、unread、automation 均可对账；
   - 冷启动、本机 Web、TUI、Desktop 远程使用同一 WorkspaceRef；
   - 至少保留一个版本周期的 legacy alias 和备份。

### 冲突

同一 canonical workspace 下出现相同 `taskId` 时：

1. Session 内容摘要相同：视为同一 Task，合并 shell metadata。
2. Session 内容不同：不得覆盖；写入 migration conflict，保留两份并要求人工选择或给其中一份生成
   新 Task identity。
3. 自动字段：
   - `createdAt` 取最早；
   - `updatedAt / unreadAt` 取最新；
   - title 优先用户手工覆盖版本；
   - terminal / model / searchable text 取最新合法 Session 投影。
4. 产品字段不能直接 OR：
   - pinned / archived / deleted 冲突必须按明确的 membership 规则裁决；
   - Group 与顺序冲突必须按 View Profile revision 裁决；
   - 在规则确认前记录 conflict，不自动复活 deleted Task。

### 旧 Group 导入

各 Hub / Node 可能已经有不同的本地 Group 布局。推荐：

- 每个旧布局以独立 `legacyViewOrigin` 导入；
- 不按同名 Group 自动合并；
- 只有一个来源时可直接采用；
- 多来源默认保留为“来自 <设备>”的独立分组，用户确认后再合并；
- Task ref 先经过 workspace alias 映射，再进入账户 View Profile。

## 分阶段落地

### Phase 0：合同、身份和观察能力

- 复用稳定 `serverId` handshake，补齐 Hub NodeId/WorkspaceId registry 合同，不重新生成第二套 Server UUID。
- 扩展现有 Source Server WorkspaceRef/alias schema；Hub registry 单独新建。
- 所有 Task key、日志和诊断改为 GlobalTaskRef，并保留到现有 Source address 的映射。
- 定义 Hub Protocol、Node Protocol、Bootstrap Protocol 和 Resource Transfer Protocol。
- 在协议层引入可信 connection role 与 logical attachment，先不改变现有 transport。
- 复用现有 Controller 投影与 Source 迁移 dry-run，先做只读 inventory。

### Phase 1：Node Core 与 Hub Core

- 以 `server-core/core.ts` 为起点抽出唯一 Node Core 组合根，迁入 `entry-http.ts`；旧 stdio 入口只保留 transport 兼容。
- 复用现有 single-owner lock、daemon discovery 和 embedded fallback。
- Desktop 若采用 app-wide Hub Process，多窗口通过独立 MessagePort attachment 复用；否则保留 per-window Controller，只共享底层 Node 连接池。
- Lite 增加逻辑独立的 Hub Core；Browser UI 只连 Hub endpoint。
- 复用现有 per-window Controller 内核，先做双栈观测，不立即删除窗口级路径。

### Phase 2：统一 bootstrap、tunnel 与资源传输

- 复用现有 `status.json -> serve --daemon`、direct-tcpip 与 proxy-stdio；SSH/WSL/Docker Adapter 只负责安装、启动、升级、发现和连接 Node daemon。
- Direct URL、Browser Web、Desktop 和 TUI 使用同一 Node API。
- SSH 使用 direct-tcpip，WSL / Docker 使用 `zcode node connect` 到 local socket。
- 引入统一 `WorkspaceLeaseManager`，消除三种不同 Host / Agent 回收语义。
- 长文本、图片和外部文件统一进入 Node Resource Store。
- 旧 stdio business server 只保留 transport 兼容；生产 SSH 已不依赖它。

### Phase 3：Node API 与聚合目录

- Node Task Summary keyset API。
- Running overlay 与历史分页拆分。
- Hub k-way merge、拓扑 epoch、持久离线 catalog。
- 打开 Task 时按来源 Node 路由；conversation delivery 语义不变。

### Phase 4：模型与 Extension 作用域

- 拆 ProviderCatalog 与 Credential Binding。
- Account Model Profile revision 同步。
- Node readiness。
- 修正 SSH / WSL Subagent UI / runtime 分裂。
- Extension Settings 增加 Node selector。

### Phase 5：Federated Group

- Account View Profile。
- 旧 Group dry-run / import / conflict UI。
- 所有 sortOrder 权威持久化。
- 分组成员按 GlobalTaskRef 查询。

### Phase 6：旧数据迁移和旧链路退出

- 扩展现有 Source Server alias/ledger，只新增 Hub 引用映射与 ingress 适配；不得重建 alias 或 migration_run。
- 复用现有 task/session 双库 saga 与冲突记录，补文件 hash alias 和 Hub/Desktop history 拆分。
- 灰度读双写单、校验、回滚和版本期后清理。
- 删除 `entry-stdio -> createStdioServices()` 远端旧业务主路径；它已不在生产 SSH 链上。
- 删除 per-window SSH / Docker business Host；保留 bootstrap / tunnel adapter。

## Case Planning

### 主要维度

| 维度       | 代表值                                                                           |
| ---------- | -------------------------------------------------------------------------------- |
| UI         | Browser Web / Desktop / Mobile remote                                            |
| Node       | local / direct server / SSH bootstrap / offline                                  |
| delivery   | desktop-continuous / browser-replayable / mobile-remote-replayable               |
| transport  | MessagePort / direct WSS / SSH tunnel / WSL connector / Docker connector / relay |
| config     | Profile current / Node stale / missing credential                                |
| task state | running / terminal / archived / deleted                                          |
| list       | timeline / workspace / pinned / grouped                                          |
| resource   | long-paste file / image / browser File / mobile attachment                       |
| migration  | clean / duplicate alias / same task same content / same task divergent           |

### 首批候选 cases

图例：`accepted` 仅表示产品语义已接受，不表示代码已实现；`proposed` 表示候选场景仍可调整。

| ID     | Setup                                                | Action                         | Assertion                                                                         | 状态             |
| ------ | ---------------------------------------------------- | ------------------------------ | --------------------------------------------------------------------------------- | ---------------- |
| FED-01 | A Web 连接 Node A/B，C Desktop 连接 A/B/C            | 各 Node 创建 Task              | 两个 UI 都以 GlobalTaskRef 展示，不因 taskId / path 相同去重错误                  | proposed         |
| FED-02 | 三个 Node 各有多页 terminal Task 和 running Task     | 滚动 timeline                  | running overlay 置顶；历史 k-way merge 不重不漏；不拉正文                         | proposed         |
| FED-03 | Node B 离线，Hub 有旧目录缓存                        | 打开统一列表                   | B 的 Task 显示 stale/offline；命令被阻止；A/C 可正常操作                          | proposed         |
| FED-04 | Account Profile revision N，Node B 仍是 N-1          | 在 B 新建 Task                 | 先同步到 N；缺 credential 时明确阻止，不静默换模型                                | proposed         |
| FED-05 | A/B 的 Skill / Plugin / Subagent 不同                | 在 B 的 Task 打开候选菜单      | 只展示 B workspace + B node inventory；全局矩阵不参与执行                         | accepted         |
| FED-06 | Account Group 跨 A/B Task                            | A Web 拖拽排序，C Desktop 刷新 | 两端按同一 View Profile revision 收敛                                             | pending-decision |
| FED-07 | 旧 SSH alias 与新 Node WorkspaceRef 指向同一数据     | 运行迁移并冷启动               | Task、Session、Group、automation 可对账；旧 alias 不再产生新行                    | proposed         |
| FED-08 | 两个旧 alias 有同 taskId、不同 Session 内容          | 运行迁移                       | 不覆盖；生成 conflict，原数据和备份均保留                                         | proposed         |
| FED-09 | 手机附着 C Desktop Hub                               | 切换查看 A/B/C Task            | 只使用已有 attachment；不新建 Node runtime；replayable 恢复边界不变               | accepted         |
| FED-10 | Node B 已由 Lite 启动，Desktop 又通过 SSH 发现 B     | Desktop 连接同一 workspace     | 复用同一 NodeId / WorkspaceId；不创建第二个 Server、Task Index 或 Agent owner     | proposed         |
| FED-11 | Desktop 与 Browser 同时操作 Node A 的同一 Task       | 两端订阅并发送                 | logical connection 隔离；continuous / replayable 各自恢复；命令进入同一 CLI inbox | proposed         |
| FED-12 | Node B running task，SSH tunnel 断开                 | Hub 重连 tunnel                | Node / Agent 不因 tunnel 断开退出；按新 bootId / logEpoch 恢复或明确失败          | proposed         |
| FED-13 | Docker 未暴露端口                                    | Desktop 连接容器               | `docker exec` connector 只转发 local socket；业务 RPC 与 direct WSS 同 schema     | proposed         |
| FED-14 | Desktop 长文本转文件、Browser 拖图片到 Node B        | 发送 prompt                    | 资源先 commit 到 B Resource Store；prompt 只含 B 的 ResourceRef；Agent 可读       | proposed         |
| FED-15 | 手机连接 Hub C，Node B 离线                          | 打开 B 历史 Task               | 只展示 stale summary；不由手机触发 SSH / Docker bootstrap                         | accepted         |
| FED-16 | Lite Node 与 Desktop embedded Node 竞争同一 data dir | 两端并发启动                   | single-owner lock 保证一个 Node owner，另一端发现并连接或明确失败                 | proposed         |
| FED-17 | 普通 Browser 伪造 desktop clientMode                 | 建立 Node 连接                 | Node 忽略客户端自报值，按认证 role 注入 replayable profile                        | accepted         |

### 剪枝

- 不做 UI × Node × delivery × 所有 Task state 的全排列；Task Summary 终态由 Node API 合同证明，
  Desktop / Web 只各取一个聚合代表。
- Skill、Plugin、Subagent 各取一个候选隔离代表；共同不变量是 Node capability authority。
- SSH / WSL / Docker 不分别复制业务聚合 case；只在 bootstrap / identity migration 层取代表。
- Conversation queue / fork / compact 不与列表分页叉乘；它们仍由来源 Node 的现有协议覆盖。
- 手机不测试创建独立 Hub / Node，因为产品合同明确禁止。

## 影响面

### must-inspect

- `packages/desktop/src/host/windowHostControllerService.ts`
- `packages/desktop/src/host/windowHostControllerProjection.ts`
- `packages/desktop/src/host/index.ts`
- `packages/desktop/src/host/windowRemoteConnectionRegistry.ts`
- `packages/services/src/session/tasksDatabase/source-server-schema-v5.ts`
- `packages/services/src/session/sourceServerWorkspaceAliasRepo.ts`
- `packages/zcode-server-cli/src/server-core/core.ts`
- `packages/zcode-server-cli/src/server-core/serverIdentity.ts`
- `packages/zcode-server-cli/src/server-core/proxyStdio.ts`
- `packages/shared/src/remote-workspace-identity.ts`
- `packages/shared/src/remoteTarget.ts`
- `packages/shared/src/zcode-protocol/index.ts`
- `packages/services/src/session/taskIndexRepo.ts`
- `packages/services/src/session/automationRepo.ts`
- `apps/zcode-cli/packages/adapters/src/storage/session-store/`
- `packages/ui/src/hooks/useGlobalTaskList.ts`
- `packages/ui/src/v4/windowControllerTaskListRegistry.ts`
- `packages/ui/src/lib/taskListMembershipSets.ts`
- `packages/desktop/src/host/remoteWorkspaceServiceCollection.ts`
- `packages/desktop/src/main/desktopRemoteSessions.ts`
- `packages/desktop/src/main/desktopHostProcess.ts`
- `packages/desktop/src/main/webRemoteControlSharedHostAttachments.ts`
- `packages/desktop/src/host/serverRemoteConnection.ts`
- `packages/server/src/entry-http.ts`
- `packages/server/src/entry-stdio.ts`
- `packages/server/src/http.ts`
- `packages/server/src/remote/connect.ts`
- `packages/server/src/remote/create-backend.ts`
- `packages/server/src/remote/ssh-backend.ts`
- `packages/server/src/remote/wsl-backend.ts`
- `packages/server/src/remote/docker-backend.ts`
- `packages/services/src/node.ts`
- `packages/services/src/zcode-agent/zcodeAgentProcessManager.ts`
- `scripts/build-zcode-lite.mjs`

### should-inspect

- Model Provider storage / registry / remote sync
- Skill / Plugin / Subagent discovery and sync
- `lastWorkspaceSession` 与 Connection Profile persistence
- Web remote workspace list snapshot
- Hub persistent cache、search、pin / archive membership
- Node daemon supervisor、single-owner lock 与 bootId
- Hub / Node connection capability、logical attachment multiplex
- Resource Store 的配额、断点续传、janitor 和跨 Node 防误用

### invariant-only

- V4 Session runtime / conversation projection
- owner / lease / queued command
- Desktop continuous 与 Mobile replayable
- relay / desktop main 的纯透传边界
- V4 CommandInbox、command ACK/query、owner/lease 和 connection-scoped subscription

## 仍需产品裁决

以下是产品选择，不是工程默认值。未裁决前，实现只能做可复用的合同与观察能力，不能擅自替用户决定 Secret、Group、离线或连接恢复策略。2026-11-30 已有部分裁决结论（Group 权威已裁决，其余暂定采纳推荐值），逐条状态以「2026-11-30 裁决记录」为准。

1. **Secret 与账户边界**：自定义 API Key 是否跨端 E2E 同步，还是只同步模型 metadata、Secret 保持 Node-local？Account Control Plane 由账户服务、自托管服务还是离线本地 Profile 实现？
2. **Group 权威**：A Web 与 C Desktop 的自定义 Group/手工顺序是否必须完全一致？若不一致，是 Hub-device-local 还是账户级同步？
3. **离线目录**：App/UI 重启后是否继续显示上次 Task 摘要，还是只显示“Node 离线”？ stale 摘要允许保留多久？
4. **冲突产品规则**：同一旧 Task 的 pin/archive/deleted 冲突，是否采用 `deleted > archived > pinned > normal` 的保守优先级？
5. **克隆身份**：Node 数据目录被克隆导致 NodeId 重复时，是否默认把新发现机器视为克隆并强制生成新 NodeId？
6. **Node daemon 生命周期**：Lite/手动安装 Node 是否默认长期运行；Desktop embedded fallback 是否随 App 生命周期；无 task/lease 时是否允许 idle 退出？
7. **手机与 Lite Hub**：Lite Hub 是否允许像 Desktop Hub 一样注册手机 relay device role？是否必须用户显式开启？
8. **Browser delivery**：Browser Web 是否固定使用 replayable delivery，并与手机使用不同可信角色？
9. **自动重连**：Hub 是否允许依据预授权 Connection Profile 自动恢复离线 Node？手机 attachment 本身不得创建或修改该策略。
10. **Controller/Hub owner**：Desktop 是否接受 app-wide Hub 取代 per-window Controller，还是保留每窗口 Controller 仅共享底层连接池？这决定多窗口生命周期与迁移边界。

### 可复用的现有领域内核

以下能力已经存在，Hub 化应复用或扩展，不应重新实现：

| 领域内核                      | 当前位置                                                                                                                                   | 复用方式与边界                                                                                   |
| ----------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------ |
| 窗口多 Source Controller      | `packages/desktop/src/host/windowHostControllerService.ts`                                                                                 | 复用 Source 解析、投影刷新、离线冻结、重连替换与动作回源；Lite 需要新的宿主装配                  |
| Controller 投影与 delta       | `packages/desktop/src/host/windowHostControllerProjection.ts`                                                                              | 复用按 Source 的 rows/membership/overlay 模型与订阅；Hub 持久 catalog、keyset merge 另建         |
| 窗口 Source 连接注册          | `packages/desktop/src/host/index.ts`、`windowRemoteConnectionRegistry.ts`                                                                  | 复用 remoteSession/sourceServerId 路由与 owner/lease 思路；app-wide Hub 不能直接共享窗口级注册表 |
| 稳定 Server identity          | `packages/zcode-server-cli/src/server-core/serverIdentity.ts`、`core.ts`                                                                   | 复用安装级 `installationId` 作为 NodeId 候选；补 Hub ingress 与克隆检测                          |
| daemon probe / transport      | `packages/server/src/source-server/sourceServerProbe.ts`、`transportAdapter.ts`、`packages/zcode-server-cli/src/server-core/proxyStdio.ts` | 复用 `status.json -> serve --daemon` 与 direct-tcpip/proxy-stdio；不再实现前台 stdio 业务 Server |
| Workspace alias schema        | `packages/services/src/session/tasksDatabase/source-server-schema-v5.ts:21-78`                                                             | 扩展单 Server alias/ledger 与 schema version；不把 Hub registry 塞进这张表                       |
| 七阶段迁移 saga               | `packages/services/src/session/sourceServerWorkspaceAliasRepo.ts:34-44,559-609,693-866,1008-1029`                                          | 复用备份、generation、冲突、幂等恢复与 alias 发布；新增 Hub 引用映射单独设计                     |
| Provider Server 权威          | 现有 Server Environment / Provider Provisioning 链                                                                                         | 保持 Node 自权威；Account Model Profile、Secret Binding/Lease 是待裁决的新层                     |
| 手机 attachment 与 replayable | 现有 Desktop Host `/remote`、relay 与 V4 recovery 合同                                                                                     | 扩展现有 attachment 到 Controller/Hub；relay/main 继续只透传                                     |

## Proposed Feature Graph Delta

在产品语义确认后再更新 feature graph，建议新增或扩展：

- `capability.federated-node-hub`
- `capability.unified-node-runtime`
- `state.account-model-profile`
- `state.node-capability-manifest`
- `state.federated-task-view-profile`
- `service.hub-core`
- `service.node-core`
- `service.node-bootstrap`
- `service.node-resource-store`
- `service.logical-attachment-multiplexer`
- `service.node-workspace-registry`
- `service.federated-task-query`
- `persistence.workspace-alias-ledger`（扩展现有 Source Server 内核，不重复新建）
- `persistence.hub-task-summary-catalog`
- `boundary.browser-replayable`
- `boundary.mobile-remote-replayable`
- `invariant.global-task-ref`

## 待用户裁决

以下清单与“仍需产品裁决”是同一组问题，这里保留原始编号方便评审引用；暂定结论在正式复核前仍不得当成已批准行为，逐条状态见「2026-11-30 裁决记录」。

1. 自定义 API Key 是否跨端 E2E 同步，还是只同步模型 metadata、Secret 保持 Node-local？
2. A Web 与 C Desktop 的自定义 Group / 手工顺序是否必须完全一致？
3. Node 离线时，是否要在重启 UI 后继续显示上次 Task 摘要，还是只显示“Node 离线”？
4. 同一旧 Task 的 pin / archive / deleted 冲突，是否采用 `deleted > archived > pinned > normal` 的保守优先级？
5. Node 数据目录被克隆导致 NodeId 重复时，是否默认把新发现机器视为克隆并强制生成新 NodeId？
6. Node daemon 是否默认独立于 UI 长期运行：
   - 推荐：Lite / 手动安装 Node 长期运行；Desktop embedded fallback 随 App 生命周期；
   - 另一方案：所有 bootstrap Node 都在无 task / lease 后按 idle policy 退出。
7. Lite Hub 是否允许像 Desktop Hub 一样注册手机 relay device role：
   - 推荐：允许，但必须用户显式开启；手机仍不能直接 bootstrap 新 Node。
8. Browser Web 是否固定使用 replayable delivery：
   - 推荐：是；Browser tab 会刷新、休眠和断网，不应伪装成 Desktop continuous。
9. Hub 是否允许依据预授权 Connection Profile 自动恢复离线 Node：
   - 推荐：Desktop / Lite Hub 可以按设备策略恢复；手机 attachment 本身无权创建或修改该策略。
10. Controller/Hub owner：Desktop 是否接受 app-wide Hub 取代 per-window Controller，还是保留每窗口
    Controller 仅共享底层连接池？这决定多窗口生命周期与迁移边界。
