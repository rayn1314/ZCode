# 上游快照合并台账：v4.0.0 → v4.2.0

- 合并分支：`sync/upstream-420`（隔离 worktree `E:\ZCode-sync-420`，B0 建立）
- 分叉点（上次同步点）：`a4b44451`（上游 v4.0.0，原样即 merge-base）
- 目标：`origin/main` = `82a618d4`（上游 v4.2.0，单条 `chore: sync ZCode source v4.2.0`，含 v4.1.x 全部内容，无中间提交可分段升级）
- 回滚点：`backup/pre-merge-v4.2.0`（B0 建立，合并前 main）
- 主工作树：`E:\ZCode`（合并全程不动）
- 台账写入时间：2026-12-09。裁决来源：六组子代理并行预演（A: CLI core 子代理域；B: bootstrap/adapters；C: services/desktop/server-cli/shared/架构；D: UI；E: docs；F: 测试与工程），主代理逐项核对跨组待决点后写死。

---

## 〇、决策记录

### D0 要不要跟

**决策：跟，走快照合并。**

理由：

1. 上游 v4.2.0 相对 v4.0.0 改 1315 个文件（-w 口径 +135981/-12956），含实质机制升级：子代理 parked 机制与启动竞态四轮修复（11-12/19/20/21/24）、数据目录迁移整体重写（收据+原子锁+崩溃恢复）、Chrome 扩展后端、新标签页启动器、附件预览、managed worktree 库存服务、反馈隐私脱敏、5 种新语言。这些正是本 fork 踩过的坑域（子代理状态判定、数据根迁移、远端能力），不跟等于把上游已修的 bug 重新留在自己树上。
2. 不跟会持续扩大分叉：我方相对 v4.0.0 已改 3176 个文件（-w 口径 +315242/-30801），含 362 个定制提交；再拖一代冲突面只会更大，且上游 v4.1.x 已压进同一提交，没有更细的升级台阶可挑。
3. 定向移植不可行：93 个冲突文件远超「<50 冲突」的移植阈值，且上游存在 API 改名/签名变化（`RuntimeTaskPendingMessage→RuntimeTaskMessage`、`EffectiveModelSelectionResult→Resolver`、`queueMessage/drainMessages` 整套删除、`copyDataDirectory` 签名变更）。

代价：93 个冲突文件 / 173 个冲突块（151 块双方均改同一处，22 块一侧纯新增）；210 个静默复核面；20 个上游删除（T1=0，全跟随删除）；1 个重命名。

### D1 测试分层（T1/T2）

| 层          | 判据                                     | 本次数量                           | 策略                                                                      |
| ----------- | ---------------------------------------- | ---------------------------------- | ------------------------------------------------------------------------- |
| T1 我方资产 | 上游删除且我方改过（modify/delete 冲突） | **0**                              | 无                                                                        |
| T2 上游裁剪 | 上游删除且我方从未碰过                   | **20**（测试/fixture 16 + 源码 4） | 先跟随上游删除；逐文件确认无 fork 残留引用后保留删除（残留引用见 P11）    |
| 上游搬迁    | 上游重命名                               | **1**                              | `feedbackPrivacy.ts → feedback-privacy/`，跟随新路径，fork 零改动直接跟随 |

### D2 子代理 runner 总原则（演进 D16）

**决策：以上游 v4.2.0 控制骨架为底，嫁接 fork 正交增量。** 逐块裁决见第四节 A 组表，要点：

- 上游四轮竞态修复（`announceSubagentStart` 三入口共用、`settleSubagentSetupFailure` 第一道闸、`agentWork`/`hasUnfinishedPreviousRun` 超集守卫、parked 机制）是骨架，fork 无等价修复，禁回退手拼 Spawned；
- fork 增量全部保留嫁接：默认后台+`wait:true` 优先（launch 区无冲突，不动，D16 原裁维持）、`callModelInherit/callSelection` 双通道、进程级座位闸门、活动看门狗、配置迟绑定、生命周期写链与 Spawned/Stopped hooks、输入复活全链；
- B3 profile 来源保留 fork 迟绑定骨架，补传上游 `builtInModelInheritParent`；
- B6 启动期失败 catch 以 `settleSubagentSetupFailure` 为第一道闸，嫁接 fork 三项：就绪后失败补 Spawned、失败终态等待 `spawnedWritten` 落地、终态分词（stopped/failed）与 `createSubagentFailureError`；
- B17–B19 `runBackgroundAgent` 取上游双层 try 骨架，头部嫁接座位/看门狗/guard/`reportActivity`；
- 明确弃用 fork 局部机制（被上游超集替代）：`liveChildRuns`/`hasLiveChildRun`、手拼 Spawned 三处直写、启动 catch 的 `ownExecution` 全套自研判断（只保留三项嫁接）、pending 消息队列整套（见 D3）。

### D3 pending 消息队列取舍（产品取舍项，默认按此实施）

**决策：删队列，跟随上游。** 删除 `RuntimeTaskPendingMessage`/`queueMessage`/`drainMessages`/`queueMessageOrFail`/`flushPendingMessages`/`RuntimeTaskMessageQueueFullError`；投递走上游 `RuntimeTaskMessage`（`steered` 运行中转向、`new_turn` parked 开新轮），两者皆不可用时如实失败「Nothing was queued; send it again」。

理由：上游的删除是带替代件的刻意变更；fork 队列只剩「启动期无 sink / sink 抛错」两个窄窗口，代价是第二条投递路径与上游 1209 行 parked 测试预期直接冲突；消息可由模型按失败文案重试。

**可否决分支**：若「启动窗口消息不丢」被判不可妥协，改判保留队列做类型适配（`RuntimeTaskPendingMessage` 降级为队列内部存储、投递时转 `RuntimeTaskMessage`），B1/B13/B21/R-2 同步改判。本轮按删队列实施，事后可否决。

### D4 completion-notification 状态词表

**决策：五值内部并集。** fork 的 `completed|failed|stopped` 与上游的 `completed|failed|killed|parked` 并集为五值内部词表；结构化结果映射 `stopped→killed`、排除 `parked`。summary 取 fork 的 `formatLocalAgentNotificationSummary`/`formatLocalAgentNextSteps`/`stoppedSummaryPhrase`（谁停的、空结果续跑指引），仅补上游 parked 分支文案；输入字段统一用 fork 的 `stopInitiator`（上游的 `stoppedBy` 照抄会类型错误，须核对上游调用点）。

### D5 selection 嫁接与 Flash 抑制

**决策：重写 union，两道抑制写死。** 上游 Flash 默认规则（`applyDefaultModelRule`）触发条件追加 `&& !callSelection && !callInherit && sessionOverride===undefined`——否则 profile 无模型但调用方传了调用级选型时，上游默认规则会抢在显式选型之前返回 Flash，静默覆盖用户选型（fork 会话级 `sessionOverride===null` 显式继承时同理不得套 Flash）。模型选择优先级：调用级 > 会话级 > profile（含 `inheritParentModel`）> 父模型，Flash 只在最底层无显式选择时生效。对上游实现的一处修正，非推翻。

### D6 builtInModelInheritParent 落地

**决策：跟随上游新增（fork 并无此物，此前是误判）。** 上游分两层：profile 归一化（`options.builtInModelInheritParent → inheritParentModel`）与选择层（闸抑制 Flash 默认）。落地要求：

- `packages/shared/src/subagent-runtime-config.ts` 的 `builtInModelInheritParent` schema 字段与 toSubagentRuntimeSnapshot 空名单不写省略逻辑跟随上游；
- `packages/services/src/subagents/subagentsService.ts` 上游三态写入为准，fork 的 `disabledAgentIds` 归一化与状态文件字段并集，写回走 fork 的 `writeAgentStateMutation` 通道并在其中落上游新字段（`builtInModelInheritParent`、`builtInModelDefaultsRevision`）；
- bootstrap 侧 `startupInputs` outcome 补 `builtInModelInheritParent` 字段（P9），`runtime-config.ts` 按「已被显式覆盖的 agent 不再跟随」过滤后进 runtimeConfig；
- fork 设置面若有同名开关，存储收敛到 `inheritParentModel` 单一出口，旧字段一次性迁移后删除，避免双开关；
- UI 三态（默认/跟随主模型/继承默认）与之同批落地（D12）。

### D7 数据目录迁移：上游骨架 + fork 身份层

**决策：以上游迁移机制为骨架（收据 `.data-directory-migration.jsonl` + 原子锁 + 崩溃恢复 + SQLite 一致快照），嫁接 fork 身份层。** 逐项：

- `copyDataDirectory(oldBaseDir, newBaseDir, options)` 新签名（options 必填 `bootstrapSettingsFile/prepareCommit/commit`，可选 `confirmedTarget`）：全仓调用方只有 settingService 一处 + fork 两个测试，测试同步改；
- **最危险静默点**：上游内部 `appConfigPath(base)` 写死 `resolve(base, ".zcode", "v2")`，git 无冲突自动合入会绕过身份后缀读到官方根——必须改走 fork 的 `getDataRootDirForBaseDir(base)`（P4）；
- settingService 上游新增的 `bootstrapSettingsFile()` 改指 fork 的 `getBootstrapSettingsFile()`；候选链（身份文件优先 + 共享文件只读兜底、写入只落身份文件）取 fork，构造时捕获路径不回退动态 HOME；
- `updateDataBaseDir` 取上游结构（桌面托管抛错走专用命令、非托管走 `migrateDataBaseDir`），配套搬 `desktopDataDirectoryManaged` 开关、直接写 `dataBaseDir` 拦截、`migrateDesktopDataBaseDir` 导出；桌面 host 侧 Main 私有 parentPort 通道接线必须在合并结果里存活（静默面，逐项点名核对）；
- fork 的 `memoryEnabled` 缺键补 `true`（`withDefaultMemoryEnabled` + 读盘注入 + 缺键写回固化）全保留，沿旧台账 D15 裁决，不接受上游 `false` 覆盖；
- 指针文件的代数字段 `dataDirectorySelectionId` 不经 AppSettings schema 绕行，不得被校验层洗掉（P14 连带）。

