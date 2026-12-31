# 远端资产 staging 的原子发布（spec）

涉及包：`packages/zcode-server-cli`（主责）；`packages/desktop` 只消费资产目录，无代码改动。

## 背景与问题

远端资产（Source Server 的四个平台归档 + `source-server-release.json` descriptor）发布到
`packages/desktop/mock-cdn/releases/<version>/`。桌面启动器把 `ZCODE_REMOTE_ASSET_LOCAL_DIR`
指向这个目录根，`sourceServerReleaseResolver.ts` 在 `development-content-addressed` 策略下
**只读本地资产、缺失即失败**（这是刻意设计：静默回落官方 CDN 会装上不认 fork 私有方法的包）。

发布链路是 `stageRemoteAssetsCli.ts`：先 `beginSourceServerRemoteReleaseGeneration()` 删掉旧
descriptor，再逐目标 `stageCli.ts` 打包，最后 `collectSourceServerRemoteReleaseArchives()`
收齐归档并写回 descriptor。

这套「先撤销、后重发」在**中途失败**时会把已经能用的资产打成残废：

- descriptor 在 staging 一开始就被 `rm`（`remoteAssetRelease.ts:17-24`）。
- 四个目标的归档逐个生成，任何一步失败（磁盘满、Node 运行时下载失败、tar 中断、进程被杀）
  都会让脚本在 `collect` 之前退出，descriptor 永远不会被写回。
- 现场实证（2026-12-16）：`releases/4.2.0/` 目录 mtime 为 23:33:36，四个归档齐全且
  `tar -tzf` 全部校验通过，但 `source-server-release.json` 不存在；`dist-release/` 下
  `zcode-server-linux-x64.tar.gz` 的 mtime 是 23:35:29（47MB，同批旧归档是 101MB），
  说明这次 staging 跑完第一个目标就中断了，从没走到 `collect`。
- 结果：桌面侧 `resolveReleaseAsset` 报「本地远端资产缺少 4.2.0 的 linux-x64 归档」，
  远端连接完全不可用，且**没有任何自愈路径**——只要不手动重跑一次完整 staging。

另一个同源缺陷：`stage.ts` 直接 `tar -czf` 写最终归档路径（`stage.ts:430-437`），
写到一半中断会留下一个**截断的归档文件**。本次现场里 `dist-release/` 那个 47MB 包
`tar -tzf` 报 `unexpected end of file`，即此类半成品。

## 设计决策

1. **发布目录是唯一权威，descriptor 是它的存在证明。** 「descriptor 存在」等价于
   「本代际四个平台归档齐全且哈希与归档一致」，消费者（desktop resolver、E2E helper）
   已经按这个语义判定，不改。
2. **staging 期间不动已发布资产。** 取消「generation 开始即删除 descriptor」。改为：
   本轮产物先写进**同级的临时目录**，全部成功后一次性切换到正式目录。
3. **切换是目录级原子替换**，不是逐文件覆盖：
   - 临时目录名固定为 `<version>.staging-<pid>-<uuid>`，与正式目录同父目录（同一文件系统）。
   - 切换步骤：`rename(正式目录 → 正式目录.old-<pid>)` → `rename(临时目录 → 正式目录)` →
     `rm -rf 正式目录.old-<pid>`。第二步是同目录内的原子 rename，读者要么看到完整旧代、
     要么看到完整新代，不会看到「descriptor 已删但归档还没拷完」的中间态。
   - rename 在 Windows 上对目录要求目标不存在或为空目录，因此旧目录先改名让位。
4. **失败时保留旧代际。** 任何一步失败：删掉临时目录，正式目录原封不动（含旧 descriptor），
   消费者继续用上一代可用资产，不因一次失败的构建而失去远端连接能力。
5. **归档写入也走临时文件。** `stage.ts` 生成归档时先写 `<name>.tmp-<pid>`，成功后 rename 到
   最终名，失败时清理临时文件。避免 `dist-release/` 里出现截断包被后续步骤当成完整包消费。
6. **descriptor 的写入仍是原子 rename**（已有行为，保留），但移到目录切换之后：
   descriptor 在临时目录内写好，随目录一起切换，不存在「descriptor 先于归档可见」的窗口。

## 行为

- `beginSourceServerRemoteReleaseGeneration()` 语义变更：不再删除已发布 descriptor，
  改为**准备临时目录**并返回其路径。旧函数名保留（调用点只有 staging CLI 与测试），
  但其契约改为「返回 staging 目录，不触碰已发布资产」。
- `collectSourceServerRemoteReleaseArchives()` 接收 staging 目录，把四个平台归档物化进去
  （优先硬链接 `dist-release` 归档，跨卷/不支持时回退复制，见 `packaging-disk-reuse.md`）并在
  staging 目录内写好 descriptor，**不直接发布**。
- 新增 `publishSourceServerRemoteRelease()`：把 staging 目录原子切换到正式目录。
  staging CLI 的调用顺序变为：begin → 逐目标打包 → collect → publish。
- 发布成功：`releases/<version>/` 目录 mtime 更新，descriptor 与四个归档同时可用。
- 发布失败（任一阶段抛错）：`releases/<version>/` 保持上一代内容不变（含 descriptor），
  临时目录被清理，错误信息保留原始 cause。
- `dist-release/` 下的归档：改为临时文件 + rename，失败不留半成品。

## 所有权与不变式

- **唯一所有者**：`packages/desktop/mock-cdn/releases/<version>/` 由 `stageRemoteAssetsCli.ts`
  独占写入。桌面运行时只读；E2E helper 只读 + 触发 prepare。
- 不变量 A：**已发布资产目录在任一时刻要么是完整的一代，要么是完整的一代**——
  不存在「descriptor 已删、归档未齐」的可观测中间态。
- 不变量 B：一次失败的 staging **不得降低**远端可用性。失败前后消费者看到的 descriptor
  与归档始终来自同一代。
- 不变量 C：descriptor 与它描述的归档**同代同源**——两者在同一个 staging 目录内产生，
  随目录一起切换，不存在跨代混搭。
- 不变量 D：`dist-release/` 下不存在截断归档。归档要么完整（sha256 可校验）、要么不存在。

## 失败语义

- 逐目标打包失败（磁盘满、Node 运行时下载失败、tar 中断、进程被杀）：
  抛原始错误；临时目录已清理；**正式目录不变**。
- `collect` 发现源归档缺失（某平台未产出）：抛
  `Missing Source Server remote release archive for <target>`；临时目录已清理；正式目录不变。
- 切换阶段 rename 失败（如目标被占用）：抛原始错误；恢复旧目录名（把 `.old-<pid>` 改回正式名）；
  正式目录内容仍为旧代。
- 进程被强杀（SIGKILL / 任务管理器结束）：残留 `<version>.staging-<pid>-<uuid>` 临时目录。
  下次 staging 开始时清理同版本前缀的残留临时目录。残留不影响消费者（它们只读正式目录）。

## 迁移边界

- 不改桌面侧消费逻辑（`sourceServerReleaseResolver.ts`）、不改 E2E helper 的就绪判定
  （仍以 descriptor + target archive 为准）、不改 `check-remote-assets-completeness.mjs`。
- `beginSourceServerRemoteReleaseGeneration` 的调用点仅 `stageRemoteAssetsCli.ts` 与单测，
  语义变更在这两处同步。
- 历史行为「descriptor 在 generation 开始即删除」被撤销；依赖该行为的注释与
  `e2e-ssh-remote-release-assets.ts` 中「prepare 中途取消留下的半成品目录」说明同步更新。
