# 上游快照合并台账：v3.17.1 → v3.17.2

- 上游目标提交：`a9fe401e chore: sync ZCode source v3.17.2`
- 本地起点：`9aff167a`（main）
- 上次同步点（三方比对的 base）：`a60ba6a7 chore: sync ZCode source`
- 预演日期：2026-11-05
- 状态：**预演完成，未动代码**

> 本台账按 `.agents/skills/upstream-snapshot-merge` 的九节结构写。第五节「预处置」是本轮核心产出，
> 开工前写死；执行中若不成立，先记录偏差，走完该块再统一修订。

---

## 〇、决策记录

### D0 为什么跟：跟，走快照合并

上游 v3.17.2 修的是我们踩过或正在暴露的坑，且多为安全语义修正：

| 上游修复                                                                         | 我们的关联处境                                                                                      |
| -------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------- |
| 插件 profile `permissionMode` 只能收紧父会话模式（`permissionModeRestrictOnly`） | 我们接入了第三方插件与子代理配置同步，插件声明 `bypassPermissions` 会让 build 父会话的子会话变 yolo |
| 内置 Explore 不再固定 yolo，改为继承父模式 + shell AST 判只读                    | 我们此前专门排查过子代理免授权问题，这里属于同类根因                                                |
| 子会话补 `workspacePath` / `workspaceIdentity` 绑定                              | 与我们的远端 workspace 身份隔离强相关（Bash `cd` 会丢绑定身份）                                     |
| 冷恢复先连远端后恢复项目归属时，草稿预热反复失败的修复                           | 对应我们多次处理的「远端项目打不开」链路                                                            |
| 会话关闭不再用 deadline 掩盖真实完成                                             | 与我们新增的 `endSession` / 内存提取 drain 直接相邻                                                 |

**路线选择**：快照合并，不做定向移植。差异面 57 个双方共改文件、仅 10 个内容冲突，属可控范围；
定向移植会与上游在 v4 gateway / session facade / 子会话构造这些高频重构区持续分叉。

**再拖一代不划算**：上游正在重构的正是我们在改的区域（子会话构造、插件 UI、会话关闭链），
再等一代冲突面只会更大——本轮只有 10 个内容冲突，属近年最低。

**代价**：10 个内容冲突 + 57 个静默复核面 + 1 个静默删除 + 一次全量 CLI 套件。
**回滚点**：`backup/pre-merge-v3.17.2` 指向 `9aff167a`。

### D1 测试资产分层：本轮无 T1/T2 压力

与 v3.17.1（T1 381 / T2 1621）完全不同，**上游本次没有删除任何测试文件**
（`--diff-filter=D` 下测试文件数 = 0），唯一静默删除是一个生产文件。因此：

| 层          | 数量 | 策略   |
| ----------- | ---- | ------ |
| T1 我方资产 | 0    | 不适用 |
| T2 上游裁剪 | 0    | 不适用 |

结论：本轮**不需要**测试回补轨道。但上游新增了 4 个测试文件（见第二节），需确认它们能在我们的工作树里跑起来。

### D2 子会话构造：我方 `createChildSession` 是唯一入口，上游改动必须搬进去

这是我方与上游结构性差异最大的一处。上游 `core/src/runtime/methods/subagent.ts` 仍是
`new AgentRuntime(...)` 直接构造；我方已重构为 `deps.subagentChildHost.createChildSession(bundle)`
（spec `subagent-session-as-first-class.md` D1/S1b）。

裁决：**保留我方单一构造入口，把上游本次对子会话的全部语义修正搬进 `bundle`**，不得为了减少冲突
把 `new AgentRuntime` 搬回来。

上游本次需搬运的具体项：

| 上游改动                                                                | 搬进哪里                                                                                                                     |
| ----------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| `resolveExecutionState({mode, planEnabled})` 生成 `childExecutionState` | core 侧算出后放进 `runtimeConfig`（`mode` + `planEnabled` 两个键已在 `SubagentChildRuntimeConfigOverrides` 内）              |
| `workspacePath` / `workspaceIdentity` 绑定                              | **需扩契约**：这两个键当前不在 `SubagentChildRuntimeConfigOverrides` 的 `Pick` 列表里                                        |
| `permissionService` 一律继承父（含 Explore 不再新建只读配置）           | 放进 `deps.permissionService` 单一来源；`SubagentChildCoreDeps.permissionService` 的注释需同步改掉「explore 用独立只读配置」 |
| `permissionModeRestrictOnly` 收紧逻辑                                   | 在 `resolveSubagentPermissionMode` 所在层实现，`request.profile` 需带该字段                                                  |
| `resumeFromStore` 带 `executionStateOverride`                           | 我方 `bundle.resume` 分支需把 `childExecutionState` 传进 resume 路径                                                         |

### D3 `permissionModeRestrictOnly` 跨 4 个包的落地链

上游这次安全修复不是单点改动，而是一条跨包链路。漏一环就会「字段被静默丢弃、修复失效」：

```
packages/shared/src/subagent-profile.ts        声明可选字段（不进跨进程 zod schema）
  ↓
packages/shared/src/subagent-profile-parser.ts 保留 project 级剥离；插件 profile 不剥离
  ↓
apps/zcode-cli/packages/bootstrap/src/subagents.ts  插件 loader 打标记 { ...profile, permissionModeRestrictOnly: true }
  ↓
apps/zcode-cli/packages/core/src/runtime/methods/subagent.ts  restrictPermissionMode(parent, declared)
```

裁决：**四环全接，一环不缺**。核实结果：我方 `packages/shared/src/subagent-profile.ts` 只有 5 行增量、
`subagent-profile-parser.ts` 只有注释 +1 行，均无我方改动，可干净合入；
`bootstrap/src/subagents.ts` 我方有 45 行新增但与本处不同位置，需在合并后确认标记行仍在。

### D4 `session-facade` 关闭链：接受上游取消 deadline，保留我方 endSession 语义

上游本次**删除了整个 deadline 机制**（`closeSessionResourceWithinDeadline`、
`DEFAULT_SESSION_RESOURCE_CLOSE_TIMEOUT_MS`、`timeoutMs` 入参），理由写在上游注释里：
「close 的结果必须代表真实完成；调用方等待超时不能让生命周期永久误判 faulted」。

我方在同一函数里新增了 `drainMemoryExtractions(60_000)` 与 `endSession("session_closed")`。

裁决：**接受上游的「无 deadline」结构，把我方两句插回上游的新结构**，位置约束不变——
`beginShutdown()` 之后、`closeSessionResources` 之前（我方的注释已说明这两个约束的来由）。

⚠️ 连带影响：我方测试 `bootstrap/tests/session-facade-shutdown.test.ts` 用了 `timeoutMs: 25/50`
（上游本次也改了这个文件，+142/−42）。合并后该测试必然红，属**上游刻意变更**，按 D1 的表处置：
改测试对齐新契约，并补断言钉住「慢关闭只诊断、不替代完成」。

