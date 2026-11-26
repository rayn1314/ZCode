# 远端 Server 运行时按产品身份隔离（spec）

## 背景与问题

远端（WSL / SSH / Docker）Server 的**代码安装根**原先写死为 `~/.zcode/server`，与产品身份无关。
同一台机器上并排存在的两个产品身份（官方 / 自建）会共用同一份远端 `node`、`zcode-server.cjs`、
`agents`、`tools`、`asset-cache` 与部署锁，导致两类问题：

- **互相覆盖**：先连的一方部署的构建被后连的一方替换。
- **能力错配**：自建版把带新字段（如 provider 的 `requestPolicy`）的配置推给官方构建的远端 Server，
  远端严格校验拒绝，表现为 `Provider Provisioning 首次同步失败 (failed)`。

### 2026-09-30 事故：代码隔离后数据共享仍然炸掉官方 Server

代码隔离（`server-rayn`）落地后，两客户端在远端仍共用数据根 `~/.zcode`。实测事故链：

1. 自建版连 WSL，provisioning apply 把含 `requestPolicy` 的 provider 配置写进**共享**的
   `~/.zcode/v2/provider_config.json`（自建 server 认识该字段，写入成功）。
2. 官方版连 WSL，官方 server 读取同一份文件，strict zod 校验抛 `unrecognized_keys`，
   provisioning 首次同步失败 —— **官方版从此连不上 WSL**，且 server 配置轮询持续报错。
3. 手工清理该字段只维持到自建版下一次连接（会重新写回），无法收敛。

根因：**数据共享要求读写双方 schema 永远兼容，而 fork 的意义就是会改 schema**。
"只隔离代码"的前提（同一套代码读写同一份数据）在双产品并存的场景下不成立。

## 设计决策：代码与数据根都隔离（2026-09-30 起）

- **代码隔离**（原有）：远端 Server 安装根按产品身份后缀隔离，保证「连过去跑的一定是与客户端匹配的构建」。
- **数据根隔离**（本决策）：远端 server / agent 进程按产品身份注入 `ZCODE_DATA_ROOT`，
  自建版远端数据根为 `~/.zcode{suffix}`（如 `~/.zcode-rayn`）。两个产品的远端会话、凭据、
  provider 配置、设置各自独立，任何一方的 schema 演进不再影响另一方。
- **官方零行为变更**：后缀为空串时不注入 `ZCODE_DATA_ROOT`，远端启动命令逐字节与历史一致，
  数据根保持 `~/.zcode`。

原「数据共享」的动机（远端历史是「该环境」的属性，换客户端不丢历史）在此场景让位于
schema 兼容性：上游官方只有一套代码，production / preview 共享 `~/.zcode` 依然成立且不受影响；
只有「多套分叉代码并存」才走隔离。

## 行为

- 复用与本地数据根同源的编译期常量 `ZCODE_DATA_ROOT_SUFFIX`（含前导 `-`，官方为空串）：
  - `REMOTE_BASE = ~/.zcode/server${ZCODE_DATA_ROOT_SUFFIX}`
    - 官方（空后缀）→ `~/.zcode/server`，与改动前**逐字节一致**（零行为变更）。
    - 自建（如 `-rayn`）→ `~/.zcode/server-rayn`。
  - `REMOTE_SERVER_RUNTIME_ROOT = $HOME/.zcode/server${ZCODE_DATA_ROOT_SUFFIX}`，供启动命令注入
    `ZCODE_SERVER_RUNTIME_ROOT`（双引号内 `~` 不展开，故必须用 `$HOME` 形式）。
  - `REMOTE_DATA_ROOT_ENV_ASSIGNMENT = ZCODE_DATA_ROOT="$HOME/.zcode${ZCODE_DATA_ROOT_SUFFIX}"`
    （仅自建非空后缀；由 `deriveRemoteDataRootEnvAssignment(suffix)` 纯函数派生，可测）。
- `buildRemoteServerCommand` 的 env 赋值段：`SERVICE_AUTHORITY_MODE_ENV`、`ZCODE_SERVER_RUNTIME_ROOT`
  之后，自建后缀追加 `ZCODE_DATA_ROOT=...`。SSH / WSL / Docker 三种 backend 共用同一构造。
- **agent 继承**：server spawn agent 时全量继承进程 env（`zcodeAgentProcessManager` 在
  `process.env` 之上合入额外变量），agent 内 `resolveZCodeDataRoot()` 读到同一值，
  agent 的会话库 / 配置解析与 server 落到同一数据根。无需在 agent 侧新增注入。
- 远端所有**代码/资产**路径（node、server bundle、agents、tools、asset-cache、`.deploy.lock`、pty.node）
  统一由 `REMOTE_BASE` 派生；远端 agent wrapper 的 bundle 路径走运行时根。

## 所有权与不变式

- **产品身份单一来源**：编译期常量 `ZCODE_DATA_ROOT_SUFFIX`（`@zcode/shared`），与本地数据根同源，不新增第三套后缀规则。
- **env key 单一来源**：`ZCODE_DATA_ROOT_ENV` 常量定义在 `@zcode/shared`（services 的 paths.ts re-export），
  本地 spawn env 与远端启动命令同源拼写，禁止两处硬编码字符串。
