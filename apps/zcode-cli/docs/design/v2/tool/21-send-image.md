# SendImage：AI 向消息流发送图片

> 主责包：`apps/zcode-cli`（`@zcode/core` 工具与运行时、`@zcode/bootstrap` V4 投影与附件授权）。
> 涉及其它包：`@zcode/contracts`（工具 schema 与 display 类型）、`@zcode/shared`（v3 / v4 协议 display schema、Markdown artifact 图片解析）、`@zcode/ui`（工具卡 renderer）、`@zcode/services`（会话分享公开投影）。

## 背景与问题

AI 助手目前没有稳定动作能把一张图片“发给用户看”：

- 助手消息协议只有文本和工具调用，没有助手图片字段。
- UI 已经支持 assistant Markdown 里的 `![alt](zcode-artifact://<sessionId>/<artifactId>)`：`MarkdownImage` 经 `readAttachment`（`attachment/read`）读取并渲染缩略图、连续画廊和全屏预览；`v4-gateway` 的 `resolveReadableMediaAttachment` 已放行当前 session 的 `assistantText` 行中真实出现的 session artifact 引用。
- 工具结果里的图片只有 `node_repl_images`（Node REPL / Browser / CUA），只在工具卡里展示，且受 2 张、单张 200 KiB inline base64 限制。
- 让模型自己写工作区相对路径 `![alt](chart.png)` 依赖模型自觉，且本地路径读取（`fileService.readMediaPreview`）没有工作区边界、不进入会话持久事实、跨设备与分享不可靠。

目标：给模型一个一等动作 `SendImage`，把图片落成 session artifact，返回固定 Markdown 片段和工具卡缩略图；用户在消息流里看到图片并可点击预览，冷恢复、桌面 / 手机、分享都有明确行为。

## 设计决策

### D1 工具名与输入形态

- 工具名 `SendImage`（与 `SendMessage` 同族，模型可见名）。
- 输入只接受**图片文件路径**，不接受 base64 / 远程 URL：
  - 模型不应输出 base64（体积大、易错、污染上下文）；
  - 远程 URL 会引入第三方自动请求和隐私泄漏，分享页也已经把远程 Markdown 图片降级为链接。
- 单一事实来源：工作区 / 运行时可读文件系统里的图片文件 → 运行时压缩后写 session artifact → 后续全部引用该 artifact。

### D2 工具注册与权限

- 内置工具，**非 deferred**（用户面核心能力，需要模型在生成图表、截图后自然发现；与 `AskUserQuestion`、`TodoWrite` 同类）。
- 加入 `provider-visible-order.ts` 的 `SORTED_PROVIDER_TOOL_NAMES`，按名字稳定排序；tools 段缓存升级后失效一次。
- 只在主会话工具面注册；子代理、后台 actor 不注册（子会话里的图片不会出现在用户消息流）。
- 声明：`readOnly: false`（写 session artifact）、`destructive: false`、`concurrentSafe: true`（每次调用独立 artifact，无共享可变状态）、`sideEffectScope: "session"`（只读工作区文件，不写工作区）、`riskLevel: "low"`、`needsApproval: false`、`allowedInPlanMode: true`（不修改工作区）。
- 权限复用 `Read` 的权限族与路径语义：`permission: "read"`、`patternSources: ["path"]`、`alwaysAllowPatternSources: ["path"]`，已有路径 deny / ask 规则对 `SendImage` 同样生效。
- 不修改系统提示词契约；通过 tool description + `modelInstructions` 引导用法。

### D3 输入 schema（Zod 唯一来源）

```ts
SendImageInput = {
  path: string; // 必填。工作区相对路径或绝对路径，指向一张图片文件
  alt?: string; // 可选。图片说明/替代文本，≤ 200 字符，单行
}
```

- 相对路径基于会话 `workingDirectory` 解析；绝对路径保留。路径读取只走当前 runtime 的 `FileSystemPort`，因此 SSH / WSL / Docker 远端 workspace 命中远端文件系统，不把桌面路径交给远端。
- `alt` 由运行时清洗：去首尾空白、折叠换行/控制字符、转义 Markdown 特殊字符（`[` `]` 等），超长截断；不直接拼接模型原文进 Markdown。

