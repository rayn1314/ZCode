# 以当前上下文分叉（Fork at Current Context）

主责包：`apps/zcode-cli/packages/core`。

涉及的其他包：

- `apps/zcode-cli/packages/bootstrap`：命令面（`forkCurrentContext`）、投影可见性与网关接线；与相邻能力 `forkStableConversation` 的边界。
- `packages/shared`：v4 命令 schema、命令结果 schema、行行动作字段（`row.actions.canForkCurrentContext`）与测试 id。
- `packages/ui`：消息行分叉入口（两种方式的二级菜单）与子会话首屏。

本文与 `packages/ui/spec/compact-summary-block.md` 是**两件正交的事**：本文只管"分叉复制什么"，那份只管"摘要怎么显示"。两者共用"压缩摘要"这个实体，但互不依赖：摘要块开不开、展不展开，都不改变本文的复制口径。

---

## 1. 背景与问题

ZCode 的分叉只有一种语义：**回到某条消息那一刻**。它由 `forkAssistant` 命令驱动，锚点必须是"某轮的最后一条 assistant 文本行"（投影层 `guard.forkAssistantOnly`），复制口径是"该锚点之前的完整可见转录"（`activeForkTranscriptMessages`，注释明确写着不做 compact provider scope 裁剪）。

这带来两个问题：

1. **压缩之后没有可分叉的锚点。** 手动 `/compact` 落库的是"一条 `uiVisibility: hidden` 的 compact summary user 消息 + 一条 compaction 分隔线"，**不产生 assistant 行**。因此对话结束、手动压缩之后，用户能点的最后一个分叉锚点仍在压缩之前；分叉出来的子会话既没有摘要也没有 compact boundary，模型上下文是压缩前的全量历史。"以压缩后的状态开一条新分支"这件事在当前模型里表达不出来。
2. **即使锚点落在压缩之后，复制口径也不是上下文口径。** 子会话携带完整可见转录（含被压缩掉的旧 worklog），只有模型侧靠一并复制过去的 boundary 在冷恢复时裁剪。于是"用户看到的"和"模型看到的"不一致，且这种不一致无法被用户验证。

此外，压缩在分叉模型里还表现为一个**抑制状态**而不是一个节点：投影层 `!compactActive` 会在压缩进行中直接关掉分叉。压缩进行中禁止分叉是对的（不该分叉到半截状态），但压缩结束后并不存在"以压缩结果分叉"的入口。

## 2. 设计决策

**D1 新增命令 `forkCurrentContext`，不带 row target。**
语义是"以当前上下文状态开一条新分支"。现有 `forkAssistant`（按行回溯分叉）语义与约束完全不变。理由是两者复制口径不同（上下文 vs 可见转录），合并进一个命令会让 `guard.forkAssistantOnly`、`isLatestAssistantSegmentRow` 这类锚点约束失去意义。

**D2 复制口径 = 当前模型可见上下文。**
唯一来源是 core 的 `activeSessionMessages`（模型恢复语义）：

| 父会话状态  | 复制内容                                                       |
| ----------- | -------------------------------------------------------------- |
| 无压缩      | 完整可见转录（active branch 裁剪后）                            |
| 有压缩      | 最后一个 compact boundary 起：摘要消息 + 之后的对话 + 保留段    |

这是"以当前状态"唯一无歧义的定义：子会话首次 provider 请求的消息集与父会话当前上下文一致。"压缩后分叉得到压缩后的状态"由此自动成立，不需要为压缩单独写规则。

**D3 子会话首屏 = 摘要块 + boundary 之后的对话。**
摘要消息的 `uiVisibility: hidden` 与 `transcriptVisibility: hidden` 不变（它仍不是用户气泡），它以压缩分隔线上的可折叠块呈现，见 `packages/ui/spec/compact-summary-block.md`。本文不定义该块的形态。

**D4 闸门沿用现有语义，不引入新的停止语义。**
- **形态闸门（渲染级）**：入口只在 `capabilities.fork` 为真的 pane 形态下发（`@/v4/sessionPaneCapabilities` 的 4×13 矩阵：`observe` / `selectionSideChat` / `subagentChild` 三格为 `false`）。这三格不做会话分叉是既有矩阵裁决（与 `input-role-policy` 对 `selection_side_chat` / `subagent_child` 的拒绝一致），所以入口**不渲染**而不是渲染成禁用——只读视图与子会话里没有可用的分叉语义，摆一个永远灰的按钮是噪音。
- **时点闸门（可用级）**：入口的可用性读投影裁决表 `snapshot.availability.fork`（`computeAvailability`：`compacting` → `compactOperationLock`、`phase === "draft"` → `forkTargetNotStable`），由宿主换算成一行文案挂在 `ConversationRowRenderContext.forkDisabledReason` 上；行侧只读它，**UI 不得自行推导**——`availability.fork` 的 `compacting` 与 UI 原先写的 `activeWorks.some(kind === "compact")` 是同一个事实（`product-projection` 里 `compacting: activeWorks.some(...)`），自己再算一次就是第二个判定源。它与「这一行能不能当锚点」（`row.actions.canFork`）**不同源**，一个不能反推另一个。压缩中入口**留在原地但不可点**（不忽隐忽现），core 不新增"是否正在压缩"的运行时标志；
- 父会话有未完成 turn 时按现有 CAS（`envelope.baseRevision`）裁决；
- 本命令不读 `activeAbortController`、不 stop 父 runtime、不复制 workspace checkpoint（与 `forkStableConversation` 同款"conversation-only fork"）。

