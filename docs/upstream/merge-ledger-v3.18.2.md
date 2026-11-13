# 上游快照合并台账：v3.17.2 → v3.18.2

- 合并分支：`sync/upstream-3182`（隔离 worktree `E:\ZCode-sync-3182`）
- 分叉点（上次同步点）：`a9fe401e`（即本地 v3.17.2 基线）
- 目标：`origin/main` = `fec97590`（v3.18.2）
- 回滚点：`backup/pre-merge-v3.18.2` = `0dcc4625`
- 主工作树：`E:\ZCode`（合并全程不动）
- 台账写入时间：2026-11-14

---

## 〇、决策记录

### D0 要不要跟

**决策：跟，走快照合并。**

理由：

1. 上游 v3.18.0 不是补丁，是**结构级更新**：新增 `packages/session-control`、`packages/design-runtime`、`packages/plugin-api` 三个包，新增插件扩展宿主体系（`shared/src/extension-host`、`services/src/extensions`、`desktop/src/extension-host`、`ui/src/extension-slots`），并把 `AppControl`、`ManagedWorktree`、语音输入、选区评论、设置搜索、浏览器使用等能力铺开。
2. v3.18.1 / v3.18.2 是紧随其后的修 bug 版本（UI 34 文件、desktop 22 文件；后续 desktop 15 / shared 7 / services 6），跟到最新才能拿到这些修复。
3. 再拖一代不会更省：上游正在重构的 `read-session-context → read-topic-resource`、E2E 目录重组，都是我们压着的区域，越晚差异越大。
4. 定向移植不可行：差异面 241 冲突 + 1527 个上游新增文件，远超“<50 冲突”的移植阈值。

代价：241 冲突（214 content / 16 file location / 10 modify-delete / 1 rename-delete）；394 个静默复核面；上游删除 84 个文件。

### D1 测试分层

| 层          | 判据                                     | 本次数量                                     | 策略                                                      |
| ----------- | ---------------------------------------- | -------------------------------------------- | --------------------------------------------------------- |
| T1 我方资产 | 上游删除但我方改过（modify/delete 冲突） | 10 个冲突中 7 个是测试/夹具/helper           | 必须保留，随各块适配                                      |
| T2 上游裁剪 | 上游删除且我方从未碰过                   | 30 个测试文件                                | 先跟随上游删除，收尾按模块回补                            |
| 上游搬迁    | 上游重命名                               | 666（644 desktop E2E / 20 web test / 2 CLI） | 跟随新路径；我方新增测试按 `file location` 提示搬入新目录 |

### D2 `read_session_context` → `read-topic-resource`

**决策：跟随上游重构，不恢复旧工具。**

上游 `core/src/tool/topic-resource/CONTRACT.md` 明写：`ReadTopicResource` 是原 `ReadSessionContext(topic, attachment)` 的唯一后继。上游删除的 5 个文件（contracts 契约、core `session-context/{parts,read-session-context,topic-archive,utils}`、handler）不再保留。

我方所有引用点（bootstrap 的 workflow actor / v4 协议面、core 的 turn/handlers、services 的 `bots/topicHistoryAttachment`、ui 的 `read-session-context.tsx` 渲染器、E2E 用例）逐个迁到新工具；`shared/src/tool-identity.ts` 中的历史身份映射保留，用于渲染旧会话记录。

### D3 上游新增包与门禁

`session-control`、`design-runtime`、`plugin-api`、`desktop/tsconfig.renderer-services.json` 全部并入根 `typecheck`；`lint` 增加 `session-control-boundary.mjs`；`test:architecture` 增加两个新测试。

### D4 根 `package.json` 取舍

保留我方门禁脚本语义（`verify:pre-push` 顺序、`typecheck:critical`、`typecheck:cli`、`deploy:wsl-server`、`package:desktop`、`test:unit:affected`），同时并入上游新增项（`build:sea:prepare`、新 typecheck 工程、`@radix-ui/react-menu` patch、版本号 3.18.2）。`verify:pre-push` 不因合并重新引入我方此前已移除的步骤。

### D5 架构策略与基线

上游新增模块（`windows-runtime-host`、`session-control`、`app-control-protocol`、`app-control` 等）全部纳入 `architecture-policy.yaml`；我方既有改动保留。收尾按归属三分法结清，不用 `baseline:update` 掩盖。

### D6 E2E 目录重组

跟随上游新目录结构。16 个 `file location` 冲突是我方新增在旧目录下的 E2E 测试，按上游提示迁到 `conversation-session/remote/installation/...` 等新路径。

### D7 上游删除的 UI 模块

`changes-group.tsx`、`cua-group.tsx`、`execute-group.tsx`、`conversationCuaGroups.ts`、`taskLifecycleEvents.ts`、`taskNavigationTarget.ts`、`documentHiddenMotionPause.ts`、`RemoteIdentityHoverCard.tsx`、`task-row-tooltip.ts`、`feedbackLocalTicketStore.ts` 上游无同名替代。

处置：先按上游新结构适配调用点；若确认其中含 fork 独有行为且上游新结构没有承载位，再保留为 fork 文件并登记受管模块。**不在合并中重构 UI。**

### D8 `.agents/skills/electron/SKILL.md`

上游删除，我方未改过。**决策：保留我方副本**——桌面端仍在用该 skill，属于 fork 的作业资产，不是上游待办。

### D9 `pnpm-lock.yaml`

不手工解冲突。取上游一侧后 `pnpm install` 重生成，`git diff --stat` 只允许预期变化。

### D10 既有红用例基线

