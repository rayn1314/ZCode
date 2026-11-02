# 上游 v3.17.1 合并台账

> 状态：**决策已定（快照合并），预演完成，执行未开始**。
> 版本：第二版，2026-11-01。
> 基线（merge-base）：`3c5b2276`（上游 v3.16.2 同步点）。
> 上游目标：`a60ba6a7 chore: sync ZCode source`（origin/main，v3.17.1）。
> 本地：`main` 领先基线 **230 个提交**（`7e472319`）。
> 预演方式：`git merge-tree --write-tree --name-only --messages origin/main HEAD`，在对象库试算，
> 未改动工作树、未产生合并提交。
> 配套清单：[merge-3171-conflicts.md](merge-3171-conflicts.md)（218 个 content 冲突的逐文件分块表）。

## 〇、决策记录

### D0 采用快照合并（本轮决定）

- **决策**：把 `origin/main`（v3.17.1）整版本合并进 `main`，不做「只挑几个修复」的定向移植。
- **理由**：
  1. 上游 v3.17.1 修的正是我们踩过的坑（远端身份注册缓存、侧栏只读在线主机、daemon 停止/重启），
     定向移植要自己重写调用点，长期会和上游分叉越来越远。
  2. 上一轮同步的毛病主要来自「合并时没想清楚、边合边发现」，不是「同步本身」；这次先把决策和
     处置方案写死再动手。
  3. 再拖一代，等上游把 P0-2/P1-2 也修完，差异只会更大，冲突面不会变小。
- **代价**：一次性投入约 599 个冲突（381 删除 + 218 内容）+ 1621 个静默删除 + 全量门禁。
- **回滚点**：合并前在本地打 `backup/pre-merge-3171` 分支指向 `7e472319`；合并全程在隔离
  worktree 进行，主工作树不动。

### D1 测试文件：**两层策略**（修订第一版「全部保留」）

第一版写的是「1980 个测试全部保留」。按本轮实测重估后改为分层：

| 层          | 范围                                       | 数量                          | 策略                                       |
| ----------- | ------------------------------------------ | ----------------------------- | ------------------------------------------ |
| T1 我方资产 | 上游删除、但我方改过（modify/delete 冲突） | 381（378 测试 + 3 ui src）    | **必须保留**，随各块一起适配               |
| T2 上游裁剪 | 上游删除、我方从未碰过（静默删除）         | 1621（1602 测试 + 19 非测试） | **先跟随上游删除**，列入平行轨道按模块回补 |

- T1 是「我们写过、改过」的测试，删掉等于主动放弃自己功能的回归保护。实测这 381 个文件
  我方累计改动只有 13,318 行，且 86 个文件 ≤5 行、142 个 6–20 行，适配成本可控。
- T2 是上游开源快照裁剪掉的自家测试，针对的是上游重构前的内部结构。硬恢复会制造数千条与
  本次合并无关的失败，把真问题埋掉。**先删，合并完成后再按模块分批恢复**（见「九、平行轨道 T」）。
- 上游删除的测试集中在 `packages/ui`（1084 个，`packages/ui/test` 从 1146 降到 115），
  其次是 services 321、desktop 255、shared 154。T2 回补优先从 shared/services 做起，ui 放最后。

### D2 E2E 与 fixture：**按上游新路径合并**

- 上游把 `test/e2e/**/manual-review/pending/*.test.ts` 整体提升到了正式目录（去掉 `manual-review/pending`），
  并重写了内容。实测 **73 个我方改过的文件被上游重命名**，其中 35 个新路径本身还是 content 冲突。
- 决策：新路径以 **theirs 为底**，把旧路径上我方的断言差异逐条回放；旧路径随上游删除。
- 理由：上游已经做了同样的「提升」动作，保留旧路径会产生两套重复用例。

### D3 CLI core 运行时：**逐文件三方合并，保留我方语义**

- 31 个 content 冲突，集中在 `core/src/runtime/methods/{subagent,resume,background,turn-model-step}.ts`、
  `core/src/subagent/{runner,completion-notification}.ts`、`core/src/hooks/runner.ts`、`core/src/tool/**`。
- 我方改动占优的文件（ours 为底）：`subagent/runner.ts` +987、`tool/handlers/send-message.ts` +190、
  `runtime/methods/resume.ts` +132、`tool/handlers/agent.ts` +123、`background-notifications.ts` +104。
- 必须保留的语义：子代理终态续跑与跨进程句柄、`<task-notification>` 唯一回传通道、goal 续跑、
  hook trust 持久化、压缩边界、`turn-model-step.ts` 的 reasoning 回放判定。

