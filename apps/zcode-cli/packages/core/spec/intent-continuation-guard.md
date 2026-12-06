# 光说不做自动继续（intent continuation guard）

> 状态：已实施（2026-12-07）。实现与本文一致；与方案的偏差见 §15「实施记录」。
> 主责包：`apps/zcode-cli/packages/core`。其它涉及包：`packages/shared`（默认值、校验、协议字段、
> test-ids）、`packages/services`（Host 应答组装）、`packages/ui`（设置页、编辑对话框、下发比对）、
> `apps/zcode-cli/packages/bootstrap`（启动偏好 → runtimeConfig）、`packages/desktop`（E2E）。

## 1. 背景与问题

**现象**：Agent 干活干到一半，输出一句「现在打包并重启 dev，然后在浏览器里实测」就直接结束，
工具一次没调。用户得手动催「继续呀」，它才接着做。同一个会话里反复出现。

**已确认的原因**（会话 `sess_34a7c495…`，渠道 `commandcode/deepseek/deepseek-v4.1-flash`）：

- 日志里 314 次流式请求全部正常收尾，没有错误块。出问题的那几次是 `finish=stop`、`toolCalls=0`，
  流里只有文本块。也就是模型自己认为「说完了」，不是 Harness 丢了工具调用。
- 数据库里该会话有 8 处助手消息是「说了接下来要做什么」却零工具调用收尾。
- 真正输出 0 字的只有 4 条，全部是被取消的（新消息抢占、手动停止），与本问题无关。

**现有续跑机制都不覆盖这种情况**：

| 机制                                                | 触发条件                         | 为什么不管用                     |
| --------------------------------------------------- | -------------------------------- | -------------------------------- |
| 输出截断续写（`turn-output-token-continuation.ts`） | `finishReason` 是输出上限        | 这里 `finishReason=stop`         |
| Stop hook 续跑                                      | 用户自己配了钩子并要求继续       | 默认没有                         |
| 会话目标（goal）续跑                                | turn 结束后另起 turn，且目标存在 | 层级在 turn 之外，管不到 turn 内 |

**源头提示词已经尽力**：`FINISHING_WORK_PROMPT`（`context/dynamic-sections.ts`）已经写明「不要停下来等
用户重定向」，对该渠道无效。继续加强提示词没有依据，需要在运行时加一道兜底。

## 2. 设计决策

- **D1 归类：全局执行策略。** 它改变 agent 的行为（按 `packages/ui/spec/settings-scope-model.md`
  的判定三问，属第一类）。本机一份权威，自动下发到在线的执行环境，不提供按设备配置。
- **D2 生效时机：新建或重新打开的会话。** 值在会话创建时固定，走既有的
  `session/requestRuntimePreferences`，不新增热更新协议方法。界面明确写出这一点。
- **D3 存储：一个嵌套对象键 `AppSettings.intentContinuation`。** 一个键管一个开关、五个词表、三个
  参数；以后加词表组不用动任何键清单。因为 `settingService.update` 是浅合并，写入时必须整份提交。
- **D4 识别 = 可调词表 + 固定语法。** 词表决定「匹配哪些词」，句子结构规则固定不可调。固定规则是
  回测里排除误报的主力，开放出来只会被改坏。
- **D5 单一来源。** 默认值、校验、类型只在 `packages/shared` 定义一次；core 与界面都引用它，core
  不内置第二份默认值。规则引擎（正则判定）放 core。
- **D6 续跑提示固定不可配。** 提示里必须写明「先确认没做过，不要重复有副作用的动作」，这是误判
  时的最后一道保险。
- **D7 优先级：行内引导 > Stop hook > 本护栏。** 护栏是 turn 结束前的最后一道兜底，前两者要求继续
  时不参与。
- **D8 范围：子代理不生效。** 子代理的任务窄、周期短，最终回复里「建议下一步…」是常态，误判代价高，
  且父代理自有续跑通道。主会话、定时任务、闲时任务生效。
- **D9 复用现有续跑来源标记。** 续跑提示与输出截断续写是同一种东西（Harness 追加的隐藏续跑提示），
  落库、冷恢复、请求投影三处行为完全一致，复用 `OUTPUT_TOKEN_CONTINUATION_SOURCE`，零新增接入面。
- **D10 可观测：只打日志，不做界面提示。** 命中与否界面上看不出来，用户看到的只是「它自己接着干了」。

## 3. 识别规则

### 3.1 判定输入

| 输入                | 取自                             | 含义                                   |
| ------------------- | -------------------------------- | -------------------------------------- |
| `text`              | `state.modelResponse`            | 模型这一步的最终文本（不含思考过程）   |
| `finishReason`      | `result.finishReason`            | 结束原因                               |
| `turnToolCallCount` | `state.toolCallCount`            | 本轮累计工具调用次数，并行工具各算一次 |
| `continuationCount` | `state.intentContinuationCount`  | 本轮已经续跑了几次                     |
| `config`            | `this.config.intentContinuation` | 词表与参数；缺失视为关闭               |

### 3.2 词表（默认值，用户可调）

```text
planMarkers     现在  接下来  下一步  随后  先  让我  我先  直接
probeVerbs      打包  构建  重启  重写  执行  运行  跑  测试  验证  检查  确认  查看  看看
                看下  读  查  修改  改成  修复  实现  安装  提交  推送  截图  抓取  换成
                调整  对比  核对
doneRoots       完成  同步  提交  推送  恢复  修复  修好  改好  处理  落库  合并  创建
                生成  启动  停止  关闭  安装  重启  验证  确认  检查  测试  更新  上传
                添加  删除  拉取  建好  做完  搞定
handoffMarkers  建议  推荐  要不要  是否需要  需要我  取决于  你决定  你说一声  说一声  说一句
                告诉我  跟我说  你可以  由你  等你  待你  我倾向
secondPerson    你  您
```

