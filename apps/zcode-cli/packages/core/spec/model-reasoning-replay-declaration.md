# 模型推理回放声明（Model Reasoning Replay Declaration）

涉及包：`shared`（`model-config` schema）、`contracts`（`ModelPropertiesData` / `ModelOptionSpecsData` infer 下游）、`adapters`（assistant 序列化与历史归一化）、`core`（流式推理落库）、`bootstrap`/`cli`（协议字段透传）、`ui`（模型配置表单）。

与既有 spec 的关系：本文只新增「推理回放」这一个模型级能力声明，不改动 `reasoningLevel` / `maxOutputTokens` 的既有量纲语义，不改动 Anthropic 协议的 thinking block 回放路径，不触碰上下文压缩、hook、子代理各篇结论。

状态：**D1–D5 全部落地**（2026-10-18 立项；2026-10-19 依据本机实机轨迹修正事实认定；2026-11-04 用 D5 诊断日志复现并坐实根因；2026-11-04 完成 D1–D4 实现）。

## 背景与问题

### 已核实的事实（2026-10-19 复核，附证据）

前一轮调查曾得出「ZCode 不回传 `reasoning_content`」的结论，**该结论错误，已推翻**。实测证据如下：

1. **SDK 发送侧支持回放**。`node_modules/@ai-sdk/openai-compatible/dist/internal/index.mjs:157-163`：

   ```js
   messages.push({
     role: "assistant",
     content: toolCalls.length > 0 ? text || null : text,
     ...(reasoning.length > 0 ? { reasoning_content: reasoning } : {}),
     tool_calls: toolCalls.length > 0 ? toolCalls : void 0,
     ...metadata,
   });
   ```

   assistant 消息内只要有非空 reasoning part，SDK 就会输出 `reasoning_content`（`:130-131` 负责把 reasoning part 累加进该变量）。

2. **ZCode 确实把推理内容保存并随请求发出**。本机 `~/.zcode-rayn/cli/rollout/model-io-*.jsonl` 的 `request.messages` 中，assistant 消息普遍带 `{ type: "reasoning", text: "..." }` 块，形如 `[reasoning:12672+text:79 +toolCalls,...]`。请求体同时启用思考：`thinking: {"type":"enabled"}`、`reasoning_effort: "high"`。

   即：**「不支持推理回放」不成立，常见链路是通的。**

3. **ZCode 存在唯一一处会丢推理块的判定**。`core/src/runtime/methods/turn-output-token-continuation.ts:133-137`：

   ```ts
   export function hasAssistantReasoningContent(reasoning): boolean {
     return reasoning.text.length > 0 || Object.keys(reasoning.providerOptions ?? {}).length > 0;
   }
   ```

   文本为空**且**无 `providerOptions` 的推理块会被过滤掉。流式落库路径 `core/src/runtime/methods/turn-model-step.ts:424`（partial 快照）与 `:597`（最终结果）都用该判定过滤后才写会话历史。对 openai-compatible，推理块通常不携带 `providerOptions`，因此**文本为空的推理块必然被丢弃**。

4. **偶发性的可取证据**：本机留存的三份轨迹显示，40 次连续请求成功，且其中存在无推理块的 assistant 消息（`content: ""` + toolCalls，对应响应 `reasoning=undefined`），说明「历史中部分 assistant 消息缺推理」本身**不足以**触发上游 400——上游对该形态是容忍的。因此触发条件是一类更窄的、会**剥离某条本该有推理的消息**的事件。

   唯一已知的剥离点即第 3 条。候选触发事件（2026-10-19 时**未坐实**，已于 2026-11-04 坐实，见下节）：推理流被中断/未投递导致 `getOrCreateReasoningBlock` 建了空块后没有 delta；上下文压缩重写历史；会话内切换模型。

### 根因（2026-11-04 用 D5 诊断日志实机坐实）

D5 的 `model.reasoning.replay.shape` 自 2026-10-29 起持续记录。**2026-11-03T18:02:45Z 捕获到一次完整复现**，报错来自 `Command Code` 中转（`new-provider-6`，`providerKind=openai-compatible`，模型 `commandcode/reflection/beam:free`）：

```
Missing required parameter: 'messages[16].reasoning_content'.
This model needs the reasoning of every earlier assistant message:
send back the 'reasoning_content' returned with that message.
If 'reasoning_content' is not available, consider starting a new session or conversation history.
statusCode=400  retryable=false  sessionId=sess_c5cc86fc-…
```

