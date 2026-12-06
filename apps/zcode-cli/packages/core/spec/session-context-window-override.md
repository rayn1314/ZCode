# 会话级临时上下文窗口覆盖（Session Context Window Override）

主责包：`apps/zcode-cli/packages/core`。

涉及的其他包：

- `packages/shared`：v4 命令 schema（`zcode-protocol-v4/command.ts`）、输入准入单源表（`input-role-policy.ts`）。
- `apps/zcode-cli/packages/bootstrap`：`commands/handlers/model-config.ts` 原生命令 handler。
- `packages/ui`：composer 上下文面板（`chat-input-toolbar/`）与 `v4` 输入栏接线。
- 关联 spec：`context-compaction-controls.md`（压缩阈值公式与不变式 I3）。

---

## 1. 背景与问题

用户为了给输出侧留冗余，会在模型设置里把模型的 `contextWindow` 调得低于真实值。于是长时间对话中，压缩阈值 `(窗口 − 输出预留) − 安全余量` 会先于真实窗口上限触发；某些关键任务恰好"差一条消息"时，用户需要临时放宽。

现状的痛点链路：设置页 → 模型编辑 → 改窗口 → 回会话发送。**能实现但慢，而且改的是模型级持久配置，会影响所有用该模型的会话**。

本功能在 composer 的上下文面板里提供一个入口：输入框显示当前生效窗口，`−10K` / `+10K` 快捷按钮，仅对**本会话后续消息**生效，不写模型设置、不落盘。

## 2. 设计决策

### D1. 覆盖发生在"模型句柄"层，不动策略合成层

运行时所有窗口消费点都读 `Model.properties.contextWindow`：

- 自动压缩/局部压缩/降档压缩的策略合成（`resolveRuntimeCompactPolicyConfig` / `resolveAutoCompactPolicyConfig`）；
- 每次请求的输出预算（`resolveModelStepMaxOutputTokens`，窗口参与 `estimatedAvailable`）；
- 用量事件（`ModelComplete.contextWindow` / 流式 usage）→ 表盘分母 `usage.contextWindow.maxTokens`；
- 上下文组成（`context-composition`）与 `ModelSelected` 事件的 `contextWindow` 字段。

因此覆盖点唯一：`createRuntimeModel` 出口对返回的 Model 做**属性覆盖包装**（换掉 `properties.contextWindow`，其余成员透传）。压缩策略合成仍按"当前模型句柄"取窗口，`context-compaction-controls.md` 的不变式 I3（策略对象不得自带 `contextWindow`）保持不变——它约束的是**配置层**不得覆盖窗口；本功能走的是"用户显式指定本会话模型窗口"，是模型事实而非配置事实。

### D2. 状态归 runtime 内存，不持久、不广播

- `AgentRuntimeInternal.sessionContextWindowOverride: number | null`，初值 `null`。
- 不进入任何持久化（不写 session entry、不写 CLI config、不写 setting.json），**进程重启即消失**。
- 不做跨会话继承：子代理 runtime 自身覆盖恒为 `null`；但若子代理直接继承父会话的模型句柄（`inheritedModel`），句柄已带覆盖——语义上与"这段对话整体放宽"一致，属预期行为。

### D3. 切模型自动清除

窗口属于**模型身份**事实。会话模型 `providerId/modelId` 变化时覆盖立即失效：

1. `setSessionModelSelection`：新旧选择身份不同 → 清空覆盖；
2. `applySubmissionExecutionState`：提交带新选择且身份与当前不同 → 创建 Turn Model 之前清空（保证新模型句柄拿到的是新模型的真实窗口）；
3. `emitModelSelected`：`previousModelSelection` 身份与新选择不同 → 清空（覆盖 v4 `switchModelConfig` 在 TUI 全局默认模型模式下不经 runtime selection 的路径）。

判定只看 provider/model 身份，不看 `reasoningLevel`（同模型调档不清除）。

### D4. 命令面：v4 原生命令 `setContextWindowOverride`

载荷 `windowTokens: number | null`（`null` = 恢复默认）。约束：整数，`1_000 ≤ tokens ≤ 10_000_000`（上限覆盖当前已知最大模型窗口，防误输极端值）。

