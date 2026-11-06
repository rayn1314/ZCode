# v3.17.2 合并：冲突与静默复核面分块清单

> 自动生成。数据源（全部以分叉点 `a60ba6a7` 为 base，**不是** `main..origin/main`——
> 后者会把我们 247 个领先提交反向算成上游改动）：
>
> ```bash
> git -c http.proxy= -c https.proxy= fetch origin --prune
> git merge-tree --write-tree --name-only main origin/main
> git diff --diff-filter=D --name-only a60ba6a7 origin/main
> git diff --name-status -M a60ba6a7 origin/main
> git diff -w --numstat a60ba6a7 origin/main
> ```
>
> 规模一律 `-w` 口径。本轮 `-M` 检测**零重命名**，无需 `diff.renameLimit` 放开。

## 分类统计

| 类型                             | 数量   | 处理基线           |
| -------------------------------- | ------ | ------------------ |
| 内容冲突（content）              | **10** | 逐文件见下         |
| modify/delete 冲突               | 0      | —                  |
| 静默删除（上游删、我方未碰）     | **1**  | 跟随删除，改调用点 |
| 静默复核面（双方都改、自动合并） | **57** | 逐块读整 diff      |
| 上游重命名                       | 0      | —                  |
| 上游新增                         | 35     | 多数直接接受       |
| 上游修改                         | 167    | 多数直接接受       |

---

## 内容冲突（10）

### B4 core（1）

| 文件                                                           | ours      | theirs  | 处理基线                                                     | 备注                                       |
| -------------------------------------------------------------- | --------- | ------- | ------------------------------------------------------------ | ------------------------------------------ |
| `apps/zcode-cli/packages/core/src/runtime/methods/subagent.ts` | +193/-125 | +35/-18 | **语义合并**：保留我方 `createChildSession`，搬上游 4 项语义 | 上游仍 `new AgentRuntime`；见台账 D2/P1/P2 |

### B5 bootstrap（1 + 1 删除）

| 文件                                                          | ours    | theirs   | 处理基线                | 备注                                                                             |
| ------------------------------------------------------------- | ------- | -------- | ----------------------- | -------------------------------------------------------------------------------- |
| `apps/zcode-cli/packages/bootstrap/src/app/session-facade.ts` | +43/-29 | +90/-108 | **按语义重建 close 块** | 上游删 deadline 机制；我方加 `drainMemoryExtractions` + `endSession`。台账 D4/P3 |

**静默删除**

| 文件                                                                      | 我方是否改过 | 我方是否仍引用                          | 处理                                                                               |
| ------------------------------------------------------------------------- | ------------ | --------------------------------------- | ---------------------------------------------------------------------------------- |
| `apps/zcode-cli/packages/bootstrap/src/custom-command-shell-expansion.ts` | 否           | **是**（`custom-command-prompt.ts:13`） | 跟随删除，调用点改到 `@zcode/contracts` 的 `expandCustomCommandPrompt`。台账 D7/P5 |

### B8 desktop（1）

| 文件                                       | ours  | theirs | 处理基线        | 备注                                                            |
| ------------------------------------------ | ----- | ------ | --------------- | --------------------------------------------------------------- |
| `packages/desktop/src/main/unreadBadge.ts` | +1/-3 | +1/-47 | **theirs 为底** | 我方唯一改动是签名压行（纯格式），上游移除托盘红点合成。台账 D6 |

### B9 ui（3）

| 文件                                          | ours     | theirs   | 处理基线                   | 备注                                                                                      |
| --------------------------------------------- | -------- | -------- | -------------------------- | ----------------------------------------------------------------------------------------- |
| `packages/ui/src/embeddedBrowserHelpers.ts`   | +6/-22   | +10/-17  | **theirs 为底 + 回放我方** | 上游把 `BROWSER_LOCAL_PREVIEW_SCHEME` 加进白名单；我方其余改动保留                        |
| `packages/ui/src/v4/ConversationComposer.tsx` | +202/-57 | +3/-1    | **ours 为底 + 接上游**     | 上游新增 `pluginUiSessionId`，与我方 `projectScopeSessionId` **并存**。台账 D5/P11        |
| `packages/ui/src/v4/SessionPane.tsx`          | +206/-75 | +121/-13 | **三方逐段**               | 同上的并存 + 上游 `draftProjectReady` / 插件 UI 注册 / `effectiveSessionId` 系列。台账 D5 |

