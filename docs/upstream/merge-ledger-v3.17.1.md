# 上游 v3.17.1 合并台账（预演）

> 状态：**预演完成，尚未执行合并**。
> 日期：2026-10-31。
> 基线（merge-base）：`3c5b2276`（上游 v3.16.2 同步点）。
> 上游目标：`a60ba6a7 chore: sync ZCode source`（origin/main，v3.17.1）。
> 本地：`main` 领先基线 **225 个提交**。
> 预演方式：`git merge-tree --write-tree --messages origin/main HEAD`，在对象库试算，
> 未改动工作树、未产生合并提交。

## 一、规模总览

| 维度     | 上游（基线→origin/main） | 本地（基线→main）  |
| -------- | ------------------------ | ------------------ |
| 涉及文件 | 5163                     | 3119               |
| 新增 A   | 939                      | —                  |
| 删除 D   | 2002                     | —                  |
| 修改 M   | 1921                     | —                  |
| 重命名 R | 301                      | —                  |
| 提交数   | 1（整版本快照）          | 225                |
| 增删行   | +205,625 / −600,577      | +143,833 / −47,724 |

上游单提交但改动量极大，本质是整版本快照同步，不能用「看提交信息」判断影响面。

## 二、上游差异清单

### 2.1 按模块（文件数）

| 模块                                                            | 文件数 | 备注                                          |
| --------------------------------------------------------------- | ------ | --------------------------------------------- |
| `packages/desktop`                                              | 1515   | 含 304 个新增 E2E、17 个 main、4 个 host      |
| `packages/ui`                                                   | 1442   | 其中 **1057 个是测试**，src 只删 39           |
| `apps/zcode-cli`                                                | 907    | 新增 `zcode-site-plugin` 包、core 21 个新 src |
| `packages/services`                                             | 432    | 大量测试删除                                  |
| `docs`                                                          | 361    | 新增 97                                       |
| `packages/shared`                                               | 249    | 测试删除为主                                  |
| `packages/web`                                                  | 54     |                                               |
| `packages/zcode-server-cli`                                     | 50     |                                               |
| `scripts`                                                       | 43     |                                               |
| `packages/server`                                               | 43     |                                               |
| 其余（provider / rpc / client / config / third-party / 根文件） | 约 130 |                                               |

### 2.2 最需要警惕的一条：上游删掉了 1980 个测试文件

- 上游删除 2002 个文件 = **1980 个测试 + 22 个非测试**。
- `packages/ui`：基线 1080 个测试 → 上游只剩 **1 个**。
- 对应源码基本都在（ui 只删了 39 个 src 文件）。
- 结论：这是**开源快照裁剪测试**，不是「测试被废弃」。上游保留下来的 1763 个测试集中在
  `apps/zcode-cli`(944) 与 `packages/desktop`(799)。

### 2.3 上游新增（可直接接受）

- `apps/zcode-cli/packages/zcode-site-plugin`（新包，含 skills/commands）。
- `packages/core/src` 21 个新文件、`packages/bootstrap/src` 33 个。
- `packages/desktop` 304 个 E2E 用例、17 个 main 进程模块。
- 移动端/Web 远控相关：`webRemoteControl*`、`input-prediction`、`resident-rows-range`。

## 三、本地领先差异清单（225 提交）

### 3.1 按类型

| 类型                                  | 数量 |
| ------------------------------------- | ---- |
| fix                                   | 86   |
| feat                                  | 71   |
| docs                                  | 31   |
| chore                                 | 13   |
| perf                                  | 9    |
| refactor                              | 6    |
| test / style / build / merge / revert | 9    |

### 3.2 按主责目录（取每个提交改动最多的目录）

| 目录                | 提交数 |
| ------------------- | ------ |
| `apps/zcode-cli`    | 110    |
| `packages/ui`       | 48     |
| `packages/services` | 23     |
| `packages/desktop`  | 12     |
| `packages/shared`   | 4      |
| `docs` / README     | 8      |
| 其余                | 20     |

### 3.3 主题分布（提交 scope）

`subagent` 48、`ui` 35、`services` 10、`settings` 9、`session` 8、`cli` 8、`desktop` 7、
`core` 7、`hooks` 6、`compact` 6、`identity` 5、`usage-ledger` 3、`server` 3、`host` 3、
`goal` 3、`bootstrap` 3，其余零散。

即：本地增量以**子代理运行时、UI、跨环境设置同步、压缩/分叉、远端身份与重连**为主线。

## 四、冲突预演结果

### 4.1 总量

| 冲突类型        | 数量    | 构成                         |
| --------------- | ------- | ---------------------------- |
| `modify/delete` | 381     | 378 个测试文件 + 3 个 ui src |
| `content`       | 217     | 见 4.2                       |
| **合计**        | **598** |                              |

