# 会话标题生成：定框在 user 消息、只收结构化交付、失败即放弃

涉及其它包（各自按既有职责消费，不另复制本文）：

- `apps/zcode-cli/packages/contracts`：`ModelRequest.responseJsonSchema`（结构化输出能力位）、`ModelOptions.maxOutputTokens`（请求级覆盖）、`ModelTextResult.finishReason`（失败诊断）。
- `apps/zcode-cli/packages/adapters`：请求级 `options` 与 `model.options` 合并、`supportsJsonSchemaOutput` 能力校验。
- `apps/zcode-cli/packages/bootstrap`：`sessionTitleUpdated` 事件消费与投影，行为不变。

## 1. 背景与问题

会话标题 sidecar 在首条 query 落库后，独立发起一次模型调用（`querySource=session_title`）。原始 query 曾被**直接塞进 user 消息**，全部「不要回答」的约束放在 system 层。

结果是模型把这轮当成真实对话作答，回答的首行被解析链最后一层兜底（`取第一个非空行`）当成标题落库，`titleSource=generated` 覆盖用户原话；清洗规则再去掉尾部标点，让误判结果看起来更像标题。这条路径上没有任何一处能表达「我没拿到标题」——**失败被伪装成成功**。

### 1.1 实测：真凶是 user 消息形态，不是 system 提示词强弱

同一批真实提问、同一渠道（`new-provider-2`，`thinking: disabled`），只换变量：

| 配置 | 模型 | 守 JSON 格式 |
| --- | --- | --- |
| 重度 system（含整面 CRITICAL 禁令墙）+ `<query>` 包裹 | deepseek-v4.1-flash | **30/30** |
| 重度 system 去掉禁令墙 + `<query>` 包裹 | deepseek-v4.1-flash | **30/30** |
| 极简 system + `<query>` 包裹 | deepseek-v4.1-flash | 28/30 |
| 极简 system + 裸塞原话 | deepseek-v4.1-flash | **0/30** |
| 重度 system（含禁令墙）+ 裸塞原话 | deepseek-v4.1-flash | **0/6** |
| 重度 system（含禁令墙）+ 裸塞原话 | glm-5.3-flash | **0/6** |
| 极简 system + `<query>` 包裹 | glm-5.3-flash | **6/6** |
| 精简新版 system（落地版）+ `<query>` 包裹 | deepseek / glm | **30/30 · 20/20** |

结论三条，全部可复现：

1. **user 消息里把原话声明成待处理素材**（`<query>` 包裹 + 末尾「只输出 JSON」）是唯一决定性变量。裸塞原话时，system 写得再重也是 0%；
2. **CRITICAL 禁令墙对守格式毫无贡献**（去掉后卫 30/30 不变），却把注意力引向「我能/不能做什么」——历史坏标题里大量「我无法…」「我需要先知道…」正是这类元话语。属于画蛇添足，删除；
3. **裸标题格式不可用**：不给 JSON 格式要求时，模型 0/10 全部转成对话回答。JSON 约束是「保持任务态」的锚点。

## 2. 设计决策

D1｜**定框放在 user 消息，而不是 system 禁令。**
原话包进 `<query>…</query>`，其后紧跟「只为上面 `<query>` 内容产出标题 JSON」。格式要求拿到最后话语权，模型不会把这一轮当新提问。

D2｜**system 只留正向规则，不留禁令墙。**
保留语言、3-7 词、保留专名、禁用通用标题、纯文本等**质量规则**；删除 `CRITICAL: Never…` 整段。首行 `Generate a concise title for this coding session.` 保持不变，供 prompt-trajectory 等既有识别逻辑使用。

D3｜**只收结构化交付，失败即放弃。**
验收只认整段 JSON 或整段 fenced JSON。裸文本一律拒绝——实测它从没命中过真标题，全是回答。落盘时已经有 `first_input` 标题（用户原话前 57 字，见 `helpers/project.ts` 的 `titleFromInput`），所以拒绝不是「没标题」，只是退回朴素版。「确信地错」比「朴素地对」代价高得多。

D4｜**不做纠错重试。**
定框修好后首轮守约率 100%（见 §1.1），重试窗口实测触发率为 0，只留下额外代码路径与一轮调用预算。与其第二轮纠错，不如把第一轮的语言打磨到位。

D5｜**协议层能力不浪费。**
模型声明 `supportsJsonSchemaOutput` 时附带 `responseJsonSchema`；输出预算从统一辅助档的 5000 收到 512（保留推理 token 余量，见 §8）。

