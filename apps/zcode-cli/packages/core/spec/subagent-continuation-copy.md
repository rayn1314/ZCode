# 子代理协作语义进系统提示词与终态通知（继跑优先，不重开）

涉及包：`core`（本 spec 主责：Agent 工具描述、SendMessage 工具描述、Session guidance 段、
`formatLocalAgentTaskNotification`、前台失败交接与持久化寻址）、`bootstrap`（子代理目录查询按
lifecycle 恢复旧 tool part 身份；通知仍经既有队列入父会话）、`packages/ui`（不改：只读通知与目录投影）。

前置事实均来自当前源码，不是推测：

- 主代理的工具描述在 `core/src/tool/handlers/agent.ts`（`buildAgentProviderDescription`）与
  `core/src/tool/handlers/send-message.ts`（`SEND_MESSAGE_PROVIDER_DESCRIPTION`）；上下文段在
  `core/src/context/dynamic-sections.ts` 的 `buildSessionGuidanceSection`——那里有一段被注释掉的
  Agent 指导（`if (tools.has("Agent")) {…}`），是唯一本该承担「怎么用子代理」的位置，现在整段不输出。
- `SendMessage(to: "agent_*")` 的三态在 `core/src/subagent/runner.ts`：运行中且有 sink → steer
  进行中轮；运行中无 sink → 入队下一工具轮；**已终态 → `resumeTerminalAgentInBackground`
  以 `resumeFromStore: true` 复用同一 `agentId`、同一个子会话续跑**，工具回执原句是
  `Agent "x" was stopped (status); resumed it in the background with your message.`。
- 终态通知由 `formatLocalAgentTaskNotification` → `formatTaskNotification` 铸造，字段只有
  `task-id / tool-use-id / output-file / status / summary / result / error / usage`，形状是
  `<summary>Agent <type> task "<desc>" <status>. [error]</summary>` 加 `<usage>`。
  `<result>` 只在 completed 有值，failed 的正文是 provider 原错（`selectExecutionErrorMessage`）。

## 背景与问题

用户实测两个反模式，都指向同一件事：**系统层的表述让「续跑」不可见，于是「重开」成为默认动作**。

1. 一个子代理跑了 315 次工具调用、3000 万 token，做了工但最终消息丢了（空 result）。父代理
   没有选择给它发一句「继续」，而是**收窄范围重新派发**——已花的 token 与已产出的工作全部作废。
2. 三个子代理里两个成功、一个失败，父代理对失败者的第一反应是重跑，而不是先判断这个失败
   是不是可自愈的。

根因不在能力，而在三处表述缺口：

- **MVP 能力没写进任何给模型看的地方。**「终态子代理可以用同一 agentId 续跑」这件事只存在于
  `runner.ts` 的实现里，工具描述与系统提示词都没有一句人话把它讲成可执行决策。
- **终态通知是扁平的。** 通知只有 `status` 与一段 `summary`，没有任何分类字段。父代理读完
  只知道「失败了」，无法区分「它做到一半丢了结论」（续跑最划算）与「这条指令本身不可行」
  （重派也没用），于是统一按最贵的方案处理。
- **没有反重开的显式约束。** `buildSessionGuidanceSection` 的 Agent 指导整段被注释，等于把
  「不要重开一个重复子代理」这条不变式从提示词里删掉了；同时 revive 通知
  （`formatLocalAgentTaskRevivedNotification`：`status: running` + `do not dispatch a duplicate
agent`）只覆盖面板直发路径，SendMessage 续跑的工具回执里那句是唯一的防线。

后果不只是浪费 token：**重开会让同一份工作在同一会话里跑两遍**，两个子代理同时改同一批文件
时还会互相覆盖；而续跑天然带着已持久化的工具结果与上下文，成本低一个量级。

## 设计决策

- **D1 表述只在三个点收口，不新增「协作技能」文档层。** Agent 工具描述、SendMessage 工具描述、
  Session guidance 段。模型在这三处读到的口径必须一致，且都由同一批常量导出，避免第四份副本。
- **D1b 同一件事只讲一次；常驻表述有预算。** 这三处是每次请求常驻的，第一版把「终态可续跑、
  别重派」在四处各讲了一遍（Agent 5 条 / SendMessage 3 条 / guidance 3 条，合计约 850 tokens），
  注意力被稀释。收敛后的分工：
  - **Agent 描述**讲机制与取舍（2 条）；
  - **SendMessage 描述**讲续跑消息该怎么写（1 条）；
  - **Session guidance**只留一句指针（1 条）；
  - **失败分类与具体动作**只在失败回执的 `<next-steps>` 里出现——那是动作发生的那一刻，
    也是唯一知道 `reason` / `retryable` / `statusCode` 的地方。
    预算：三处常驻合计不超过约 350 tokens；单条失败指引不超过 240 字符。
