# 子代理与工作流子代理会话的上下文水位实时刷新

涉及包：`apps/zcode-cli/packages/bootstrap`（本 spec 主责，v4 `ProductProjection` 与 `session-mapper.ts`）。
引用包：`apps/zcode-cli/packages/contracts`（共享主轮次判据、`EventReducer`）、`apps/zcode-cli/packages/core`（`turn-model-step.ts` 的 `ModelComplete` 源头字段）。

## 背景与问题

子会话详情面板底部的上下文圆环与悬浮数值（`ChatContextUsage`，形如 `4.5万/40万 (11.3%)`）读取的是**子会话自己的 v4 快照 `snapshot.usage.contextWindow.usedTokens / maxTokens`**。链路：

`SubagentSessionSidePane`（`packages/ui/src/app-shell/SubagentSessionSidePane.tsx:159`，`sessionId={tab.childSessionId}`、`shape="subagentChild"`）→ `SessionPane` → `ConversationComposer`（`snapshot.usage`）→ `V4ComposerToolbar`（`packages/ui/src/v4/composer/V4ComposerToolbar.tsx:1215` 组装 `taskUsage`）→ `ChatContextUsage`。

父会话消息流中的 Agent 工具行、子代理目录行、左栏子代理区块均无上下文窗口字段；工作流花名册的 `tokens` 与 `<task-notification>` 的 `<usage>` 是各 step 累加的累计花费口径，不是上下文窗口占用，不在本 spec 范围。

### 实测现象（2026-12-31，会话 `sess_78b5b8d6-cbb9-439c-9181-312743be58fc`）

该父会话于 12:10 / 12:15 / 12:17 连续派发三个 `coder` 子代理，模型 `commandcode/deepseek/deepseek-v4.1-flash`（窗口 `contextWindow = 400000`）。观测时三者表盘全部低于 5 万，而 `~/.zcode-rayn/cli/db/db.sqlite` 的 `model_usage` 表记录的真实输入早已大幅回升：

| 子代理                      | 压缩时刻（UTC） | 压缩后估算 `truePostCompactTokenCount`（界面冻结值） | 观测时最新真实 `input_tokens`     | 后续进展                                                  |
| --------------------------- | --------------- | ---------------------------------------------------- | --------------------------------- | --------------------------------------------------------- |
| 批次 2（`agent_928ae609…`） | 04:30:35        | 29,035                                               | 259,327（input+output = 260,113） | 压缩后持续刷新 `model_usage`                              |
| 批次 3（`agent_f1c69c1d…`） | 04:27:31        | 45,415                                               | 308,768（input+output = 311,123） | 压缩后持续刷新 `model_usage`                              |
| 批次 4（`agent_3e69bf10…`） | 04:26:43        | 45,541                                               | 366,065（input+output = 366,242） | 已二次触发 auto compact（`preCompactTokenCount` 367,117） |

三者同批出发、上下文同步涨至约 36.5～37.2 万后，在四分钟内先后触发自动压缩；压缩完成回调把估算 after 写入表盘，此后实时模型用量不再覆盖它，于是三个表盘同时定格在 3～5 万。

### 根因（三层断点）

代码把 `querySource === "main_turn"` 当作「本会话的主对话轮次」。但 `querySource` 表达的是**调用方类别**：子代理会话（`taskType = "subagent_child"`）自身的**主对话轮次步进**在 `querySourceForTask`（`core/src/runtime/methods/turn-model-step-usage.ts:55-60`）返回 `"subagent"`，工作流子代理（`workflow_child` / `nested_workflow_child`）返回 `"workflow_child"`。而真正的会话内旁支请求有各自独立的 `querySource`：压缩摘要 `"compact"`（`compact-active.ts`）、会话标题 `SESSION_TITLE_QUERY_SOURCE`、goal 摘要标题 `GOAL_SUMMARY_TITLE_QUERY_SOURCE`、goal 完成验证 `GOAL_COMPLETION_VERIFICATION_QUERY_SOURCE` 等。

