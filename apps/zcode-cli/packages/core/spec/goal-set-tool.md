# GoalSet：经用户授权的会话目标变更工具

## 背景与问题

长期以来 goal（会话目标）是纯用户控制面：设定/替换/暂停/恢复/清除都经 `/goal` 命令与任务面板，模型侧只有已定义但未注册的 `GoalRead`，模型不能改目标。设计约束（`apps/zcode-cli/docs/design/v2/tool/00-tool-change-chain.md` 的 Session-state tool 段）明确禁止注册模型可见的 `GoalCreate` / `GoalUpdate` / `Target*`，理由是确保模型不能自己宣布目标完成、完成必须由 runtime 的 verifier 闸门裁决。

用户要求补上「代理自己改 goal」的能力，但前提是**每次变更都要用户明确授权**。这正好用既有的工具审批机制（executor 的 `permission-flow` + `needsApproval`）承载：模型只能**提议**一次目标变更，用户点头才写入。本 spec 定义这个能力的边界，并保留原有的 verifier 完成闸门。

## 设计决策

1. **一个工具，四种动作。** `GoalSet` 的 `action` 取 `set | pause | resume | clear`：
   - `set`：新建或替换目标，带 `objective`，可带 `tokenBudget`、`endAtMs`；重复 set 即替换（与 `/goal replace` 同语义，新 `targetID` 由 store 决定）。
   - `pause`：active/budget_limited → paused。
   - `resume`：paused → active，可带 `endAtMs` 重设截止时间。
   - `clear`：清除目标。
2. **模型永远不能写 `complete`。** `action` 的值域里没有完成；`status` 不是工具入参。`complete` 只由 completion verifier 写入，`deadline_reached`/`budget_limited` 只由 runtime 结算。审批通过也不改变这条——用户授权的是「改目标」，不是「宣布完成」。
3. **单一写入所有者仍是 `SessionStorePort`。** handler 复用 `setTarget` / `updateTargetStatus` / `clearTarget`，不另造写入路径；与 `/goal` 命令路径共用同一 store 契约与 `targetID` 防陈旧机制。
4. **权限与审批：** `needsApproval: true`，`sideEffectScope: "session"`，`riskLevel: "medium"`，permission `target.write`，`denyPriority: "beforeAsk"`。不设 `alwaysAllowPatternSources`——目标变更不适用「按路径记住允许」。
5. **模型可见性：** 注册进 `builtInTools`，但在 `plan mode` 不可用（不放行 `allowedInPlanMode`）；子代理会话是否可见由注册层的 `allowedTools`/`disallowedTools` 既有门控决定，handler 本身不另造门。
6. **不改续跑语义。** 工具只写权威状态 + 发 `TargetChanged(source: "tool")` 事件；续跑仍由 turn 结束后的 post-command loop 依据 `continueActiveTargetAfterTurn` 统一触发，工具不自己起续跑。

## 行为

- 审批被拒：`permission-flow` 在 handler 之前拦下，store 无写入、无事件。
- 审批通过：handler 按 `action` 调用对应 store 写 API；以写 API 返回的最新 goal 作为 `target`，通过 `context.emitEvent` 发一条 `SessionEventType.TargetChanged`，`payload.action` 与 `payload.source: "tool"`、`payload.target` 为写入后的目标、`payload.previousTarget` 为写入前目标。工具返回 `{ goal }`，供模型确认结果。
- 目标不存在时的动作：`pause`/`resume`/`clear` 在 store 返回 `null`/`false` 时按 noop 处理，返回 `{ goal: null }` 且**不发** `TargetChanged` 事件（与 `resumeGoal` 的既有 noop 语义一致）。
- `set` 失败（如 objective 超长/为空）：schema 在 handler 之前拒绝，返回可恢复的参数错误，store 无写入。
- 写入与事件顺序：`await store.write` → 读回 → `emitEvent`。事件失败不回滚 store（权威状态已落库），记日志后仍返回写入结果；下一次状态变更会带上最新目标。

## 所有权与不变式

- 状态的唯一所有者是 `sessionStore`，由 runtime 持有；工具、`/goal` 命令、verifier、deadline 结算都是向它发命令，不各存副本。
- 不变量 A：任何路径都不能写入 `status: complete`，除 completion verifier。
- 不变量 B：每次模型发起的目标变更都经过一次用户审批（由 `needsApproval` + permission 保证），不存在免审批的模型写入通道。
- 不变量 C：`TargetChanged` 事件的 `source` 必须诚实标记 `"tool"`，让 UI 与投影能区分用户命令与代理提议。

## 失败语义

- store 未装配：`ConfigurationError`（与 `GoalRead` 同款断言），不可恢复。
- store 写入抛错：包装成可恢复的 core error 交给 executor 统一处理，不发事件。
- 事件构造需要 `sessionId` / `traceId` / `sequenceNumber`；其中 `id` 用 `crypto.randomUUID()`、`timestamp: new Date()`、`sequenceNumber: 0`，与 `createToolModelStatusSink` 同款构造。

## 迁移边界

- 这是新增能力，不改既有 `/goal`、verifier、deadline、UI 面板的行为。
- `GoalRead` 继续只定义不注册（模型读取目标状态仍靠续跑/恢复时注入的 system-reminder）。
- 历史设计文档的「不得注册模型可见状态变更工具」条款改为「可以注册经审批的 goal 变更工具，但模型不能写 complete」，见该文档原位。
