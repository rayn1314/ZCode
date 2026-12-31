# 打包链磁盘复用与去重（spec）

涉及包：`packages/zcode-server-cli`（主责）；`packages/desktop` 只读消费 `mock-cdn/releases/<version>/`，无代码改动。

## 背景与问题

`pnpm package:desktop` 的 `prepare:remote-assets` 阶段对四个平台逐个执行 `stageCli`，
存在四类纯浪费的复制/落盘：

1. **全量入口仍生成独立组件归档**：`stageRemoteAssetsCli` 只在 `--linux` 时传
   `--skip-component-archives`。默认四架构会为每个组件走 `createComponentArchive`：
   先把内容复制进 `.components/<id>-<sha>/`，再 tar/zip 成
   `dist-release/components/<target>/<id>-<sha>.tar.gz`（每架构约 200MB，四架构约 800MB），
   读/写放大三倍。但发布链（`collectSourceServerRemoteReleaseArchives`）只收集整包
   `zcode-server-<target>.tar.gz` 与 descriptor，组件归档没有任何消费者；
   `docs/bootstrap.md` 也已声明不再生成 legacy manifest/components。
2. **解包目录归档后不清理**：`stageRelease` 组装 `dist-release/zcode-server-<target>/`
   （node 运行时 + agent bundle + node_modules 闭包 + 插件 + tools，单架构数百 MB）后压缩成整包，
   但不删除解包目录。四架构累计约 1.6GB 临时目录长期留在 `dist-release/`。
3. **收集阶段再复制整包**：`collectSourceServerRemoteReleaseArchives` 用
   `copyFileAtomic` 把四个 `tar.gz`（约 366MB）从 `dist-release/` 再拷贝一份到 staging，
   内容与源文件完全一致。
4. **staging 逐文件复制**：`copyPackageDir`（node_modules 闭包、bundled-skills、官方插件）、
   agent bundle、node 二进制、native tools 在每个 target 都重新 `cp` 一遍，
   四个架构重复写同一份内容；Windows 上大量小文件复制正是打包最慢的一段。

## 设计决策

1. **发布链不生成组件归档，但保留组件身份**：`stageRemoteAssetsCli` 对所有 target
   （不再区分是否 `--linux`）都传 `--skip-component-archives`。`stageRelease` 仍计算每个
   组件的 `sha256` / `sizeBytes` 并写入归档内 `manifest.json`（`componentArchives === false`
   时只是不落盘独立组件归档）。单独执行 `pnpm --filter @zcode/server-cli stage` 的手动入口
   保持原默认行为（生成组件归档）。
2. **归档成功后清理解包目录**：`stageRelease` 新增 `cleanupReleaseDir` 选项；
   `stageCli` 新增 `--cleanup-release-dir` 参数，只有在整包归档成功写入（`archive !== false`）
   后才删除 `dist-release/zcode-server-<target>/`。`stageRemoteAssetsCli` 总是传该参数。
   默认不开启，保证 `stageCli` 单独运行与既有单测仍能检查解包目录。
3. **硬链接优先的源复制**：
   - `copyPackageDir` 改为自行遍历目录：目录 `mkdir`，文件先尝试
     `link(realpath(source), target)`（同卷零数据拷贝），失败（跨卷、文件系统不支持硬链接、
     权限不足等）回退 `cp(..., { dereference: true })`。
   - `stageRelease` 中 agent bundle、node 二进制、native tools 等单文件复制统一走
     `linkOrCopyFile`（同一策略）。
   - 共享 inode 的前提是**只读**：stage 过程不对已链接文件做原地内容写入；
     `ensureNodePtyPrebuild` / `pruneKoffiRuntime` 这类需要改内容的路径都是先 `rm`
     目标目录再重建，不会污染源文件。权限调整（chmod 0o755）只作用于可执行位。