因此子代理会话自己的主轮次被三层误判为旁支请求：

1. **事件源头缺字段**（`core/src/runtime/methods/turn-model-step.ts:778,793,801`）：`ModelComplete` 只在 `querySource === "main_turn"` 时附带 `contextWindow`、`contextUsageBreakdown` 与 `cacheHit`。子代理的 `ModelComplete` 虽有真实 `usage` 和 `querySource`，但不带分母与明细（历史上 `872ad960` 起即如此，后只单独放行了 `fileChanges`）。
2. **v4 实时投影整段丢弃**（`bootstrap/src/zcode-protocol-v4/product-projection.ts:6283,6348`）：`isMainTurn` 为 false 时 `if (!isMainTurn) return [...deltas, ...retryClearDeltas]`，跳过 `usage.contextWindow.usedTokens`、`maxTokens`、`cache`、`breakdown`（`:6350-6371`），连带跳过 `usage.cumulative`（`:6372-6377`）与 `turnHeader.outputTokens` 累加（`:6341`）。
3. **legacy `EventReducer` 同样拦截，导致冷恢复种子（seed）也是错的**（`contracts/src/events/event-reducer.ts:62-70` 的 `shouldModelCompleteUpdateContextUsed`）：子会话的 `SessionProjection.contextUsed` 平时不更新，只在 `applyCompactBoundary`（`event-reducer-helpers.ts:94`）被写成估算 `truePostCompactTokenCount`。随后：
   - `resolveSessionContextUsage`（`bootstrap/src/zcode-protocol/session-mapper.ts:631`）优先采用非零的 `projection.contextUsed`，短路掉持久化 assistant 消息的真实 token（`persistedContextUsage`）；
   - `getSessionUsageSeed`（`v4-bridge.ts:2249`）据此生成种子，经 `seedUsage`（`product-projection.ts:1061`，`usedTokens > 0` 守卫）写入 v4 表盘；
   - 冷恢复 hydration 合成的轮末 `ModelComplete` 带 `usage` 全 0（`transcript-hydration.ts:1841`），会把重放后的 `usedTokens` 洗成 0，再由 `seedUsage` 补入上述错误种子。

### 上游归因（非 fork 引入）

- `turn-model-step.ts` 三处 `main_turn` 条件、`event-reducer.ts` 的 `shouldModelCompleteUpdateContextUsed`、`querySourceForTask` 主体结构均出自 `872ad960`（`wuweiqi`，`feat: open source`，2026-09-21），该提交是官方 `origin/main`（`zai-org/ZCode`）的祖先；`git log 872ad960d..HEAD -L` 对这些行无 fork 修改记录。
- `ProductProjection.onModelComplete` 的 `isMainTurn` 水位门来自 `aac47556`（`wuweiqi`，`feat: update to v3.15.1`）及官方同步提交 `a60ba6a7`、`82a618d4`（`ZCode Source Sync Bot`），亦均在 `origin/main`。
- `taskType === "subagent_child"` 映射 `SUBAGENT_QUERY_SOURCE` 来自官方同步提交 `b95ebaffe`（v3.18.0 同步）。

结论：官方源仓原生缺陷，fork 未改动过这些门禁行。

## 设计决策