### D5 插件 UI 与项目归属：两处改动并存，不互相替代

`ConversationComposer` / `SessionPane` 的冲突看似「改名」，实测是**两个不同用途的 prop**：

- 上游新增 `pluginUiSessionId`：给 `usePluginUiModelContexts` 用，本轮还把草稿的 prewarm 会话也纳入了插件 UI。
- 我方新增 `projectScopeSessionId`：给 `@` 文件候选的**项目归属查询**用，解决远端把 child 判成「任务缺项目」。

裁决：**两者并存**。`pluginUiSessionId={effectiveSessionId}` 走插件 UI 链路，
`projectScopeSessionId={projectScopeSessionId}` 走文件搜索链路，互不覆盖。

同时接受上游这批 draft 语义修正：`draftProjectReady` 前置、`submissionReady` 连带、
`V4InteractionDialogs` 改用 `effectiveSessionId`、插件附件上传改用 `effectiveSessionId`。

### D6 `desktopTray`：跟随上游删除托盘红点合成，保留我方应用名替换

- 上游：从 `desktopTray.ts` 移除 `blendBadgeIntoBitmap` / `renderAntialiasedStatusDotPixels` /
  `resolveBadgeOverlayLabel` 的托盘侧使用与 `trayBaseImage` 缓存（−47 行）。
- 我方：新增 `getAppLabel` 把 `{appName}` 换成 `app.name`（自建版不能显示成官方 ZCode）。

裁决：**两处都保留各自的意图**——跟随上游删除红点合成，保留我方应用名替换。二者改动位置不重叠，
`unreadBadge.ts` 那处冲突（我方只是把签名改成一行）直接取上游即可。

### D7 `custom-command-shell-expansion.ts` 被删：跟随删除，但必须同步改调用点

上游把 `!` 块展开从 bootstrap 私有文件**上提**到 `@zcode/contracts` 的
`expandCustomCommandPrompt`，并删掉了旧文件与诊断码 `custom_command_unsupported_dynamic_syntax`。

我方对该文件零改动（静默删除面），但 `bootstrap/src/custom-command-prompt.ts:13` **仍在 import 它**，
且我方对 `custom-command-prompt.ts` 也未改动——意味着合并后会立刻是「引用已删除模块」的编译错误。

裁决：跟随上游删除，把调用点改到 `contracts` 的新 API。这是本轮的**必做项，不可遗漏**
（skill 六类缺陷第 4 类的典型：上游 API 上提/改名打断调用点）。

### D8 文档冲突：接受上游重写

`docs/claude-code-marketplace-plugin-compat.md`、`docs/coding-plan/zcode-official-server-mcp-auth-spec.md`、
`docs/testing/conversation-session-e2e-coverage-matrix.md` 三处为上游文档重写（含表格格式从
「对齐列宽」改为「紧凑写法」，说明上游此后不再跑我们的表格对齐格式化）。

裁决：接受上游内容。合并后跑一次 `oxfmt`，若它把我们此前对齐的表格重新展开，属格式回退，
**不阻塞合并**，记入第九节排期轨道。

### D9 `packages/services/src/project-storage/CONTRACT.md`：两侧写的是不同章节，需手工拼接

我方写的是「同根项目唯一性校验」（`saveProject` 根集合冲突），上游写的是
「会话创建命令 ID 分配 + `reserveCreatedTask` + `0010_remote_task_ownership` 迁移」。

裁决：**两侧内容都保留**，按原文顺序拼接，不做取舍。

### D10 标题生成 sidecar：我方是唯一修改方，本轮无上游干扰

`apps/zcode-cli/packages/core/src/runtime/methods/title-generation-sidecar.ts`
上游 `344` 行，我方 `416` 行（`+165/−93`，提交 `5c94201a`）。

**上游本轮零改动，已核实**：

```text
上游对该文件最后一次改动   = a60ba6a7（2026-10-30，即本轮分叉点本身）
a60ba6a7 → origin/main    = 零改动
git merge-tree 预演       = 不在 10 个内容冲突内
57 个静默复核面           = 不在其中（不满足「双方共改」）
```

裁决：**原样保留我方版本**，无需 exceptions 登记、无需按「上游文件被改」处理。
本轮该文件不会产生冲突，上游也没有可与我方竞争的新改动。

**兼容证据**（两处调用方与上游逐字一致，说明我方改 sidecar 时未破坏调用契约）：

| 文件                    | 上游   | 我方   | 状态             |
| ----------------------- | ------ | ------ | ---------------- |
| `session-title.ts`      | 420 行 | 420 行 | 完全一致，零改动 |
| `goal-summary-title.ts` | 296 行 | 296 行 | 完全一致，零改动 |

**长期维护风险在调用方，不在本文件**：`session-title.ts` / `goal-summary-title.ts`
一旦上游改动，必须回头核我方 sidecar 的导出签名（`generateTitleCandidate`、
`retainTitleModelContext`）。另外 `tests/off-peak-title.test.ts` 与
`tests/runtime-model-session-type.test.ts` 也直接 import 这两个符号，属间接受影响面。

**事实依据留档**（`title-generation-sidecar.ts:274-284` 的实测注释）：
同一批真实提问各 30 次，user 消息加 `<query>` 包裹并附格式要求时守格式 30/30、20/20；
裸塞原话时 0/30、0/6。CRITICAL 禁令墙去重后等价于不存在，对守格式零贡献。因此我方
采纳「user 侧定框 + 解析层不收裸文本」的组合；上游则两环都相信模型，会产出答案当标题。
spec 见 `apps/zcode-cli/packages/core/spec/session-title-generation.md`。

---

## 一、规模总览

| 指标                           | 数值                       | 口径                                      |
| ------------------------------ | -------------------------- | ----------------------------------------- |
| 上游差异文件数                 | **203**                    | `main..origin/main` 以 `a60ba6a7` 为 base |
| 上游新增文件                   | 35                         | `--diff-filter=A`                         |
| 上游删除文件                   | **1**                      | `custom-command-shell-expansion.ts`       |
| 上游修改文件                   | 167                        | `--diff-filter=M`                         |
| 上游重命名                     | **0**                      | `--diff-filter=R -M`                      |
| 上游改动行数（`-w`）           | +9505 / −1342              | 去空白口径                                |
| 上游改动行数（原始）           | +9635 / −1472              | 对照，格式噪音约 130 行                   |
| 我方领先提交数                 | **247**                    | 全部作者为本地                            |
| 我方相对 base 改动             | 2984 文件 / +283774 −43524 | 含文档与 `.agents`                        |
| **双方共改文件（静默复核面）** | **57**                     | 两边都改且 git 自动合并                   |
| **内容冲突**                   | **10**                     | `merge-tree --write-tree --name-only`     |
| modify/delete 冲突             | 0                          | 唯一删除文件我方未碰                      |
| 静默删除                       | 1                          | 同上                                      |
| 双方都改的测试文件             | 8                          | 见第四节                                  |