### D4 图片来源校验与压缩（handler）

1. 用 `FileSystemPort.readBinaryFile(path, maxBytes = READ_IMAGE_MAX_INPUT_BYTES)` 读取（沿用 Read 图片 20 MiB 输入上限；超限给结构化错误）。
2. 按扩展名推断 + magic bytes 校验，支持集合与 Read 图片一致：`image/png`、`image/jpeg`、`image/gif`、`image/webp`。伪装扩展名、SVG、非图片文件拒绝。
3. 用 `ImageProcessorPort.prepareForModel` 压到长边 ≤ 2000px（复用 `READ_IMAGE_MAX_DIMENSION` / `HOST_NODE_REPL_MODEL_IMAGE_MAX_DIMENSION` 既有模型上限），输出 `mediaType` 与 `data`。
4. 写 session artifact：`ToolArtifactStorePort.writeToolResultBinaryArtifact`，raw bytes，`contentType` 为压缩后 `mediaType`，扩展名按 MIME，`retention: "session"`；返回 `zcode-artifact://<sessionId>/<artifactId>`。
   - 图片字节只存在 artifact 文件（真实 `.png` 等），不以 base64 / data URL 文本写入 transcript、row、snapshot 或事件流。
   - 不回传 image content block 给模型（不需要重复消耗视觉 token；需要复核时模型可先用 Read）。

### D5 输出与模型可见内容

结构化输出（经 `outputSchema` 校验，供审计 / 未来消费）：

```ts
SendImageOutput = {
  ok: true;
  artifactUri: string; // zcode-artifact://<sessionId>/<artifactId>
  markdown: string;    // ![<清洗后的 alt>](<artifactUri>)
  alt?: string;        // 清洗后的 alt（空串省略）；display 直接读取，不再解析 markdown
  mimeType: string;
  bytes: number;
  width?: number;
  height?: number;
}
```

模型可见文本由 `formatModelContent` 生成，固定格式、最小化：

```text
Image ready. Include this markdown line in your final reply so the user sees it:

![<alt>](zcode-artifact://<sessionId>/<artifactId>)
```

- Markdown 片段由运行时从清洗后的 `alt` 和 artifact URI 构造，模型只负责原样放进最终回复；tool description 明确要求“不要包进代码块、不要自行改写 URI”。
- 模型回复中该 Markdown 走既有 `MarkdownImage` 链路：单图缩略图、连续纯图片行自动画廊、点击全屏预览、下载。

### D6 工具卡展示（display payload）

新增 display kind `sent_image`（不复用 `node_repl_images`，语义不混）：

```ts
{
  kind: "sent_image";
  ref: string;        // zcode-artifact://<sessionId>/<artifactId>
  alt?: string;       // 清洗后的说明
  mimeType: string;   // ^image/[a-z0-9.+-]+$
  width?: number;     // 正整数
  height?: number;    // 正整数
}
```

- 两侧 schema 镜像且 strict：`@zcode/contracts` 的 `tool-result-metadata.ts` 与 `@zcode/shared` 的 v3（`zcode-protocol/index.ts`）/ v4（`zcode-protocol-v4/toolDisplay.ts`）。字段限长：`ref ≤ 512`、`alt ≤ 200`。
- display 不内嵌 base64：字节唯一来源是 artifact；`ref` 只带 URI 引用。
- UI：新增 `SendImageToolCallBlock`（按精确 toolName `SendImage` 注册），收起态摘要为“已发送图片：<alt 或文件名>”，展开态用 `readAttachment({ sessionId, ref })` 读取并复用 `ImageThumbnailGallery` + `ImagePreviewDialog`；读取失败显示既有“图片不可预览”占位。
- 授权：`v4-gateway.ts` 的 `resolveReadableMediaAttachment` 增加 `toolCall` 行分支——当前 session 权威投影中存在 `kind === "toolCall"` 且 `display.kind === "sent_image"` 且 `display.ref === ref`，同时满足 `artifactRefBelongsToSession(ref, sessionId)` 才放行。跨 session、未出现在投影里的 ref 继续 `fault.attachment.previewRefNotAuthorized`。
- 冷恢复：`sent_image` display 随 toolCall row 持久化，重启后同上渲染。

