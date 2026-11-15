# 远端 Server 更新失败重试时复用已上传 archive（spec）

涉及包：`packages/server`（主责，唯一代码改动包）；`packages/desktop` 仅为体验受益方（Host 侧复用同一 adapter，无代码改动）。

## 背景与问题

本地上传模式的 `installRelease`（`packages/server/src/source-server/transportAdapter.ts`）把约 90MB 的
`zcode-server.tar.gz` 上传到远端 `${SERVER_ROOT}/.bootstrap-${operationId}/`——operationId 每次
`process.pid-Date.now()`，目录是本次安装的私有 staging，且 install 命令带
`trap rm -rf bootstrapRoot EXIT`。远端 update 失败（running-task guard、解压失败、中断）时整个
staging 连同刚传完的 archive 一起被删，用户点「更新」重试必须重新全量上传（弱网实测 80+ 秒）。
本机下载侧已有 SHA 校验缓存（`sourceServerReleaseResolver.downloadArchive`），上传侧完全没有。

## 设计决策

- **稳定缓存目录**：本地上传分支的 archive 落在 `${SERVER_ROOT}/.update-archive/`，位于
  EXIT trap 清理范围之外；失败重试时 archive 保留。
- **内容寻址命名**：`zcode-server-${sha256 前 16 位}.tar.gz`。同一 release 的文件名天然一致，
  重试可寻址命中；同名不同内容不可能（sha 前缀碰撞概率忽略），无需版本号参与命名。
- **复用判定**：prepare 阶段远端执行 `[ -f ... ]` + `sha256sum`，stdout 输出
  `cached-archive-sha=<hex>`；JS 侧与 `release.sha256` 全量比对，命中才跳过上传。
  sha256sum 缺失或读取失败时输出空值 → 照常上传，工具缺失不阻断更新（上传本身幂等）。
- **替换语义**：SHA 不一致（残缺/旧版本/半包）时直接重新上传到同一路径覆盖；覆盖后的完整性由
  下一次尝试的 SHA 探测自愈，不引入临时文件 + rename 的额外状态。
- **清理策略**：每次本地上传安装的 install 命令里执行 prune——按 mtime 保留最近 3 个
  （`ls -1t | tail -n +4`），简单幂等；文件名内容寻址不含空白，逐行读取安全。上传/复用后
  `touch` 刷新 mtime，保证「最近使用」语义。
- **remote-download 分支不动**：远端从 CDN 下载仍走私有 staging，行为与清理完全不变。

## 行为

- prepare 命令（本地上传分支）：既有 stale bootstrap 清理（30 分钟阈值，语义不变）+ 私有
  staging mkdir 之外，追加 `.update-archive` 目录 mkdir 与 cached-archive-sha 探测。
- 探测命中（远端 hex 与 `release.sha256` 一致）：跳过 `backend.upload`，日志明确输出
  「远端已缓存同 SHA archive、跳过上传」与远端路径（phase 仍为 `upload`，UI 无需新阶段）。
- install 命令 `--from-archive` 指向 `.update-archive` 的稳定路径；trap 只清理
  `.bootstrap-${operationId}`（解压目录），不含缓存目录。
- 成功与失败路径：install 命令内的 prune（`|| true` 包裹）在 update 之前执行，无论 update
  结果如何缓存目录都收敛到最近 3 个；失败路径不清缓存——这正是本设计的重试基础。

## 所有权与不变式

- 缓存目录唯一所有者是 transportAdapter 的本地上传分支；remote-download、CLI `update`
  事务、stale bootstrap 清理均不读写该目录（prune 除外，仍属同一分支）。
- 复用判定只信远端全量 sha256sum 输出，不信文件名/mtime/size 推断。
- 路径拼接沿用 `SERVER_ROOT_SHELL` 的相邻引号段模式，未加引号的尾部只含安全字符
  （`.update-archive`、hex、`.tar.gz`），SERVER_ROOT 含空格时依然安全。

## 失败语义

- 探测命令失败、sha256sum 缺失、文件不存在 → 一律走上传路径，绝不因缓存探测阻断更新。
- 上传中断产生半包 → 下次尝试 SHA 不匹配 → 重新上传覆盖，不需要人工清理。
- update 失败 → EXIT trap 清理私有 staging，`.update-archive` 保留 → 重试零上传。

## 迁移边界

- 首次升级到本版本后第一次更新仍需全量上传（无既有缓存）；此后同版本重试免上传。
- 旧版本残留的 `.bootstrap-*` staging 继续由 30 分钟 stale 清理回收，与缓存目录无关。