五组的分工：

- **计划标记词**：模型宣布「接下来要做什么」时用的词。
- **动作词**：计划标记词后面跟着这些动作，才算「说了要做」。
- **已完成的词**：「已经 X」「X 了」里的 X。命中说明事情做完了。
- **交给用户决定的词**：命中说明模型在等用户拿主意。
- **对用户说话的词**：命中说明模型在回复用户，不是在说自己要做的事。

### 3.3 固定语法（不可调）

````text
排除·结构化    (^|\n)\s*([-*•]|\d+[.、)])\s+  |\n\|[-: ]+\|  |```  |https?://  |\n#{1,4}\s
排除·疑问      [？?]\s*$
排除·完成      (已|已经)[^。！？\n]{0,8}(已完成的词)  |  (已完成的词)了  |  开始[^。！？\n]{0,8}了
排除·交接      (交给用户决定的词)
排除·第二人称  (对用户说话的词)
命中·计划      (计划标记词)[^。！？\n]{0,15}?(动作词)
命中·试探      (用|拿)[^。！？\n]{1,20}?(测试|验证|确认|检查)一下
````

要点：

- 完成规则的距离窗口是 8 个字，计划规则是 15 个字，都限制在同一句内（不跨 `。！？` 和换行）。
- 词表拼进正则前逐词转义，用户输入 `(` `.` `*` 之类不会被当成语法。
- 某一组词表为空 = 该规则不参与判定，不得编译出空分支（空分支会匹配一切）。影响：`已完成的词`
  为空时完成规则只剩固定的「开始…了」；`计划标记词` 或 `动作词` 任一为空时计划规则整体停用。
- 按这种构造方式，词表编译不可能抛错；这是不变式，由单测守住，不额外包 try/catch。
- 每次判定时现编译（每个纯文本收尾步骤一次，成本可忽略），不缓存。

### 3.4 判定顺序

顺序不可调换，先排除后命中；任一步得出结论即返回：

```text
文本为空            → 不续跑 empty
超过长度上限         → 不续跑 too_long
命中对用户说话的词    → 不续跑 second_person
命中完成规则          → 不续跑 done
命中交给用户决定的词  → 不续跑 handoff
命中结构化            → 不续跑 structured
命中疑问              → 不续跑 question
命中计划规则          → 续跑 plan
命中试探规则          → 续跑 probe
其余                  → 不续跑 none
```

### 3.5 回测结果

样本：56 个会话、8 个模型、192 条纯文本收尾消息，其中 167 条是「整条消息零工具调用」。

| 规则版本                             | 真阳性（说了要做却停） | 负样本误报                          |
| ------------------------------------ | ---------------------- | ----------------------------------- |
| 宽口径（只认「现在/接下来 + 动作」） | 8/8                    | 命中 12 条只有 3 条是真的，误报 75% |
| 极窄口径                             | 1/8                    | 0                                   |
| 按动词类别区分                       | 6/8                    | 0                                   |
| **本方案（五组词表 + 固定语法）**    | **8/9**                | **0 / 196**                         |

- 漏掉的 1 条是一段 548 字的长推理，超过 300 字上限，按设计不判。
- 196 条负样本零误报；按统计上限，真实误报率不超过约 1.5%。
- 补测「本轮最少工具调用次数」门槛：9 条真阳性所在轮次到此调过 7、12、12、18、18、20、30、48、57
  次工具，全部远高于门槛 3；同时有 31 条负样本（16%）因为所在轮次工具调用不足 3 次被直接排除。
  门槛取 3 既不损失召回，又挡掉了最容易误判的「问答型」轮次。

回测脚本与样本在 `E:\Temp\intent-guard-eval\`（`backtest-v4.mjs`、`toolcount.mjs`），不进仓库；
回归向量按第 11 节固化成单测。

## 4. 运行时行为

### 4.1 触发条件（全部成立才续跑）

1. `config?.enabled === true`（`config` 缺失即关闭）。
2. `this.config.taskType !== "subagent_child"`。
3. `finishReason` 去空格、转小写后等于 `stop`。
4. 这一步没有可执行的工具调用（由所在函数的入口保证）。
5. `continuationCount < maxContinuations`，且 core 内部硬上限 3（配置值超过 3 按 3 算）。
6. `turnToolCallCount >= minToolCalls`。
7. 文本按第 3 节判定为命中。

### 4.2 插入位置与时序

落点是 `runtime/methods/turn-stop.ts` 的 `finishModelStepWithoutToolCalls`（唯一调用点在
`turn-model-step.ts`）。分支插在 Stop hook 的继续判定之后、`if (state.activeTurn)` 兜底之前。

```text
模型返回纯文本 + 0 工具调用
        │
        ▼
assistant 落库
        │
        ▼
定时任务创建工具已达上限 ──是──► break（护栏走不到）
        │否
        ▼
有行内引导可以续跑 ──是──► continue（护栏不参与）
        │否
        ▼
Stop hook 要求继续 ──是──► continue（护栏不参与）
        │否
        ▼
★ 护栏判定
   │命中                    │未命中
   ▼                        ▼
续跑提示落库              待处理引导改投队列
（隐藏提醒，不移动        │
  对话指针）              ▼
   │                    标记不可再引导
   ▼                      │
进历史 + 本轮请求          ▼
   │                    记录稳定边界
计数 +1                     │
   │                        ▼
   ▼                      break
回到「继续」
   │
   ▼
同一路 turn 内发起下一次模型请求
```

```ts
// turn-stop.ts，Stop hook 分支之后
const decision = evaluateIntentContinuation({
  /* 3.1 的五个输入 */
});
logIntentContinuation(this, state, decision);
if (decision.hit) {
  await appendIntentContinuation(this, state);
  state.intentContinuationCount += 1;
  state.turnMachine = new TurnMachineImpl(state.turnMachine.aggregateResults());
  return "continue";
}
```

续跑时和 Stop hook 的继续分支保持一致：不把 `steerable` 置为 false、不把引导改投队列、不记录稳定
边界。会话目标（goal）的续跑在 turn 之外，不受影响。

### 4.3 续跑提示与落库

提示文案固定：

```text
Your last reply described what you are about to do next, but you stopped without
calling any tools. If that work is not done yet, do it now with tool calls instead
of describing it again. Before repeating any step, check whether it already ran in
this conversation: never repeat side-effecting actions such as committing, pushing,
sending, or deleting. If everything is already done, or the next step needs a
decision from the user, say so in one sentence and stop.
```

落库方式与输出截断续写完全相同（`role: "user"`、`semantics.source = "output_token_continuation"`、
`uiVisibility: "hidden"`、`visibility: "model-only"`）：界面不渲染，冷恢复原样回放，发给模型时紧跟
在那条助手文本后面并自动补换行。

实现上把 `turn-output-token-continuation.ts` 里现有的写法抽成通用函数，两条续跑共用，不保留旧的
专用入口：

```ts
// turn-output-token-continuation.ts
export function createContinuationReminderEntry(content: string): RuntimeMessageEntry;
export async function appendContinuationReminder(
  runtime: AgentRuntimeInternal,
  state: RegularTurnLoopState,
  content: string,
): Promise<void>;
```

`appendOutputTokenContinuation` 改为调用它并保留自己的计数；`createOutputTokenContinuationEntry`
删除。护栏侧新增 `appendIntentContinuation`，同样只负责「追加提示 + 自己的计数」。

### 4.4 计数与上限

- 计数器 `intentContinuationCount` 加在 `RegularTurnLoopState`，紧邻 `stopHookContinuationCount`，
  在 `turn.ts` 创建 loop state 处初始化为 0。
- 每个用户轮从 0 开始，只在护栏续跑时加一。默认上限 1：催一次仍然光说不做，就不再催，交给用户。
- 冷恢复续跑时计数从 0 重新开始，最多多催一次。接受这个边界，不为它去历史里数条目。

### 4.5 日志

事件 `model.response.intent_continuation`，`module: "core.runtime"`。

| 字段                | 含义                            |
| ------------------- | ------------------------------- |
| `status`            | `continued`（续跑）或 `skipped` |
| `reason`            | 3.4 里的结论                    |
| `textLength`        | 文本字数                        |
| `continuationCount` | 续跑前已续跑次数                |
| `toolCallCount`     | 本轮累计工具调用次数            |

命中记 `info`，未命中记 `debug`。不记文本原文。

## 5. 设置链路

### 5.1 归属与生效时机

全局执行策略：本机 `setting.json` 是唯一权威，改一次自动同步到在线的远程设备。值在会话创建或
冷恢复时由 Host 应答、bootstrap 带进 `runtimeConfig`，运行中的会话不受影响。

### 5.2 数据结构

```ts
export interface IntentContinuationPreferences {
  enabled: boolean;
  planMarkers: string[];
  probeVerbs: string[];
  doneRoots: string[];
  handoffMarkers: string[];
  secondPerson: string[];
  /** 50–2000，默认 300 */
  maxTextLength: number;
  /** 0–20，默认 3 */
  minToolCalls: number;
  /** 1–3，默认 1 */
  maxContinuations: number;
}
```

校验规则（`packages/shared` 一处定义）：

- 单个词：去首尾空格后 1–24 个字符。
- 单组：最多 64 个词，允许为空。
- 写入时整份校验，不合格直接拒绝（界面在保存前已经拦住，正常走不到这里）。
- 读取时逐字段回落：某个词表组不合法，只让这一组回默认，开关和其它组不受影响。

### 5.3 数据流

```text
设置页（本机权威）                         在线远程执行环境
──────────────────                        ────────────────
开关 / 对话框「保存」
  │ 整份对象
  ▼
settingService.update（浅合并 + 校验）
  │
  ├─ onDidUpdate(keys 含 intentContinuation)
  │     └─ 触发一次偏好同步：本项没有热更新方法，对运行中会话无效果
  │
  └─ 下发比对：对象键按内容比较，只在有差异时写 ──► 远端 setting.json
                                                        │
新建 / 冷恢复会话                                      │
  │ session/requestRuntimePreferences                  │
  ▼                                                    ▼
resolveSessionRuntimePreferences            远端 Host 同名方法
  │ settings.intentContinuation ?? 默认                │
  ▼                                                    ▼
协议 schema（缺字段补默认值）←──────────────────────────┘
  │
  ▼
bootstrap：startupPreferences → runtimeConfig.intentContinuation
  │
  ▼
core：AgentRuntimeConfig.intentContinuation → 护栏判定
```

### 5.4 各层接入点

| 层        | 文件                                                    | 改动                                                                                                                                                                                      |
| --------- | ------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| shared    | `src/intent-continuation-preferences.ts`（新）          | 常量、默认值、zod schema、类型、`resolveIntentContinuationPreferences`、`parseIntentContinuationWordListDraft`、`formatIntentContinuationWordList`、`isSameIntentContinuationPreferences` |
| shared    | `src/index.ts`                                          | `export * from "./intent-continuation-preferences.js"`                                                                                                                                    |
| shared    | `src/protocol.ts`                                       | `AppSettings.intentContinuation?: IntentContinuationPreferences`                                                                                                                          |
| shared    | `src/validationAppSettings.ts`                          | 完整 schema 与 patch schema **两处**都声明                                                                                                                                                |
| shared    | `src/app-runtime-preferences.ts`                        | `GLOBAL_EXECUTION_SETTING_KEYS` 加 `"intentContinuation"`                                                                                                                                 |
| shared    | `src/zcode-protocol/index.ts`                           | `zcodeSessionRuntimePreferencesResultSchema` 加字段并带默认值                                                                                                                             |
| shared    | `src/test-ids.ts`                                       | 6.8 的 test-id 常量                                                                                                                                                                       |
| services  | `src/node.ts`                                           | `resolveSessionRuntimePreferences` 加 `intentContinuation`                                                                                                                                |
| core      | `src/runtime/types.ts`                                  | `AgentRuntimeConfig.intentContinuation?: IntentContinuationPreferences`                                                                                                                   |
| core      | `src/runtime/methods/turn-intent-continuation.ts`（新） | 词表编译、判定、日志、续跑                                                                                                                                                                |
| core      | `src/runtime/methods/turn-output-token-continuation.ts` | 抽出共用的续跑提醒函数                                                                                                                                                                    |
| core      | `src/runtime/methods/turn-stop.ts`                      | 4.2 的分支                                                                                                                                                                                |
| core      | `src/runtime/methods/turn-loop-state.ts`、`turn.ts`     | 计数器                                                                                                                                                                                    |
| bootstrap | `src/zcode-protocol/server-operations.ts`               | `intentContinuation: startupPreferences.intentContinuation`                                                                                                                               |
| bootstrap | `src/app/runtime-config.ts`                             | 日志上下文带上生效值                                                                                                                                                                      |
| ui        | `src/settings/IntentContinuationSetting.tsx`（新）      | 设置页的两行                                                                                                                                                                              |
| ui        | `src/settings/IntentContinuationEditorDialog.tsx`（新） | 编辑对话框                                                                                                                                                                                |
| ui        | `src/settings/intentContinuationEditorModel.ts`（新）   | 草稿、校验、比较，不含 JSX                                                                                                                                                                |
| ui        | `src/settingsPageHelpers.tsx`                           | `AgentBehaviorSectionContent` 挂载                                                                                                                                                        |
| ui        | `src/hooks/useGlobalExecutionSettingsFanout.ts`         | 对象键按内容比较                                                                                                                                                                          |
| ui        | `src/settings-search/settingsSearchIndex.ts`            | 搜索索引                                                                                                                                                                                  |
| ui        | `src/i18n/locales/zh-CN.ts`、`en-US.ts`                 | 6.5 的文案                                                                                                                                                                                |
| desktop   | `test/e2e/conversation-session/execution/`（新）        | 第 11 节的 E2E                                                                                                                                                                            |
| 根        | `scripts/engineering-test-files.json`                   | 登记上面的 E2E                                                                                                                                                                            |

新模块是叶子模块：只依赖 zod 和 `import type` 的 `AppSettings`，不反向引用 `zcode-protocol/index.ts`，
避免循环。

### 5.5 必须处理的三处

1. **下发比对用的是 `Object.is`**（`useGlobalExecutionSettingsFanout.ts` 的
   `diffGlobalExecutionSettings`）。对象值永远判「不相等」，不处理的话每次比对都会把词表重写一遍
   远端。改法：`intentContinuation` 这一键改用 `isSameIntentContinuationPreferences` 比较，其余键不变。
2. **设置 schema 有两份声明**（完整 schema 与 patch schema），并且完整 schema 不认识未知键。少声明
   任何一处，保存时这个键都会被悄悄剥掉。
3. **协议结果 schema 是 strict 的**，新旧版本混用时多出的字段会让解析失败。本机自测前必须重建
   CLI 产物（`build-desktop-agent-cli.mjs`），否则看到的是「设置保存了但不生效」。

跨窗口广播的 payload 也是 strict 的，本项**不进**广播 payload，不需要改。

## 6. 界面施工说明

### 6.1 入口

设置 → 行为与工具 → 第二张卡片，紧跟「提问自动继续」那一行。手机远控下整段只读，沿用现有分支。

```text
┌ 第二张卡片 ──────────────────────────────────────────────┐
│ 回复语言                               [简体中文 ▾]      │
│ 交互行为                               [选择 ▾]          │
│ 提问自动继续                           [●———]            │
│ 光说不做自动继续                       [———○]   ← 新      │
│   开启后，模型说了「接下来去做某事」却直接结束时…          │
│ 关键词表                               [ 编辑 ] ← 新      │
│   用来判断模型是不是「光说不做」。默认值经过…              │
│ 插件自动推荐 …                                            │
│ 动态工作流 …                                              │
│ 授权超时自动拒绝 …                                        │
│ 模型 IO 全量保留 …                                        │
└──────────────────────────────────────────────────────────┘
```

- **行 1**：`SettingsRow`，`searchId="settings.intentContinuation"`，控件是 `Switch`。
- **行 2**：只在开关开启时渲染。`SettingsRow`，不带 `searchId`，控件是
  `Button variant="secondary" size="sm"`，文字「编辑」。
- 组件自带取数与写入，照 `PluginAutoRecommendationSetting` 的写法：`useBaseWorkspaceServices()` +
  `useSettings({ services })`，保证读写的是本机权威而不是当前标签页的远端设置。
  在 `AgentBehaviorSectionContent` 里以 `{hasServices ? <IntentContinuationSetting /> : null}`
  挂载，不加新 props，不动 `SettingsPage.tsx`。
- 开关：`checked = settings.intentContinuation?.enabled ?? true`。`loading` 或写入期间禁用，不做乐观
  翻转。写入是 `update({ intentContinuation: { ...当前整份, enabled } })`。失败时 toast 并 `logger.warn`，
  成功不提示。

### 6.2 编辑对话框布局

```text
┌──────────────────────────────────────────────────────────────┐
│ 光说不做的判断词表                                         [×]│
│ 一行一个词。某一组留空，表示判断时不看这一组。                 │
├──────────────────────────────────────────────────────────────┤
│ ⚠ 默认值经过真实对话回测。调整后可能误判，让模型重复做已经做完  │
│   的事。除非你很确定，否则尽量不要修改。                       │
├──────────────────────────────────────────────────────────────┤
│ （以下区域可滚动）                                             │
│                                                              │
│ 计划标记词                                          8 / 64    │
│ 模型说「接下来要做什么」时会用的词。                           │
│ ┌──────────────────────────────────────────────────────────┐ │
│ │ 现在                                                     │ │
│ │ 接下来                                                   │ │
│ │ …                                                       │ │
│ └──────────────────────────────────────────────────────────┘ │
│                                                              │
│ 动作词                                            29 / 64     │
│ 计划标记词后面跟着这些动作，才算「说了要做」。                  │
│ ┌──────────────────────────────────────────────────────────┐ │
│ …（共五组，结构相同）                                          │
│                                                              │
│ 判定参数                                                      │
│ 文本长度上限           本轮最少工具调用次数      最多续跑次数    │
│ [ 300              ]  [ 3                  ]  [ 1          ]  │
│ 模型最后一段文字超过   本轮至少调过这么多次      同一轮里最多    │
│ 这个字数…             工具…                   自动让它继续几次  │
├──────────────────────────────────────────────────────────────┤
│ 保存后自动同步到在线的远程设备，对之后新建或重新打开的会话生效。 │
│                              [ 恢复默认 ]  [ 取消 ]  [ 保存 ]  │
└──────────────────────────────────────────────────────────────┘
```

- `DialogContent`：宽 `sm:max-w-[640px]`，高 `max-h-[85vh]`，纵向弹性布局；标题、提示条、页脚固定，
  中间区域 `overflow-y-auto`。窄屏（手机）宽度撑满。
- 提示条：`Alert variant="warning"`，含 `AlertTitle`「尽量不要修改」与 `AlertDescription`（6.5 的
  `Warning`）。
- 词表区五组按 3.2 的顺序排列，每组：标签 + 右侧计数、一句说明、`Textarea`。
  `Textarea`：`min-h-[96px] max-h-[200px]`、等宽字体、`resize-none`，`field-sizing-content` 自动长高。
- 参数区：三个 `Input inputMode="numeric"` 横排（窄屏纵排），每个上方标签、下方一句说明。
- 页脚：左侧生效说明（`text-ui-sm text-foreground-subtle`），右侧按钮
  `DialogFooter`：恢复默认（`variant="ghost"`）、取消（`variant="outline"`）、保存（默认变体）。

### 6.3 交互与状态

| 状态               | 表现                                                                    |
| ------------------ | ----------------------------------------------------------------------- |
| 设置未读取完       | 「编辑」按钮禁用，对话框打不开                                          |
| 打开               | 草稿 = 当前生效值（缺失时为默认值），所有输入可编辑，焦点落在第一个词表 |
| 未修改             | 「保存」「恢复默认」禁用                                                |
| 已修改             | 「保存」可用；草稿与默认值不同时「恢复默认」可用                        |
| 本地校验不通过     | 出错字段下方显示红色错误文案，`aria-invalid`，「保存」禁用              |
| 保存中             | 「保存」显示「保存中…」并禁用，其余按钮与全部输入禁用                   |
| 保存成功           | 对话框关闭，无提示                                                      |
| 保存失败           | 对话框不关，toast「保存失败，请重试」，草稿保留，控件恢复可用           |
| 恢复默认           | 只把草稿换回默认值，不写入、不关窗；用户仍需点「保存」                  |
| 有关闭未保存的修改 | Esc、点遮罩、点右上角叉、点「取消」都先弹确认「放弃未保存的修改？」     |
| 没有未保存的修改   | 以上四种操作直接关闭                                                    |

确认框用全局的 `useConfirmDialog`（写法见 `BotsDialog.tsx` 的 `handleDelete`），确认按钮
`confirmVariant: "destructive"`。对话框用受控 `open`，在 `onOpenChange(false)` 里拦截。

### 6.4 本地校验

草稿转值时先规整：按行拆分、去首尾空格、丢弃空行、按首次出现去重。校验在每次输入后即时进行：

| 对象     | 规则                                        | 不通过时的文案 key    |
| -------- | ------------------------------------------- | --------------------- |
| 单个词   | 去空格后 1–24 个字符                        | `…Error.wordTooLong`  |
| 单组     | 去重后不超过 64 个                          | `…Error.tooManyWords` |
| 三个参数 | 整数且在 5.2 的范围内；输入框为空也算不通过 | `…Error.numberRange`  |

每组标签右侧的计数超过 64 时变为 `text-destructive`。规整与校验的逻辑放在
`intentContinuationEditorModel.ts`，拆行、去重两个纯函数放 shared。

### 6.5 文案

| key                                      | zh-CN                                                                                          | en-US                                                                                                                                                                       |
| ---------------------------------------- | ---------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `settings.intentContinuation`            | 光说不做自动继续                                                                               | Auto-continue after announcing next steps                                                                                                                                   |
| `…Description`                           | 开启后，模型说了「接下来去做某事」却直接结束时，会自动让它接着做。                             | When on, if the agent says what it will do next and then stops, it is automatically asked to continue.                                                                      |
| `settings.intentContinuationWordLists`   | 关键词表                                                                                       | Keyword lists                                                                                                                                                               |
| `…WordListsDescription`                  | 用来判断模型是不是「光说不做」。默认值经过真实对话回测，一般不需要修改。                       | Used to decide whether the agent stopped without acting. The defaults were back-tested on real conversations and rarely need changes.                                       |
| `settings.intentContinuationEdit`        | 编辑                                                                                           | Edit                                                                                                                                                                        |
| `settings.intentContinuationDialogTitle` | 光说不做的判断词表                                                                             | Keywords for auto-continue                                                                                                                                                  |
| `…DialogDescription`                     | 一行一个词。某一组留空，表示判断时不看这一组。                                                 | One word per line. Leave a group empty to skip it when deciding.                                                                                                            |
| `…WarningTitle`                          | 尽量不要修改                                                                                   | Better left unchanged                                                                                                                                                       |
| `…Warning`                               | 默认值经过真实对话回测。调整后可能误判，让模型重复做已经做完的事。除非你很确定，否则不要改动。 | The defaults were back-tested on real conversations. Changes can cause false positives that make the agent redo finished work. Unless you are sure, leave them as they are. |
| `…Group.planMarkers`                     | 计划标记词                                                                                     | Plan markers                                                                                                                                                                |
| `…GroupHint.planMarkers`                 | 模型说「接下来要做什么」时会用的词。                                                           | Words the agent uses to announce what it will do next.                                                                                                                      |
| `…Group.probeVerbs`                      | 动作词                                                                                         | Action verbs                                                                                                                                                                |
| `…GroupHint.probeVerbs`                  | 计划标记词后面跟着这些动作，才算「说了要做」。                                                 | A plan marker counts only when one of these actions follows it.                                                                                                             |
| `…Group.doneRoots`                       | 已完成的词                                                                                     | Done words                                                                                                                                                                  |
| `…GroupHint.doneRoots`                   | 「已经…」「…了」里出现这些词，说明事情做完了，不会续跑。                                       | In "already …" or "… done" phrasing, these words mean the work is finished, so the agent will not be continued.                                                             |
| `…Group.handoffMarkers`                  | 交给用户决定的词                                                                               | Hand-off words                                                                                                                                                              |
| `…GroupHint.handoffMarkers`              | 出现这些词，说明模型在等你拿主意，不会续跑。                                                   | These words mean the agent is waiting for your decision, so it will not be continued.                                                                                       |
| `…Group.secondPerson`                    | 对用户说话的词                                                                                 | Second-person words                                                                                                                                                         |
| `…GroupHint.secondPerson`                | 出现这些词，说明模型在回复你，而不是在说自己要做的事，不会续跑。                               | These words mean the agent is replying to you rather than stating its own next action, so it will not be continued.                                                         |
| `…ParamsTitle`                           | 判定参数                                                                                       | Thresholds                                                                                                                                                                  |
| `…Param.maxTextLength`                   | 文本长度上限                                                                                   | Max text length                                                                                                                                                             |
| `…ParamHint.maxTextLength`               | 模型最后一段文字超过这个字数，就当作正常汇报，不续跑。                                         | If the agent's final text is longer than this, it is treated as a normal report and not continued.                                                                          |
| `…Param.minToolCalls`                    | 本轮最少工具调用次数                                                                           | Min tool calls this turn                                                                                                                                                    |
| `…ParamHint.minToolCalls`                | 本轮至少调过这么多次工具，才会判断要不要续跑。                                                 | The check only runs once the turn has made at least this many tool calls.                                                                                                   |
| `…Param.maxContinuations`                | 最多续跑次数                                                                                   | Max continuations                                                                                                                                                           |
| `…ParamHint.maxContinuations`            | 同一轮里最多自动让它继续几次。                                                                 | How many times the agent may be continued within the same turn.                                                                                                             |
| `…WordCount`                             | {count} / {max}                                                                                | {count} / {max}                                                                                                                                                             |
| `…Error.wordTooLong`                     | 单个词最多 {max} 个字符                                                                        | A word can be at most {max} characters                                                                                                                                      |
| `…Error.tooManyWords`                    | 每组最多 {max} 个词，当前 {count} 个                                                           | A group can have at most {max} words (now {count})                                                                                                                          |
| `…Error.numberRange`                     | 请输入 {min}–{max} 之间的整数                                                                  | Enter a whole number from {min} to {max}                                                                                                                                    |
| `…EffectiveNote`                         | 保存后自动同步到在线的远程设备，对之后新建或重新打开的会话生效。                               | Saves sync automatically to online remote devices and apply to sessions opened from then on.                                                                                |
| `…RestoreDefaults`                       | 恢复默认                                                                                       | Restore defaults                                                                                                                                                            |
| `…Save`                                  | 保存                                                                                           | Save                                                                                                                                                                        |
| `…Saving`                                | 保存中…                                                                                        | Saving…                                                                                                                                                                     |
| `…Cancel`                                | 取消                                                                                           | Cancel                                                                                                                                                                      |
| `…SaveError`                             | 保存失败，请重试                                                                               | Could not save. Try again.                                                                                                                                                  |
| `…ToggleSaveError`                       | 设置失败，请重试                                                                               | Could not update the setting. Try again.                                                                                                                                    |
| `…DiscardTitle`                          | 放弃未保存的修改？                                                                             | Discard unsaved changes?                                                                                                                                                    |
| `…DiscardDescription`                    | 关闭后，这次调整不会保存。                                                                     | If you close now, these changes will not be saved.                                                                                                                          |
| `…DiscardConfirm`                        | 放弃                                                                                           | Discard                                                                                                                                                                     |

表中 `…` 是 `settings.intentContinuation`。只加 zh-CN 与 en-US，其余语言按现状回退。

### 6.6 动效

全部沿用组件默认：对话框淡入缩放、遮罩淡入、开关滑块过渡。提示条与错误文案不加动效，保存中不改
布局（按钮宽度按「保存中…」预留）。

### 6.7 可访问性与搜索

- `Switch` 的 `aria-label` 是行 1 的标签；每个 `Textarea` 与 `Input` 的 `aria-label` 是各自的标签。
- 错误文案通过 `aria-describedby` 关联到对应输入。
- 搜索索引加一条：`{ id: "settings.intentContinuation", section: "agentBehavior",
description: "settings.intentContinuationDescription", visibility: "all" }`。跳转目标是行 1。

### 6.8 文件与标识符

test-id（`packages/shared/src/test-ids.ts`，紧随 `TID_SETTINGS_PERMISSION_REQUEST_AUTO_DENY_SWITCH`）：

```ts
TID_SETTINGS_INTENT_CONTINUATION_SWITCH = "settings-intent-continuation-switch";
TID_SETTINGS_INTENT_CONTINUATION_EDIT_BUTTON = "settings-intent-continuation-edit-button";
TID_SETTINGS_INTENT_CONTINUATION_DIALOG = "settings-intent-continuation-dialog";
TID_SETTINGS_INTENT_CONTINUATION_EDITOR_FIELD = "settings-intent-continuation-editor-field"; // testId(base, 字段名)
TID_SETTINGS_INTENT_CONTINUATION_EDITOR_PARAM = "settings-intent-continuation-editor-param"; // testId(base, 参数名)
TID_SETTINGS_INTENT_CONTINUATION_ERROR = "settings-intent-continuation-error"; // testId(base, 字段名或参数名)
TID_SETTINGS_INTENT_CONTINUATION_RESTORE_BUTTON = "settings-intent-continuation-restore-button";
TID_SETTINGS_INTENT_CONTINUATION_SAVE_BUTTON = "settings-intent-continuation-save-button";
TID_SETTINGS_INTENT_CONTINUATION_CANCEL_BUTTON = "settings-intent-continuation-cancel-button";
```

用到的现成组件：`Dialog` 系列、`Alert` 系列（`variant="warning"`）、`Textarea`、`Input`、`Button`、
`Switch`、`toast`、`SettingsRow`、`useConfirmDialog`。

## 7. 所有权与不变式

- 默认值、校验、类型的唯一所有者是 `packages/shared/src/intent-continuation-preferences.ts`。core 没有
  第二份默认值，`runtimeConfig.intentContinuation` 缺失即关闭。
- 判定逻辑的唯一所有者是 core 的 `turn-intent-continuation.ts`：`buildIntentContinuationRules`、
  `classifyIntentContinuation`（文本规则）、`evaluateIntentContinuation`（4.1 的完整闸门）都是纯函数。
- 设置的唯一权威是本机 `setting.json`，远端副本只由下发写入。
- 续跑提示条目的唯一写法是 `appendContinuationReminder`。
- `intentContinuationCount` 每个用户轮从 0 开始，只在护栏续跑时加一。
- 续跑提示文案、固定语法、core 硬上限 3 不可配置。
- 日志不记文本原文。

## 8. 失败语义

| 情况                             | 结果                                                       |
| -------------------------------- | ---------------------------------------------------------- |
| 设置项缺失                       | 使用默认值（开启 + 默认词表）                              |
| 某个词表组不合法                 | 只让这一组回默认，开关与其它组不变                         |
| 整个值不是对象                   | 整项回默认                                                 |
| 保存被校验拒绝                   | 界面 toast，草稿保留                                       |
| 远端或 Host 版本较旧、不认识该键 | 写入被剥掉，不报错；界面重开后看到默认值                   |
| 续跑提示落库失败                 | 向上抛错，与输出截断续写一致，不退化成只在内存里的续跑     |
| 误判（事情其实做完了）           | 续跑提示要求模型先核对、不重复副作用动作；默认每轮只催一次 |
| 催过之后仍然光说不做             | 不再催，turn 正常结束，由用户决定                          |

## 9. 迁移边界

- 没有数据迁移：旧设置的这一项缺失，等同默认开启。
- 回滚到旧版本后，库里多出的设置键会被旧 schema 剥离，不影响其它设置。
- 续跑提示复用现有来源标记，旧版本读写这些记录没有兼容问题。
- 协议字段进了 strict schema，新旧版本必须成套升级；版本指纹门禁已覆盖这一点。

## 10. 实施清单

按依赖顺序，每步结束跑该步的验证再进下一步：

1. **shared**：新建叶子模块并导出；`protocol.ts`、两处设置 schema、全局执行键清单、协议结果
   schema、test-ids。验证：`pnpm typecheck`、shared 单测。
2. **services**：`resolveSessionRuntimePreferences` 带上该字段。验证：Host 同步单测。
3. **core**：新文件；抽出共用续跑函数；`turn-stop.ts` 分支；计数器。验证：core 单测、
   `pnpm typecheck:cli`。
4. **bootstrap**：映射与日志上下文。验证：`pnpm typecheck:cli`。
5. **ui**：编辑模型 → 对话框 → 设置行 → 挂载 → 下发比对 → 搜索索引 → 文案。验证：`pnpm typecheck`、
   `pnpm lint`（重点看 `react/exhaustive-deps` 与 `react/rules-of-hooks`）、`pnpm typecheck:critical`、
   ui 单测。
6. **E2E**：新用例并登记。验证：单独跑该用例。
7. **文档**：`packages/ui/spec/settings-scope-model.md` 的成员清单加一项；`CONTEXT.md` 加词条
   「光说不做自动继续」；`README.md` 与 `README.en.md` 的增强章节各加一条。
8. 收尾：`pnpm verify:pre-push`。

## 11. 测试

**core 单测**（`tests/`，vitest）：

- 规则表（纯函数，表驱动）。应命中的：「…全过。现在打包并重启 dev，然后在浏览器里实测。」
  「…用 curl 通过这个代理测试一下实际连通性。」不应命中的：含「你/您」；「已完成…」「提交了」；
  「建议…」「要不要…」；带列表、代码块、链接、标题；以问号结尾；超过长度上限；空文本。
  向量取自回测样本，含路径或地址的句子改写成同结构的等价句。
- 词表边界：空词表等于规则停用（尤其清空「对用户说话的词」后，含「你」的文本不再被它排除）；
  含正则特殊字符的词按字面匹配；编译不抛错。
- 控制流（`createTestAgentRuntime` + 可编程 `modelAdapter.generateText`，范式见
  `tests/runtime-output-token-continuation-control-flow.test.ts`）：
  - 命中：适配器被再次调用；第二次请求里助手文本之后跟着续跑提示；落库记录
    `semantics.source === "output_token_continuation"` 且界面不可见。
  - 4.1 的每个条件各一条不触发的用例（关闭、子代理、非 `stop`、工具次数不足、已达上限）。
  - 催过一次后再次光说不做：没有第三次请求。
  - Stop hook 要求继续：护栏不参与。
  - 续跑后 `steerable` 仍为 true，待处理引导没有被改投队列。
  - 冷恢复：续跑提示按原来源与原文读回。

**shared 单测**：schema 默认值；逐字段回落；长度与数量上限；拆行与去重；两个值内容相同即判相等。

**services 单测**：`resolveSessionRuntimePreferences` 的结果带 `intentContinuation`，缺失时是默认值。

**ui 单测**（`packages/ui/test/`，带 `// @vitest-environment jsdom`）：

- 下发比对：词表内容相同不产生补丁；内容不同或远端缺失时产生补丁；其余键行为不变。
- 编辑模型：校验文案、是否已修改、是否等于默认值。
- 设置行与对话框：开关写入整份对象；关闭后「关键词表」行不渲染；保存写入整份对象；恢复默认只改
  草稿；有关闭未保存修改时弹确认。

**E2E**（`packages/desktop/test/e2e/conversation-session/execution/conversation-session-intent-continuation-setting.test.ts`，
写法参照 `permissions/conversation-session-ask-user-question-auto-resolution-setting.test.ts`）：

1. 打开设置 → 行为与工具，开关存在且默认开启。
2. 点「编辑」，对话框出现，5 个词表输入框与 3 个数字输入齐全。
3. 在「计划标记词」末尾加一行并保存，对话框关闭；读设置文件断言新词在、其余字段等于默认。
4. 重新打开对话框，输入框回显刚才的词。
5. 点「恢复默认」再保存，设置回到默认。
6. 关闭开关：`enabled` 为 false、词表保持不变、「关键词表」行消失。

## 12. 验收路径

1. 本机自测前重建 CLI 产物并重启应用（见 5.5 第 3 点）。
2. 设置页：能找到开关、能打开对话框、保存后重开回显正确、恢复默认可用。
3. 真实复现：用出问题的渠道重跑当时那类任务，日志里出现
   `event=model.response.intent_continuation status=continued reason=plan|probe`，随后会话自己继续调用工具。
4. 关闭开关 → 新建会话 → 行为回到从前（光说不做后停下）。
5. 远端：本机改词表后，在线远程设备的 `setting.json` 同步更新；远端新建会话的日志里生效值与界面
   一致。只改一次，之后不再反复写远端。

## 13. 遗留

**本方案范围内**：中文词表；主会话、定时任务、闲时任务生效；新建或重新打开的会话生效；zh-CN 与
en-US 文案。

**另立任务（不阻塞本方案）**：

- 其它语言的词表（英文等）与按回复语言自动切换。
- 对运行中的会话热更新（需要新增协议方法）。
- 子代理生效（需要先验证子代理上的误判率）。
- 命中与误判的统计面板、对话框里的「试一句」预览。
- 词表导入导出。
- ja-JP、ko-KR、ru-RU 文案。
- 命中时在界面上给一条弱提示。
- 把回测脚本收进仓库，作为长期评测工具。
- 独立的续跑来源标记（仅为数据库里可区分两种续跑；需先做旧版本兼容性评估，见 D9）。

## 14. 待确认（供事后否决）

以下四项按推荐值写入方案，不需要回复；不同意直接说。

1. **默认开启。** 推荐开：零误报的回测结果加上每轮只催一次的上限，风险可控。
2. **子代理不生效。** 推荐不做：误判代价高于收益。
3. **命中时不做界面提示，只打日志。** 推荐不做：用户看到的只是「它自己接着干了」，符合预期。
4. **每轮最多自动续跑 1 次。** 推荐保持 1：催一次无效说明模型确实不想做，继续催只会浪费额度。

## 15. 实施记录

- 日志里的 `status` 字段（`continued` / `skipped`）与公共 `LogContext["status"]` 的字面量集合冲突；
  实现用一次类型收窄保留业务语义，并加中文注释说明，不扩张公共日志类型。
- `packages/shared/test/global-execution-settings.test.ts` 从 13 键改为 14 键，并断言默认下发包含
  默认词表；`packages/shared/vitest.config.ts` 把本次相关的四个 shared 测试登记进 include。
- services 层没有新增独立单测：`resolveSessionRuntimePreferences` 是
  `createNodeZCodeAgentService` 的内联闭包，无法低成本直测；正确性由「协议结果 schema 必填」
  的类型约束与 shared 侧 `resolveIntentContinuationPreferences` 的单测共同覆盖。
- E2E 是纯设置页用例（`prepareConversationE2E({ skipProvider: true })`），不依赖模型 fixture，
  覆盖 §11 的六步交互。