### D7 二进制 artifact 读取链

- 现有 `create-app.ts` 的 `readPromptAttachment` 只支持 data URL 文本 artifact（`decodePromptAttachmentDataUrl`），`writeToolResultBinaryArtifact` 写出的裸字节 artifact 会报 `previewArtifactInvalid`。
- 本次补齐：`readPromptAttachment` 在文本解码不成立时回退 `artifactStore.readToolResultBinaryArtifact`，用返回的 `contentType` 作为 `mediaType`，继续走同一媒体类型白名单和 `maxBytes` 上限；data URL 文本 artifact 行为不变。
- `statPromptAttachment` 语义不变（仍只对 data URL 文本 artifact 提供 `dataUrlPayloadBytes`），不扩大到分享预检。

### D8 会话分享边界

公开分享不得透传 session artifact URI 或本地路径（现有 `assertSafeString` 对 `zcode-artifact://` 字符串 fail-closed）。含 `SendImage` 的轮次需要显式处理，避免“AI 发过图的会话无法分享”：

- 预检 / 发布阶段把正文 `![alt](zcode-artifact://<sessionId>/<id>)` 和 `sent_image` display 引用的 session artifact 图片，读取字节后按现有分享资源机制物化为公开 share artifact（与 `materializeConversationShareInlineImages` 的工具图片同一条产物：`artifact` 行 + 内容块资源引用）。
- 公开投影里：正文中的 session artifact 图片语法降级为非自动加载的文本 / 链接（公开页不传 `readAttachment`，不解析 session URI）；工具行移除本地 `ref`，用公开 share resource 的 tool-presentation images 呈现缩略图（与 `node_repl_images` 分享路径一致）。
- artifact 不可读或分享能力不允许该图片类型时：不阻断整次分享，记现有 warning code（`artifact_read_failed` / `artifact_type_not_allowed` / `content_unavailable`），对应正文引用降级为 alt 文本。
- 断言：公开投影中不出现 `zcode-artifact://<sessionId>/...` 或本地路径。

## 行为与事件顺序

```text
模型 (LLM)
  │ SendImage { path, alt? }
  ▼
core handler (SendImage)
  ├─ FileSystemPort.readBinaryFile(path, maxBytes)         # 读工作区 / 远端文件
  ├─ magic bytes + MIME 校验
  ├─ ImageProcessorPort.prepareForModel(maxDimension=2000) # 解码、压缩
  ├─ ToolArtifactStorePort.writeToolResultBinaryArtifact   # 字节唯一落盘 owner
  │     └─ <storageRoot>/cli/artifacts/<sessionId>/<callId>-<artifactId>.<ext>
  └─ 返回 { artifactUri, markdown, mimeType, bytes, width?, height? }
        + display { kind: "sent_image", ref, alt?, mimeType, width?, height? }
              │
              ├─► 模型可见 tool_result：markdown 片段（模型写入最终回复）
              └─► ToolCallRow.display（V4 投影，持久化）
                       │
UI ◄───────────────────┘
  ├─ assistantText Markdown：MarkdownImage → readAttachment(ref) ─┐
  └─ toolCall：SendImageToolCallBlock → readAttachment(ref) ───────┤
                                                                    ▼
                                          V4 gateway attachment/read
                                            └─ resolveReadableMediaAttachment
                                                 ├─ assistantText 含 ref + 本 session
                                                 └─ toolCall display.ref === ref + 本 session
                                                      └─ host readSessionAttachment
                                                           ├─ data URL 文本 artifact（既有）
                                                           └─ binary artifact（本次补齐）
```

一次调用的顺序：`validateInput` → 权限 → handler（读文件 → 校验 → 压缩 → 写 artifact）→ 返回 output + display → executor 结算 tool row → V4 投影推送 toolCall row → 模型输出含 markdown 的 assistantText → UI 按需 `attachment/read` 取字节。任何一步失败都不得产生成功 output、display 或 markdown 片段。

## 所有权与不变式