**D5 goal 边界取当前 target 的快照。**
与现有路径一致，使用 `kind: "snapshot"`；active run 的三个瞬时字段（`activeInputId` / `activeRunStartedAtMs` / `activeRunLastSeenAtMs`）不复制。

**D6 boundary 不再要求是 assistant。**
现有两处硬约束必须只对 `forkAssistant` 生效，`forkCurrentContext` 各自放行：
- `v4-bridge` 里 `boundary?.info.role !== "assistant"` 的断言；
- core 里 `stableForkHistoryMessages` 的"segment 末尾必须是完成态 assistant"校验。
新命令自己构造 segment（`activeSessionMessages` 的结果），因此不复用该校验；`forkAssistant` 路径保持原样。

**D7 两种方式共用一个入口，只有产出不同时才展开成二级菜单。**
产品上分叉是**一件事**（"从这里开个新分支"），不是两个平级功能：`forkAssistant` 与 `forkCurrentContext` 只在"活动上下文被压缩过"时才产出不同（没有被压缩时两者等价：可见转录就是模型上下文）。因此：

- 入口 = 完成态 assistant 行 hover 工具栏上**原本那个**分叉按钮，位置、图标、tooltip 一律不变；
- 是否让用户选方式由投影下发：`row.actions.canForkCurrentContext` 在场 ⟺ `canFork` 且活动上下文起点是压缩边界。在场时点开是二级菜单（「以当前状态分叉」/「从这一轮完整回溯分叉」，两条各带一句复制口径），缺席时点击直接按轮回溯、不弹菜单；
- 判据住在投影（`hasActiveCompactBoundary()`：行存储里还有成功的 compact marker），UI 不自己判断"有没有被压缩过"——那是第二个判定源。rewind / branch-cut 都是后缀移除，被切掉的 marker 随行一起消失，所以按 rowId 查存储即可，不需要额外维护失效标记；
- 已知边界：冷打开只水合窗口内的行，压缩边界落在窗口外时投影暂时读不到，会**少**给一个菜单（随补全恢复），不会凭空多给。

原本的独立会话级入口（pane chrome 上的悬浮按钮）已删除：同一个能力摆两个位置，用户要先猜"这两个按钮有什么区别"，而其中一个还不在消息旁边。

**D8 每次成功压缩都是一个独立可分叉节点（`forkCompactionNode`）。**

- 语义：以该次压缩完成时的模型可见上下文开分支，**不包含节点之后的对话**。压缩节点是上下文层的快照（摘要消息 + 该次压缩的保留段 + 摘要前公告），不是对话轮；因此"父会话又聊了很多轮"不影响回到更早压缩点重开分支。
- 命令载荷只有 `summaryMessageId`（投影 compact marker 的 `summaryRef`），仍走 CAS（`baseRevision`），仍不做 workspace rewind / 不 stop 父会话。
- 解析：父消息按 `selectActiveConversationBranch` 选 active branch → 找到 `summaryMessageId` 所在消息 → 必须带 `compactBoundary` → 以该位置为 boundary 调 `compactActiveSessionMessages(prefix, boundaryIndex, true)`。节点不在 active branch（已被 rewind / branch-cut 移出）直接拒绝，不静默改复制到当前上下文。
- 与 `forkCurrentContext` 的关系：只在"取哪个 boundary"上不同——一个取最后一个压缩边界，一个取指定节点。两者共用 `commitAtomicConversationFork` 与 conversation-only 语义。
- 压缩 part 的内部引用（`tail_start_id`、`compactBoundary.lastSummarizedMessageId`、保留段/附件/hook 消息 id）可能天然落在 child 之外。它们是 provider-context 记账而非 UI 落位，严格 fork 必须**降级丢弃**而不是抛错，否则压缩后分叉会对所有真实压缩会话必然失败（见 §5）。

## 3. 行为