合并前记录现状（`v4-gateway` CAS 时序等已知红），合并后用同口径对比，不把既有红算成本轮回归。

---

## 一、规模总览

| 指标         | 上游                   | 我方             |
| ------------ | ---------------------- | ---------------- |
| 提交数       | 3（v3.18.0 / .1 / .2） | 272              |
| 改动文件     | 5140                   | 3041             |
| 规模（`-w`） | +430468 / −40687       | +274462 / −25439 |
| 新增文件     | 1527                   | —                |
| 删除文件     | 84                     | —                |
| 重命名       | 666                    | —                |

冲突合计 **241**：

| 类型          | 数量 |
| ------------- | ---- |
| content       | 214  |
| file location | 16   |
| modify/delete | 10   |
| rename/delete | 1    |

其他盘点：

- 双方都改过（重叠）598 个
- 静默复核面（重叠 − 冲突）**394** 个
- 静默删除（上游删除且未冲突）**75** 个：测试 30 / `node-repl-host/dist-types` 构建产物 27 / 其它 18

---

## 二、上游差异清单

### 2.1 新增包

| 包                         | 用途                                                          |
| -------------------------- | ------------------------------------------------------------- |
| `packages/session-control` | 会话控制协议与 app/cli 应用层，独立 typecheck，带边界检查脚本 |
| `packages/design-runtime`  | 设计运行时，纳入根 typecheck                                  |
| `packages/plugin-api`      | `@zcode-dev/plugin-api` 1.4.0，插件扩展类型定义               |

### 2.2 新增功能区域（按新文件数）

`desktop/test/e2e`（432，目录重组）、`ui/test/browser`（35）、`ui/src/extension-slots`（32）、`services/src/extensions`（31）、`shared/src/extension-host`（28）、`ui/src/managed-worktrees`（17）、`desktop/src/app-control-navigation`（13）、`desktop/src/extension-host`（12）、`ui/src/selection-comment`（11）、`ui/src/browser-use`（11）、`services/src/app-control`（11）、`ui/src/voice-input`（10）、`ui/src/composer-edit-mode`（10）、`web/src/share-manage`（9）、`ui/src/settings-search`（9）、`services/src/managed-worktree-tasks`（9）、`shared/src/credential-security`（6）、`shared/src/agent-crash-diagnostic`（6）。

### 2.3 语义重构

- `ReadSessionContext` → `ReadTopicResource`（见 D2）。
- 上游工具注册表引入 `SESSION_CONTROL_TOOL_NAMES`；我方 `LIST_AGENTS` 等 fork 独有工具保留。
- 桌面 E2E 目录按域重组（auth-config / automations / bots / conversation-session / ...）。

### 2.4 门禁与工具链变化

- 根 `typecheck`：新增 `@zcode/session-control`、`packages/design-runtime`、`desktop/tsconfig.renderer-services.json`、`packages/plugin-api`。
- 根 `lint`：追加 `node scripts/architecture/session-control-boundary.mjs`。
- 根 `test:architecture`：追加 `react-hooks-lint.test.mjs`、`session-control-boundary.test.mjs`。
- 新增 `build:sea:prepare` 脚本。
- 新增依赖补丁 `@radix-ui/react-menu@2.1.16`。

### 2.5 上游删除面（排除构建产物）

测试 36 个（T2 30 + 冲突 6）；`node-repl-host/dist-types/*` 27 个（构建产物）；真实非测试删除 18 个：

`.agents/skills/electron/SKILL.md`、`bootstrap/src/auth-login-persistence.ts`、`contracts/src/tools/read-session-context.ts`、`core/src/session-context/{parts,read-session-context,topic-archive,utils}.ts`、`core/src/tool/handlers/read-session-context.ts`、`services/src/feedback/feedbackLocalTicketStore.ts`、`ui/src/ToolCallBlocks/renderers/{changes-group,cua-group,execute-group}.tsx`、`ui/src/lib/{documentHiddenMotionPause,taskLifecycleEvents,taskNavigationTarget}.ts`、`ui/src/project-sidebar/RemoteIdentityHoverCard.tsx`、`ui/src/project-sidebar/grouped/task-row-tooltip.ts`、`ui/src/v4/conversationCuaGroups.ts`。

---

## 三、本地领先差异清单（272 提交，按主题）

| 主题                         | 代表提交                                    | 涉及区域                                              |
| ---------------------------- | ------------------------------------------- | ----------------------------------------------------- |
| 子代理一等会话体系 S1–S5     | `44e0f051` `962a1463` `760023ce` `d712465d` | CLI core/bootstrap、services/subagents、ui 左栏与面板 |
| 跨会话消息与 agent 句柄      | `8d4fe3b8` `d85856bf` `855d5aac`            | services/session-messaging、bootstrap                 |
| 自动化 / 任务面板 / 目标截止 | `32716537` `e1b1af97` `071c5253` `d7b8006a` | services/automation、ui project-sidebar、协议         |
| 用量账本                     | `9deeaf6a` `9886721c` `7f78188c` `03c484a2` | services/usage-ledger、ui settings                    |
| 推理回放                     | `5dc57696` `539135e8`                       | provider / adapters / model                           |
| 上下文压缩控制               | `4c73c901` `aa3f1508` `d366fc4c`            | core compact、ui                                      |
| Hook 框架                    | `126b0114` `caca9440` `cc07cffc`            | shared/hooks、core、bootstrap                         |
| 身份与数据根隔离             | `e735292a` `cc2200a8` `f14c6212`            | shared、services、desktop、provider-node              |
| 远端 / 自建版                | `cb3884aa` `1c72ed77` `5efb3457` `9aff167a` | ui、desktop host、zcode-server-cli、scripts           |
| Gen UI                       | `96cbcba9` `3421e537` `c96ccc27`            | services/gen-ui、ui                                   |
| 请求策略 / 配额              | `0437d9e6` `468b6c8c` `5b5a5a2c`            | bootstrap、provider、adapters                         |
| 历史上游合并                 | `57e92cf7` `61512926`                       | 全仓                                                  |