- **图片字节唯一 owner**：session artifact store（`zcode-artifact://<sessionId>/<artifactId>`，`<storageRoot>/cli/artifacts/<sessionId>/`）。transcript、tool row、display、snapshot、事件流只保存 URI 与元数据，不内嵌图片字节。
- **路径读取 owner**：当前 runtime 的 `FileSystemPort`；不直接调用 `fs`，不把桌面路径交给远端。
- **授权 owner**：V4 gateway `resolveReadableMediaAttachment`。renderer 传来的 `ref` 不能直接变路径，必须由当前 session 的权威投影证明归属（assistantText 文本出现该 ref，或 toolCall display.ref === ref），且 URI authority 精确匹配当前 sessionId。
- **渲染 owner**：`MarkdownImage`（正文）与 `SendImageToolCallBlock`（工具卡），共用 `ImageThumbnailGallery` / `ImagePreviewDialog`；图片展示不向 conversation / session 业务状态写入图片字节。
- **双链路一致**：`desktop-continuous` 与 `web-remote-replayable` 共用同一 row / display / markdown 投影，图片字节不进入 snapshot 或事件流，读取按需走 `attachment/read` 分块；手机 Web 共用同一渲染组件。
- 不新增环境变量、不新增持久化表或字段；artifact 生命周期沿用现有 session artifact 清理语义。

## 失败语义

handler 对可预期失败返回结构化错误（`{ result: false, errorCode, message }`），I/O 异常、取消、竞态走通用异常路径；失败时不写 artifact、不产生 display、不产生 markdown 片段：

| 场景 | 错误码 | 说明 |
| --- | --- | --- |
| 文件不存在 / 不是文件 | 复用 FileSystemPort 错误 | 与 Read 一致 |
| 超过输入大小上限 | `send_image_input_too_large` | 提示上限字节数 |
| 扩展名或 magic bytes 不是支持的图片 | `send_image_unsupported_type` | 说明支持 png / jpeg / gif / webp |
| 图片解码 / 压缩失败 | `send_image_processing_failed` | 带底层原因，不泄露字节内容 |
| artifact store 未配置或不支持 binary artifact | `send_image_unavailable` | 能力缺席，明确失败 |
| artifact 写入失败 | 通用异常 / `send_image_unavailable` | 不得把失败写成成功 |

取消：读文件、压缩、写 artifact 全部传 `abortSignal`；取消后不得返回成功结果。

## 迁移边界

- 不修改既有 `node_repl_images` 语义，历史 row 保留；`sent_image` 只用于 `SendImage`。
- 既有 assistant Markdown `zcode-artifact://` 授权保持不变；本次只新增 `toolCall` display 授权分支，不改变 `userInput` 授权和 legacy ref-only 分支。
- 二进制 artifact 读取回退对已有 data URL 文本 artifact 行为不变；`statPromptAttachment` 不扩大。
- 旧客户端 / 旧快照遇到未知 display kind 按既有 strict union 行为剥掉 display、走 fallback，不崩溃；旧会话没有 `sent_image` row 不受影响。
- 本期的确定性边界：图片出现在助手正文依赖模型把返回的 Markdown 原样放进最终回复（工具卡缩略图兜底可见）。若未来要求“像正式图片消息一样固定出现在消息流、可分享可审计、不依赖模型抄链接”，再演进到协议级 assistant image row / part（不在本期）。
- 后续可统一项：所有工具结果二进制 artifact 的读取统一到同一端口（不在本期）。

## 验收场景

1. **成功发送**：模型调用 `SendImage(path=workspace/chart.png, alt="销售趋势")`；工具卡展开显示缩略图；最终回复含 `![销售趋势](zcode-artifact://<sessionId>/<id>)`；消息流渲染缩略图，点击全屏预览；冷恢复后一致；手机 `web-remote-replayable` 一致。
2. **连续多图**：正文两行连续 Markdown 图片 → 组成同一画廊（沿用 MIG02 规则）；独立正文分隔后保持单图。
3. **路径与类型校验**：相对路径、绝对路径、工作区外路径按 Read 路径权限规则处理；`.txt` 改名 `.png`、SVG、超大图片、解码失败分别得到对应错误码，无 artifact / display / markdown。
4. **授权边界**：伪造其他 session 的 artifact ref 出现在正文或 display 中 → `fault.attachment.previewRefNotAuthorized`；当前 session 但未出现在权威投影中的 ref 同样拒绝。
5. **分享**：含 `SendImage` 的轮次可分享；公开投影不含 `zcode-artifact://<sessionId>/...` 与本地路径；图片以 share 资源 / 降级文本呈现；不可读 artifact 产生 warning 且不阻断。
6. **取消与能力缺席**：调用中取消不产生成功结果；artifact store 缺少 binary 能力时明确失败。
7. **计划模式**：plan mode 下 `SendImage` 可用（不改工作区，只写 session artifact）。
8. **子代理隔离**：子代理工具面没有 `SendImage`。

