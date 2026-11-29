# Node 身份克隆检测与重置（Stable NodeId 前置第 3 项）

- 主责包：`packages/desktop`
- 跨包影响：`packages/zcode-server-cli`（re-identity 命令与 install.json 写入）、`packages/server`（server-info 增量字段）
- 相关：`docs/architecture/federated-node-hub-state-and-migration-plan.md`（Stable NodeId 前置、裁决记录 2026-11-30）、`packages/zcode-server-cli/src/runtime/installationOwnership.ts`

## 背景与问题

Server 身份来自安装 ownership：`install.json` 在安装时一次性写入 `installationId`（UUID，`wx` 原子发布、永不覆盖，`packages/zcode-server-cli/src/runtime/installationOwnership.ts`），HTTP `/api/server-info` 将其暴露为 `serverId`（`packages/server/src/http.ts:326`、`packages/zcode-server-cli/src/server-core/http.ts:273`）。

VM 克隆、WSL `--export/--import`、Docker 镜像提交都会整盘复制 `install.json`，导致**两台同时存活的机器报告同一个 serverId**。Desktop 按 `sourceServerId` 组织 Source（`windowRemoteConnectionRegistry.ts` 的 `entriesBySourceServerId`）：同 id 的第二个 Source 会与第一个碰撞，任务投影互相覆盖、动作回源打错机器——两台机器被静默当成同一台。

裁决（2026-11-30，最小集第 3 项）：**默认把新发现机器视为克隆，强制（显式一键）生成新 NodeId**。本 spec 落地「检测 + 提示 + 一键重置」；Hub registry 与隔离键改造已冻结，不在本轮。

## 设计决策

### D1｜克隆判据：serverId 相同 + 双活 + daemon 实例身份不同

`/api/server-info` 增加可选字段 `daemonInstanceId`：daemon 进程启动时 `randomUUID()`，进程生命周期内稳定，重启后变化。

判定为克隆的**充分条件**（三条同时满足）：

1. 两条连接的 `serverId` 相同；
2. 两条连接**同时处于已连接/握手成功状态**；
3. `daemonInstanceId` 不同。

- 同一台机器换 SSH 地址/端口、或多条 route 并存：都指向同一个 daemon（单实例锁保证同一 server root 只有一个 daemon），`daemonInstanceId` 相同 → 不触发。连接 route 不是身份（既有原则）。
- `daemonInstanceId` 缺失（旧版 server）→ 不启用检测，行为与现状一致，记 debug 日志。**不误报优先于检出率**。
- pid/端口不参与判据：pid 跨机器无意义，撞号会造成误判；`daemonInstanceId` 是确定性判据。

### D2｜检测 owner：Desktop host 的握手完成点

- 新连接 handshake 拿到 `serverId` + `daemonInstanceId` 后，与**所有当前活跃 Source** 比对；已有 Source 在新连接到来时同样参与比对（双向）。
- 检测点放在 Desktop host 的连接握手完成处：`sourceServerConnectionManager.ts` 的 `connectOnce`，`directory.recordHandshake` 之后、既有 sibling 复用分支之前；比对逻辑独立成纯函数（`sourceServerCloneDetection.ts`），便于单测。选点理由：Directory 不持有「哪些连接双活」与 `daemonInstanceId` 事实；且克隆机的连接会被 sibling 复用路径归并到先到者，必须在合并前判定（2026-11-30 实施时由原 `sourceServerDirectory.ts` 附近修正到此）。
- 只在 Desktop 侧检测；两台克隆机互不感知（无 Hub）。

### D3｜处置：醒目标记 + 一键重置，不静默、不自动

- 命中判据 → UI 醒目提示（横幅/toast）+ 涉事 Source 徽标「疑似克隆」：文案说明「两台机器报告了相同安装身份，继续使用会互相覆盖任务视图」。
- 一键动作「为新机器重新生成身份」：通过既有 SSH/远端命令通道（与 `serve --daemon` 同一条 `IRemoteBackend` 执行路径，不新开通道）调用 `zcode server reidentity`；成功后重连 handshake，得到新 serverId，冲突解除。
- 用户可选「这是同一台机器」→ 仅关闭本次提示，豁免不持久化（同机双活且 instanceId 不同本身是异常态，下次仍会提示）。
- **检测层不改造任务隔离键**（`sourceServerId + workspaceIdentity + taskId`）：两克隆机未重置前，隔离键碰撞风险维持现状，由提示引导用户重置来消除。诚实边界：检测层解决「发现」，重置才解决「碰撞」。