| 环节        | 行为                                                                         |
| ----------- | ---------------------------------------------------------------------------- |
| 入口        | 完成态 assistant 行 hover 工具栏的分叉按钮（与按轮回溯同一个位置）；活动上下文起点是压缩边界时点开为二级菜单，否则直接分叉。 |
| 命令载荷    | 仅 `baseRevision` / `logEpoch` 等 CAS 字段，无 row target。                  |
| 解析        | 读父会话消息 → `activeSessionMessages` → segment = 结果全体，boundary = 末条。 |
| 复制        | `commitAtomicConversationFork`，`messages = segment`，`targetMessageId = 末条 id`。 |
| 结果        | 返回 `{ type: "forkCurrentContext", sessionId }`；UI 原地切到子会话。         |
| 子会话首屏  | 摘要块（若有压缩）+ boundary 之后的对话 + fork notice 分隔线。               |
| 压缩节点入口 | 每个成功压缩块块头上的「从这个压缩点分叉」（`TID_V4_COMPACT_FORK`）。      |
| 压缩节点载荷 | `forkCompactionNode { summaryMessageId }` + CAS 字段；`summaryMessageId` = 该块的 `summaryRef`。 |
| 压缩节点复制 | active branch 上该消息之前（含自身）的前缀 → `compactActiveSessionMessages`；`targetMessageId = summaryMessageId`。 |
| 压缩节点结果 | 返回 `{ type: "forkCompactionNode", sessionId }`；UI 原地切到子会话。       |

## 4. 所有权与不变式

- **唯一所有者**：复制口径的唯一权威是 `activeSessionMessages`。禁止出现"可见气泡走一套、模型上下文走另一套"的双口径实现。
- **I1**：子会话首次 provider 请求的消息集，与父会话当前上下文一致（合成项 fork notice、model selection entry 除外）。
- **I2**：父会话零副作用 —— 不 stop、不改 workspace 文件、不写父的 message/part 表（只追加 fork 事件）。
- **I3**：segment 必须是 active branch 上的连续段，且必须整体落在最后一个 compact boundary 之内（不允许"跨压缩点拼接"）。
- **I4**：压缩摘要消息被复制时，其 `semantics`（hidden/provider-visible）逐位保持，不因复制而升级为可见气泡。
- **I5**：`forkAssistant` 的全部既有约束不变（锚点是最新轮尾 assistant、需 `canFork`、需 stable anchor）。
- **I6**：入口的三个事实各只有一个判定源 —— 渲不渲染读形态列 `capabilities.fork`；这一行能不能当锚点、要不要给方式菜单读行动作（`canFork` / `canForkCurrentContext`）；此刻能不能点读裁决表 `availability.fork`（经 `forkDisabledReason` 下发）。三者互不可反推。
- **I7**：压缩节点分叉的上下文必须停在指定 boundary（含保留段），**不得**混入节点之后的消息；`summaryMessageId` 不在 active branch 时拒绝。
- **I8**：压缩 part 的消息引用只允许 child 本地 id 或缺失；映射不到时丢弃该引用，不得把父消息 id 带进 child，也不得因该引用阻断 fork。

## 5. 失败语义

| 情形                          | 行为                                                             |
| ----------------------------- | ---------------------------------------------------------------- |
| 会话无 record / 无 store      | 现有错误码（`proto.sessionNotFound` / `fault.command.stableForkStoreUnavailable`）。 |
| 上下文为空（新会话没有任何消息） | 拒绝，不创建空子会话。                                            |
| 消息读取失败                  | 向上抛错。**禁止**静默降级为"复制完整可见转录"。                  |
| CAS 落后                      | 现有 `baseRevision` 拒绝路径，不重试。                            |
| 压缩节点不存在 / 不在 active branch | 拒绝（`Compaction node is not on the active conversation branch`），不创建 child，不改父会话。 |
| 目标消息不是压缩边界          | 拒绝（`Fork target is not a compaction boundary`）。              |
| 压缩 part 引用指向 child 之外 | 丢弃该引用（`tail_start_id` / `lastSummarizedMessageId` / 保留段等），fork 继续。 |

## 6. 迁移边界

- **旧会话（无 compact boundary）**：复制结果与"在最后一条 assistant 上分叉"在模型上下文层面等价（可见转录里多出的 hidden 消息本来就不进 provider）。因此这个入口对新旧会话都成立，不需要数据迁移。
- **远端链路**：命令走 v4 命令面，`web-remote-replayable` 与 `desktop-continuous` 均无新增业务状态；子会话由既有 fork commit 路径原子创建。
- **回滚**：入口是"行动作字段 + 一条命令"；投影不再下发 `row.actions.canForkCurrentContext` 即回落成单一按轮回溯按钮，无数据格式变更。
