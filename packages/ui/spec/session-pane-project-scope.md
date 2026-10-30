# 会话面板的项目归属解析：非任务会话问所属主会话

- 主责包：`packages/ui`
- 跨包影响：`packages/services`（`project.resolveSessionDirectories` 与远端单根不变式 `project.remote-project-required` 的口径不变，只改调用方问谁）。

## 背景与问题

桌面端在远端 workspace（实测：WSL 上的 Source Server）里，从子代理面板手动给子会话续跑，发送直接被拦下：

- 界面提示「发送失败，请稍后重试。」，报错详情 `project.remote-project-required`；
- 同一次操作里 `@` 文件候选也整块不可用（同样的归属解析失败）。

根因是调用方拿错了 taskId。子代理子会话（`task_type='subagent_child'`）与框选辅助对话都不是项目任务：sessions-index 只收录 `interactive` / `fork` / `workflow_parent`，所以它们**永远不会**出现在 `tasks` 表里。而 `SessionPane` 发送前会用当前会话 id 调 `projectService.resolveSessionDirectories` 记 Recent 归属，`@` 文件候选也用它解析附加根目录。

`ProjectRepository.resolveDirectories` 查不到行时 `project` 为 `null`：

- 本地宿主：`assertRemoteTaskDirectories` 早退，静默返回 `projectId: null`，所以本地一直没暴露；
- 远端宿主：远端会话必须属于单根项目，抛 `project.remote-project-required`，发送在提交命令前就失败。

## 设计决策

1. **问对会话，而不是放宽远端不变式。** 项目归属解析按面板形态取 taskId：`selectionSideChat` 与 `subagentChild` 一律问 `rootSessionId`（所属主会话，真正的项目任务），其余形态（含 `interactive`、fork 会话）保留自身 id。远端「会话必须有项目」的不变式是防「远端会话无归属就建目录」，不该为读路径开口子。
2. **一个派生值，两处消费。** `SessionPane` 内派生一次 `projectScopeSessionId`，Recent 归属（`dispatchCommand`）与 `@` 文件候选（`projectScopeSessionId` prop 经 Composer → ChatPromptEditor → LexicalChatInput → MentionPlugin）共用，避免两份口径漂移。
3. **根会话缺失时跳过归属查询。** 取不到 `rootSessionId` 时不退回 child id 去问（那正是会抛错的路径），保持草稿已有归属直接发送。
4. **MentionPlugin 的 `sessionId` 语义不变。** 它同时决定 Plugins 分组的 catalog authority，新增独立的 `projectScopeSessionId` 只影响文件候选的根目录解析。

## 行为

- 子代理子会话 / 辅助对话发送：`resolveSessionDirectories` 收到 `taskId = rootSessionId`，`sendText` 仍发往 child 会话。
- 普通会话与 fork：即使宿主下发了 `rootSessionId`，归属仍按自身 id 解析（fork 有自己的项目归属）。
- 子会话面板 `@` 文件候选：按所属主会话解析附加根目录；本地多根项目因此能搜到项目其它根，远端（单根）结果与工作区根一致。
- 目标会话与当前面板会话不一致（`targetSessionId !== sessionId`）时，仍按目标会话 id 解析。

## 所有权与不变式

- 项目归属的唯一事实源仍是 `tasks` 表（`packages/services`）；UI 不推断项目，只决定「用哪个 taskId 去问」。
- 「哪些会话是项目任务」由 sessions-index 成员类型决定（`interactive` / `fork` / `workflow_parent`）。凡是不在该集合里的会话（子代理子会话、辅助对话），项目归属一律继承所属主会话。
- `project.remote-project-required`、`project.remote-single-root-required`、`project.cwd-not-in-roots` 的判据与错误码不变。

## 失败语义

| 场景                                   | 出口                                                 |
| -------------------------------------- | ---------------------------------------------------- |
| 子会话面板发送，根会话可解析           | 正常发送，Recent 记在根会话的项目下                  |
| 子会话面板发送，拿不到 `rootSessionId` | 跳过归属查询，沿用草稿归属发送（不抛错）             |
| 普通会话远端无项目行                   | 仍抛 `project.remote-project-required`（既有不变式） |
| 归属查询 RPC 失败                      | 沿用原样：错误冒泡到发送失败提示，不静默吞掉         |

## 迁移边界

- 只改 UI 调用口径，不改任何落库数据与远端不变式；已存在的 Recent 记录（子会话发送记成 `projectId: null`）不回溯。
- 本地工作区行为变化仅限「子会话发送的 Recent 归属」与「子会话 `@` 文件根目录」两处，均向所属主会话收敛。

## 验收

- `packages/ui/test/v4SessionPaneComposerContinuity.test.ts`：`selection_side_chat` / `subagent_child` 按 `rootSessionId` 解析归属并把同一个值下发给 composer；`interactive` / fork 保留自身 id；四种形态都仍然发出 `sendText`。
- `packages/ui/test/projectMentionProviders.test.ts`：`@` 文件候选按传入的 taskId 解析附加根目录（既有用例覆盖 provider 契约）。