**关键证据**：该请求发出前的诊断行（`zcode-2026-11-04.jsonl` 第 702 行，`2026-11-03T18:02:41Z`）为
`am=96  rb=76  miss=20  empty=6` —— **96 条 assistant 消息里有 20 条完全没有任何 reasoning 块**。报错点 `messages[16]` 正落在这些消息里。

对同一会话（`sess_c5cc86fc`）落库数据的逐条审计（`message` + `part` 表）给出 105 条 assistant 消息、29 条无推理，其构成分三类：

| 类别           | 条数 | 形态                                              | 判定                                       |
| -------------- | ---- | ------------------------------------------------- | ------------------------------------------ |
| 纯工具调用轮   | 20   | `step-start + tool(+tool) + step-finish`，无 text | **正常**：模型这轮没产出思考，只有工具调用 |
| 完全空消息     | 8    | 仅 `step-start`，无 text 无 tool                  | **异常**：中断/失败的残骸                  |
| 有正文却无推理 | 1    | `step-start + text(433字) + step-finish`          | **异常**：正文落了、推理没落               |

**结论：根因不是「ZCode 不回传」，也不是 `hasAssistantReasoningContent` 丢空块。**

真正机制是——**「该模型要求每条 assistant 消息都带 `reasoning_content`」与「历史里客观存在无思考的轮次」之间的矛盾**，而 ZCode 没有任何机制在缺推理时补占位：

1. 模型只在需要时产出思考。纯工具调用轮（20 条）**本来就没有推理内容**，这是正常行为，`hasAssistantReasoningContent` 只是如实反映了它。
2. 严格的上游（Command Code、OpenCode Go 这类）要求**每一条**历史 assistant 消息都带该字段，缺一条就 400。
3. ZCode 发送侧（`internal/index.mjs:157-163`）的逻辑是 `reasoning.length > 0 ? { reasoning_content } : {}` —— **没有推理就不发该字段**。这正是 opencode 用 `requireReasoning` 补空占位要解决的问题。

**为什么「偶发」**：多数上游对缺失是容忍的（本机 5038 次请求、12.9 万条无推理消息，仅 1 次被拒）。只有严格校验的上游会拒，且拒的条件是「历史里恰好存在无推理轮次 + 该轮次落在上游检查的索引上」。同一会话换到宽松上游就恢复正常，所以表现为偶发。

**为什么换供应商也会中招**：与 provider 预设无关。任何「严格校验 + openai-compatible」的上游都会命中，与 spec 早先对 `providerSiteRules` 无 `templateId` 的分析一致。

**这一结论同时否证了 D4 原定的两条豁免方向**：`hasAssistantReasoningContent` 与 `transform.ts` 空壳清理都不是元凶，改它们不会解决问题。真正需要的是**发送侧补占位**（对应 D4 第 3 条），以及**把「完全空消息」这类残骸挡在历史外**。

### 观察到的报错

某会话某轮请求被上游驳回：

```
Upstream request failed: [invalid_request_error]
The `reasoning_content` in the thinking mode must be passed back to the API.
provider=opencode-go-chat provider_code=invalid_request_error model=deepseek-v4.1-flash
reason=invalid_request status=400 retryable=false
```

**该请求的原始轨迹已不可恢复**：`cli/rollout` 只保留 3 个文件（`runner-debug.ts:34` `MAX_ROLLOUT_FILES = 3`），失败会话的文件已被轮转删除；其 requestId / traceId 全库检索仅命中当前会话自身的产物（用户在本会话贴过该报错文本）。因此**无法在落库数据上坐实具体命中路径**。

### 问题

1. **无模型级声明**：`packages/shared/src/model-config.ts` 的 `modelOptionSpecsDataSchema` 只有 `reasoningLevel`（开哪些档位 + `map` DSL 改请求参数）与 `maxOutputTokens`，不涉及回放。用户无法告知 ZCode「这个模型走 OpenAI Chat Completions 且要求回传上一轮思考」。
2. **剥离点无豁免**：`hasAssistantReasoningContent` 对空文本块一律丢弃，没有「该模型声明了回放，别丢」的出口。
3. **失败不可诊断**：模型 I/O 轨迹只保留 3 个会话文件，偶发失败一旦发生，证据随下次轮转消失。
4. **嗅探不可行**：opencode 用 `modelID.includes("deepseek")` 判断 `requireReasoning`（`packages/ai/src/providers/deepseek.ts`）。中转站改模型名即失效——用户自己知道在连什么，决策权应显式交给用户。

## 设计决策

### D1：声明挂在 `modelPropertiesData`，而非 `optionSpecs`

```ts
export const completeModelReasoningReplayDataSchema = z
  .object({
    field: z.enum(["reasoning_content", "reasoning", "reasoning_text"]),
    required: z.boolean(),
  })
  .strict();
```