### D8 sourceSettingsServiceCollection 注册并集

**决策：两套可选语义并存，不可互换。** 签名取上游双参（`managedWorktreeInventory?`）；注册链 = fork 基础注册（含脱敏只读 model-selection 转发——对上游「远程模型事实不回本地」原则的受控例外，有 spec `remote-model-catalog-read.md` 与脱敏实现支撑）+ fork 条件账本注册（`readOptional`，缺失静默跳过）+ 上游 inventory 注册（`?? UNSUPPORTED_DEVICE_INVENTORY` 桩，设置页必读防超时）。头注释两段拼写，删上游「不注册 model-selection」旧表述。合并后必须核对 host 调用点传入上游握手能力代理，否则远程 Worktrees 设置页永远报设备不支持（静默降级）。

### D9 迁移编号顺延

**决策：上游 `0027_session_owner_project_path` 改号 `0030`，追加在 fork `0029` 之后，SQL 原样，`touchedTables` 不变，不加 `previousIds`。** 已核实 fork 链尾为 `0027_session_permanent_deletion → 0028_dwf_run_parent_session_index → 0029_session_runtime_presence_boot_identity`，`0027` 已被占用；同号不同 SQL 会在 checksum 校验时直接失败启动。连带处理 `schema.baseline.sql`（上游已把 `owner_project_path` 写进建表语句，须与迁移列定义逐字一致）与 `repositories/sessions.ts` 的读写（`coalesce` upsert 保留已有非空值、删除审计 revision 纳入 workspace）。

### D10 SessionSummary 双字段

**决策：并集，两侧声明合一。** 已核实：上游在 `packages/shared/src/zcode-protocol-v4/sessions-index.ts` 声明 `activeInputClientId`，fork 在同文件声明 `runningSubagentCount`（controller.ts 另有一份 fork 声明）；合并时同一 schema 两字段俱在，核对 controller.ts 侧是否需要同步（按投影实际消费面定）。CLI 侧 `sessions-index-projection.ts` 两常量/两展开/两判等全保留。

### D11 SessionPane 嫁接与形态系统

**决策：上游提交管线骨架 + fork 形态能力矩阵与回调全保留。**

- Props 接口 = 上游新增（`feedbackModelSource`、`onOpenAttachmentPreview`）+ fork 新增（`shape`、`paneTopStrip`），删 `readOnly/readOnlyReason/selectionSideChat` 三老 prop（连锁改全部调用方，静默面 `WorkspaceShellLayout.tsx`、`V4ChatPane.tsx` 重点核）；
- 提交/编辑管线（`resolveConversationSubmission`、`editControlAccepted`、`rewindSelected`）取上游骨架，禁改其接纳判定顺序（尤其编辑重发「先打断当前轮再执行」）；fork 六组回调（分叉双模式、压缩点分叉、guide 队列、撤回引导、模型切换弱提示三件套、临时上下文窗口）插回对应位置；
- rowContext memo 字段并集，依赖数组保留 fork 既有规矩（整个 `capabilities` 对象依赖，不逐成员列）再补上游两个 handler；
- 底部 dock 以上游结构为准，fork 的 observe 形态 goal 展示行按能力列条件保留；
- fork 形态系统（shape/capabilities）保留不回退；若事后想回退整套形态，SessionPane/V4ChatPane 嫁接方向整体反转，单独议。

### D12 i18n 与 UI 其余裁决

**决策：key 并集、争议键取上游、三态跟随 D6。**

- key 级实测：双边同名新增 0、同键异值 0，冲突纯属插入位置相邻。新增键全并集（上游 197 + fork ~795/语言），缺任一边显示 key 原文；
- 删除键照删：上游删 33（managedWorktree 对话框 28 个，前提是对话框引用按上游删净）+ fork 删 11（删前全局搜上游新代码有无重新引用）；
- 争议两键 `settings.subagents.model.defaultMain` / `model.inherit` 取上游值「继承默认」（与上游三态共存所需；fork 会话弹窗的「继承父会话」走抽离控件的 `inheritLabel` 外部传参，不占设置页键）。此裁决绑定 D6：若后端最终不落动态跟随语义，UI 三态降两态、两键恢复 fork 值；
- `ConversationQuotaBanner.tsx`、`updateStatusModel.ts` 整取上游 theirs（fork 无语义改动）；
- `hover-card.tsx` 并集一行：上游无 ring 串 + fork 的 `[app-region:no-drag]` 后缀（取 theirs 整行丢拖拽区修复）；
- AnimatedSidePanePanel 以上游结构（NewTabLauncher/GitPane 双 Review/附件预览 tab）为底，移植 fork 两项：model-trajectory 进启动器 items 映射表；历史辅助对话视图做面板层条件渲染（不塞进 NewTabLauncher 内部）；
- SubagentsSection 以 fork 抽离架构（`SubagentModelOverrideControl.tsx`）为底：上游 A（三态）移植进抽离文件、B（派生校验）移植进本文件表单；移植时不写回已被 fork 删除的 `TID_SUBAGENT_BUILT_IN_MODEL_TRIGGER` testid，以 fork 抽离版为准。

### D13 docs 口径

**决策：按 E 组裁决，默认 theirs，fork 决策节人工保留。**

- 整篇取 theirs **13 个**（含 2 个计数文件取后按合并后的 case catalog 总条数重数：`conversation-session-decision-review-queue.md`、`conversation-session-decision-workflow-board.md`）；
- 按节合并 **8 个**：`07-subagent.md`（骨架见第四节 E 组专项；块 1 采上游三入口框架 + fork 两句实现注记，块 2 两侧后半拼接 + 补「parked 不算未结束」一句）、case-catalog（保留 SSC11「超 8 条/16,000 字」双上限，上游块内只有字数上限）、workspace-independent-panels（保留「4.0 复核边界」「Snap 相关缺口」两节；**3px vs 4px 间距以代码/E2E 实际值为准定锤**，取 theirs 会写回错误合同值）、dynamic-workflow/launch（启动面环境分组表保留）、builtin-provider configuration（TokenHub 广州→新加坡一行保留）、transcript-storage（carrier 口径取上游、timeline 原则表保留）、chat-summary-panel（压缩/摘要口径节保留）、assistant-code-comment-cards（卡片交互行为表保留）；
- 取上游 + 复核一行 **4 个**：e2e-coverage-matrix（DWL lookup 行核对）、conversation-turn-navigator（TN 阈值口径核对）、business-monitoring（字段口径行核对）、project-storage/CONTRACT.md（并 fork 新增行）；
- `2026-07-13-browser-settings-spec.md` 的 fork 分组决策已被上游 2026-11-24 改版明确推翻，取 theirs，不复活过期决策。

### D14 测试归属（F 组 12 文件）

**决策：无第 4 类（真回归），全部为语义合并。** 逐文件口径见第四节 F 组表。要点：

- `tool-contracts.test.ts` 按新语义改写合并（两边同向：上游断言 schema 无 run_in_background/model 与 fork 的 always-background 实现一致；Agent 描述常量的文案逐句核对上游最终版后重写，禁直接拼）；
- `io-boundary.test.ts` 取并集且强制保留 fork 的 Windows 路径归一化（上游版在 Windows 上白名单整体失配必红）；
- `runtime-memory-permission.test.ts` 取上游测试（上游删 `applyMemoryFilePermission` 模块的安全修复，fork 用例随模块淘汰，残留用例按新行为重接）；
- `subagent-background.test.ts` 保留 fork 主体，被上游删掉的 `subagent-background-fixture.ts` 内容内联或按新接口重建，并补上游新增 1 例；
- `subagent-startup-stop.test.ts` 以上游为基底，fork 独有 3 例作为新增用例补回（实现取上游时序时，fork 第 2、3 例期望按上游语义校正）；
- `session-persistence.test.ts` 同名用例去重只留一份，fork 挪位的 video 元数据用例保留 fork 放法；
- `subagent-session-query.test.ts` 两套判定 suite 并集全留，最终优先级随 B 组 `subagent-session-query.ts` 合并结论走，互斥时回台账标注，不默默删边；
- `session-database-identity-migration.test.ts` 的「Agent 不覆盖历史账本行」（fork）vs「Agent 与 Source 都拒绝损坏 checksum」（上游基线）行为分歧，**随 B5 实现合并结论定**，测试跟实现走；
- `git-product-invocation.test.ts` 取上游版，fork 的 30 行逐项核对符号存活。

### D15 根配置与 lock

**决策：四 package.json 增量并集，lock 不手工合。**