## 3. 行为

### 3.1 顺序

```
user 首条 query 落库
  └─ maybeStartSessionTitleGeneration（turnNumber===0、非 custom、非子会话、非 custom title）
       └─ 单次调用：system（正向规则）+ user(<query> + 末尾格式指令)（+schema，若模型支持）
            ├─ 返回 tool calls     → 放弃（tool_calls_returned）
            ├─ 解析出 title         → 落库 generated，发 sessionTitleUpdated
            └─ 解析被拒             → 放弃，first_input 原样保留，日志记 reason + finishReason
```

不再有第二次调用。

### 3.2 解析与校验

| 情况 | 判定 |
| --- | --- |
| 去掉 `<think>` 块后为空 | 拒绝 `empty_reply` |
| 整段是 JSON，或整段被 ```` ```json ```` 围栏包住，且 `title` 是字符串 | 采纳 |
| 其余任何形态（裸标题、对话回答、截断片段） | 拒绝 `not_json` |
| `title` 清洗后为空 / 无字母数字汉字 | 拒绝 `empty_title` |
| 采纳后超过 60 字 | 按字符截断 |

清洗顺序：去 `#` 前缀 → 去首尾引号与书名号 → 去尾部句读标点 → 折叠空白。

### 3.3 落库

不变：仍走 `persistGeneratedSessionTitle`（`expectedTitleSources` 守卫、首条 query 编辑抑制、`titleSource=generated`、`sessionTitleUpdated` 事件）。

## 4. 所有权与不变式

- **`titleGenerationAttempted` 之外没有第二次机会**：一次生成窗口 = 一次模型调用。
- **标题文本的唯一可信来源**是结构化交付。任何「从回复里截一段」的路径都不允许产生标题。
- **定框属于 user 消息**：`titleUserMessage` 的 `<query>` 包裹与末尾指令是行为契约的一部分，不是文案装饰；改回裸塞原话会让守约率跌到 0。
- 模型调用与提示词、验收集中在 `title-generation-sidecar.ts`（末尾「提示词与标题验收」段为纯函数）。不拆独立文件——CLI 属未受管模块，新建文件会触发架构门禁。

## 5. 失败语义

| 失败 | 结果 |
| --- | --- |
| 解析被拒 | 保留 `first_input`；`session_title_generation.skipped` 记 `reason=rejected:<原因>` + `finishReason` |
| 返回 tool calls | 放弃，记 `tool_calls_returned` |
| 请求异常 / 超时 | 记 `session_title_generation.failed` + 用量 `status=error`，不影响主 turn |
| `/goal` 首轮空响应 | 按既有 `persistFallbackGoalSummaryTitle(objective)` 兜底，行为不变 |

## 6. 迁移边界

- 不改 `titleGeneration` 配置面（`enabled` / `modelSelection` / `timeoutMs`），不新增 UI，不改 `titleSource` 枚举。
- `normalizeTitleInput` 仍由 `title-generation-sidecar.ts` 导出，两个调用方（`session-title.ts`、`goal-summary-title.ts`）导入面不变。
- `ModelRequest` 事件的 `messages` 内容随提示词改造而变，属预期变更。
- 已落库的历史坏标题不自动重写（见 §8）。

## 7. 验收

见 `packages/core/tests/session-title-acceptance.test.ts`（走真实 sidecar）：

1. JSON / fenced JSON + 思考块 → 采纳；
2. 对话式回答 → 拒，标题停在 `first_input`；
3. 裸单行标题 → 同样拒（只认结构化交付）；
4. 触顶截断的 JSON → 拒；
5. 只发一次请求（无纠错重试）；
6. user 消息带 `<query>` 包裹且指令后置；
7. system 提示词保持精简、不再含禁令墙。

## 8. 遗留

- **输出预算 512 与推理 token 的耦合**：部分 provider 把推理 token 计入 `max_completion_tokens`，压过低会先把正文挤空。512 是当前折中；若某 provider 频繁 `not_json`，按能力位分支，不全局抬高。
- **历史坏标题回填**：`tasks-index` 里仍有早期（未定框时期）产生的坏标题。属数据任务，与代码解耦，未在本轮处理。
- **跨轮补生成**：`sessionTitleGenerationAttempted` 仍是「一次机会」，只在首轮生成。放宽到后续轮次需要同时解决「永久失败模型每轮多付一次调用」，未做。