`modelPropertiesDataSchema` 同步加 `reasoningReplay: ...nullable().optional()`。

理由：这是**该模型的能力/协议事实**（字段名、缺了是否报错），不随用户每轮选择变化；`ModelPropertiesData` 已被 `contracts` 直接 infer（`apps/zcode-cli/packages/contracts/src/model/model.ts:23`），加字段自动贯通协议层。

这条同时回答「自行选择 Provider 类型」：用户不是在选 Provider 类型，而是在**模型属性**上勾选「此模型要求回传推理内容」；Provider kind 仍由现有模板/自定义配置决定。

### D2：字段名用枚举，不开放自由输入

SDK 发送侧**只认 `reasoning_content` 一个出口**（见背景第 1 条）。`reasoning` / `reasoning_text` 仅在响应解析侧被识别。

第一阶段只保证 `reasoning_content` 可落实；另两个枚举值保留在 schema 中（表达意图），实现上**显式抛出可读错误**，不允许「配了不生效」的静默失败。

### D2b：DeepSeek 按官方规则默认声明（2026-11-04 补）

**官方依据**（DeepSeek《Thinking Mode》文档）：

- **带 `tools` 的请求**：`reasoning_content` 必须**逐轮全部回传**，文档明示「even for turns where the model did not perform a tool call」，否则 API 返回 400。
- **不带 `tools` 的请求**：`reasoning_content` 无需回传，传了也会被忽略、不并入上下文。

ZCode 是 Agent，`runner-options.ts` 对每轮请求无条件携带 `tools`，因此**所有 DeepSeek 模型都落入「必须回传」这一侧**，不需要按供应商逐个判断。这就是「自动加」的依据：不是猜，是官方规则与我们的调用形态必然相交。

**为什么不放在 `modelRules`**：DeepSeek 同时存在 `anthropic-messages`（thinking block + signature）与 `openai-chat-completions` 两条链路。`modelRules` 只按模型名匹配、不区分协议，加在那里会让 Anthropic 侧也补 `reasoning_content`，破坏签名回放。声明因此挂在 **`modelApiRules` 的 `openai-chat-completions` 条目**上——这是唯一精确的交集。

**副作用层面的收益**：官方文档说明带 tools 时历史 reasoning 会被拼进上下文，让模型接着自己的推理链走。不回传等于每轮从零思考，表现为重复推导、推翻自己刚得出的结论——用户实测到的「重复循环思考」与此吻合。因此回传不只是消 400，也是 DeepSeek 正常工作流的一部分。

落地位置：`config/provider/zcode-builtin.json` 与 `zcode-builtin.test.json` 的 `modelApiRules` 四条 DeepSeek 规则各加 `properties.reasoningReplay`。守卫测试 `adapters/tests/builtin-reasoning-replay.test.ts` 断言「chat-completions 必加」与「anthropic 必不加」两侧。

### D3：用「用户声明」作为新逻辑闸门，不动存量路径

新增行为仅在 `reasoningReplay.field === "reasoning_content"` 时启用；未声明模型走逐字节相同的现有代码。

先例对照：`runner.ts:390` 的 `projectRequestHistory` 首行 `if (resolved.providerKind !== "anthropic") return request;`——该早退为 Anthropic 的 thinking/signature 治理服务。本文**不改这个早退**，另设显式闸门，避免波及存量模型。

### D4：声明模型的落库与序列化豁免（2026-11-04 按坐实根因重写）

> **重写说明**：原 D4 有两条豁免（「落库不丢空文本推理块」与「序列化不透支」）基于「`hasAssistantReasoningContent` 是元凶」的假设。根因坐实后该假设被否证——纯工具调用轮本就没有推理，如实丢弃是对的；改它既不解决问题，还会污染历史。以下为新方案。

开启闸门后：

1. **发送侧补空占位（核心修复）**：声明 `required = true` 的模型，序列化时对**没有任何推理块的 assistant 消息**补 `reasoning_content: ""`。这是 opencode `requireReasoning` 的等价语义，也是唯一直接消除 400 的手段。落点不在 SDK 内部（不改 patch），而在 `transform.ts` 构造 assistant part 时注入一个空文本 reasoning block——SDK 的 `reasoning.length > 0` 判定即可自然带出字段。
2. **拦截空消息残骸**：审计发现的 8 条「仅 `step-start`」消息属于中断残骸，不应进入请求历史。在 `projectRequestHistory` 对声明模型过滤掉「无 text、无 tool、无 reasoning」的 assistant 消息，避免它们既缺推理又无内容地占用上游检查索引。
3. **保留现状的部分**：`hasAssistantReasoningContent` 不改，`transform.ts` 的空壳清理对「有 text 有 tool 但无推理」的消息不额外处理——补占位由第 1 条统一覆盖。