- 版本取上游（根 4.0.0→4.2.0、CLI 0.18.0→0.18.4、desktop 新脚本 `test:chrome-extension-bridge-smoke`/`test:auto-update-rollback-pending-smoke`/`prepare:windows-runtime-host --with-update-signature --ensure`）；
- 上游新增 `patchedDependencies.chokidar@4.0.3` 与 `patches/chokidar@4.0.3.patch` 文件必须同步带入（只加声明不加 patch 文件 install 直接报错）；上游新脚本 `test:worktree-lifecycle` 取；
- **fork 脚本全保留，整文件覆盖即全丢**，列为高风险保留项：`typecheck`（fork 加长版圈更多子工程）、`typecheck:cli`、`typecheck:critical`、`verify:pre-push`（fork 全链版为准）、`test/test:coverage/test:unit/test:unit:affected`、`deploy:wsl-server`、`package:desktop`、desktop 的 `package:win`/`launch`、undici/ws 升级、`@vitest/coverage-v8`。更正一条旧认知：根 workspace 不存在 `npm run checkpoint` 脚本，checkpoint 是 services 层 git checkpoint 服务，不在本节登记；
- lock 合并后 `pnpm install` 重生成，验三点：chokidar 带 patch_hash、coverage-v8 在、@ai-sdk/google 在（其声明在 adapters/bootstrap 的 package.json，漏带会被 install 静默丢弃且不报错，专门核）。

### D16 派发语义维持（沿旧台账 D16）

**决策维持：fork 语义为主，上游开关作兼容面。** `wait:true` 优先于 `alwaysBackground`；`AgentInputWithBackground*` 仅在 `alwaysBackground===false` 调用形态下启用，主 schema 与开关打开形态不变；handler 在关闭形态显式传 `alwaysBackground: false`。runner launch 区试合并无冲突，实施时不动只验回归。

### D17 验收范围

**决策：静态门禁 + 选择性测试，收尾全量 CLI 跑一次。** 上游新增 E2E 不全量跑（会长时间红灯且与合并无关）；合并收尾跑 `apps/zcode-cli` 全量套件一次——局部绿不构成证据（上轮扣出读状态门禁、压缩前缀、子会话 retire 三组失败的教训）。

### D18 部署

**决策：门禁通过后部署 WSL server + 远程冒烟，执行前按活跃会话判据确认窗口，不用 `--force`。** 判据看 `status.json` 的 `updatedAt` 新鲜度与端口 established 连接（见 P15）。

---

## 一、规模总览

| 项                  | 数值                                                                                          |
| ------------------- | --------------------------------------------------------------------------------------------- |
| 上游相对基线（-w）  | 1315 文件，+135981 / -12956                                                                   |
| fork 相对基线（-w） | 3176 文件，+315242 / -30801                                                                   |
| 双方都改（交集）    | 303 文件                                                                                      |
| 试合并冲突          | **93 文件 / 173 块**（151 块双方同一处改，22 块一侧纯新增）                                   |
| 冲突分档            | 60 文件单块（易解）、26 文件 2–3 块、7 文件 >3 块（难）                                       |
| 静默复核面          | **210 文件**（双方都改但自动合并，须逐域人工复核）                                            |
| 上游新增文件        | 394 个在 `apps/zcode-cli`、319 desktop、254 ui、161 docs 为改动面大头；新增源码目录见第二节   |
| 上游删除            | 20（T1=0 / T2=20，见 D1）                                                                     |
| 上游重命名          | 1（`feedbackPrivacy.ts` 入目录模块）                                                          |
| 我方领先提交        | 362（相对基线非合并提交）；`main` 相对 `origin/main` ahead 370 / behind 1（behind 即 v4.2.0） |
| patch 变化          | 新增 `chokidar@4.0.3.patch`；lock 51/-5 行级                                                  |

## 二、上游差异清单（按模块）

**新增机制与功能（fork 基本未碰，纯增量合入）**：

- 子代理 parked 机制：`child-run-end.ts`、`noteParked/noteUnparked`、`agentWork`/`hasUnfinishedPreviousRun`、`announceSubagentStart`、`settleSubagentSetupFailure`、`isWaitingRatherThanStalled`；SendMessage 改为不排队（`steered`/`new_turn` + 如实失败）；`builtInModelInheritParent`（`packages/shared/src/subagent-runtime-config.ts`）；模型异常重复循环检测（`repetition-loop.ts`、`turn-repetition-guard.ts`）；well-formed 请求清洗（`toWellFormedModelRequest`）与 google provider 双协议；`applyMemoryFilePermission` 安全删除。
- Chrome 扩展后端：`packages/desktop/src/main/browserView/chromeExtension/` 13 文件 + 冒烟脚本。
- UI 新目录：`new-tab-launcher`（10）、`attachment-preview`（7）、`GitPane`（6）、`managed-worktrees` 增量（3）、`conversation-share-interaction` 增量、5 种新语言（es-ES/hi-IN/id-ID/pt-BR + 注册）。
- managed worktree 任务与库存：`packages/services/src/managed-worktree-tasks/inventory*`、`router.ts`、`packages/services/src/git/managed-worktree/`、Host inventory 能力位与远程设备接线。
- 数据目录迁移重写：`migration-source-walk.ts`、`task-index-file-recovery.ts`、`startup-integrity.ts`（见 D7）。
- 反馈隐私：`packages/shared/src/feedback-privacy/` 目录模块（contract + logRedaction）。
- 系统文件关联「用 ZCode 打开文件」、credits 购买横幅（personal-\* kind）、反馈单带提交时刻模型、移动端一键更新远端 Server。
- Windows 更新签名：`scripts/windows-runtime-host/update-signature.cpp` + 清单驱动构建（`--with-update-signature/--ensure`）。
- 内置 provider 维护文档（gemini-4/glm-5.4/minimax-m4/tokenhub-aggregator）。

**上游删除 20**：`zai-business-token-cache.ts` + 其测试/fixture 三件套；`memory-file-permission.ts`；`cuaHelperInstaller.ts`；`ManagedWorktreesDialog.tsx`、`useManagedWorktrees.ts`；fixture 类 11 个（`subagent-background-fixture.ts` 等）。fork 改动量逐条 numstat 实测全 0。

**上游改动但 fork 未碰、可直接取上游的**：1012 个文件（上游独改全集减交集），含上述新增目录与纯上游修复。

## 三、本地领先差异清单（按主题）

- **子代理全链**（26 提交打头）：默认后台 + `wait:true` 优先、调用级模型三态（`callModelInherit/callSelection`、`model:null` 继承）、座位闸门、看门狗、生命周期写链（`lifecycleWriteChains`）、Spawned/Stopped hooks、跨进程 SendMessage 句柄、输入复活全链、完成通知 next-steps 口径、后台通知投递期消解、配置迟绑定（`resolveProfiles`/`getAgentDefinitions`）。
- **身份隔离全链**：数据根按产品身份加后缀（`getIdentityDataRootForBaseDir` 单源、`getDataRootDirForBaseDir`）、bootstrap 候选链、`memoryEnabled` 缺键补 true、远端凭据路径按身份后缀派生、Node 身份克隆检测、远端资产构建期身份单点。
- **远端与云机**：跨环境服务视图脱敏（model-selection 只读转发）、用量账本按设备只读、自动化云机点火+租约、三层身份修复（task 裸 key / 无身份 CLI 进程 / `session.workspace_id` NULL）、同号不同内容兼容门禁、离线任务目录、会话搜索支持已连接云机。
- **goal 与续跑**：截止时间 + 任务面板、光说不做自动继续护栏（`intentContinuationEnabled`）、等待引导撤回并重新编辑、三模式发送与队列引导。
- **压缩与分叉**：压缩后分叉修复 + 压缩点可分叉节点、局部压缩、上下文窗口面板确认语义收紧。
- **设置与全局执行**：全局执行偏好 13 键 fanout、备份恢复行、设置页状态所有者三分。
- **用量账本**：手动定价、按设备查看、峰值日 KPI、小时级速度视图、unix 来源与远端只读 facade。
- **工程与门禁**：`typecheck:critical` 与基线、`verify:pre-push` 全链、affected 测试清单（fork 新增 ~68 行条目）、MinGW/Ninja 运行时宿主构建、部署脚本（`deploy:wsl-server`）、`scripts/product-identity.mjs` 根目录单源、fork 构建打包链。

## 四、冲突预演结果

试合并方法：`git merge-tree --write-tree --name-only main origin/main`（结果树 `d0e4800a`）+ 独立 worktree 真实 `merge` 复核，两者一致：**93 文件 / 173 块**。分布：`apps/zcode-cli` 33、docs 27、ui 18、services 7、desktop 3、scripts 2、zcode-server-cli 2、shared 1、architecture-policy 1、cli docs 1（源码 52 / 测试 24 / 文档 27，其中 `project-storage/CONTRACT.md` 计入文档类）。

### A 组（CLI core，35 块）

