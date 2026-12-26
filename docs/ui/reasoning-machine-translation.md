# 思考过程机器翻译：调研结论与方案（未实现）

状态：调研 / 待评审。本文只做结论与设计，不含代码改动。

> 产品决策已定（2026-12-26）：只做显示层、不覆盖 TUI、译文不持久化、公共翻译端点、启发式判定不调模型、只在展开时翻译，并另提供「让模型用回复语言思考」对照选项。可执行规格见 [reasoning-translation spec](file:///e:/ZCode/packages/ui/spec/reasoning-translation.md)；本文保留调研证据与备选方案对比。

主责包：`packages/ui`（显示层）。涉及其它包：`packages/shared`（设置字段与服务通道）、`packages/services`（Host 侧翻译服务与出站网络）、`packages/desktop`（Host 装配与手机 allowlist）；`apps/zcode-cli` 只作为链路上游被读取，本方案不改它。

---

## 1. 结论摘要

1. **链路已经很干净**：`reasoning` 是协议一等公民，从 provider 的 AI SDK chunk 一路走到 renderer 的 `ReasoningRow.text`，中间在 CLI 被投影成 `row.appended(kind:"reasoning")` + `row.delta(path:"text")` 增量。
2. **推荐插在 renderer 显示层**（`packages/ui`），网络与缓存下沉到 Host 侧的 `ITranslationService`。理由：原文与模型上下文零污染、桌面/手机同源、开关不跨进程、失败天然可退回原文。
3. **开关归 `AppSettings`（用户级、renderer 读、不参与协议与持久化消息）**，与现有 `messageStreamShowReasoning` 完全同构（[message-stream-display-settings.md](message-stream-display-settings.md) 已确立"只裁剪 UI 渲染"的原则）。
4. **DSH（DeepSeek Harness）已有官方实现可对标**：官方 `translator` 服务 + `client-ui-cot-translation` GUI 插件 + bundle 默认关闭；显示层翻译、原文永久保留、段落级分片、只翻已展开的行、结果按 Session 持久化复用。
5. **仓库内可复用的三块能力**：`workspace/generateText` 一次性模型调用（已有 querySource/取消/代理）、`nodeApiNetwork` 的 undici + 代理/自定义 CA 出站、`settingsPageHelpers.tsx` 的显示开关行。
6. **最大风险不是技术，是隐私与成本**：思考原文常含代码片段与内部细节，一旦外发就必须显式告知；同时长思考会产生多次翻译调用。

---

## 2. 现状：思考内容的数据链路

### 2.1 链路图（含类型与落点）

```text
provider（Anthropic thinking / OpenAI reasoning / Gemini thought ...）
  │  AI SDK fullStream: reasoning-start / reasoning-delta / reasoning-end
  ▼
adapters 归一化        apps/zcode-cli/packages/adapters/src/model/runner-normalization.ts:156-177
  │  ModelStreamEvent { type:"reasoning_start"|"reasoning_delta", text, id }
  ▼
canonical session event  SessionEventType.ModelStreaming（payload.kind = reasoning_*）
  │  shared 协议：packages/shared/src/zcode-protocol/index.ts:1465-1492
  ├─────────────► 持久化：assistant message part { type:"reasoning", text }
  ▼
V4 产品投影            apps/zcode-cli/packages/bootstrap/src/zcode-protocol-v4/product-projection.ts:3603-3648
  │  row.appended { kind:"reasoning", text:"", state:"streaming" }   同文件 3801-3828
  │  row.delta   { path:"text", append }                            同文件 3622-3634
  ▼
传输                   packages/server/src/stdio.ts / http.ts、packages/zcode-server-cli/src/server-core/http.ts、
                       packages/desktop/src/host/index.ts（按 clientMode 分支）
  ▼
客户端快照归约          packages/shared/src/zcode-protocol-v4/apply.ts:39-65,113-120
  │  ReasoningRow { text, state, durationMs, assistantResponseId }
  ▼
渲染                   packages/ui/src/v4/ConversationRowView.tsx:2751-2757 → 1872-1905（ReasoningRowView）
                       packages/ui/src/components/ai-elements/reasoning.tsx:73-220（折叠/展开）
                       同文件 270-422（折叠头 + 流式单行摘要）、429-481（展开正文，纯文本 pre-wrap）
```

冷恢复走同一投影：`transcript-hydration.ts:795-824` 把持久化的 `type:"reasoning"` part 反向合成为 `reasoning_start/delta/end`，再由投影生成同一套 `ReasoningRow`（同文件 1349-1351 有相关注释）。**这意味着：任何在投影层做的改写，历史与实时会走同一份代码；任何在 renderer 做的改写，只影响显示。**

### 2.2 关键事实（影响方案选择）

| 事实                                                                                       | 依据                                                                                                                                |
| ------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------- |
| 思考内容在协议里是独立的流式轨道（`reasoning_start/delta/end`），与正文 `text_*` 平行      | [index.ts](file:///e:/ZCode/packages/shared/src/zcode-protocol/index.ts#L1465-L1492)                                                |
| 消息 part 级增量也区分字段：`field: "text" \| "reasoning" \| "input" \| "output"`          | [index.ts](file:///e:/ZCode/packages/shared/src/zcode-protocol/index.ts#L1785-L1792)                                                |
| V4 投影把一段 reasoning 收敛成**一个** `ReasoningRow`，流式期只追加 `text`                 | [product-projection.ts](file:///e:/ZCode/apps/zcode-cli/packages/bootstrap/src/zcode-protocol-v4/product-projection.ts#L3603-L3648) |
| renderer 拿到的就是**已累计的整段文本**（`row.text`），不是 chunk 流                       | [apply.ts](file:///e:/ZCode/packages/shared/src/zcode-protocol-v4/apply.ts#L113-L120)                                               |
| 展开正文是**纯文本**渲染（`whitespace-pre-wrap`），不走 Markdown 解析                      | [reasoning.tsx](file:///e:/ZCode/packages/ui/src/components/ai-elements/reasoning.tsx#L466-L475)                                    |
| 折叠态展示"最后一非空行"作为流式摘要                                                       | [reasoning.tsx](file:///e:/ZCode/packages/ui/src/components/ai-elements/reasoning.tsx#L240-L251)                                    |
| 行渲染上下文已带 `sessionId` / `workspacePath` / `workspaceIdentity`，可直接发起 Host 调用 | [conversationRowContext.ts](file:///e:/ZCode/packages/ui/src/v4/conversationRowContext.ts#L40-L86)                                  |
| 已有"只影响渲染"的显示开关先例，并明确"不改 CLI projection / snapshot / 持久化消息"        | [message-stream-display-settings.md](file:///e:/ZCode/docs/ui/message-stream-display-settings.md#L26-L28)                           |
| TUI 也会渲染 thought 块（`type:"thought"`），renderer 侧方案覆盖不到                       | [app-transcript-stream.ts](file:///e:/ZCode/apps/zcode-cli/packages/tui/src/app-transcript-stream.ts#L134-L185)                     |

---

## 3. DSH（DeepSeek Harness）是怎么做的

DSH 用三个包组合，默认关闭（发布的 profile 里 disabled）：

| 层   | 包                                                        | 职责                                                      |
| ---- | --------------------------------------------------------- | --------------------------------------------------------- |
| 服务 | `@deepseek-ai/dsh-experimental-translator`                | Provider 协议、网络限额、按 Session 持久化 request/result |
| GUI  | `@deepseek-ai/dsh-experimental-client-ui-cot-translation` | 设置项、段落调度、显式原文/译文切换、当前显示缓存         |
| 装配 | `@deepseek-ai/dsh-experimental-cot-translation-bundle`    | 同时插入上面两者，默认 Bing + 界面语言                    |

行为要点（可直接照抄的决策）：

1. **纯显示层**：译文只改客户端显示投影，**不替换 Session 事件，也不进主模型输入**；原文视图永远可切回。
2. **按需触发**：只有用户**展开** Think 行才开始翻译，折叠态与折叠摘要保持原文。这同时压住了成本与首屏延迟。
3. **分段翻译**：翻译"已完成的段落"和"流式长段落里达到请求长度的前缀"，**未完成的尾巴保留原文**。请求上限 `maxTextChars = 4000`（UTF-16 code unit），响应上限 1 MiB，匿名请求 10s 超时、付费 60s。
4. **Provider 可插拔**：默认 Bing（Edge 浏览器的匿名翻译端点，JSON POST），可选 Google（`translate_a/single`，form POST gtx），以及符合条件的付费 `deepseek-flash`（thinking 关闭、独立 query、不带主对话历史）。
5. **不自动 fallback**：Provider 失败就保留原文并提供 Retry，绝不换一个服务偷偷重发（隐私与可解释性）。
6. **取消语义明确**：收起、换 Provider/语言、停用插件都会取消在途请求并丢弃迟到结果。
7. **结果持久化复用**：按「原文精确文本 + 源/目标语言 + Provider + 翻译规则」做键，成功结果写进 Session 的 plugin record，折叠、刷新、Host 重启后都能复用；失败的尝试不写结果。
8. **已知限制**：匿名端点可能限流/失效；翻译可能破坏 Markdown 与代码格式；折叠摘要仍是原文；Session 日志越长，缓存查找越慢（每次全量扫）。

来源：

- [dsh-experimental-cot-translation-bundle](https://www.npmjs.com/package/@deepseek-ai/dsh-experimental-cot-translation-bundle)
- [client-ui-cot-translation README](https://raw.githubusercontent.com/deepseek-ai/deepseek-harness/b830ec950faba0a46dda564be3e2d854afed94f1/packages/experimental/client-ui-cot-translation/README.md)
- [translator README](https://raw.githubusercontent.com/deepseek-ai/deepseek-harness/b830ec950faba0a46dda564be3e2d854afed94f1/packages/experimental/translator/README.md)
- [DSH 中文社区：思考内容翻译](https://dshx.dev/docs/internals/translation/)

社区还有几个同类插件（`dsh-think-translate`、`dsh-cot-en2cn`、`dsh-prompt-translation`、`deepseek-harness-zh-cn`），玩法一致：**Web 端显示层追加译文，不动 transcript**；其中 `deepseek-harness-zh-cn` 提供了"另一条路"——用 `AGENTS.md` 直接要求模型用中文思考和回答（零翻译开销，但改的是模型行为，不是显示）。

---

## 4. 仓库内已有的可复用能力

| 能力                                                         | 位置                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             | 能否直接用于思考翻译                                                                                                                                                                                                                                                                             |
| ------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 一次性模型调用（不建会话、可取消、带 querySource）           | 协议 [`workspace/generateText`](file:///e:/ZCode/packages/shared/src/zcode-protocol/index.ts#L2752-L2801)、Host 实现 [zcodeAgentService.ts](file:///e:/ZCode/packages/services/src/zcode-agent/zcodeAgentService.ts#L6471-L6527)                                                                                                                                                                                                                                                                                                 | **能**。这正是 Git 提交信息生成用的通道：[gitCommitMessageGenerator.ts](file:///e:/ZCode/packages/services/src/git/gitCommitMessageGenerator.ts#L30-L38)、装配在 [node.ts](file:///e:/ZCode/packages/services/src/node.ts#L3044-L3067)。支持 `prompt/messages/maxOutputTokens/operationId(取消)` |
| 出站 HTTP（代理、noProxy、自定义 CA）                        | [nodeApiNetwork.ts](file:///e:/ZCode/packages/services/src/providers/api/nodeApiNetwork.ts#L1-L135)                                                                                                                                                                                                                                                                                                                                                                                                                              | **能**。若接入 Bing/Google 匿名端点，走这里而不是裸 `fetch`                                                                                                                                                                                                                                      |
| CLI 内部"辅助小模型"调用范式（低推理档、限输出、独立 trace） | [title-generation-sidecar.ts](file:///e:/ZCode/apps/zcode-cli/packages/core/src/runtime/methods/title-generation-sidecar.ts#L31-L51)、[auxiliary-model-options.ts](file:///e:/ZCode/apps/zcode-cli/packages/core/src/model/auxiliary-model-options.ts#L3-L14)、spec [session-title-generation.md](file:///e:/ZCode/apps/zcode-cli/packages/core/spec/session-title-generation.md)                                                                                                                                                | **设计可借鉴**（默认低档位、限 tokens、独立 querySource），但落地在 Host 侧更简单                                                                                                                                                                                                                |
| Host 服务注册与服务通道                                      | [channels.ts](file:///e:/ZCode/packages/shared/src/channels.ts#L108)、[descriptors.ts](file:///e:/ZCode/packages/services/src/descriptors.ts)、[node.ts](file:///e:/ZCode/packages/services/src/node.ts)                                                                                                                                                                                                                                                                                                                         | **能**，新增 `ITranslationService` 的标准路径                                                                                                                                                                                                                                                    |
| 手机远控服务白名单                                           | [windowHostAttachmentRpcPolicy.ts](file:///e:/ZCode/packages/desktop/src/host/windowHostAttachmentRpcPolicy.ts#L21-L90)                                                                                                                                                                                                                                                                                                                                                                                                          | **必须改**，否则手机调用超时/fail-closed                                                                                                                                                                                                                                                         |
| 显示类开关的完整落点                                         | 字段 [protocol.ts](file:///e:/ZCode/packages/shared/src/protocol.ts#L355-L359) / schema [validationAppSettings.ts](file:///e:/ZCode/packages/shared/src/validationAppSettings.ts#L585-L586)、UI 写入 [useSettingService.ts](file:///e:/ZCode/packages/ui/src/hooks/useSettingService.ts#L114-L121)、设置行 [settingsPageHelpers.tsx](file:///e:/ZCode/packages/ui/src/settingsPageHelpers.tsx#L1198-L1213)、搜索索引 [settingsSearchIndex.ts](file:///e:/ZCode/packages/ui/src/settings-search/settingsSearchIndex.ts#L190-L201) | **直接照抄这套模板**                                                                                                                                                                                                                                                                             |
| 回复语言（让模型直接说中文）                                 | [agent-reply-language.md](file:///e:/ZCode/docs/i18n/agent-reply-language.md)、[zcodeAgentService.ts](file:///e:/ZCode/packages/services/src/zcode-agent/zcodeAgentService.ts#L3174-L3189)                                                                                                                                                                                                                                                                                                                                       | **不是替代品**：它改的是回答语言与模型行为，不翻思考；但可作为"零成本方案"一并提供给用户                                                                                                                                                                                                         |
| UI 多语言                                                    | `packages/ui/src/i18n/locales/*`（9 种）                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         | 新增文案需同步全部语言包                                                                                                                                                                                                                                                                         |

**结论：不需要新引第三方翻译库**。要么复用自家模型通道（`workspace/generateText`），要么复用 `nodeApiNetwork` 打公共端点，两条都能落地。

---

## 5. 插入层怎么选

三种位置的差异集中在四个维度：**流式增量怎么做、并发与延迟、失败兜底、覆盖面（桌面/手机/TUI/分享）**。

| 维度            | A. CLI / runtime（投影层）                                                   | B. Host（CLI 与 renderer 之间）                                 | C. Renderer 显示层（推荐）                          |
| --------------- | ---------------------------------------------------------------------------- | --------------------------------------------------------------- | --------------------------------------------------- |
| 改哪里          | `product-projection.ts` 的 `reasoning_start/delta/end` 分支                  | `packages/desktop/src/host/index.ts` + `packages/server` 转发层 | `packages/ui` 的 `ReasoningRowView` + 新 hook       |
| 流式增量        | 最自然：delta 进来就地翻。但译文要"改写历史"，必须自己维护译文轨道与原文轨道 | 需要拦 frame 的 `row.delta` 并改写，破坏"投影是唯一事实"的语义  | 行文本已在手，按段落切分即可；不需要理解 delta 语义 |
| 并发/延迟       | 在会话主进程里加网络调用，可能拖慢模型流；且一个 CLI 进程服务多个 workspace  | 位置合理，但要自己做 frame 缓冲与背压                           | 与主流程完全解耦；慢只慢在思考块自己                |
| 失败兜底        | 翻译失败会污染 projection 输出，需要额外"原文轨道"标记                       | 需要协议层表达"这是译文"                                        | 失败即不显示译文，原文天然在                        |
| 原文/上下文污染 | **有风险**：投影结果会进快照、进分享、可能被再次读取                         | 中                                                              | **零**：持久化消息、模型上下文、会话分享都不受影响  |
| 覆盖面          | 桌面 + 手机 + **CLI TUI**                                                    | 桌面 + 手机                                                     | 桌面 + 手机；**不含 TUI**                           |
| 开关传递        | 要走 Host→CLI 反向读取（同回复语言那套 plumbing）                            | 走 Host                                                         | 设置快照直接可读，零 plumbing                       |
| 复杂度          | 高（改核心投影，回归面最大）                                                 | 中高                                                            | 低到中                                              |

### 推荐：C（renderer 显示层）+ Host 侧服务承载网络与缓存

理由：

- 与仓库既有原则一致——显示类设置"只裁剪 UI 渲染，不改 projection / snapshot / 持久化消息"（[message-stream-display-settings.md](file:///e:/ZCode/docs/ui/message-stream-display-settings.md#L26-L28)）。
- 与 DSH 的成熟实现同构，风险与限制都已被验证过一遍。
- 桌面与手机共用 `packages/ui`，只写一份；`sessionId`/`workspacePath` 已在行上下文里（[conversationRowContext.ts](file:///e:/ZCode/packages/ui/src/v4/conversationRowContext.ts#L40-L86)）。
- 失败语义最简单：没有译文就显示原文，不需要在协议里表达"部分翻译"。

**已知取舍**：TUI 不会被翻译。若产品要求 CLI TUI 也翻，只能回到 A（投影层），并在那时另立 spec 说明"翻译结果不进持久化消息"的边界——不要两边都做。

---

## 6. 推荐方案细节

### 6.1 时序

```text
用户展开 Think 行
   │
   ▼
ReasoningRowView（或新 hook）判定：开关开 && 目标语言 ≠ 原文语言 && 行已展开
   │  从 row.text 按段切分：已完成段落 + 达到长度的前缀；未完成尾巴留原文
   ▼
ITranslationService.translate({ text, targetLanguage, sessionId?, workspaceKey? , operationId })
   │   ← RPC（桌面本机 / 手机经 attachment）
   ▼
Host 侧 translationService
   ├─ 缓存命中（原文 hash + 目标语言 + provider）→ 直接返回
   ├─ 未命中 → single-flight 合并同文本并发
   ├─ provider = "model"：zcodeAgentService.generateWorkspaceText(querySource:"reasoning_translation", maxOutputTokens 受限)
   └─ provider = "bing"/"google"：nodeApiNetwork（受 httpProxy / noProxy / httpProxyCaCertPath 设置影响）
   ▼
返回纯文本 → renderer 本地缓存（Map<fragmentKey, string>）→ 渲染
```

### 6.2 分片与增量（关键实现约束）

- **切分单位是段落**（`\n\n` 与单换行兜底），不切句子。理由：思考流里句子常被截断，句子级切分会得到语法破碎的译文。
- **未完成尾巴不翻**。只有 `row.state === "complete"` 时才把最后一段一并提交。
- **单次上限**设常量（建议 3000–4000 UTF-16 code unit，对齐 DSH 的 4000），超长段落按该上限再切。
- **段落顺序保持**：并发请求可以并行，但渲染必须按段落下标拼接，避免乱序。
- **不在流式期逐 token 重译**：`row.delta` 每来一次就重发请求会产生 O(n²) 调用量。

### 6.3 并发、延迟与成本

| 问题                            | 处理                                                                                        |
| ------------------------------- | ------------------------------------------------------------------------------------------- |
| 长思考一次几十段                | 每行串行调度、跨行最多 2–3 个并发；用 `AbortController` 在收起/卸载时取消                   |
| 反复展开同一行                  | renderer 内存缓存（按行的内容 hash），Host 侧再做一层 LRU                                   |
| 多端（桌面 + 手机）看到同一会话 | Host 缓存即天然去重；相同文本走 single-flight                                               |
| 模型通道慢（秒级）              | 译文允许"后到"，原文始终先显示；不要用 loading 遮住原文                                     |
| token 成本                      | 允许用户在设置里选 provider；默认建议走"公共翻译端点"这类廉价通道，模型通道作为可选高质量项 |

### 6.4 失败与兜底（按 DSH 口径）

| 场景                                     | 行为                                                       |
| ---------------------------------------- | ---------------------------------------------------------- |
| 网络/限额/超时                           | 保留原文，行内给一个"重试"入口；**不自动换 provider 重发** |
| 目标语言不被支持                         | 同失败处理，记录一次 warn 日志（不含原文）                 |
| 会话/工作区无凭据（R3 远端、Web+Server） | fail-closed：直接不显示译文入口或显示"当前环境不可用"      |
| 用户收起                                 | 取消在途请求，丢弃迟到结果                                 |
| 关闭开关                                 | 立刻移除所有译文与工具栏，取消全部在途请求                 |
| 原文变化（同一 row 继续流式）            | 已译段落结果按段落文本 hash 复用，只有新增段落需要翻译     |

### 6.5 隐私

思考原文可能包含代码、路径、内部地址。必须做到：

- 首次开启时明确告知"思考内容会发送到 X 服务"，并在设置项描述里常驻这句话。
- 日志只记目标语言、provider、片段长度、耗时、失败分类，**不记原文与响应正文**（对齐 DSH 的诊断口径）。
- 不把译文写进 session 存储、会话分享、模型上下文。

---

## 7. 状态与开关归属

### 7.1 归 `AppSettings`（用户级），不归 workspace / 会话

- 与 `messageStreamShowReasoning` 同级同构：字段声明 [protocol.ts](file:///e:/ZCode/packages/shared/src/protocol.ts#L355-L359)、schema [validationAppSettings.ts](file:///e:/ZCode/packages/shared/src/validationAppSettings.ts#L585-L586)（`optional` 版本在 703-704）。
- 默认 `false`，**不需要迁移标记**（只有"改默认值把老用户关掉的功能打开"才需要 `*MigrationInitialized`，见 [同文件 289-303](file:///e:/ZCode/packages/shared/src/validationAppSettings.ts#L289-L303)）。
- 持久化走 `settingService`（`setting.json`）；桌面额外 `platform.syncAppSettings` 广播，Web 远控读 Host 的同一份设置——两条链路都不需要新协议。
- 不要按 workspace 存：翻译是"读者偏好"，不是项目事实；按 workspace 存会引入"换项目就变语言"的费解行为。

建议字段（命名待定）：

```ts
/** 是否在消息流中机器翻译模型思考过程。只影响渲染，不改原文与模型上下文。 */
reasoningTranslationEnabled?: boolean;
/** 目标语言；"auto" 跟随界面语言（默认）。 */
reasoningTranslationTargetLanguage?: "auto" | string;
/** 翻译服务；默认走廉价公共端点，可选复用当前模型。 */
reasoningTranslationProvider?: "default" | "model";
```

### 7.2 UI 入口

- **一级入口（开关）**：设置 › Agent 能力 › 行为与工具，紧跟"显示思考过程"下面一行，照 [settingsPageHelpers.tsx:1198-1213](file:///e:/ZCode/packages/ui/src/settingsPageHelpers.tsx#L1198-L1213) 的 `SettingsRow + Switch` 写法；同一处补 [settingsSearchIndex.ts:190-201](file:///e:/ZCode/packages/ui/src/settings-search/settingsSearchIndex.ts#L190-L201) 与 9 个语言包文案。
- **二级形态（目标语言 / 服务）**：不要在开关下面直接堆两个下拉。按分层原则：开关行内保留一个"目标语言：跟随界面语言"的次要按钮，点开 popover 才出现语言与服务选择——默认界面保持一行。
- **三级形态（行内工具栏）**：译文显示时，在思考块内容区顶部给一个"原文 / 译文"切换（复用 [reasoning.tsx](file:///e:/ZCode/packages/ui/src/components/ai-elements/reasoning.tsx#L429-L481) 的 content 容器，不新建折叠组件）。行级视图状态是 renderer 局部状态，**不落盘、不进 store 持久化**。

---

## 8. 需要改动的模块清单（按推荐方案 C）

| #   | 文件 / 包                                                                                                                                                                                                                                        | 改动                                                                                                                                                                                       |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 1   | [packages/shared/src/protocol.ts](file:///e:/ZCode/packages/shared/src/protocol.ts#L355)                                                                                                                                                         | `AppSettings` 增加 3 个字段与注释                                                                                                                                                          |
| 2   | [packages/shared/src/validationAppSettings.ts](file:///e:/ZCode/packages/shared/src/validationAppSettings.ts#L585)                                                                                                                               | 默认值 + 可选 patch 段（703 附近）                                                                                                                                                         |
| 3   | [packages/shared/src/channels.ts](file:///e:/ZCode/packages/shared/src/channels.ts#L108)                                                                                                                                                         | 新增 `ServiceChannels.ReasoningTranslation`                                                                                                                                                |
| 4   | `packages/services/src/reasoning-translation/contract.ts`（新）                                                                                                                                                                                  | `IReasoningTranslationService`：`translate` / `cancel` / `getCapabilities`；输入输出用可运行时校验的 schema                                                                                |
| 5   | `packages/services/src/reasoning-translation/reasoningTranslationService.ts`（新）                                                                                                                                                               | 分片校验、provider 选择、single-flight、LRU、超时与错误分类（参考 [gitCommitMessageGenerator.ts](file:///e:/ZCode/packages/services/src/git/gitCommitMessageGenerator.ts) 的依赖注入形态） |
| 6   | [packages/services/src/node.ts](file:///e:/ZCode/packages/services/src/node.ts#L3044)                                                                                                                                                            | 装配服务：注入 `zcodeAgentService.generateWorkspaceText`（model provider）与 [nodeApiNetwork](file:///e:/ZCode/packages/services/src/providers/api/nodeApiNetwork.ts)（公共端点 provider） |
| 7   | `packages/services/src/index.ts`                                                                                                                                                                                                                 | 导出新服务与类型                                                                                                                                                                           |
| 8   | [packages/desktop/src/host/windowHostAttachmentRpcPolicy.ts](file:///e:/ZCode/packages/desktop/src/host/windowHostAttachmentRpcPolicy.ts#L21-L78)                                                                                                | 手机 allowlist 增加该通道（否则手机端 fail-closed）                                                                                                                                        |
| 9   | `packages/desktop/src/host/index.ts`                                                                                                                                                                                                             | 确认窗口 Host 注册了新服务（`createLocalServices` 旁路）                                                                                                                                   |
| 10  | `packages/ui/src/hooks/useReasoningTranslation.ts`（新）                                                                                                                                                                                         | 段落切分调度、按行内容 hash 的本地缓存、取消、失败态                                                                                                                                       |
| 11  | [packages/ui/src/v4/ConversationRowView.tsx](file:///e:/ZCode/packages/ui/src/v4/ConversationRowView.tsx#L1872-L1905)                                                                                                                            | `ReasoningRowView` 接入译文视图 + 原文/译文工具栏；复用现有 `Reasoning` / `ReasoningContent`                                                                                               |
| 12  | [packages/ui/src/v4/conversationRowContext.ts](file:///e:/ZCode/packages/ui/src/v4/conversationRowContext.ts#L40-L86)                                                                                                                            | 视实现方式决定是否把偏好推进上下文（更倾向由 hook 直接读设置快照，避免 prop drilling）                                                                                                     |
| 13  | [packages/ui/src/settingsPageHelpers.tsx](file:///e:/ZCode/packages/ui/src/settingsPageHelpers.tsx#L1198) + [settingsSearchIndex.ts](file:///e:/ZCode/packages/ui/src/settings-search/settingsSearchIndex.ts#L190) + `i18n/locales/*.ts`（9 份） | 开关行、搜索索引、文案                                                                                                                                                                     |
| 14  | `docs/ui/message-stream-display-settings.md` 或新增 spec                                                                                                                                                                                         | 记录"翻译是显示层、不改原文与模型上下文"的不变量与失败语义                                                                                                                                 |
| 15  | 测试                                                                                                                                                                                                                                             | 单测：切分、缓存键、取消、失败不重发；E2E：展开触发→译文出现→切原文→收起取消；关闭开关后不再发请求                                                                                         |

**不需要改**：`apps/zcode-cli` 的任何投影代码、`zcodeSessionProjection`、`conversation-share` 投影（译文不在行数据里，导出自然干净）。

---

## 9. 风险

| 风险                        | 说明                                           | 缓解                                                      |
| --------------------------- | ---------------------------------------------- | --------------------------------------------------------- |
| 隐私外发                    | 思考原文常含代码与内部细节                     | 首次开启显式告知 + 常驻描述；日志不含原文；允许关闭       |
| 成本                        | 长思考多段 → 多次调用                          | 只翻展开行、段落级、上限、缓存、single-flight             |
| 译文与原文错位              | 流式期译文必然滞后                             | 不改原文区，译文独立呈现；未完成尾巴留原文                |
| 格式破坏                    | 思考里偶有 Markdown / 代码片段                 | 说明"格式重要时切回原文"（DSH 同样如此）                  |
| 公共端点不可用              | Bing/Google 匿名端点无 SLA，国内连通性依赖网络 | 失败即原文 + 重试；不做自动 fallback                      |
| 手机端不可用                | RPC allowlist 默认 fail-closed                 | 显式加白名单；不可用时只显示原文，不弹错                  |
| R3 远端 / Web+Server 无凭据 | 走模型通道会失败                               | `getCapabilities()` 先探测，不可用则不显示入口            |
| TUI 不覆盖                  | renderer 方案天然不含 TUI                      | 明示范围；若必须覆盖则改走方案 A，二选一                  |
| 长会话性能                  | 每行都要算段落与 hash                          | 只对 `state==="streaming"` 与"已展开"的行工作；卸载即释放 |

---

## 10. 待确认问题

1. **目标语言**：跟随界面语言（`auto`）够不够？还是允许独立指定（例如界面中文、译文英文）？
2. **服务**：优先"公共翻译端点（便宜、快、质量中等）"还是"复用用户已配置的模型（质量高、慢、花钱）"？是否两者都要？
3. **是否要持久化译文**：仓库当前没有 DSH 那种"session 内 plugin record"机制，做持久化需要新增 Host 侧存储（sqlite 表或 KV）。第一期是否接受"重开会话重新翻译"？
4. **覆盖范围**：TUI 是否在需求内？（决定 C 还是 A）
5. **语言检测**：是否只在"原文语言 ≠ 目标语言"时才翻译？检测用启发式还是让模型判断（后者又是一次调用）？
6. **首屏行为**：是否需要"自动展开并翻译"？默认建议不要——思考块自动展开会持续挤压正文（[ConversationRowView.tsx:1880-1884](file:///e:/ZCode/packages/ui/src/v4/ConversationRowView.tsx#L1880-L1884) 的注释记录过这个交互教训）。
7. **开关默认值**：建议默认关（与 DSH 一致），首启引导一次。
8. **是否同时提供"让模型直接用中文思考"**（回复语言那套零成本手段）作为对照选项？两者定位不同，不宜混在一个开关里。

---

## 11. 建议分期

| 期  | 内容                                                                                  | 价值                           |
| --- | ------------------------------------------------------------------------------------- | ------------------------------ |
| P1  | 设置开关（默认关）+ Host `translate` + 公共端点 provider + 段落级调度 + 原文/译文切换 | 跑通闭环，成本可控，风险面最小 |
| P2  | 模型 provider（`workspace/generateText`）、Host 侧 LRU、single-flight、失败重试入口   | 质量与稳定性                   |
| P3  | 持久化译文（Host 存储）、语言检测、二级设置（目标语言/服务选择面板）                  | 体验收口                       |

P1 结束后再决定是否要为 TUI 走投影层方案——不要让两个位置同时存在两套翻译路径。
