---
name: upstream-snapshot-merge
description: 把官方上游整版本快照合并进 ZCode fork 时使用（触发词：同步上游、合并上游大版本、upstream sync、vX.Y.Z 快照合并、合并预演、分块决策、合并台账）。覆盖：要不要跟的取舍判断、只读预演与冲突盘点、决策与问题预处置台账、分块执行顺序、合并产物六类结构缺陷、测试红的归属判定、门禁分级、合回 main 与部署。不适用于普通分支合 main（用 merge-large-branch-to-main）、小规模冲突（用 resolve-merge-conflicts）、PR review。
---

# 上游快照合并（ZCode fork）

本仓库每个上游大版本都要走一遍这条流程。**核心不是"怎么解冲突"，而是"动手前就把冲突、代价、处置方案想死"**——上一轮同步出问题，根因都是"边合边发现"，不是"同步本身"。

## 铁律（五条，违反任一条就停下来重做）

1. **先预演，后动手。** 没拿到冲突总量、分类、删除面、静默复核面之前，不改一行代码。
2. **分块决策。** 冲突按模块切成 B0–Bn，自底向上（基础包 → 运行时 → 服务 → 应用 → UI → 文档），**前一块门禁不绿不进入下一块**。
3. **提前把问题想死。** 动手前逐条列"一定会碰到的问题 + 预处置"，写进台账。禁止在合并中途改主意。
4. **台账先于代码。** 决策、预处置、分块、验收标准、遗留分类全部落盘 `docs/upstream/merge-ledger-<version>.md`，先有台账再开工。
5. **回合内不改主意。** 预处置写死了就是写死了；执行中发现预处置错了，先记录下来、按原方案走完该块，再统一修订，不要边执行边推翻。

## 阶段 0：要不要跟（先算账，别默认"跟上就是对的"）

回答三个问题再决定路线：

1. **上游这次改的，是不是我们踩过的坑？**（例：v3.17.1 修的正是远端身份注册缓存、侧栏只读在线主机、daemon 停止/重启——这是我们报过的 bug，跟的价值就明确）
2. **定向移植 vs 快照合并？** 定向移植要先自己重写调用点，长期与上游越来越远，且上游 API 一改名就崩。除非差异面极小（<50 冲突）或上游改动与我们无交集，默认**快照合并**。
3. **再拖一代会不会更省？** 通常不会：差异只会更大、冲突面不会变小。但若上游正在重构同一片区域（例：v3.16.2 换掉整个 project 模型），也可选择"等它重构完再跳"。

结论写进台账「〇、决策记录」D0，含：决策、理由、代价（冲突数+门禁量级）、回滚点。

## 阶段 1：预演（只读，绝不碰主工作树）

```bash
# 1. 拉上游（本机 git 代理常没开）
git -c http.proxy= -c https.proxy= fetch origin

# 2. 冲突预演：只读，写出 tree 但不落工作树
git merge-tree --write-tree --name-only main origin/main

# 3. 冲突分类（三档，处置完全不同）
git diff --diff-filter=D --name-only main origin/main   # 上游删除面
git diff --name-status -M main origin/main              # 重命名/搬迁（关键：别当删除+新增处理）

# 4. 我方领先差异清单
git log --oneline origin/main..main

# 5. 规模统计 —— 必须用 -w 口径
git diff -w --numstat main origin/main
```

**四条硬规矩：**

- **统计一律 `-w`。** 上一次合并 `pnpm fmt` 留下的格式噪音会被算成本地改动（实测 `WorkspaceShellLayout.tsx` 全量 4570 行 → `-w` 后 760 行）。不除空白的数字全是虚高。
- **重命名必须先看 `-M`。** 上游把文件挪目录时，`git` 会报成"一边删一边增"，按删除处理会丢我方改动、按新增处理会出现双份实现。
- **冲突分四类记数**：content 冲突 / modify-delete 冲突 / 静默删除（上游删、我方没碰）/ 静默复核面（双方都改但自动合并，git 不报冲突却可能语义打架）。第四类是**最危险的**，必须单列清单人工过一遍。
- **判"有没有某类文件变化"别写锚定正则。** 本机 `grep -E "(^|/)x$"` 会静默匹配不到（ugrep 的 `^` 放在分组分支里不算锚点），给出看起来像铁证的"没有"。用 `git diff --name-only -- <pathspec>` 或逐条 `git diff --quiet`。

### 测试文件要分层，不是"全保留"

上游开源快照会裁掉大量自家测试。逐文件查证归属后分两层：