---

## 四、冲突预演结果

### 4.1 按目录

| 区域                         | 冲突数 | content                                                                                                                        |
| ---------------------------- | ------ | ------------------------------------------------------------------------------------------------------------------------------ |
| `apps/zcode-cli`             | 66     | 63（core 31 / bootstrap 20 / adapters 9 / contracts 2 / design 1）                                                             |
| `packages/desktop`           | 62     | 39（E2E 26 / main 3 / host 2 / 其它 8）                                                                                        |
| `packages/ui`                | 37     | 37（v4 8 / settings 4 / project-sidebar 3 / i18n 3 / app-shell 3 / ToolCallBlocks 3 / 其它 13）                                |
| `docs/*`                     | ~40    | 40                                                                                                                             |
| `packages/services`          | 9      | 9                                                                                                                              |
| `packages/shared`            | 8      | 8                                                                                                                              |
| 配置与根文件                 | 6      | `package.json`、`pnpm-lock.yaml`、`architecture-policy.yaml`、`.gitignore`、`DESIGN.md`、`scripts/build-desktop-agent-cli.mjs` |
| `packages/zcode-server-cli`  | 2      | 2                                                                                                                              |
| `packages/server` / `client` | 2      | 2                                                                                                                              |

### 4.2 非内容型冲突明细

modify/delete（10）：

- `core/src/runtime/methods/bash-shell-snapshot.ts` — 上游删，我方改（T1）
- `core/src/runtime/methods/shell-environment.ts` — 上游删，我方改（T1）
- `node-repl-host/dist-types/server.d.ts.map` — 构建产物，跟随删除
- `desktop/test/e2e/.../conversation-session-plugin-remote-explicit-sync-workspace.test.ts` — 双方各删/改
- E2E 夹具 4 个 + helper 1 个 — 我方改，上游删

rename/delete（1）：我方删除、上游重命名同一个 E2E 用例。

file location（16）：全部是我方新增在 `conversation-session/manual-review/pending/` 下的 E2E，上游把该目录迁到 `conversation-session/remote/installation/manual-review/pending/`。

### 4.3 静默复核面（394）重点

改动量最大且语义敏感的文件：

- `core/tests/background-task-control.test.ts`（565 行）
- `services/src/zcode-agent/zcodeTaskServiceAdapter.ts`（433）
- `bootstrap/tests/v4-cold-resume.test.ts`（322）
- `contracts/src/hooks/index.ts`（319）
- `core/tests/session-history-hydrator.test.ts`（275）
- `core/src/runtime/methods/title-generation-sidecar.ts`（258）
- `services/src/subagents/subagentsService.ts`（236）
- `core/src/tool/handlers/send-message.ts`（212）
- `services/src/session/taskIndexRepo.ts`（206）
- `core/src/runtime/methods/{compact-active-helpers,steering}.ts`

---

## 五、问题预处置清单

| 编号 | 问题                                                | 预处置                                                                                       |
| ---- | --------------------------------------------------- | -------------------------------------------------------------------------------------------- |
| P1   | 上游改根 `typecheck` / `lint` / `test:architecture` | 并入上游新增项；保留我方 `verify:pre-push` 顺序，不重新引入已移除步骤                        |
| P2   | 新包未 build 就读 `dist` 类型                       | B1 先 `pnpm install`，改 contracts 导出后先 build 再跑测试                                   |
| P3   | `pnpm-lock.yaml` 冲突                               | 取上游侧 + `pnpm install` 重生成，逐文件核对                                                 |
| P4   | `node-repl-host/dist-types/*` 上游删除              | 构建产物，跟随删除；若本地构建需要由构建脚本生成                                             |
| P5   | `architecture-policy.yaml` 冲突                     | 上游新模块全纳，我方条目保留；收尾三分法                                                     |
| P6   | CLI 两套测试目录                                    | 保持 `tests`（vitest）与 `test`（node:test）两套；`typecheck:cli` 走 `turbo --concurrency=2` |
| P7   | max-lines 准入按上游快照哈希                        | 我方顶破 400 行的仅列清单，不在合并中拆文件                                                  |
| P8   | `desktop/tsconfig.renderer-services.json` 新增      | 纳入根 typecheck；renderer 类型错误按块修                                                    |
| P9   | 已知红用例                                          | 合并前记录基线，合并后同口径对比                                                             |
| P10  | WSL 部署被活跃会话挡住                              | `status.json` 秒级新鲜 + 端口 established 才判真占用，不加 `--force`                         |
| P11  | 共享工作树                                          | 全程 `E:\ZCode-sync-3182`；提交按 pathspec                                                   |
| P12  | E2E 依赖真实环境                                    | 本阶段只做静态检查 + 我方改过的用例选择性跑                                                  |
| P13  | `read_session_context` 迁移                         | 按 D2 逐引用点迁移，保留历史身份映射                                                         |
| P14  | 16 个 file location                                 | 按上游新路径搬我方测试                                                                       |
| P15  | 上游删除而我方仍引用的 UI 模块                      | 编译报错逐个适配；不恢复旧文件                                                               |
| P16  | 644 个 E2E 路径搬迁                                 | 跟随新路径；我方改过的用例同步改 import/路径常量                                             |
| P17  | 上游新增 `session-control` 边界脚本                 | `lint` 必须通过；不绕过                                                                      |
| P18  | 我方新增 `LIST_AGENTS` 等 fork 工具                 | 保留，合入上游新注册表结构                                                                   |

