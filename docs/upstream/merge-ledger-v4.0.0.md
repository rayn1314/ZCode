# 上游快照合并台账：v3.18.2 → v4.0.0

- 合并分支：`sync/upstream-400`（隔离 worktree `E:\ZCode-sync-400`）
- 分叉点（上次同步点）：`fec97590`（上游 v3.18.2）
- 目标：`origin/main` = `a4b44451`（上游 v4.0.0，单条 `chore: sync ZCode source v4.0.0`）
- 回滚点：`backup/pre-merge-v4.0.0` = `55e37142`（合并前 main）
- 主工作树：`E:\ZCode`（合并全程不动）
- 台账写入时间：2026-11-25

---

## 〇、决策记录

### D0 要不要跟

**决策：跟，走快照合并。**

理由：

1. v4.0.0 是主版本跳变：相对 v3.18.2 上游新增 690 个文件，**不是新增包**——`design` / `design-plugin` / `presentations-plugin` / `spreadsheets-plugin` / `pdf-plugin` / `documents-plugin` / `android-emulator-plugin` / `ios-simulator-plugin` / `zcode-cua-plugin` 在 3.18.2 均已存在，本次是既有包的深度升级。新增文件主要构成：预装工具链（desktop 17 + shared 7 + ui 6 + `catalog.json` 2636 行）、MCP 全面重写（adapters 61 / core 54 的一部分）、设计插件审计（design-plugin 73）、desktop 298（其中 262 个新 E2E）、docs 81。修改 1404 个、重命名 100 个、删除 15 个。
2. 不跟会持续扩大分叉：我方相对 v3.18.2 已修改 1947 个、新增 1062 个文件；再拖一代冲突面只会更大。
3. 定向移植不可行：104 个冲突路径远超「<50 冲突」的移植阈值，且上游存在 API 改名/签名变化（见子代理报告 F）。

代价：104 个冲突路径（103 content + 1 rename/delete + 2 隐式目录重命名）；216 个静默复核面；15 个上游删除。

### D1 测试分层（T1/T2）

| 层          | 判据                                     | 本次数量             | 策略                                             |
| ----------- | ---------------------------------------- | -------------------- | ------------------------------------------------ |
| T1 我方资产 | 上游删除且我方改过（modify/delete 冲突） | **0**                | 无                                               |
| T2 上游裁剪 | 上游删除且我方从未碰过                   | **15**（其中测试 8） | 先跟随上游删除；逐文件确认无 fork 依赖后保留删除 |
| 上游搬迁    | 上游重命名                               | **100**              | 跟随新路径；核对旧路径是否有我方引用点           |

### D2 我方 4 个删除的处置

| 文件                                                                                                                             | 删除提交                      | 处置                                 |
| -------------------------------------------------------------------------------------------------------------------------------- | ----------------------------- | ------------------------------------ |
| `packages/desktop/scripts/desktop-product-identity.mjs`                                                                          | `b6de6d43` feat(identity)     | 保留删除（产品身份隔离是 fork 特性） |
| `packages/desktop/src/scheduler/manualClaimRelease.ts`                                                                           | `81676d09` refactor(services) | 保留删除（调度循环下沉）             |
| `packages/desktop/src/scheduler/offPeakDispatchSettlement.ts`                                                                    | `81676d09` refactor(services) | 保留删除（调度循环下沉）             |
| `packages/desktop/test/e2e/.../plugins/manual-review/pending/conversation-session-plugin-remote-explicit-sync-workspace.test.ts` | v3.18.2 合并时删除            | **待子代理 C 取证后裁决**（见 D3）   |

### D3 DU 冲突：上游重命名 vs 我方删除

`packages/desktop/test/e2e/conversation-session/plugins/conversation-session-plugin-remote-explicit-sync-workspace.test.ts`

- 我方在 v3.18.2 合并时删除了 `plugins/manual-review/pending/...` 旧路径。
- 上游本次把该用例从 `manual-review/pending/` 重命名到 `plugins/` 父目录并修改。
- **初步倾向：保留我方删除**（我方已判定该用例不适用）；若子代理证据显示上游新增了有效断言，则接受上游新路径并适配。裁决写入执行记录。

### D4 上游重命名的处理

跟随上游新路径，重点核对两处可能被我方引用：

1. `apps/zcode-cli/packages/zcode-site-plugin/scripts/*.mjs` → `skills/site-deploy/scripts/*.mjs`（3 个）。
2. `packages/ui/src/v4/conversationSharePreflightCache.ts` → `packages/ui/src/conversation-share-interaction/conversationSharePreflightCache.ts`。

绝大部分（约 95 个）是 desktop E2E 从 `manual-review/pending/` 提升到父目录，跟随即可。

### D5 `pnpm-lock.yaml`

不手工解冲突。取上游一侧后 `pnpm install` 重生成；`git diff --stat` 只允许预期变化。

### D6 根 `package.json` / `packages/desktop/package.json`

保留我方门禁脚本语义（`verify:pre-push`、`typecheck:critical`、`typecheck:cli`、`deploy:wsl-server`、`package:desktop`、affected 测试、`checkpoint`），同时并入上游新增依赖、workspace 包与脚本；版本号跟随上游 4.0.0。具体清单见子代理 D/F 报告。

### D7 `architecture-policy.yaml`

按归属三分法处理：我方 fork 自建文件维持在受管模块登记；上游新增模块纳入策略例外/受管；不使用 `baseline:update` 掩盖既有违规。

### D8 docs

默认优先上游（上游在维护这些文档），但含 fork 独有决策的段落必须保留（side-chat、workspace-hook-trust 用户层信任、工作流环境分组、远端身份命名空间等）；不能整篇取 theirs。具体清单见子代理 E 报告。

### D9 静默复核面

216 个双方都改但 git 未报冲突的文件，必须逐块读整块 diff 做语义复核（尤其 CLI core、desktop、ui），不能只看冲突标记。

### D10 既有红用例基线

合并前未在本轮重新采集基线。收尾跑测试时，先区分「既有红」与「本轮回归」，用三向比对（base / ours / theirs）证明，不猜。

### D11 部署与外部影响

门禁通过后需要部署 WSL server 并做远程冒烟；部署属于外部影响操作，执行前向用户确认窗口（参考 skill 的活跃会话判据，不用 `--force`）。