| 层          | 判据                                           | 数量级（v3.17.1 实测）        | 策略                                         |
| ----------- | ---------------------------------------------- | ----------------------------- | -------------------------------------------- |
| T1 我方资产 | 上游删除，但我方**改过**（modify/delete 冲突） | 381（378 测试 + 3 ui src）    | **必须保留**，随各块适配                     |
| T2 上游裁剪 | 上游删除，我方**从未碰过**（静默删除）         | 1621（1602 测试 + 19 非测试） | **先跟随上游删除**，合并完成后按模块分批回补 |

T1 删掉等于主动放弃自己功能的回归保护；T2 硬恢复会造出数千条与本次合并无关的失败，把真问题埋掉。T2 回补优先从 `shared` / `services` 做起，`ui` 放最后（上游裁得最狠，v3.17.1 时 `packages/ui/test` 从 1146 降到 115）。

## 阶段 2：写死决策、预处置、分块（先有台账再开工）

台账路径 `docs/upstream/merge-ledger-<version>.md`，固定九节：

```
〇、决策记录          D0 为什么跟 / D1 测试分层 / D2-Dn 各域语义裁决
一、规模总览          文件数、冲突数、删除数、我方领先提交数
二、上游差异清单      按模块、上游新增、上游删除
三、本地领先差异清单  按类型、按主责目录、按主题
四、冲突预演结果      content 分类、重命名、静默删除、静默复核面
五、问题预处置清单    P1-Pn：问题 + 预处置（本阶段核心产出）
六、分块执行计划      B0-Bn：范围 / content 数 / 删除数 / 难度 / 关键验收
七、逐块执行记录      每块的实测结果与偏差
八、门禁结果表        命令 + 真实结果
九、遗留与平行轨道     分类：本轮必须做完 / 排期轨道 / 上游待办
```

### 预处置清单模板（按这个粒度写）

| 编号 | 问题                                                  | 预处置                                                                            |
| ---- | ----------------------------------------------------- | --------------------------------------------------------------------------------- |
| P1   | 上游删了我方门禁脚本（affected 测试、lint-staged）    | 保留 ours，脚本名不变，不跟随上游改名                                             |
| P2   | 上游删了我方设置组件                                  | 保留 ours；合并后单独确认上游是否用新架构替代；**不在合并中重构**                 |
| P3   | 上游把 X 文件改成目录模块                             | 跟随新结构，把改动迁进对应子文件                                                  |
| P4   | `pnpm-lock.yaml` 冲突                                 | 不手工解；取任一侧后 `pnpm install` 重生成，`git diff --stat` 只允许预期变化      |
| P5   | 架构基线漂移                                          | 合并后按归属三分法逐条结清（见「复用资料」），**不用 `baseline:update` 掩盖**     |
| P6   | CLI 两套测试目录（`tests` vitest / `test` node:test） | 合并后确认 `vitest.setup.ts` 仍被引用；`typecheck:cli` 走 `turbo --concurrency=2` |
| P7   | max-lines 准入按"上游快照内容哈希"判定                | 我方顶破 400 行的文件会掉出准入 → 统计清单，再决定拆文件还是登记                  |
| P8   | 桌面 main/preload/renderer 不在根 typecheck 覆盖内    | `typecheck:critical` 兜底，新增基线项逐条 review，不直接 `--update`               |
| P9   | 已知红用例（如 v4-gateway CAS 时序）                  | 合并前先在基线跑一次记录现状，合并后同口径对比，**不把既有红算成本轮回归**        |
| P10  | 合并后远端/WSL 仍跑旧代码                             | 门禁通过后必须部署 + 一次远程会话冒烟                                             |
| P11  | 共享工作树被其他会话同时修改                          | 全程隔离 worktree；合并前确认主工作树无受跟踪改动                                 |
| P12  | 大量 E2E 依赖真实环境                                 | 合并阶段只做静态检查 + 我方改过的用例选择性跑，全量 E2E 单独安排                  |

### 回滚点（B0 第一件事）

```bash
git branch backup/pre-merge-<version> <pre-merge-commit>
git worktree add E:\ZCode-sync-<version> -b sync/upstream-<version> <pre-merge-commit>
```

主工作树（`E:\ZCode`）常被多个会话共用，**合并全程不在主工作树动手**。

## 阶段 3：分块执行