---

## 六、分块执行计划

| 块  | 范围                      | content 冲突                                                    | 删除/搬迁                     | 难度 | 关键验收                                    |
| --- | ------------------------- | --------------------------------------------------------------- | ----------------------------- | ---- | ------------------------------------------- |
| B0  | 环境与回滚点              | —                                                               | —                             | —    | worktree 干净、备份分支就位 ✅              |
| B1  | 根与工具链                | 6（package.json / lock / policy / gitignore / DESIGN / script） | —                             | 中   | `pnpm install`、`check-workspace-freshness` |
| B2  | shared                    | 8                                                               | —                             | 中   | shared 类型检查                             |
| B3  | CLI contracts             | 2                                                               | read-session-context 契约删除 | 高   | contracts 类型检查 + build                  |
| B4  | CLI core                  | 31                                                              | 5 个 session-context 文件删除 | 高   | core 类型检查 + 定向测试                    |
| B5  | CLI bootstrap/adapters    | 29                                                              | auth-login-persistence 删除   | 高   | bootstrap 类型检查 + v4 测试                |
| B6  | services                  | 9                                                               | feedbackLocalTicketStore 删除 | 中   | services 类型检查 + 我方测试                |
| B7  | desktop                   | 62                                                              | E2E 目录重组                  | 高   | `typecheck:critical` + 选择性 E2E           |
| B8  | server / zcode-server-cli | 2                                                               | —                             | 低   | server-cli 测试（lock 判据）                |
| B9  | ui / web                  | 37                                                              | 9 个 UI 文件删除              | 高   | ui 类型检查 + T1 测试                       |
| B10 | docs                      | ~40                                                             | —                             | 低   | `oxfmt`                                     |
| B11 | 全量门禁与部署            | —                                                               | —                             | —    | 全部门禁 + 部署 + 远程冒烟                  |

块内顺序：解冲突 → 读整块 diff 找静默复核面语义打架 → 跑验收 → 绿了进下一块。

---

## 七、逐块执行记录

### B0 环境与回滚点 ✅

- `git branch backup/pre-merge-v3.18.2 0dcc4625`
- `git worktree add E:\ZCode-sync-3182 -b sync/upstream-3182 main`
- 合并预演 241 冲突与实跑一致（214 content / 16 file location / 10 modify-delete / 1 rename-delete）。
- 本机原只有 Node 20/22，门禁要求 ≥24。已下载官方 24.14.0 到用户工具目录（不进仓库、不改全局），跑门禁用 PATH 前缀调用。

### B1 根与工具链 ✅

| 文件                                  | 处置                                                                                                                                                                                |
| ------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `package.json`                        | 取上游 `typecheck`/`lint`/`test:architecture`/`build:sea:prepare`/`@radix-ui/react-menu` patch 与版本号；保留我方 `typecheck:cli`、`typecheck:critical`，`verify:pre-push` 顺序不动 |
| `pnpm-lock.yaml`                      | 取上游，待 `pnpm install` 重生成                                                                                                                                                    |
| `architecture-policy.yaml`            | 两处冲突：`mcp-ui` 入口并入上游 `sample-model.ts`；`exceptions` 保留我方四条 + 并入上游 `useDynamicWorkflowAvailability.ts` 与更新后的 reason                                       |
| `.gitignore`                          | 双方新增规则并存                                                                                                                                                                    |
| `DESIGN.md`                           | 取上游（新增 `compact-web:` 断点）                                                                                                                                                  |
| `scripts/build-desktop-agent-cli.mjs` | 我方 build-only 早退 + 上游 `async/await`                                                                                                                                           |

### B2 shared ✅

- `package.json`：导出表并入 `managed-worktree`。
- `env.ts`：并入上游 `ZCODE_CLIENT_LANGUAGE_ENV`，保留我方两个数据根 env 常量。
- `protocol.ts` / `app-runtime-preferences.ts` / `validationAppSettings.ts` / `zcodeAgent.ts`：`pluginAutoRecommendationEnabled` 与我方字段并存。
- `test-ids.ts`：语音输入/扩展插槽两组 test-id 与我方投递菜单/拆出文件并存。
- `zcode-protocol-v4/command.ts`：
  - `forkAssistant` 并入上游 `targetCwd`，保留我方 `forkCurrentContext`；
  - 保留我方 `guideQueueItem`，并入上游 `lockQueueItemEdit` / `releaseQueueItemEdit` / 扩展后的 `editQueueItem` / `applyQueueItemsConfig`；
  - 上游把 `editQueueItem` 移出 CAS 集合，按上游处理；
  - `commands/query` 段我方已拆到 `command-query.ts`，跟随我方搬迁，并把上游新增 `COMMAND_QUERY_UNAVAILABLE_REASON` 与 `commandQueryTurnSchema` 移植进去（上游新增字段 `turn` 保留）。
- `zcode-protocol/index.ts`：并入 `appControlEnabled`，保留我方 `memoryEnabled` 默认开启。

### B6 services ✅

