# CLI 协调桥启动装配（cli-coordination-bootstrap）

在 CLI App 协议启动边界把可信 `requestClient` 与根会话绑定成 `CoordinationClientPort`，供 `cli-coordination-tools` 的 15 个 `Coord*` 工具与组长钩子使用。`coordinationForRuntime` 决定注入与否；`createAppCoordinationBridge` 把 15 个控制 action 与 5 个桥 action 映射到反向 RPC，同一实例挂到会话 record，供 `CommandInbox` 准入与队列提升复核复用。

单一真源与不变量：

- 每个 action 的 `method` / `params` / `result` 唯一来自 `@zcode/shared` 的 `coordinationProtocol`，全部经 Zod parse 后使用；成功响应统一解包 `ok`，失败抛错，不伪造结果。
- 绑定字段 `callerSessionId` 固定取启动 `sessionId`；工具调用的 `callId` 取 `trusted.toolCallId`，桥调用取 `bridge:<crypto.randomUUID()>`。`callTool` 强校验 `trusted.caller !== "client"`、`rootSession` 的 sessionId / workspacePath / `workspaceIdentity` / sourceServerId 与启动绑定一致且 `toolCallId` 存在，并透传 `AbortSignal`。
- 子代理（`runtimeScope === "subagent"`）永不注入；`taskType` 仅 `undefined` / `interactive` / `fork` / `workflow_parent` 可注入。注入不依赖 `appControlEnabled` 或 spawn env，身份由 Host 动态判定。
- `leaderMemory`（`unknown` / `leader` / `nonLeader`）与 `stateCache` 只由成功的 `bridgeResolve` 原地更新；`resolve` 有 2s 缓存、单飞与序号防乱序回写，失败不改写身份三态。超时按动作区分：resolve/drain/delegationCheck 3s、restore 1.5s、control 30s。
- `stateCache.advisoryOnly` 仅在「已启用且是组长且响应 `advisoryOnly === true`」时为 true；换回 delegated、换班、关组或非组长响应都会复位为 false，避免旧模式残留影响工具可见性与护栏。
- `stateCache.delegationGuard` / `stateCache.paused` 随每次成功 `bridgeResolve` 整体改写（旧 Host 缺字段按 false 复位）；`bridge.checkDelegation` 调 `sessionCoord/bridgeDelegationCheck`，仅在 `delegationGuard === true` 时由 CLI 准入/队列提升复核调用，Host 为唯一权威。
- C 阶段执行能力随每次成功 `bridgeResolve` 整体改写：`executionAvailable` / `isolationKind` / `leaderWorkspacePath` / `leaderWorkspaceRealPath` / `checkConfigReady` / `workOrderAvailable` 只取「已启用且为组长」响应的 `execution`，旧 Host 缺字段或换班/关组一律复位为不可用；`leaderWorkspacePath` 经 realpath 后同时写入 `stateCache.leaderWorkspaceRealPath` 与 `leaderMemory.leaderWorkspaceRealPath`（解析失败则不可用）。`memberExecution` 采用 fail-closed：初始值与每次成功 `bridgeResolve` 的缺省值都是 `read_only`，只有响应明确返回 `isolated` 才写 `isolated`；非成员、旧 Host 缺字段、响应异常或首次 resolve 失败均保持 `read_only`；**resolve 快照过期（超过 2s TTL）或本轮 resolve 失败时立即回落 `read_only` 并丢弃旧缓存快照（仅当没有更新的成功解析时），下一次成功解析再恢复 `isolated`**。成员只读边界由工具执行入口按「非 `isolated` 即只读」判定，且只作用于非组长身份（`isLeader !== true`），组长经协调来源收到章程/目标/成员知会不会被误判为只读成员委派。`control` 新增 `requestWorkOrder` / `getWorkOrder` 与 D 阶段 `getIntegration` / `resolveIntegrationConflict`，与其余方法共用同一 `callTool` 校验与超时路径。

依赖方向：

- 只允许依赖 `shared`、`coordination-protocol`、`zcode-cli`（`../zcode-protocol/server-types.js`）与 `cli-coordination-tools` 的契约；禁止导入 `packages/services`、Host DB 或 runtime 实现，不在 CLI 侧建队列、账本或决定授权。