- **D2 续跑语义写成可执行规则，而不是一段散文。** 判据是父代理手里已有的字段：
  `agentId` 与 `<next-steps>`。规则只有两条：「终态即可续跑，优先于重派」；
  「续跑消息要自带判断，不是空喊 continue」。
- **D3 空 result 是「丢了结论」，不是「没干活」。** 通知侧为 completed ∧ 空 result 增加一句
  明示（见 D5），父侧规则写明这种情形首选续跑。空 result 的真实成因是 `modelResponse` 为空
  （`turn-model-step.ts` 的 `state.modelResponse = result.text`，provider 截断时不置位），
  与看门狗超时、provider 失败是不同形态——但父代理不需要区分成因，处置动作相同：续跑。
- **D4 失败分类只用错误链上已有的事实，不新造 taxonomy。** 分类输入是
  `projectExecutionErrorPayload(error).attribution` 里的 `reason` / `retryable` / `statusCode`
  与错误链上的 `CoreErrorType`，输出只有五档，每档一句话动作：
  - `transient`（adapter 标 retryable，或 reason ∈ rate_limited / provider_overloaded /
    server_error / network_error / timeout / stream_idle_timeout / stale_connection /
    proxy_error / offpeak_queued，或 type ∈ model_rate_limited / model_timeout）：任务本身
    没失败，续跑；
  - `configuration`（auth_failed / provider_not_configured / invalid_request /
    context_exceeded / tls_error，或 type = model_context_exceeded）：续跑会撞同一堵墙，
    修配置或问用户，别重派；
  - `cancelled`（reason = cancelled，或 type ∈ turn_cancelled / tool_cancelled / cancelled）：
    是被停掉的，不是坏掉的；
  - `inactive`（看门狗写的 `ToolTimeout` + `context.idleMs` 标记）：跑着跑着十分钟没动静被切断，
    不是失败。文案里的时长用配置阈值 `timeoutMs`，与 `<error>` 那句「inactive for Nms」同源；
  - `unknown`：给条件式判据，不假装知道成因。

  `context_exceeded` 刻意归 `configuration` 而不是 `transient`：续跑会立刻再次超窗，
  正确动作是收窄范围，不是「再试一次」。

  **`inactive` 必须最先判定。** 看门狗构造的 CoreError 带 `retryable: true`（「允许再跑」
  的授权），不先拦下来，`retryable === true` 会把「十分钟没活动」说成
  `transient provider error — the provider request failed, not the agent's work`：
  动作对了，原因却是假的。这与 D8 同一条原则——只说运行时真正知道的事。

  **`retryable: false` 不展示。** `createCoreError` 把未指定的 `retryable` 默认成 `false`，
  那不是 adapter 的判断；文案只在 `retryable === true` 时写出来，否则就是假精确。

- **D4b 前台与后台两条失败路径必须同口径。** 前台 Agent 调用失败时抛 CoreError，工具结果
  只把根因 `message` 交给模型（`stringifyToolResultOutput` 的失败分支），`detail` 与
  `context` 都到不了模型面——**连 `agentId` 都没有**，父代理想续跑也无处可发。因此：
  runner 在前台 catch 里把 `classifySubagentFailure` + `formatSubagentFailureGuidance`
  的结果写进 CoreError 的 `context.modelGuidance`；`createErrorResult` 见到这个字段就把它
  追加到模型可见的 `modelContent`（只有显式设置才追加，其余工具逐字节不变）。这是通用能力，
  不在执行器里写子代理特判。

