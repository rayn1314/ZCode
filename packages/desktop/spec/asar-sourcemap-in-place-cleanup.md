# app.asar sourcemap 清理改为原位等长中和（spec）

涉及包：`packages/desktop`（主责，`electron-builder.config.js` 与
`scripts/packaged-sourcemap-cleanup.mjs`）；无其它包改动。

## 背景与问题

`afterPack` 的 `cleanupPackagedSourcemaps` 目前对每次新生成的 `app.asar`（当前约 373MB、
2.2 万个 JS/CSS 文件、无 `.map` 条目）**无条件完整解包**到 `os.tmpdir()`，逐文件正则清理
`//# sourceMappingURL=` 注释，若发现命中（打包闭包内数百个第三方包都有注释）再
`asar pack` 生成 `app.asar.next` 并整体替换。每轮打包产生：

- 373MB+ 解包临时写入（创建约 3.6 万个文件/目录），扫描后再删除；
- 命中时再整包重打包 373MB 写入并替换；
- 临时目录在系统盘 `os.tmpdir()`，同时挤压 C 盘空间。

而 electron-builder 的 `files` 配置已用 `!**/*.map` 排除了 sourcemap 文件，
要清理的只是 JS/CSS 里的路径注释，完全不需要改动 asar 结构。

## 设计决策

**原位等长中和**：不 extract、不 repack，直接在 `app.asar` 数据区把命中的注释片段替换为
等长空格。

1. 用 `@electron/asar` 公开 API `getRawHeader(appAsarPath)` 读取 header（`header` +
   `headerSize`），数据区起始偏移 = `8 + headerSize`，文件条目偏移 = 起始 +
   `parseInt(node.offset)`。
2. 遍历 header 的文件条目：跳过目录、`link`、`unpacked`（它们在 `app.asar.unpacked`，
   由既有 `resourcesDir` 目录清理处理）、以及非 `.js/.cjs/.mjs/.css` 文件。
3. 对每个 packed 的 JS/CSS 条目按 offset 读取内容，用与 `stripSourceMappingUrlComments`
   相同的两条正则匹配；命中时把匹配片段（不含 CR/LF 换行符）替换为等长空格，用同一 offset
   写回（文件长度不变）。内容按 `latin1` 逐字节解码/写回：每个字节对应一个字符，任意（含
   非 UTF-8）字节都能 1:1 往返，也不会误改非 ASCII 内容；UTF-8 多字节序列的字节均 >= 0x80，
   不会与 ASCII 注释标记混淆。写回前仍校验替换前后字节数一致，不一致则抛错作为内部错误兜底。
4. 返回 `{ hasMapEntries, filesPatched, referencesRemoved }`。
5. **保留 extract + strip + prune + repack 旧路径作为兜底**：仅当
   `pruneStagingDirectory` 非空（需要从 asar 内删除不兼容平台的包，仅
   `ZCODE_PRUNE_PACKAGED_PLATFORM_DEPENDENCIES=1` 时传入）或 header 中存在 `.map` 条目
   （需要真正删除文件）时走旧路径；或调用方未注入 `getRawHeader` 时也走旧路径。
6. `resources/` 目录（extraResources 与 `app.asar.unpacked`）继续走原有目录清理。

## 行为

- 默认打包路径（Windows/Linux/macOS，未开启 prune 环境变量）：
  - 不再创建 `zcode-app-asar-sourcemap-*` 临时目录，不写 `app.asar.next`；
  - `app.asar` 文件大小、header、条目偏移、文件条目数完全不变；
  - 命中的 sourceMappingURL 注释行变成等长空格（换行保留），二次执行命中数为 0（幂等）；
  - 日志：`[afterPack] app.asar sourcemap comments neutralized in place files=<n> references=<n>`。
- header 中有 `.map` 或开启 prune：沿用旧 extract/strip/pack 路径与日志。

## 所有权与不变式

- 唯一写入者仍是 `afterPack` 的 `cleanupPackagedSourcemaps`；不修改源 `node_modules` /
  `out` 文件。
- 不变量 A：只覆盖注释匹配区间为空格（保留 CR/LF），其余字节、header、offset、
  `size` 完全不变。
- 不变量 B：不产生临时目录/临时 asar 文件（除兜底路径）。
- 不变量 C：清理后 `app.asar` 内不再存在 `//# sourceMappingURL=` / `/*# sourceMappingURL=`
  形式的注释；代码字符串中仅作为字面量出现的 `sourceMappingURL` 不被匹配。
- 不变量 D：清理可重复执行且幂等。

## 失败语义

- `getRawHeader` 读取失败或 offset 越界：抛错中止打包（流程本来也会在 asar 校验处失败）。
- 等长校验不一致（仅在内部正则替换异常时可能发生）：抛错，不写回该文件，避免生成损坏的 asar。
- 兜底路径行为与改造前完全一致。

## 迁移边界

- 不改 `stripSourceMappingUrlComments`、`stripSourceMappingUrlCommentsInDirectory`、
  `removeSourceMapFilesInDirectory` 的导出签名与语义（供目录清理与既有单测使用）。
- `electron-builder.config.js` 的 `afterPack` 调用处额外注入
  `getRawHeader`（来自 `@electron/asar` 公开 API）。
- 不改 `files` / `asarUnpack` 配置与 `app.asar.unpacked` 布局。