- **数据根所有权变更**：自建版远端数据根为 `~/.zcode{suffix}`，与本地侧 `{dataBaseDir}/.zcode{suffix}` 同源；
  官方（空后缀）远端数据根仍为 `~/.zcode`。
- **不变式**：官方（空后缀）时，所有远端路径、env 注入与改动前完全一致。

## 失败语义

- 若「部署基址」与「启动/运行解析基址」不一致，会表现为远端找不到 node 或 agent。
  由**单点派生 + 同一常量**保证二者一致，不引入第二处拼接。
- 若自建版远端启动命令缺失 `ZCODE_DATA_ROOT`（部署基址与命令构造不同源时可能发生），
  server 会静默回退共享 `~/.zcode`，重新引入串台风险。由 derive 函数单点派生 +
  契约测试（官方不注入 / 自建注入）双重防护；不在运行时做兜底分支。

## 迁移边界

- 已有远端 `~/.zcode/server`（官方）保持不变；自建部署到 `~/.zcode/server-rayn`，不覆盖官方。
- **远端存量数据零自动迁移**：本 spec 初版判断「旧会话留在 `~/.zcode`、`~/.zcode-rayn`
  首次使用为空」，与实测不符——自 2026-09-14 起远端 agent 的会话库就一直按后缀数据根落在
  `~/.zcode{suffix}/cli/db`，数据根切换对既有存量无影响（2026-10-02 修正表述）。
- provider 配置与凭据无需手工搬运：自建版连接后 provisioning 会把桌面侧配置同步到新数据根。
- 会话历史如需在自建版远端可见，参照 Windows 侧先例（`copyDataDirectory`，robocopy +
  SQLite `VACUUM INTO`）做一次性手动搬迁；本轮不自动化。
- **workspace 身份 key 变更不自动迁移数据**（2026-10-02 实测）：WSL canonical 化使身份从
  `remote:wsl:<distro>:<path>` 演进出带 user 的 `remote:wsl:<distro>:<user>:<path>`；
  远端 `session.workspace_id` 按客户端传入身份过滤，新旧 key 下的会话互不可见，表现为
  「重复的同路径项目、新条目下历史为空」。身份演进的归属迁移必须显式执行——本轮为一次性
  人工 UPDATE `session.workspace_id`（735 行，备份 `db.sqlite.bak-20261002-pre-identity-fix`），
  任务索引桶由 task-index-syncer 按新身份重灌；代码侧不得静默换 key，UI 侧归并规则见
  `packages/ui/spec/remote-workspace-identity-merge.md`。
- 手工 SSH 部署 / `zcode-server-cli` 直启远端 server 的场景不经 `buildRemoteServerCommand`，
  需要自设 `ZCODE_DATA_ROOT`（文档行为，不在本轮代码范围）。
- agent wrapper 模板文本变化会触发一次远端 agent 重传（官方与自建各一次），语义不变。

## 2026-11-26 事故：无身份后缀的远端 bundle 把数据根漂进空目录

现场（SSH 云机 115.190.152.164，自建版 `sourceServerId` 92424677，桌面显示「连接成功、
左侧导航栏打不开」）：

1. 11-01 首装时远端启动命令带 `ZCODE_DATA_ROOT="$HOME/.zcode-rayn"`（当时 bundle 与
   root 均带 `-rayn` 身份），业务数据全部落在 `/root/.zcode-rayn`（1510 会话 / 402 任务 /
   provider 配置）。
2. 11-26 18:32 重新部署的远端 release 是**无身份后缀**的 fork 构建（bundle 内
   `ZCODE_DATA_ROOT_SUFFIX` 为空串，`.zcode-rayn` 字样 0 次；构建漏 define 或资产来源
   混用均可产生该产物）。server-cli 的 `inferDataBaseDir` 不认 `server-rayn` 这种 root
   形态（只认编译期后缀拼出的名字），`dataBaseDir` 退化为 serverRoot 自身，fork
   server-core 时注入 `ZCODE_DATA_BASE_DIR=/root/.zcode/server-rayn`。
3. server-core 数据根 = `join(dataBaseDir, ".zcode" + suffix)` = 空目录
   `/root/.zcode/server-rayn/.zcode`。连接层全绿（server ready、attachment online、
   workspace 绑定成功、Environment sync applied），业务层 `project.not-found` 反复失败、
   任务与会话全不可见。数据零丢失，全部历史仍在 `/root/.zcode-rayn`。

根因不是「漏注一个 env」，而是**数据根推导基准错了**：server-core 按被启动 bundle 的
编译期后缀推导，而 bundle 与 root 形态可能不一致（fork 构建漏 define、本地资产缺失回落
官方产物）。推导基准必须是 serverRoot 形态——它由部署方显式给出，是这一侧唯一可靠的事实。

## 设计增量：数据根由 serverRoot 形态唯一决定（2026-11-26 起）

