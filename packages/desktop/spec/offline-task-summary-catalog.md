# 离线任务摘要目录（最小集第 1 项）

- 主责包：`packages/desktop`（Host 装配、Controller 投影、任务列表 UI）
- 跨包影响：`packages/services`（独立 catalog Repo 与 schema）、`packages/ui`（stale 展示与打开门禁）
- 相关：`docs/architecture/federated-node-hub-state-and-migration-plan.md`（离线小节、身份模型、2026-11-30 裁决记录：裁决 3 选「显示 stale 摘要」）

## 背景与问题

远端设备的任务列表当前只存在于窗口 Host 的内存投影里：Source 在线时按来源读取
`tasks-index.sqlite` 重建投影，断连时只把行标成 `offline` 冻结在内存
（`packages/desktop/src/host/windowHostControllerProjection.ts:470-482`、
`packages/desktop/src/host/windowHostControllerService.ts:1291-1297`）。App 或窗口一重启，
内存投影消失；远端设备尚未连上时，用户看不到任何上次同步过的任务摘要。

裁决 3 选择「显示 stale 摘要」：目录只保存只读摘要，重启后仍能看到上次同步的任务列表；
打开正文、发送、stop、permission 等命令必须等来源设备在线。本 spec 只落地这项最小集，
不建设 Hub k-way merge、keyset 分页、app-wide Hub 进程或账户级目录。

## 设计决策

### D1｜独立 catalog 库，Host 级单一 owner

新增 `~/.zcode/v2/hub-task-catalog.sqlite`（路径由 `getAppConfigDir()` 派生，跟随产品身份后缀）。
它是 **Hub/Controller 侧的投影缓存**，不是任务真相：

- 只由远端 Source 的成功快照写入；本地 Source 已经由本地 `tasks-index.sqlite` 持久化，不复制。
- 不写回任何 Source 的 `tasks-index.sqlite`，不碰 `task_purge` 删除屏障。
- 新建独立库与 `PRAGMA user_version` 迁移，不接入冻结的 `tasks_schema_migration` 账本；
  后者服务任务权威库，二者所有权不同，混在一起会让「投影缓存」具备权威语义。

库由窗口 Host 进程打开（`packages/desktop/src/host/index.ts` 装配），沿用任务库的
`busy_timeout=5000 / journal_mode=WAL / synchronous=NORMAL`。多窗口各自一个 Host、共用一个
文件时靠 SQLite 写锁串行；每次替换是短事务，不同 Source 互不阻塞。

### D2｜身份键就是 GlobalTaskRef 的当前映射

目录主键：`(source_server_id, workspace_identity, task_id)`，对应
`GlobalTaskRef = { nodeId, workspaceId, taskId }` 的当前实现。

- `remoteSessionId` 是每次连接的短期句柄，**不进入目录**；重启/重连后由新快照替换。
- `workspacePath` 只是展示与 IO 属性，不参与主键；路径变化时按当前 scope 归一化。
- 同一个 `taskId` 在不同 Source 下是不同行，不按 taskId 或路径去重。

### D3｜全量快照原子替换就是 tombstone 收敛

来源 `tasks-index` 没有行级 revision / logEpoch（`ZCodeTaskMeta` 也没有），离线期间无法
判断「哪一行被删了」。因此不造第二套增量协议，采用与现有投影一致的收敛方式：

```text
在线 refresh 成功
  -> 单事务：upsert 本次快照全部行
  -> 单事务：删除本 Source 分区中不在本次快照里的行
  -> 更新 source.snapshot_at / row.last_seen_at
```

「不在快照里」等价于删除：软删（`tasks.deleted=1`）、永久删除（`task_purge` 已物理移除）和
归档 membership 变化都会自然反映为「新快照没有这一行」。离线期间不做任何猜测删除；
重现后以来源快照为准。这与投影 `replaceSourceSnapshot` 的
`previous - next = task.removed` 语义同源，不引入第二套 tombstone 表。

