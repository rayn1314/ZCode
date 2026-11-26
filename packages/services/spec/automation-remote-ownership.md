# 定时任务点火下沉与行归属切换（P2–P4）

涉及包：`services`（本 spec 主责：认领租约、派发执行器、调度运行时装配）、
`desktop`（host 派发链退化为薄适配层）、`zcode-server-cli` / `server`（云机 Core 消费同一运行时）、
`ui`（行归属按目标环境路由、列表两源合并）。方案出处：
[云机常驻与定时任务调度下沉方案](../../../docs/architecture/remote-automation-scheduler-sinking-plan.md)；
决策出处：[ADR 0005](../../../docs/adr/0005-remote-workspace-execution-ownership.md)「决策补充」。

P1（循环本体下沉到 services）已完成，契约见
[automation-scheduler-loop.md](./automation-scheduler-loop.md)。本 spec 覆盖 P2–P4。

## 背景与问题

P1 之后「什么时候该跑」已经是进程无关的实现，但还有三个缺口：

1. **云机没有消费者**：`createAutomationSchedulerLoop` 只在桌面 scheduler utility process 装配。
   云机 Core（`standalone-server`）虽然常驻、库与迁移就绪，却没有任何循环，行躺着永不触发。
2. **认领没有持有者**：`claimDue` 是 `BEGIN IMMEDIATE` + `running` 0→1 CAS，僵尸回收只按
   `claimed_at` 超时（10 分钟）。同机共用一份 `tasks-index` 的形态真实存在（本机 Source Server
   与桌面），两台 claimer 会在该窗口内二次派发同一行。
3. **行归属错位**：远端项目的 automation 行写在桌面库，靠桌面开着才触发；关掉电脑就停。

## 设计决策

### D1｜认领必须带持有者与心跳租约（迁移 0011）

`automations` 增两列（沿用 0004 的幂等 `ADD COLUMN` 做法，不改冻结的 0001 建表 SQL）：

| 列                   | 含义                                                      |
| -------------------- | --------------------------------------------------------- |
| `claim_owner TEXT`   | 认领者标识：`主机名:pid:实例短id`，用于归属与诊断         |
| `claim_heartbeat_at` | 最近一次续租时刻；**租约到期只看它**，不再看 `claimed_at` |

`AutomationRepo` 构造期固定一个 `claimerId`（同进程内每个实例唯一），规则：

- `claimDue` / `claimManualRuns` / `runNow` 写 `running=1` 时同时写 `claim_owner = 自己`、
  `claim_heartbeat_at = now`。
- **每轮 tick 先续租自己持有的行**（`claim_heartbeat_at = now`）。轮询 20 秒，租约 10 分钟，
  持有者活着就不会被回收；持有者崩溃后最多一个租约周期被回收。
- 僵尸回收条件改为 `claim_heartbeat_at <= now - CLAIM_LEASE_MS`（老行无心跳时回退 `claimed_at`），
  **且不得回收自己持有的行**（自己活着）。
- `releaseClaim` 只释放自己持有的行（`claim_owner = 自己 OR claim_owner IS NULL`），
  释放时清空两列。`releaseManualClaim` / `touchManualClaim` 语义不变（manual claim 由宿主
  心跳续租、跨实例释放，不做 owner 过滤），但同样维护 `claim_heartbeat_at`。

理由：把「按时间抢」换成「按持有者 + 心跳」，消灭 10 分钟窗口；`claim_owner` 让任何
「谁在跑这行」的问题有确定的答案，而不是靠时间推断。

### D2｜调度运行时装配在 `createLocalServices`，按 authority mode 门控

新增 `packages/services/src/session/automationRuntime.ts`：构造 repo + 就地 executor + 循环，
导出 `start()` / `dispose()`。在 `createLocalServices` 里、`taskAutoArchiveScheduler` 同一位置装配：

```ts
// automationSchedulerEnabled 缺省由 authority mode 推导：只有 standalone-server 为 true。
const automationSchedulerEnabled =
  options?.automationSchedulerEnabled ?? options?.serviceAuthorityMode === "standalone-server";
```

**为什么不放在 `core.ts`**：`onAutomationManualRunRequested` 必须在 `createZCodeAgentService`
构造时注入（`zcodeAgentService.ts` 里「没有 dispatcher 就在认领前抛错」），而 agent service 在
`createLocalServices` 内部创建。放在 Core 会让「立即运行」在云机上永远不可用，也会逼 services
把内部 repo/task service 暴露给包外。放在 `createLocalServices` 还天然复用了 autoArchive 的
「按 authority mode 决定谁跑后台循环」这一既有模式，并同时覆盖 `entry-http` 形态。