### D12 预装工具链是否随 v4.0.0 出厂

**决策：跟随上游，代码与 UI 全量合入。** 上游已自带契约层、desktop 执行层、main bridge、preload、UI 弹窗与存储类别；剥离反而要额外工作量。代价是首次使用时需要 ~1.8GB 资源下载与原生 entry shim 签名，属于**产品功能取舍**，用户可事后否决（否决则需单独做剥离任务，不在本轮）。

### D13 CUA 路线

**决策：保留我方 open-computer-use 开源桥接。** 上游 v4.0.0 新增 in-process broker，与我方桥接语义不同；我方此前已拍板使用开源替代，合并中不切换到上游实现，仅吸收 `node-repl-host/src/server.ts` 的兼容改动。

### D14 E2E 验收范围

**决策：本轮只做静态门禁 + 我方改过的选择性 E2E。** 上游新增 262 个 E2E + 96 个 pending 转正，全量跑会长时间红灯；全量 E2E 与 remote 环境验证单独排期。

### D15 `memoryEnabled` 默认值

**决策：维持 fork 的默认开启（`0d39d10a`），不接受上游的 `false`。** 合并时删掉上游重复键，并把 `protocol.ts` 的 JSDoc 同步改为「默认开启」。

### D16 子代理派发语义（Agent 工具与 runner）

**决策：以 fork 语义为主，上游开关作为兼容面保留。** fork 是「默认后台 + `wait:true` 前台 + 调用级 `model` 三态」；上游是「`alwaysBackground` 开关 + `run_in_background` 可选」。契约层保留 `wait` 为首选，`runInBackground/alwaysBackground` 仅服务上游既有链路（合并树有 10+ 处非冲突引用）；`wait:true` 优先于 `alwaysBackground`。`AgentInputSchema` 仍是模型可见的主 schema（含 wait/model）。

**修订（B11 测试阶段，2026-11-25）**：`AgentInputWithBackground*` 作为**兼容 schema** 补回，只在开关显式关闭（`alwaysBackground === false`）的形态下作为 `inputSchema/runtimeInputSchema`；主 schema 与开关打开形态不变。原因：`AgentInputSchema` 非 strict，运行期会把 `run_in_background` 静默剥离，可选后台形态因此永远收不到模型的请求（`subagent-tool-part-identity` 的后台派发用例无解）。同时 handler 在关闭形态必须显式传 `alwaysBackground: false`：runner 用「字段缺席」表示 fork 的缺省即后台，只传 `runInBackground` 会让省略该键的调用变成后台，与开关语义相反。

### D17 系统提示词重复段

**决策：两侧都保留，不删 fork 的 `CONTEXT_MANAGEMENT_PROMPTS`（自由执行/收尾/改系统状态前核对证据），也不删上游 `Finishing work` / `Memory notes`。** 这是产品行为取舍（常驻 token 与措辞侧重点），合并阶段不替用户删生产行为；后续若认为重复，单独做提示词治理。测试期望按合并后的真实输出校正。

### D18 其余语义裁决（一次记录，执行时不再改主意）

| 主题               | 裁决                                                                                                                                                                                                                                                 |
| ------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 标题生成           | fork 主体（`<query>` 定框、512 上限、JSON schema、60 字符、tool_calls 判据）+ 上游按会话语言注入 system                                                                                                                                              |
| SendMessage 冷恢复 | fork `findPersistedSubagentTask` 为主；上游本地恢复仅作宿主未提供 port 时的回退；保留 `hasLiveChildRun` 拒绝与 `queueMessageOrFail`                                                                                                                  |
| 子代理 endedAt     | fork 的 `latestEndedAt([...]) + terminalLifecycle(lifecycle)?.endedAt`；`summary` 取上游变量                                                                                                                                                         |
| 子会话构造         | 保留 fork 的 `subagentChildHost.createChildSession`，丢弃上游 `new AgentRuntime` deps                                                                                                                                                                |
| 压缩 resolver      | 三入口统一 `resolveRuntimeCompactPolicyConfig`（模型窗口强制覆盖 config）                                                                                                                                                                            |
| create-app MCP     | 上游语义：端口始终创建 + `createWorkspaceMcpTrust().guard()`；子会话借父端口、不套第二层 trust                                                                                                                                                       |
| MCP 订阅重放       | **按上游 v4 删除**（原裁决「补回」已作废）：v4 的 MCP 重写去掉 `replayResourceSubscriptions()`，新用例 `does not replay subscriptions after reconnect and confirms new subscriptions on the new client` 明确断言不重放，由宿主在新 client 上重新申请 |
| 迁移编号           | 上游 `0026_dwf_run_parent_session_index` 顺延为 `0028`（0026 已被数据库身份迁移占用）                                                                                                                                                                |
| 凭据路径           | Server `sharedCredentialsFile` 改为按身份后缀派生；cli/release 采用上游 shared/server 双文件语义                                                                                                                                                     |
| Agent 描述 golden  | 以最终实现重新生成，保留 fork 特有句子与上游条件行                                                                                                                                                                                                   |

---

## 一、规模总览

| 指标      | 上游（B→origin/main）       | 我方（B→main）              |
| --------- | --------------------------- | --------------------------- |
| 提交数    | 1（压缩快照）               | 294                         |
| 新增文件  | 690                         | 1062                        |
| 修改文件  | 1404                        | 1947                        |
| 删除文件  | 15                          | 4                           |
| 重命名    | 100                         | —                           |
| `-w` 规模 | 2209 文件，+145531 / −20579 | 2965 文件，+283638 / −23594 |

冲突合计 **104** 个路径 / 106 条冲突消息：

| 类型                | 数量 |
| ------------------- | ---- |
| content（UU）       | 103  |
| rename/delete（DU） | 1    |
| 隐式目录重命名      | 2    |
| modify/delete       | 0    |

其他盘点：

- 双方都改过（重叠）：**319** 个文件
- 静默复核面（重叠 − 冲突）：**216** 个文件

冲突按模块：

