# 会话标题生成：结构化交付、形状校验与失败即放弃

涉及其它包（各自按既有职责消费，不另复制本文）：

- `apps/zcode-cli/packages/contracts`：`ModelRequest.responseJsonSchema`（结构化输出能力位）、`ModelOptions.maxOutputTokens`（请求级覆盖）、`ModelTextResult.finishReason`（截断判定）。
- `apps/zcode-cli/packages/adapters`：请求级 `options` 与 `model.options` 合并、`supportsJsonSchemaOutput` 能力校验。
- `apps/zcode-cli/packages/bootstrap`：`sessionTitleUpdated` 事件消费与投影，行为不变。

## 1. 背景与问题

会话标题 sidecar 在首条 query 落库后，独立发起一次模型调用（`querySource=session_title`）生成标题。它是一条**辅助调用**：原始 query 被直接塞进 user 消息，唯一的「不要回答」指令放在 system 层。

弱指令模型（flash 档、中转渠道、思考被关）会把这轮当成真实对话直接作答。此时解析链 `JSON → ```json 围栏 → 回复第一个非空行` 的最后一级**无条件放行**，把回答的首行当标题落库，`titleSource=generated` 覆盖掉用户自己的原话。清洗规则再去掉尾部标点，误判结果看起来更像标题，进一步掩盖了问题。

这类标题不是偶发抖动，而是**失败被伪装成成功**：链路上没有任何一处能表达「我没拿到标题」。

system prompt 其实早已包含显式禁令（`CRITICAL: Never answer the user's question…`），实测仍然被无视。因此**提示词强度不是可靠的控制点**，真正的控制点必须落在「什么样的回复才配当标题」的验收上。

## 2. 设计决策

D1｜**验收前置，模型只提供候选。**
解析器不再假设「没有 JSON」＝「模型给了裸标题」。判定权回到代码：先看形状，再看是否可信，两关都过才允许落库。

D2｜**失败即放弃，绝不从答案里造标题。**
标题是元数据，「确信地错」比「朴素地对」代价高得多。落盘时已经写好 `first_input` 标题（用户原话前 57 字，见 `helpers/project.ts` 的 `titleFromInput`），所以生成失败不是「没标题」，只是标题退回朴素版。同仓库已有的正确范式：`goal-summary-title.ts` 的兜底用 `objective`（用户自己的话），且**只在出错时**兜。会话标题此前是唯一的反例。

D3｜**裸文本路径收窄为兼容路径。**
不按 JSON 交付的模型仍要给机会（小模型可能永远学不会 JSON），但必须同时满足：整段回复只有一个非空行、不含句末标点、清洗后不超过 40 字。任何一条不满足都视为「这不是标题」而非「标题不好看」。

D4｜**一次纠错重试，不跨轮扩权。**
被拒后在同一 sidecar 内补一轮对话再问一次（回显上一轮回复 + 一句纠正指令）。重试次数固定为 2，共享同一个 60 秒 abort signal，不延长总时长，也不放宽 `turnNumber === 0` 门槛（否则长期失败的模型每轮都多付一次调用）。

D5｜**降发生率的请求形态改造，但不当保证用。**
- 指令后置：query 用 `<query>` 包裹，末尾再要求「只输出 JSON」，让格式要求拿到最后一句话语权；
- 输出预算从统一的 5000 收到 512（保留推理 token 余量，见 §8 遗留）；
- 模型声明 `supportsJsonSchemaOutput` 时附带 `responseJsonSchema`，把格式约束下沉到协议层；
- 首行保持 `Generate a concise title for this coding session.` 不变，供 prompt-trajectory 等既有识别逻辑使用。

## 3. 行为

### 3.1 一次生成窗口内的顺序

```
user 首条 query 落库
  └─ maybeStartSessionTitleGeneration（turnNumber===0、非 custom、非子会话）
       └─ attempt 1: system + <query>（+schema，若模型支持）
            ├─ finishReason 为 length                          → 拒绝（truncated_reply）
            ├─ 返回 tool calls                                  → 放弃（tool_calls_returned，不重试）
            ├─ 解析成功                                         → 落库，结束
            └─ 解析被拒 ──→ attempt 2: 追加 assistant 回显 + 纠正指令
                              ├─ 解析成功                       → 落库，结束
                              └─ 再被拒                         → 放弃，保留 first_input
```

两次尝试各自产生独立的 `ModelRequest` / `ModelComplete` 事件与用量记录（成本可审计）。

### 3.2 解析与校验