### D4 v4 网关与常驻池：**保留我方语义**

- `v4-gateway.ts`、`session-residency.ts`、`server.ts`、`v4-bridge.ts`、`server-operations.ts` 为 content 冲突。
- 必须保留：常驻池 `3 / 6 / 30min`、`hasSubscribers` / `hasResidencyBlockingWork` / `hasResidentChildren`
  三道停用闸门、`CommandInbox` 串行 admission、资源采样的 `residentSessions` / `residentSubscribers` 字段。
- `session-residency.ts` 上游 +172/-9、我方 +27/0 → 以 theirs 为底，把 `readResidencyFacts` 的我方增量回放。

### D5 `services/zcodeAgentService.ts`：**theirs 为底 + 回放我方**

- 上游 +868/-220，我方 +297/-50，必须保留本轮新增的 `AGENT_IDLE_TIMEOUT_MS`、
  `idleReclaimRequiresResidentIdle`、`noteResidentState` 接线与资源采样处理。

### D6 根文件：**手工合并，逐项确认**

| 文件                       | 决策                                                                                                                     |
| -------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| `package.json`             | 以上游为底，保留我方脚本：`deploy:wsl-server`、`typecheck:critical`、`architecture:*`、`test*` 全量口径、`knip`、`dep:*` |
| `architecture-policy.yaml` | 以上游为底，重放我方 508 行登记；合并后跑 `pnpm architecture:baseline:update` 重算，改完必须 oxfmt                       |
| `AGENTS.md`                | 保留我方仓库导航/命令表/门禁口径，吸收上游新增段落                                                                       |
| `.husky/pre-push`          | 取 ours（affected 测试口径）                                                                                             |
| `.vscode/settings.json`    | 取 ours                                                                                                                  |
| `NOTICE.md`                | 取 ours（含 fork 声明）                                                                                                  |
| `scripts/*`、`.agents/*`   | 逐文件看，优先保留我方门禁脚本（见 D10）                                                                                 |
| `pnpm-lock.yaml`           | **不手工解**，合并后 `pnpm install` 重新生成                                                                             |

### D7 上游删除的 22 个非测试文件：**19 个保留 ours，3 个跟随上游**

保留（实测仍被引用）：

| 文件                                                                                                                         | 引用数 | 备注                                              |
| ---------------------------------------------------------------------------------------------------------------------------- | ------ | ------------------------------------------------- |
| `ui/src/settings/SettingsMachine.tsx`                                                                                        | 7      | 冲突，保留                                        |
| `ui/src/settings/RemoteMcpSyncDialog.tsx` / `RemoteSkillSyncDialog.tsx`                                                      | 5 / 10 | 冲突，保留                                        |
| `ui/src/settings/RemotePluginSyncDialog.tsx`、`RemoteSkillSync{ResultList,SelectionList,Title}.tsx`、`RemoteSyncActions.tsx` | 2–16   | 保留                                              |
| `ui/src/onboarding/OnboardingWelcomeView.tsx`                                                                                | 3      | 冲突，保留                                        |
| `ui/src/onboarding/OnboardingWelcomeAsciiVisual.tsx`、`remote-connection/RemoteConnectionNavigationDot.tsx`                  | 2 / 5  | 保留                                              |
| `desktop/src/preload/remoteWorkspaceBindBridge.ts`、`desktop/src/renderer/appTelemetryBridge.ts`                             | 3 / 3  | 保留                                              |
| `packages/*/vitest.config.ts`（provider / provider-node / rpc / ui / zcode-server-cli 共 5 个）                              | 8      | 保留：包级 `test` 是裸 `vitest run`，靠它提供别名 |
| `lint-staged.config.mjs`、`scripts/run-lint-staged-vitest.mjs`                                                               | 2 / 2  | 保留：pre-commit 仍引用                           |
| `services/src/project-storage/test-fixture.ts`                                                                               | 13     | 保留：测试引用                                    |

跟随上游删除：`third-party/upstream/noto-sans-sc-5.3.1-LICENSE.txt`（引用 0）。

### D8 上游新增：**直接接受**

新包 `apps/zcode-cli/packages/zcode-site-plugin`、core/bootstrap 新 src、desktop 304 个 E2E、
移动端/Web 远控相关模块，全部接受，不做裁剪。

### D9 `local-ttft` 模块化重构：**跟随上游目录结构**

- 上游把散落的 `local-ttft.ts` / `localTtft.ts` / `localTtftBootstrap.ts` / `localTtftObserver.ts`
  重构为 `local-ttft/` 目录模块（`contract.ts` + `module.ts` + `recorder.ts` / `initialize.ts`）。