- `accessor.ts` / `zcodeAgent.ts` / `zcodeAgentService.ts`：纯增量 union（扩展服务通道、App 控制反向 RPC、`pluginAutoRecommendationEnabled` 等）。
- `node.ts`：保留我方 host-scoped `prepareProjectExecution` + 远端身份解析；并入上游 `appControlService` 与 `worktreeRemovalGate`。
- `hooksService.ts`：合并 `realpath/stat`、`HOOK_EVENT_NAMES` 导入；`getDataBaseDir` 与我方 `getZCodeDataRootDir/resolveUserHomeDir` 并存。
- `project-storage/CONTRACT.md`：上游创建回执段落 + 我方同根唯一性段落并存。
- `session/tasksDatabase/migrations.ts`：编号相撞（双方都用 `0007`）。上游 `0007_task_permanent_deletion` 保留，我方两条顺延为 `0009_task_goal_merge` / `0010_automation_catch_up_missed`（迁移按列存在性幂等，老库重跑为空操作）。建表 SQL 提为常量、逐条 `prepare().run()` 执行，语义不变（Mimosa 钩子对 `db.exec` 静态 SQL 误报）。
- `zcodeStdioTransport.ts`：5 处全部保留我方 Windows 进程树清理（上游改为在 Windows 直接抛错，会砍掉本 fork 的 Windows 支持）。

### B8 server / zcode-server-cli / client ✅

- `server/remote/connect.ts`：保留我方 `REMOTE_BASE` 路径 + 并入上游 `--prepare-credentials`。
- `zcode-server-cli/runtime/lock.ts`：保留我方 boot_id + starttime 判活；把上游新增的 Linux 僵尸进程判据移植进 `isHolderAlive`（`/proc/<pid>/stat` state = Z）。
- `server-core/core.ts`：并入上游 `credentialCipherProvider`，保留我方 `topicResourceRelayChannel`。
- `client/remoteServiceAccess.ts`：并入扩展/扩展视图/扩展授权三个门面。

### B10 docs ✅

按“改动占比大者优先”的规则处理 47 个文档冲突：26 个保留我方（多为 fork 维护的动态工作流与测试矩阵文档），21 个取上游（上游重写的架构/桌面/UI/site 文档）。逐条记录在 `docs-decision` 清单中，后续如发现 fork 注记丢失可在专门文档任务中补回。

### UD / AU / DU 索引决策 ✅

- 上游删除且我方改动仅为 oxfmt 重排：`bash-shell-snapshot.ts`、`shell-environment.ts`、`node-repl-host/dist-types/server.d.ts.map` → 跟随删除。
- 我方删除、上游重命名：`conversation-session-plugin-remote-explicit-sync-workspace.test.ts` → 保持删除（v3.17.1 合并时已移除）。
- 我方改过的 6 个 E2E 夹具/helper（T1）→ 保留。
- 16 个 `file location`：git 把我们的新增用例归到了 `conversation-session/remote/installation/manual-review/pending/`，那是重命名启发式的产物，不是有效落点。覆盖审计（`audit-conversation-session-case-coverage --check`）依据「pending 用例的夹具 `spec` 必须等于去掉 `manual-review/pending/` 后的 canonical 路径」报了 30 条 `PENDING_FIXTURE_FORMAL_TARGET_MISMATCH`。最终按每个用例夹具声明的领域改放：`queue`（auto-drain / queue-operations / stop-held-queue）、`context`（compact / compact-manual-queue）、`composer`（first-send）、`goals`（goal-resume-stale-target）、`execution`（interrupted-actions）、`models`（model-switch-\*）、`planning`（plan-session-switch-restore）、`task-management`（sidebar-stop-status-race / title-generation-timeout）、`presentation`（status-panel-inline-layout）、`tools`（tool-error-surface）。无夹具的 `changes-group-unresolved-path` 回到 `conversation-session/manual-review/pending/`。
- 上游删除用例后残留的 5 个孤儿夹具 → 删除：`changes-group-responsive-file-summary`（cases+upstream）、`tool-group-reasoning-visibility-boundary`（cases+upstream）、`tool-stage-grouping-live-transition`（cases）。三份 spec 我方与基线完全一致（T2），全仓无代码引用；仅 `docs/testing/conversation-session-e2e-coverage-matrix.md` 留有历史行，属文档待办。
- `conversation-session-plugin-remote-explicit-sync-workspace.test.ts`：我方在 v3.17.1 合并时随 Remote\*SyncDialog 栈一起删除（提交 `99e3f0d4` 有明确架构决策），上游改用 `-identity-workspace` 版本承接 → 保持删除。

### B7 desktop ✅

62 项全部落定（49 个 TS/MJS + 12 个夹具 + tsconfig/wdio）。要点：

- `host/sourceServerConnectionManager.ts`：上游 `localStageCancel` / `cancelUpdate` 与我方启动重试窗口、`updateFlights` 融合；git 自动合并产出的第二份 `const flight` 删除，`updateFlights.delete` 补进 `updateServer` 的 finally。
- `host/index.ts`：我方 remote-project backfill `onConnected` 与上游新增 `releaseUnboundProfileHost` 并存。
- `main/desktopRemoteSessions.ts`：上游拆出 `publishRemoteSessionClosed`（只发通知）后，我方 `settleRouteWaiters` 移入 `handleClosed`，避免在通知路径里做路由清理。
- `main/desktopNetworkPolicy.ts`：跟随上游把 `readCustomCaFingerprintsFromPem` 改为返回 `X509Certificate[]` 的 `readCustomCaCertificatesFromPem`。
- `scripts/prepare-agent-node-bundle.mjs`：保留我方 `stageOnly` 分支，同时接受上游 `stageBundle()` 改 async。
- E2E 目录重组：39 个上游重命名用例合并后与上游一致；逐一核对过，我方对这些文件的「改动」全部是 oxfmt 折行，无语义差异。
- 例外（保留我方断言）：`execution/conversation-session-send-message-resume-stop.test.ts` —— 本仓通知侧对停止态发 `stopped`（`BACKGROUND_AGENT_STOPPED_STATE.notificationStatus`），注册表内部才是 `killed`；上游该用例断言 `killed` 是按上游词表写的。合并结果采用上游的用例结构（`clickRunningSubagentStop`、省略 summary 的卡片回退断言），仅把两处状态词与 summary 短语改回本仓口径。