| 模块                                                             | 冲突数 |
| ---------------------------------------------------------------- | ------ |
| `apps/zcode-cli/core`                                            | 24     |
| `docs`                                                           | 19     |
| `apps/zcode-cli/bootstrap`                                       | 14     |
| `packages/ui`                                                    | 13     |
| `packages/desktop`                                               | 8      |
| `apps/zcode-cli/adapters`                                        | 7      |
| `apps/zcode-cli/contracts`                                       | 5      |
| 根（package.json / pnpm-lock / .oxlintrc / architecture-policy） | 4      |
| `packages/zcode-server-cli`                                      | 3      |
| `packages/services`                                              | 3      |
| `packages/shared`                                                | 2      |
| `scripts`                                                        | 1      |
| `apps/zcode-cli/node-repl-host`                                  | 1      |

---

## 二、上游差异清单

### 2.1 七个真实变更主题（相对 B；无新增包）

| #   | 主题                                   | 关键证据                                                                                                                                                                                                                                |
| --- | -------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | **预装工具链**                         | `desktop/src/preinstalled-tools/*` 17 文件 + `catalog.json` 2636 行、`shared/src/preinstalled-tools/*` 7、`ui/src/preinstalled-tools/*` 6、`native/windows-preinstalled-entry-shim/`、`scripts/check-document-{libreoffice,python}.mjs` |
| 2   | **MCP 全面重写**                       | `adapters/src/mcp/index.ts` 1353 行重写、`core/src/runtime/methods/mcp.ts` +624、新工具 `wait_for_mcp_servers`、`getToolSnapshot()` 成为 `McpPort` 必填                                                                                 |
| 3   | **zod 3 → zod 4 迁移**                 | `contracts/package.json`: `zod ^3.24.0 + zod-to-json-schema` → `zod 4.6.5`；`json-schema.ts` 216 行 → 57 行                                                                                                                             |
| 4   | **MCP/插件/技能实时目录与信任**        | `adapters/src/watch/watched-source.ts`、`skills/catalog.ts`、`plugins/{live-inventory,discovery}`、`bootstrap/src/workspace-plugin-trust/`、协议 `plugins/workspaceTrust`、`chokidar 4.0.3`                                             |
| 5   | **subagent / compact / tool 语义修正** | `core/src/subagent/runner.ts` +484、`compact*.ts` 全量改、`tool/input-validation-model-content.ts` 420 行重写、`Bash` 前台 sleep 阻断                                                                                                   |
| 6   | **办公/设计插件改走预装工具**          | 4 个 office 插件新增 `zcode_libreoffice.py` + profile；design-plugin 73 文件；删除 4 个 `agents/visual-judge.md`                                                                                                                        |
| 7   | **桌面端体验与安全**                   | `desktop/src/main/index.ts` ±148、预装工具 IPC、`RestartAfterCrash`、凭据加密重写、新遥测五类                                                                                                                                           |

> 详细职责与入口证据见 `E:\Temp\preflight-400\reports\F-upstream-semantics.md`。

### 2.2 上游删除的 15 个文件（T2）

```
apps/zcode-cli/packages/adapters/tests/credential-security-linux-fallback.test.ts
apps/zcode-cli/packages/adapters/tests/provider-builtin-tool-rounds-fixture.ts
apps/zcode-cli/packages/bootstrap/tests/marketplace-import-network.test.ts
apps/zcode-cli/packages/bootstrap/tests/session-control/standalone-bootstrap-fixture.ts
apps/zcode-cli/packages/design-plugin/skills/design/references/output.md
apps/zcode-cli/packages/documents-plugin/agents/visual-judge.md
apps/zcode-cli/packages/node-repl-host/src/no-progress-guard.ts
apps/zcode-cli/packages/node-repl-host/test/no-progress-guard.test.ts
apps/zcode-cli/packages/pdf-plugin/agents/visual-judge.md
apps/zcode-cli/packages/presentations-plugin/agents/visual-judge.md
apps/zcode-cli/packages/spreadsheets-plugin/agents/visual-judge.md
packages/desktop/test/e2e/conversation-session/remote/connection/manual-review/pending/conversation-session-remote-composer-plan-reselect.test.ts
packages/desktop/test/e2e/helpers/total-tokens-evidence.ts
packages/desktop/test/prepareAgentNodeBundle.test.ts
packages/ui/src/v4/composer/ConversationBackgroundWorkTrigger.tsx
```

### 2.3 破坏性变化（F 报告摘录）

1. **contracts 切 zod 4.6.5**：`z.record(z.string())` 单参写法必须改双参；`z.toJSONSchema` 的 `unrepresentable` 默认 `"throw"`；`schema._zod.def.type` 被直接使用。我方 contracts 新增的 4 处 `z.record` 已是双参，幸免。
2. **`toToolJsonSchema` 重写，删除公开导出 `normalizeToolJsonSchema`**；`ToolSearchInputJsonSchema` 不再强制 `required: ["query","max_results"]`（provider 可见 tools 段字节变化）。
3. **`ReadInputSchema` 从 `superRefine` 改 `preprocess`**，路径/页码语义校验改由 `validateInput` 承担。
4. **`SessionStorePort` 三处扩展**：`inspectSessionDeletion` 加 options、新增 `inspectSessionDeletions`、`messages` 加 `contentProfile: "full" | "index"`（`index` 会清空 reasoning 与 tool 正文）。
5. **`McpPort` 重写**：删 `toolListRevision`，新增**必填** `getToolSnapshot()`、`waitForServer?`、导出 `mcpConfigKey`。
6. **`ToolSearch` 交付模型重写**：新增 `readLatest?` / `waitForPending?`、`pending/failed_mcp_servers` 字段。
7. **`ask-user-question.ts` 删 `withRequiredDefaultedMultiSelect`**：`multiSelect` 不再进 required。
8. **`zcodeSessionRuntimePreferencesResultSchema` 新增 2 字段**：`totalTokensReminderEnabled`（默认 false）、`agentAlwaysBackgroundEnabled`（**默认 true**）。
9. **协议新方法/错误码/枚举**：`session/readReplyLanguage`、`plugins/workspaceTrust`、`-32033`、`workspace_hook_script_unavailable`、`pluginStoreRegion` 等。
10. **`IPlatformService` 新增可选能力**：`getPreinstalledToolsState?`、`executePreinstalledToolsCommand?`、`onPreinstalledToolsState?`、`setReplyLanguage?`、`RestartAfterCrash`。
11. **删除的共享常量**：`TID_CHAT_SUMMARY_PANEL`、`TID_V4_COMPOSER_BACKGROUND_WORK_TRIGGER`；删除组件 `ConversationBackgroundWorkTrigger.tsx`。
12. **其它端口扩展**：`ExecutionPort.resolveAdbExecutable?`、`shell display.name: "CMD" → "cmd.exe"`、`FileSystemWriteTextRequest.symlinkFreeBase?`、`STORAGE_CATEGORY_IDS += "preinstalledTools"`。