| 块  | 范围                      | 验收                                              |
| --- | ------------------------- | ------------------------------------------------- |
| B0  | 环境与回滚点              | worktree 干净、备份分支就位                       |
| B1  | 根与工具链                | `pnpm install`、`check-workspace-freshness`       |
| B2  | shared / 基础包           | shared 类型检查                                   |
| B3  | CLI contracts             | contracts 类型检查（改了导出要先 build 再跑测试） |
| B4  | CLI core                  | core 类型检查 + core 测试                         |
| B5  | CLI bootstrap/adapters    | bootstrap 类型检查 + v4 相关测试                  |
| B6  | services                  | services 类型检查 + 我方测试                      |
| B7  | desktop                   | `typecheck:critical` + 选择性 E2E                 |
| B8  | server / zcode-server-cli | server-cli 测试（lock 判据必须绿）                |
| B9  | ui / web                  | ui 类型检查 + T1 测试                             |
| B10 | docs                      | oxfmt                                             |
| B11 | 全量门禁与部署            | 全部门禁 + 部署 + 远程冒烟                        |

块内顺序：先解冲突 → 再读一遍整块 diff 找"静默复核面"的语义打架 → 再跑验收 → 绿了进下一块。

## 阶段 4：合并产物六类结构缺陷（本轮实测，类型检查抓不全）

这是**快照合并特有的** bug 类型：git 认为没冲突、`tsc` 也可能通过，但运行时行为错了。每块解完必须按这张表过一遍。

| #   | 缺陷类型                                           | 症状                                                                                                                                                  | 检测                                                                                  | 处置                                                      |
| --- | -------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------- | --------------------------------------------------------- |
| 1   | **重复块**                                         | 双方各自的实现被同时 splice 进来：重复声明、重复副作用（双写库、重复通知、重复 emit）                                                                 | 搜同名函数/同段落重复；看 `git diff backup/pre-merge` 里出现"我方版本 + 上游版本"两段 | 删掉本不该存在的那一份，用锚点校验的脚本化 splice，别手删 |
| 2   | **丢声明**                                         | 上游重构了契约文件，我方新增的成员被新文件覆盖掉                                                                                                      | 类型检查报"不存在的成员"；上游把 A 拆成 A/B 时重点查                                  | 在**上游新结构**里重新声明，别把旧文件搬回来              |
| 3   | **`await` 后类型收窄丢失**                         | 收窄过的变量跨 `await` 后被当宽类型用                                                                                                                 | 类型检查                                                                              | 重新取一次收窄或提前快照                                  |
| 4   | **上游 API 改名打断我方调用点**                    | 参数含义/类型变了但调用点还是老写法（例：`retryDelaysMs: number[]` → `retryBudgetMs: number`；`bucketFor(string)` → `bucketFor(ModelRequestTarget)`） | 类型检查 + 测试断言错位（值落进 `undefined/undefined` 桶这类怪现象）                  | 按上游新签名改调用点，**同时**改我方对这个语义的注释      |
| 5   | **上游 `package.json` 覆盖我方 devDeps / scripts** | 依赖少了（如 `@testing-library/*`、`jsdom`）、脚本指向已删文件（如 `run-affected-unit-tests.mjs`）                                                    | 合并后逐包比对 `devDependencies` 与 `scripts`；跑一次对应命令                         | 补回我方依赖与脚本名，跟上游改名与否按台账决策            |
| 6   | **控制块嵌套错位**                                 | 资源关闭 / `try-finally` / 条件分支被拼错层：该无条件执行的落进 `if` 里，变量丢失                                                                     | 读整块 diff（不只看冲突标记）；测试里出现"某能力没被调用"                             | **按语义重建整个块**，不要修补，修完再对着两版并排读一遍  |

> 第 6 类实证：`session-facade.ts` 的 `close` 块，`closeSessionResources` 被嵌进 `if (deps.closeDynamicWorkflowRuns !== undefined)` 分支里，`closableSessionStore` 变量丢失——资源在"没有 dwf"的场景下永不关闭。

## 阶段 5：测试红的归属判定（最重要的判断力）

**默认结论是"测试写于合并之前"，不是"合并丢了行为"。** 但必须用三向比对证明，不能猜。

```bash
V=<version>; F=<path>
git show origin/main:$F                          > /tmp/upstream.ts   # 上游现在
git show backup/pre-merge-$V:$F                  > /tmp/pre.ts        # 我方合并前
git show $(git merge-base backup/pre-merge-$V origin/main):$F > /tmp/base.ts  # 上次同步点
diff -u /tmp/upstream.ts /tmp/pre.ts
grep -c '<特征>' /tmp/upstream.ts /tmp/pre.ts /tmp/base.ts
```