门控缺省只看 `standalone-server`：`desktop-local`（桌面 Host）与 `desktop-attached-remote`
（远端附着 Host）都不启动，桌面侧的循环仍由 scheduler utility process 装配。
stdio 入口（`packages/server/src/stdioServices.ts`）显式传 `automationSchedulerEnabled: false`：
它随桌面连接存亡，循环跟着停没有意义。

### D3｜派发执行器下沉为共享实现，桌面 host 退化为适配层

新增 `packages/services/src/session/automationRunDispatch.ts`：

```ts
dispatchAutomationRun(params: {
  services: IServiceAccessor;        // 提供 IZCodeTaskService / IModelSelectionService / IBotsService
  repo: AutomationRepo;              // run 台账与终态回写
  request: AutomationRunDispatchRequest;
  log: (level, message) => void;
}): Promise<{ taskId: string; sessionId: string }>
```

它承载现在 `packages/desktop/src/host/index.ts` `dispatchCronRun` 的全部参数整形：
模型身份固定（`resolveAutomationSubmissionModelSelection` + `fixRunModelSelection`）、
`createTask` / `resumeTask` + `setAutomationSessionConfig`、`sendPrompt`（trace = runId）、
Bot 终态订阅、`onDynamicTaskTerminalOutcome` 终态回写、goal 桥接、`setTaskUnread`。
`automationModelSelection.ts` / `cronRunLifecycle.ts` / `cronBotDelivery.ts` 一并搬进 services
（三者只依赖 services 接口，无 Electron 依赖），桌面侧删除旧文件、改为调用共享实现。

桌面 host 保留且只保留进程相关的事：按 `workspaceIdentity` 解析目标 services
（`resolveAutomationTargetServices`，含「远端未连接就明确报错、不回落本地」）、
`reportHostSessionCreate` 遥测、main↔host 消息路由。

云机 executor 就是同一函数：`services` 用本进程的 ServiceCollection，`repo` 用运行时的 repo 实例。

### D4｜off-peak 不进云机

`createAutomationSchedulerLoop` 的 `offPeakRepo` 改为可选；缺省时整段 off-peak 逻辑跳过。
云机运行时**不传** off-peak：闲时任务的调度与执行都要求本机算力，远端入口本就隐藏（台账已接受）。
桌面薄壳照旧传入，行为不变。

### D5｜行归属：远端项目的行落云机库

- UI 的写通道按**目标环境**选：目标是远端 workspace → 用目标连接的 `zcodeAgentService`
  （写云机库）；目标在本机 → 用 `useBaseWorkspaceServices()`（写本机库）。
- 存量行不迁移（已拍板）：桌面库里目标为远端的旧行继续由桌面循环点火，直到用户重新保存。
- 重新保存旧行时做**单行切换**：写到云机成功后删除本机旧行（先写后删），避免同一任务两份行。
- `location_kind` 不再恒为 `local`：按目标 `workspaceIdentity` 是否远端推导
  （`isRemoteWorkspaceIdentity`），使界面能区分「行在哪、谁点火」并给旧行提示。

### D6｜列表两源合并，来源随行携带

管理视图的数据 = 本机库 ∪ 当前在线远端环境（各自 `listAllAutomations()`）。

- 合并按 `automationId` 去重（跨库 id 天然不冲突；同库重复不出现）。
- 每个来源带可用性：某个远端离线时，其余来源照常展示，并给出「该环境未连接」提示，
  **不允许**因为一个来源失败就把整张列表清空（沿用任务列表 / 用量账本的多源约定）。
- 每行带来源标记（本机 / 某远端连接）；一切写操作按**行的来源**路由，不按当前 tab。
- 新建行的来源由「目标项目所属环境」决定（项目选项本身已按目标 host 解析）。

### D7｜离线可用性

远端离线期间，该环境里的 automation 不进列表（读不到）；本机行照常可读可改。
界面明确提示「未连接的环境中的任务不可见」，不伪造空列表，也不把失败当成功。

## 行为

### 声势：一轮 tick（云机与桌面同源）

与 P1 spec 一致，增量只有两点：tick 开始时续租自己持有的认领；`offPeakRepo` 缺省时跳过第 3、4 步。

### 认领与回收