- **D1 不改 `querySource` 的产出值**。`querySourceForTask` 继续对 `subagent_child` 返回 `"subagent"`、对 `workflow_child` / `nested_workflow_child` 返回 `"workflow_child"`。`querySource` 同时写入 `model_usage.query_source`（`turn-model-step-usage.ts:46`）、用量账本与遥测归因，不能为了表盘放行而篡改记账来源。修改只发生在**消费端判据**。
- **D2 主轮次来源集合在 `contracts` 单源定义**。新增并公开导出：
  - `CONVERSATION_STEP_QUERY_SOURCES`：`ReadonlySet<string>`，值为 `{"main_turn", "subagent", "workflow_child"}`。
  - `isConversationStepQuerySource(querySource: string | undefined): boolean`：`querySource === undefined || CONVERSATION_STEP_QUERY_SOURCES.has(querySource)`。
  - `shouldModelCompleteUpdateContextUsage(payload: Pick<ModelCompletePayload, "querySource" | "stopReason">): boolean`：先过 `isConversationStepQuerySource`；当 `querySource === undefined` 时兼容旧事件要求 `stopReason !== "tool_internal"`（与原 `event-reducer.ts:62-70` 回退规则一致）。
  - 判据放在 `contracts/src/events/`（建议 `event-reducer-helpers.ts` 或独立 `context-usage-predicate.ts`），并从 `contracts` 公开入口导出，供 `core` 与 `bootstrap` 跨包引用。
  - `bootstrap/src/zcode-protocol-v4/conversation-telemetry-facts.ts:302` 的私有 `isStepUsageQuerySource` 内部改为调用 `isConversationStepQuerySource`（两者条件本就一致，收拢为同一事实源）。
- **D3 `turn-model-step.ts` 源头按主轮次谓词补齐字段**（`:778,781,793,801`）：
  - `contextWindow`（`executionContextWindow`）、`contextUsageBreakdown`（`result.contextUsageBreakdown`，`model.ts` 已构建，零额外计算）、`cacheHit`（`recordMainTurnCacheHitUsage`）三处的 `querySource === "main_turn"` 改为 `isConversationStepQuerySource(querySource)`。
  - `supportsTurnFileChanges`（原 `querySource === "main_turn" || querySource === "subagent"`）统一收敛为 `isConversationStepQuerySource(querySource)`。
  - `recordMainTurnCacheHitUsage` 的累计状态挂在各自 `AgentRuntime` 实例上，子代理 runtime 独立，不污染主会话缓存统计。修改处附中文注释说明「子代理会话主轮次 `querySource` 为 `subagent`，旧门把它当旁支过滤」。
- **D4 v4 `ProductProjection.onModelComplete` 拆分「主会话控制流」与「上下文水位归属」**（`product-projection.ts:6279-6384`）：
  - 保留 `isMainTurn` 原定义及其在 `:6288` 对 `outputContinuationTextRowId`、`guideDrainOpen` 的控制不变。
  - 新增局部变量 `updatesContextUsage = shouldModelCompleteUpdateContextUsage(payload)`。
  - `turnHeader.outputTokens` 累加条件（`:6341`）由 `isMainTurn` 改为 `updatesContextUsage`。
  - `:6348` 的提前 return 由 `if (!isMainTurn)` 改为 `if (!updatesContextUsage)`；其后 `contextWindow.usedTokens`、`maxTokens`、`cache`、`breakdown` 与 `cumulative` 逻辑保持与主会话完全同一份代码，不另起分支。
  - `onCompactLifecycle`（`:6498`）保持原样：压缩成功立即回落到 `tokensAfter` 是即时反馈，下一次主轮次 `ModelComplete` 到达即被实测覆盖。
- **D5 legacy `EventReducer` 同步换用共享谓词**（`event-reducer.ts:62-70`）：`shouldModelCompleteUpdateContextUsed` 改为调用 `shouldModelCompleteUpdateContextUsage(payload)`，并重写 `:229` 处「子代理不是当前主 session 可见上下文」的过时注释，说明本 reducer 只消费本 session 事件流，需排除的是会话内 sidecar（compact / title / goal 验证 / `tool_internal`）。此改动一次修好 runtime `this.eventReducer` 实时投影、冷恢复 `EventReducer().reduce(events)`、`resolveSessionContextUsage` 的 `projection.contextUsed`、`seedUsage` 种子与 `runtime.contextUsage`。
- **D6 冷恢复两处口径对齐**（`bootstrap/src/zcode-protocol/session-mapper.ts`）：
  - `latestContextUsageBreakdownFromEvents`（`:673`）的 `querySource !== undefined && querySource !== "main_turn"` 改为 `!isConversationStepQuerySource(querySource)`，使子代理冷恢复 `breakdown` 能找回并通过 `candidate.used === contextUsage.used` 对齐校验。
  - `contextUsedFromTokens`（`:801`）从「先取 `tokens.total`」改为与 `getModelUsageContextTokens`（`contracts/src/model/index.ts:657`）一致的优先级：`input + output > 0` 优先，`total` 仅兜底（直接复用或同公式实现，消除 seed 与第一跳实测值的口径跳变）。