### D4｜离线登记时水合，在线刷新时回写

- Host 的 `resolveSource` 对稳定的 `remote:server:*` 身份，在没有在线连接/会话时，
  若 catalog 有该 `(sourceServerId, workspaceIdentity)` 分区，返回
  `{ sourceAvailability: "offline", taskService: undefined }`，并带上已知 display name。
- Controller 首次注册一个 offline source 时，从 catalog 读 rows 并用
  `projection.hydrateSourceSnapshot` 落地：`sourceAvailability: "offline"`、
  `connectionState: "disconnected"`，不触发在线 refresh。
- 在线 refresh 成功后，在同一 generation 校验之后把本次快照回写 catalog。catalog 写入是
  best-effort：失败只记 warn，不影响在线投影（目录永远不是权威）。
- 在线行水合后，第一份真实快照会在同一 `taskKey` 上以 `task.upserted` 替换，不产生重复。
- 侧栏项目树同样走目录：Host 的 `resolveProjectHostService` 在设备离线时，用
  `remoteProjectService` 的入口列表（项目 id/名称/roots）加目录 `readServer(sourceServerId)`
  合成一份 `ProjectTree { sourceAvailability: "offline", snapshotAt }`，任务按最长匹配 root
  归属到 projectId。这份树只读：所有写操作与非读取方法一律报 `project.host-offline`。

### D5｜展示与门禁

- 项目行保持现有离线样式（状态文案「离线」），任务行作为上次摘要直接显示；
  状态文案带 tooltip：「显示上次同步的任务摘要；重连后可打开或修改」。
- 点击 offline 行沿用既有重连导航：先发起连接、等待 attachment 就绪后再打开；
  连接不可发起或失败时停在原位置并由现有错误提示兜底。不新造「禁止点击」分支。
- 写操作继续由现有 `executeMutation` / 投影 `mutate` 的 online 校验 fail-closed。
- 不新造运行态：offline 行的 `liveStatus` 只从持久 `status` 推导，不显示 activity、
  子代理计数或 pending interaction（这些是内存 live 事实，不能跨重启伪装）。

### D6｜TTL 与清理

- 行保留 30 天（`last_seen_at` 起算），Host 初始化时清理一次过期行；同一 Source 重新在线
  会刷新 `last_seen_at`。
- 用户显式移除 Source（`removeSourceServer`）时按 `sourceServerId` 删除其全部分区；
  关闭 workspace tab、换 route、重连不删除目录。

### D7｜顺手收敛 UI 行键

`packages/ui/src/v4/windowControllerTaskListRegistry.ts` 的 `taskAddressKey` 当前优先
`remoteSessionId`，而投影与目录用稳定 `sourceServerId`。水合行没有 `remoteSessionId`，
在线快照行有；同一任务会被 UI 当成两行。改为与投影一致的
`sourceServerId ?? remoteSessionId ?? "local"`，这是本 spec 必须一并修掉的既有缺陷。

## 数据模型

```sql
CREATE TABLE task_catalog_row (
  source_server_id   TEXT NOT NULL,
  workspace_identity TEXT NOT NULL,
  workspace_path     TEXT NOT NULL,
  task_id            TEXT NOT NULL,
  meta_json          TEXT NOT NULL,   -- ZCodeTaskMeta，不含 secret / 会话正文
  membership_json    TEXT NOT NULL,   -- { pinned, archived, active }
  last_seen_at       INTEGER NOT NULL,
  PRIMARY KEY (source_server_id, workspace_identity, task_id)
);

CREATE TABLE task_catalog_source (
  source_server_id   TEXT NOT NULL,
  workspace_identity TEXT NOT NULL,
  workspace_path     TEXT NOT NULL,
  snapshot_at        INTEGER NOT NULL,
  PRIMARY KEY (source_server_id, workspace_identity)
);
```