## 验证计划

- **core 单测**：handler 成功（相对 / 绝对路径）、magic bytes 拒绝、超限、解码失败、取消、artifact store 缺失；`tool-contracts.test.ts` 契约声明完整性；registry `toContracts()` 投影；`result-display` 生成 `sent_image`；`formatModelContent` 输出固定 Markdown 片段。
- **bootstrap**：V4 projection 行携带 `sent_image` display；`attachment/read` 授权（assistantText 既有用例回归 + toolCall display 分支：本 session 放行、跨 session 拒绝、ref 不匹配拒绝）；binary artifact 读取回退（成功、类型不符拒绝、超限拒绝）。
- **shared**：v3 / v4 display schema strict 校验与限长；Markdown artifact 图片解析回归。
- **ui**：`SendImageToolCallBlock` 渲染、预览、读取失败占位；正文 artifact 图片渲染沿用 MIG01 / MIG02 / MIG07 回归。
- **services**：分享公开投影（无 session URI / 本地路径泄漏、artifact 物化、降级、warning）。
- **手工 / E2E**：桌面 + 手机 Web、深浅主题、中英文；冷恢复。
- **仓库门禁**：`pnpm verify:pre-push`（含 `pnpm typecheck`、`pnpm lint`、架构检查、受影响单测）。

## 实现清单（1–6 已实现；core / shared / ui / services 自动化用例已补，bootstrap 用例待补）

1. `@zcode/contracts`：`tools/send-image.ts`（Zod input/output schema + 派生 JSON Schema + 常量）、`tool-result-metadata.ts` 增加 `sent_image` display schema。
2. `@zcode/core`：`tool/handlers/send-image.ts`（`ToolEntry` + handler + `formatModelContent`）、`handlers/index.ts` 注册、`provider-visible-order.ts` 名单、`result-display.ts` 生成 `sent_image`、工具可见性门（仅主会话）。
3. `@zcode/shared`：v3 `zcode-protocol/index.ts` 与 v4 `zcode-protocol-v4/toolDisplay.ts` 增加 `sent_image` schema 镜像。
4. `@zcode/bootstrap`：`create-app.ts` `readPromptAttachment` 支持 binary artifact 回退；`v4-gateway.ts` `resolveReadableMediaAttachment` 增加 toolCall display 授权分支。
5. `@zcode/ui`：`ToolCallBlocks` 新增 `SendImage` renderer（注册与摘要、展开缩略图、预览、i18n 文案）。
6. `@zcode/services`：`conversation-share` 物化 / 投影 / 降级（复用 `materializeConversationShareInlineImages` 与现有 warning code）。
7. 测试：按上节验证计划补齐，更新 `README.md` 工具矩阵与 `00-tool-change-chain.md`。
   - 已补：core `send-image-tool.test.ts`（契约、alt 清洗、magic bytes / 超限 / 压缩失败 / 缺端口、`sent_image` display）；shared `sentImageProtocol.test.ts`（v3 / v4 strict schema 与限长）；ui `sendImageToolCallBlock.test.tsx`（分流、缩略图、失败 / 缺读取入口占位）；services `conversationShareSendImage.test.ts`（物化、降级 warning、正文引用脱敏）。
   - 待补：bootstrap `v4-native-attachments.test.ts` 的 `sent_image` 授权分支与 `session-persistence.test.ts` 的 binary artifact 回读用例。开发机 Node 22.23.5（仓库要求 24.14.0）运行 bootstrap vitest 报既有 `SyntaxError: Unexpected identifier 'statusSink'`（未改动的原始测试同样失败），无法执行验证。