- **D7 明确不改的位置**：
  - 旧 task 桥两处 `shouldUseModelUsageForContext`（`packages/services/src/zcode-agent/zcodeTaskServiceAdapter.ts:6184`、`packages/ui/src/lib/zcodeSessionProjection.ts:3244`）：它们按 `taskId` 消费 payload、无 `event.sessionId` 二次校验，放宽有跨任务污染风险；且 `ChatContextUsage` 不走这条 props 链。改好 D5 后其 `projection.contextUsed` 兜底分支自然正确。
  - `context-refresh.ts:154,204`（回复语言 / output style 主线程宣告）、`turn-loop.ts:385,453`（静默提醒 / totalTokens 提醒策略）、`prompt-snapshot.ts:28`、`generationPump.ts:25`（扩展生成速度只统计主轮）、`product-projection.ts:3421`（高速卡计时）：各有独立产品语义，不在本次范围。
  - 分母回落父 record 的分支（`v4-bridge.ts` `resolveConversationBackingRecord` 在 `context.sessions` 查不到子会话 record 时借父 record 算静态窗口）：不改 record 归属结构；D3+D4 生效后每次模型响应会用真实 `executionContextWindow` 校准 `maxTokens`。

## 行为

| 事件（均已通过 `event.sessionId` 属于本 session 校验）                                                             | `usedTokens` / `contextUsed`                                      | `maxTokens`                                      | `breakdown` / `cache`                      | `cumulative` / `turnHeader.outputTokens` |
| ------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------- | ------------------------------------------------ | ------------------------------------------ | ---------------------------------------- |
| 本会话主轮次 `ModelComplete`（`querySource` 为 `main_turn` / `subagent` / `workflow_child`）                       | 更新为 `getModelUsageContextTokens(usage)`（`input+output`）      | 更新为 `payload.contextWindow ?? 现有 maxTokens` | 事件携带有效值时更新                       | 累加                                     |
| 无 `querySource` 且 `stopReason !== "tool_internal"` 的历史 `ModelComplete`                                        | 同上                                                              | 同上                                             | 同上                                       | 同上                                     |
| 会话内 sidecar `ModelComplete`（`compact`、`session_title`、`target_completion_verification`、`tool_internal` 等） | 不变                                                              | 不变                                             | 不变                                       | 不累加（goal 验证文本走其专属分支）      |
| compact 成功（`onCompactLifecycle` / compact boundary）                                                            | 立即变为估算 `tokensAfter`，直至下一跳主轮次 `ModelComplete` 覆盖 | 不变                                             | 重建对象时不带旧 `breakdown`，等下一跳填回 | 不变                                     |
| `ModelSelected`（窗口字段非 `undefined`）                                                                          | 保留当前 `usedTokens`                                             | 立即更新分母                                     | 保留                                       | 不变                                     |

冷恢复 hydration 顺序保持现状：合成轮末 `ModelComplete`（`querySource: "main_turn"`、`usage` 全 0）把 `usedTokens` 归零 → `seedUsage` 在 `usedTokens === 0` 时写入种子（种子已因 D5 成为真实水位）→ 随后 live 增量事件按到达顺序继续用实测值覆盖。

## 所有权与不变式