- 决策：跟随新结构，把我方在旧文件里的改动迁移到对应新文件；旧路径删除。
- 验收：`local-ttft` 相关单测（bootstrap / desktop / ui 各一组）通过。

### D10 脚本重命名/删除：**保留我方口径**

- 上游删除了 `scripts/run-affected-unit-tests.mjs`、`scripts/affected-unit-test-baseline.mjs`、
  `scripts/run-lint-staged-vitest.mjs`、`lint-staged.config.mjs`，并把 affected 测试改名为
  「engineering tests」（`scripts/run-affected-engineering-tests.mjs`）。
- 注意：`affected-unit-test-baseline.mjs → architecture/default-branch.mjs`（R087）是**误判的重命名**，
  两者内容无关，不要跟着搬。
- 决策：我方 affected 测试与 lint-staged 链路整体保留，`package.json` 里的脚本名不变；
  上游新脚本作为新增文件保留但不接管我方门禁。

## 一、规模总览

| 维度     | 上游（基线→origin/main） | 本地（基线→main）  |
| -------- | ------------------------ | ------------------ |
| 涉及文件 | 5163                     | 3121               |
| 新增 A   | 939                      | —                  |
| 删除 D   | 2002                     | —                  |
| 修改 M   | 1921                     | —                  |
| 重命名 R | 233                      | —                  |
| 提交数   | 1（整版本快照）          | 230                |
| 增删行   | +216,552 / −611,504      | +144,641 / −47,725 |

上游单提交但改动量极大，本质是整版本快照同步，不能用「看提交信息」判断影响面。

## 二、上游差异清单

### 2.1 按模块（文件数）

| 模块                                                            | 文件数 | 备注                                          |
| --------------------------------------------------------------- | ------ | --------------------------------------------- |
| `packages/desktop`                                              | 1515   | 含 304 个新增 E2E、17 个 main、4 个 host      |
| `packages/ui`                                                   | 1442   | 其中 **1084 个是测试**，src 只删 39           |
| `apps/zcode-cli`                                                | 907    | 新增 `zcode-site-plugin` 包、core 21 个新 src |
| `packages/services`                                             | 432    | 321 个测试删除                                |
| `docs`                                                          | 361    | 新增 97                                       |
| `packages/shared`                                               | 249    | 154 个测试删除                                |
| `packages/web`                                                  | 54     |                                               |
| `packages/zcode-server-cli`                                     | 50     |                                               |
| `scripts`                                                       | 43     | affected 测试改名、lint-staged 删除           |
| `packages/server`                                               | 43     |                                               |
| 其余（provider / rpc / client / config / third-party / 根文件） | 约 130 |                                               |

### 2.2 上游删掉了 1980 个测试文件

- 上游删除 2002 个文件 = **1980 个测试 + 22 个非测试**。
- 按模块：ui 1084、services 321、desktop 255、shared 154、web 36、provider-node 31、
  zcode-server-cli 29、server 28、provider 23、rpc 8、client 7、model-option-map 2。
- `packages/ui/test`：基线 1146 → 上游 115（保留的主要是 `manual-review/pending/*.test.mjs` 浏览器用例）。
- 我方现存测试文件 6996 个，上游现存 5270 个。
- 结论：这是**开源快照裁剪测试**，不是「测试被废弃」。对应源码基本都在（ui 只删了 39 个 src）。
  处理策略见 D1。

### 2.3 上游新增（可直接接受）

- `apps/zcode-cli/packages/zcode-site-plugin`（新包，含 skills/commands）。
- `apps/zcode-cli/packages/core/src` 21 个新文件、`bootstrap/src` 33 个。
- `packages/desktop` 304 个 E2E 用例、17 个 main 进程模块。
- 移动端/Web 远控相关：`webRemoteControl*`、`input-prediction`、`resident-rows-range`。

## 三、本地领先差异清单（230 提交）

### 3.1 按类型

| 类型     | 数量 |
| -------- | ---- |
| fix      | 87   |
| feat     | 73   |
| docs     | 33   |
| chore    | 13   |
| perf     | 9    |
| refactor | 6    |
| test     | 3    |
| style    | 3    |
| merge    | 1    |
| build    | 1    |
| revert   | 1    |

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
| `content`       | 218     | 见 4.2                       |
| **合计**        | **599** |                              |

另有 **1621 个文件会被静默删除**（上游删除且我们没碰）：1602 个测试 + 19 个非测试。
这类不会出现在冲突列表里，但会直接消失——**这是本次合并最大的隐形风险**。

### 4.2 content 冲突分类（218）

