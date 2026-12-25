# ReadSession 默认读最新一批消息并回传会话标题

涉及包：`packages/session-control`（协议与用例）、`packages/shared`（session/messages RPC 参数）、`apps/zcode-cli/packages/bootstrap`（CLI 端口与 session/messages 服务端）、`packages/services`（App 端口与 agent 客户端）、`packages/ui`（工具卡渲染与多语言）。

## 背景与问题

`ReadSession(view="messages")` 原本采用从 offset 0 开始的正序分页，默认页大小 50：不传 `cursor` 时返回的是会话**最早**的一批消息，`nextCursor` 只往后翻。模型想了解其他会话的最新进展时，必须反复翻到最后一页，实际往往只读到开头的历史，于是出现「读到的都是最早摘要」的现象。

同时 `readSessionResultSchema` 的 `messages` 分支只返回 `session` 引用，没有标题字段；UI 卡面标题只从 `summary.title` 取，因此每次读消息都落到「未知会话」。`SendToSession` 与 `WaitSessions` 早已用可选 `sessionTitle` 解决过同类问题，`ReadSession` 漏了这一处。

## 设计决策

1. **默认最新窗口**：`messages` 视图第一页返回最后 `limit` 条可见消息，仍按时间正序展示，便于阅读；用 `previousCursor` 往更早的历史翻页，不再返回 `nextCursor`。`summary` 视图与 `ListSessions` 的语义不变。
2. **标题随结果回传**：`messages` 分支增加可选 `sessionTitle`，与 `sendToSessionResultSchema` 同源；读不到标题时省略，UI 回退「未知会话」并保留 hover ID，绝不把裸 ID 冒充标题。同时 `waitTarget` 端口输入接受可选 `sessionTitle`，让模型能把 `createSession`/`sendToSession` 回执里的 `operation` 原样回放给 `WaitSessions`；模型可见的 `waitToolTarget` 仍只暴露 `sessionId` 与 `commandId`。
3. **翻页能力复用现有协议**：CLI 端口直接读本机会话库并按 offset 从尾部切窗口；App 端口经 `session/messages` 新增 `beforeMessageId` 参数，配合既有的 `direction: "backward"`（取候选集尾部）向前翻页。两种游标都是不透明标识，application 层只透传。

## 行为

- `ReadSession(view="messages")` 缺省 `cursor` 时返回最近 `limit` 条可见消息（默认 50）。
- 结果带 `previousCursor` 表示还有更早消息，把它原样传回 `cursor` 继续往前翻；没有 `previousCursor` 表示已到会话开头。
- 结果带 `sessionTitle`（有标题时），UI 卡面用它显示会话标题，详情区标题 hover 完整 ID。
- UI 在存在 `previousCursor` 时提示「还有更早消息」。

## 所有权与不变式

- 分页与标题投影由两个端口各自负责，application 层只做输入解析、授权、输出 schema 校验与会话身份复验，不解释游标格式。
- CLI 端口的 `readVisibleMessages` 仍是唯一的可见消息投影（active 分支 + 隐藏提醒过滤 + rewind 投影）；App 端口经 `session/messages` 的 `beforeMessageId` 路径必须沿用同一个 `isTranscriptVisibleMessage` 过滤，桌面历史分页（backward 且无 `beforeMessageId`）保持原行为。
- `sessionTitle` 是展示投影，不改变授权边界；核心仍复验返回会话引用与输入目标一致。

## 失败语义

- 游标格式非法（CLI 的 `offset:N`）或 `beforeMessageId` 在会话中已不存在（例如两页之间发生 rewind）：返回 `invalid_input` / `InvalidInput`，不回退到第一页重读，避免重复页。
- 标题读不到或存储异常：省略 `sessionTitle`，读消息本身不受影响。
- 会话不存在的失败语义不变。

## 迁移边界

- `sessionTitle` 与 `previousCursor` 都是可选字段，`nextCursor` 从 `messages` 分支移除；旧客户端若把 `nextCursor` 当游标传给 `ReadSession` 会触发 `invalid_input`（游标格式校验）。现网 `ReadSession` 的游标只来自同一份结果，没有跨版本持久化游标。
- `session/messages` 新增 `beforeMessageId` 为可选字段，既有 `forward` / `backward` 调用方行为不变。