- **状态唯一所有者**：每个 session 的上下文水位只归该 session 自己的 `ProductProjection.contextWindowState`（v4 实时与重放）及其 runtime 的 `EventReducer` `SessionProjection.contextUsed`（legacy 投影与 seed 来源）。父会话投影不持有、不存储子代理的上下文窗口占用字段。
- **I1 父子 sessionId 硬隔离**：隔离由事件路由层承担，而不是 `ProductProjection` 入口（`applyEvent` / `applyEventInternal` 是纯 reducer，不按 `event.sessionId` 过滤；`product-projection.ts:1559` 的 sessionId 判断只存在于 `onFileChanges` 内部）。父会话路由层（`zcode-protocol/server-operations.ts:3843-3853`）对 `String(event.sessionId) !== record.app.sessionId` 的原始子会话事件改投 `ingestDetachedLiveSession(String(event.sessionId), event, record.app.sessionId)` 并立即 `return`；父会话只接收 `sessionId === record.app.sessionId` 的 `SubagentSpawned/Message/Stopped` 等镜像事件。`v4Gateway` 的 `ingest` / `ingestDetachedLiveSession` 按传入的 `sessionId` 选择 publisher（子会话 topic 与父会话 topic 各自独立）。任何修改不得绕过路由层把子代理原始 `ModelComplete` 塞进父会话 topic。
- **I2 主轮次来源判据唯一**：全链路只能引用 `contracts` 的 `isConversationStepQuerySource` / `shouldModelCompleteUpdateContextUsage`，禁止在消费点再次手写 `querySource === "main_turn"` 字面量比较来决定上下文水位。
- **I3 compact 估算水位仅为瞬态**：compact 完成写入的估算 `tokensAfter` 在投影内不允许长期残留；只要有后续主轮次模型调用完成，必须被该次 provider 实测 `input + output` 覆盖（实时与冷恢复重放行为一致）。
- **I4 记账与水位解耦**：`querySource` 的产出值、`model_usage.query_source`、用量账本聚合口径保持不变；本改动只改变上下文水位的投影消费，不改变 token 计费与账本统计。

## 失败语义

- 事件 `usage` 缺失或折算后上下文 token 为 0 时，`getModelUsageContextTokens` 返回 `undefined` 或非正值；live 路径维持与主会话一致的现有 `?? 0` 处理（真实 provider 完成的非空响应恒有 `inputTokens > 0`）。冷恢复 hydration 合成全 0 事件后由 `seedUsage` 补真实值；若种子也为空（例如尚无已完成 assistant 消息），`usedTokens` 保持 0，UI `getRenderableTaskUsage`（`contextUsage.tsx`）因 `used <= 0` 不渲染圆环，不显示误导性的 `0%`。
- 分母未知时（`payload.contextWindow` 与现有 `maxTokens` 均缺失/为 null），`contextWindow` 写为 `null`，不伪造默认 20 万窗口（沿用 `product-projection.ts` 既有注释原则）。
- 未升级的旧远端 server 仍按旧行为投影（子会话表盘冻结在 compact 估算或 seed 值），新客户端接收到的快照 schema 完全兼容，不抛协议错误、不阻塞子代理执行。

## 迁移边界

- **无协议 schema 变更**：`contextWindow`、`contextUsageBreakdown`、`cacheHit` 本来就是 `ModelCompletePayload` 的可选字段（`contracts/src/events/session.events.ts`），本改动只是让子代理主轮次事件开始填充既有可选字段；协议面指纹（命令与方法名）不变。
- **无持久化与数据库迁移**：不改 `message`、`part`、`model_usage` 表结构或历史数据；历史冻结表盘不是脏数据，而是投影计算结果，重放新代码即得到正确值。
- **生效条件**：改动全部位于 Agent CLI 侧（`contracts` / `core` / `bootstrap`）。桌面本地会话必须重建 CLI dist（`build-desktop-agent-cli.mjs`）并重启宿主进程；未重启前，正在运行的旧子代理 runtime 仍按旧逻辑冻结表盘，直至进程重启接管。
- **存量会话恢复**：宿主升级重启后，运行中的子代理在下一跳模型响应完成时刷新为真实水位；重新打开/订阅子会话面板时，冷恢复种子立即给出正确水位（无需用户手动 `/compact` 或重开新会话）。