**与 v3.17.1 对比**：上次 218 个冲突分块、T1 381 / T2 1621；本轮 10 个内容冲突、0 测试裁剪。
这是历次同步中最轻的一次。

---

## 二、上游差异清单（按模块）

| 模块                                   | 文件数 | 主要内容                                                                       |
| -------------------------------------- | ------ | ------------------------------------------------------------------------------ |
| `apps/zcode-cli/packages/*`            | 58     | 子会话权限语义、`createChildSession` 相邻改动、custom command 上提、v4 gateway |
| `packages/desktop/*`                   | 56     | 托盘红点移除、浏览器本地 HTML 预览新模块、打包依赖裁剪                         |
| `packages/ui/*`                        | 31     | 插件 UI 会话注册、草稿项目归属前置、`SessionPane` 大改                         |
| `docs/*`（根）                         | 24     | 插件兼容、会话 E2E 覆盖矩阵、会话任务重启方案                                  |
| `apps/zcode-cli/docs/*`                | 8      | 插件兼容设计、工具变更链                                                       |
| `packages/services/*`                  | 10     | 项目仓储 `reserveCreatedTask`、`0010_remote_task_ownership` 迁移               |
| `packages/shared/*`                    | 6      | `AgentProfile.permissionModeRestrictOnly` 声明                                 |
| 其它（scripts / third-party / 根配置） | 11     | `package.json` 版本 → 3.17.2、`architecture-policy.yaml`                       |

### 上游新增文件（35 个，全部为新增能力，非裁剪）

按用途分四组：

1. **权限安全测试**（4）：`draft-permission-full-access.test.ts`、`subagent-workspace.test.ts`、
   `subagent-explore-permission-mode.test.ts`、`subagent-plugin-permission-mode.test.ts`
2. **浏览器本地 HTML 预览**（6）：`packages/desktop/src/main/browser-local-preview/` 整个新模块
   （含 `CONTRACT.md`、`contract.ts`、`index.ts`、`module.ts`）+ `docs/browser-use/local-html-preview.md`
3. **打包依赖裁剪**（2）：`packages/desktop/scripts/packaged-platform-dependency-prune.mjs`
   - `packages/desktop/test/packagedPlatformDependencyPrune.test.ts`
4. **E2E 用例与 fixture**（19）：custom-command shell handoff、explore 权限委派、远端草稿预热、
   MCP 失败引导、MCP 官方鉴权路由
5. **插件 UI**（1）：`packages/ui/src/plugin-ui/adapters/pluginUiPaneSession.ts`

### 上游静默删除（1 个）

`apps/zcode-cli/packages/bootstrap/src/custom-command-shell-expansion.ts`

- 我方是否改过：**否**
- 我方是否仍引用：**是** → `custom-command-prompt.ts:13`
- 上游去向：上提到 `@zcode/contracts` 的 `expandCustomCommandPrompt`
- 处置：见 D7，**必做**

---

## 三、本地领先差异清单

247 个提交，按类型：

| 类型                   | 数量 |
| ---------------------- | ---- |
| `fix`                  | 95   |
| `feat`                 | 75   |
| `docs`                 | 37   |
| `chore`                | 15   |
| `perf`                 | 9    |
| `refactor`             | 7    |
| `test`                 | 5    |
| `style`                | 3    |
| merge / build / revert | 3    |

按主责目录（文件数，`-w` 口径）：

| 目录                        | 文件数 |
| --------------------------- | ------ |
| `packages/ui`               | 700    |
| `docs`                      | 639    |
| `apps/zcode-cli/packages`   | 565    |
| `packages/desktop`          | 378    |
| `packages/services`         | 251    |
| `.agents`                   | 130    |
| `packages/shared`           | 92     |
| `packages/server`           | 34     |
| `packages/zcode-server-cli` | 30     |

> 说明：`.agents` 与 `docs` 的体量来自我们的技能库与台账，与上游无交集，不参与冲突判定。

---

## 四、冲突预演结果

预演命令（只读，未落工作树）：

```bash
git -c http.proxy= -c https.proxy= fetch origin --prune
git merge-tree --write-tree --name-only main origin/main   # 产出 3fbf646c，冲突标记完整可读
git diff --diff-filter=D --name-only a60ba6a7 origin/main
git diff --name-status -M a60ba6a7 origin/main
git diff -w --numstat a60ba6a7 origin/main
```

### 4.1 内容冲突（10 个）

| #   | 文件                                                       | 上游 ± | 我方 ±  | 性质                                                                          | 处置（决策）                          |
| --- | ---------------------------------------------------------- | ------ | ------- | ----------------------------------------------------------------------------- | ------------------------------------- |
| 1   | `core/src/runtime/methods/subagent.ts`                     | 35/18  | 193/125 | 结构性：上游仍 `new AgentRuntime`，我方已改单一构造入口                       | **保留我方入口，搬上游语义**（D2）    |
| 2   | `bootstrap/src/app/session-facade.ts`                      | 90/108 | 43/29   | 语义：上游删除 deadline 机制，我方新增 endSession/drain                       | 接受上游结构，插回我方两句（D4）      |
| 3   | `desktop/src/main/unreadBadge.ts`                          | 1/47   | 1/3     | **纯格式**（我方只把签名压成一行）                                            | 直接取上游（D6）                      |
| 4   | `ui/src/embeddedBrowserHelpers.ts`                         | 10/17  | 6/22    | 语义：上游新增 `BROWSER_LOCAL_PREVIEW_SCHEME` 到白名单                        | 接受上游，保留我方其余改动（D5 邻域） |
| 5   | `ui/src/v4/ConversationComposer.tsx`                       | 3/1    | 226/81  | **非改名**：上游新增 `pluginUiSessionId`，与我方 `projectScopeSessionId` 并存 | 两者并存（D5）                        |
| 6   | `ui/src/v4/SessionPane.tsx`                                | 121/13 | 212/81  | 同 #5 + 上游 draft 归属/插件 UI 注册                                          | 两者并存（D5）                        |
| 7   | `services/src/project-storage/CONTRACT.md`                 | 6/0    | 3/3     | **两侧写不同章节**                                                            | 手工拼接，两者都保留（D9）            |
| 8   | `docs/claude-code-marketplace-plugin-compat.md`            | 大     | 大      | 上游文档重写 + 表格格式变化                                                   | 接受上游（D8）                        |
| 9   | `docs/coding-plan/zcode-official-server-mcp-auth-spec.md`  | 中     | 中      | 上游新增 OMCP-SETTINGS 段落                                                   | 接受上游（D8）                        |
| 10  | `docs/testing/conversation-session-e2e-coverage-matrix.md` | 100    | 2       | 上游新增 2026-11-03 复验记录 + 表格重排                                       | 接受上游（D8）                        |

**归类小结**：真正的语义冲突只有 3 个（#1 #2 #4）；2 个是「两处改动并存」误报（#5 #6）；
1 个纯格式（#3）；1 个文档拼接（#7）；3 个文档接受上游（#8–#10）。

### 4.1.1 预演期间发现的工具坑：`git status` 会漏掉“等长改动”