| 文件                                                           | 块  | 性质                             | 裁决                                                                                                                                                                         |
| -------------------------------------------------------------- | --- | -------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `core/src/subagent/runner.ts`                                  | 21  | 上游新骨架与 fork 增量同锚点相撞 | 上游骨架为底重写嫁接 fork 增量（逐块表见下方）                                                                                                                               |
| `core/src/subagent/completion-notification.ts`                 | 3   | 状态词表/summary 分叉            | 五值内部并集（D4）                                                                                                                                                           |
| `core/src/runtime/methods/subagent.ts`                         | 2   | 真语义 + 一方新增                | union：M-1 各加参数（fork `sessionOverride/callSelection/callInherit` + 上游 `applyDefaultModelRule`）；M-2 取上游骨架（`resumeFromStore`、`childRunEnd.startTurnIfParked`） |
| `core/src/runtime/methods/background.ts`                       | 1   | 机械（代码已一致仅注释不同）     | 任一侧，上游注释并入 fork「输入复活」一句；fork 的 `RuntimeBackgroundStopInitiator` 增量保留                                                                                 |
| `core/src/runtime/methods/turn.ts`                             | 1   | 两边在 finally 各加东西          | union 重写（fork 复活轮末结算 + 上游 `settleTurnFileChanges`）；fork 防环链/开轮复活/`maybeCompactAfterTurn` 已自动合入勿重复                                                |
| `core/src/runtime/methods/stable-fork-boundary.ts`             | 1   | 一方新增 vs export 关键字        | union（取上游 `captureGoalInputBoundary`，保留 fork 对 `verificationEntryIdsAtBoundary` 的 `export`）                                                                        |
| `core/src/runtime/methods/workspace-checkpoint-persistence.ts` | 1   | 一方新增（fork 仅格式化）        | 取 theirs；注意其非冲突 hunk 把持久化失败由吞错变抛错，调用方须兜住                                                                                                          |
| `core/src/runtime/helpers/subagent-selection.ts`               | 1   | 表象二选一实为可叠加             | 重写 union + 两道抑制（D5）                                                                                                                                                  |
| `core/src/runtime-task/registry.ts`                            | 2   | API 改名 + 一方新增字段          | R-1 字段并集（`foregroundModelOverride` 与上游字段并存）；R-2 取上游删队列（D3）                                                                                             |
| `core/src/tool/executor/permission-flow.ts`                    | 1   | import 行 + 上游安全删除         | union：留 fork 的 `runPermissionDeniedHooks` import，删 `applyMemoryFilePermission` 引用（文件本身不删，后台 yolo 执行器仍用，靠 `evaluateMemoryAgentToolPolicy` 拦截）      |
| `core/src/index.ts`                                            | 1   | 机械并集                         | union（上游 `resolveRemoteWorkspaceExecutionPath` + fork `readSubagentModelSelectionOverridesEntry`）                                                                        |

**runner.ts 逐块裁决**（B1–B21，OURS=fork，THEIRS=上游）：

| 块          | 内容                                                                | 裁决                                                                                                                             |
| ----------- | ------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| B1          | import 错误类 vs `RuntimeTaskMessage`                               | 随 D3 删队列只取 THEIRS                                                                                                          |
| B2          | `emitParentEvent`/`lifecycleWriteChains`/`liveChildRuns` 声明 vs 空 | OURS 减 `liveChildRuns`（wrapper 已引用写链，声明丢失即编译错误）                                                                |
| B3          | profile 迟绑定 vs 构造期冻结+inheritParent                          | 重写 union：OURS 骨架补传 `builtInModelInheritParent`                                                                            |
| B4+B5       | 前台 onSessionReady 手拼 vs `announceSubagentStart`                 | THEIRS 骨架 + OURS payload（`createForegroundSubagentSpawnedPayload`）与 hooks（announce 后补跑）；`childReady` 无读者则删       |
| B6          | 启动期失败 catch 全套 vs `settleSubagentSetupFailure`               | 重写嫁接（最重要）：THEIRS 闸 + OURS 三项（补 Spawned、失败等待、终态分词+`createSubagentFailureError`）；座位释放靠外层 finally |
| B7          | 前台失败写产物直写 vs `writeAgentArtifactsOrWarn`                   | THEIRS 结构 + OURS 发射器（`emitForegroundSubagentTerminated(…,"failed")` 替代上游 `emitForegroundSubagentFailed`）              |
| B8          | 后台 start 调用参数                                                 | THEIRS + OURS hooks；按签名重排，禁按块粘贴（块内含嵌套对象闭合）                                                                |
| B9          | SendMessage 建消息+变量                                             | THEIRS 消息工厂 + OURS `resolvedTask` 变量语义（照抄 THEIRS 的 `task` 会丢冷恢复对象）                                           |
| B10         | 恢复守卫 `hasLiveChildRun` vs `hasUnfinishedPreviousRun`            | THEIRS（`agentWork` 为超集；删 `liveChildRuns` 注册点）                                                                          |
| B11         | 恢复调用裸调 vs `track(…)`                                          | THEIRS                                                                                                                           |
| B12+B13     | `deliverMessageToRunningAgent` 签名与失败策略                       | THEIRS 整体（D3）；禁拼接（函数头已自动合为 THEIRS 形态）                                                                        |
| B14         | 复活绑定注册 vs settle 回滚闭包定义                                 | union 两段都要                                                                                                                   |
| B15         | 恢复期 runBackgroundAgent                                           | THEIRS 骨架 + OURS 两补（BackgroundTaskRunning 先发、Spawned 后 hooks）                                                          |
| B16         | 座位/看门狗函数组 vs parked 函数组                                  | union 全保留（纯位置冲突）                                                                                                       |
| B17+B18+B19 | `runBackgroundAgent` 函数体                                         | 重写嫁接（第二重要）：THEIRS 双层 try 骨架 + 头部嫁接占座/看门狗/guard/`reportActivity`；finally 三件套保留                      |
| B20         | `createMessageSinkRegistration` 签名                                | 类型取 OURS（放宽为 `Pick<…,"agentId"\|"runTraceContext">`）、参数取 THEIRS 两参，同步改 fork 复活侧调用点                       |
| B21         | `flushPendingMessages` 整函数 vs 空                                 | THEIRS 删除（D3）                                                                                                                |
| 非冲突区    | launch 的 alwaysBackground/wait 优先/`callModelInherit` 双通道      | 保留现状不动（D16），只验回归                                                                                                    |

### B 组（bootstrap/adapters）

| 文件                                                           | 块  | 性质               | 裁决                                                                                                                                                                                                                                                                                                                         |
| -------------------------------------------------------------- | --- | ------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `bootstrap/src/app/create-app.ts`                              | 2   | 同行各加           | union（import 并集 + `subagentBuiltInModelSelectionOverrides` 与 `builtInSubagentModelInheritParent` 同传；复查 fork 的 `workspaceHookTrustIdentity` 在上游新逻辑下存活）                                                                                                                                                    |
| `bootstrap/src/app/runtime-config.ts`                          | 2   | 同段各加字段       | union：上游 `builtInModelInheritParent`（带按显式覆盖过滤逻辑，禁丢 `.filter`）+ fork 的 `composeSubagentProfiles`/`maxConcurrent`/`mergeCompactPolicyConfig`/`intentContinuationEnabled`（禁退回字面展开，否则热重载丢会话级 profile）                                                                                      |
| `bootstrap/src/app/subagent-observation.ts`                    | 2   | 同一调用点双证据链 | 重写 union：两处都传 `lifecycleIndex` + `...resolveSubagentLeftoverInput(deps.runtime)`，不再手写 `runtimeStartedAt`（见 P9 连带）                                                                                                                                                                                           |
| `bootstrap/src/app/types.ts`                                   | 1   | 类型所有权换代     | 以 THEIRS 签名为准：`EffectiveModelSelectionResult` 换 `EffectiveModelSelectionResolver`，全仓搜消费方对齐（P8）；fork 新增成员全保留                                                                                                                                                                                        |
| `bootstrap/src/zcode-protocol-v4/sessions-index-projection.ts` | 1   | 同位置各加字段     | union 两字段（D10）                                                                                                                                                                                                                                                                                                          |
| `bootstrap/src/zcode-protocol/server-operations.ts`            | 2   | import 块 + 调用点 | union：import 并集；调用点同 subagent-observation；上游其余（`resolveManagedWorktreeRoots`、`workspaceProjectDirectory` 替代远程 return false、`inputSyntax:"legacy"`）直接接受。红线：identity 解析失败判否是 fail-closed，禁为无身份进程改回退判等                                                                         |
| `bootstrap/src/zcode-protocol/subagent-session-query.ts`       | 2   | 接口与判定链双证据 | 重写 union（核心文件）：接口三可选字段并存；`isFromPreviousRuntime` 用上游分流（`launchAcknowledged && agentId!==undefined && hasRuntimeTask` 三者俱全才走登记表，前台落回时间判据，禁放宽守卫）；`endedStatus` 保留 fork 的 `latestEndedAt` 层级 + 上游 `parked→lost`；`candidateFromToolPart` 的 fork 身份冲突整条拒绝保留 |
| `adapters/src/model/runner.ts`                                 | 3   | 调用点与尾部各加   | 重写 union：两处统一 `projectLogicalRequest` 投影后调 fork `logReasoningReplayShape`；内部保留 fork 空残骸过滤（仅 `reasoningReplay.required` 时、先于 providerKind 分流）+ 上游 google 分支；尾部两实现并存                                                                                                                 |
| `adapters/src/model/runner-status.ts`                          | 1   | import 同行各加    | union 双类型导入；确认 contracts 两者俱在；`anomalyGuardMarkers` 只进 header 不进状态事件（进了被 strict wire 拒收整单）                                                                                                                                                                                                     |
| `adapters/src/storage/session-store/migrations.ts`             | 1   | 尾部同号对撞       | 改号 0030（D9）                                                                                                                                                                                                                                                                                                              |

补充文本冲突测试 5 个（union 原则）：`session-store.test.ts`(5)、`session-database-identity-migration.test.ts`(3，行为分歧随实现定，见 D14)、`subagent-session-query.test.ts`(3)、`session-store-permanent-deletion.test.ts`(2)、`session-persistence.test.ts`(2)。

### C 组（services/desktop/server-cli/shared/架构）