被移除的公开导出（重点）：contracts `normalizeToolJsonSchema`；core `buildCompactSummaryRequestMessages`、`buildSkillsSection`、`refreshMcpToolsIfChanged`、`filterOutputTokenContinuationEntries` 等；bootstrap `resolvePluginSecretsPath`；adapters `repairReasoningHistoryAfterSignatureRejection`。

---

## 三、本地领先差异清单（294 提交）

提交前缀：fix 106 / feat 90 / docs 48 / chore 16 / perf 9 / refactor 8 / test 5 / style 4 / merge 3 / 其它 5。

**必须存活的 13 项 fork 特性**（判定：产品能力 + 独立 spec/测试 + 上游无等价实现）：

| #   | 特性                                               | 关键文件                                                                                                                                                                                                     | 与上游冲突度                      |
| --- | -------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------- |
| 1   | 产品身份隔离（数据根/应用标识/远端注入）           | `contracts/src/path/userDataRoot.ts`、`desktop/scripts/desktop-product-identity.mjs`、`desktop/src/main/desktopDataBaseDirBootstrap.ts`                                                                      | 高（后两个 UU）                   |
| 2   | 子代理体系 S1–S4                                   | `contracts/src/interfaces/subagent.port.ts`、`contracts/src/tools/agent.ts`、`core/src/subagent/runner.ts`、`core/src/runtime/methods/subagent.ts`、`bootstrap/src/zcode-protocol/subagent-session-query.ts` | 极高（全部 UU）                   |
| 3   | 压缩控制面（安全余量阈值/轮末/局部/降档/六项配置） | `core/src/compact/policy.ts`、`core/src/runtime/methods/{compact,compact-active,microcompact}.ts`、`bootstrap/src/compaction-policy.ts`                                                                      | 极高（同函数碰撞）                |
| 4   | hooks 事件体系（两波事件 + http/mcp_tool handler） | `core/src/hooks/{runner,configured-runner,types}.ts`、`contracts/src/hooks/workspace-hook-trust.ts`、`bootstrap/src/app/workspace-hook-trust.ts`、`shared/src/workspace-hook-*`                              | 高（trust 三件 UU）               |
| 5   | 任务/自动化/会话目标（scheduleRule、goal 截止）    | `shared/src/automation-types.ts`、`services/src/session/automation*.ts`、`ui/src/settings/AutomationsSection.tsx`、`shared/src/zcode-protocol/index.ts`                                                      | 中高（`server-operations.ts` UU） |
| 6   | 用量账本（手动定价/别名/层级/峰值日）              | `services/src/usage-ledger/*`、`shared/src/usage-ledger.ts`、`ui/src/settings/usage-stats/ledger/*`                                                                                                          | 低（0 交集）                      |
| 7   | 请求策略与配额（每分钟限速/共享额度）              | `bootstrap/src/app/provider-*`、`bootstrap/src/provider-request-policy/`、`contracts/src/model/index.ts`                                                                                                     | 中（`model/index.ts` UU）         |
| 8   | 跨会话消息（三档投递/防环/跨重启）                 | `adapters/src/mailbox/index.ts`、`core/src/hooks/session-mailbox.ts`、`ui/src/v4/ConversationQueuePanel.tsx`                                                                                                 | 中（`session-mailbox.ts` UU）     |
| 9   | CUA 开源替代（open-computer-use 桥接）             | `packages/zcode-cua/*`、`node-repl-host/src/server.ts`                                                                                                                                                       | 中（server.ts UU）                |
| 10  | Gen UI 失败回传                                    | `ui/src/gen-ui/*`、`services/src/zcode-agent/zcodeAgent.ts`、`bootstrap/src/zcode-protocol/server-operations.ts`                                                                                             | 低                                |
| 11  | 辅助对话 selection side chat                       | `ui/src/lib/selectionSideChatRuntime.ts`、`SessionPane.tsx`                                                                                                                                                  | 中（3 个 UI 文件 UU）             |
| 12  | 推理回放声明（reasoning_content）                  | `adapters/src/model/{runner,transform,runner-options}.ts`、`shared/src/model-config.ts`                                                                                                                      | 高（4 件 UU）                     |
| 13  | 远端兼容门禁内容身份                               | `shared/src/source-server/compatibility.ts`、`server/build-remote.ts`、`scripts/build-commit-id.mjs`                                                                                                         | 低                                |

次级但别丢：指令文件可视化编辑（`SettingsPage.tsx`/`settingsPageHelpers.tsx` UU）、工具卡读取范围与截断徽标（`ConversationRowView.tsx` UU）。

> 关键观察：我方改动最厚的三条线（compact / subagent / hooks）正好撞上上游最重的三条线，104 个 UU 绝大多数集中于此。

---

## 四、冲突预演结果

### 4.1 content 冲突（103）

按簇分配子代理只读分析：

| 簇                                                    | 文件数        | 分析报告                    |
| ----------------------------------------------------- | ------------- | --------------------------- |
| CLI core                                              | 24            | `A-cli-core.md`             |
| CLI bootstrap / adapters / contracts / node-repl-host | 27            | `B-cli-bootstrap.md`        |
| UI + desktop                                          | 21（含 1 DU） | `C-ui-desktop.md`           |
| services / shared / 根配置 / scripts                  | 10            | `D-services-shared-root.md` |
| docs                                                  | 19            | `E-docs.md`                 |

### 4.2 特殊冲突

- **DU（1）**：见 D3。
- **隐式目录重命名（2）**：`packages/desktop/test/e2e/conversation-session/task-management/` 下两个文件与上游 `manual-review/pending/` 目录搬迁发生路径占位冲突；按上游新结构处理，保留我方同名文件内容后再判断是否合并为一份。