预演时在**未跟踪的工作树**里出现过一次 `lgt latest:`（应为 `let latest:`）的语法错误，
`npx oxfmt --check` 与 `npx oxlint` 都报错，但 `git status` 与 `git diff HEAD` 全程显示该文件干净。

根因（已复现并确证）：

| 判据                                     | 值                                   | 结果     |
| ---------------------------------------- | ------------------------------------ | -------- |
| 字节数                                   | HEAD 12027 vs 工作树 12027           | 相同     |
| `ctime` / `mtime`（索引 `--debug` 记录） | 与真实 stat 完全一致（纳秒级）       | 相同     |
| 内容哈希                                 | HEAD `47db473a` vs 工作树 `449a5671` | **不同** |

`let` → `lgt` 是**等长替换**，若同时保持 mtime 不变（同秒内改写、或复制保留时间戳），
git 的 stat 缓存三项判据全部命中，就直接跳过内容比对。`git update-index --refresh`、
`--really-refresh`、`git diff-files` 全都看不出来——**只有哈希能发现**。

本次该文件随后又恢复成 `let`（哈希重回 `47db473a`），属并发会话的瞬时中间态，不是遗留问题。
但这套“等长 + 同 mtime”的条件在共享工作树上完全可能再次出现，因此写进 P11。

**可复用的全仓哈希复核命令**（18188 个文件约 40 秒，单进程批量，不逐个起 shell）：

```bash
git ls-files -z > /tmp/paths.z
xargs -0 -n 400 git hash-object -- < /tmp/paths.z > /tmp/wt-hashes.txt
git ls-files -s | awk '{print $2}'                       > /tmp/idx-hashes.txt
git ls-files                                              > /tmp/paths.txt
paste -d' ' /tmp/idx-hashes.txt /tmp/wt-hashes.txt /tmp/paths.txt \
  | awk '$1!=$2 {print $3}'
```

> 注意：不要用 `for f in ...; do git hash-object "$f"; done` 的形式——每个文件起一次 git 进程，
> 18188 个文件跑 10 分钟以上都跑不完（本轮实测超时 600s 被转后台后手动终止）。

### 4.2 modify/delete 冲突：0

### 4.3 静默删除：1

见第二节，处置见 D7。

### 4.4 静默复核面（57 个，git 不报冲突但可能语义打架）

按双方改动量排序，前 12 名与风险评级：

| 文件                                                       | 上游 ± | 我方 ± | 风险   | 关注点                                                                                                                                                                            |
| ---------------------------------------------------------- | ------ | ------ | ------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `bootstrap/src/zcode-protocol/server-operations.ts`        | 101    | 628    | **高** | 上游 `getSessionLifecycle().initialize` 包裹结构调整 + 新增 `resolveLegacyRemoteSessionWorkspace` / `validateSessionActivationWorkspace`；我方在同一文件有大量子会话/项目归属改动 |
| `services/src/zcode-agent/zcodeAgentService.ts`            | 63     | 501    | **高** | 上游限流/重试语义；我方有连接健康态自愈（`a57424a1`）                                                                                                                             |
| `bootstrap/tests/v4-cold-resume.test.ts`                   | 216    | 322    | **高** | 两侧都在改同一批冷恢复断言                                                                                                                                                        |
| `bootstrap/tests/session-resident-pool.test.ts`            | 145    | 171    | **高** | 常驻池生命周期断言                                                                                                                                                                |
| `ui/src/v4/SessionPane.tsx`                                | 134    | 281    | 中     | 已在冲突清单，见 #6                                                                                                                                                               |
| `bootstrap/src/app/session-facade.ts`                      | 136    | 50     | 中     | 已在冲突清单，见 #2                                                                                                                                                               |
| `services/src/project-storage/project-repository.ts`       | 61     | 50     | **高** | 上游 `reserveCreatedTask` + 同根唯一性；我方同一函数有根集合校验，**语义可能打架**                                                                                                |
| `desktop/src/main/desktopTray.ts`                          | 119    | 10     | 中     | 上游删红点合成，我方加应用名替换（D6）                                                                                                                                            |
| `bootstrap/src/zcode-protocol/session-residency.ts`        | 66     | 27     | 中     | 上游常驻/回收改动，与我方 owner/lease 相邻                                                                                                                                        |
| `services/src/project-storage/repository-contract.ts`      | —      | —      | **高** | 契约面，与 `CONTRACT.md` 同源                                                                                                                                                     |
| `desktop/test/e2e/.../assistant-preview-cards.test.ts`     | 478    | 4      | 低     | 上游补用例，我方几乎没碰                                                                                                                                                          |
| `docs/testing/conversation-session-e2e-coverage-matrix.md` | 100    | 2      | 低     | 已在冲突清单，见 #10                                                                                                                                                              |

其余 45 个（`README.md`/`README.en.md`、`shared/src/*`、`i18n` 双语文案、
`app-shell/*`、`contracts/src/interfaces/session.port.ts` 等）逐块解完冲突后**整体读一遍 diff** 复核。

**最高危三处**（必须在对应块内单独过目）：

1. `services/src/project-storage/project-repository.ts` + `repository-contract.ts` ——
   上游 `reserveCreatedTask`「原子继承 fork 父任务的项目与执行目录」与我们的
   「同根项目唯一性校验」可能对同一写入路径给出不同裁决。
2. `bootstrap/src/zcode-protocol/server-operations.ts` —— 上游把 `initialize` 的回调包法改了，
   我们在同一区域有子会话 record 登记与项目归属。
3. `services/src/zcode-agent/zcodeAgentService.ts` —— 上游重试语义与我方连接自愈
   （`a57424a1 fix(services): 死连接不再被缓存复用`）可能重复处理同一失败。

### 4.5 双方都改的测试文件（8 个）

| 文件                                                   | 上游 ± | 我方 ± |
| ------------------------------------------------------ | ------ | ------ |
| `bootstrap/tests/session-facade.test.ts`               | —      | —      |
| `bootstrap/tests/session-resident-pool.test.ts`        | 145    | 171    |
| `bootstrap/tests/v4-cold-resume.test.ts`               | 216    | 322    |
| `cli/tests/cli.unit.test.ts`                           | —      | —      |
| `core/tests/bash-handler.test.ts`                      | —      | —      |
| `core/tests/subagent-explore.test.ts`                  | —      | —      |
| `desktop/test/e2e/.../assistant-preview-cards.test.ts` | 478    | 4      |
| `desktop/wdio.conf.ts`                                 | —      | —      |

按 skill 阶段 5 的三向比对处置，**默认结论是「测试写于合并之前」**，不许猜。

### 4.6 重命名：0

`-M` 检测无任何重命名/搬迁。`custom-command-shell-expansion.ts` 是**真删除**（功能上提到 contracts），
不是移动，不能按重命名处理。

---

## 五、问题预处置清单