| 类型                               | 数量 | 处理基线                  |
| ---------------------------------- | ---- | ------------------------- |
| 双方改动相当                       | 95   | 三方逐段                  |
| 我方改动占优（≥3×）                | 45   | ours 为底                 |
| 上游改动占优（≥3×）                | 43   | theirs 为底 + 回放我方    |
| 上游重命名目标（我方改动在旧路径） | 35   | 以新文件为底 + 回放旧路径 |

逐文件表见 [merge-3171-conflicts.md](merge-3171-conflicts.md)。

### 4.3 重命名与搬迁（关键发现）

上游把 `test/e2e/**/manual-review/pending/*.test.ts` 整体提升到了正式目录。
**我方改过的文件中有 73 个被上游重命名**，其中 35 个新路径仍是 content 冲突。

处理原则：旧路径跟随上游删除，新路径以 theirs 为底，回放我方断言差异。
典型相似度 50%–95%，说明上游重写幅度较大，不能直接取 ours。

### 4.4 静默删除（1621）

不会出现在冲突列表里。**执行时必须显式核对**，否则会以为「合并很干净」而丢掉整批文件。
19 个非测试文件的处置见 D7；1602 个测试按 D1 的 T2 层先删后补。

### 4.5 已验证的好消息

- `session-resident-pool.ts` 的 `3 / 6 / 30min` **不会冲突**：基线本来就是 `8 / 16 / 10min`，
  上游没动这三行，我方改动直接保留。试算合并结果确认仍是 `3 / 6 / 30min`。
- 本轮新增的 `resource-sampler.ts` 驻留计数上报、`windowHostControllerService/Projection.ts`
  增量投影、`zcodeAgentProcessManager.ts` 驻留闸门，试算合并均**无冲突**。
  唯一碰到的是 `zcodeAgentService.ts`（content 冲突），需保留我方 `noteResidentState` 接线。
- `packages/services/src/project/index.ts`、`packages/ui/src/project-sidebar/project-tree-reader.ts`
  干净合并 → 上游 P0-1（远端身份注册缓存）与 P1-1（侧栏只读在线主机）**自动到手**。

## 五、问题预处置清单

动手前先把「一定会碰到」的问题和处置写死，避免边合边改主意。

| 编号 | 问题                                                       | 预处置                                                                                                           |
| ---- | ---------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| P1   | 上游删了我方门禁脚本（affected 测试、lint-staged）         | 保留 ours，`package.json` 脚本名不变；不跟随上游改名                                                             |
| P2   | 上游删了 `SettingsMachine`、`Remote*SyncDialog` 等设置组件 | 保留 ours；合并后单独确认上游是否用新设置架构替代，双写问题记录到遗留，不在合并中重构                            |
| P3   | `local-ttft` 被上游改成目录模块                            | 跟随新结构，把旧文件改动迁到 `contract.ts` / `recorder.ts` / `initialize.ts`（D9）                               |
| P4   | `pnpm-lock.yaml` 冲突                                      | 不手工解；取任一侧后 `pnpm install` 重生成，`git diff --stat` 只允许出现预期依赖变化                             |
| P5   | 架构基线漂移                                               | 合并后 `pnpm architecture:baseline:update` 全量重算，逐条复核新增违规；`architecture-policy.yaml` 改完必须 oxfmt |
| P6   | CLI 两套测试目录（`tests` vitest / `test` node:test）      | 合并后确认 `vitest.setup.ts` 仍被引用；`pnpm typecheck:cli` 用 `turbo --concurrency=2`                           |
| P7   | max-lines 准入按「上游快照内容哈希」判定                   | 合并后我方顶破 400 行的文件会掉出准入，先统计清单，再决定拆文件还是登记                                          |
| P8   | 桌面 main/preload/renderer 不在根 typecheck 覆盖内         | 用 `pnpm typecheck:critical` 兜底；合并后基线新增项逐条 review，不直接 `--update` 了事                           |
| P9   | 已知红用例（v4-gateway CAS 时序）                          | 合并前先在基线跑一次记录现状；合并后同口径对比，不把既有红算成本轮回归                                           |
| P10  | 上游新增的 `zcode-site-plugin` 参与构建                    | 跟随上游 `package.json` / workspace 配置，`pnpm install` 后确认包被链接                                          |
| P11  | 合并后 WSL 仍跑旧代码                                      | 门禁通过后必须 `pnpm deploy:wsl-server`，再做一次远程会话冒烟                                                    |
| P12  | 共享工作树被其他会话同时修改                               | 全程在隔离 worktree 执行；合并前确认主工作树无受跟踪改动                                                         |
| P13  | 大量 E2E 依赖真实环境                                      | 合并阶段只做静态检查 + 我方改过的用例选择性跑；全量 E2E 放到门禁阶段单独安排                                     |
| P14  | 上游把 `manual-review/pending` 提升为正式目录              | 旧路径删除、新路径 theirs 为底 + 回放我方断言（D2）；不要两边都留                                                |