`meta_json` 只存 `ZCodeTaskMeta`（标题、状态、时间、模型等摘要字段）；不存消息、工具输出、
凭据或任何会话正文。读取时用 `zcodeTaskMetaSchema` 校验，损坏行跳过并记 warn。

## 行为

| 场景                        | 表现                                                     |
| --------------------------- | -------------------------------------------------------- |
| App 重启，远端离线          | 打开该项目即显示上次摘要；项目状态显示离线，任务行可浏览 |
| App 重启，远端在线          | 先水合 stale 行，首份快照到达后原子替换；不重复、不闪空  |
| 运行中断连                  | 内存行标 offline，目录保留最后一次成功快照               |
| 远端离线期间删除任务        | 本地仍显示 stale 行；重连后新快照替换时消失              |
| 重连后 remoteSessionId 换代 | 目录键不含 sessionId，水合行与在线行同键替换             |
| 同路径两个 Source           | 按 sourceServerId 分区，互不覆盖                         |
| 点击 offline 行             | 发起既有重连流程，连接成功后再打开                       |
| 来源目录被删除              | 该 Source 全部 catalog 分区删除                          |
| 超过 30 天未再见到          | Host 初始化时清理                                        |

## 所有权与不变式

1. Task / Session 真相仍只在来源 Node；catalog 只保存只读摘要与 membership。
2. catalog 的唯一写入者是 Host 的 Controller 快照提交路径；UI 与 renderer 不直接写。
3. 目录身份不含 `remoteSessionId`、连接 URL、hostname、SSH 账号或端口。
4. catalog 不保存 secret、会话正文、工具输出、附件或 live activity。
5. 离线行不产生任何写命令；所有 mutation 仍回源并做 online 校验。
6. 目录写入失败不回滚在线投影；读取失败不阻塞连接与在线列表。
7. 多窗口共库靠 SQLite 事务与 busy timeout，不引入跨进程内存共享。

## 失败语义

| 失败                  | 表现                                                    |
| --------------------- | ------------------------------------------------------- |
| catalog 打开/迁移失败 | Host 记 error，目录功能关闭；在线任务列表行为与现状一致 |
| 快照回写失败          | 记 warn，在线投影照常提交；下一次成功 refresh 修复      |
| 目录行 JSON 损坏      | 跳过该行并记 warn；其余行正常水合                       |
| 目录读失败            | 离线 source 显示空列表（与现状一致），不阻塞连接        |
| 离线行被点击          | 前端拦截并提示；即使绕过，服务层 `source 当前离线` 拒绝 |
| 时钟漂移导致 TTL 误删 | 只影响离线摘要，不触碰来源数据；重新在线后重建          |

## 迁移边界

- 新库从零创建，不改 `tasks-index.sqlite` schema、checksum 或 `task_purge` 屏障。
- 不改 V4 协议字段；`sourceAvailability` 已是现有行合同。
- 旧版本回滚后目录文件成为孤儿，不影响任务与会话；重新升级可继续使用。
- 不覆盖完整 Hub 的 catalog（k-way merge、topology epoch、账户级视图）；本实现是它的
  materialized view 雏形，未来可替换而不改来源权威。

## 验收

- `packages/services/test/taskCatalogRepo.test.ts`：原子替换删除缺失行、同 taskId 不同 Source
  隔离、路径变化按 identity 归一、损坏 JSON 跳过、TTL 清理、多连接读写、`readServer` 分区枚举。
- `packages/desktop/test/windowHostControllerCatalog.test.ts`：冷启动水合、在线快照替换不重复、
  目录写失败不影响在线投影、运行中断连保留较新内存行。
- `packages/desktop/test/offlineProjectTree.test.ts`：最长 root 归属、sourceAvailability/snapshotAt、
  写操作 fail-closed。
- `packages/desktop/test/windowHostControllerProjection.test.ts`（原未登记，本轮纳入门禁）：
  离线行保留、离线 mutation 拒绝、重连原子替换。
- UI 行为：项目状态显示离线与摘要 tooltip；点击 offline 行触发重连；写操作保持只读。