另有 **1621 个文件会被静默删除**（上游删除且我们没碰）：1602 个测试 + 19 个非测试。
这类不会出现在冲突列表里，但会直接消失——**这是本次合并最大的隐形风险**。

### 4.2 content 冲突分布

| 模块                        | 数量 | 主要内容                                                                                                                                                      |
| --------------------------- | ---- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `packages/desktop`          | 74   | 44 个 E2E 用例 + 24 个 fixture + 6 个 src + 2 个构建配置                                                                                                      |
| `apps/zcode-cli`            | 54   | core 运行时（subagent / goal / hooks / compact）、v4-gateway、server、session-residency                                                                       |
| `docs`                      | 38   | 双方都改过的说明文档                                                                                                                                          |
| `packages/ui`               | 25   | 侧栏、会话面板、设置                                                                                                                                          |
| `packages/services`         | 11   | `zcodeAgentService`、project-storage、各 sync 服务                                                                                                            |
| `packages/shared`           | 4    | hook 配置/digest、v4 apply/command                                                                                                                            |
| `packages/zcode-server-cli` | 2    | stageRemoteAssetsCli、runtime/lock                                                                                                                            |
| 根文件                      | 9    | `package.json`、`architecture-policy.yaml`、`AGENTS.md`、`NOTICE.md`、`.husky/pre-push`、`.vscode/settings.json`、`.agents/*`、`scripts/*`、`packages/server` |

### 4.3 人工工作量

触及这 217 个 content 冲突文件的本地提交共 **135 个**。逐文件三方合并是本次合并的
主要人力成本。

### 4.4 已验证的好消息

- `session-resident-pool.ts` 的 `3 / 6 / 30min` **不会冲突**：基线本来就是 `8 / 16 / 10min`，
  上游没动这三行，我方改动直接保留。试算合并结果确认仍是 `3 / 6 / 30min`。
  （更正：此前口头判断「上游把值改成 8/16、合并会被改回去」是错的，以本台账为准。）
- 本轮新增的 `resource-sampler.ts` 驻留计数上报、`windowHostControllerService/Projection.ts`
  增量投影、`zcodeAgentProcessManager.ts` 驻留闸门，试算合并均**无冲突**。
  唯一碰到的是 `zcodeAgentService.ts`（content 冲突），需保留我方 `noteResidentState` 接线。

## 五、决策清单

### D1 测试文件：**全部保留**（最高优先）

- 决策：不接受上游对 1980 个测试的删除。合并后立即恢复全部测试文件。
- 做法：合并完成后
  `git checkout HEAD -- <上游删除的全部测试路径>`，覆盖 1602 个静默删除 + 378 个冲突文件。
- 理由：我们的 `pre-push`、`test:unit`、`architecture:check` 都依赖这套测试；上游是快照裁剪，
  源码仍在，删测试等于主动放弃回归保护。
- 代价：保留的测试要适配上游 API 变化，预计集中在 `ui` / `services` / `shared`。

### D2 E2E 与 fixture（desktop 74 个 content）：**保留 ours**

- 44 个 E2E 用例与 24 个 fixture 是我方自建场景，上游同期也新增了 304 个 E2E。
- 决策：文件取 ours；若上游 fixture schema 有新增必填字段，按新 schema 补字段后再跑。

### D3 CLI core 运行时（54 个 content）：**逐文件三方合并**

- 涉及 `core/src/runtime/methods/{subagent,turn-model-step,resume,background}.ts`、
  `core/src/subagent/{runner,completion-notification}.ts`、`core/src/hooks/runner.ts`、
  `contracts/src/hooks/workspace-hook-trust.ts`、`contracts/src/tools/send-message.ts` 等。
- 原则：**吸收上游重构，保留我方语义**（子代理续跑/跨进程句柄、goal、hook trust、压缩边界、
  SendMessage 三态）。
- 逐文件合并后必须重跑对应单测（`packages/core/tests`、`packages/bootstrap/tests`）。

### D4 v4 网关与常驻池：**保留我方语义**

- `v4-gateway.ts`、`session-residency.ts`、`server.ts`、`v4-bridge.ts` 为 content 冲突。
- 上游改动以 `acquireOperation` 签名/格式化、订阅与记录释放路径为主，无行为冲突。
- 决策：以 ours 为底，吸收上游新增的接口与释放时序；`3/6/30min` 与驻留回收闸门必须保留。

### D5 `services/zcodeAgentService.ts`：**ours 为底 + 上游新增**

- 必须保留本轮新增的 `noteResidentState` 接线、`AGENT_IDLE_TIMEOUT_MS`、`idleReclaimRequiresResidentIdle`。
- 上游在同文件新增的能力一并吸收。

### D6 根文件：**手工合并，逐项确认**