- **D4c 冷恢复的第三条路径同样必须带句柄。** 前两条路径（后台通知、前台失败回执）只覆盖
  「子代理在本进程内走到终态」；用户中断后重新打开会话时走的是第三条：`resumeFromStore` →
  `hydrateMessageHistoryFromSession` 把 pending/running 状态的 tool part 统一浇成
  `[Tool execution was interrupted before resume]`（`session-history-hydrator.ts`）。
  这句话没有 `agentId`、没有失败类型、没有任何下一步，**父代理手里只剩「重开」这一个选项**——
  而子代理的 `agentId` 就在同一份持久化数据里（`runtime/subagent_lifecycle` entry 的
  `agentId` / `childSessionId`），会话重新接管后 `SendMessage(agent_*)` 走
  `resumeTerminalAgentInBackground` 用同一子会话续跑。因此：hydration 的中断分支对
  Agent 派发工具必须把句柄写回模型面。

  与 D4b 的分工：D4b 是「失败现场知道分类」，这里**不知道**——中断没有 provider 错误链
  可读，`classifySubagentFailure` 拿不到事实。所以这里给的是句柄 + 条件式判据（D4 的
  `unknown` 档姿态），不编造失败类型。

- **D4d child 就绪后的启动失败必须交接。** `readyGate` 在 child `onSessionReady` 前失败时，
  先区分 child 是否已经真实落盘：尚未就绪的错误保留原始错误，不返回不可续跑的 agentId；已经
  就绪的非取消失败与就绪后的前台 catch 共用同一份交接构造，保留原 CoreError 的身份与 stack，
  并给出分类指引、部分报告与 usage。确认任务仍属本次 execution 且不是用户停止后，若尚未写过
  `SubagentSpawned`，补写 `SubagentSpawned` + `SubagentStopped(failed)`；失败结果返回前等待
  Spawned 写链完成，确保父模型立即 SendMessage 时地址已经可用。`SubagentSpawned` 自身写失败时
  不再补 stop。用户停止、owner close 与已属于另一 execution 的任务不伪造失败或交接；取消无论发生在
  Spawned 写入期间还是 child 就绪后的执行期间，都只补 `stopped`，不能写成 `failed`，不能构造失败
  交接，也不能与 stopTask 的终态重复。

- **D9b lifecycle 缺失时从孤儿 child session 重建寻址。** 旧版本可能在 child session 已落盘、但
  lifecycle entry 尚未写出时失败。`readPersistedSubagentTask` 在 entry 缺失时用确定性
  ``childSessionId = createSessionId(`subagent_${agentId}`)`` 读 session；只有
  `parentID === 当前父会话` 且 `taskType === "subagent_child"` 才接受，据 session 事实重建
  `lost` 终态快照。快照的 `agentType` / `description` / `background` 从 child 的
  `runtime/subagent_launch_spec` 恢复，并校验其中的 `agentId`；规格缺失、损坏或身份不匹配时
  返回 `undefined`，不得编造 `subagent` profile。存储读失败只 warn 并返回 `undefined`，不得猜
  跨会话身份。
- **D9c lifecycle 同时保留首次派发键与最新续跑键。** `parentToolCallId` 继续表示最近一次
  spawn/resume 的父工具调用，兼容既有读取方；新增不可变的 `initialParentToolCallId` 保存首次
  Agent 派发键。旧 entry 没有该字段时，读取侧以 `parentToolCallId` 回退，不能凭空补键。bootstrap
  冷恢复目录同时索引这两个键，SendMessage 续跑覆盖最新键后，原始 Agent part 仍能恢复真实身份。

- **D5 续跑的消息内容由父代理写，且必须包含判断。** 复用 `SendMessage(agent_*)`：
  终态走 `resumeTerminalAgentInBackground`，消息以 `coordinator` 身份 steer 进新轮的输入
  （`message-steering.ts` 的 guide 投递），子会话 `resumeFromStore` 恢复历史。因此父代理写的
  那句消息就是子代理续跑时看到的全部意图——必须说清「做到哪了、还差什么、别再做什么」，
  而不是「继续」。这一点必须在 SendMessage 描述里写成硬约束。
- **D6 反重开的不变式表述为「同 prompt 不重开」。** 只有在父代理自己改变了任务范围（不是子代理
  的问题，是需求变了）时才允许新派发；且新派发前要先停掉旧的（`TaskStop`），否则两份工作并发。
- **D7 golden 逐字约束。** Agent 与 SendMessage 的 provider 描述已有 golden 测试
  （`core/tests/tool-contracts.test.ts` 的 `SOURCE_DERIVED_*`），本轮改动必须同步更新那份
  golden——它就是「两处同口径」的机械化守卫。