| 情况 | 判定 |
| --- | --- |
| 去掉 `<think>` 块后为空 | 拒绝 `empty_reply` |
| 整段是 JSON，或整段被 ```` ```json ```` 围栏包住，且 `title` 是字符串 | 接受（结构化路径），清洗后超过 60 字按字符截断 |
| `finishReason` 指示触顶（`length` / `max_tokens`） | 拒绝 `truncated_reply`（被截断的文本不可信，尤其可能截掉后半句） |
| 非 JSON 且非空行数 ≠ 1 | 拒绝 `multi_line_reply`（真实标题永远单行） |
| 非 JSON、单行、结尾是 `. 。 ! ！ ? ？ ; ； : ：` | 拒绝 `sentence_like_reply` |
| 非 JSON、单行、清洗后 > 40 字 | 拒绝 `too_long_reply` |
| 清洗后不含任何字母/数字/汉字 | 拒绝 `empty_title` |

清洗顺序：去 `#` 前缀 → 去首尾引号与书名号 → 去尾部句读标点 → 折叠空白。

### 3.3 落库

不变：仍走 `persistGeneratedSessionTitle`（`expectedTitleSources` 守卫、首条 query 编辑抑制、`titleSource=generated`、`sessionTitleUpdated` 事件）。

## 4. 所有权与不变式

- **标题文本的唯一可信来源**：结构化交付的 JSON，或形状校验通过的裸单行。任何「从对话回复里截一段」的路径都不允许产生标题。
- **模型调用与标题验收的唯一所有者**是 `title-generation-sidecar.ts`：调用编排在上半段，提示词与验收解析集中在文件末尾「提示词与标题验收」段（纯函数、无状态）。不拆成独立文件——CLI 属未受管模块，新建文件会触发架构门禁，且验收逻辑与调用编排本就是同一职责。
- 不变式 1：`titleSource=generated` 的标题要么来自 JSON，要么来自通过 `MAX_BARE_TITLE_CHARS` / 单行 / 无句末标点三重校验的文本。
- 不变式 2：解析拒绝**不写库、不发事件**，`first_input` 标题原样保留。
- 不变式 3：一次生成窗口内最多 2 次模型调用，共享一个 abort signal。

## 5. 失败语义

| 失败 | 结果 |
| --- | --- |
| 两次都解析失败 | 保留 `first_input`；`session_title_generation.skipped` 记 `reason=rejected:<原因>` |
| 返回 tool calls | 放弃，不重试（`tools: []` 下出现即属异常），记 `tool_calls_returned` |
| 请求异常 | 记 `session_title_generation.failed` + 用量记录 `status=error`，不影响主 turn |
| 超时 | 同上；abort 覆盖两次尝试的总时长 |
| `/goal` 首轮 | 空响应时按既有 `persistFallbackGoalSummaryTitle(objective)` 兜底，行为不变 |

## 6. 迁移边界

- 不改 `titleGeneration` 配置面（`enabled` / `modelSelection` / `timeoutMs`），不新增 UI。
- 不改 `titleSource` 枚举与历史数据；已落库的坏标题不自动重写（回填是独立数据任务，另议）。
- `normalizeTitleInput` / `buildTitleMessages` / 验收解析均留在 `title-generation-sidecar.ts`，其对外导出面不变（`normalizeTitleInput` 仍由该文件导出，两个调用方无需改导入）。
- `MODEL_TEXT` 事件的 `messages` 字段内容随提示词改造而变，属预期变更；首行文本保持不变。

## 7. 验收

1. 假模型返回一段对话式回答（多行、含句末标点）→ 两次尝试后不落库，会话标题仍是用户原话。
2. 假模型第一轮答非所问、第二轮返回 JSON → 标题落库，且产生 2 条 `ModelRequest` 事件。
3. 假模型返回单行短标题（无 JSON） → 接受为 `generated`。
4. 假模型返回 `finishReason=length` 的截断文本 → 拒绝，不落库。
5. `goal-summary-title` 的兜底与重试共用同一解析器，行为与本文一致。

## 8. 遗留

- **输出预算 512 与推理 token 的耦合**：部分 provider 的推理 token 计入 `max_completion_tokens`，压得过低会先把内容挤空。512 是当前折中；若实测某 provider 频繁 `empty_reply`，按 provider 能力位分支，不全局抬高。
- **历史坏标题回填**：数据任务，与代码解耦，未在本轮处理。
- **跨轮补生成**：`sessionTitleGenerationAttempted` 仍是「一次机会」，只在窗口内重试一次。放宽到后续轮次需要同时解决「永久失败模型每轮多付一次调用」，未做。