4. **收集阶段硬链接物化**：`collectSourceServerRemoteReleaseArchives` 优先
   `link(dist-release 归档, staging 归档)`，失败回退 `copyFileAtomic`。
   `dist-release` 归档与 `mock-cdn/releases/<version>/` 共享同一 inode，只占一份磁盘。
   归档发布后按不可变处理：后续 staging 通过临时文件 + `rename` 替换目录项，
   不原地改写共享 inode，因此已发布代际不受影响。
5. **归档只写普通文件条目（tar statCache 预扫描）**：`runPackagingCommand("tar", ...)`
   在调用 node-tar 前遍历待归档路径，预填 `statCache` 且把所有 `nlink` 固定为 1。
   原因：node-tar 对 `nlink > 1` 的文件按 `dev:ino` 判定硬链接，而 Windows 上 Node 的
   `Stats.ino` 会对多个不同文件返回相同值，staging 里的硬链接会被错写成 `Link` 条目
   （安装器 `extractArchiveSafely` 拒绝任何符号/硬链接条目）。预扫描后归档内容与是否
   硬链接无关，始终是普通文件，硬链接只承担 staging 阶段的零拷贝收益。

## 行为

- `prepare:remote-assets` 完成后：
  - `mock-cdn/releases/<version>/` 仍包含四个架构 `tar.gz` + `source-server-release.json`，
    descriptor 的 `sha256` / `sizeBytes` 不变（字节内容未变）。
  - `dist-release/` 下只有四个整包 `tar.gz`（无 `zcode-server-<target>/` 解包目录、
    无 `components/`）；四个归档与 `mock-cdn` 对应归档共享 inode（同一物理文件）。
  - staging 原子发布语义不变：失败仍是「旧代原封不动 + 清理 staging」。
- `stageRemoteAssetsCli` 传参：`--target <t> --skip-component-archives --cleanup-release-dir`
  （首个 target 未声明 caller 已构建时还会由 `stageCli` 内部构建 agent bundle）。

## 所有权与不变式

- `dist-release/` 与 `mock-cdn/releases/<version>/` 的写入者仍分别只有
  `stageCli.ts`（经 `stageRelease`）与 `remoteAssetRelease.ts`（经 `stageRemoteAssetsCli`）。
- 不变量 A：`ok mock-cdn/releases/<version>/` 的代际原子性与「失败不降低可用性」不变
  （见 `remote-asset-atomic-publish.md`）。
- 不变量 B：归档字节内容由 tar 产出决定，`sha256` 与 `sizeBytes` 与硬链接/复制无关；
  归档内不含符号/硬链接条目（tar 预扫描 `statCache` 固定 `nlink=1`）。
- 不变量 C：硬链接文件在 stage / 发布期间不被原地改写；需要改内容的路径先删除再重建。
- 不变量 D：解包目录只在整包归档成功 rename 到最终路径后才删除（`cleanupReleaseDir`）。

## 失败语义

- 硬链接失败（EXDEV / EPERM / ENOSYS 等）：静默回退为复制，行为与旧实现一致。
- `linkOrCopyFile` 的回退 `cp` 失败：抛原始错误，staging 失败由上层清理。
- 归档失败：`cleanupReleaseDir` 不执行（没有成功产物可消费），解包目录保留给排查；
  staging 目录按既有规则清理，已发布目录不变。
- `collect` 的归档缺失 / 哈希校验仍按既有错误路径失败。

## 迁移边界

- 不改 `stageRelease` 的 manifest 结构、归档布局与组件哈希口径。
- 不改 `sourceServerReleaseResolver.ts` 的消费逻辑（仍只认 `mock-cdn/releases/<version>/`
  的 descriptor + 归档）。
- `packaging.test.ts` 中直接调用 `stageRelease`（未传 `cleanupReleaseDir`）的行为不变：
  解包目录仍保留供断言读取。
- `remote-asset-atomic-publish.md` 中 collect 的描述同步为「硬链接（失败回退复制）」。