- **D8 `stopped` 必须说清「谁停的」，因为这个事实在运行时是已知的。** `local_agent` 进入
  `stopped` 只有三条真实路径，每条都知道发起方：

  | 路径                           | 发起方       | 依据                                                    |
  | ------------------------------ | ------------ | ------------------------------------------------------- |
  | 模型调 `TaskStop`              | `"model"`    | `task-stop.ts` 显式传 `initiator: "model"`              |
  | 用户点 GUI / 面板 / 远端的停止 | `"user"`     | `runtime.cancelBackgroundTask` 的唯一调用者就是用户的手 |
  | rewind 丢弃分支时的清扫        | 不填（系统） | `cancelRemovedBranchBackgroundTasks` 不传发起方         |

  运行时层早已有 `RuntimeBackgroundStopOptions.initiator`（workflow 分支据此措辞），缺口只在
  `stopLocalAgentBackgroundTask` 没把它转交给 `subagentPort.stopTask`。因此不是「加一个新事实」，
  而是把已有事实接到通知上：`SubagentStopOptions.initiator` → registry 的 `stopInitiator` →
  终态通知。三档动作：
  - `user`：这是一个决定，不是故障；不要续跑、不要重派，除非用户开口；
  - `model`：是你自己停的，不是失败；要它继续就续跑，范围变了就按新范围重派；
  - 未填（系统）：分支已被丢弃之类的系统清扫，**不要续跑**——它的工作属于一个已不存在的分支。

  没有发起方的中性文案（「除非你确认不是用户停的」）被否决：它把运行时已经知道的事实又交回
  给模型猜，而模型没有判断依据，只会两种错法——对用户刚停的代理续跑，或对系统清扫的代理
  重派。

## 行为

### 1. Agent 工具描述（`buildAgentProviderDescription`）

在既有 bullet 之后追加一段 `## Continuing an agent`，**只留两条**：

- 终态子代理不是没了：`SendMessage` 到它的 `agentId` 会用同一会话续跑，上下文都在；
  优先续跑，只有范围变了才新派发，并且先停掉旧的；
- 失败回执与完成通知都会给出失败类型与 `agentId`，按它们的 `<next-steps>` 做。

具体分类处置不写在这里——那是失败现场才知道的事实，写在回执里（见 §4）。两条都对应父代理
手里已有的字段（`agentId`、`<next-steps>`），不引入新概念。

### 2. SendMessage 工具描述（`SEND_MESSAGE_PROVIDER_DESCRIPTION`）

在 `agent_*` 那条 recipient 行之后追加一段 `## Resuming a finished agent`，**只留一条**：

- 续跑的子代理保留全部历史，但只看得到这条消息：写清它已覆盖什么、还差什么、不要再做什么；
  只写「continue」是浪费这次续跑。

三态（steered / queued / resumed）在描述上半部分已经讲过，不再重复。

### 3. Session guidance 段（`buildSessionGuidanceSection`）

把 `tools.has("Agent")` 那一段从注释里恢复成真实输出，但只留**一句指针**：

- 子代理默认后台运行；终态子代理可用 `SendMessage` 到它的 `agentId` 续跑，优先续跑而不是重派。

机制细节归工具描述，动作归 `<next-steps>`，这里不复述。不复用上游那句
「spawn Agent with subagent_type=Explore」——本仓库默认类型是 `general-purpose`，那是错指引。
门仍是 `tools.has("Agent")`（子代理 runtime 不注册 Agent，故不会注入这段）。

### 4. 终态通知与前台失败回执的自愈指引

**后台**：在既有 `<summary>` 之后、`</task-notification>` 之前追加 `<next-steps>`，按 status 分三支：

- **completed 且 result 为空**（`result?.trim() === ""` 或全空白）：
  `This agent did the work but its final message was lost; do not re-dispatch the same task. SendMessage to its agentId to have it finish and report — say what it already covered and what is still missing.`
  并在 summary 里补一句同义短句（父代理可能只读 summary 一行）。
- **failed**：失败现场用 `classifySubagentFailure(error)` 现算分类（通知本身只拿得到字符串，
  拿不到 error 对象），按五档给动作，并把 `reason` / `retryable` / `statusCode` 如实写进
  文案（`Failure kind: transient provider error (server_error, retryable, HTTP 503)`）。
  没有分类时退回条件式文案。
- **stopped**：按发起方（D8）分三支，且 summary 同一句话里点名发起方
  （`… stopped by the user.` / `… stopped by you (TaskStop).` / `… was stopped by the system.`）：
  - `user`：`The user stopped this agent on purpose. That is a decision, not a failure: do not resume it and do not dispatch a replacement unless the user asks you to.`
  - `model`：`You stopped this agent with TaskStop, so it did not fail. Resume it with SendMessage to its agentId if it should keep working, or dispatch a new agent if the scope changed.`
  - 未填（系统）：`This agent was stopped by the system, not by you and not by the user — for example because its conversation branch was discarded. Do not resume it or dispatch a replacement for that branch.`