**落地位置（2026-11-04 已实现）**：

| 项                                   | 文件                                                                                                                                             |
| ------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| schema 定义                          | `packages/shared/src/model-config.ts`（`completeModelReasoningReplayDataSchema`）                                                                |
| 逐字段转发（两处，缺一即静默丢字段） | `packages/provider/src/resolver.ts`、`packages/provider/src/config/model-config.ts`（`ModelPropertiesConfig` 的字段声明 / `overlay` / `toJSON`） |
| 透传到 transform 选项                | `apps/zcode-cli/packages/adapters/src/model/runner-options.ts`（`reasoningReplayRequired`）                                                      |
| 补空占位                             | `apps/zcode-cli/packages/adapters/src/model/transform.ts`（`withReasoningReplayPlaceholder`）                                                    |
| 空残骸过滤                           | `apps/zcode-cli/packages/adapters/src/model/runner.ts`（`projectRequestHistory` + `isEmptyAssistantArtifact`）                                   |

两处实现细节值得记下：`completeModelPropertiesDataSchema` 的 `reasoningReplay` 是 `.nullable().optional()` 而非必填——否则所有既有构造点都要补字段；`transform.ts` 里「纯字符串内容直接透传」的捷径在 `reasoningReplayRequired` 时必须让路，否则插入不了占位 part。

### D5：让下一次偶发失败可取证 —— **已落地（2026-10-19）**

`MAX_ROLLOUT_FILES = 3` 使偶发失败无法复盘。已增加一项**诊断改进**（不改变行为语义）：每次**含 assistant 消息**的模型请求，向按天保留的主日志写一行 `info`，记录该请求的推理回放形态计数。

落点与形态：

- 新增 `apps/zcode-cli/packages/adapters/src/model/reasoning-replay-diagnostics.ts`，导出纯函数 `summarizeReasoningReplay(messages)` 与 `logReasoningReplayShape({ logger, messages, modelId, providerId })`。
- 在 `runner.ts` 的 `generateTextWithResolved` 与 `streamTextWithResolved` 中，于 `projectRequestHistory` 之后（即对**将要发送的**消息）调用。
- 日志事件名 `model.reasoning.replay.shape`，`info` 级，携带四个计数：`assistantMessages`、`reasoningBlocks`、`assistantMessagesWithoutReasoning`、`emptyReasoningBlocks`。

两条实现取舍：

1. **只在请求含 assistant 消息时记录**（首轮请求没有可丢失的历史推理，记 0/0 是噪声）。
2. 额外记录 `emptyReasoningBlocks`——对应 `hasAssistantReasoningContent` 会丢弃的形态，用于区分「本来就没有推理」与「推理被过滤掉」。

**关键前提**：主日志按日期保留（实测 `cli/log/zcode-*.jsonl` 可回溯多日），而 model-io 只留 3 个文件。这行计数因此是唯一能在失败后存活数天的证据。

是否同时提高 `MAX_ROLLOUT_FILES` 归为遗留项，见「未决问题」。

### D6：所有权与单一数据源

- `reasoningReplay` 唯一权威来源为 provider 配置的模型属性，经 `ModelPropertiesData` 下行；adapters/core 不建副本。
- 不按 provider id / baseURL / 模型名做任何嗅探。声明缺失即「不回放」，与现状一致。
- 复用既有 `providerOptions` 作为 reasoning part 透传载体，不新增平行字段。

## 行为

- `reasoningReplay` 为 `null`/缺省：行为与今天完全一致。**默认值。**
- `field = "reasoning_content"`、`required = false`：声明模型的空文本推理块不丢弃；上一轮有非空推理时正常回放。
- `field = "reasoning_content"`、`required = true`：完全无推理的 assistant 消息补空 `reasoning_content` 占位。
- `field` 为另两个值：请求构造阶段抛 `ModelReasoningReplayUnsupportedFieldError`，提示改用 `reasoning_content`。不静默降级。

## 失败语义

- schema 校验失败：按既有 `strict()` 行为报错，不进入运行时。
- 运行时字段不支持：抛错而非降级——静默降级正是本轮要消除的失败模式。
- 上游仍因其它原因拒绝：保持 `retryable=false`，不新增重试路径。

## 所有权与不变式