四种结论与处置：

| 比对结果                                      | 结论            | 处置                                                     |
| --------------------------------------------- | --------------- | -------------------------------------------------------- |
| 上游改了自己的代码 **也改了**自己的测试       | 上游刻意变更    | **接受上游语义**，我方测试对齐新契约                     |
| 上游改了自己的代码，**我方测试还在测旧行为**  | 我方测试过期    | 改测试，并按新语义**补一条断言钉住新契约**，防止下次又漂 |
| 上游**删掉**了我方依赖的 API（fork 独有测试） | 上游重构        | 把测试**重写**到新 API，不要恢复旧 API                   |
| 上游没动、我方也没动，测试红了                | **真·合并回归** | 回阶段 4 查六类缺陷                                      |

### 判定上游"刻意变更"的信号

上游代码里保留了**中文说明性注释**（"修复原因：…"、"已改为…"、"不再…"），说明这是主动设计而非遗漏——照它改，别改回去。例：`isContextPrefixEntry` 注释写明"指令文件已改为持久化公告，带来源标记的条目都属于会话历史，不再算作 prefix"，据此把测试的旧断言改掉。

### ⛔ 硬规则：不许为迁就测试 fake 删生产行为

这是本轮**实际犯过并返工**的错误，写死在这里：

- 症状：测试报 `deps.runtime.closeOwnedWork is not a function`。
- 错误做法：把 `closeOwnedWork()` 从关闭链里删掉（因为 fake 没实现它）。
- 正确做法：**在生产代码里保留调用**，在测试 fake 里补 `closeOwnedWork: async () => {...}`，再更新调用次序断言。

**判断标准**：测试 fake 是"被测对象所处的环境替身"，环境缺能力应该补环境，不是砍被测对象的能力。只有当"该能力确实应该消失"（上游删了、设计变简单）时才能删生产代码——那属于语义裁决，要写进台账决策，不是为了让测试变绿。

同理，上游新增的生命周期方法必须补进 fake：`retire()` / `hasResidencyBlockingWork()` / `messageHistory.borrowReadOnlyRuntimeEntries()` 这类都是本轮踩过的。

## 阶段 6：门禁分级与验证

**分级跑，别一上来跑全量**（CLI 全量会把机器打满）。

1. **静态门禁（每块都跑）**
   ```bash
   pnpm typecheck
   pnpm typecheck:critical            # 桌面 main/preload/renderer 兜底；-- --update 收敛基线前逐条 review
   pnpm typecheck:cli                 # 内部走 turbo --concurrency=2
   pnpm lint && npx oxlint --no-ignore (CLI 目录内)
   npx oxfmt --check --threads=2      # 16 线程会段错误
   pnpm architecture:check
   ```
2. **局部定向测试**：只跑本块改动涉及的文件。
3. **全量 CLI 套件（合并收尾必跑一次）**：`cd apps/zcode-cli && pnpm test`。
   > **局部绿不构成证据。** v3.17.1 本轮就是靠全量才抓到 3 组失败（读状态编辑门禁、压缩前缀语义、子会话 retire 生命周期），局部跑全绿。
4. **既有红用例对比**：合并前记基线，合并后同口径比对，别把既有红算成本轮回归。
5. **报告真实结果**：跑失败就是失败，不写"应该没问题"。跳过要写原因。

## 阶段 7：合回 main、部署、冒烟

合回前提（缺一件都不算完成）：

1. **核对主工作树**：`git status --porcelain` 里若有**受跟踪**改动且落在合并清单内，`ff` 会被拒——先归属分类，别覆盖别人的活。
2. **`pnpm install`**：合并几乎必然改了 `pnpm-lock.yaml` 与根 `package.json`，不装就是"依赖过期的工作树"。判据用 `git diff --quiet -- <path>` 逐文件核对，别用正则过滤。
3. **部署 + 冒烟**：远端/WSL 不部署就还在跑旧代码。

### 部署被活跃会话挡住时的判据（不要 `--force`）

```bash
pnpm deploy:wsl-server -- --check
# 真话在 status.json，不在退出提示
wsl.exe -d <distro> -- bash -lc 'cat ~/.zcode/server-rayn/run/status.json'
wsl.exe -d <distro> -- bash -lc 'ss -tnp | grep <port>'
```

