# 圆桌工作台 A 阶段｜看清现场，人工介入（实施规格）

> 本文件是 [跨会话统筹蓝图](./session-coordination-roundtable.md) 第 6 节 A 阶段的可执行契约。
> 主责 `packages/services/src/session-coordination`；涉及 `shared`、`client`、`ui`、`desktop`、`web`、`apps/zcode-cli`。
> 行为只覆盖 A 阶段（RT01–RT05）：多选已有会话开桌、统筹对话、集中审批、预览与直接回复、查看真实变更、移出、结束观察。自动调度、接管、批次进度在 A 阶段一律隐藏/关闭。
>
> **B 阶段已落地，见 [B 阶段规格](./session-coordination-roundtable-b.md)**：新桌默认 `delegated`（存量 `advisory` 组不扩权），新增自主建员、委派/依赖、暂停/停止/接管/交还与撤权版本；本文中「新桌一律 advisory / 派发工具一律拒绝」仅保留为存量 `advisory` 组的约束。

## 1. 背景与问题

P1 协调域已有建组、知会、处置请求、配额与审计，但对照蓝图存在以下缺口，A 阶段必须补齐：

1. **开关与后台**：`createGroup` 在总开关关闭时仍创建并返回 warning；后台循环只在 `standalone-server` 启动，桌面 Window Host 未按开关运行；UI 没有能力查询入口。
2. **角色初始化**：章程只发一次、失败只记 warn、绑定已有统筹时不发章程；没有就绪状态与重试；没有操作编号幂等与结果查询，超时重试会重复建人。
3. **归属校验**：`assertSessionInWorkspace` 只查未归档/未删除/首轮索引，未区分根会话、自动化、他桌调度与组长冲突，也没有逐项原因。
4. **无事件等待**：`runtime` 只在摘要变化或重试态时分类，成员进入权限/提问等待后再无新事件时，`permissionWaitMs` / `userInputWaitMs` 到期不会升级人类。
5. **多窗口串写**：`handleSummaryChange` 不校验组租约，非持租窗口也会更新成员观察记录并写业务行。
6. **无约束派发**：P1 的 `CoordSendMember` / `CoordRetryMember` / 投递引擎可以自动向成员发文本，A 阶段没有委派授权模型，必须对新桌关闭且不能从旧入口绕过。
7. **状态投影与 UI**：没有面向 UI 的组快照、待处理交互、文件变更投影，也没有圆桌工作台界面。

## 2. 设计决策

- **一个契约面**：人类与 UI 只经 `ISessionCoordinationService`（`contract.ts`）；模型只经 `sessionCoord/*` 反向 RPC。UI 不直连 Repo。
- **安全默认**：组默认 `mode = "advisory"`（仅提供建议）。`delegated` 仅留给后续阶段与既有 P1 测试显式声明。
- **状态唯一所有者**：`coord_groups` / `coord_operations` 由 `CoordinationRepo` 在 `tasks-index.sqlite` 的 `BEGIN IMMEDIATE` 事务内写；组租约决定唯一推进者。
- **章程就绪判据**：`sendConversationCommandV4` 返回 `accepted`/`duplicate` 视为角色命令已接纳 → `leaderState = "ready"`；其余（拒绝、异常、无 agent 端口）→ `not_ready`，保留原因，可调用 `retryLeaderInit` 重试，不重复建人。
- **操作幂等**：所有可重试写操作接受可选 `operationId`，按 `request_hash` 判重：同哈希返回已存结果，不同哈希返回 `conflict`；`getOperation` 可查结果。
- **权限取交集**：A 阶段只开放只读工具 + `CoordAckRequest` + `CoordEscalateHuman`；`CoordSendMember` / `CoordRetryMember` / `CoordUpdateMember` 对 advisory 组返回 `forbidden`，投递引擎 `sendToMemberWithQuota` 同样拒绝，杜绝旧入口绕过。
- **不改 0012**：新增迁移 `0013_session_coordination_roundtable_a` 追加列与 `coord_operations` 表。

## 3. 行为

### 3.1 能力握手与开关

