# 跨会话统筹反向协议（coordination-protocol）

定义 Host 与 CLI 之间跨会话统筹的反向 RPC 契约：封闭的 20 个 action（D 阶段 = 15 个模型工具 action + 5 个内部桥 action），CLI 侧调用端口类型，以及 Host 内部可注入的隔离执行端口与资源准入端口类型。本模块只有 schema 与类型，没有任何运行时实现或持久化。

单一真源与不变量：

- `coordinationProtocol` 是 20 个 action 的 method 名（`sessionCoord/<name>`）、params 与 result 严格 Zod schema 的唯一定义；`CoordinationAction` / `CoordinationToolAction` / `CoordinationBridgeAction` 均从它派生，桥 action 数量随阶段在 D 阶段增至 5 个（含 `bridgeRunLeaderCommand`），模型工具增至 15 个（含 `getIntegration` / `resolveIntegrationConflict`）。
- `callerSessionId` 与 `callId` 属于受信任绑定字段，由 CLI bootstrap 从启动上下文注入，`turnId` 可选；模型参数永远只进 `input`，不能选择调用者、来源或授权范围。
- 所有 result 统一为 `{ ok: true, result } | { ok: false, error: { code, message } }`；`CoordinationControlMethods` 只列 15 个模型工具方法，桥能力经 `CoordinationBridgeClient` 暴露，`CoordinationClientPort` 是二者的组合入口。
- `leaderMemory`（`unknown` / `leader` / `nonLeader`）引用不变，只由成功的 `bridgeResolve` 原地改字段；`stateCache` 只做工具可见性展示过滤，安全边界在 Host DB 事务。
- C 阶段投影与工具契约：`coordinationWorkOrderKindSchema`（`command|check|merge|land`）/ `coordinationWorkOrderStatusSchema` / `coordinationWorkOrderStepStatusSchema`、`coordinationWorkOrderStepPublicSchema`、`coordinationWorkOrderPublicSchema`、`coordinationExecutionStatusSchema` 是 Host 投影与 UI 的共同形状；`coordRequestWorkOrderInputSchema` 在 schema 层约束 `command` 必带 `argv`、`check` 只认 `checkId` 且不接受 `argv`、拒绝模型请求 `merge/land`，`cwd` 拒绝绝对路径与 `..` 越级。D 阶段集成契约：`coordinationIntegrationPublicSchema` 及输入/候选/落地投影、`coordGetIntegrationInputSchema` / `coordGetIntegrationResultSchema`、`coordResolveIntegrationConflictInputSchema` / `coordResolveIntegrationConflictResultSchema`。
- 端口类型（`CoordinationExecutionIsolationPort` / `CoordinationResourceAdmissionPort`）只定义 Host 装配可注入的内部边界，不走 RPC、不经 zod 序列化；`slot` 即 `coord_resources.resource_key`（`<pool>:<slotIndex>`），释放/续租必须带同一 `fencingToken`。D 阶段起组长 Bash 经 `bridgeRunLeaderCommand` 由 Host 调隔离端口执行（CLI 侧以 `leaderCommandViaHost` 握手，旧 Host 缺字段按 false 拒绝/隐藏）；隔离端口可选 `reconcile({ runToken })` 用于 `processTreeExited=false` 的事后复查，`runToken` 随 `run()` 结果返回。

依赖方向：

- 本模块属于 `shared` 的 contract 层，只允许依赖 shared 自身（`zod` 与同目录 `schemas.ts`）；禁止依赖 CLI、services、desktop 或任何 Host 运行时实现。
- Host 只在 app-server stdio 的 `client.onRequest` 挂载 `coordinationProtocol`，绝不注册进 `/ws`；订阅与发送标识统一使用 `COORDINATION_SUBSCRIBER_SCOPE` / `COORDINATION_CLIENT_ID` / `COORDINATION_COMMAND_PREFIX` / `COORDINATION_SEND_COMMAND_PREFIX`。