### D4｜server-cli：`zcode server reidentity`

- 行为：要求 daemon 已停止（运行中则报错退出，错误信息指引先 `zcode server stop`）；重写 `install.json`——新 `installationId = randomUUID()`，保留 `canonicalServerRoot`，`installedAt = now`，`product` / `schemaVersion` 不变；写法复用既有原子发布模式（临时文件 + 原子替换，半途失败不留损坏文件）；完成后提示执行 `zcode server start`。
- 重置后该机数据目录里的既有任务/会话原样保留，以**新 Source** 呈现——这是克隆场景的正确语义（它本来就是另一台机器上的副本）。
- 不改 alias/ledger：那是单 Server 内 workspace key 归并，与 Node 身份无关。

### D5｜server-info 增量

- `daemonInstanceId` 为可选字段，向后兼容；响应类型放 server-info 既有类型定义处（实现时按当前代码归属定，`packages/server` 与 `packages/zcode-server-cli` 两条 HTTP 入口都要带上）。
- 生成位置：daemon/Core 进程启动时生成一次，随进程存活；不做持久化（它标识的是「这次启动的实例」，不是机器）。

## 行为

| 场景                                 | 表现                                                  |
| ------------------------------------ | ----------------------------------------------------- |
| 两台克隆机同时连接                   | 触发克隆提示 + 徽标；一键重置后以两个独立 Source 共存 |
| 同一机器换 SSH 地址 / 多 route 并存  | `daemonInstanceId` 相同，不触发                       |
| 同机双 daemon（同一 root）           | 被单实例锁阻止，不构成该场景                          |
| 克隆机仅一台在线                     | 不比对，零开销                                        |
| 旧版 server（无 `daemonInstanceId`） | 不检测，行为与现状一致                                |
| 用户点「同一台机器」                 | 关闭本次提示；未重置前隔离键碰撞风险保留              |
| re-identity 执行失败（断连等）       | 提示保留可重试；install.json 原子写不留损坏文件       |

## 所有权与不变式

- 身份唯一真源：`install.json` 的 `installationId`；不另造第二套永久身份（联邦文档 Stable NodeId 前置第 1 条）。
- 检测是 Desktop 职责，server 只提供事实（serverId + daemonInstanceId）；server 不自行判克隆。
- 重置身份必须是用户显式动作，无任何自动重置路径。
- 连接 route（URL/hostname/alias/端口/用户）永不参与身份判定。
- 不引入 Hub registry、不新增持久列、不做 DB 迁移。

## 失败语义

| 失败                               | 表现                                                |
| ---------------------------------- | --------------------------------------------------- |
| server-info 请求失败 / 超时        | 无法检测，按现状连接流程；不阻塞连接                |
| `daemonInstanceId` 缺失            | 检测跳过，debug 日志                                |
| re-identity 在 daemon 运行中被调用 | 命令报错退出，指引先 stop                           |
| re-identity 写盘失败               | 命令非零退出；install.json 保持原值（原子发布保证） |
| 重置后 Desktop 重连失败            | 提示保留，用户手动重连；不自动重试风暴              |

## 迁移边界

- 无 SQLite 迁移、无新持久列。
- server-info schema 增量向后兼容（旧桌面忽略新字段，旧 server 无新字段）。
- 已存在「两克隆共存」的用户升级后会被检出——这正是预期行为变化；提示与重置引导是唯一处置路径。
- 回滚：桌面回滚后检测消失，行为回到现状（碰撞风险照旧）；server 回滚后 `daemonInstanceId` 消失，检测自动停用。

## 验收与测试面

- `zcode-server-cli` 单测：
  - `reidentity` 在 daemon 停止时重写 id、保留 `canonicalServerRoot` 与 schema 版本；
  - daemon 运行中调用报错且不改文件；
  - 原子写失败不留损坏 marker；
  - server-info 返回 `daemonInstanceId` 且进程内稳定、重启后变化。
- `desktop` 单测：
  - 双活、同 serverId、不同 `daemonInstanceId` → 触发 suspect；
  - 同 `daemonInstanceId` / 单活 / 字段缺失 → 不触发；
  - 比对纯函数的边界（三方同 id、后到者与先到者双向）。
- 手动验收：本机起两个 server root，把其中一个的 `install.json` 复制成相同 id（模拟克隆），双连 → 出提示；重置 → 两 Source 正常共存、serverId 不同。
- 架构检查 `--changed` 通过；`pnpm typecheck` / `pnpm lint` / `pnpm typecheck:critical` 通过。