| 项                     | 所有者                                                         | 不变式                                       |
| ---------------------- | -------------------------------------------------------------- | -------------------------------------------- |
| `reasoningReplay` 声明 | provider 配置（shared schema infer）                           | 唯一权威；adapters/core 不复制、不改写       |
| 推理内容本体           | 会话历史（`ModelReasoningContentBlock`）                       | 落库存原样文本；剥离只在明确的过滤点发生     |
| 落库过滤               | `core/.../turn-model-step.ts` + `hasAssistantReasoningContent` | **不改**：纯工具调用轮无推理是正常事实       |
| 请求序列化             | `@ai-sdk/openai-compatible`                                    | `reasoning_content` 出口唯一，不写 SDK patch |
| 空占位注入             | `adapters/model/transform.ts`（声明模型）                      | 补占位只发生在请求构造前，不改落库数据       |

## 迁移边界

- `reasoningReplay` 为新增可选字段，缺省 `null`：存量配置零迁移、零行为变化。
- 旧 `providerSpecific.interleaved.field` / `reasoningContentField`（`bootstrap/tests/legacy-cli-personal-provider-config-importer.test.ts:247` 附近）**继续被忽略**——该组字段历史上从未被运行时消费（测试明文标注 "runtime 未消费"），本文不复活该路径。
- `0022-backfilled-session-reasoning` 迁移补的是 `reasoningLevel` 选项，**与 assistant 推理内容无关**，本任务不涉及。
- 不改 `packages/provider/src/config/*` 的站点规则匹配逻辑，不给 opencode-go 单独打补丁。

## 验收场景

1. **多轮回放（正向）**：声明模型跑两轮以上带工具调用的对话，断言第二轮起请求体 assistant 消息含上一轮 `reasoning_content` 且文本一致。
2. **纯工具调用轮补占位（正向，核心）**：构造历史含「`step-start + tool + step-finish`、无 text 无 reasoning」的 assistant 消息，声明 `required = true` 时序列化结果对该消息输出 `reasoning_content: ""`；`required = false` 时不输出（保持现状）。这是直接对应已坐实根因的用例。
3. **空消息残骸过滤（正向）**：历史含「仅 `step-start`、无 text 无 tool 无 reasoning」的消息时，声明模型下该消息被排除出请求；未声明模型下保持现状（回归断言）。
4. **回归（负向）**：未声明 `reasoningReplay` 的既有模型，`transform` 输出与改动前一致（对拍）；`hasAssistantReasoningContent` 行为完全不变。
5. **不支持字段（失败）**：`field = "reasoning"` 抛 `ModelReasoningReplayUnsupportedFieldError`。
6. **Anthropic 不受影响（回归）**：现有 thinking/signature 治理及其测试全绿。
7. **诊断可用（正向，已落地）**：含 assistant 消息的模型请求后，日志出现 `event: "model.reasoning.replay.shape"`，含 `assistantMessages` / `reasoningBlocks` / `assistantMessagesWithoutReasoning` / `emptyReasoningBlocks` 四个计数；首轮请求不产生该行。已由 `adapters/tests/reasoning-replay-diagnostics.test.ts` 与 `adapters/tests/runner.test.ts` 三条用例覆盖。

## 未决问题

1. ~~触发路径未坐实~~ **已坐实（2026-11-04）**：见「根因」一节。结论是「上游要求每条 assistant 消息都带 `reasoning_content`」与「历史中存在无思考轮次」的矛盾，修复方向是发送侧补占位，不是改落库过滤。
2. **`cancelled-stream-persistence.ts` 仍未纳入走读**：该文件同样创建 reasoning 块（`core/src/runtime/methods/cancelled-stream-persistence.ts:26`）。审计发现的 8 条「仅 `step-start`」残骸是否与它有关，实现阶段需确认。
3. **UI 入口**：`packages/ui/src` 当前没有 `openai-compatible` 的模型属性编辑表单，声明入口需新建或扩字段。细节待实现阶段按 `DESIGN.md` 补齐。
4. **`MAX_ROLLOUT_FILES` 是否提高**：D5 已证明主日志足够定位问题（本次复现全靠它，model-io 轨迹仍不在），因此**建议不提高**，改为在需要时按 sessionId 定向排查。
5. **另两个字段名的落地时点**：`reasoning` / `reasoning_text` 在 schema 中存在但不生效，第二阶段是否通过 `providerOptions` 注入支持，或直接移出枚举，待第一阶段后定。
6. **是否需要「自动探测严格上游」**：本次证明只有部分上游强制校验（5038 次请求仅 1 次被拒）。是否要在首次 400 后自动标记该 provider 为 `required`，属于体验优化，需与用户另行对齐——默认按 D3 的显式声明走。
