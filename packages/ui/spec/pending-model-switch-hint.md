# 输入框弱提示：模型已切换、尚未落定（含撤回）

- 主责包：`packages/ui`
- 跨包影响：无协议改动。事实源复用 core runtime 既有的 `pendingModelChangeTimeline`
  （`apps/zcode-cli/packages/core/src/runtime/methods/timeline-persistence.ts`），
  UI 只镜像状态，不新增命令与快照字段。## 背景与问题

会话内切换模型有两条既有可见通道，但都发生在「切换」之后：

1. 选择瞬间的 toast：`SessionPane.handleSelectModel` 在 `switchModelConfig` 配置 CAS
   ACK 后对比切换前后模型，弹「已从 A 切换至 B」；自动 fallback（`snapshot.modelTransition`，
   `origin: registryFallback`）复用同一文案入口。
2. 会话里的轮顶分隔线：core runtime 在切换命令时记录 `pendingModelChangeTimeline`，
   下一轮 turn 开头 `persistPendingModelChangeTimeline` 校验「意图=事实」后写成
   `timelineMarker(type=modelChange)` 行，渲染为「模型已切换 A → B」。

两者之间有一段时间差：用户已选中 B、会话选型已经切到 B（`switchModelConfig` 同步更新
`sessionModelSelection`），但新旧消息之间没有任何地方告诉用户「原会话用的是 A」——
工具栏只显示新选型，用户必须真正发出下一条消息、看到分隔线，才知道发生了什么。
B→C 的链式切换中，原模型 A 更是完全不可见。

## 设计决策

1. **状态镜像 runtime pending，而不是另造事实。**
   UI 侧 `PendingModelSwitchHintState`（`packages/ui/src/v4/composer/pendingModelSwitchHint.ts`）
   与 `pendingModelChangeTimeline` 同生命周期：切换 ACK 时记录、落定或撤回时清除。
2. **链式语义对齐 runtime。** `recordPendingModelChange` 用 `existing?.fromModel ?? input.fromModel`
   保留第一次切换前的 from；UI 的 `recordPendingModelSwitchHint` 采用相同规则：
   A→B→C 只把目标更新为 C，撤回永远回到 A。
3. **落定判据 = 实际生效模型的事实行，且不早于发出。** 两条互斥路径：
   - 正常 sendText：runtime 在新轮开头把 pending 落成 `modelChange` 分隔条；
     清除条件为 `rowId > baselineRowId` 且 `toProvider/toModel` 与提示目标一致
     （`isPendingModelSwitchLanded`）。普通用户消息行、基线之前的旧分隔条、
     切到其它模型的分隔条都不触发清除。
   - 引导（`guideQueueItem`，12-04 修复）：core 不产生 `TurnStarted`、不落
     `modelChange` 分隔条，但引导被消费后写出的 `userInput` 行带
     `guided: true` 与提交时的冻结 `modelSelection`（`userInputSubmittedConfig`），
     且 `applySubmissionExecutionState` 会按它 `acceptSubmissionModelSelection` +
     `emitModelSelected`——这是引导实际生效模型的权威展示事实。清除条件为
     `rowId > baselineRowId`、`guided === true` 且 `modelSelection` 匹配目标。
     排队时冻结旧模型的引导不会匹配，提示正确保留。
4. **撤回 = 另一个 `switchModelConfig`。** 点击撤回走同一 `handleSelectModel` 链把会话
   模型切回 from（携带切换前档位；缺省时由模型目录补默认档），成功后再经链式记录
   （to == from）自行清空提示。撤回不弹「已从 B 切换至 A」toast
   （`suppressModelChangeNotice`），避免噪声。
5. **作用域只限已建立的会话。** 草稿（`sessionId === null`）选择模型只是草稿意图，
   没有「会话原模型」，不显示提示（与 `showModelChangeNotice` 的草稿静默一致）。

## 行为

| 事件                                                          | 行为                                                                                                                                                   |
| ------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 已有会话中用户选中新模型，`switchModelConfig` ACK 成功        | 记录提示：`from` = ACK 前冻结的 `snapshot.config.modelSelection`（投影含档位），`to` = 新选型；输入框上方显示「新消息将切换为模型 {toLabel}」+「撤回」 |
| 连续选中另一个模型                                            | `from` 不变，`to` 更新；提示跟随最新目标                                                                                                               |
| 用户选回原模型 / 目标等于首个 from                            | 提示消失（与 runtime pending 清除一致）                                                                                                                |
| 下一轮 sendText 落 `modelChange` 分隔条（目标一致、基线之后） | 提示消失（切换已落定，分隔线接管告知职责）                                                                                                             |
| 引导消息被消费，写出 `guided` 行且提交选型与目标一致          | 提示消失（引导实际生效于新模型；引导路径不落分隔条，靠 `guided` 行裁决）                                                                               |
| 引导冻结的是旧模型（排队时选型），或引导行不带选型            | 提示保留（引导实际没用新模型，弱提示继续有效）                                                                                                         |
| 自动 fallback（`origin: registryFallback`）到其它模型         | 提示消失（会话选型已被 runtime 改写，旧提示失效）                                                                                                      |
| 切换失败（ACK 拒绝 / 抛错）                                   | 不记录提示；提示维持旧值（若有）；沿用既有失败 toast                                                                                                   |
| 点击撤回                                                      | 切回 from；成功后提示消失；失败保留提示并沿用 `switchFailed` toast                                                                                     |
| 会话身份切换                                                  | 提示按会话隔离保存，切到别的会话不显示、切回原会话恢复；不跨会话复用                                                                                   |

## 所有权与不变式

- 状态所有权在 `SessionPane`（渲染端本地状态，按 `sessionId` 索引缓存，不入 store、不跨 tab 持久化）。
  `ConversationComposer` 只渲染 `{ toLabel }` 与回调，不自行推导 from/to。
- 按会话索引的原因：runtime 的 `pendingModelChangeTimeline` 属于会话内存态，只在下一轮落定或撤回时清除，
  切对话不会清；UI 镜像若在会话身份变化时直接清空，切回来会丢失提示与撤回入口，造成「提示消失但切换仍会落定」的错觉。
  缓存以 `SessionPane` 实例为界，实例销毁（跨 tab / 重启）即归零，与 runtime 内存态同生命周期。
- 事实源仍是 runtime 的 `pendingModelChangeTimeline` 与落库的 `modelChange` 行；
  UI 状态只服务「切换后、落定前」这段窗口的展示，不参与权威判断。
- 「原模型」在 ACK 前同步快照（`snapshot.config.modelSelection` → `draftConfigRef` →
  `sourceModel` 三档回退），不依赖 ACK 回包时可能已推进的投影。

## 失败语义

- 撤回命令失败：提示保留，用户可以再点撤回或手动选择；不引入新的错误横幅。
- 行窗口有界：分隔条若在窗口滑动中错过观察（极端情况），提示会持续到下一次
  模型选择/撤回；清理走同一 `isPendingModelSwitchLanded` 检查，重复出现不会误清。
- 目标模型已不在 provider registry（撤回不可行）：撤回按钮会命中既有
  `chat.toolbar.connection.switchFailed` toast，提示保留。

## 迁移边界

- 纯 UI 增量：不新增命令、快照字段或数据库列。旧客户端/旧 CLI 下提示只会以
  「没有可撤回入口」的形态自然缺席，不破坏任何既有投影解析。
- 文案 key：`chat.pendingModelSwitch.hint` / `chat.pendingModelSwitch.undo`，五个 locale 同步。