- `getCapabilities({})` → `{ protocolVersion: 1, coordinationEnabled, runtimeAvailable, advisoryOnly: true }`。
- `runtimeAvailable` 仅在当前 Host 的后台协调循环已启动时为 true（`standalone-server` 或桌面 `desktop-local` Window Host，且总开关开启）。
- `createGroup` 在 `coordinationEnabled=false` 时抛 `CoordinationError("disabled")`；`runtimeAvailable=false` 时抛 `unavailable`；两种情况都不创建组、不建会话、不写成员。
- 总开关关闭时，增长/改任类写入口同样被拒：`addMembers`、`retryLeaderInit`、`reassignLeader`、`upsertMember`、`updateGroup({ enabled: true })` 抛 `disabled`；结束、停用、改名、移出成员、删除（仅停用组）、关闭待办等清理动作不受限，只读投影保持可用。
- 连续点击创建：同 `operationId` 只产生一个组、一个统筹会话与一组操作记录。

### 3.2 建桌与角色初始化

- `createGroup` 新增输入：`operationId?`、`goal?`、`memberSessionIds?`。
- 返回 `{ group, leaderSessionId, leaderState, members, rejectedMembers, operationId? }`；组已存在时 `leaderSessionId` 以库内组记录为准，重试绝不新建第二个组长。
- 操作执行认领：`coord_operations` 的 pending 行带 `claim_owner` 与 `claim_expires_at`（租约 120s）。同一 `operationId` 同一时刻只允许一个执行者推进；认领未过期时并发重试抛 `conflict`（提示稍后按原编号查询结果），不创建任何记录；租约过期视为上次执行崩溃，允许接管；`failed` 可重开；`completed` 不可认领也不可被迟到回调覆盖；`attachOperationLeader` 校验认领人，失效认领不能改写绑定。
- 创建/绑定统筹后都发送章程；接纳即 `leaderState="ready"`，否则 `not_ready`。忙碌（`running`/`prewarming`）或已有待执行输入的会话不能改任统筹（`conflict`）。
- `retryLeaderInit({ groupId })` 重发章程并返回最新 `leaderState`；不新建会话。
- `endGroup` 后组转只读：`closeHumanRequest` 对 `ended` 组同样抛 `disabled`，历史与请求仍可查询。
- `addMembers({ groupId, sessionIds, operationId? })` 逐项校验并返回 `{ added, rejectedMembers }`；部分成功保留已加入项，不因个别失败回滚整批。
- `endGroup({ groupId, operationId? })`：`status="ended"`、`enabled=0`、`ended_at=now`，保留会话、文件与记录；不物理删除。结束后的组只读，不再被后台循环推进。

### 3.3 成员资格校验（逐项原因）

`code` 取值：`not_found`、`archived`、`deleted`、`no_first_turn`、`not_root_session`、`automation`、`workspace_mismatch`、`already_in_group`、`is_leader`。

- 必须属于本组 `workspacePath` + `workspaceIdentity`（异设备同路径视为 `workspace_mismatch`）。
- 必须在 `tasks-index.sqlite` 中未归档、未删除且有首轮索引（`cli_created_at IS NOT NULL`）。
- 排除自动化会话（`cronAutomationId` / `offPeakTaskId`）与子代理/附属会话（非普通根会话）。
- 排除组长自身与已被任意启用组登记为成员的会话（一个会话同时只接受一桌调度）。

### 3.4 无事件等待与多窗口

- `runtime.tickOnce` 对所有存在 pendingWait 的成员用持久时钟补评分类，不依赖新摘要事件；权限/提问等待到期产生对应人类升级单；计数归零后清理等待态。
- `handleSummaryChange` 只接受持组租约（或持租候选）窗口的写入；非持租窗口不改成员观察记录、不写业务行，避免双窗口互相覆盖。

### 3.5 状态投影

- `getRoundtableSnapshot({ groupId })` → `{ group, members, leader, humanRequests, pendingInteractions, advisoryOnly }`。
  - `leader` 来自会话摘要：`sessionId`、`state`、`missing`、`phase?`、`lastActivityAt?`、`lastAssistantPreview?`。
  - `pendingInteractions` 只列有待处理交互的成员：`sessionId`、`permissionCount`、`userInputCount`、`interactionId?`、`kind?`、`toolName?`、`phase?`、`lastOutcome?`、`lastActivityAt?`、`lastAssistantPreview?`、`pendingReason?`。
  - `humanRequests` 为 `target="human"`、`status="open"` 的请求。
- `getGroupFileChanges({ groupId })` → `{ worktrees: [{ worktreePath, shared, sessionIds, available, unavailableReason?, files: [{ path, status, added?, removed? }] }] }`。
  - 按实际工作树分组；等于组 `workspacePath` 的标 `shared: true`。
  - 非 Git 目录 `available:false, unavailableReason:"not_git"`；读取失败 `read_failed`；都不返回虚假的零变更。

### 3.6 UI 行为（A 阶段）