- completed 且 result 非空：不加。

`<next-steps>` 是新增节，放在 `</task-notification>` **之前**（与 result/error 同层），
不进 `<usage>` 之后——usage 之后的位置留给 workflow 的呈现指引，local_agent 不产生歧义即可。
所有新增文案只走 `formatLocalAgentTaskNotification` 一支，不影响 bash / workflow 通知。
文本仍受 `truncateTaskNotification` 的 120k 上限约束。

**前台（含启动阶段）**：非取消失败抛 CoreError 时挂 `context.modelGuidance`，由
`createErrorResult` 追加到模型面（见 D4b、D4d）。内容与后台同源，都由
`formatSubagentFailureGuidance` 生成，只是多带一句「工具结果里没有 agentId，所以这里给你」的语义。
启动阶段只有在 `onSessionReady` 入口已确认 child 真实就绪后才允许交接；更早的失败保留原错误，
不补事件、不给不可续跑的 agentId。已就绪失败若尚未写过 `SubagentSpawned`，在确认 execution 归属后
补写，并等待这条 Spawned 写链完成才返回失败结果；Spawned 写失败时返回原错误且不补 stop。
终态 stop 只经 `track` 收尾，owner close 等待它落地。取消发生在 Spawned 写入期间时只补 `stopped`，
不能写成 `failed`，也不能与 `stopTask` 的终态重复。

### 5. 冷恢复的中断 tool result（D4c）

`hydrateMessageHistoryFromSession` 的中断分支当前对所有工具一视同仁地写
`[Tool execution was interrupted before resume]`。Agent 派发工具（`Agent` 与其兼容别名
`Task`，判据用 `isSubagentDispatchToolName`）在这里改写为带句柄的版本：

- **句柄来源**：hydration 调用方传入可选的 `subagentHandles`（`Map<parentToolCallId, agentId>`），
  由 `resumeFromStore` 从父会话的 `runtime/subagent_lifecycle` entry 读出后传入。hydration
  自身不读存储——它只消费调用方给的事实，保持纯函数与可测性。建表时同时消费
  `initialParentToolCallId` 与最新 `parentToolCallId`；同一个调用键指向不同 agent 时拒绝猜配，
  不建立该键的句柄。
- **寻址**：tool part 的 `state.input` 里没有 agentId（那是模型的入参），所以**不能**从
  part 自身反推。用 `callID` 反查：spawn 事件 payload 带 `parentToolCallId`，而它正是父侧
  那次派发的工具调用 id，与 tool part 的 `callID` 同一个值。
- **文案**：句柄一定给（`SendMessage with to: '<agentId>'`），动作给条件式判据——与 D4 的
  `unknown` 档同姿态：如果它中断的是已做完的工作就续跑，否则收窄范围重派。不声称知道失败
  类型（中断没有错误链可读）。
- **取不到句柄时**（旧会话、entry 缺失、宿主无持久化）保持原文案不变，不猜、不编 id。

其余工具（Read / Bash / MCP …）的文案**逐字节不变**——它们本来就没有「续跑」这回事。

### 6. 冷恢复目录查询的旧 part 身份恢复

bootstrap 的 lifecycle 索引是结构化的 `{ byAgentId, byParentToolCallId }`，两个命名空间不相撞；
证据保留 `agentId`、`childSessionId`、`parentToolCallId`、`initialParentToolCallId`、
`agentType`、`description` 与时间事实。`parentToolCallId` 与 `initialParentToolCallId` 都进入
调用键索引，因此 SendMessage 续跑覆盖最新键后，首次 Agent part 仍可命中。候选解析在父事件
relation 缺失时用 `part.callID` 命中 lifecycle，恢复真实 `agentId` / `childSessionId` /
`subagentType` / `title`，不再把 tool call id 冒充 agentId。调用方必须先读 lifecycle 再收集
child session 候选，否则冷恢复会在加载真实子会话之前就用假 id 去查询。活体事件、结构化 part
metadata 与子会话事实仍按原优先级获胜；显式 `agentId` / `childSessionId` 与 lifecycle 冲突时
丢弃整条 lifecycle 证据，不能拼出「agentId 属于 A、childSessionId 属于 B」的撕裂身份。多个显式
`childSessionId` 互相冲突时整条候选失败关闭；身份冲突的来源不得再贡献 description、agentType
或 summary。同一个调用键指向不同 agent 时视为歧义，不建立该键的索引。无法恢复真实 agentId 时
保持字段缺席，不再回落成 tool call id。服务端加载 child 后还必须校验
`parentID === parentSession.id`，与 TUI 观察路径同源。