### B10 docs（4）

| 文件                                                       | ours  | theirs  | 处理基线               | 备注                                                       |
| ---------------------------------------------------------- | ----- | ------- | ---------------------- | ---------------------------------------------------------- |
| `packages/services/src/project-storage/CONTRACT.md`        | +3/-3 | +6/-0   | **手工拼接，两侧都留** | 我方写同根唯一性，上游写创建命令 ID + `0010` 迁移。台账 D9 |
| `docs/claude-code-marketplace-plugin-compat.md`            | +4/-4 | +13/-13 | theirs 为底            | 上游重写字段表 + 表格紧凑写法。台账 D8                     |
| `docs/coding-plan/zcode-official-server-mcp-auth-spec.md`  | +1/-1 | +15/-1  | theirs 为底            | 上游新增 OMCP-SETTINGS 段落                                |
| `docs/testing/conversation-session-e2e-coverage-matrix.md` | +1/-1 | +96/-4  | theirs 为底            | 上游新增 2026-11-03 复验记录                               |

> 说明：后三个文档的「ours」规模在 `-w` 口径下极小（我方只是格式/列宽调整），
> 不加 `-w` 时为 +4/-4、+100/-2 等级——这正是必须用 `-w` 统计的原因。

---

## 静默复核面（57，按块）

**风险标记**：🔴 高（可能语义打架）/ 🟡 中 / ⚪ 低（直接接受）

### B1 root/toolchain（4）

| 文件                         | ours     | theirs  | 风险 | 关注点                                                                                                  |
| ---------------------------- | -------- | ------- | ---- | ------------------------------------------------------------------------------------------------------- |
| `package.json`               | +12/-3   | +1/-1   | ⚪   | 仅版本号 3.17.1→3.17.2                                                                                  |
| `architecture-policy.yaml`   | +501/-12 | +23/-0  | 🟡   | 上游新增 `browser-local-preview` 模块 + `permission-full-access.ts` 根；我方为格式化 + `sessionMailbox` |
| `pnpm-lock.yaml`             | +199/-81 | +16/-37 | ⚪   | 取任一侧后 `pnpm install` 重生成                                                                        |
| `README.md` / `README.en.md` | +70/-0   | +2/-1   | ⚪   | 我方增强清单章节                                                                                        |

### B2 shared（4）

| 文件                                          | ours    | theirs | 风险 | 关注点                                        |
| --------------------------------------------- | ------- | ------ | ---- | --------------------------------------------- |
| `packages/shared/src/zcode-protocol/index.ts` | +221/-7 | +4/-0  | 🟡   | 协议 schema 单一入口，上游 4 行新增需确认落位 |
| `packages/shared/src/index.ts`                | +16/-0  | +2/-0  | ⚪   |                                               |
| `packages/shared/src/channels.ts`             | +6/-0   | +2/-0  | ⚪   |                                               |
| （`subagent-profile*.ts`）                    | 0       | +7/-1  | ⚪   | 无冲突，直接合入；台账 D3                     |

### B3 CLI contracts（2）

| 文件                                       | ours   | theirs | 风险 | 关注点                                                                |
| ------------------------------------------ | ------ | ------ | ---- | --------------------------------------------------------------------- |
| `contracts/src/interfaces/session.port.ts` | +14/-1 | +22/-0 | 🟡   | 上游新增端口成员；我方 14 行新增不得被覆盖（六类缺陷第 2 类：丢声明） |
| `cli/tests/cli.unit.test.ts`               | +2/-2  | +28/-0 | ⚪   | 上游补用例                                                            |

### B5 CLI bootstrap（8）