- `inferDataBaseDir` 扩展为同时认 `{base}/.zcode/server<suffix>` 与
  `{base}/.zcode<suffix>/server` 两种形态；`<suffix>` 不再要求等于编译期后缀，
  远端显式 root 的历史形态优先。
- `resolveServerLayout` 派生 `identityDataRoot`：root 形态可解析时为
  `{dataBaseDir}/.zcode<suffix>`，无法解析时为 null（怪异显式 root 保持既有隔离语义）。
- server-cli fork server-core 时，**root 形态带后缀即显式注入** `ZCODE_DATA_ROOT` 与
  `ZCODE_MAILBOX_ROOT`（值取自 `identityDataRoot`）。server-core 的数据根由启动方锚定，
  不再依赖被启动 bundle 的编译期后缀：
  - 官方形态（`~/.zcode/server`，后缀为空串）不注入，远端启动命令与历史逐字节一致；
  - 该注入点是所有远端启动路径（systemd unit / detached fallback / update handoff）的
    唯一汇聚点——server-core 只由 server-cli 拉起，注入一次即全覆盖。
- `transportAdapter` 的 `serve --daemon` 环境只携带 runtimeEnv 与网络边界；数据根不在此
  第三处重复拼写，由 server-cli 的 root 形态注入覆盖（注释不再声称与
  `buildRemoteServerCommand` 同语义）。

## 所有权与不变式（增量）

- **数据根单一事实源**：远端 server 数据根 = serverRoot 形态反推的身份根，不由 bundle
  编译期后缀决定，也不由桌面侧构建后缀决定。三者不一致时以 serverRoot 为准。
- **自愈方向**：root 形态带后缀而 bundle 不带时，按 root 形态显式修正；root 形态与
  bundle 均不带时保持官方共享根语义。任何一侧都不静默使用空目录。
- **部署资产同构要求**：进入远端部署链的 release 必须与客户端身份同构（fork 客户端不得
  部署无身份后缀的产物）。该约束由资产生成链保证（见下节），运行时注入只兜底形态不一致，
  不替代资产侧修复。

## 资产侧治本：构建期身份单点 + 归档前硬校验（2026-11-26 第二轮）

上文「部署资产同构要求」最初只写在 spec 里，2026-11-26 当天暴露出它没有机制支撑：
4.0.0 release 是在 sync-400 worktree 单独构建的，fork 身份 env 默认值
（`ZCODE_APP_ID=dev.zcode.app.rayn`）只在 `scripts/package-desktop.mjs` 与
`package-windows.mjs` 顶部 apply 过一次，任何不走一键打包的构建路径都拿到干净 env，
烤出官方空后缀 bundle。mock-cdn 历史产物即证据：3.14.3 带 `-rayn`，3.15.1 起丢失。

机制（两层，均在主责包外、由构建链单点保证）：

1. **构建期身份单点** `scripts/product-identity.mjs` 的 `resolveBuildProductIdentity()`：
   所有会把 `@zcode/*` 源码内联进产物的构建入口（server tsup、server-cli tsup 的
   server-core/server-cli 双 entry、server build-remote、cli build、tui build、desktop
   tsup/vite）一律改调它；内部先套 `applyForkIdentityDefaults`（身份三键：
   产品名 / AppId / preview 开关），再走上游 `resolveDesktopProductIdentity`。
   - 纯函数 `resolveDesktopProductIdentity` 语义不变（上游测试继续断言官方身份），
     fork 默认值只作用于构建入口层；
   - flavor 同源收编（`resolveBuildProductFlavor`）：裸跑桌面构建也得到 preview
     flavor，不因干净 env 误入官方强制更新链；
   - 逃生阀 `ZCODE_FORK_IDENTITY=0`：不套默认值，用于构建官方形态产物。注意直接传
     官方 appId 得不到空后缀——上游 `resolveDataRootSuffix` 对任何身份覆盖都派生
     后缀（`dev.zcode.app` 末段 app → `-app`）。
2. **归档前身份硬校验** `packages/zcode-server-cli/src/packaging/bundleIdentity.ts`：
   `stageRelease` 打包归档前，对三个可执行 bundle（server-cli.js / server-core.js /
   zcode.cjs）断言编译期后缀与构建期身份一致，失败即抛错、资产进不了 mock-cdn 与
   descriptor。校验锚点是 esbuild define 的产物形态（`true ? "<suffix>".trim() : ""`
   及压缩变体），并识别漏注入的 `__ZCODE_DATA_ROOT_SUFFIX__` 字面残留。

失败语义：漏注入 define 的产物会在远端启动时因 `undefined.trim()` 崩溃；无身份产物
会在远端把数据根写进空目录且零报错（2026-11-26 事故形态）。两者都必须在打包期暴露，
不允许以「运行时注入会兜底」为由放行——运行时兜底保护的是已部署实例的数据正确性，
资产同构是部署链的独立不变式。

资产重建范围说明：mock-cdn 的 4.0.0 归档（含 linux-x64 的无身份 server bundle）为
事故当时产物，按本轮机制重建；云机运行实例由 unit 注入 + 19212f0a 的运行时注入修复，
与资产重建相互独立。