## 六、分块执行计划

原则：**自底向上**（基础包 → 运行时 → 服务 → 应用 → UI → 文档），每块独立验收，
前一块不绿不进入下一块。所有块在隔离 worktree `E:\ZCode-sync-3171` 内完成。

| 块  | 范围                      | content | 删除冲突  | 难度   | 关键验收                                    |
| --- | ------------------------- | ------- | --------- | ------ | ------------------------------------------- |
| B0  | 环境与回滚点              | —       | —         | 低     | worktree 干净、备份分支就位                 |
| B1  | 根与工具链                | 8       | 19 非测试 | 中     | `pnpm install`、`check-workspace-freshness` |
| B2  | shared / 基础包           | 4       | 23        | 低     | shared 类型检查                             |
| B3  | CLI contracts             | 5       | —         | 中     | CLI contracts 类型检查                      |
| B4  | CLI core                  | 31      | —         | **高** | core 类型检查 + core 测试                   |
| B5  | CLI bootstrap/adapters    | 18      | —         | **高** | bootstrap 类型检查 + v4 相关测试            |
| B6  | services                  | 11      | 54        | 中     | services 类型检查 + 我方测试                |
| B7  | desktop                   | 75      | 57        | 中     | `typecheck:critical` + 选择性 E2E           |
| B8  | server / zcode-server-cli | 3       | 13+10     | 中     | server-cli 测试（lock 判据必须绿）          |
| B9  | ui / web                  | 25      | 217       | **高** | ui 类型检查 + T1 测试                       |
| B10 | docs                      | 38      | —         | 低     | oxfmt 检查                                  |
| B11 | 全量门禁与部署            | —       | —         | 中     | 全部门禁 + 打包 + WSL 部署 + 远程冒烟       |

### B0 环境与回滚点

- `git branch backup/pre-merge-3171 7e472319`
- `git worktree add E:\ZCode-sync-3171 -b sync/upstream-3171 7e472319`
- 确认主工作树受跟踪改动为空（当前只有未跟踪的 `package-desktop-run2.log`）。
- 退出条件：worktree 内 `git status` 干净，`git log -1` 指向 `7e472319`。

### B1 根与工具链（8 content + 19 非测试删除）

- 文件：`package.json`、`architecture-policy.yaml`、`AGENTS.md`、`NOTICE.md`、
  `.husky/pre-push`、`.vscode/settings.json`、`.agents/skills/architecture-governance/references/rule-catalog.md`、
  `scripts/audit-conversation-session-case-coverage.mjs`。
- 保留：5 个 `vitest.config.ts`、`lint-staged.config.mjs`、`scripts/run-lint-staged-vitest.mjs`、
  我方 affected 测试脚本（D10）。
- 验收：`pnpm install` 成功；`node scripts/check-workspace-freshness.mjs`；`git diff --stat pnpm-lock.yaml` 人工过目。
- 退出条件：lockfile 只含预期变化，`package.json` 脚本表完整（逐条对照本台账 D6）。

### B2 shared / 基础包（4 content）

- `shared/src/workspace-hook-config.ts`、`workspace-hook-digest.ts`、`zcode-protocol-v4/apply.ts`、`command.ts`。
- 全部 ours 为底，吸收上游新增字段/校验。
- 验收：`npx tsc -p packages/shared/tsconfig.json --noEmit`。

### B3 CLI contracts（5 content）

- `hooks/index.ts`、`hooks/workspace-hook-trust.ts`、`interfaces/subagent.port.ts`、`tools/send-message.ts`、
  `tests/workspace-hook-trust.test.ts`。
- 必须保留：SendMessage 三态、hook trust 只允许用户层写。
- 验收：contracts 类型检查 + `workspace-hook-trust.test.ts`。

### B4 CLI core（31 content）

按主题分四组处理：

1. **子代理**：`subagent/runner.ts`、`subagent/completion-notification.ts`、`runtime/methods/{subagent,background,background-notifications}.ts`、
   `tool/handlers/agent.ts`、`tool/executor/background-tasks.ts` 及相关测试。
2. **hook**：`hooks/runner.ts`。
3. **上下文与压缩**：`context/{dynamic-sections,types}.ts`、`context/sections/env-info.ts`、
   `runtime/methods/turn-model-step.ts`、`agent/{session-history-hydrator,read-file-state-hydrator}.ts`。
