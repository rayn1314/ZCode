# 复制文件内容（spec）

涉及包：`packages/ui`（菜单入口、剪贴板写入）、`packages/services`（读取端口，复用既有契约）。

## 背景与问题

文件动作已收敛到 `file-menu/` 的「打开方式」和「另存为」，但「把文件正文复制进剪贴板」全仓缺失。
用户想把一份 Markdown 粘到别的编辑器或聊天框时，只能先「另存为」再打开文件复制，路径很长。
此外文件动作散落在 8 个入口（见 MEMORY 的盘点），新能力若在各入口各写一遍会继续加剧分裂。

## 设计决策

1. 做成一个可复用菜单项 `FileCopyContentMenuItem`，放在 `file-menu/`，与 `FileSaveAsMenuItem` 同构。
   新增即收敛：所有入口共享同一套读取、解码、错误码与反馈，不复制实现。
2. 读取走 `readFileCopy` 原始字节 + `TextDecoder` 解码，不走 `readTextFile`。
   原因：`readTextFile` 有 256 KB 硬上限而 `readFileCopy` 是 50 MiB，两者口径不一致会出现
   「另存为能存、复制却说太大」。复制的边界必须与另存为完全相同。
3. 读取端口是文件所属 workspace Host 的 `fileService`，路径保持该 Host 语义，不转成本机路径。
   因此远端工作区也能复制，不依赖 `platform.canOpenLocalFiles`。
4. 文案叫「复制内容」，不叫「复制为 Markdown」：这个动作对 `.txt` / `.json` / 代码文件同样成立，
   写「Markdown」会误导。
5. 菜单位置紧跟「另存为」，在「复制绝对路径 / 相对路径」之前：打开类 → 内容类 → 路径类。

## 行为

| 环节         | 位置                      | 行为                                                                     |
| ------------ | ------------------------- | ------------------------------------------------------------------------ |
| 菜单项       | `FileCopyContentMenuItem` | `CopyIcon` + 「复制内容」（`fileActions.copyContent`）                   |
| 读取         | `readFileCopyText`        | `stat` → 分块 `readFileRange` → 前后尺寸/mtime 核对 → `TextDecoder` 解码 |
| 写入         | handler                   | `navigator.clipboard.writeText(text)`，成功 toast「已复制内容」          |
| 剪贴板不可用 | handler                   | 判空后 toast 失败，不静默                                                |
| 读取中       | 组件                      | 防重入 + 菜单项禁用，避免连点触发多次读取                                |

## 所有权与不变式

- 内容读取的唯一入口是 `file-menu/fileCopy.ts` 的 `readFileCopyText`，它只包装既有 `readFileCopy`，
  不再开第二条读取路径。
- 剪贴板写入是本组件唯一副作用，不持有 task/session/stream 状态，不发服务写调用，不落盘。
- 与「另存为」共享 `MAX_FILE_COPY_BYTES = 50 MiB` 与 `file_changed` 一致性校验。

## 失败语义

| 错误码                                                  | 来源           | 用户提示                                   |
| ------------------------------------------------------- | -------------- | ------------------------------------------ |
| `file_too_large`                                        | `readFileCopy` | 「暂不支持复制超过 50 MiB 的文件内容。」   |
| `file_size_unavailable` / `not_a_file` / `file_changed` | `readFileCopy` | 「当前环境不支持读取文件内容」             |
| 剪贴板不可用 / `writeText` reject                       | 浏览器         | 「复制内容失败，请检查剪贴板权限后重试。」 |

所有失败都记 `logger.warn` 且不向上抛；`file_changed` 与「另存为」一致，不自动重试。

## 迁移边界

- 不新增协议 schema、服务接口或 shared 类型；复用 `FileCopySource`（`stat` / `readFileRange`）。
- 本次只接入三个主入口：预览卡 `OpenSplitButton`、正文文件链接 `message.tsx`、文件树行
  `WorkspaceFileTreeRowView`。Git 变更卡、产物按钮、图片预览不在本轮范围。
- 不改动既有的「另存为」「复制路径」「在文件管理器中打开」行为。

## 对应测试

- `packages/ui/test/fileCopyContent.test.ts`：验证 `readFileCopyText` 的 UTF-8 解码、BOM 处理、
  分块读取与 `file_too_large` 错误码；以及三个入口都挂载了「复制内容」菜单项。
- 手动验收：打开任一 `.md` 产物的「打开」下拉 →「复制内容」→ 出现成功 toast →
  在聊天输入框粘贴得到原始 Markdown 文本。