| 文件                                                                       | ours      | theirs  | 风险 | 关注点                                                                                                       |
| -------------------------------------------------------------------------- | --------- | ------- | ---- | ------------------------------------------------------------------------------------------------------------ |
| `bootstrap/src/app/create-app.ts`                                          | +325/-196 | +0/-4   | ⚪   | 上游仅 −4，纯我方主导                                                                                        |
| `bootstrap/src/subagents.ts`                                               | +45/-0    | +3/-1   | 🔴   | 上游打 `permissionModeRestrictOnly` 标记；我方 45 行新增**不得挤掉该行**                                     |
| `bootstrap/src/zcode-protocol/server-operations.ts`                        | +596/-32  | +82/-19 | 🔴   | 上游改 `initialize` 包裹 + 新增 `resolveLegacyRemoteSessionWorkspace` / `validateSessionActivationWorkspace` |
| `bootstrap/src/zcode-protocol/server.ts`                                   | +42/-0    | +17/-7  | 🟡   |                                                                                                              |
| `bootstrap/src/zcode-protocol/session-residency.ts`                        | +27/-0    | +50/-16 | 🔴   | 常驻/回收，与我方 owner/lease 相邻                                                                           |
| `bootstrap/src/zcode-protocol/v4-bridge.ts`                                | +173/-26  | +6/-2   | 🟡   |                                                                                                              |
| `bootstrap/src/zcode-protocol-v4/v4-gateway.ts`                            | +383/-15  | +5/-2   | 🟡   | CAS 时序用例是既有红（P12）                                                                                  |
| `bootstrap/src/adapters/…/mcp/index.ts` → 实为 `adapters/src/mcp/index.ts` | +34/-6    | +25/-5  | 🟡   | MCP 失败引导相关                                                                                             |

### B5 CLI bootstrap 测试（13）

| 文件                                            | ours     | theirs  | 风险 | 关注点                           |
| ----------------------------------------------- | -------- | ------- | ---- | -------------------------------- |
| `bootstrap/tests/v4-cold-resume.test.ts`        | +309/-13 | +214/-2 | 🔴   | 两侧都大幅扩充冷恢复断言         |
| `bootstrap/tests/session-resident-pool.test.ts` | +171/-0  | +145/-0 | 🔴   | 常驻池生命周期                   |
| `bootstrap/tests/session-facade.test.ts`        | +24/-126 | +0/-36  | 🔴   | 与 `session-facade` 关闭链同源   |
| `cli/tests/cli.unit.test.ts`                    | +2/-2    | +28/-0  | ⚪   |                                  |
| `core/tests/bash-handler.test.ts`               | +29/-7   | +37/-1  | 🟡   | 上游改 shell 解析                |
| `core/tests/subagent-explore.test.ts`           | +133/-7  | +3/-1   | 🟡   | Explore 权限语义变了，断言需对齐 |

### B4 CLI core 源码（5）

| 文件                                         | ours    | theirs | 风险 | 关注点                                                            |
| -------------------------------------------- | ------- | ------ | ---- | ----------------------------------------------------------------- |
| `core/src/runtime/methods/resume.ts`         | +132/-0 | +3/-0  | ⚪   |                                                                   |
| `core/src/runtime/methods/compact-active.ts` | +56/-2  | +8/-2  | 🟡   | 压缩语义                                                          |
| `core/src/runtime/methods/events.ts`         | +17/-1  | +7/-0  | ⚪   |                                                                   |
| `core/src/runtime/types.ts`                  | +81/-0  | +6/-1  | 🟡   | 上游新增 `workspacePath` / `workspaceIdentity` 相关类型需落到这里 |
| `core/src/tool/executor/permission-flow.ts`  | +17/-1  | +6/-1  | 🟡   | 权限流                                                            |

### B7 services（7）