| 编号 | 问题                                                                                                      | 预处置                                                                                                                                                                                                                                          |
| ---- | --------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| P1   | 子会话构造：上游 `new AgentRuntime` 与我方 `createChildSession` 结构冲突                                  | 保留我方入口；把 `resolveExecutionState`、`workspacePath`/`workspaceIdentity`、`permissionService` 继承、`executionStateOverride` 四项搬进 `bundle`。**需扩 `SubagentChildRuntimeConfigOverrides`**（加 `workspacePath` / `workspaceIdentity`） |
| P2   | `permissionModeRestrictOnly` 跨四包链路可能断环                                                           | 四环逐项核对：shared 声明 → parser 保留 → bootstrap loader 打标 → core `restrictPermissionMode`。合并后 `git grep` 确认四处都在                                                                                                                 |
| P3   | `session-facade` 关闭链的控制块嵌套错位（skill 六类缺陷第 6 类实证点）                                    | 按**语义重建**整个 `close` 块，不修补：上游 `Promise.resolve().then(...)` + `closeNamedResources` 骨架，插入我方 `drainMemoryExtractions` / `endSession`。写完对照两版并排读一遍                                                                |
| P4   | `session-facade-shutdown.test.ts` 用 `timeoutMs`，上游删了该入参                                          | 判为上游刻意变更：改测试对齐新契约（去掉 `timeoutMs`），并补一条断言钉住「慢关闭只诊断不替代完成」                                                                                                                                              |
| P5   | `custom-command-shell-expansion.ts` 删除后 `custom-command-prompt.ts` 仍 import                           | 改调用点到 `@zcode/contracts` 的 `expandCustomCommandPrompt`；删掉 `custom_command_unsupported_dynamic_syntax` 的全部引用。**块内验收必须含 CLI 类型检查**                                                                                      |
| P6   | `pnpm-lock.yaml` / `package.json` 冲突                                                                    | 不手工解；取上游版本号 3.17.2，其余取我方，然后 `pnpm install` 重生成 lock；`git diff --stat` 只允许预期变化                                                                                                                                    |
| P7   | `architecture-policy.yaml` 漂移（上游新增 `browser-local-preview` 模块与 `permission-full-access.ts` 根） | 直接合入上游新增项（我方改动只是格式化 + 新增 `sessionMailbox`）；合并后跑 `pnpm architecture:check`，**不用 `baseline:update` 掩盖**                                                                                                           |
| P8   | 桌面 main/preload/renderer 不在根 typecheck 覆盖内                                                        | `typecheck:critical` 兜底；上游新增 `browser-local-preview` 模块直接改 main 进程，新增基线项逐条 review，不 `--update`                                                                                                                          |
| P9   | `project-repository` 的「同根唯一性」与上游 `reserveCreatedTask` 可能语义打架                             | 解冲突时**逐条读两版对同一写入路径的裁决**；若冲突，以「写入侧约束」为准（我方 CONTRACT 已写明），把上游理由补进注释并记入第七节                                                                                                                |
| P10  | `zcodeAgentService` 上游重试语义 vs 我方连接自愈                                                          | 确认是否重复处理同一失败；若重复，保留我方健康态判断，接受上游重试参数                                                                                                                                                                          |
| P11  | 我方 `projectScopeSessionId` 与上游 `pluginUiSessionId` 并存                                              | 两者都传，不合并；检查 `SessionPane` → `ConversationComposer` 的 prop 透传链完整                                                                                                                                                                |
| P12  | 已知红用例（`v4-gateway` CAS 时序）                                                                       | 合并前先在 `9aff167a` 跑一次记录现状，合并后同口径对比，**不把既有红算成本轮回归**                                                                                                                                                              |
| P13  | 共享工作树被其它会话同时修改                                                                              | 全程隔离 worktree（`E:\ZCode-sync-3.17.2`）；开工前确认主工作树只有 `packages/zcode-cua/*` 三个未跟踪/已改文件，且**不在**合并清单内。**开工前用 4.1.1 的全仓哈希复核跑一次**——`git status` 会漏掉等长 + 同 mtime 的静默改动                    |
| P14  | CLI 全量套件会把机器打满                                                                                  | 分块只跑定向测试；全量在 B11 用 `--concurrency=2`，且**保留 `maxWorkers: 4` 配置**（`3372bd15`）                                                                                                                                                |
| P15  | 上游新增 E2E 用例依赖真实环境                                                                             | 合并阶段只做静态检查；`manual-review/pending/` 下的新用例不纳入本轮验收                                                                                                                                                                         |
| P16  | 上游文档表格改为紧凑写法，与我们的列宽对齐格式化相反                                                      | 接受上游内容；`oxfmt` 若重新展开表格视为可接受，不阻塞，记第九节排期轨道                                                                                                                                                                        |
| P17  | `packages/desktop/scripts/packaged-platform-dependency-prune.mjs` 是新增打包脚本                          | 与我们的 Windows 打包修复（`374af907` bsdtar 优先）相邻；确认二者不冲突后都保留                                                                                                                                                                 |
| P18  | 远端/WSL 仍跑旧代码                                                                                       | 门禁通过后 `pnpm deploy:wsl-server -- --check`，再做一次远程会话冒烟；被活跃会话挡住时**不 `--force`**                                                                                                                                          |

---

## 六、分块执行计划

| 块  | 范围                                                                             | content 冲突 | 删除  | 难度   | 关键验收                                                              |
| --- | -------------------------------------------------------------------------------- | ------------ | ----- | ------ | --------------------------------------------------------------------- |
| B0  | 环境与回滚点                                                                     | 0            | 0     | 低     | `backup/pre-merge-v3.17.2` 就位；worktree `E:\ZCode-sync-3.17.2` 干净 |
| B1  | 根与工具链（`package.json` / lock / `architecture-policy.yaml`）                 | 0            | 0     | 低     | `pnpm install`、`check-workspace-freshness`、`architecture:check`     |
| B2  | `packages/shared`（`subagent-profile*`）                                         | 0            | 0     | 低     | shared 类型检查；`permissionModeRestrictOnly` 已在声明中              |
| B3  | CLI `contracts`（`commands/index.ts` 上提）                                      | 0            | 0     | 中     | **先 build 再跑测试**；`expandCustomCommandPrompt` 可用               |
| B4  | CLI `core`（`subagent.ts`）                                                      | **1**        | 0     | **高** | core 类型检查；`restrictPermissionMode` 生效；P1/P2 落实              |
| B5  | CLI `bootstrap`（`session-facade.ts` + 删文件调用点 + `subagents.ts` 标记）      | **1**        | **1** | **高** | bootstrap 类型检查；P3/P4/P5 落实；shutdown 测试转绿                  |
| B6  | CLI `adapters` / v4 gateway / `server-operations`                                | 0            | 0     | **高** | 静默复核面 #1 过目；v4 相关测试                                       |
| B7  | `packages/services`（项目仓储 + agent service）                                  | 0            | 0     | **高** | P9/P10 落实；`zcodeAgentService` 与仓储定向测试                       |
| B8  | `packages/desktop`（`unreadBadge` + `desktopTray` + 新 preview 模块 + 打包脚本） | **1**        | 0     | 中     | `typecheck:critical`；`packagedPlatformDependencyPrune` 测试          |
| B9  | `packages/ui`（composer / SessionPane / embeddedBrowser）                        | **3**        | 0     | **高** | ui 类型检查（`TSX_TSCONFIG_PATH`）；P11 透传链                        |
| B10 | `docs`（3 个冲突文档 + `CONTRACT.md` 拼接）                                      | **4**        | 0     | 低     | `oxfmt --check`                                                       |
| B11 | 全量门禁与部署                                                                   | —            | —     | 中     | 全量 CLI 套件、静态门禁全绿、部署 + 远程冒烟                          |