| 文件                                                  | 块  | 裁决                                                                                                                                                                                                                                        |
| ----------------------------------------------------- | --- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `services/src/paths.ts`                               | 3   | 上游骨架 + fork 身份层（D7；`appConfigPath` 改走 `getDataRootDirForBaseDir`）                                                                                                                                                               |
| `services/src/setting/settingService.ts`              | 3   | 块1 两边全保留（fork `withDefaultMemoryEnabled` + 上游核验导出，后者改走 fork `getBootstrapSettingsFile()`）；块2 取 fork 候选链；块3 取上游 `migrateDataBaseDir` 结构（空值回退口径已核等价）                                              |
| `desktop/src/host/index.ts`                           | 2   | import 并集（`ISubagentsService` + `IManagedWorktreeService`；fork 的 `pickRemoteRuntimeEnv/RemoteRuntimeNetworkOptions` + 上游 `BrowserBackendDescriptor`）；自动合并区接线静默核对（P16）                                                 |
| `desktop/src/host/sourceSettingsServiceCollection.ts` | 2   | 注册并集（D8）                                                                                                                                                                                                                              |
| `desktop/src/main/index.ts`                           | 1   | 取上游窗口 chrome 导入；身份模块保留 fork 根目录 `scripts/product-identity.mjs` 单源，上游旧位置 `desktop-product-identity.mjs` 改转发或删除改全部引用                                                                                      |
| `services/src/project-storage/project-repository.ts`  | 1   | 保留 fork 抽取结构，上游 5 处语义改动搬进 `project-repository-queries.ts`（`worktree_root` 读取、`coalesce(unarchived_at,0)` + `host_id`、`worktreeRoot` placement、`created_at` 排序带回 `createdAt`）；整文件取上游会丢 fork 同根认领校验 |
| `services/src/skills/skillsService.ts`                | 1   | 双保留（fork 审计目录三函数 + 上游 `truncateDescription`）；冲突块尾删 `resolveUserHomeDir` 本地副本，用 paths.ts 版                                                                                                                        |
| `services/src/subagents/subagentsService.ts`          | 1   | 上游三态写入为准 + fork 字段并集 + fork 写回通道（D6）                                                                                                                                                                                      |
| `services/src/zcode-agent/zcodeAgentService.ts`       | 1   | 保留 fork 的 `return client.request(...)` 结构，return 前插入上游 `await awaitQueuedDynamicWorkflowPolicy(client)`；本域静默风险最高文件，逐个上游修复点核对存活（P16）                                                                     |
| `zcode-server-cli/src/cli.ts`                         | 1   | import 并集（fork 堆上限 + 上游 `PublicZCodeErrorCode`）                                                                                                                                                                                    |
| `zcode-server-cli/src/server-core/http.ts`            | 1   | 同一插入点两块顺序叠加（fork 只读账本 facade 谓词与上游 worktree stub 谓词不同，各走各的）                                                                                                                                                  |
| `shared/src/test-ids.ts`                              | 1   | 并集拉平（无同名冲突）                                                                                                                                                                                                                      |
| `architecture-policy.yaml`                            | 1   | exceptions 并集；modules 段自动合入部分逐条核对 roots/入口在合并树真实存在（P12）                                                                                                                                                           |
| `scripts/build-windows-runtime-host.mjs`              | 1   | 取上游清单驱动结构，嫁接 fork 的 `singleConfig` 产物目录判断（`releaseDir` 取 fork 版，否则 MinGW 路径去不存在的 `Release/` 找 exe）；CMakeLists 直接采用上游（只增不改，MinGW 可链 wintrust/crypt32）                                      |

### D 组（UI，18 文件）