- 挂在 `model-config.ts` 命令组（会话模型配置事实）。
- 不走 CAS（`COMMANDS_REQUIRING_BASE_REVISION` 不含它）：运行中 revision 随流式投影频繁递增，CAS 会被 `proto.staleRevision` 误拒（与 `editQueueItem` 同理由）。
- 同值覆盖（`windowTokens === 当前生效窗口`）→ noop ACK（`config.unchanged`），不是静默 accepted——与 `switchModelConfig` 的 noop 语义一致。
- 输入准入：`setContextWindowOverride: {}`，无角色限制（与 `switchModelConfig` 同组）。
- 运行中允许调整：策略在下一次 turn-loop 迭代重新读取（`context-compaction-controls.md` D3），不打断进行中的请求。

### D5. UI：面板内新增「临时窗口」段

- 入口：composer 上下文面板（`ChatContextUsage`）内，用量条下方、压缩按钮之后。
- 控件：K 单位数字输入（与设置页同口径，`1–10000` 整数 K）+ `−10K` / `+10K` 两枚小按钮；覆盖生效时出现「恢复默认」文字按钮。
- 说明文案：仅对本次对话生效、不写入模型设置；切模型或重启后恢复默认。
- 表盘即时反馈（乐观显示）：覆盖未落定前一帧，UI 用覆盖值充当 `usage.contextWindow.maxTokens` 的分母展示；下一条消息的 usage 事件落定后以运行事件为准（两者在此设计下一致）。
- 非法输入（非整数 / 越界）不提交并显示行内错误。
- 禁用态：composer 禁用（恢复中、配额拦截等）时整个入口禁用。

### D6. 持久应用：写入模型设置（Settings 同一条路径）

用户切到某模型后才发现它用的是默认大窗口、想调小，不应再跳回设置页。面板增加「持久应用」按钮：

- 采用面板输入框里的同一个值（K 输入解析规则与临时覆盖完全相同），**不用第二套取值逻辑**；非法值禁用按钮。
- 点击后走全局确认弹层（`useAlertDialog`），文案必须说清：写入模型设置、影响所有使用此模型的会话、其它模型不变、写入后本会话临时覆盖自动取消。
- 确认弹层必须同时给出可见的「取消」按钮和「确认写入」：写入改的是全局模型配置，不能只靠 Esc 反悔。取消与 Esc 都归入「未确认」。
- **点击「写入模型设置」本身不得改变生效窗口**：输入框失焦提交是「临时覆盖」的语义，不能借按钮抢焦点把尚未确认的草稿偷偷变成临时覆盖（点取消后却已经改了本会话窗口，属于最坏的一类误解）。确认写入成功后，以模型设置为唯一事实。
- 写入复用设置页同一条服务路径：`providerSettingsService.savePersonalModelDraft`（根 Host / base services），在点击时 `getView()` 拿当前 `revision` 做 CAS；本机与远端会话都写根 Host，由既有 provisioning lane 单向同步到远端。
- 以 `personalExactConfig` 为基底，只覆盖 `properties.contextWindow`，保留用户已有的其它 personal 覆盖字段与 `useRecommendedConfig`；没有该 provider/model 时整段拒绝并提示，不新建模型。
- 成功后：先写配置，再用既有 `setContextWindowOverride(null)` 清掉会话临时覆盖（同一个配置串行屏障），最后刷新模型目录。顺序保证「先收敛到同一数值，再移除会话第二条事实」；清覆盖失败也不产生数值冲突（配置与覆盖同值）。
- 失败（CAS 冲突、provider/model 不在本机目录、服务未就绪）：会话覆盖不动，弹错误提示；用户可重试，重试永远重新 `getView()` 取 revision。
- 「目标模型不在本机设置目录」是不可重试失败，提示必须与可重试失败区分，不能统一说「请重试」，否则用户会无限重试。
- 写入进行中（两次 IPC + 落盘）按钮进入禁用态并显示「写入中…」，避免用户以为没点上而重复点击。

## 3. 行为

| 场景 | 行为 |
| --- | --- |
| 应用覆盖 X（≠ 当前生效窗口） | runtime 记录 X；后续请求：窗口=X，压缩阈值按 X 推导，用量事件带 X；表盘分母显示 X |
| 再次输入同值 | noop ACK，无状态变化 |
| 恢复默认 | 覆盖清空，回到模型配置窗口 |
| 会话内切换模型 | 覆盖清空（三处清除点幂等），面板输入回到新模型窗口 |
| 进程重启 / 冷恢复 | 覆盖丢失；日志里历史 usage 事件的 `contextWindow` 仍为旧值（投影可读到），下一次请求被新事件覆盖 |
| 覆盖值超过 provider 真实窗口 | 请求可能被 provider 拒绝（`ProviderOverflow`）→ 既有响应式压缩兜底；与用户今天在设置页调窗口的行为一致，属用户显式选择的风险 |
| 点「持久应用」并确认 | 面板当前值写入模型设置；所有使用该模型的会话随后都用新窗口；本会话临时覆盖清空，输入框显示新模型窗口 |
| 持久应用时取消确认 / 写入失败 | 什么都不改：模型设置与本会话覆盖都保持原值 |