---

## 五、问题预处置清单

| 编号 | 问题                                           | 预处置                                                                                                                                                                                                                                                                                                           |
| ---- | ---------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| P1   | 上游删除 15 个文件（T2）                       | 跟随上游删除；逐个确认无 fork 引用（尤其 `node-repl-host/no-progress-guard`）                                                                                                                                                                                                                                    |
| P2   | 上游 100 个重命名                              | 跟随新路径；核对 `zcode-site-plugin/scripts`、`conversationSharePreflightCache` 的旧路径引用                                                                                                                                                                                                                     |
| P3   | 我方 4 个删除                                  | 前 3 个保留删除；DU 待子代理 C 证据                                                                                                                                                                                                                                                                              |
| P4   | `pnpm-lock.yaml` 冲突                          | 取上游侧后 `pnpm install` 重生成，核对 `git diff --stat`                                                                                                                                                                                                                                                         |
| P5   | 根 `package.json` 冲突                         | 依赖并集 + 保留 fork 脚本 + 补上游新脚本；版本 4.0.0                                                                                                                                                                                                                                                             |
| P6   | `architecture-policy.yaml` 冲突                | 归属三分法；不用 `baseline:update` 掩盖                                                                                                                                                                                                                                                                          |
| P7   | CLI 两套测试目录                               | 合并后确认 `vitest.setup.ts` 引用；`typecheck:cli` 走 turbo `--concurrency=2`                                                                                                                                                                                                                                    |
| P8   | desktop main/preload/renderer 不在根 typecheck | `typecheck:critical` 兜底；新增基线项逐条 review                                                                                                                                                                                                                                                                 |
| P9   | 已知红用例                                     | 收尾同口径对比，不把既有红算本轮回归                                                                                                                                                                                                                                                                             |
| P10  | 216 个静默复核面                               | 每块解完读整块 diff，重点 CLI core / desktop / ui                                                                                                                                                                                                                                                                |
| P11  | 共享工作树                                     | 全程在 `E:\ZCode-sync-400`；主工作树 `E:\ZCode` 不动                                                                                                                                                                                                                                                             |
| P12  | E2E 依赖真实环境                               | 只选择性跑我方改过的用例；全量 E2E 单独安排                                                                                                                                                                                                                                                                      |
| P13  | 子代理协作                                     | 只读分析与写操作分离；写作用域互斥、按块串行，禁止同一文件并发写                                                                                                                                                                                                                                                 |
| P14  | 测试 fake 缺能力                               | 补 fake，不为迁就测试删生产行为                                                                                                                                                                                                                                                                                  |
| P15  | 上游中文注释                                   | 视为「刻意变更」信号，照它改，不改回去                                                                                                                                                                                                                                                                           |
| P16  | 上游新能力的接线（无新包）                     | ① 预装工具链：确认是否随 v4.0.0 出厂（代码自带，但含 ~1.8GB CDN 资源与原生签名 shim）；② MCP：所有 mock/自建 `McpPort` 补必填 `getToolSnapshot()`；③ zod4：清掉 `zodToJsonSchema` 残留；④ `ExecutionPort.resolveAdbExecutable?`、`IPlatformService` 新可选方法按环境实现或降级；⑤ office 插件资产进 SEA 打包清单 |
| P17  | 1900+ 修改文件中的静默语义冲突                 | 以「契约/端口/协议」为线索做类型检查 + 定向测试，不靠肉眼全扫                                                                                                                                                                                                                                                    |

---

## 六、分块执行计划

| 块  | 范围                                                                                                                                           | 冲突数 | 验收                                                        |
| --- | ---------------------------------------------------------------------------------------------------------------------------------------------- | ------ | ----------------------------------------------------------- |
| B0  | 环境与回滚点                                                                                                                                   | —      | 已完成：备份分支 + 隔离 worktree + merge 已执行             |
| B1  | 根与工具链：`package.json`、`packages/desktop/package.json`、`pnpm-lock.yaml`、`.oxlintrc.json`、`architecture-policy.yaml`、`scripts/audit-*` | 6      | `pnpm install`、`check-workspace-freshness`                 |
| B2  | shared：`protocol.ts`、`validationAppSettings.ts`                                                                                              | 2      | shared typecheck                                            |
| B3  | CLI contracts：`hooks/workspace-hook-trust`、`interfaces/session-store.port`、`interfaces/subagent.port`、`model/index`、`tools/agent`         | 5      | contracts typecheck；改导出先 build                         |
| B4  | CLI core：24 个冲突 + 静默复核面                                                                                                               | 24     | core typecheck + 定向测试                                   |
| B5  | CLI bootstrap / adapters / node-repl-host                                                                                                      | 22     | typecheck + v4 相关测试                                     |
| B6  | services + desktop 主进程                                                                                                                      | 6      | services typecheck + `typecheck:critical`                   |
| B7  | ui：设置/侧栏/i18n/会话视图                                                                                                                    | 13     | ui typecheck + lint + T1 测试                               |
| B8  | desktop E2E 与 fixtures（含 DU、隐式目录重命名）                                                                                               | 6      | 选择性 E2E / 静态检查                                       |
| B9  | docs                                                                                                                                           | 19     | `oxfmt --check --threads=2`                                 |
| B10 | 全量静态门禁                                                                                                                                   | —      | typecheck / critical / cli / lint / oxfmt / architecture    |
| B11 | 全量 CLI 测试 + 既有红对比                                                                                                                     | —      | `apps/zcode-cli` 全量测试                                   |
| B12 | 合回 main + 部署冒烟                                                                                                                           | —      | 主工作树核对、`pnpm install`、部署 + 远程冒烟（需确认窗口） |

---

## 七、逐块执行记录

### B0 环境与回滚点（已完成）

- 备份分支：`backup/pre-merge-v4.0.0` = `55e37142`
- 隔离工作树：`E:\ZCode-sync-400`，分支 `sync/upstream-400`
- `git merge --no-ff --no-commit origin/main`：104 个未合并路径（103 UU + 1 DU），690 A / 1301 M / 99 R / 15 D

### B1 根与工具链（已完成）