| 场景                        | 行为                                                                                             |
| --------------------------- | ------------------------------------------------------------------------------------------------ |
| 两个 claimer 指向同一库文件 | 先到者拿 `running=1` + 自己的 owner；后到者 `changes=0` 跳过。持有者持续续租，另一侧永远不能抢。 |
| 持有者崩溃（进程被杀）      | 心跳停止；一个租约周期（10 分钟）后另一台可回收并派发。                                          |
| 持有者正常退出              | `dispose()` 释放自己持有的行（清 owner / 心跳），下一次启动立即可认领，不等租约。                |
| 旧库（无心跳列值）          | 回收判据回退 `claimed_at`，与迁移前同义。                                                        |

### 云机循环

- 启动：`createLocalServices` 装配 → `ensureReady()` 建表/迁移 → off-peak 恢复跳过 →
  首轮 tick → 20 秒轮询。重复启动无副作用（循环自带幂等）。
- 停机：`disposeServiceResourcesAndWait` 之前调用运行时 `dispose()`：停轮询、释放在途认领、停终态订阅。
  repo 归 agent service 所有（运行时装配时经 `onAutomationRepoReady` 复用同一实例），这里**不关闭**共享 repo，
  由服务资源释放链路统一关闭，避免二次 close 与「先关库后派发」的窗口。
- 派发失败：`transient` 退避（30s 起、15 分钟上限、5 次），`permanent` 直接终态并停用，
  与桌面一致。云机 executor 的失败分类依据错误语义：配置/凭据/模型不可用为 `permanent`，
  目标会话或服务暂不可用为 `transient`。

### 立即运行（manual）

- 云机上 `onAutomationManualRunRequested` 注入共享派发函数：claim → 派发 → `markManualRunDispatched`
  → 终态时释放 claim。桌面路径不变。
- manual run 不写 goal、不推进 cron 节奏（与现状一致）。

### 界面

- 远端 tab：列表 = 云机行 ∪ 本机旧行（后者标注「仍由本机执行」，保存后迁到云机）。
- 「全部项目」：所有来源合并。
- 远端未连接：该来源不出现行，给一行提示；新建/编辑/立即运行只对可用来源生效。
- 行操作（编辑/启停/立即运行/删除/查看记录）按行的来源打对应服务；来源不可用时禁用并说明原因。

## 所有权与不变式

- **一行只属于一个环境**（`workspaceIdentity` 指向的环境），只有该环境的循环点火。
  跨库不做双向同步、不做 runId 级去重。
- **认领租约是唯一互斥手段**：不靠「应该只有一个」，不靠时间窗口推断持有者。
- **`AutomationRepo` 是唯一状态所有者**，循环与派发器只调方法，不直接写 SQL。
- **派发实现单源**：桌面与云机调用同一个 `dispatchAutomationRun`，参数整形不得出现第二份。
- **`standalone-server` 是云机循环的唯一判据**；桌面侧循环仍由 scheduler utility process 装配，
  两者不会在同一进程内同时存在。
- 协议面不变：automation CRUD/list 的既有方法已能跨连接调用，本 spec 不改协议字段。

## 失败语义

| 情形                                  | 语义                                                                             |
| ------------------------------------- | -------------------------------------------------------------------------------- |
| 云机循环启动失败（库不可用等）        | 记 error，不阻塞 Core ready；下一次 tick 重试，不把整个服务拖死。                |
| 派发时目标会话/服务暂不可用           | `transient`：退避重试，不静默成功。                                              |
| 目标模型/凭据配置不可用               | `permanent`：终态失败并停用，避免无限重试消耗。                                  |
| 远端来源离线                          | 该来源的行不可读不可写；界面提示，其他来源不受影响。                             |
| 单行切换（本机旧行 → 云机）云机写失败 | 保留本机旧行（先写后删），报错给用户，不产生两处各一份的半成品。                 |
| 切换成功后删除本机行失败              | 记 warn 并保留云机行（事实已迁）；下次列表会同时出现两行，用户可手工删除本机行。 |

## 迁移边界

- 迁移 `0011_automation_claim_lease` 只 `ADD COLUMN`，幂等；旧库首次打开即补齐，无数据搬迁。
- 存量 automation 行不搬迁、不改写；`location_kind` 的推导只影响新写入行与读取时的展示。
- `packages/desktop/src/host/` 下 `automationModelSelection.ts` / `cronRunLifecycle.ts` /
  `cronBotDelivery.ts` 的共享语义搬进 services 后删除原文件，不保留重复实现。
- P1 spec 里「跨环境互斥属于 P2，不在本 spec」一句由本 spec 承接。