块内顺序（每块都走）：先解冲突 → 整块读 diff 找静默复核面 → 跑验收 → 绿了进下一块。

> 注：B8（desktop）与 B9（ui）顺序可互换；B6 与 B7 无依赖可并行，但**同一 worktree 内串行执行**，
> 避免与共享工作树的其它会话互相干扰。

---

## 七、逐块执行记录

合并在隔离 worktree `E:/ZCode-sync-3172`（分支 `sync/upstream-3172`）执行。

**基线变更**：开工时主工作树已从预演时的 `9aff167a` 前进到 `5c94201a`（并发会话新增 3 个提交）。
已用最新 HEAD 重新预演，冲突清单与预演完全一致（仍 10 个），回滚分支同步指向 `5c94201a`。

### B0 回滚点与隔离 worktree — 完成

- `backup/pre-merge-v3.17.2` → `5c94201a`
- `git worktree add E:/ZCode-sync-3172 -b sync/upstream-3172 5c94201a`
- 预演复核：`merge-tree` 冲突数 10，与台账第四节一致

### B1 根与工具链 — 完成，无冲突

| 项                         | 实测                                                                |
| -------------------------- | ------------------------------------------------------------------- |
| `package.json`             | 版本已升至 3.17.2，无冲突                                           |
| `pnpm-lock.yaml`           | 无冲突；`pnpm install` 后 `git diff` 为空（合并进来的 lock 已自洽） |
| `architecture-policy.yaml` | 上游新增项干净合入，零违规                                          |

### B2 shared / B3 contracts — 完成，无冲突

`AgentProfile.permissionModeRestrictOnly` 随上游干净落地（我方这两个文件零改动）。

### B4 CLI core `subagent.ts` — 完成，1 个内容冲突（4 个冲突块）

与预处置 P1/P2 一致，无偏差。实际处置：

| 冲突块                    | 处置                                                                                           |
| ------------------------- | ---------------------------------------------------------------------------------------------- |
| import 块                 | 保留 `resolveExecutionState`（上游要），丢掉上游的 `AgentRuntime` 值导入（我方已是 type-only） |
| `createChildSession` 调用 | 保留我方入口，`mode`/`planEnabled` 两项手写替换为 `...childExecutionState`                     |
| deps 端口段               | 保留我方注释与结构；上游 `config` 字段整体弃用（已由 bootstrap 接管）                          |
| 重复块                    | **整段删除**——我方在 562-590 行已完整实现同一逻辑（skill 六类缺陷第 1 类）                     |

额外承接的三处上游安全/治理修复（都不在冲突区内，属静默复核面）：

1. `permissionService`：删掉 `builtInExplore ? new PermissionService(defaultPermissionConfig) : this.permissionService`，
   统一为 `this.permissionService`，并改写注释说明只读性改由 AST + profile 收紧保证。
2. `modelRequestAdmission`：改为 `deps.subagentModelRequestAdmission?.(this.sessionId) ?? this.modelRequestAdmission`。
3. `resumeFromStore` 补 `executionStateOverride: childExecutionState`。

**P1 的契约缺口已补齐**：`child-session-host.ts` 的 `SubagentChildRuntimeConfigOverrides` 原来没有
`workspacePath` / `workspaceIdentity`，会导致上游修复被类型系统挡掉。已加入并在 `permissionService`
的 doc 注释里同步了新语义。

### B5 CLI bootstrap — 完成，1 个内容冲突（2 个冲突块）

`session-facade.ts` 按 P3 语义重建，未出现控制块嵌套错位：

```
closePromise ??= Promise.resolve().then(async () => {
  beginShutdown()
  → drainMemoryExtractions(60_000)      ← 我方
  → endSession("session_closed")        ← 我方
  → closeNamedResources(owners)         ← 上游骨架
  → closeSessionResources({...})        ← 上游（无 timeoutMs）
  → errors.length ? throw AggregateError : void
})
```

**P5 意外自动解决**：上游把 `custom-command-prompt.ts` 一并改了，合并后引用已指向
`@zcode/contracts` 的 `expandCustomCommandPrompt`，`custom-command-shell-expansion.ts` 的删除没有留下死引用。
台账预判的「必做项」实际无需手工改动。

### B6/B7 services — 完成，无内容冲突

**P9 核实通过**：上游 `reserveCreatedTask`（创建命令 ID / `reserveForkedTask`）与我方同根唯一性校验
（`project.root-claimed` / `project.restore-root-claimed`）位于**不同函数**，没有互相覆盖。
`0010_remote_task_ownership` 迁移已在 `project-storage/index.ts:89` 落地。

### B8/B9 desktop + ui — 完成

| 文件                        | 处置                                                                        |
| --------------------------- | --------------------------------------------------------------------------- |
| `unreadBadge.ts`            | 取上游（我方唯一改动是签名压行，纯格式）                                    |
| `embeddedBrowserHelpers.ts` | 取上游（我方改动全是格式化，上游新增 `BROWSER_LOCAL_PREVIEW_SCHEME`）       |
| `ConversationComposer.tsx`  | 两个 prop 并存：`projectScopeSessionId` + `pluginUiSessionId`，各自独立消费 |
| `SessionPane.tsx`           | 同上并存，`pluginUiSessionId={effectiveSessionId}` 透传补齐                 |

**P11 透传链已通**：`SessionPane` 两个 prop 都传给 `ConversationComposer`，后者分别喂 `@` 文件候选
与 `usePluginUiModelContexts`，没有互相覆盖。

### B10 docs — 完成

三个上游文档冲突取上游；`CONTRACT.md` 按 D9 两侧拼接——我方「同根唯一」与上游「创建命令 ID / 迁移」
是两个不同主题，分成两个 `##` 小节并列保留。

### ⚠️ 执行中发现并修复的真实缺陷（本轮最重要产出）

`v4-cold-resume.test.ts` 上游新增断言暴露了一个**既有的双路径缺口**：

```
FAIL  v4-cold-resume.test.ts > cold rename/delete persist before acknowledgement…
AssertionError: expected "unsubscribeMcpResourcesForUi" to be called 1 times, but got 0 times
```

排查结论（不是测试写错，是实现真缺）：

- 仓库有**两条会话关停路径**：`session-residency.ts`（上游有 MCP 清理）与
  `session-tree.ts` 的 `closeSessionRecord`（我方活跃路径，**没有** MCP 清理）。