| 文件                                                   | 处置                                                                                                                     |
| ------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------ |
| `package.json`                                         | devDeps 并集：`@vitest/coverage-v8` + `@zcode/shared`；上游 version 4.0.0、imports、lint、test:git-invocation 已自动合入 |
| `packages/desktop/package.json`                        | `tar 7.5.13` + 我方 `undici ^6.28.1` / `ws ^8.21.0`                                                                      |
| `pnpm-lock.yaml`                                       | root importer 一处 hunk 取并集，待 `pnpm install` 归一                                                                   |
| `.oxlintrc.json`                                       | 两处 hunk 并集；修正一次工具写入的弯引号（10 条路径），去重未做（重复 glob 仅噪声）                                      |
| `architecture-policy.yaml`                             | `tool-discovery` 追加 3 个 publicEntrypoints + 保留 `layers: { app: . }`；校验 170 模块 / 109 例外 / id 唯一             |
| `scripts/audit-conversation-session-case-coverage.mjs` | 取上游 `--json-out` 4 行                                                                                                 |

验证：`package.json`、`desktop/package.json` JSON 可解析；两份 YAML 可解析；架构策略模块与例外数符合预期。

### B2 shared 协议层（已完成）

- `protocol.ts`：压缩七项 + `replyLanguage` 并集；`memoryEnabled` JSDoc 改为「默认开启」
- `validationAppSettings.ts`：保留 ours `memoryEnabled: default(true)` + 压缩七项 + `permissionRequestAutoDenyEnabled`，删除上游重复的 `memoryEnabled: default(false)`；保留 `replyLanguage`（object 与 patch 两处）
- 校验：`memoryEnabled` 仅 2 处（object/patch），无重复键

### B6 services + desktop 主进程（已完成）

| 文件                                              | 处置                                                                                                    |
| ------------------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| `services/src/node.ts`                            | import/export 并集；保留上游删除 `resolveCredentialFilePath`、改用 `getCredentialsFilePath`             |
| `services/.../project-repository.ts`              | 删掉上游本地重复定义块（我方已抽取到 queries），保留上游 `fork-parent` 接入与 `hostMismatch` import     |
| `services/.../project-repository-queries.ts`      | 把 `hostMismatch("owner"/"project", …)` 移植进两处归属判断，保留诊断日志与错误码                        |
| `services/.../zcodeAgentService.ts`               | `agentIdleTimeoutMs` + `reportPluginTelemetryEvent` 并集                                                |
| `desktop/src/main/desktopDataBaseDirBootstrap.ts` | import 并集（身份数据根 5 符号 + `ZCODE_DATA_ROOT_SUFFIX` + `ZCODE_CREDENTIALS_FILE_ENV`）              |
| `desktop/src/main/index.ts`                       | `applyAppIcon + guardWindowNavigation`，身份函数保留仓库根 `scripts/product-identity.mjs`，消除重复导入 |

### B9 docs（已完成）

- 18 篇整篇取上游（`git checkout --theirs`），避免只解 marker 留下新旧混杂；重点：`conversation-product-protocol` 整篇替换、`mcp-async-tool-catalog-cache` 跟随上游实现文档、`mcp-stateless-node-repl` 跟随上游撤销无进展提示
- `docs/ui/conversation-selection-side-chat.md` 手工并集：保留 fork 的「历史辅助对话」入口（正文段落 + `历史入口` 表格行），SSC 用例编号因上游已占用 SSC37 改为 **SSC43**，并保留 pending 状态

### B7 ui（已完成）

- 13 个冲突全部按 C 报告合并：`SessionPane.tsx` 以「上游 status capsules + fork 能力闸门」重建，保留 `projectScopeSessionId`、双模式 fork、`suppressGoalCommands/suppressModeSwitch` 与 fork 的 guide 队列入口
- 主控复核后修正两处：① 只读形态（observe）仍渲染 `ComposerStatusRow + 目录失效原因`（能力矩阵明确 `goalPanel=true`，「展示一起关掉是信息量退化」）；② 胶囊的取消后台任务恢复到 fork 判据 `capabilities.cancelBackgroundWork && !runtimeOffline`，不额外加 `!readOnly`（否则 worktree 不可用时会连停止入口一起丢）
- 连带测试迁移：删除 `v4SessionPaneComposerContinuity.test.ts` 中两个依赖已删除面板的用例，补 `ComposerStatusRow` 的模块 mock；`v4WorkspaceStatusPanelWiring.test.ts` 去掉 `summaryPanelVariantOverride` 断言（4/4 通过）
- 既有红（与本轮无关，已在主工作树 `main` 复现）：`v4SessionPaneComposerContinuity.test.ts` 整组因缺 `TabStoreProvider` 失败（main 23/23，合并树迁移后 21/21 同根因）；`zcode.error.modelSuspiciousEmpty` 缺 zh-CN 文案

### B8 desktop E2E/fixtures（已完成）

- 两个 fixture 按上游 fixture 版本与 fork 断言取并集；`mcp-skill-workspace-root` 整份取上游 4 夹具版本
- `helpers/conversation-session.ts`：goal 投影改读 pane 根 `data-goal-status` / `data-goal-objective`，删除 `TID_CHAT_SUMMARY_PANEL` 读取
- `helpers/v4-conversation.ts`：保留 fork 的 `TID_V4_FORK` + `TID_V4_FORK_CURRENT_CONTEXT` 双符号
- DU（`conversation-session-plugin-remote-explicit-sync-workspace.test.ts`）**保持删除**：v3.18.2 台账已记录该栈随 `Remote*SyncDialog` 删除，后继为 `manual-review/pending/...remote-identity-workspace`；两侧同名 fixture 与 `e2e-remote-target-specs.json` 的引用在 main 上本就存在（合并前遗留），不在本轮扩大处理
- 同轮删除失效用例 `presentation/manual-review/pending/conversation-session-status-panel-inline-layout.test.ts`（仅 fork 新增，测的 panel 已被上游删除）

### B3 CLI contracts（已完成）