- 左栏当前项目会话列表上方「圆桌工作台」入口与新建按钮；可折叠；角标只数去重后仍需人处理的事项。
- 多选已有会话 → 「加入圆桌」：显示已选名称与数量，默认新建圆桌，也可选同项目已有桌；确认前说明「统筹可查看所选会话的工作记录并按授权分配任务」；取消不创建；逐项展示不可选原因。
- 中栏统筹对话：顶部桌名、状态（含「仅提供建议」）、详情开关、更多菜单（重命名、结束圆桌）；底部唯一输入框发给统筹。
- 右栏详情：先「等我处理」（human requests + 成员待处理交互，紧急优先、同级等待最久优先），再「成员」（名称、分支/工作树、当前动作与状态，阻塞者优先），再「文件变更」（按工作树分组，复用 Git 差异查看器）。
- 成员点击 → 只读预览（`SessionPane` `shape="observe"`，带「返回详情」）；预览 → 直接回复：切到真会话 `interactive`，标题与输入提示写明「发给 r23」，顶部常驻「回到统筹」。
- 隐藏：暂停/恢复调度、接管、批次进度。能力不满足时显示原因，不展示失效按钮。
- 错误与状态文案：不向用户暴露内部错误 code（已知 code 如 `project.remote-project-required` 翻译为当前语言，未知内部标识不拼接展示，仅保留可读错误原文）；成员状态按 i18n 映射（已完成/已中断/出错/进行中/准备中/草稿/等待中/空闲），不直接显示英文枚举。

## 4. 所有权与不变式

| 事实                                     | 唯一负责方                                                                          |
| ---------------------------------------- | ----------------------------------------------------------------------------------- |
| 组、成员、状态、模式、就绪、操作去重     | `CoordinationRepo`（`tasks-index.sqlite`）                                          |
| 后台推进权                               | 组租约 `exec_owner_token` + 心跳；一组同一时刻只有一个推进者                        |
| 已接纳输入 / 实际执行轮 / 原始审批与提问 | CLI `CommandInbox` 与原会话 owner；Host 只保存投影                                  |
| 文件与提交事实                           | Git 工作树；投影只读                                                                |
| 人类写入口                               | `ISessionCoordinationService`；模型写入口只走 `sessionCoord/*` 且复核 advisory 护栏 |

不变式：

- 关闭开关或缺失后台不产生任何组/会话/成员。
- advisory 组不能经任何入口向成员发文本。
- 结束组不物理删除，历史与请求仍可读且不可再写。
- 非持租窗口不写成员观察记录。
- 同一 `operationId` 同一时刻只有一个执行者；`completed` 结果不可被迟到/旧认领人的回调覆盖。

## 5. 失败语义

- `disabled`：总开关关闭；`unavailable`：后台未运行或 Host 缺能力；`conflict`：组长忙碌/已属他组/操作哈希不一致/成员已在他桌；`invalid_input`：参数或资格非法；`forbidden`：advisory 组调用派发工具。
- 章程投递失败：组保留为 `leaderState="not_ready"`，可重试；重试不新建会话。
- 部分成员不可加入：返回 `rejectedMembers`，成功项保留。
- Git 探测失败不抛错，投影标记 `available:false` 与原因。

## 6. 迁移边界

- 迁移 `0013_session_coordination_roundtable_a`：`coord_groups` 追加 `status`、`mode`、`leader_state`、`leader_state_reason`、`goal`、`ended_at`；新增 `coord_operations`（含 `claim_owner`、`claim_expires_at` 认领列）；组长唯一索引改为仅约束 `status='active'` 的组，结束组释放组长会话供复用。
- 存量组升级后 `mode` 默认 `advisory`（不自动扩大权限），`status` 默认 `active`，`leader_state` 默认 `not_ready`。
- 不修改 `0012` 冻结 SQL；`CoordinationRepo` 仍是唯一 SQL 写者。

## 7. 验收映射

- RT01：开关关闭/后台缺失不创建；章程被拒保持未就绪可重试；同操作编号重试无重复组/会话。
- RT02：异设备同路径、归档、无首轮索引、子代理、已被他桌调度逐项给出原因；合法目标建立关系。
- RT03：只读预览不写配置/不发言；直接回复只到所选会话；文件变更指向正确工作树；共用目录标共享。
- RT04：成员页面未打开也有待处理投影；过期交互不代答下一项。
- RT05：双窗口/重连注入旧摘要不串桌、不回退；非持租窗口只读；组租约单推进者。