## 所有权与不变式

- **口径唯一来源**：续跑语义的表述分布在 Agent 描述、SendMessage 描述、Session guidance 三处，
  但它们描述的是同一条运行时事实（`runner.ts` 的 `sendMessageToLocalAgent` 三态）。三处按 D1b
  分工，不得把分类与动作再抄回去；golden 测试保证前两处不漂移，guidance 段由本 spec 的用例
  保证存在，单条指引长度由 D1b 的预算用例兜住。
- **D4c 冷恢复路径的句柄来自 lifecycle entry，不来自 tool part。** tool part 的 `state.input`
  是模型入参（description/prompt/subagent_type/wait/model），结构上没有 agentId；句柄只能从
  父会话的 `runtime/subagent_lifecycle` entry 读。hydration 因此接受调用方传入的句柄表，
  自己不碰存储。表的键同时包含首次 `initialParentToolCallId` 与最新 `parentToolCallId`，旧 entry
  缺首次键时回退到当时的最新键；值与 tool part 的 `callID` 同一个。重复键指向不同 agent 时
  不建立句柄，避免冷恢复后把原 Agent part 接到另一个子代理。
- **不新增发送通道**：续跑只经 `SendMessage(agent_*)`，不为「自愈」新增自动化重试。
  runner 的重试/看门狗保持不变。
- **启动失败的事件顺序**：先确认 child 已就绪、registry 仍属本次 execution 且未被停止，再按需
  补写 `SubagentSpawned`；失败结果返回前等待这条写链完成，成功后才 `track` 补写
  `SubagentStopped(failed)`。未就绪失败不写事件、不交接；移除记录后迟到的 `onSessionReady`
  必须拒绝，不能再写出排在终态之后的 Spawned。同一 agent 的 Spawned/Stopped 由端口内唯一
  写链按 agentId 串行，前一条写失败不得毒化后一条；`stopTask` 的终态因此天然排在已发起的
  Spawned 后。取消在写链期间发生时只补 `stopped`，已由 `stopTask` 认领终态时不再补。
- **持久化身份不能跨父会话猜**：lifecycle 缺失时的 child session 回退必须同时校验确定性 id、
  父会话与 `subagent_child` 类型；任一事实不匹配就返回 `undefined`。服务端目录查询加载 child
  后也必须校验 `parentID`，与 TUI 观察路径同源。
- **生命周期写入按 agent 串行且带 execution 身份**：同一 agent 的 Spawned/Stopped 经唯一写链
  排序，停止与续跑都不能越过已发起的 Spawned。lifecycle entry 保存 `executionId`；新 execution
  的 Spawned 可以更新行，旧 execution 的 Stopped 不得覆写新行。进程接管的孤儿对账是唯一例外：
  它用不来自 execution 的 `SubagentStopped(interrupted)` 收口旧行，允许缺少 `executionId`，但必须
  保留行上原有的执行身份；真实执行的 Stopped 仍严格匹配当前 execution。
- **可续跑身份以 child 与 launch spec 已就绪为前提**：只有 `onSessionReady` 已确认 child 落盘，
  启动失败才补写 lifecycle 并返回可续跑的 agentId；更早的失败保留原始错误，不伪造 child。
  孤儿 session 回退必须从 launch spec 恢复真实 `agentType`，取不到时失败关闭，不能编造
  `subagent` profile。
- **不碰终态所有权**：通知的 `notified` 幂等闸、复活时的 `notified: false` 重置、
  `isSupersededTaskNotificationRuntimeCommand` 的消解规则全部不变——新增的 `<next-steps>`
  只是文案，不参与消解判定（无 `taskId` 语义变化）。
- **不构造失败分类真相**：分类只读 adapter 写进错误链的 `reason` / `retryable` /
  `statusCode`，读不到就落 `unknown` 并给条件式判据；不根据文案关键词猜、不新增
  contracts schema 字段。