| 文件                       | 决策                                                                                                    |
| -------------------------- | ------------------------------------------------------------------------------------------------------- |
| `package.json`             | 以上游为底，保留我方脚本：`deploy:wsl-server`、`typecheck:critical`、`architecture:*`、`test*` 全量口径 |
| `architecture-policy.yaml` | 以上游为底，重放我方 508 行登记；合并后跑 `pnpm architecture:baseline:update` 重算                      |
| `AGENTS.md`                | 保留我方仓库导航/命令表/门禁口径，吸收上游新增段落                                                      |
| `.husky/pre-push`          | 取 ours（我们的 affected 测试口径）                                                                     |
| `.vscode/settings.json`    | 取 ours                                                                                                 |
| `NOTICE.md`                | 取 ours（含 fork 声明）                                                                                 |
| `scripts/*`、`.agents/*`   | 逐文件看，优先保留我方门禁脚本                                                                          |
| `pnpm-lock.yaml`           | **不手工解决**，合并后 `pnpm install` 重新生成                                                          |

### D7 上游删除的 22 个非测试文件：**默认保留 ours**

已确认这些文件在我们这边**仍被引用**（引用文件数）：

| 文件                                                                                                        | 引用数 | 决策                                                                                                   |
| ----------------------------------------------------------------------------------------------------------- | ------ | ------------------------------------------------------------------------------------------------------ |
| `ui/src/settings/SettingsMachine.tsx`                                                                       | 7      | 保留                                                                                                   |
| `ui/src/settings/RemoteSkillSyncDialog.tsx`                                                                 | 10     | 保留（冲突）                                                                                           |
| `ui/src/settings/RemoteMcpSyncDialog.tsx`                                                                   | 5      | 保留（冲突）                                                                                           |
| `ui/src/settings/RemotePluginSyncDialog.tsx`                                                                | 6      | 保留                                                                                                   |
| `ui/src/settings/RemoteSkillSync{ResultList,SelectionList,Title}.tsx`、`RemoteSyncActions.tsx`              | —      | 保留                                                                                                   |
| `ui/src/onboarding/OnboardingWelcomeView.tsx`                                                               | 3      | 保留（冲突）                                                                                           |
| `ui/src/onboarding/OnboardingWelcomeAsciiVisual.tsx`、`remote-connection/RemoteConnectionNavigationDot.tsx` | —      | 保留                                                                                                   |
| `desktop/src/preload/remoteWorkspaceBindBridge.ts`                                                          | 2      | 保留                                                                                                   |
| `desktop/src/renderer/appTelemetryBridge.ts`                                                                | 2      | 保留                                                                                                   |
| `packages/*/vitest.config.ts`（5 个）                                                                       | —      | **保留 ours**：这些包的 `test` 脚本是裸 `vitest run`，靠包级配置提供别名；删掉后只剩默认配置，会丢别名 |
| `lint-staged.config.mjs`、`scripts/run-lint-staged-vitest.mjs`                                              | —      | 先确认 `package.json` 的 lint-staged 配置同步移除，再跟随上游删除                                      |
| `third-party/upstream/noto-sans-sc-5.3.1-LICENSE.txt`                                                       | —      | 跟随上游                                                                                               |
| `services/src/project-storage/test-fixture.ts`                                                              | —      | 跟随上游（若测试引用再恢复）                                                                           |

### D8 上游新增：**直接接受**

新包、新 src 文件、新 E2E 全部接受，不做裁剪。

## 六、执行顺序（建议）

1. 在隔离 worktree 执行（如 `E:\ZCode-sync-3171`），不动主工作树。
2. `git merge origin/main`，先处理 D6 根文件与 D7 非测试删除。
3. 按 D1 一次性恢复全部测试文件（`git checkout HEAD -- <测试路径清单>`）。
4. 按 D3/D4/D5 逐文件处理 217 个 content 冲突（建议按模块分批：cli → services → shared → desktop → ui → docs）。
5. `pnpm install` 重生成 lockfile。
6. `pnpm architecture:baseline:update` 重算架构基线。
7. 门禁：`pnpm typecheck` → `pnpm typecheck:cli` → `pnpm lint` → 受影响单测 → 全量 `pnpm test`。
8. 桌面打包 + WSL server 重新部署（`pnpm deploy:wsl-server`）后做一次远程会话冒烟。

## 七、风险与遗留

1. **测试适配是最大不确定项**：保留 1980 个测试后，与新 API 不一致的数量未知，需在合并后
   按模块统计失败面。这是本次合并能否按期完成的关键。
2. **静默删除不可见**：1621 个文件不会出现在冲突列表里，必须靠第 3 步的显式恢复兜住，
   否则会以为「合并很干净」而丢掉整批测试。
3. **301 个重命名**可能改变我方 import 路径，需在全量 typecheck 后逐一确认。
4. 上游删除 `SettingsMachine` 等设置态机，说明其设置页结构可能重构；我方保留旧文件后，
   需确认与上游新增的设置结构不产生双写。
5. 本次预演未评估**运行时行为差异**（只做静态冲突试算），打包后仍需远程会话冒烟。
