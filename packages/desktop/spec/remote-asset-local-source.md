# 自建 / 离线：远端资产改用本机目录（spec）

## 背景与问题

打包态 `resolveRemoteAssetDirs` 只返回 CDN + 本地缓存，**没有任何本地资产入口**。
于是自建 / 离线场景（无公网 CDN、仅本机使用）连远端（WSL / SSH / Docker）时，
只能从官方 CDN 取到**官方** server bundle，导致能力错配——例如自建版新增的
`requestPolicy` 被官方远端 Server 的严格校验拒绝，表现为
`Provider Provisioning 首次同步失败 (failed)`。

开发态已有仓库内 `mock-cdn` 可用，但打包态拿不到这条路。

2026-11-26 事故（同一根因的另一面）：自建打包态连 SSH 云机时，主工作树 mock-cdn
恰好缺少 `releases/4.0.0/`，server 更新**静默回落**到官方 CDN 并装上官版 4.0.0。
官方包没有 fork 私有方法 `replaceSubagentState`
（`packages/services/src/subagents/subagentsService.ts`），首同步报
`Provider Provisioning 首次同步失败 (failed; target-call-failed)`。
根因是两处实现缺口：显式本地资产目录没有获得内容寻址失败语义；策略分支曾被
`remoteTarget.kind === "ssh"` 收窄，自建打包态连 WSL / Docker 时本地资产缺失会被
静默跳过。本 spec 的「失败语义」一节早已写明“不静默回退”，代码没有兑现。

## 设计决策

- 新增环境变量 `ZCODE_REMOTE_ASSET_LOCAL_DIR`，指向一个与 `mock-cdn` 同构的
  本地资产根（其下含 `releases/<version>/`）。
- 该变量**在打包态与开发态都生效**：显式替代 CDN 作为远端资产来源，复用既有的
  “本地读取 + 上传部署”路径（`ConnectOptions.mockCdnDir`）。
- 显式 `ZCODE_REMOTE_ASSET_LOCAL_DIR` 与开发态一样获得
  `sourceServerArtifactPolicy: "development-content-addressed"`：显式指定本地资产根
  即声明“本机资产对当前版本权威”，于是得到同版本按内容寻址刷新 + 缺失即失败
  （不回落 CDN）的同一语义。
- 官方渠道不设置该变量，行为完全不变。

## 行为

- 设置了 `ZCODE_REMOTE_ASSET_LOCAL_DIR` → `resolveRemoteAssetDirs` 返回
  `mockCdnDir = <该目录>`（打包 / 开发皆然），远端部署走本地上传，不访问 CDN。
- 未设置 → 保持现状：
  - 开发态：仓库 `mock-cdn`（若存在的 `releases/<version>`）；
  - 打包态：CDN + 本地缓存。
- 本地资产根（显式配置或开发态）对当前版本**不完整**时，连接远端直接失败并指出
  缺什么，不回落 CDN。

## 所有权与不变式

- **单一来源**：远端资产来源仍由 `resolveRemoteAssetDirs`（desktop main 进程）
  单点决定，Host 与连接层只消费快照，不各自解析。
- **不变式**：变量未设置时，各渠道（官方打包 / 开发）行为与改动前逐字节一致。
- **失败语义跨 transport 一致**：`sourceServerReleaseResolver` 的内容寻址分支不按
  transport 收窄，ssh / wsl / docker 一律在本地资产根缺失、descriptor 缺失或归档
  校验失败时抛错。

## 失败语义

- 显式配置本地资产目录（或开发态）时，当前版本资产缺失 / 校验失败**一律硬失败**
  （抛错、连接失败），**已不**交由诊断告警：本地资产根未配置、
  `releases/<version>` 缺失、descriptor 校验失败都直接失败，不回落 CDN，
  杜绝“以为用了本地、实际走了公网”的隐性错配。
- 报错须可操作：指明应运行 `pnpm prepare:remote-assets`
  （或 `pnpm bootstrap:with-remote`）与本地资产根路径。
- **已知遗留**：`sourceServerConnectionManager` 的“同版本内容不同则触发升级”
  判定（`shouldRefreshDevelopmentArtifact`）仍只对 ssh 生效；WSL / Docker 在远端
  已装同版本但内容变化时不会自动重装，需要手动升级或清理远端安装后重连。

## 迁移边界

- 纯增量，无数据迁移。
- 自建打包版由**仓库级启动器** `packages/desktop/scripts/launch-packaged-app.vbs`
  （等价命令 `pnpm --filter @zcode/desktop launch`）在启动时注入该变量，指向本仓库
  `packages/desktop/mock-cdn`；打包收尾会把开始菜单 / 桌面快捷方式指向它。
  资产由 `pnpm prepare:remote-assets` 生成。变量不由进程内默认值推断，因此**直接双击
  exe 会缺这个变量并回落 CDN**，这是刻意的（不把 Linux 远端运行时塞进安装包）。
- 开发态若确实想走公网 CDN（不用本地资产根、也不设 `ZCODE_REMOTE_ASSET_LOCAL_DIR`），
  用既有开关 `ZCODE_DEV_REMOTE_ASSET_USE_CDN`。
- `pnpm package:desktop` 收尾会自检 mock-cdn 完整性
  （`scripts/check-remote-assets-completeness.mjs`）：当前版本四个架构
  （linux-x64 / linux-arm64 / darwin-x64 / darwin-arm64）归档齐全，且每个归档
  sha256 与 `source-server-release.json` descriptor 记录一致；缺项或不一致即打包
  失败，防止不完整的资产进入自建包。
- 远端代码安装根的产品隔离见 `packages/server/spec/remote-runtime-isolation.md`；
  本 spec 只负责“资产从哪来”，二者配合实现自包含的自建远端。