| 文件                               | 处置                                                                                                                                                             |
| ---------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `tools/agent.ts`                   | 保留 fork 单 schema（wait/model），删除上游 `AgentInputWithBackground*`；`AgentInput` 指回 `AgentInputSchema`                                                    |
| `interfaces/subagent.port.ts`      | `SubagentRunOptions`/`StartOptions` 并集 callModel\* + onChildSessionReady/inputPreemption；`SubagentLaunchRequest` 并集 wait + runInBackground/alwaysBackground |
| `interfaces/session-store.port.ts` | `messages()` 取上游 `contentProfile` 超集，保留 fork `messageWindow`                                                                                             |
| `model/index.ts`                   | observer 文档并集，`retryCooldownMs` 已在接口内                                                                                                                  |
| `hooks/workspace-hook-trust.ts`    | 保留上游 `isScriptUnavailableBlock`，事件枚举取 fork 的 `HOOK_EVENT_NAMES` 单一来源                                                                              |

### server-cli + 迁移（主控直做）

- `paths.ts`：`sharedCredentialsFile` 改由 `resolveCredentialsFilePathForDataBaseDir(dataBaseDir)` 派生（身份后缀），修掉上游手拼 `.zcode` 在自建版读到官方根的问题
- `cli.ts` / `releaseManager.ts`：采用上游 `prepareServerCredentialFile` 与 shared/server 双文件语义，删掉不再使用的旧导入
- `stageArchives.ts`：取 ours（为 Windows tar 也解析宿主 tar + `COPYFILE_DISABLE`/`--no-xattrs`）
- `migrations.ts`：上游 `0026_dwf_run_parent_session_index` → `0028`，同步 `dwf-journal-store.test.ts` 与 `docs/design/v2/session-persistence.md`
- `packages/shared/src/workspace-hook-config.ts`：`identifyWorkspaceHookScriptPath` 在 `process` 分支后显式收窄 `type === "command"`，修掉 passthrough 索引签名导致的 `command: unknown`

### B4 / B5（已完成，子代理执行）

B4 = core 24 文件（含 `runner.ts` 15 处、`tool/handlers/agent.ts` 重建）；B5 = adapters/bootstrap/node-repl-host 22 文件（含 `create-app.ts` 5 处）。裁决见 D16–D18。

B11 测试阶段抓出的三处语义问题（均在 core / adapters）：

- `background-tasks.ts` 的 `stopTracking` 丢了上游的 `tracking.resolve()`：这份追踪本身注册为常驻阻塞工作，不结算它 `runtime.close()` 会永久等待（`subagent-tool-part-identity` 两条用例挂死）。已补回。
- `runner.ts` 的 profile+`backgroundDenied` 冲突抛错排在 `alwaysBackground` 分支之前：总后台开关打开时「本次禁止后台」是调用级裁决，应落前台而非报 `BACKGROUND_UNAVAILABLE`。已把抛错移到分支之后（与上游同序），文案未改。
- `runtime/methods/subagent.ts` 子会话 `runtimeConfig` 掉了 `totalTokensReminder`：子代理 system 提示词因此缺 `<total_tokens>` 预算行，且未登记进 `SubagentChildRuntimeConfigOverrides`。已补齐字段并登记进该 Pick 联合类型。
- `adapters/src/mcp/index.ts` 的 `replayResourceSubscriptions()` 已按上游 v4 删除（见 D18 修正）。

测试阶段抓出的两处语义回归（均在 core）：

- `runner.ts` 的 `backgroundRequested` 被上游表达式替换（`wait ? false : runInBackground || profile`），把 fork 的「缺省即后台」改成缺省前台，`agent-call-model` / `agent-launch-handle` 共 4 条用例红。改回按 `alwaysBackground === false` 才启用上游表达式：字段缺席的调用方沿用 fork 默认。
- `AgentInputJsonSchema.model` 的分支关键字从 `oneOf` 变 `anyOf`：上游 v4.0.0 的 `toToolJsonSchema` 只把 union 的 `oneOf` 归一成 `anyOf`，与设计文档「union 与 nullable 统一 anyOf」一致（`tool-contracts.test.ts` 也在守这条）。按「测试期望按合并后真实输出校正」改断言，语义不变。

B11 全量 CLI 测试阶段还抓出两处测试脚手架问题（非产品行为回归）：

- fork 默认开启轮末记忆提取（`memory.enabled` 默认 true），它会在 `submitPrompt` 里多插一个提取子代理的模型请求，污染按 `requests.at(-1)` 或调用计数断言的用例。`dynamic-workflow-on-demand.test.ts` 的 Skill 结果用例、`standalone-bootstrap.test.ts` 的关闭隔离用例显式关掉记忆后恢复。
- `standalone-bootstrap.test.ts` 的临时目录清理报 EBUSY：探针证实纯上游 v4 与 sync 在 `close()` 后都短暂持有同一组 7 个 `FSEventWrap`（Windows 上 `fs.watch` 句柄异步释放，一两个 tick 归零），上游恰好首次 `rmdir` 撞上释放完成，sync 多加载插件晚约 100ms 才暴露。给该用例清理加有界重试（只吃 EBUSY、最多 5 次、每次 50ms），避免把脚手架时序误判成 fork 回归。

### B11 收尾轮（2026-11-25，工作区误操作后重建并复核）

本轮 `git checkout-index --all --force` 把未暂存的修复层冲回索引版本（合并结果本身在索引里，未丢；丢的是 B10/B11 的未暂存修复）。逐项重建后重新跑完门禁，并补齐以下裁决与适配：