- **停止发起方的写入顺序**：`stopInitiator` 必须在铸造终态快照**之前**写进 registry——
  通知是在 `finalizeBackgroundStopped` 里现铸的，registry 是两者之间唯一的共享状态
  （与 `background-stop-dynamic-workflow.ts` 同一理由）。续跑注册的是全新快照
  （`createRuntimeTaskSnapshot`），不继承上一条命的 `stopInitiator`，因此「上一轮被用户停」
  不会污染下一轮的系统清扫。
- **不改停止判定**：`stopped` 仍由 `stopTask` 单点落定，`initiator` 只影响文案，
  不参与任何分支判定或权限判断。
- **空 result 的真实成因不在本 spec 修复**：那是 `modelResponse` 为空（provider 截断）的展示面
  问题，本 spec 只保证父代理拿到一句「这是丢了结论、去续跑」。

## 失败语义

- 通知截断（120k）优先沿用既有顺序：`<next-steps>` 与 result/error 同层，被截断时父代理至少
  还有 `<status>` 与 summary；summary 里那句同义短句就是为这种情况准备的冗余。
- `SendMessage` 对已驱逐的终态任务返回明确失败（`No active local_agent task found for target`），
  父代理据此改走 `ListAgents` 的 history 行（`sess_subagent_*`）或新派发——这是既有行为，
  不在本 spec 改。
- 续跑本身失败（profile 缺失、子会话构造失败）由既有路径还原旧 snapshot 并回fail，
  父代理看到的是失败回执，不是假成功。
- 启动阶段的已就绪非取消失败按需补写 `SubagentSpawned`，失败结果返回前等待该写链完成，成功后才
  补写终态事件；若该 Spawned 写入失败，不补 stop，避免父会话出现无始无终的半条记录。未就绪失败、
  用户停止、owner close、父级取消和另一 execution 不新增失败交接或伪造 failed 事件。
- lifecycle entry 缺失时的孤儿 session 回退只接受当前父会话的 `subagent_child`；存储异常按
  `warn + undefined` 降级，不把读失败解释为跨会话可寻址。

## 迁移边界

- 不改 `SendMessage` 的输出 schema、不改 `TaskNotification` 的 XML schema（新增的
  `<next-steps>` 是 local_agent 分支内的字符串节，UI 只读 result/summary，不受影响）。
- 不改 runner 的三态分派、不改 ready gate 的同步判定、不改 Seat Gate；只改 ready gate 失败后的
  交接与生命周期补写。
- 不改 workflow / bash 的通知文案。
- hydration 的 `subagentHandles` 是**可选入参**：旧调用方（rewind 重建分支）不传即维持现状，
  不构成行为回归。
- 遗留（有意不做）：通知不带结构化失败分类字段；空 result 的成因（provider 截断）未根治；
  `stopped` 只有 `user` / `model` / 系统三档，**没有 `parent` 档**——父代理停子代理只经
  `TaskStop`，与模型自己停是同一只手，硬分出来是伪区分。
  （原文列的「跨进程重启后 `agent_*` 寻址不可用」已由 `subagent-session-messaging.md` D9
  消除：注册表未命中时按 lifecycle entry 重建终态任务再续跑，D4c 给出的句柄因此跨进程有效。）
- 遗留（D4c 有意不做）：**同进程内中断不经过 hydration**——那一次的工具结果由 executor 的
  cancel 路径落成 error，模型当场就能读到 `Failure kind: cancelled …` 与 agentId（D4b 已覆盖）。
  D4c 只补「会话重新打开后模型面只剩一句泛化文案」这个缺口。

## 验收场景

- A1 一个子代理 315 次工具调用后空 result：通知含 `<next-steps>` 续跑指引、summary 含同义短句，
  且**不含**任何「重新派发」的字样；Agent 描述与 SendMessage 描述里都能找到续跑优先的规则。
- A2 failed 通知带分类：`transient` 明说「provider 请求失败、不是 agent 的活失败」并给出
  `agentId`；`configuration` 明说「续跑会撞同一堵墙」；无分类时退回条件式判据，且不声称
  自己能判断成因。
- A3 **冷恢复**：会话带着一个 pending 的 Agent tool part 重新打开，hydration 后的 provider
  历史里该 tool result 含 `SendMessage with to: '<agentId>'` 与条件式续跑判据，且**不含**
  「重新派发」字样；同一份历史里的 Read / Bash 中断 tool result 仍是
  `[Tool execution was interrupted before resume]` 逐字节不变。
- A4 句柄缺席（旧会话没有 lifecycle entry）时，Agent 的中断 tool result 退回原文案，
  不出现编造的 agentId。