## 4. 所有权与不变式

| 事实 | 唯一所有者 | 存储 |
| --- | --- | --- |
| 本会话临时窗口 | `AgentRuntime.sessionContextWindowOverride` | 进程内存 |
| 模型配置窗口 | 模型配置（模型设置页 / CLI 配置） | 持久化 |

**不变式**

- **I1**：覆盖为 `null` 时，任何窗口消费点的行为与改造前逐位一致（`createRuntimeModel` 返回原句柄引用）。
- **I2**：覆盖不进入持久化、不进事件流、不跨会话；`usage.contextWindow.maxTokens` 仍只由 runtime 用量事件驱动。
- **I3（沿用）**：压缩策略合成仍是唯一入口，策略对象不得自带 `contextWindow`；覆盖经"模型句柄属性"生效，不改合成逻辑。
- **I4**：`setSessionModelSelection` / `applySubmissionExecutionState` / `emitModelSelected` 三处清除点在身份变化时都清空；同一模型内的 `reasoningLevel` 变化不清除。
- **I5**：持久写入只有一条路径——设置页用的 `savePersonalModelDraft`；聊天面板不另造配置写入通道、不把窗口塞进 v4 命令。写入成功后会话覆盖必须清空，任何时刻只有一份生效窗口事实。

## 5. 失败语义

| 场景 | 行为 |
| --- | --- |
| 载荷非法（非整数/越界） | 命令 schema 在解析边界拒绝 → failed ACK，状态不变 |
| 会话不存在 | `requireRecord` 拒绝（`session.notFound`），UI 提示沿用宿主错误通道 |
| 覆盖应用时运行中 turn 在飞 | 当前请求不可变；下一次迭代生效，不打断 |
| 持久应用时取消确认 | 不写配置、不清覆盖、**不隐式提交输入框草稿**；面板值保持用户输入，生效窗口保持原值 |
| 持久应用写入中 | 按钮禁用并显示「写入中…」，不重复提交 |
| 持久应用目标模型不在本机目录 | 拒绝并给出不可重试提示（不出现「请重试」） |
| 持久应用 revision 冲突 / 服务未就绪 | 写配置失败 → 会话覆盖不动，提示重试；重试重新取权威 revision |
| 持久应用的目标模型不在本机设置目录 | 整段拒绝并提示，不新建模型、不清覆盖 |

## 6. 迁移边界

- 无存量数据变更：新字段只活在 runtime 内存；旧客户端不认识新命令——命令面 additive，不影响旧链路。
- 旧版（非 v4）输入栏不加此入口；该链路随 v4 UI 收口清零。
- `windowTokens` 上限 `10_000_000` 只是防误输边界，不是模型真实上限的声明。

## 7. 验收

- 单元测试（`apps/zcode-cli/packages/core/tests/session-context-window-override.test.ts`）：
  - `createRuntimeModel` 在覆盖存在时包装属性、`bind()` 后仍保留覆盖；覆盖为 `null` 时返回原引用；
  - 覆盖参与压缩策略合成：`resolveRuntimeCompactPolicyConfig(config, wrappedModel).contextWindow === override`；
  - `getContextWindowState` 返回模型窗口与生效窗口；
  - `setSessionModelSelection` 身份变化清空、同模型调档不清空。
- 命令面（`packages/shared/test/input-role-policy.test.ts` 键集自动覆盖新命令）。
- UI（`packages/ui/test/contextWindowOverride.test.ts`）：K 输入解析（1–10000 整数合法，其余非法）、`±10K` 夹紧、格式化；`packages/ui/test/contextWindowPersist.test.ts`：从 Settings View 构造 personalConfig 时保留其它覆盖字段、只改 contextWindow，取不到模型返回 null。
- 手工端到端：面板内 `+10K` → 输入框与表盘分母立即变化 → 发送消息不被压缩 → 切模型后面板恢复新模型窗口；点「写入模型设置」→ 确认弹层（有「取消」）→ 写入后设置页该模型窗口同步变化、本会话临时覆盖清空。
- 取消路径端到端：输入框改成与生效值不同的数 → 点「写入模型设置」→ 点「取消」→ 本会话窗口不变、消息仍按原窗口发送。