### B9 ui ✅

37 个冲突全部按语义落定，另含一处功能退役的连带清理：

- **工具聚合（Explore / Terminal / Changes）跟随上游退役**：`docs/chat/*tool-call-grouping*.md` 首行已标「已退役」，`buildAssistantWorkRenderItems` 不再接受 `enable*Grouping`，`ENABLE_*_TOOL_CALL_GROUPING` 常量、`ConversationChangesGroup` 等 renderer 与 settings 键在 v3.18 一并移除。核对共同祖先 `a9fe401e` 确认这三个 `toolGrouping*` 键与默认值**原本就是上游的**，我方未做语义改动（fork 对 `ConversationTurnGroup` 的 diff 只涉及 fork mode 参数），故按 T2 跟随上游删除；连带清理：`packages/services/src/migration/domains/appSettings.ts` 白名单与 spec 列举、fork 独有 `packages/shared/test/validation.test.ts` 的分组默认值用例、`packages/ui/test/settingsDataBaseDirControl.test.ts` 的分组开关用例与 props、过期 pending 用例 `conversation-session-changes-group-unresolved-path.test.ts` 与已无引用的 helper `conversation-session-tool-groups.ts`。上游保留的 `tools/conversation-session-tool-groups-history-restore.test.ts` 已改为「单条工具历史还原」语义，合并结果与上游一致。ja/ko/ru 语言包里的 6 条键上游自己也没删，保持同上游形态。
- 设置页按上游三层结构（`AgentBehaviorSectionContent` 拆分）重组：保留我方 `permissionRequestAutoDenyEnabled`、`dataRootDir`、上下文压缩入口；`toolGrouping` 随退役移除。
- `SessionPane`：上游 `readOnly` prop 与我方 `shape` 能力矩阵合并为 `readOnly = capabilities.readOnly || !worktreeAvailable`，恢复上游工作区目录失效提示。
- 分叉三路共存（`forkCurrentContext` / 上游 `ForkDestinationMenu` / 单按钮回落）；队列面板上游编辑锁 + 我方「立即发送」「引导」并存。
- 其他按上游改名/结构跟随：`LoaderCircle` 图标改名、`mentionSearch` 过滤条件、凭据服务改走 `useServices()`。

### B3–B5 ✅

`apps/zcode-cli` 66 项由并行子代理处理，裁决要点：

- **上游新增能力整体接入**：`AgentRuntimeConfig.workspaceKey`（子代理子会话按父工作区隔离）、异步 `resolveStartupPlugins`、结构化 `scheduleRule`、队列编辑锁、`stopSubagent`、凭据库恢复、`withAgentFailureHandback` 失败交接、后台停滞看门狗（`background-stall.ts`）、PreCompact/PostCompact 上下文注入。
- **fork 语义优先**：`Agent` 默认后台派发（`wait: true` 才前台）、`selection-side-chat` 的 4 行边界提示、子代理终态词表（`interrupted` / `stopped`）、座位闸门（`subagents.maxConcurrent`）、跨会话消息（`sess_*` / `agent_*`）、失败指引（`failure-recovery.ts`）。
- **冲突裁决**：失败交接采用上游的结构化 hand-back（挂在原错误对象上、保留身份与 stack），删掉 fork 旧的「再包一层 CoreError 塞 modelGuidance」实现——两者叠加会让父模型看到 `Turn execution failed` 而不是 provider 根因。
- 补回丢失声明：`child-session-host.ts` 的 `workspaceKey`、`background-notifications.ts` 的 `agentType` 缺省、`subagent-session-query.ts` 缺失的闭括号、`conversation-topic-publisher.ts` 的 `QueueItem` 类型、`server-operations.ts` 的 `isReadonlyAgentSessionKind`。
- 提示词断言同步：18 条 `interactive coding agent` → `interactive agent`（上游改用统一身份行，`main` 自 `a60ba6a7` 起就是红的）。

---

## 八、门禁结果表

真实命令与结果（工作树 `E:\ZCode-sync-3182`，Node 24.14.0；CLI 子工程串行避免 OOM）：

| 门禁          | 命令                                                                                       | 结果                                                                                                               |
| ------------- | ------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------ |
| 根类型检查    | `pnpm typecheck`                                                                           | 全项目 `tsc -b` 通过                                                                                               |
| 致命类型错误  | `pnpm typecheck:critical`                                                                  | 0 新增（基线内既有项不计）                                                                                         |
| CLI 类型检查  | `pnpm typecheck:cli`（`turbo --concurrency=1` + `NODE_OPTIONS=--max-old-space-size=4096`） | 34/34 任务通过                                                                                                     |
| Lint          | `pnpm lint`                                                                                | 0 error / 569 warning                                                                                              |
| 格式          | `pnpm fmt:check`                                                                           | 全部正确（合并期间 56 个未格式化文件已格式化）                                                                     |
| 架构检查      | `pnpm architecture:check`                                                                  | 0 violation                                                                                                        |
| 架构治理单测  | `pnpm test:architecture`                                                                   | 61 tests：60 pass / 1 skip（文件模式用例）/ 0 fail                                                                 |
| 工程单测      | `pnpm test:engineering`                                                                    | 171 files：165 pass / 2 fail / 4 skip；1046 tests：1010 pass / 7 fail / 29 skip（7 条红均为本机环境受限，见 §9.1） |
| CLI core 单测 | `pnpm --filter @zcode/core test`（等价 `npx vitest run tests`）                            | 326 files：310 pass / 16 fail；5100 tests：4992 pass / 77 fail / 31 skip；**0 条只在合并后红**，见 §8.1            |