4. **工具执行**：`tool/executor/{call-runner,errors}.ts`、`tool/types.ts`、`tool/handlers/{edit,send-message}.ts`。

- 验收：core 类型检查 + `packages/core/tests` 相关用例。

### B5 CLI bootstrap/adapters（18 content）

按主题分三组：

1. **v4 网关与常驻**：`v4-gateway.ts`、`session-residency.ts`、`server.ts`、`v4-bridge.ts`、
   `server-operations.ts`、`commands/handlers/session-flow.ts`。
2. **应用装配**：`app/create-app.ts`、`app/session-facade.ts`、`app/workflow-concurrency-governor.ts`。
3. **adapters**：`config/schema.ts`、`context/{git-snapshot,index}.ts`、`logging/index.ts`、`mailbox/index.ts`。

- 验收：bootstrap/adapters 类型检查 + `session-facade` / `v4-native-commands` / `session-persistence` 测试。

### B6 services（11 content）

- `zcodeAgentService.ts`（D5）、`project-storage/{CONTRACT.md,contract.ts}`、`paths.ts`、
  `commands/commandsService.ts`、`setting/settingService.ts`、`skills/skillsService.ts`、
  `mcp-sync` / `plugin-sync` / `settings-sync` / `skill-sync` 四个同步服务。
- 验收：services 类型检查 + 我方 T1 测试。

### B7 desktop（75 content）

分三组：

1. **src（6）**：`host/sourceServerConnectionManager.ts`、`main/{appARMSBootstrap,desktopRemoteSessions}.ts`、
   `main/mcpUserDirectory/index.ts`、`main/webRemoteControlSharedHostAttachments.ts`、
   `renderer/src/remoteWorkspaceSessionServices.ts`。
2. **构建配置（2）**：`vite.config.ts`、`electron-builder.config.js`。
3. **E2E 与 fixture（67）**：按 D2 处理上游的提升重命名。

- 必须保留：`windowHostController*`、`windowRemoteConnectionRegistry`、`preload/remoteWorkspaceBindBridge`、
  `renderer/appTelemetryBridge`。
- 验收：`pnpm typecheck:critical`；我方改过的 E2E 选择性跑。

### B8 server / zcode-server-cli（3 content）

- `zcode-server-cli/src/runtime/lock.ts`：**必须保留 boot_id + starttime 精确判据**。
- `packages/server/src/source-server/transportAdapter.ts`。
- `zcode-server-cli/src/packaging/stageRemoteAssetsCli.ts`：保留 `ZCODE_REMOTE_ASSET_LOCAL_DIR`。
- 验收：`packages/zcode-server-cli/test`（含 `lock.test.ts`）。

### B9 ui / web（25 content）

分四组：

1. **i18n**：`en-US.ts`、`zh-CN.ts`（两侧 key 必须同步）。
2. **会话面板**：`SessionPane.tsx`、`ConversationComposer.tsx`、`ConversationTimeline.tsx`、
   `V4ChatPane.tsx`、`WorkbenchPane.tsx`、find/navigator 系列。
3. **设置**：`SubagentsSection.tsx`（上游重写，回放我方「继承父会话」等改动）、`SettingsPage.tsx`、
   `settingsPageConfig.ts`、`AutomationEditView.tsx`、`mcpStore.ts`。
4. **入口与侧栏**：`Root.tsx`、`OnboardingDialog.tsx`、`project-sidebar/remote-navigation.ts`、
   `ChatPromptEditor.tsx`、`chatPlaceholder.ts`、`AnimatedSidePanePanel.tsx`。

- 必须保留：SessionPane 的两道闸门、子代理面板输入形态、辅助对话入口。
- 验收：ui 类型检查 + T1 测试。

### B10 docs（38 content）

- 全部取并集：上游新增章节 + 我方 fork 文档。我方独有文档（`docs/upstream/*`、fork 增强清单）原样保留。
- 验收：`npx oxfmt --check`（只针对改动文件）。

### B11 全量门禁与部署

按顺序执行，任一失败停下修：

1. `pnpm install`
2. `pnpm typecheck`
3. `pnpm typecheck:critical`（先看基线新增项，再决定是否 `--update`）
4. `pnpm typecheck:cli`（`turbo run typecheck --concurrency=2`）
5. `pnpm lint`
6. `npx oxfmt --check --threads=2`
7. `pnpm architecture:check` + `pnpm architecture:baseline:update`
8. 受影响单测
9. 桌面打包 + `pnpm deploy:wsl-server` + 远程会话冒烟

## 七、执行方式