- **SendMessage 找不到目标时的文案分流**：宿主提供了 `findPersistedSubagentTask`（fork D9 路径）时沿用 fork 文案 `No active local_agent task found for target X.`；只有回退到上游 metadata.json 冷恢复时才用上游文案 `No agent named 'X' is reachable…`。两份文案各有契约测试（`background-task-control` / `subagent-cold-resume`），不能统一成一句。
- **停止通知的词表**：注册表与 `originMeta.subagentResult` 仍是 `killed`；模型可见的通知正文用 `stopped` + 停止者句式（`Agent <type> task "<desc>" was stopped by you (TaskStop)/the user/the system.`）。`background-task-control` 的 3 条断言停在更早的 `killed` / `was stopped by ZCode` 文案上，属 main 上即存在的陈旧断言（main 的 `completion-notification.ts` 与本树逐字节相同），按真实输出校正；协议侧断言未动。
- **上游新用例按 fork 语义校正**（均为上游 v4 新增、main 上没有的文件）：`subagent-tool-part-identity` 的 `run_in_background` 后台派发用例由 D16 修订后的兼容 schema 支撑；`subagent-background-bash-text` 取 agentId 的匹配从「(use SendMessage」改为「agentId: X (」前缀（fork 的 hand-back 括号内先写 internal ID 提示）；`subagent-send-now-background` 的失败文案断言改为 fork 的 `failed. <error>` summary；`session-database-identity-migration` 的账本行数 28→29（本 fork 的 identity 顺延成 0026，Agent 清单共 28 条 + Source 的 0024）。
- **阈值与 schema 关键字**：`runtime-output-token-continuation-compact` 的 microcompact 阈值 3.5k→5k（两侧系统提示词并存后 Continue 请求约 7k，3.5k 会提前在第 2 个请求触发清理）；`agent-call-model` 的 `model` 分支断言 `oneOf`→`anyOf`（D18 已记录）。
- **门禁调用方式**：`apps/zcode-cli` 的根级 `vitest run` 不是受支持的入口（`test/` 下的 node:test 文件被收集成 0 用例、且若干用例依赖「cwd = 单个包目录」），全量以 `pnpm test`（node:test + `turbo run test`）为准；`turbo run typecheck` 默认并发会在 `contracts`/`telemetry` 上 OOM(134)，用 `--concurrency=1 --force`。

### B10 门禁（已完成，主控直做）

- CLI lint 2 error：两个 fork 新增块把文件推过 800（`skipBlankLines/skipComments` 后的计数 813 / 809）。按既有做法抽模块，不登记豁免：`session-history-hydrator.ts` → `interrupted-tool-result.ts`（含 `INTERRUPTED_TOOL_RESULT` 常量与 Agent 派发文案），`message-history.ts` → `first-user-prompt.ts`；`runtime/deps.ts` 桶改从新模块再导出。复跑 CLI lint 0 error。
- `oxfmt --check`：合并树 40 个文件不合格，main 基线只有 1 个（`packages/shared/spec/session-subagent-model-overrides.md`，fork 自建文件）。上游快照带来的文件按本仓格式器重排 40 个后全绿；main 那 1 个属既有红，本次顺带修好。
- `architecture:check`：唯一违规 `apps/zcode-cli/packages/bootstrap/src/cli-session-control/module.ts` 827 行 > 800。main 同文件同数字、基线为空 ⇒ 既有红，与本轮无关，按「不顺手改无关文件」留排期（拆分点：`scopeKey`/`digest`/分页三件套为纯函数）。

## 八、门禁结果表

| 门禁                       | 命令                                            | 结果                                                                    |
| -------------------------- | ----------------------------------------------- | ----------------------------------------------------------------------- |
| 冲突清零                   | `git diff --diff-filter=U` / 标记扫描           | 0 未合并路径 / 0 冲突标记                                               |
| 类型检查（根 workspace）   | `pnpm typecheck`                                | 通过（exit 0）                                                          |
| 类型检查（Agent CLI）      | `turbo run typecheck --concurrency=1 --force`   | 通过（35 包；默认并发在 contracts/telemetry 上 OOM 134）                |
| 致命类型错误               | `pnpm typecheck:critical`                       | 通过（基线 2 条已陈旧，无新增）                                         |
| Lint（根）                 | `pnpm lint`                                     | 0 error / 568 warning（与 main 同量）                                   |
| Lint（CLI 独立 workspace） | `cd apps/zcode-cli && pnpm lint`                | 0 error / 上游原样 warning                                              |
| 格式                       | `npx oxfmt --check --threads=2`                 | 全绿（10489 文件；误操作后重排 39 个）                                  |
| 架构                       | `pnpm architecture:check`                       | 1 项既有红（main 同文件 826 行，判定 827）                              |
| CLI node:test              | `node --import tsx --test packages/core/test/*` | 7 条既有红（子会话 6 + 看门狗 1，main 同构）                            |
| CLI 各包 vitest            | `turbo run test --concurrency=2 --force`        | 22 包通过；`zcode-site-plugin` 3 条 Windows 环境红（main 同构，见遗留） |

## 九、遗留与平行轨道

### 本轮必须做完

无。合并、门禁、台账、提交（不合回 main、不部署）在本轮收口。

### 排期轨道（工程，与合并无关）

1. `apps/zcode-cli/packages/bootstrap/src/cli-session-control/module.ts` 827 行 > 800：等 main 上的既有架构红，拆分点是把 `scopeKey` / `digest` / `pageOffset` / `page` 与分页常量挪到同目录 `paging.ts`。
2. `subagent-child-session.test.ts` 6 条既有红：`this.getSubagentModelSelectionOverride is not a function`，测试替身没跟上 runtime 接口（main 源码已调用、main 测试同样无桩）。
3. `subagent-background-watchdog.test.ts`「前台转后台（autoBackground）后看门狗仍活着」既有红（main 同文件同用例）。
4. UI `packages/ui/test/v4SessionPaneComposerContinuity.test.ts` 整组红：缺 `TabStoreProvider`（main 23/23 同因）；`zh-CN` 缺 `zcode.error.modelSuspiciousEmpty` 文案键。
5. `zcode-site-plugin` 的 `stage.test.mjs` 在 Windows 必红：`tar` 列表按 `\n` 切分留下 `\r`、中文文件名被本地 zip/tar 转码、`symlink` 报 EPERM；另外 `test/zcode-site.test.mjs` 会触发 Node 原生断言崩溃。main 上同文件同写法，属平台限制，需在 Linux/CI 或开启开发者模式后复核。
6. 已收敛：`pnpm-lock.yaml` 经根目录 `pnpm install --frozen-lockfile --offline` 验证一致；`pnpm typecheck:cli` 在完整安装 + 串行 `--force` 下通过（隔离工作树需先 `pnpm install` 与 CLI `build`）。

### 上游待办 / 需要窗口

1. 部署冒烟：WSL server（`pnpm deploy:wsl-server`）与 SSH 云机仍需单独推包；属外部影响，等用户窗口，不用 `--force`。
2. 合回 `main` 本身是本地提交（任务完成后一次性 rebase/合并），推送与部署不动。