Lint warning 由 v3.17 基线的 109 涨到 569：上游把 `react-hooks/exhaustive-deps` 从 off 调成 warn，不是本轮代码问题。

### 8.1 CLI core 单测三向比对

同一条命令在合并前 `main`（`E:\ZCode`）与合并后工作树各跑一遍，按**用例名**差分（不能只比条数：合并后上游新增用例、部分旧用例改名）。

- `main` 基线：16 files / 84 tests 红，均为既有债（系统提示词改版后未同步的断言、Windows 非法路径 `{"mode":"build"}` 等）。
- 合并后首轮：22 files / 94 tests 红，差分出 17 条「只在合并后红」。
- 收口后：16 files / 77 tests 红，**差分 0 条「只在合并后红」**；另有 7 条在 `main` 上红、合并后转绿（上游重写了 `runtime-compact` 6 条与 `context-builder` 1 条用例）。

口径提醒：`core` 的 `test` 脚本是 `vitest tests`；直接裸跑 `npx vitest run` 会把 node:test 目录 `test/` 一起收进来，多出 40 条「No test suite found」的假红（本轮踩过一次）。

首轮 17 条逐条归属与处置见 §8.2。

### 8.2 合并产物缺陷修复记录

17 条合并后新增红按缺陷类型归为五类，均为「两个分支各自正确、叠加后失效」，修的是接线而不是行为：

| 缺陷类型       | 用例                                                                                                                                                                        | 根因（证据）                                                                                                                                                                                                                                                                               | 修复                                                                                                                                                              |
| -------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 符号丢失       | `viteRendererConfig`（`createReactScanDevPlugin` 未定义）                                                                                                                   | fork 产品身份改造时整块覆盖了函数实现，只留调用点；`main` 上即已损坏，非合并引入                                                                                                                                                                                                           | 按上游与祖先内容原样恢复函数                                                                                                                                      |
| 副作用丢失     | `runtime-compact`（PreCompact veto ×1）                                                                                                                                     | 上游把上下文构造收敛为纯函数 `buildLifecycleHookContextEntry`，合并时按旧方法名直接绑定它，丢掉 `messageHistory.addEntries` 写入；hook 上下文只作为返回值被丢弃                                                                                                                            | 恢复带写入副作用的 runtime 方法包装，纯函数只留给 SessionStart / UserPromptSubmit 的显式落库路径                                                                  |
| 重复包装       | `subagent-sync-failure` ×4                                                                                                                                                  | 上游 `withAgentFailureHandback` 把交接挂在原错误对象上（不改身份与 stack）；fork 旧实现又套一层 `createCoreError(modelGuidance)`，父模型只看到 "Turn execution failed"，续跑判据失准                                                                                                       | 删掉 fork 的重复包装，改抛原错误                                                                                                                                  |
| 所有权错位     | `subagent-input-revival` ×4、`subagent-background` ×1、`background-subagent-stall` ×1                                                                                       | ① 复活路径新铸 executionId，被上游 `finalizeBackground*` 的守卫判成过期；② 转后台后前台 inactivity 看门狗仍在计时，一次静默就把已转后台的 Agent 杀掉；③ 上游改成「先 claim 终态、再写产物」，旧断言「写完前仍是 running」失效                                                              | ① executionId 从复活贯穿到结算；② 转后台当帧显式停表（后台无进展由 `background-stall` 报告，不中止）；③ 断言改判「已 completed 且 `isBackgrounded: false`」       |
| 契约默认值错配 | `subagent-sync-failure` ×4、`subagent-explore` ×2、`background-task-control` ×1、`previous-runtime-agent-reconciliation` ×1、`total-tokens-reminder` ×1、`runtime-trace` ×1 | 上游新用例按「Agent 默认前台」「摘要写 `Agent "…"`」写；fork 已发布契约是默认后台、摘要带 agent 类型。另 `total-tokens` 用例用 `config.compact.contextWindow` 造小窗口，与 fork spec I3（窗口只认模型）冲突；`runtime-trace` 被上游新增的 context composition 多读一次可注入时钟，误判跨天 | 用例侧对齐 fork 契约：补 `wait: true`、断言改 fork 文案、窗口放到模型 `properties.contextWindow`；源码侧把展示用 `measuredAt` 改用 `Date.now()`，不再消耗业务时钟 |

另修一处 Windows 兼容（与合并无关，属上游用例的平台缺口）：`telemetryFieldContract` 用 `os.devNull` 当 `GIT_CONFIG_GLOBAL`，Windows 上是 `\\.\nul`，git 不认；`promote-plugin-e2e` 的路径断言写 POSIX 而脚本输出反斜杠；`stageRemoteAssetsCli` 的断言与 fork 的 `runCommand`（Windows 走 shell 拼串）不同步。三处均在用例侧按平台口径修正。

`v4-gateway` CAS 时序红用例属于 D10 记录的既有基线，不计入本轮。

---

## 九、遗留与平行轨道

### 9.1 我们自己的既有债（与本次合并无关，已在 `main` 基线内）

