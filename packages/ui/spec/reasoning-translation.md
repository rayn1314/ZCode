# 思考过程翻译（显示层）与「用回复语言思考」对照选项

## 背景与问题

模型思考（reasoning / thinking）常以英文输出，而界面语言是中文的用户读起来费劲：思考块本来就是"给人看的过程"，读得慢等于白给。

调研结论见 [reasoning-machine-translation.md](file:///e:/ZCode/docs/ui/reasoning-machine-translation.md)。要点：

- 思考内容在协议里是独立流式轨道，投影后落在 `ReasoningRow.text`（已累计的整段文本），renderer 拿到的不是 chunk 流。
- 已确认产品取舍：**只做显示层**，不改投影、不改持久化消息、不覆盖 CLI TUI；译文不持久化；是否需要翻译用机械启发式判断，绝不为此调模型；只在用户展开思考行时才翻。

本文档定义该功能的行为、所有权、失败语义与文件级改动清单。**实现前需评审通过。**

涉及包：`packages/ui`（主责）、`packages/shared`、`packages/services`、`packages/desktop`；对照选项额外涉及 `apps/zcode-cli`。

## 范围

**做**：桌面与 Web 客户端的思考块显示层翻译；一行内原文/译文切换；一个"让模型用回复语言思考"的对照开关。

**不做**：

- 不翻译折叠态摘要、不翻译正文回复、不翻译工具输出。
- 不把译文写进 session 存储、不写进 `ConversationRow`、不写进会话分享、不进模型上下文。
- 不新增"自动展开思考并翻译"。
- 不覆盖 CLI TUI（`apps/zcode-cli/packages/tui`）。
- 不为了判断"该不该翻"调用模型。

## 设计决策

### 1. 插入位置：renderer 显示层 + Host 服务承担网络

```text
ReasoningRow.text（只读事实）
        │
        ▼
renderer：分段 + 启发式判定 + 调度       ← 只在「行已展开 && 开关开」时工作
        │  RPC
        ▼
Host：IReasoningTranslationService       ← 端点协议、超时、限额、错误分类、去重
        │  nodeApiNetwork（受 httpProxy / CA 设置影响）
        ▼
公共翻译端点
        │
        ▼
renderer 内存缓存 → 译文视图
```

理由：原文与模型上下文零污染；桌面与 Web 共用 `packages/ui` 一份实现；失败天然退回原文；开关不需要跨进程推送。

### 2. 服务矩阵：默认免鉴权 Microsoft，其余按用户选择，绝不自动切换

**默认 `microsoft`**：免 Key、免代理、国内通常可达，打开开关就能用。不默认 Google（国内需代理），也不默认任何需要 Key 的服务（首次使用不应该先教用户申请凭据）。

选型按"零配置优先、官方其次、自建兜底、国内直连补充"四层铺开，覆盖业界常见服务：

| 代号                | 显示名           | 端点协议                                                                                                                                                                                                   | 需要 Key          | 配置字段                                                                 | 单次上限       | 额度 / 计费        | 国内可达       | 取舍                                                                                               |
| ------------------- | ---------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------- | ------------------------------------------------------------------------ | -------------- | ------------------ | -------------- | -------------------------------------------------------------------------------------------------- |
| `microsoft`（默认） | Microsoft        | `POST https://edge.microsoft.com/translate/translatetext`，body 为**字符串数组** `["..."]`                                                                                                                 | 否                | —                                                                        | 本地 3000 字符 | 无承诺（匿名端点） | 通常可用       | DSH 默认选项；实测响应 `[{detectedLanguage, translations:[{text}]}]`；可能限流或改格式，失败即原文 |
| `google`            | Google           | `POST https://translate.googleapis.com/translate_a/single?client=gtx&sl=auto&tl=<tag>&dt=t`，form body `q=`                                                                                                | 否                | —                                                                        | 约 4000 字符   | 无承诺             | **需代理**     | 译文分段返回，必须按顺序拼接；429 / CAPTCHA 限流；非公开端点                                       |
| `deepl`             | DeepL            | `POST https://api-free.deepl.com/v2/translate` / `https://api.deepl.com/v2/translate`，头 `Authorization: DeepL-Auth-Key <key>`                                                                            | 是                | `apiKey`                                                                 | 随套餐         | Free 50 万字符/月  | 通常需代理     | 质量优先；key 以 `:fx` 结尾自动走 free 端点；语言 tag 必须大写                                     |
| `azure`             | Azure Translator | `POST https://api.cognitive.microsofttranslator.com/translate?api-version=3.0&to=<tag>`，头 `Ocp-Apim-Subscription-Key` / `Ocp-Apim-Subscription-Region`；中国区换成 `https://api.translator.azure.cn/...` | 是                | `apiKey` + `region`                                                      | 5 万字符/请求  | F0：200 万字符/月  | 中国区官方可用 | 官方 SLA 与计费口径；`region` 同时决定是否走中国区端点                                             |
| `libretranslate`    | LibreTranslate   | `POST {baseUrl}/translate`，body `{q, source:"auto", target, format:"text", api_key?}`                                                                                                                     | 自建否 / 实例需要 | `baseUrl`（+ 可选 `apiKey`）                                             | 随实例         | 自建免费（AGPL）   | 取决于部署     | 合规 / 内网场景；地址由用户填，默认不带任何公网默认值                                              |
| `baidu`             | 百度翻译         | `POST https://fanyi-api.baidu.com/api/trans/vip/translate`，`sign=md5(appid+q+salt+secret)`                                                                                                                | 是                | `appId` + `secretKey`                                                    | 6000 字节/请求 | 标准版 5 万字符/月 | 直连可用       | 国内最常用；语言代码是自有体系（`jp` / `kor` / `cht`），需单独映射                                 |
| `tencent`           | 腾讯云机器翻译   | `POST https://tmt.tencentcloudapi.com`，`Action=TextTranslate`，TC3-HMAC-SHA256 签名                                                                                                                       | 是                | `secretId` + `secretKey`（+ 可选 `region`，默认 `ap-guangzhou`）         | 5000 字符/请求 | 按量计费           | 直连可用       | 签名较重，但有官方文档口径；错误码统一收敛到本地错误分类                                           |
| `aliyun`            | 阿里云机器翻译   | `POST https://mt.aliyuncs.com/`，`Action=TranslateGeneral`，RPC 风格 HMAC-SHA1 签名                                                                                                                        | 是                | `accessKeyId` + `accessKeySecret`（+ 可选 `region`，默认 `cn-hangzhou`） | 5000 字符/请求 | 按量计费           | 直连可用       | RPC 签名要求严格百分号编码；`SignatureNonce` / `Timestamp` 每次请求唯一                            |

**不采用**：`mymemory`（单请求 ≤ 500 字节，与段落级切分冲突）、`youdao`（签名与额度口径不透明，收益低于百度）。

### 2.1 配置态：可见、可判定、可引导，不静默失败

- **所有服务都在下拉里可见**。缺必填字段的服务标「需配置」，选中后在同一弹层展开字段并给「保存 / 清除」；填齐后立即变为「已配置」。
- **判定在 Host**：`getCapabilities()` 返回每个服务的 `ready` 与 `missingFields`（只回布尔与字段名，不回值）；`translate` 前再解析一次配置，缺必填字段直接返回 `configuration_required`，**不发任何请求**。
- **凭据与自定义地址不进设置文件**：`setting.json` / `AppSettings` 只存 `provider` 代号；Key、Region、BaseUrl 全部走 `ICredentialService`（[credential.ts](file:///e:/ZCode/packages/services/src/credential/credential.ts#L11-L21)），键名 `reasoning-translation.<provider>.<field>`。
- **写入单向**：renderer 只能保存与清除，永远读不回明文；字段输入框保存后清空，只显示「已配置」。
- **不自动切换**：缺 Key、限流、超时都不会切到另一个服务，避免"以为在用 A、其实发给了 B"。用户换服务必须显式选择。
- **每个 adapter 只做三件事**：端点协议、响应解析、语言 tag 映射。超时、长度上限、single-flight、取消语义、日志脱敏统一在 `reasoningTranslationService` 里，不允许 adapter 自己实现一套。

语言 tag 映射口径（adapter 内纯函数，映射不到即 `unsupported_language`，不发请求）：

| 服务                                                | 中文简体 / 繁体       | 日 / 韩      | 其余                            |
| --------------------------------------------------- | --------------------- | ------------ | ------------------------------- |
| `microsoft` / `google` / `azure` / `libretranslate` | `zh-Hans` / `zh-Hant` | `ja` / `ko`  | 原样透传 BCP-47                 |
| `deepl`                                             | `ZH` / `ZH-HANT`      | `JA` / `KO`  | 大写化                          |
| `baidu`                                             | `zh` / `cht`          | `jp` / `kor` | `en` `de` `fra` `spa` `pt` `ru` |
| `tencent`                                           | `zh` / `zh-TW`        | `ja` / `ko`  | `en` `de` `fr` `es` `pt` `ru`   |
| `aliyun`                                            | `zh` / `zh-tw`        | `ja` / `ko`  | `en` `de` `fr` `es` `pt` `ru`   |

### 3. 是否翻译：机械启发式，纯函数，可单测

判定顺序（逐段执行，不做整行判定，避免中英混排整段被误判）：

1. 去掉围栏代码块、行内代码、URL、绝对路径后再统计。
2. 有效字符数 < 40 → 不翻（太短没有收益，且多为标识符）。
3. 计算 CJK 占比 `han+kana+hangul / 有效字符`。
   - 目标语言是中文（`zh` 系列）：占比 ≥ 0.30 → 已是中文，**跳过**。
   - 目标语言不是中文：占比 ≥ 0.30 → **翻译**；占比 < 0.05 且目标语言为拉丁系 → 大概率已是目标语言，**跳过**。
   - 其余情况 → **翻译**（宁翻勿漏，失败只是多一次调用，不翻是用户直接看不懂）。
4. 同一行内若已有段落判定为"跳过"，该段落不参与译文拼接，视图里保持原文。

阈值与最短长度提为命名常量，便于调参与测试。

### 4. 目标语言

- 默认 `auto` = 跟随界面语言（`AppSettings.locale`，经 [locale.ts](file:///e:/ZCode/packages/shared/src/locale.ts#L71-L129) 归一为翻译端点可用的 tag）。
- 可显式指定（第二级弹层里选），显式值优先于 `auto`。
- 只提供端点确定支持的语言；`auto` 解析失败时回退到 `en` 之外的界面语言原值，不阻断渲染。

### 5. 分段与增量

- 切分单位是**段落**（`\n\n`），不是句子：思考流里句子常被截断，句子级会翻出语法破碎的结果。
- 流式期只翻**已完成段落**；末尾未闭合段落留原文，直到 `row.state !== "streaming"` 才提交。
- 单次请求上限常量 `MAX_TRANSLATE_CHARS = 3000`（UTF-16 code unit）；超长段落按句末标点/换行再切，硬切兜底且不切断代理对。
- 段落顺序固定：并发可以并行，拼装按段落下标，绝不按返回顺序拼接。

### 6. 对照选项：「让模型用回复语言思考」

复用现有回复语言机制的三件事：**同一条 Host→CLI 反向读取**、**同一次公告时机（收集输入附件）**、**同一套"变化才公告 / 关闭要清除"语义**。

**不复用同一条公告正文**：`language` 公告会被会话标题反解（[agent-reply-language.md](file:///e:/ZCode/docs/i18n/agent-reply-language.md#L91)），把思考指令塞进同一 body 会破坏反解与清除判定。新增独立附件来源 `reasoning_language`：

```text
# Reasoning language
Think in <Language> as well, so the user can follow your thinking.
Keep code identifiers and technical terms in their original form.
```

- 只在 `main_turn` 公告；subagent / workflow actor 不收。
- 与历史中最近一条 `reasoning_language` 公告不同才追加；关闭时若上次公告过，追加一次清除公告。
- 不参与标题生成、不参与 compaction 的 language 重述。
- **诚实标注**：模型是否照做不可控，部分 provider/模型会忽略；不暴露 thinking 的模型无效果；会多占少量 prompt token。

取值链路（沿用回复语言的实时值通道，不新增反向请求）：

```text
设置页开关 ──► Host settingService.update（写 setting.json）
          └─► platform.syncAppSettings ──► Main.syncImmediateAppSettings
                                              └─► reply-language-changed（带开关值）
                                                    └─► 每个窗口 Local Host 内存
CLI collectInputAttachments
  └─► session/readReplyLanguage（一次读取，两个字段）
        └─► { language, reasoningLanguage }
              reasoningLanguage = 开关开 && language 非空 ? language : null
              旧 Host 不回答该字段 → CLI 当"未读到"，跳过，不发清除公告
```

- 开关值由 Main 持有并推送给所有窗口的 Host：每个窗口一个 Local Host，renderer 只写自己那台 Host 的 `setting.json`，不推的话其他窗口永远读不到新值（与回复语言同一条通道）。
- Host 应答时同步内存取值，不做 IO：这个读取每次收集输入附件都会发生（与消息流同量级）。
- 关闭开关或清空回复语言都让 `reasoningLanguage` 变成 `null`；CLI 只在"上次公告过"时追加一次清除公告。

## 行为与交互

### 设置项

位置：设置 › Agent 能力 › 行为与工具，紧跟"显示思考过程"之后。

| 行                    | 控件                           | 默认                     | 描述文案要点                                                                                       |
| --------------------- | ------------------------------ | ------------------------ | -------------------------------------------------------------------------------------------------- |
| 翻译思考过程          | Switch（一级）                 | **关**                   | 把思考内容翻译成界面语言显示；原文保留、可随时切回；**思考内容会发送到所选翻译服务**               |
| └ 目标语言 / 翻译服务 | 行尾次级按钮 → popover（二级） | 跟随界面语言 / Microsoft | 仅在开关打开时出现；目标语言选择器 + 服务下拉（缺配置标「需配置」）+ 该服务的字段与「保存 / 清除」 |
| 让模型用回复语言思考  | Switch（一级）                 | **关**                   | 在上下文里要求模型用回复语言思考；能否生效取决于模型；不影响已有记录                               |

- 关闭"翻译思考过程"时二级控件整块隐藏，不留空行。
- 两个开关互不锁定。同时开启时，在"翻译思考过程"描述末尾追加一句"模型已在用目标语言思考时可关闭本项"。
- 新文案需同步 9 个语言包与设置搜索索引。

### 行内交互（思考块）

```text
[思考  12s]  ← 折叠头（不变）
┌─────────────────────────────────────────┐
│ 译文  3/5        ← 工具栏（仅本行有译文或翻译中时出现）
│                                         │
│ 正文区（原文 / 译文 同一排版、同一字号）  │
└─────────────────────────────────────────┘
```

| 状态                           | 表现                                                                                                     |
| ------------------------------ | -------------------------------------------------------------------------------------------------------- |
| 未展开                         | 不发起任何请求；折叠头行为完全不变                                                                       |
| 展开 + 开关开 + 启发式判定需翻 | 正文保持原文先显示；工具栏出现"翻译中 0/N"，随段落完成递增                                               |
| 有任一段译文                   | 工具栏出现 `原文` / `译文` 切换（互斥按钮，当前视图高亮），未全部完成时附带进度                          |
| 切到译文                       | 已译段落显示译文；未译段落原样显示原文（同排版，不加标记）；滚动位置回到顶部；流式新增段落以原文临时出现 |
| 切回原文                       | 立即显示原文，**不重新请求**                                                                             |
| 部分段落失败                   | 已成功段落可用；失败段落显示原文；工具栏追加"重试"                                                       |
| 整行失败                       | 原文照常可读；工具栏显示"翻译失败 · 重试"；不弹 toast、不改思考块高度                                    |
| 收起思考块                     | 取消在途请求，丢弃迟到结果；已得译文留在内存缓存，再展开不重新请求                                       |
| 关闭开关                       | 立刻移除所有工具栏与译文、取消全部在途请求                                                               |
| 切会话 / 卸载                  | 取消在途请求；缓存按会话分桶保留在内存，受容量限制                                                       |

- 默认视图是**原文**。用户要先点"译文"才看到译文，避免译文成为默认噪音。
- 工具栏是行级 renderer 局部状态，**不落盘、不进 store 的持久化部分、不进 `ConversationRow`**。
- 手机 Web：工具栏触控高度 ≥ 32px；`compactForRemoteControl` 下间距收敛，行为一致。
- 长思考区沿用现有 `max-h-60` 内部滚动；切换视图不改变思考块的外层高度约束。

### 对照选项的可见反馈

- 打开后**不产生任何 UI 变化**，只影响下一轮请求的上下文（下次收集输入附件时生效）。
- 设置行内提供一行次要文字说明生效时机与不确定性，避免用户以为"点了没反应"。

## 所有权与不变式

```text
AppSettings（用户级，setting.json）
  ├─ reasoningTranslationEnabled / TargetLanguage / Provider ──► renderer 读快照（useSettings）
  └─ reasoningThinkInReplyLanguage ──► Host settingService 内存快照
                                        └─► 注入 zcodeAgentService 应答
                                              └─► CLI 反向读取 → reasoning_language 公告

ReasoningRow.text（服务端事实，只读）
  └─► renderer 分段/判定 ──► Host IReasoningTranslationService ──► 第三方端点
                                    │
                                    ├─► renderer 内存缓存（按会话分桶 + 容量上限）
                                    └─► ICredentialService（键 reasoning-translation.<provider>.<field>）
                                          ▲
                                          └─ 设置弹层只写不读（保存 / 清除）
```

不变式：

1. **原文不可变**：任何路径都不得改写 `ReasoningRow`、session 存储、模型上下文或分享投影。
2. **译文只存在于 renderer 内存**：不持久化、不跨会话共享、不进任何协议字段。
3. **请求只从 Host 出**：renderer 不直接 `fetch` 第三方端点；Host 通过统一出站入口（`nodeApiNetwork`）发请求，继承代理与自定义 CA 设置。
4. **不泄露标识**：发给第三方的只有待翻文本与语言 tag；不带 sessionId、workspace 路径、模型名或用户标识（sessionId 只在 Host 内存里用于限流分桶与日志）。
5. **判定不发请求**：启发式判定必须是纯函数；任何"判断要不要翻"的路径都不允许触发网络或模型调用。
6. **展开才有请求**：折叠态、`SummaryPreviewContext` 预览态、手机列表缩略态一律不发请求。
7. **单一缓存所有者**：renderer 侧只有一份模块级缓存（按会话分桶 + LRU 上限），组件不各持副本。
8. **顺序不变**：译文段落与原文段落在同一索引上对应，不允许因并发乱序。
9. **开关默认关**：新安装与存量用户都是关（`undefined` 即关，无需迁移标记）。
10. **对照选项不碰历史**：只影响后续请求，不重写已有 transcript，不改标题生成规则。
11. **凭据只在 Host 落地**：需 Key 的服务凭据进 `ICredentialService`，不进设置文件、不进快照、不进日志；renderer 只写不读。
12. **不自动切换服务**：任何失败（缺配置、限流、超时、协议变更）都停在用户所选服务上，只提供重试。

## 失败语义

| 场景                                                     | 用户可见                                 | 系统行为                                                                           |
| -------------------------------------------------------- | ---------------------------------------- | ---------------------------------------------------------------------------------- |
| 端点超时（公共端点 10s / Azure 20s）                     | 该段原文 + "重试"                        | 记 `warn`（只含目标语言、字符数、耗时、错误分类）；不自动重试                      |
| 429 / 限流                                               | 同上                                     | 不做指数退避自动重试；同一行内剩余段落**暂停调度**，避免继续打满                   |
| 端点不可用 / 网络错误                                    | 同上                                     | 不自动换 provider（隐私与服务归属考虑）                                            |
| 响应超过 1 MiB 或结构非法                                | 同上                                     | 记 `warn`；不把响应正文写日志                                                      |
| 语言 tag 不被支持                                        | 原文 + 重试                              | `unsupported_language`，设置页二级弹层里标注该语言不可用                           |
| 所选服务缺必填凭据                                       | 原文 + "翻译服务未配置" + 重试           | `configuration_required`；**不发请求**，只记 warn（provider + 缺失字段名，不记值） |
| 当前客户端无该服务通道（R3 远端 / Web+Server / 旧 Host） | 不显示工具栏，开关行标注"当前环境不可用" | `getCapabilities()` 预先探测，fail-closed                                          |
| renderer 内存缓存未命中但服务不可用                      | 原文                                     | 只在展开时探测一次，失败后本次会话内不再重试探测                                   |

- 用户可见错误只有一句"翻译失败"；**唯一例外**是 `configuration_required`，它是一句可操作的"翻译服务未配置"，因为用户必须去设置里补凭据才能恢复。其余分类细节只进 debug/warn 日志。
- 日志**不得**包含待翻原文、译文正文、端点响应体、凭据。

## 请求边界

| 项       | 约束                                                                                                                                       |
| -------- | ------------------------------------------------------------------------------------------------------------------------------------------ | ---------- | ------------------------------------------- |
| 触发     | 行展开 + 开关开 + 启发式判定需翻 + 该段落未命中缓存                                                                                        |
| 单行并发 | 串行（保证顺序、控制请求数）                                                                                                               |
| 跨行并发 | 最多 3 个在途请求                                                                                                                          |
| 取消     | 收起、关闭开关、切换会话、卸载、组件重挂载（同 key 复用不取消）                                                                            |
| 去重     | Host 侧按 `provider + targetLang + text` single-flight，相同文本并发只打一次                                                               |
| 缓存     | renderer 内存 LRU，键 `provider                                                                                                            | targetLang | FNV-1a(text)`；容量上限与分桶在实现里定常量 |
| 凭证     | 所有需 Key 的服务存 `ICredentialService`（键 `reasoning-translation.<provider>.<field>`），Host 读取，不下发 renderer；renderer 只写与清除 |

## 迁移边界

- 新增设置字段全部 `optional`，默认值 = 关闭；**不需要** `*MigrationInitialized` 标记（该标记只用于"把老用户已关闭的功能打开"）。
- 不改 `setting.json` 结构、不改会话存储、不改 `ConversationRow` 与 V4 快照结构。
- 对照选项在 `session/readReplyLanguage` 结果上**新增可选字段**：CLI 与 Host 同版本发布，无版本错配；旧会话历史里的 `language` 公告不受影响，标题反解路径不变。
- 删除功能时：移除设置字段与 UI 行即可，不会留下需要清理的持久化数据（译文不落盘）。

## 验收场景

1. 开关关闭时展开思考块：不出现工具栏，不发任何翻译请求（Network/日志可证）。
2. 开关打开、界面中文、思考为英文：展开后正文先是原文，工具栏显示"翻译中 n/N"，完成后可切"译文"，译文与段落一一对应。
3. 思考本身是中文、目标语言中文：启发式判为跳过，不出现工具栏，不发请求。
4. 中英混排段落：不会整行被跳过；英文段落有译文，中文段落保持原文。
5. 流式期展开：未闭合的末尾段落始终显示原文；思考结束后该段落被翻译或明确保持原文。
6. 切"原文"再切"译文"：不产生新的请求（缓存命中）。
7. 收起再展开同一行：不重新请求，译文立即就绪。
8. 端点超时/断网：原文可正常阅读，工具栏显示"翻译失败 · 重试"；点重试才发新请求。
9. 关闭开关：工具栏与译文立刻消失，在途请求被取消，之后展开不再请求。
10. 手机 Web 连桌面：同一会话的思考块行为与桌面一致；R3 远端 / Web+Server 场景工具栏不出现，开关行提示"当前环境不可用"。
11. 打开"让模型用回复语言思考" + 回复语言=简体中文：下一轮请求的上下文里出现 `reasoning_language` 公告；关闭后出现清除公告；历史里语言相同的轮次不重复公告。
12. 两个开关同时打开：都可独立生效，互相不锁定；描述里的提示文案出现。
13. 导出/分享该会话：分享内容中不含任何译文（译文从未进入行数据）。
14. 选择需要 Key 的服务但未填：下拉里仍可见但标「需配置」；选中后弹层展开该服务字段；保存后立刻变「已配置」，清除后回到「需配置」。
15. 未配置就展开思考块：正文保持原文，工具栏显示"翻译服务未配置 · 重试"，且**没有任何出站请求**（抓包/日志可证）。

## 文件级改动清单

### A. 显示层翻译（P1）

| #   | 文件                                                                                      | 新增/修改 | 职责                                                                                                                                                                                             |
| --- | ----------------------------------------------------------------------------------------- | --------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 1   | `packages/shared/src/protocol.ts`                                                         | 改        | `AppSettings` 增加 `reasoningTranslationEnabled?: boolean`、`reasoningTranslationTargetLanguage?: "auto" \| string`、`reasoningTranslationProvider?: ReasoningTranslationProviderId`（8 个服务） |
| 2   | `packages/shared/src/validationAppSettings.ts`                                            | 改        | 默认值（关 / `auto` / `microsoft`）与 patch 可选段                                                                                                                                               |
| 2b  | `packages/shared/src/reasoningTranslation.ts`                                             | 新增/改   | 服务清单与元数据（显示名、配置字段、是否需代理）、语言 tag 归一；Host 与 renderer 共用同一份，避免两边各维护一张表                                                                               |
| 3   | `packages/shared/src/channels.ts`                                                         | 改        | 新增 `ServiceChannels.ReasoningTranslation`                                                                                                                                                      |
| 4   | `packages/services/src/reasoning-translation/contract.ts`                                 | 新增      | `IReasoningTranslationService`：`translate` / `cancel` / `getCapabilities` / `saveProviderConfiguration` / `clearProviderConfiguration`；错误用稳定 code 枚举（含 `configuration_required`）     |
| 5   | `packages/services/src/reasoning-translation/reasoningTranslationService.ts`              | 新增      | 配置解析、分片上限校验、provider 选择、single-flight、超时、错误分类、日志（不含原文/凭据）                                                                                                      |
| 5b  | `packages/services/src/reasoning-translation/{module.ts,contract.example.ts,CONTRACT.md}` | 新增      | 架构治理 managed 模块清单、契约示例与契约文档                                                                                                                                                    |
| 5c  | `packages/services/src/reasoning-translation/providers/registry.ts`                       | 新增      | provider → adapter 唯一注册表；`ready` / `missingFields` 判定也在这里                                                                                                                            |
| 6   | `packages/services/src/reasoning-translation/providers/microsoft.ts`                      | 新增      | `edge.microsoft.com/translate/translatetext`（body 为字符串数组）                                                                                                                                |
| 7   | `packages/services/src/reasoning-translation/providers/google.ts`                         | 新增      | `translate_a/single`（`client=gtx`）                                                                                                                                                             |
| 8   | `packages/services/src/reasoning-translation/providers/deepl.ts`                          | 新增      | DeepL v2；`:fx` key 自动切 free 端点；语言 tag 大写化                                                                                                                                            |
| 9   | `packages/services/src/reasoning-translation/providers/azure.ts`                          | 新增      | 官方 API + 中国区 endpoint（按 region 选择）                                                                                                                                                     |
| 10  | `packages/services/src/reasoning-translation/providers/libretranslate.ts`                 | 新增      | 自建兼容端点（地址由用户填）                                                                                                                                                                     |
| 10b | `packages/services/src/reasoning-translation/providers/{baidu,tencent,aliyun}.ts`         | 新增      | 国内三家：签名（MD5 / TC3-HMAC-SHA256 / RPC HMAC-SHA1）、语言代码映射、响应解析                                                                                                                  |
| 10c | `packages/services/src/reasoning-translation/providers/signing.ts`                        | 新增      | 三家签名的纯函数实现（`node:crypto`），与网络请求解耦便于单测                                                                                                                                    |
| 11  | `packages/services/src/node.ts`                                                           | 改        | 装配服务：注入统一出站 fetch 与 `credentialService`（凭据读写）                                                                                                                                  |
| 12  | `packages/services/src/index.ts`                                                          | 改        | 导出服务描述符与类型                                                                                                                                                                             |
| 13  | `packages/desktop/src/host/windowHostAttachmentRpcPolicy.ts`                              | 改        | 手机 allowlist 增加该 channel（否则手机 fail-closed）                                                                                                                                            |
| 14  | `packages/ui/src/v4/reasoningTranslation/segmentReasoningText.ts`                         | 新增      | 纯函数：段落切分、代码/URL 剥离、CJK 占比启发式、超长切分                                                                                                                                        |
| 15  | `packages/ui/src/v4/reasoningTranslation/reasoningTranslationCache.ts`                    | 新增      | 模块级 LRU，按会话分桶，唯一缓存所有者                                                                                                                                                           |
| 16  | `packages/ui/src/v4/reasoningTranslation/useReasoningTranslation.ts`                      | 新增      | 状态机（idle / partial / ready / failed）、展开触发、串行调度、取消、重试、`failureCode`（供"未配置"提示）                                                                                       |
| 17  | `packages/ui/src/v4/ConversationRowView.tsx`                                              | 改        | `ReasoningRowView` 接入工具栏与原文/译文视图；不改 `Reasoning` 折叠语义                                                                                                                          |
| 18  | `packages/ui/src/settings/ReasoningTranslationSetting.tsx`                                | 新增      | 设置行 + 行尾次级按钮 + 二级 popover（目标语言 / 服务 / 该服务的凭据字段与保存清除）                                                                                                             |
| 19  | `packages/ui/src/settings-search/settingsSearchIndex.ts`                                  | 改        | 搜索索引与分组                                                                                                                                                                                   |
| 20  | `packages/ui/src/i18n/locales/*.ts`（10 份）                                              | 改        | 新增文案（配置态、字段标签、保存/清除提示）                                                                                                                                                      |
| 21  | `packages/ui/spec/reasoning-translation.md`                                               | 本文件    | 行为与不变式来源                                                                                                                                                                                 |
| 22  | 测试                                                                                      | 新增      | 单测：`segmentReasoningText`（判定表）、缓存键与 LRU、调度串行/取消、8 个 provider 的请求构造与配置态；E2E：验收场景 1/2/3/6/7/8/9/10                                                            |

**不改**：`apps/zcode-cli` 投影（`product-projection.ts`）、`zcodeSessionProjection`、`conversation-share` 投影、`packages/shared/src/zcode-protocol-v4/*`。

### B. 对照选项「让模型用回复语言思考」（P2，与 A 独立可拆）

| #   | 文件                                                                              | 新增/修改 | 职责                                                                                                                                          |
| --- | --------------------------------------------------------------------------------- | --------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| 22  | `packages/shared/src/protocol.ts`                                                 | 改        | `AppSettings.reasoningThinkInReplyLanguage?: boolean`                                                                                         |
| 23  | `packages/shared/src/validationAppSettings.ts`                                    | 改        | 完整 schema 与 patch 均默认为关                                                                                                               |
| 24  | `packages/shared/src/zcode-protocol/index.ts`                                     | 改        | `zcodeSessionReadReplyLanguageResultSchema` 增加可选 `reasoningLanguage?: string \| null`（与 `language` 同一次读取，避免每轮多一次反向请求） |
| 25  | `packages/services/src/zcode-agent/zcodeAgentService.ts`                          | 改        | 应答中带上注入值；新增 `options.resolveReasoningThinkInReplyLanguage`                                                                         |
| 26  | `packages/shared/src/validation.ts`                                               | 改        | `init-local` 与 `reply-language-changed` 增加开关值（开关的唯一实时通道是 Main 推送）                                                         |
| 27  | `packages/desktop/src/main/index.ts`                                              | 改        | Main 持有开关实时值：启动读 setting.json、`syncImmediateAppSettings` 收 patch 后推给所有 Host                                                 |
| 28  | `packages/desktop/src/main/desktopWindowLifecycle.ts` / `desktopHostProcess.ts`   | 改        | spawn 时随 InitLocal 下发开关初值                                                                                                             |
| 29  | `packages/desktop/src/host/index.ts`                                              | 改        | 内存保存开关值并注入 `resolveReasoningThinkInReplyLanguage`（无 IO）                                                                          |
| 30  | `apps/zcode-cli/packages/core/src/runtime/types.ts`                               | 改        | `readReplyLanguage` 端口返回值由 `string \| null` 改为 `{ language, reasoningLanguage? }`                                                     |
| 31  | `apps/zcode-cli/packages/core/src/runtime/helpers/runtime-reminders.ts`           | 改        | `REASONING_LANGUAGE_*` 正文常量与转义复用                                                                                                     |
| 32  | `apps/zcode-cli/packages/core/src/system-reminder/source.ts`                      | 改        | 新增持久化来源 `reasoning_language`                                                                                                           |
| 33  | `apps/zcode-cli/packages/core/src/runtime/methods/context-refresh.ts`             | 改        | 新增 `reasoning_language` 公告来源与清除语义；只对 `main_turn`；不参与标题反解与 compaction 重述                                              |
| 34  | `apps/zcode-cli/packages/bootstrap/src/zcode-protocol/workspace-model-runtime.ts` | 改        | 反向读取结果映射为新形状                                                                                                                      |
| 35  | `packages/ui/src/settingsPageHelpers.tsx` / `SettingsPage.tsx`                    | 改        | 设置行 + 生效时机说明 + 写入处理                                                                                                              |
| 36  | `packages/ui/src/settings-search/settingsSearchIndex.ts`                          | 改        | 搜索索引与分组                                                                                                                                |
| 37  | `packages/ui/src/i18n/locales/*.ts`（10 份）                                      | 改        | 开关文案                                                                                                                                      |
| 38  | `apps/zcode-cli/packages/core/tests/runtime-context-announcements.test.ts`        | 改        | 公告/清除/不重复/仅 main_turn 用例                                                                                                            |
| 39  | `docs/i18n/agent-reply-language.md`                                               | 改        | 补 `reasoning_language` 来源一节，说明与 `language` 的边界                                                                                    |

## 待确认

1. 已确认：所有服务（含 Azure / DeepL / 自建 / 国内三家）都进同一版，不再分 P1/P2；缺凭据的服务保持可见并标「需配置」。
2. 已确认：任何失败都不自动切换服务，只给原文与重试。
3. 已确认：设置项描述里显式写出当前服务名，隐私透明度优先。
4. 对照选项的公告正文语言：保持英文（与现有 `language` 公告一致）还是本地化？建议英文。
5. 国内三家（百度 / 腾讯 / 阿里）的签名实现按官方文档编写，仓库内没有可用的真实密钥，单测只能锁住请求构造与签名结构，**上线前需要用真实密钥各跑一次联通性验证**。
6. DeepL / Google 在国内的可达性依赖用户代理设置，不做探测也不提示网络诊断；失败即原文。