| 文件                                                          | 块     | 裁决                                                                                                                                                                                                                                                             |
| ------------------------------------------------------------- | ------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ui/src/v4/SessionPane.tsx`                                   | 6      | 上游骨架嫁接 fork 回调（D11，施工顺序见 D11 四步）                                                                                                                                                                                                               |
| `ui/src/v4/V4ChatPane.tsx`                                    | 1      | union：`feedbackModelSource` + `shape` 两 prop 并存                                                                                                                                                                                                              |
| `ui/src/v4/ConversationComposer.tsx`                          | ~4     | union 为主，两处手工对齐（props 接口、fork 的 `handleModifiedEditorSubmit(value, modifiers)` 签名，上游未碰）                                                                                                                                                    |
| `ui/src/v4/ConversationPendingGuideList.tsx`                  | 1      | union：fork 撤回按钮结构 + 上游 padding CSS 变量类                                                                                                                                                                                                               |
| `ui/src/v4/ConversationQuotaBanner.tsx`                       | 1 大块 | theirs 全量（credits 功能）；依赖的 `sessionQuotaBannerState` 等 ui 内新文件同批落地                                                                                                                                                                             |
| `ui/src/v4/conversationProjectionStore.ts`                    | ~3     | union 手工拼：重试机制用 fork 的 transientConnect（更宽）+ 落终态错误用上游 code；投影判定与 editFailed 用上游                                                                                                                                                   |
| `ui/src/v4/conversationRowContext.ts`                         | 2      | union 纯加字段                                                                                                                                                                                                                                                   |
| `ui/src/app-shell/AnimatedSidePanePanel.tsx`                  | ~5     | 上游结构为底移植 fork 两项（D12）                                                                                                                                                                                                                                |
| `ui/src/app-shell/animatedSidePanePanelModel.ts`              | 1      | union：上游签名 + fork 可选参 `canOpenModelTrajectory?` 与两项 push；调用方按新签名改一处                                                                                                                                                                        |
| `ui/src/components/ui/hover-card.tsx`                         | 1      | union 一行（D12）                                                                                                                                                                                                                                                |
| `ui/src/i18n/locales/en-US.ts` / `zh-CN.ts`                   | 各 1   | key 并集（D12）                                                                                                                                                                                                                                                  |
| `ui/src/lib/sourceServerUpdateAction.ts`                      | 1      | theirs 的 API（`describeSourceServerRunningTask` + formatter 新签名）+ fork 的文本顺序（路径 (sessionId)）                                                                                                                                                       |
| `ui/src/project-sidebar/ProjectSidebarNode.tsx`               | 2      | union：菜单项并集（remoteActions + fork workspaceActions + 上游 worktrees 设置项 + fork connect 项）；删 `onOpenWorktrees` 支；`openProjectDraft` 用上游版                                                                                                       |
| `ui/src/project-sidebar/index.tsx`                            | ~3     | union：上游的删（ManagedWorktreesDialog 全链）与加（task-reveal 系统）都收，fork 三项（SessionSubagentConfigDialogHost、`onOpenAutomations`、remote-project-entry 三函数导出）保留；fork 的 `useProjectDirectory()` 若不返回 reveal 字段是响亮编译错误，合并时补 |
| `ui/src/remote-connection/RemoteConnectionConnectingStep.tsx` | 2      | theirs 为主（反馈文案 bugfix）+ 留 fork 的 title 提示                                                                                                                                                                                                            |
| `ui/src/settings/SubagentsSection.tsx`                        | 3 大团 | fork 抽离架构为底移植上游 A/B（D12）                                                                                                                                                                                                                             |
| `ui/src/updateStatusModel.ts`                                 | 1      | theirs 全量；签名变化的调用方全局搜改                                                                                                                                                                                                                            |

### E 组（docs，27 文件）

裁决见 D13：整篇 theirs 13、按节合并 8、取上游+复核一行 4、计数文件 2（取后重数）。07-subagent.md 合并骨架：① 形态表（fork 整表插入）→ ② 执行流程（fork 骨架 + 上游「三入口同一份逻辑」句）→ ③ 生命周期成对（上游句 + fork 两句实现注记）→ ④ 通知格式（上游版）→ ⑤ 无进展提醒（上游版）→ ⑥ 子代理自己的后台工作（上游原节）→ ⑦ SendMessage 当前范围与冷恢复（两侧后半拼接 + parked 不算未结束）→ ⑧ ZCode 当前实现（保留 fork child-ready 注释段）。

最高风险点名：workspace-independent-panels 的 3px/4px（以代码与 SPT-E2E-000 断言实际值为准，B9 定锤）；clinic：case-catalog 的 SSC11 双上限；builtin-provider configuration 的 TokenHub 一行（单独打勾）。

### F 组（测试与工程）

逐文件归属与建议见 D14。另：`engineering-test-files.json` 以 fork 清单为基底插入上游新增的 pdf 一条（上游对清单的实际改动只有这一条，先纠正「上游新增 builtin-provider/worktree 条目」的误传——worktree 测试走 node--test 新脚本 `test:worktree-lifecycle`，不进 vitest 清单）；合并后清单条目与合并树实际文件集逐条对账（漏一条 affected 静默跳过且全绿）。

### 静默复核面（210 文件，六组合计高风险项）

以下自动合并成功但必须逐项人工核（低风险文件以类型检查+定向测试兜底）。

**A 组（core/src，高危）**：`methods/background-notifications.ts`（上游 parked 对账 vs fork 投递期消解同函数，只验一条：复活通知不被消解、封存通知不重复发；用例 `background-notifications.test`、`previous-runtime-agent-reconciliation.test` + 杀进程重启后 parked 对账手工）；`methods/file-rewind.ts`（`buildWorkspaceFileRewindPlan` 字段齐全核对）；`methods/tools.ts`（`emitFileMutationCheckpoint` vs fork `settleTurnFileChanges` 双写/漏写，手工验多文件编辑轮后摘要恰一份）；`subagent/profile.ts`（`inheritParentModel` 归一化与 fork `SubagentConfigPatch` 叠加顺序）；`tool/handlers/task-output.ts`（parked 任务等待判定）；`tool/executor/call-runner.ts`（hook 注入点 vs 上游批处理结算同函数，出错语义不被吞）；`agent/session-history-hydrator.ts`（冷恢复水合叠加）；`runtime/methods/steering.ts`（fork +351 行覆盖表读写与 index 导出一致性）；另 `child-run-end.ts`、`message-steering.ts` 的 parked 转新轮、`background-stall.ts` 与 B10/B13/B20 嫁接按一组看待，以上游 `subagent-parked.test` 为第一道验收。

**B 组（bootstrap/adapters，高危）**：`zcode-protocol/v4-bridge.ts`（两套准入缝，通读准入与关闭路径确认 fork 裁决不被上游新分支绕过、Side/resumeGoal 新语义不被 fork 角色裁决误拦）；`zcode-protocol-v4/product-projection.ts`（两边相等性短路各活一侧则 delta 吞没或狂刷，跑 `product-projection.test.ts` 并人工追踪两新字段 materialize/判等）；`zcode-protocol-v4/v4-gateway.ts`（接口签名核对，CAS 时序红用例为既有脆弱点不误判）；`zcode-protocol-v4/command-inbox.ts`（`GuardDecision` 新增成员后 fork switch 穷尽性）；`zcode-protocol-v4/materialization/index.ts`（计量点与 fork hooks 先后，防限额被绕过）；`zcode-protocol-entrypoint.ts`（Resolver 构造只有一条路径，与 types.ts 成对）；`app/subagents.ts`（outcome 字段清单核对）；`adapters/src/model/model-execution.ts`（google 双协议 + fork `requestPolicy` 快照不丢，跑上游 google 三件套）；`adapters/src/model/failure-classifier.ts`（两边分支插入顺序逐分支核对）；存储三件套（`repositories/sessions.ts`、`sqlite-session-store.ts`、`schema.baseline.sql` 与 D9 一致性）；另 `adapters/src/context/git-snapshot.ts`（Windows 提示词不复发平台分支，人工核最终文案）、`config/schema.ts`（上游 `modelAnomalyGuardSchema` 与 runner-status marker 成对在）。

**C 组（services/desktop/server，高危）**：`zcodeAgentService.ts` 上游修复存活率逐点核（worktree 任务 workspaceKey 拒绝修复、删 worktree 遍历全部进程查驻留、冷开带 worktree 任务 id）；`host/index.ts` 双侧接线点名核（上游 `listManagedWorktreeSources`、worktree 活动上报器、浏览器扩展后端快照、`migrateDesktopDataBaseDir` 私有通道接线；fork 离线任务目录、自动化预检、子智能体整份推送、离线项目树）；`project-repository` 抽取后上游语义搬运（+ `repository-contract.ts`、`schema.baseline.sql` 新增列三方一致）；services 桶文件与 accessor/channels 双描述符注册核（少注册运行时才炸，搜注册点 + 设置页冒烟）；`validationAppSettings.ts`（代数字段不经 schema、补键不被洗）；`desktopHostProcess.ts`/`main/index.ts`/`renderer/main.tsx` 回调接线齐全性；server-cli `immutableRelease.ts`/`releaseManager.ts` 凭据三态方向正确性（声明损坏时不误建自有空库）；上游新增文件（`feedback-privacy/*`、`chromeExtension/*`、`desktopWindowTransform.ts`）与 fork 新增文件经桶文件漏导出核查（`pnpm knip` + `dep:refs` 反查）。

**D 组（ui，高危）**：`v4/ConversationRowView.tsx`（fork 行渲染分支在合并后是否还在）、`v4/ConversationTimeline.tsx`（props 换代后 fork 行不读旧 prop 变空）、`app-shell/WorkspaceShellLayout.tsx`（shape 传参不被布局改动覆盖，三老 prop 删除连锁）；`ModelConfigSelect.tsx`（tooltip 渲染不丢）、`components/ai-elements/message.tsx`（删 `MessageFileLinkTarget` 类型后 fork 撤回按钮实测）、`v4/composer/V4ComposerToolbar.tsx`（逐 prop 核对透传列表，上游 1 行最易被 fork 大段覆盖）、`feedback/FeatureRequestDialog.tsx`（两字段都在）；菜单三件套 `context-menu/dropdown-menu` 的 `[app-region:no-drag]` 逐行核；注册表类（SettingsPage/settingsPageConfig settingsSearchIndex）分区在册核；`i18n/IntlProvider.tsx`（5 新语言注册 + fork 回退逻辑）。通用模式：fork 行尾 `[app-region:no-drag]`、透传 props 列表、「加一处」改动被对侧同行覆盖不报冲突，合并后按存在性 grep 复核。

**E/F 组静默面**：docs 非冲突区 fork 决策节完整性抽核（launch 环境表、chat-summary-panel 压缩节、transcript-storage 原则表）；`scripts/build-desktop-agent-cli.mjs` 双改核参数；`package.json` 四件套增量并集核对（D15 清单逐项打勾）。

## 五、问题预处置清单

| 编号 | 问题                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       | 预处置（写死，执行中不改主意）                                                                                                                                                                                                   |
| ---- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| P1   | runner 多层回调与双层 try 按块粘贴必然嵌套错位（B8/B15/B17–B19）                                                                                                                                                                                                                                                                                                                                                                                                                                                                           | **按函数签名重组**，不按块粘贴；每改一块跑类型检查；以 `subagent-parked.test` + `subagent-startup-stop.test` 为验收                                                                                                              |
| P2   | API 改名漏改调用方：`RuntimeTaskPendingMessage→RuntimeTaskMessage`、`stoppedBy→stopInitiator`、`queueMessage/drainMessages` 删除、`EffectiveModelSelectionResolver` 新类型                                                                                                                                                                                                                                                                                                                                                                 | 全仓搜旧名逐个改到新签名；不为迁就旧调用点保留双名兼容                                                                                                                                                                           |
| P3   | B6 嫁接时上游的 fire-and-forget track 吃掉 fork 的等待语义（ await 收窄丢失类）                                                                                                                                                                                                                                                                                                                                                                                                                                                            | 失败路径刻意保留「等待 spawnedWritten 落地」；成功/取消维持上游不等待。验收：启动期失败后父模型立即 SendMessage 地址可用                                                                                                         |
| P4   | 上游 `appConfigPath` 写死 `.zcode/v2` 无冲突自动合入，绕过身份后缀读官方根                                                                                                                                                                                                                                                                                                                                                                                                                                                                 | 改走 `getDataRootDirForBaseDir(base)`；settingService 的 `bootstrapSettingsFile()` 改指 fork `getBootstrapSettingsFile()`；合并后第一验收项：真实配置目录副本演练一次迁移再动真数据                                              |
| P5   | 迁移同号不同 SQL（`0027`）checksum 启动失败                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                | 改号 `0030`（D9），不加 `previousIds`；baseline 与迁移列定义逐字一致；手工对一次全新库与迁移后 schema                                                                                                                            |
| P6   | `SessionSummary` 双字段声明分散（sessions-index 与 controller 两处）                                                                                                                                                                                                                                                                                                                                                                                                                                                                       | 合一到同一 schema 后核对消费面（D10）；strict 解析拒收表现为字段时有时无，须投影侧人工追踪                                                                                                                                       |
| P7   | `getProjectMemoryRoot` 签名：上游三参（含 `workspaceIdentity`），fork 两参调用点                                                                                                                                                                                                                                                                                                                                                                                                                                                           | 取上游三参签名，fork 两参调用点补传 identity（已核实：上游 `paths.ts:22` 三参、fork 两参）                                                                                                                                       |
| P8   | `resolveEffectiveModelSelection` 类型所有权换代（Result→Resolver），fork 顶部另有同名重复导入                                                                                                                                                                                                                                                                                                                                                                                                                                              | 采用上游 `EffectiveModelSelectionResolver`，删 fork 残留导入与旧签名，全仓搜消费方一并对齐；用 `any` 压红是红线                                                                                                                  |
| P9   | create-app 的 `builtInModelInheritParent` 数据来源：fork 的 `startupInputs` outcome 无此字段，只补调用点会静默传 undefined 整体失效                                                                                                                                                                                                                                                                                                                                                                                                        | 在 `startup-inputs.ts`（fork 新增）outcome 加字段并在 `subagents.ts` 解析结果填充，按「显式覆盖过滤」逻辑（见 D6）；验收走 `subagent-runtime-config-inherit-parent-compat.test` 类用例                                           |
| P10  | `engineering-test-files.json` 条目漏登记静默跳过且全绿                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     | 以 fork 清单为基底插上游 pdf 一条；合并后清单与实际文件集逐条对账，不存在条目仅删「文件确被上游删」的                                                                                                                            |
| P11  | 删除残留引用（响亮失败，好发现但须拆干净）：`memory-file-permission.ts` 三处引用（permission-flow、permission-input-recheck、runtime-memory-permission.test）；`zai-business-token-cache` 被 `coding-plan-api-key.ts` import（fork 零改动，取上游整文件即掉）；`ManagedWorktreesDialog`/`useManagedWorktrees` 被 fork 的 `project-sidebar/index.tsx` 引用（上游已删净同位置，fork 的 +12 行改动大概率与 worktree 无关，落点需瞄一眼）；`subagent-background-fixture.ts` 被 fork 的 `subagent-background.test.ts` 引用（内联/重建，见 D14） | 逐个取上游拆法；auth-login.md 的 token 缓存段落过期清理（非阻塞）；合并后 `typecheck:critical` 必过即响亮失败清零                                                                                                                |
| P12  | 架构基线漂移：并集最容易在 `architecture:check -- --changed` 爆（巨型文件行数、新模块 roots/入口、上游旧路径例外条目残留）                                                                                                                                                                                                                                                                                                                                                                                                                 | 先解冲突再看新违例逐条结清（归属三分法）；`baseline:update` 只许动那条既存违例（`cli-session-control/module.ts` 827 行），**禁用基线更新掩盖并集合入的新违例**；删 `desktop-product-identity.mjs` 时同步清其例外条目与模块引用   |
| P13  | lock 不手工合                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              | 四 package.json 合并完跑 `pnpm install` 重生成，验三点（chokidar patch_hash、coverage-v8、@ai-sdk/google）；`git diff --stat` 只允许预期变化                                                                                     |
| P14  | `dataDirectorySelectionId` 代数字段与 `memoryEnabled` 补键被校验层洗掉                                                                                                                                                                                                                                                                                                                                                                                                                                                                     | 代数字段绕 AppSettings schema 直写 persisted 对象（跟随上游设计）；验收：读写缺 `memoryEnabled` 的旧 setting.json，补 true 且代数字段未被吞                                                                                      |
| P15  | 部署被活跃会话挡住                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         | 看 `status.json` 的 `updatedAt`（秒级新鲜 + 端口 established = 真有任务在跑）判窗口；不 `--force`，停下来报告等窗口。Git Bash 调 `wsl.exe` 必加 `MSYS_NO_PATHCONV=1`                                                             |
| P16  | 静默复核面 210 文件语义打架（git 不报、tsc 可能过、运行时错）                                                                                                                                                                                                                                                                                                                                                                                                                                                                              | 按第四节六组高危清单逐域核；每块解完过六类合并缺陷表（重复块/丢声明/await 收窄丢失/API 改名/覆盖 devDeps/控制块嵌套），尤其重复块（锚点校验脚本化 splice）与控制块嵌套（按语义重建整块）                                         |
| P17  | 既有红用例误判为本轮回归                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   | 合并前在当前 main 上把 F 组 12 文件 + v4-gateway CAS 相关用例跑一遍记基线；合并后同口径比对，只认「新增变红数」；已知既存红：v4-gateway CAS 时序、5173 端口占用类（root 套件）、`session-store` 中 fork 删的 33 行待核（见 D14） |
| P18  | 共享工作树并行会话改动污染                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 | 全程隔离 worktree（B0）；合并前确认主工作树无受跟踪改动；合回按 pathspec/hunk 精确操作，禁用 `git add -A`                                                                                                                        |
| P19  | 面板间距 3px vs 4px 文档与实现对不上                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       | B9 实施时以 `resizable.tsx` 的 `WORKSPACE_VERTICAL_RESIZE_HANDLE_CLASS_NAME` 实际值与 SPT-E2E-000 断言定锤，文档与 case catalog 引用处一并对齐；定锤结果回填本台账                                                               |
| P20  | `checkpoint` 脚本认知纠正                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  | 根 workspace 不存在该脚本（F 组实测无此键）；台账与后续引用以实测为准，临时保存仍按既有命令约定（先核对脚本存在性再用）                                                                                                          |

## 六、分块执行计划

块序自底向上，前一块门禁不绿不进下一块。难度与关键验收按组报告。

| 块  | 范围                                                                                                                                                                                                                                                                                    | 冲突数            | 关键验收                                                                                                                                                                                        |
| --- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| B0  | 环境与回滚点：备份分支 `backup/pre-merge-v4.2.0`、同步 worktree `sync/upstream-420`、台账提交、既有红基线采集（F 组 12 文件 + v4-gateway CAS，P17）                                                                                                                                     | —                 | worktree 干净、备份就位                                                                                                                                                                         |
| B1  | 根与工具链：四 package.json 并集（D15）、chokidar patch 带入、`pnpm install` 重生成 lock（P13）、`engineering-test-files.json`（P10）、版本号                                                                                                                                           | lock/配置         | install 成功、三点核验过、`check-workspace-freshness` 基线确认（fork 误报口径已知）                                                                                                             |
| B2  | shared/基础包：`feedback-privacy/` 跟随、`test-ids.ts` 并集、`SessionSummary` 双字段合一（D10）、`subagent-runtime-config` 的 inheritParent 字段、`platform.ts`/`channels.ts`/`hooks.ts`/`model-selection.ts` 静默面核                                                                  | ~3                | shared 类型检查、`pnpm dep:refs` 反查新模块入口                                                                                                                                                 |
| B3  | CLI contracts：`EffectiveModelSelectionResolver` 等导出面（contracts 改导出须先 build 再跑测试）                                                                                                                                                                                        | ~1                | contracts 类型检查 + build 产物存在                                                                                                                                                             |
| B4  | CLI core（A 组）：registry/selection/completion-notification 地基 → runner 按 B3→B16→B4/B5→B6→B7→B8→B9–B15→B17–B19→B20 顺序嫁接；turn/permission-flow/index 并集                                                                                                                        | 35                | core typecheck、`subagent-parked`、`subagent-startup-stop`、`subagent-background`、`subagent-cold-resume`、`background-notifications`、`task-output-tool`、`runtime-tool-loop` 定向测试         |
| B5  | CLI bootstrap/adapters（B 组）：migrations 改号 0030（D9）+ baseline 一致；types Resolver 对齐（P8）；create-app/runtime-config/subagent-observation/subagent-session-query union；runner-status 双类型；存储三件套与静默面（v4-bridge 通读、product-projection、command-inbox 穷尽性） | ~17 + 测试 5 文件 | bootstrap/adapters typecheck、定向测试（`subagent-session-query`、`session-persistence`、`product-projection`、`v4-cold-resume`、`session-store` 系列、google 三件套、failure-classifier 并集） |
| B6  | services（C 组）：paths/setting 嫁接（D7/P4)、project-repository 搬运、subagentsService 三态（D6）、skillsService 双保留、zcodeAgentService 插等待 + 上游修复存活核、accessor/channels 双注册核                                                                                         | ~9                | services typecheck、project-storage 全套、`dataMigration`/`dataRootIsolation`（新签名改调用）、`knip`                                                                                           |
| B7  | desktop：host/main 接线（managedWorktreeRouter 列表组装注入、`migrateDesktopDataBaseDir` 私有通道、sourceSettings 双参调用点）、product-identity 单源统一、`build-windows-runtime-host` 并集、CMake 取上游                                                                              | ~5                | `typecheck:critical`（新增错误不进基线）、`windows-runtime-host-build` + `windows-update-signature` 测试                                                                                        |
| B8  | server / zcode-server-cli：http 插入点叠加、cli import 并集、`immutableRelease`/`releaseManager` 凭据三态核、server info `managedWorktrees: true` 与 fork Core 注册一致性                                                                                                               | 2                 | server-cli 测试（lock 判据）、最小启动冒烟                                                                                                                                                      |
| B9  | ui/web（D 组）：i18n 并集（D12)、SessionPane 按 D11 四步嫁接、SubagentsSection 三态移植（硬前置 B6 的 inheritParentModel 落地）、AnimatedSidePanePanel 移植、V4ChatPane/rowContext/Composer 并集、hover-card 一行、间距定锤（P19)                                                       | 18                | 根 `pnpm typecheck`、lint 的 hooks 警告逐条核、`fmt:check`、设置搜索分区在册核、手动验收九条路径（D 组报告第 5 节）                                                                             |
| B10 | docs（E 组）：theirs 13、按节合并 8、小合并 4、计数重数 2、`CONTRACT.md` 并行；oxfmt                                                                                                                                                                                                    | 27                | oxfmt 干净、fork 决策节完整性抽核比对                                                                                                                                                           |
| B11 | 全量门禁与部署：根 typecheck + typecheck:critical + typecheck:cli、lint（含 CLI 目录 oxlint)、architecture:check --changed、三件套收口、`apps/zcode-cli` 全量测试一次（concurrency=2）、部署 WSL + 远端冒烟（P15 判据）                                                                 | —                 | 全绿或失败逐项归因（P17 基线比对）；部署冒烟结果记入第八节                                                                                                                                      |

## 七、逐块执行记录

（已回填：每块的实测结果、与预处置的偏差、六类合并缺陷排查结论。）

| 块  | 状态         | 实测与偏差                                                                                                                                                                                                                                                                                          |
| --- | ------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| B0  | 完成         | 备份分支 `backup/pre-merge-v4.2.0`；同步 worktree `sync/upstream-420`（HEAD `97f2587d`，MERGE_HEAD `82a618d4`）；既有红基线已记录，见 P17。                                                                                                                                                         |
| B1  | 完成         | 根 `pnpm install` EXIT=0（59 workspace projects）；lock 三点核验通过（`chokidar@4.0.3` patch_hash 共 54、`@vitest/coverage-v8`、`@ai-sdk/google`）；`pnpm-lock.yaml` 增量仅 `undici 6.28.0→6.29.1` 与 `@opentelemetry/sdk-trace-base@2.6.1` 的 deprecated 标记。                                    |
| B2  | 完成         | shared/基础包并集落盘；`SessionSummary` 双字段合一（D10）；无冲突标记。                                                                                                                                                                                                                             |
| B3  | 完成         | contracts 导出面按上游换代（`EffectiveModelSelectionResolver` 等），旧名调用方全部改到新签名；contracts 先 build 再跑下游测试。                                                                                                                                                                     |
| B4  | 完成         | runner 五处嫁接（B9–B20）按函数签名重组；`noteParked` 通知补 `agentType`（`LocalAgentTaskNotificationInput.agentType` 必填）；core 阶段测试 256/256。                                                                                                                                               |
| B5  | 完成         | 迁移链尾 `0027/0028/0029` 保留，上游 `0027_session_owner_project_path` 改号 `0030`（不加 previousIds，SQL 原样），`migrations.ts` 共 30 条；identity 用例按实现定案为 30 行（Agent 29 + Source 0024，D14 结清）；session-store 双 0029/0030/`0.17.3`；permanent 删除 `migrate(db, released)` 5 处。 |
| B6  | 完成         | `paths.copyDataDirectory` 三参签名与 `getProjectMemoriesRoot()` 身份根均已适配；P4 46 测试 41/5，5 红与干净 HEAD 基线逐一吻合（dataMigration 2 + tasksDatabaseMigration 3，属既存过期断言，只记账不碰），合并引入的 2 红已修；`max-lines` warn 登记三文件。                                         |
| B7  | 完成         | P16 五符号核清：桌面 host 只用 `dispatchAutomationRun`（import 115、调用 1026），其余四符号由 services 的 `automationRunDispatch.ts` 编排（定义 199，调用 143/156/179/277/343），`packages/services/src/node.ts` 441/453/455/457/467 统一导出；`typecheck:critical` 无新增。                        |
| B8  | 完成         | server-cli import 并集；server 侧测试随 turbo 阶段通过（唯一失败 `zcode-site-plugin` 属环境既存，见第八节）。                                                                                                                                                                                       |
| B9  | 完成         | SessionPane 按 D11 四步嫁接，修两处语法（`onCancelBackgroundWork` 键名、底部 dock 多余 `) : null;`），parseDiagnostics=0，无 `gitSummary=` 残留；P19 定锤 handle 4px（`w-1` + SPT-E2E-000 `handleWidth: 4`）、TurnNavigator 800px，文档已对齐；根 typecheck/lint/fmt 全过。                         |
| B10 | 完成         | docs 27 文件按 D13 合并；catalog 审计生成稿与现文件计数一致：review-queue 232/127/36、workflow-board 88/34/18；相对 HEAD 差异 221→232、125→127、89→88、35→34（N05 行 missing→partial/implemented），仅剩 oxfmt 表格填充差异。                                                                       |
| B11 | 完成（本地） | 根 typecheck 0 / critical 0 / lint 0（556 warnings）/ fmt 0；CLI 阶段一 256/256，turbo 阶段 22 成功 + 1 环境红（`zcode-site-plugin`，包未改动）；CLI typecheck 0 / CLI lint 0；架构 `--base HEAD` new:0。部署与远端冒烟按本轮任务约定不做。                                                         |

## 八、门禁结果表

（已回填真实结果：命令 + 退出码 + 关键输出摘要。）

| 门禁           | 命令                                                                                                        | 结果                                                                                                                                                                                                                                                                                                                                                                                       |
| -------------- | ----------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 根类型检查     | `pnpm typecheck`                                                                                            | EXIT=0（`z420-final-typecheck.log`）                                                                                                                                                                                                                                                                                                                                                       |
| 致命类型错误   | `pnpm typecheck:critical`                                                                                   | EXIT=0；4 个工程，基线 2 条无新增（`z420-final-critical.log`）                                                                                                                                                                                                                                                                                                                             |
| CLI 类型检查   | `pnpm typecheck:cli`                                                                                        | EXIT=0；34/34 tasks successful（`z420-final-typecheck-cli.log`）                                                                                                                                                                                                                                                                                                                           |
| Lint           | `pnpm lint` + `pnpm --dir apps/zcode-cli lint`                                                              | 根 EXIT=0，556 warnings / 0 errors；CLI EXIT=0，103 warnings / 0 errors（3 条上游 pristine 行数诊断）；`z420-final-lint.log`、`z420-final-cli-lint.log`                                                                                                                                                                                                                                    |
| 格式           | `oxfmt --check --threads=2`                                                                                 | EXIT=0，10781 文件全过（`z420-final-fmt.log`）；CLI 目录由 CLI 自带 oxfmt 0.47.0 单独检查，本轮 12 个改动文件全过                                                                                                                                                                                                                                                                          |
| 架构           | `pnpm architecture:check -- --changed` / `pnpm architecture:check -- --base HEAD`                           | `--changed` EXIT=1：56 项 `unmanaged-new-file`，逐项在 HEAD `97f2587d` 中已存在（抽查 `packages/ui/src/hooks/useOffPeakEligibility.ts`、`packages/provider/src/config/rule-data-schema.ts` 均在 HEAD），属 `a4b44451` 之后的 fork 存量，干净 HEAD 工作树复现同批；`--base HEAD` EXIT=0：violations 1 / baseline 1 / new 0（`z420-final-arch-changed.log`、`z420-final-arch-basehead.log`） |
| CLI 全量测试   | 阶段一 `node --import tsx --test "packages/core/test/*.test.ts"`；阶段二根 `turbo run test --concurrency=2` | 阶段一 256/256；阶段二 22 成功，唯一失败 `@zcode/zcode-site-plugin`（Windows GNU tar 把 `E:` 当远端主机 + Node 原生断言崩溃，该包本轮零改动，属环境既存）；`z420-clitest-stage3.log`、`z420-turbo-test-stage3.log`                                                                                                                                                                         |
| 部署与远程冒烟 | `deploy:wsl-server` + 远程会话                                                                              | 本轮不做（任务约定：不部署、不替换安装包、不推 fork）                                                                                                                                                                                                                                                                                                                                      |

## 九、遗留与平行轨道

### 本轮必须做完（挡验收的）

- 迁移演练（P4）：已完成测试级演练——`dataMigration`/`tasksDatabaseMigration` 在临时 home 副本上执行（46 测试 41 过，5 红与干净 HEAD 基线逐一吻合，属既存过期断言，见 P17 与 `z420-p4-after.log`）；真实配置目录副本的手工演练并入部署前检查（本轮不部署）。
- 间距定锤（P19）：已定锤并回填——handle 4px（`w-1` + SPT-E2E-000 `handleWidth: 4`），TurnNavigator 800px，`docs/design/workspace-independent-panels.md` 与 `docs/ui/conversation-turn-navigator.md` 已改。
- `session-database-identity-migration` 行为分歧（D14）：已随 B5 实现定案，期望改为 30 行（Agent 29 + Source `0024`），注释同步；未推翻实现。
- `subagent-session-query` 两套 suite：随 B5 定案保留 fork 分流（`launchAcknowledged && agentId !== undefined && hasRuntimeTask` 三条件、`latestEndedAt` 层级 + 上游 `parked→lost`），无删边。

### 本轮实测补充

- `@zcode/zcode-site-plugin` 全量测试红为 Windows 环境既存：GNU tar 把 `E:` 解析成远端主机（`Cannot connect to E:`）以及 Node 24 原生断言崩溃；该包本轮零改动，未列入本合并回归。
- `subagent-background-watchdog` 与 `agent-launch-handle` 的等待/清理窗口改为真实时间兜底：并发负载下终态事件延迟、Windows 临时目录 `ENOTEMPTY` 会造成假红，契约与断言未放宽。

### 排期轨道（不在本轮）

- T2 回补：上游删除的 fixture/测试按模块分批回补（优先 shared/services，ui 最后）；本轮仅跟随删除 + 满足 P11 残留引用。
- 全量 E2E（含上游新增 120 个 desktop E2E 文件）：单独排期，本轮只跑选择性用例（D17）。
- `auth-login.md` token 缓存段落过期清理（P11 连带，非阻塞）。
- fork 的死 i18n 键清理（删除键外的存量死键另行议）。

### 上游待办（不代做，不上交拍板）

- 上游 `2026-07-13-browser-settings-spec` 的 BS-C36 分组旧决策已归档，fork 不复活（D13）。
- 上游 `docs/issues/remote-startup-failures-3-16/07-damaged-release-without-integrity-record.md` 等 issues 文档为上游自维护，本轮跟随合入即可，不代为处理。

---

## 附则：可事后否决的关键假设（不阻塞开工）

1. **D3 删队列**：启动窗口消息靠模型重试；若判「不丢」不可妥协，按 D3 可否决分支改判保留队列。
2. **D7 骨架方向**：以上游迁移机制为骨架、fork 身份层嫁接；若认为 fork/simple cp 更可控并愿放弃崩溃恢复语义，可否决此方向（代价见 D7）。
3. **D8 脱敏转发例外**：保留 fork 的「远程只读脱敏 model-selection 转发」。若安全口径不认这条例外，应接受上游不注册并删除 fork 转发。
4. **B6 嫁接的等待语义**与 **D5 两道抑制**：均为对上游实现的有意修正（保留 fork 契约），若与上游后续版本对齐优先，可回退为上游原样（代价：失败后立即 SendMessage 地址不可用风险 / 显式选型被 Flash 抢占）。
5. **产品身份模块单源位置**：以 fork 根目录 `scripts/product-identity.mjs` 为唯一实现、上游旧位置改转发；若构建流水线按上游路径引用，需改全部引用点（或反向以旧路径 canonical、只搬 fork 身份字段）。
6. **D11 形态系统保留**：若想回退 shape/capabilities 整套，SessionPane/V4ChatPane 嫁接反转。
7. **D12 争议键与三态**绑定 D6：后端不落动态跟随语义时，UI 三态降两态、两键恢复 fork 值。