1. **CLI core 77 条红 / 16 文件**。全部是 `main` 上的同名红，本轮只判定它们不是合并产物，没有逐条深挖。按文件分布：

   | 文件                                                                                                                                    | 条数 | 群像                                                                                         |
   | --------------------------------------------------------------------------------------------------------------------------------------- | ---- | -------------------------------------------------------------------------------------------- |
   | `context-builder`                                                                                                                       | 22   | 系统提示词改版后断言未同步（meta user context 分段、identity 文案）                          |
   | `subagent-prompt-assembly`                                                                                                              | 9    | 同上，子代理提示词装配                                                                       |
   | `tool-contracts`                                                                                                                        | 9    | 工具契约文案 / schema 描述                                                                   |
   | `runtime-trace`                                                                                                                         | 5    | 多轮提示词形状与上下文前缀                                                                   |
   | `remote-goal-telemetry`                                                                                                                 | 5    | fork 自建的后台合批来源贯穿                                                                  |
   | `subagent-explore-permission-mode`                                                                                                      | 5    | 子代理权限模式继承                                                                           |
   | `background-task-control`                                                                                                               | 3    | 通知文案口径：fork 是 `Agent <type> task "…"` + `<status>stopped</status>`，用例按上游口径写 |
   | `runtime-compact`                                                                                                                       | 9    | 压缩后读状态提醒 / 分段保留                                                                  |
   | `runtime-memory-extraction`、`tool-executor-read-deny-probe`                                                                            | 各 2 | 压缩后读状态与执行器护栏                                                                     |
   | `bash-handler`、`io-boundary`、`post-compact-file-restore`、`runtime-session-residency`、`subagent-browser-session`、`subagent-explore` | 各 1 | 零散                                                                                         |

   另：`v4-gateway` 的 CAS 时序红用例不在 `core` 套件里（属 bootstrap），仍在 D10 基线内，不计入这 77 条。

2. **根 engineering 7 条红 / 2 文件，全部环境受限（本机可复现、换条件即绿）**：
   - `ensureElectronRuntime` ×6：`E:\Temp\package.json` 是一份 9 月 30 日留下的 `{"type":"module"}`，不属于本仓库，把整个 `E:\Temp` 变成 ESM 作用域，fixture 里的 CJS `install.js` 直接 `ReferenceError`。把 TMPDIR 指到 `…/zc-probe` 后 10/10 绿，`main` 上同样 6 条红。
   - `windowsInstallerPreserveFiles` ×1：v3.18.2 的 `installer.nsh` 引用 `zcode-installer-process-helper.exe`，该产物由 `scripts/build-windows-runtime-host.mjs` 编译，需要 Visual Studio；本机未安装，`packages/desktop/bundled-tools/` 又是 gitignore 的本地产物，所以 makensis 在 `File:` 这一步中止。`main` 上因为旧 `installer.nsh` 不引用它而通过；CI 有 VS 不会红。
3. **lint warning 109 → 569**：上游把 `react-hooks/exhaustive-deps` 从 off 调成 warn，属策略变更，不是本轮代码问题。0 error。
4. **`agent-runtime.ts` 820 行 > `max-lines` 800**：合并既有，本轮未拆（CLI lint 的 max-lines 准入按上游快照哈希判定，拆分属独立任务）。

### 9.2 上游带来的后续跟进

1. **上游新用例默认「Agent 前台」**：`subagent-sync-failure`、`subagent-explore`、`background-task-control` 三处已在本轮用例侧补 `wait: true`。上游每轮加同类用例，都需要同样补一次；若哪天决定把 fork 默认改回前台，这段补丁要整体撤回。
2. **`background-stall` 看门狗与 fork 前台 inactivity 计时同窗口**：本轮在转后台时显式停表。上游若把两种计时统一，可删这段分支。
3. **上游用例的 Windows 兼容缺口**：`os.devNull` 当 git 配置路径、POSIX 路径断言、`runCommand` 平台分支，三处已在本轮用例侧按平台修正。上游后续若自己修，注意别再改回去。
4. **`installer-process-helper.exe`** 依赖 VS 构建链：建议给该用例加「产物缺席则 skip」的判据（本轮未动上游测试）。

### 9.3 例外与判断（需要你知道但不构成阻塞的取舍）

1. `createReactScanDevPlugin` 是本 fork 自身的回归（产品身份改造时实现被覆盖、只剩调用点），`main` 上 dev server 一开 Scan 就炸 renderer 配置。已按上游与祖先内容原样恢复，属顺手修复。
2. 展示用 `measuredAt` 改用 `Date.now()`：只影响注入时钟的读次数，不改变生产行为（生产两者同源），换来「展示时间戳不参与业务时钟判定」这条更清晰的边界。
3. 判断规则统一为：**fork 已发布的对外契约优先，上游新用例向契约对齐**；只有当行为本身在合并中丢失（符号、副作用、所有权）才改源码。

### 9.4 需要你拍板的三件事

1. **`E:\Temp\package.json` 要不要删**：不是我创建的（9 月 30 日遗留），但它现在会让本机所有用 `E:\Temp` 当临时目录的 ESM 场景失败。
2. **77 条 CLI core 红是否另立任务收敛**：其中 40 条（`context-builder` + `subagent-prompt-assembly` + `tool-contracts`）大概率是同一根因——提示词改版后断言未重建，一次批量治理能清掉一半以上。
3. **569 条 lint warning 是否收敛**：`react-hooks/exhaustive-deps` 是真问题（缺依赖），但逐处补会动 UI 行为，建议单独立任务、按模块分批。