1. 在隔离 worktree 内 `git merge --no-commit origin/main`，一次性产生全部冲突。
2. 按块处理：`git checkout --conflict=diff3 -- <paths>` 取带 base 的冲突标记 → 人工合并 →
   `git add <paths>` → 跑该块验收 → 在 worktree 根的 `.merge-progress.md`（不提交）打勾。
3. 全部块处理完后，统一提交一个 merge commit（冲突未全部解决前无法分段提交，这是 git 的限制）。
4. 提交后做 B11 全量门禁；失败项回到对应块修，修完追加普通提交。
5. 门禁全绿后，把 `main` 快进到 `sync/upstream-3171`，删除隔离 worktree。

## 八、平行轨道 T：测试回补（不阻塞主合并）

- **T1（381 个）**：随 B3/B4/B5/B6/B7/B9 一起适配，属于主合并的一部分。
- **T2（1602 个）**：合并提交完成后再分批恢复，顺序：
  1. `shared` / `rpc` / `client` / `provider`（底层，154 + 小头）
  2. `services`（321）
  3. `desktop`（255）
  4. `ui`（1084，最后做，工作量最大）
- 恢复方式：`git checkout 3c5b2276 -- <paths>` 取回基线版本，再按新 API 适配。
- 每批恢复后单独跑该包测试，失败项分「API 变更」与「行为变更」两类记录；行为变更必须单独复核，
  不允许为了让测试变绿而改断言。

## 九、回滚与止损

| 场景                     | 处置                                                                 |
| ------------------------ | -------------------------------------------------------------------- |
| 合并过程中发现方案不可行 | 直接删掉隔离 worktree；主工作树和 `main` 从未被改动                  |
| 合并提交后门禁大面积失败 | `git reset --hard backup/pre-merge-3171`（仅在隔离分支上），重开一轮 |
| 已快进 main 后发现问题   | `git reset --hard backup/pre-merge-3171` 回到合并前；`main` 尚未推送 |
| 上游在合并途中又发新版本 | 不追。本轮锁死 `a60ba6a7`，新版本另开一轮                            |

## 十、风险与遗留

1. **T2 测试回补是最大不确定项**：1602 个测试要按新 API 适配，工作量未知。但它不阻塞主合并，
   可以先交付功能、再逐步补测试。
2. **静默删除不可见**：1621 个文件不会出现在冲突列表里，必须靠 D7 的显式保留清单兜住。
3. **73 个重命名搬迁**：上游重写幅度大（相似度 50%–95%），回放我方断言时容易漏。
   每个文件都要 diff 旧路径（HEAD）与新路径（合并结果）确认没有丢掉我方场景。
4. **`architecture-policy.yaml` 重放**：508 行登记容易漏项，合并后必须用
   `pnpm architecture:check` 逐模块确认，而不是只看基线更新成功。
5. **本次预演只做静态冲突试算**，未评估运行时行为差异；打包后仍需远程会话冒烟（P11）。
6. **未决**：上游删掉 `SettingsMachine` 说明其设置页结构可能重构；我方保留旧组件后是否与上游
   新设置结构双写，需要在 B9 完成后单独评估（不在本轮合并中重构）。

## 十一、执行结果（2026-11-01 落地）

### 提交

| 提交       | 内容                                        |
| ---------- | ------------------------------------------- |
| `57e92cf7` | 上游 v3.17.1 快照合并本体（599 处冲突落定） |
| `99e3f0d4` | 合并后拼接缺陷修复与门禁转绿                |

### 决策落地差异（相对第五节）

- **D4 数据同步改为「整体采用上游 data-sync」**：上游 v3.17.1 自带同一能力（设备同步状态 +
  用户配置同步 + 入口 UI + E2E），fork 的 `Remote*SyncDialog` 栈属并行实现。为守住「同一能力
  只有一条写入路径」，删除 7 个源文件、2 个单测、1 个 E2E，接线统一到 `data-sync`。
- **D1 测试策略按实际执行**：本轮只恢复被上游改名/移动的 E2E（73 个 rename 目标）与门禁
  必需的测试文件；其余裁剪测试进入 T2 轨道，与本次合并并行跟进。
- **T2 新增前提**：上游 v3.17.1 起根 `vitest.config.ts` 只跑 `scripts/engineering-test-files.json`
  清单（157 个），**不再发现 `packages/\*/test/**` 的 App 业务单测\*\*。恢复 App 单测执行
  需要在根配置补一个 project，属于 T2 的前置步骤。

### 合并期发现的结构性缺陷（已在 `99e3f0d4` 修复）

1. `core/runtime/methods/subagent.ts`：上游 resume/persist 块被整段重复插入（64 行），
   会重复落库并二次 `notifySessionReady`；同时 `ownedRuntimes` 只被 delete 未声明。