| 文件                                                  | ours      | theirs  | 风险 | 关注点                                                                       |
| ----------------------------------------------------- | --------- | ------- | ---- | ---------------------------------------------------------------------------- |
| `services/src/project-storage/project-repository.ts`  | +50/-0    | +61/-0  | 🔴   | 上游 `reserveCreatedTask` 与我们的同根唯一性校验可能对同一写入裁决冲突（P9） |
| `services/src/project-storage/repository-contract.ts` | +2/-0     | +7/-3   | 🔴   | 与上同源契约                                                                 |
| `services/src/zcode-agent/zcodeAgentService.ts`       | +393/-108 | +55/-8  | 🔴   | 上游重试语义 vs 我方连接健康态自愈（P10）                                    |
| `services/src/zcode-agent/zcodeProtocolClient.ts`     | +38/-4    | +38/-12 | 🟡   |                                                                              |
| `services/src/session/taskIndexRepo.ts`               | +188/-5   | +4/-0   | 🟡   | 任务索引，与我方未读蓝点口径相邻                                             |
| `services/src/node.ts`                                | +96/-9    | +6/-0   | 🟡   | 服务导出面，**漏写即界面失明**                                               |
| `services/src/project-storage/CONTRACT.md`            | +3/-3     | +6/-0   | —    | 见内容冲突                                                                   |

### B8 desktop（4）

| 文件                                 | ours    | theirs  | 风险 | 关注点                                     |
| ------------------------------------ | ------- | ------- | ---- | ------------------------------------------ |
| `desktop/src/main/index.ts`          | +27/-11 | +9/-1   | 🟡   | main 进程入口，不在根 typecheck 覆盖内     |
| `desktop/src/main/desktopTray.ts`    | +7/-3   | +1/-118 | 🟡   | 上游删托盘红点合成，我方加应用名替换（D6） |
| `desktop/electron-builder.config.js` | +20/-1  | +6/-0   | 🟡   | 与我方 Windows bsdtar 打包修复相邻（P17）  |
| `desktop/wdio.conf.ts`               | +3/-1   | +24/-0  | ⚪   |                                            |

### B9 ui（6）

| 文件                                         | ours    | theirs  | 风险 | 关注点                                                 |
| -------------------------------------------- | ------- | ------- | ---- | ------------------------------------------------------ |
| `ui/src/i18n/locales/zh-CN.ts`               | +596/-5 | +40/-0  | 🟡   | 双语文案必须成对，漏一侧即半截英文                     |
| `ui/src/i18n/locales/en-US.ts`               | +628/-5 | +40/-0  | 🟡   | 同上                                                   |
| `ui/src/app-shell/WorkspaceShellLayout.tsx`  | +156/-8 | +52/-0  | 🟡   | 上游曾在此产生大量格式噪音（v3.17.1 实测 4570→760 行） |
| `ui/src/app-shell/AnimatedSidePanePanel.tsx` | +132/-2 | +24/-11 | 🟡   | 与 `SessionPane` 布局相邻                              |
| `ui/src/store/zcodeSessionStoreTypes.ts`     | +2/-0   | +13/-0  | 🟡   | 上游新增 store 字段（插件 UI open request）            |
| `ui/src/v4/…`                                | —       | —       | —    | 见内容冲突                                             |

---

## 三方比对注意事项（阶段 5）

测试红时**默认结论是「测试写于合并之前」**，必须三向比对证明：

```bash
V=v3.17.2; F=<path>
git show origin/main:$F                                          > /tmp/upstream.ts
git show backup/pre-merge-$V:$F                                  > /tmp/pre.ts
git show $(git merge-base backup/pre-merge-$V origin/main):$F    > /tmp/base.ts
diff -u /tmp/upstream.ts /tmp/pre.ts
```

**本轮已可预判的两处必然红**：

1. `bootstrap/tests/session-facade-shutdown.test.ts` —— 用了被上游删除的 `timeoutMs: 25/50`。
   结论：上游刻意变更，改测试对齐新契约（P4）。
2. `core/tests/subagent-explore.test.ts` —— Explore 权限从「固定 yolo」改为「继承父模式」，
   断言必然错位。结论：上游刻意变更，改断言并补一条钉住新契约。