- A3b **续跑后的再次冷恢复**：lifecycle 的最新键已变成 SendMessage 调用键时，建表仍保留首次
  Agent 派发键；原 Agent part 冷恢复后继续带正确句柄。重复调用键指向不同 agent 时不猜配。
- A2b 前台失败的工具结果里同时出现根因文案、`Failure kind: …` 与 `SendMessage with to: 'agent_x'`
  ——父代理不再因为拿不到句柄而只能重开。
- A2c 分类来自错误链：wrapper → cause 两层时仍能读出 `server_error` / `retryable`。
- A2d 意外中断按真实成因分类：看门狗无活动 → `Failure kind: inactivity timeout (no activity
for Nms)` 且**不出现**「provider 请求失败」；父轮取消（`turn_cancelled` / `tool_cancelled`）
  → `Failure kind: cancelled`；上下文超窗 → `configuration`。默认的 `retryable: false`
  不出现在文案里。
- A2e **启动阶段失败**：child 尚未就绪时保留原始错误，不写子代理事件、不返回不可续跑的
  agentId；child 已就绪后抛 provider 错误时，父模型仍拿到 `agentId`、分类指引、部分报告与
  usage，CoreError 对象与 stack 不变。事件为 `SubagentSpawned` + `SubagentStopped(failed)`，
  失败返回前 Spawned 已写完，立即 SendMessage 能命中地址；Spawned 写失败时返回原错误且不补 stop。
- A2f **取消不伪造失败**：用户在 ready 前停止时不写子代理事件、不给失败交接；ready 后父级取消
  与 Spawned 写入期间的取消都只补 `stopped`，不写 `failed`、不构造失败交接，且 stopTask 的终态
  不重复。owner close 与另一 execution 继续由原停止/归属规则收口。
- A2g **生命周期顺序与 execution 隔离**：延迟写入 Spawned 时停止，事件顺序必须 Spawned 在前、
  Stopped 在后；同一 agent 的写链按 options 隔离且失败后可继续写入；旧 execution 的迟到 Stopped
  不能覆盖新 execution 的 Spawned。
- A4b **孤儿 session 回退**：lifecycle 缺失但确定性 child session 属于当前父会话且类型为
  `subagent_child` 时，从 child 的 launch spec 恢复真实 agentType、description 与 background 并
  重建 `lost` 快照；spec.agentId 存在时必须匹配。规格缺失/损坏、身份、父会话或类型不匹配、存储
  读失败均返回 `undefined`，不得编造 `subagent` profile。
- A4c **冷恢复旧 part**：父 tool part 没有 metadata、父事件 relation 也缺失，但 lifecycle 完好时，
  目录查询按 `part.callID` 命中首次或最新派发键，显示真实 agentId、childSessionId、subagentType
  与 title，不产生 tool call id 假冒的 agent 行。SendMessage 续跑覆盖最新键后，首次派发键仍能
  恢复；重复调用键或显式身份冲突时不猜配，agentId 保持缺席。服务端拒绝挂到另一父会话的 child。
- A3 stopped 通知按发起方分三档：`user` 明说「用户的决定、不要续跑/重派」；`model` 明说
  「你自己停的、不是失败」并给出续跑与改范围重派两条路；未填（系统）明说「系统停的、
  不要续跑」——三档都不得出现「如果还想要就续跑」这类交给模型猜的措辞。
- A3b 发起方来自调用链：`TaskStop` → `stopLocalAgentBackgroundTask` → `stopTask` 的
  `initiator` 在 registry 的 `stopInitiator` 上可见，并原样出现在终态通知里；
  GUI 的 `cancelBackgroundTask` 得到 `user`；rewind 清扫得到未填。
- A3c 续跑不继承旧发起方：被用户停掉的代理经 `SendMessage` 续跑后，再被系统清扫时通知
  说的是「系统停的」，而不是沿用上一命的 `user`。
- A3d 常驻表述预算：三处合计约 350 tokens 以内，单条失败/停止指引 240 字符以内。
- A4 completed 且 result 非空：不加 `<next-steps>`（不打扰正常收尾）。
- A5 `buildSessionGuidanceSection` 在工具表含 Agent 时输出那句指针（终态可续跑、优先续跑
  而不是重派）；不含 Agent 时仍返回 null。
- A6 golden：`core/tests/tool-contracts.test.ts` 的两份逐字断言与源一致（跑测试保证）。