2. `bootstrap/app/session-facade.ts`：`close` 主体错位——`closeSessionResources` 落进
   dwf 分支，`closableSessionStore` 声明丢失。
3. `bootstrap/app/workflow-concurrency-governor.ts`：两套 `tryAdmit`/`admit` 并存。
4. `core/agent/read-file-state-hydrator.ts`：上游主循环 + fork 旧函数并存。
5. `ui/v4/useConversationTimelineFind.ts`：上游分区签名 + fork 数组实现并存。
6. `desktop/host/sourceServerConnectionManager.ts`、`ui/project-sidebar/remote-navigation.ts`：
   类型收窄跨 await 失效。
7. `bootstrap/zcode-protocol/server-operations.ts`：把 `createRecord` 拆成
   `createSessionRecordShell` 时漏掉了原体的 `context.sessions.set(sessionId, record)`。
   进程级会话表因此恒为空，create/resume 本身成功但后续 v4 订阅拿不到 record，统一报
   `Session runtime unavailable after initialization`——本地 CLI 只能用 0.17.1 仓库构建，
   表现为新建会话与历史会话发送全部失败（远端跑 3.16.2 发布版不受影响）。
   2026-11-02 修复：登记收口到 shared shell，子代理路径复用同一写路径；
   `session-resident-pool.test.ts` 集成用例已验证：去掉该登记 7 条转红、恢复后 167 条全绿。
8. `desktop/vite.config.ts`：定义了 `defineConfig(({ mode }) => ...)`，却沿用上游的
   `command === "serve"` 判定，`command` 未声明 → 任何桌面构建（含 `pnpm package:desktop`）
   都会在 vite 加载配置报 `ReferenceError: command is not defined`。静态 typecheck 不覆盖
   vite 配置文件，所以合并门禁没拦住。2026-11-02 修复：签名补齐为 `({ command, mode })`。
9. `adapters/src/mailbox/index.ts`：上游为重放旧 Host 已落库的 `session_*` mailbox 加了
   `(?:sess|session)_` 本地白名单，但合并后的 `sessionDir()` 仍在调用 `@zcode/shared` 的
   严格校验（只认 `sess_`），本地常量成了死代码 → 旧会话的 mailbox 消息 drain 直接抛
   `Invalid session id`。2026-11-02 修复：`sessionDir()` 改用本地白名单，与上游一致。

### 保留 fork 语义（明确不跟随上游）

| 主题               | 上游做法                      | fork 做法与理由                                                        |
| ------------------ | ----------------------------- | ---------------------------------------------------------------------- |
| 空 completion 判据 | 额外要求 `isZeroUsage(usage)` | 不要求：usage 记的是计费，截断流照样带 token，加上会漏判「截断但计费」 |
| 记忆根寻址         | `workspaceIdentity` 优先      | 只认工作目录：identity 含 installationId，重装 server 会换空库         |
| 工作区 hook 变体   | 只有 command / process        | 保留 http / mcp_tool；data-sync 身份键补 url 与 server+tool，避免折叠  |
| Onboarding 欢迎页  | 已删除                        | 保留 fork 入口页；首步按钮沿用上游 `onCancelFirstStep`（关闭）         |

### 门禁结果（隔离 worktree `E:\ZCode-sync-3171`）

| 门禁                                            | 结果                                          |
| ----------------------------------------------- | --------------------------------------------- |
| `pnpm typecheck`                                | 通过（0 error）                               |
| `pnpm typecheck:critical`                       | 通过（基线收敛到 2 条）                       |
| `pnpm typecheck:cli`（turbo `--concurrency=2`） | 通过（34/34）                                 |
| `pnpm lint`                                     | 通过（0 error，107 warning）                  |
| CLI `pnpm lint`                                 | 通过（0 error，90 warning，5 项上游存量准入） |
| `npx oxfmt --check --threads=2`                 | 通过（9085 文件）                             |
| `pnpm architecture:check`                       | 通过（0 violation）                           |

### 遗留（分类）

**必须做，归本轮收尾**：合回 main；`pnpm deploy:wsl-server` 后做远程会话冒烟；
桌面端 dev 启动一次确认 onboarding / 设置页数据同步分区可用。

**已排期，T2 轨道**：恢复 App 业务单测执行（根 vitest 补 project）；按模块恢复被上游裁剪的
测试文件；清理随 `Remote*SyncDialog` 一起失效的 i18n 键。

**等上游**：`packages/*/test/**` 不再纳入根单测是上游的取舍，恢复方式由我们补 project 实现，
不需要上游改动。