- `updatedAt` 是**秒级新鲜**（几秒/几十秒前）+ 端口有 established 连接 = **真有别的客户端在跑任务**。
- 此时 `--force` 会杀掉别人的活。**停下来，报告，等窗口**。
- 反过来，"退出码说还有 N 个任务"但 `status.json` 已过期一天，先查是不是陈旧状态（对比 `uptime -s`、`/proc/<pid>/cmdline`），再决定。
- 注意 Git Bash 调 `wsl.exe` 必须加 `MSYS_NO_PATHCONV=1`，否则路径被改写成 `D:/Git/...` 且退出码仍是 0。

## 阶段 8：收尾与遗留分类

遗留**必须分三类写进台账第九节**，不要混成一句"非本轮范围"：

1. **本轮必须做完**（挡验收的）
2. **排期轨道**（例：T2 上游裁剪测试按模块回补、恢复 App 业务单测执行、清理已删功能的死 i18n key）
3. **上游待办**（上游自己的问题/计划）→ **等上游，不代做，也不列成"需要用户拍板"**

判断归属用三条 git 命令，别靠猜：

```bash
git cat-file -e origin/main:<path>            # 上游有没有
git cat-file -e <pre-merge>:<path>            # 合并前有没有
# 再比内容（去空白/逗号/括号后是否逐字相同 = 仅格式化 vs 真改动）
```

只有"要不要合并回 main""要不要推 fork"这类本 fork 自己的动作才需要用户拍板。

## 陷阱清单（都踩过）

1. **截断诊断信息**：`| tail` / `| head` / `| grep` 会切掉中间关键行（钩子的备份/恢复行、错误上下文、后续断言）。输出长就重定向到文件再完整读；过滤器只用于计数。
2. **`git add -A`**：共享工作树里有别人的改动，提交必须按 pathspec / hunk 拆。
3. **`git stash apply` 裸用**：不写 ref 就是 `stash@{0}`，可能是几天前的旧快照，应用后工作区悄悄退回过去且无痕迹。用 `npm run checkpoint`。
4. **`git commit -F -` 配 heredoc**：环境包装片段会被当 stdin 写进 message 且退出码仍 0。多行 message 一律先写文件再 `-F <file>`。
5. **pre-commit 的 `pnpm fmt:check` 会段错误**（exit 3221225477）：这是工具崩溃不是格式错。先手动 `npx oxfmt --check --threads=2` 确认干净，再 `--no-verify` 并在提交说明里写清理由。
6. **`pnpm --filter <包名>` 写错仍退出 0**（只打印 "No projects matched"）：核对产物，别信退出码。
7. **后台任务退出码**：任务通知的"completed"不可信，读回日志里的真实 `EXIT=`。
8. **`typecheck:cli` 传参**：`pnpm <script> -- <flag>` 会把 flag 塞给 tsc 报 TS5023，要直接调 `../../node_modules/.bin/turbo run typecheck --concurrency=2`。
9. **改了 `@zcode/contracts` 的导出**：要先 build 再跑测试（测试解析 `dist`）。

## 验收清单（合并完成必须全部打勾）

- [ ] 台账九节齐全，决策 D0–Dn 与预处置 P1–Pn 写死且**未被推翻**
- [ ] 每块的门禁真实结果都记了（含失败与修复过程）
- [ ] 六类合并产物缺陷逐类排过（尤其重复块与控制块嵌套）
- [ ] 每条测试红都有三向比对结论，不是猜的
- [ ] 生产代码没有为了迁就测试 fake 而删行为
- [ ] 全量 CLI 套件跑过一次
- [ ] 静态门禁全绿（typecheck / critical / cli / lint / CLI lint / oxfmt / architecture）
- [ ] 主工作树受跟踪改动已归属分类，未覆盖他人工作
- [ ] `pnpm install` 已执行
- [ ] 部署 + 远程冒烟（或明确记录为何未做、卡在哪）
- [ ] 遗留按三类写清，上游待办未上交成决策

## 复用资料（别重复造）

- 归属三分法与"上游待办不代做"：`zcode-upstream-major-merge-playbook`（记忆）
- 受管模块登记五件套与四个坑：`zcode-architecture-module-registration`（记忆）
- CLI 两套测试目录与门禁工具链：`zcode-cli-subproject-gate-toolchain`（记忆）
- max-lines 准入三条路线：`zcode-cli-lint-max-lines-admission`（记忆）
- 共享工作树按 pathspec 提交：`zcode-parallel-agents-shared-worktree`（记忆）
- 普通分支合 main 的完整流程：`.agents/skills/merge-large-branch-to-main`
- 单个冲突的语义解法：`.agents/skills/resolve-merge-conflicts`