## 验收

### 自动化测试（原地扩充已有测试文件，不新增测试文件摊）

- **A1 子代理/工作流子代理主轮次实时刷新**：分别以 `querySource` 为 `"subagent"`、`"workflow_child"` 发送 `ModelComplete`（`input=20000, output=1000`，`contextWindow=400000`，带 `contextUsageBreakdown`），断言 v4 `ProductProjection` 的 `usage.contextWindow.usedTokens = 21000`、`maxTokens = 400000`、`breakdown` 写入、`cumulative` 与 `turnHeader.outputTokens` 累加，legacy `EventReducer` 的 `contextUsed = 21000`。
- **A2 sidecar 不污染**：在上述之后发送 `querySource` 分别为 `"compact"`（`input=200000`）、`"session_title"`、`"target_completion_verification"` 及（无 `querySource` 的）`"tool_internal"` `ModelComplete`，断言 `usedTokens` / `contextUsed` 保持 `21000`。
- **A3 compact 瞬态后下一跳自愈（本事故回归用例）**：序列为主轮次 `ModelComplete`（21k）→ compact boundary / 生命周期成功（`truePostCompactTokenCount=4500`）→ 主轮次 `ModelComplete`（`input=120000, output=500`）。断言压缩后短暂为 `4500`，随后立即变为 `120500`；对该序列重放 `EventReducer().reduce` 与 `resolveSessionContextUsage` / `getSessionUsageSeed` 同样得到 `120500`。
- **A4 父子隔离不回归**：在 gateway 层（`v4-gateway.test.ts`）父会话经 `gateway.ingest` 收到 `main_turn` 的 `ModelComplete`（30.5k）后，子会话 `querySource: "subagent"` 的 `ModelComplete`（92k）经 `gateway.ingestDetachedLiveSession` 投喂；订阅 `conversation/session-1` 与 `conversation/child-session` 两个 topic 分别断言 `usedTokens` 为 `30500` 与 `92000`。
- **A5 源头字段完整与冷恢复口径**：构造 `taskType = "subagent_child"` 的 model step 完成事件，断言其 `ModelComplete` 携带 `contextWindow` 与 `contextUsageBreakdown`；构造持久化 `tokens`（`input`、`output`、`total` 不等）断言 `contextUsedFromTokens` 结果与 live `getModelUsageContextTokens` 一致。

### 门禁与运行时验收

- spec 先行（本文件）；代码改动处附中文原因注释。
- 门禁：CLI 子树执行 `pnpm typecheck:cli`；定向单测经目标包测试入口或根 `.bin/turbo` 直调并带 `--concurrency=1`（避免 turbo 并发与缓存假象）。若改动触及根 workspace 覆盖文件，补跑 `pnpm typecheck` 与 `pnpm lint` 并如实报告。
- 运行时实测（桌面 `desktop-continuous` 与手机远控/重连 `web-remote-replayable` 各验一次）：
  1. 重建 CLI dist 并重启桌面宿主后，并发派发 3 个长任务子代理；子会话面板悬浮层 `usedTokens`（或调试属性 `data-usage-used` / `data-usage-max`）随每次模型响应增长，与 `model_usage` 最新完成行的 `input_tokens + output_tokens` 一致，`maxTokens` 等于子代理实际执行模型窗口。
  2. 子代理触发 auto compact 后，表盘先短暂回落到估算值，下一次模型响应返回后立即跳回真实 `input + output`（不再长期停留在 5 万以下）。
  3. 子代理运行中途关闭再打开其子会话详情页，冷恢复显示的水位与最后一次非零 assistant 实测一致；压缩后未跑新请求时重开也不高于合理估算偏差、跑过请求后必为实测值。
