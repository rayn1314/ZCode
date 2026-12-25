# 跨会话统筹（session-coordination）

一个 Host 进程内的协调域：程序过滤并聚合组员事件，通过知会卡（`coord_inbox`）与 queue 处置请求（`coord_requests`）双通道报告组长；组长是以 `Coord*` 按钮代行有限人类授权的专责会话。领域全部 SQL 由 `CoordinationRepo` 单一写者落在 `tasks-index.sqlite` 的 9 张 `coord_*` 表，业务写与批次发送都在 `BEGIN IMMEDIATE` 事务内完成。

不变量：

- 知会绝不调用 sendText/prompt，只在组长自然活动或强制刷新时经 internal 钩子注入；处置请求只用 v4 `sendText` 的 `requestedDelivery: "queue"`，固定 `clientId: "session-coordination"`，`command_id` 与 `batch_message_text` 先落库后发，重发逐字节不变，只认 `accepted`/`duplicate`；`first_dispatched_at` 用 COALESCE 只写一次。
- `target='human'` 行由人类升级通道独占：落库即 `delivery_status='sent'`、`first_dispatched_at=NULL`，绝不进入 DeliveryEngine 批次或提醒/升级查询。宿主 `IBotsService` 目前没有主动发送自由文本的能力、`coord_groups` 也无 Bot 会话目标列，故 `notifyHuman` 钩子预留未接线；P1 实际通知路径是 `coord_requests` 持久化 + `setTaskUnread` 红点，推送/置未读失败不回滚已落库行。
- 未回执提醒与升级只看持久化 `first_dispatched_at` 时钟，不看组长 `phase`；提醒只发一轮且按落库快照重试；`deferred` 2 小时硬到期回 `open` 恢复投递/提醒资格。
- 所有后台主动写与对外发送必须先确认持有该组执行租约；同步工具与人类 RPC 用 `BEGIN IMMEDIATE` + 实时 leader/配额校验，不依赖组租约。
- `/ws` 只暴露人类管理 RPC `ISessionCoordinationService`；反向协议 `coordinationProtocol` 只挂在 app-server stdio 的 `client.onRequest`，绝不在 `/ws` 注册。工具 action 与桥 action 都在 DB 实时校验全局开关、组启用与当前 `leader_session_id`。
- 向组员发送统一经 `sendToMemberWithQuota`：事务预扣配额/冷却（失败不回退）→ 非 running 先水化 → sendText；同一逻辑发送的传输重试复用同一 `commandId`/payload，最多 3 次尝试；非接纳 ACK 不重试。
- 监控用 `subscriberScope: "session-coordination"`、`runtimePolicy: "existing-only"`；帧 ownership 过滤先于组装，ACK 前 staging 有界，首帧快照静默基线，缺口/故障先 `resyncSessionsIndexV4`，runtime `unavailable` 不清远端订阅、`available` 换代重订。
- 组长工具护栏默认 fail-closed：零 `Bash`、非白名单工具一律拒；只读文件仅限本组登记根且排除凭证与 `.git`；身份三态只由成功 `bridgeResolve` 改写，身份未知时抛错交 `failClosed` deny。