- v4 `deleteSession` 实际走 `v4-bridge.ts:1288` → `closeSessionTree` → `closeSessionRecord`，
  也就是**走的是缺清理的那条**。
- 后果：删除会话时，在飞 MCP-UI 工具调用不被 abort、App-Provided Tools 的待执行页面调用不被清、
  资源订阅 refcount 不归零 → 服务端不退订，登记表留孤儿。

修复（`session-tree.ts`）：在 `record.unsubscribe` 之前补 `mcp_ui_release` 关停步骤，
与上游 `session-residency` 的清理集合保持一致。修复后 `v4-cold-resume.test.ts` 125/125 通过。

> 这是 skill 六类缺陷第 1 类（重复块）的镜像形态：两条路径只有一条完整，看着都能关，
> 实际有功能缺口。上游新增断言只是把它照出来了。

### 测试红的三向比对结论

| 用例                                   | 结论                      | 依据                                                                                                   |
| -------------------------------------- | ------------------------- | ------------------------------------------------------------------------------------------------------ |
| `session-facade-shutdown.test.ts` 3 条 | **测试 fake 缺能力**      | fake runtime 缺 `drainMemoryExtractions` / `endSession`。按硬规则补 fake，**未删生产调用**。修复后 6/6 |
| `session-facade.test.ts` 1 条          | **上游刻意变更**          | 上游改为聚合错误抛 `AggregateError`；测试对齐新契约并补断言钉住。修复后 4/4                            |
| `v4-cold-resume.test.ts` 1 条          | **真·合并暴露的既有缺陷** | 见上，已修生产代码。修复后 125/125                                                                     |
| `subagent-explore.test.ts` 1 条        | **既有红**                | 主工作树 `5c94201a` 同口径复现（54 pass / 1 fail），非本轮引入                                         |
| `bash-handler.test.ts` 1 条            | **既有环境红**            | 主工作树基线同样 1 fail（92 pass）；断言用 `/private/tmp/repo` 这类 macOS 路径                         |
| `subagent-workspace.test.ts` 2 条      | **本机环境限制**          | 见下                                                                                                   |

**`subagent-workspace.test.ts` 的环境根因**（已复现确证，不是合并回归）：
该用例依赖 Bash `cd` 后写回 cwd。本机 `SHELL` 指向 Git Bash，`pwd -P` 回写的是 MSYS 路径
（`/tmp/...`），而 `normalizeCapturedCwdForHost` 在 win32 下按盘符路径处理，`statSync` 抛 ENOENT，
`readCapturedCwd` 返回 undefined。实测直接复现：

```
cd "E:\Temp" && pwd -P > 'E:\Temp\zcode-probe-cwd.txt'
→ 文件名、目录名或卷标语法不正确
```

该测试是上游本轮新增的，我方从未有过它的通过基线，无法也无需在本轮证明。

### 测试覆盖的既有边界（非本轮引入）

`vitest.config.ts:56` 注释写明「工程测试使用明确清单；**不再发现 App 业务单测**」。
`scripts/engineering-test-files.json` 不含 `packages/services/test/*` 与 `packages/ui/test/*`，
因此这两处业务单测**不在任何运行入口**。这是仓库既有设计（与 `3372bd15` 降并发同源），
不是合并产物，也不在本轮修复范围。

---

## 八、门禁结果表

| 命令                                            | 合并前基线（`5c94201a`）        | 合并后实测                                               | 说明                      |
| ----------------------------------------------- | ------------------------------- | -------------------------------------------------------- | ------------------------- |
| `node scripts/check-workspace-freshness.mjs`    | 失败：落后 origin/main 1 个提交 | **通过**（main，ahead 255 / behind 0）                   | 合并前预期失败            |
| `pnpm typecheck`                                | 通过                            | **通过**（exit 0，两次：解冲突后、修 `session-tree` 后） | 含 desktop main/host      |
| `pnpm typecheck:critical`                       | 通过                            | **通过**（0 新增致命错误，未 `--update`）                |                           |
| `pnpm typecheck:cli`（`turbo --concurrency=1`） | 通过                            | **通过**（34 任务全 success）                            | 按用户要求降到并发 1      |
| `pnpm lint`                                     | 0 error / 109 warning           | **0 error / 109 warning**                                | 与基线同档                |
| CLI `oxlint --no-ignore`                        | —                               | **0 error / 0 warning**                                  |                           |
| `npx oxfmt --check --threads=2`                 | —                               | **通过**（9 个文件格式化后）                             | 16 线程会段错误           |
| `pnpm architecture:check`                       | 通过                            | **通过**（全量，零违规）                                 | 未用 `baseline:update`    |
| `pnpm architecture:check -- --changed`          | main 上有 15 条既有红           | **15 条**，与 main 同口径逐条一致                        | 我引入的 2 条已修（见下） |
| `pnpm install`                                  | —                               | **完成**，lock 无 diff                                   |                           |
| CLI 全量 `pnpm test`                            | —                               | **后台运行中**（`--concurrency=1`，见下）                | 局部绿不构成证据          |
| `pnpm deploy:wsl-server -- --check`             | —                               | **未跑**                                                 | 需真机环境，见 §9.2       |

### 合回 main 后复跑的门禁（`72e64827`）

合回不是 `git merge` 而是 fast-forward：sync 分支先把 main 的 `7ad8d9e0` 合进来，
main 再 ff 到 `72e64827`，因此 main 上没有任何新造内容，门禁只需在 ff 后的同一棵树上复核一次。

| 命令                                      | 结果                                                            |
| ----------------------------------------- | --------------------------------------------------------------- |
| `pnpm typecheck`                          | **通过**（exit 0；现已含 `packages/zcode-cua`）                 |
| `pnpm typecheck:critical`                 | **通过**（4 个工程，基线 2 条，无新增）                         |
| `pnpm lint`                               | **0 error / 109 warning**                                       |
| `pnpm typecheck:cli`（`--concurrency=1`） | **通过**（34/34 success，29 cached）                            |
| `npx oxfmt --check --threads=2`           | **通过**（9123 个文件，37.5 秒）                                |
| `pnpm architecture:check -- --changed`    | 15 条，全部为 main 既有红（同一条命令在 `E:\ZCode` 上逐条复现） |

### 合回时发现并修掉的两处（本轮的增量，不是预演清单里的）

1. **`session-messaging` 漏声明 `mcp-ui` 依赖**。第七节修 `session-tree.ts` 时新增
   `import "./mcp-ui/index.js"`，架构检查报 `module-dependency` + `manifest-policy-mismatch`。
   模块清单是单一来源，`module.ts` 与 `architecture-policy.yaml` 两处同时补上并注明理由。
2. **`pnpm install` 在 prepare 阶段被 OOM 打死**。不是依赖问题：当时整机只剩 507MB 可用内存，
   `tsc --noEmit -p packages/zcode-cua` 报 `Zone Allocation failed`。内存回落到 944MB 后
   单独复跑 exit 0。同时核查了 `apps/zcode-cli/pnpm-lock.yaml` 与根 lock 都无 diff。

### `architecture:check --changed` 为什么在 main 上本来就有 15 条

`--changed` 的基线是 `merge-base origin/main`。我们的 fork 新增文件（`vitest.config.ts`、
`provider-shared-fs-clock.ts`、`SettingsMachine.tsx` 等）落在外层的未受管模块里，
上游没有这些文件，所以它们永远显示为 `unmanaged-new-file`。这是 fork 形态的固有噪声，
不是本轮产物——在 `E:\ZCode`（未合并的 main）上跑同一条命令，报的正是同样的 15 条。

### 已跑的定向测试（全部 `--maxWorkers=1`）

| 测试                                                                         | 结果                                         |
| ---------------------------------------------------------------------------- | -------------------------------------------- |
| `core/tests/subagent-plugin-permission-mode.test.ts`                         | **2/2 通过**（P2 安全修复生效）              |
| `core/tests/session-title-acceptance.test.ts`                                | **8/8 通过**（D10 标题生成）                 |
| `bootstrap/tests/session-facade-shutdown.test.ts`                            | **6/6 通过**（补 fake 后）                   |
| `bootstrap/tests/session-facade.test.ts`                                     | **4/4 通过**（对齐上游新契约后）             |
| `bootstrap/tests/v4-cold-resume.test.ts`                                     | **125/125 通过**（修 `session-tree` 缺口后） |
| `bootstrap/tests/session-resident-pool.test.ts`                              | **51/51 通过**                               |
| `bootstrap/tests/subagents.test.ts` + `draft-permission-full-access.test.ts` | 通过                                         |
| `bootstrap/tests/mcp-ui-connection-ready.test.ts` 等                         | **11/11 通过**                               |
| `desktop/test/packagedPlatformDependencyPrune.test.ts`                       | **1/1 通过**                                 |
| `core/tests/subagent-explore.test.ts`                                        | 54 通过 / 1 失败（**既有红**）               |
| `core/tests/bash-handler.test.ts`                                            | 93 通过 / 1 失败（**既有环境红**）           |
| `bootstrap/tests/subagent-workspace.test.ts`                                 | 2 失败（**本机 Git Bash 环境限制**）         |

### 未跑及其原因（如实记录）

1. **CLI 全量套件**：按用户明确要求「跑测试一定要少 worker、少并行」，已用
   `turbo run test --concurrency=1` 后台启动，结果见本轮收尾报告。**在它出结果前，
   不能对外宣称「合并完全验证完毕」。**
2. **services / ui 业务单测**：不在任何 vitest 运行入口（见第七节末尾），无法通过命令跑起来。
   P9（项目同根唯一性）改为**代码级审查**替代：确认 `reserveCreatedTask` 与同根校验在不同函数、无覆盖。
3. **E2E**：按 P15，`manual-review/pending/` 上游新用例不纳入本轮。

---

## 九、遗留与平行轨道

### 9.1 本轮必须做完（挡验收）

全部已完成，含合回：

1. ~~P5：`custom-command-prompt.ts` 改到新的 `expandCustomCommandPrompt`~~ → **上游一并改了，无需手工动**
2. ~~P3：`session-facade` 关闭链按语义重建~~ → 完成，`endSession` / `drainMemoryExtractions` 位置未漂移
3. ~~P1/P2：子会话单一构造入口语义搬运 + `permissionModeRestrictOnly` 四环~~ → 完成，并补了契约缺口
4. ~~P12：既有红基线记录~~ → 完成，两条既有红均已用主工作树同口径复现
5. ~~合回 main~~ → 完成：`sync/upstream-3172` 先并入 main 的 `7ad8d9e0`，
   main 再 fast-forward 到 `72e64827`（0 落后 / 255 领先），工作区无冲突残留

**剩余一件挡验收的**：CLI 全量套件（后台 `--concurrency=1` 运行中），
结果与归因见收尾报告；在此之前不应认为合并已完全验证。

### 9.2 排期轨道（不挡本轮）

1. **T2 测试回补**：本轮上游零裁剪，**无此轨道**。
2. **两条会话关停路径应合并成一条**：本轮只在 `session-tree.ts` 补齐了 MCP-UI 清理，
   但 `session-residency.ts` 里仍有一份等价清理。两份实现长期并存会再次漂移
   （本轮就是这么被照出来的）。**这是本轮发现的架构债，建议单独立项收敛到单一关停实现**，
   不在合并中做（skill 铁律：圆合中不重构）。
3. `docs` 表格列宽：上游改为紧凑写法后，我们此前的列宽对齐会在下次 `oxfmt` 时可能被重新展开；
   统一决定是否保留列宽风格（P16）。
4. 上游新增的 `manual-review/pending/` E2E 用例（custom-command shell handoff、explore 权限委派、
   远端草稿预热、MCP 失败引导、MCP 官方鉴权路由）尚未转正，需单独安排环境后跑。
5. `browser-local-preview` 新模块是上游新增能力面，我方是否需要跟进入口/文档待评估。
6. `.agents` 目录 130 个文件的本地方差异与上游无交集，但会持续拉大 diff 噪声；
   考虑后续在 `git diff` 口径里排除（不影响本次合并）。
7. **`packages/services/test/*` 与 `packages/ui/test/*` 不在任何 vitest 运行入口**
   （`engineering-test-files.json` 不含它们，配置注释写明「不再发现 App 业务单测」）。
   本轮的服务层/UI 层回归只能靠代码审查兜，这是既有测试基建缺口，非合并产物。
8. **`subagent-workspace.test.ts` 在 Git Bash 环境下必红**：`pwd -P` 回写 MSYS 路径导致
   `readCapturedCwd` 拿不到值。上游新增用例，需要决定是给测试加平台条件，还是让
   `normalizeCapturedCwdForHost` 兼容 MSYS 路径。属独立问题。

### 9.3 上游待办（等上游，不代做）

1. `docs/testing/conversation-session-e2e-coverage-matrix.md` 中 BG24 已注明「历史根因及修复提交未定位」，
   属上游自身待查项。
2. `packages/shared/src/subagent-profile.ts` 的 `permissionModeRestrictOnly` 刻意**不进跨进程 zod schema**，
   上游选择「跨边界发送就由 strict schema 拒绝」。这是上游的设计取舍，不改为可选透传。

---

## 附：本轮预演的关键证据

```text
# 分叉点
merge-base(main, origin/main) = a60ba6a7 chore: sync ZCode source

# 上游差异（以分叉点为 base，不是 main..origin/main）
203 files changed, 9505 insertions(+), 1342 deletions(-)   # -w 口径
状态分布：35 A / 1 D / 167 M / 0 R

# 预演树
git merge-tree --write-tree --name-only main origin/main
→ 3fbf646c02134de81cde902f9500043e0a77a994
→ CONFLICT (content) × 10

# 静默复核面
comm -12 <(上游改动文件) <(我方改动文件) = 57
```
