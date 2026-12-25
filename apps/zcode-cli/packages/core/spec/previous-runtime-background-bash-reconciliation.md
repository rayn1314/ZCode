# 上一代 runtime 中断的后台 Bash 对账与停机终态补发

涉及包：`core`（主实现）、`contracts`（新增 session entry 类型常量 `runtime/previous_runtime_background_notice`）。

## 背景与问题

同一个 workspace 的父会话与后台 Bash 跑在同一个 runtime 进程里。上一代 ZCode runtime 进程退出后，
正在运行的后台 Bash 随之停止或被遗留，但其完成通知只在内存命令队列与 `session_input` 账本里，且
`BackgroundTaskStarted/Updated/Completed` 属于 `MEMORY_ONLY_EVENT_TYPES`，不落 transcript / DB。
新进程恢复会话时 `RuntimeTaskRegistry` 为空，transcript 里只剩后台 Bash 启动 part（含 `exec_…`
taskId 与输出文件路径），模型收不到任何完成/中断通知，会以为命令还在跑。

2026-12-17 云机案例（`sess_3055c352-6f2c-4141-a6ba-3c920b5be7cc`）：后台 Bash `exec_2aa3792a…`
（`gate:closure`，已跑 12 分钟）在 03:54:33 服务端 release 更新停 core 时被取消，终端通知被
`shuttingDown` 守卫丢弃（`runtime.background_task_notification.shutdown_suppressed`）；09:20 恢复会话时
`interruptedTurn:false`、`interruptedToolCount:0`，无任何对账补发，模型直到用户追问才发现命令早已死掉。
现有恢复对账 `collectPreviousRuntimeAgentInterruptions` 只覆盖后台 Agent，后台 Bash 是空白。

## 设计决策

- **D1 触发点与会话恢复同一条漏斗**：对账挂在 `resumeFromStore`，与 Agent 对账并列执行。恢复本身不开新轮、
  不调用模型；结果合并进 `pendingPreviousRuntimeNotice`，在下一轮第一次请求前作为 `task_status`
  隐藏提醒落盘并进入上下文。不自动重跑任何命令。
- **D2 两条来源、两种精度**：
  1. **未知结果对账（硬崩溃/任意非可控退出）**：扫描 active messages 中上一代进程启动的后台 Bash
     launch part，判断其是否被中断；命中后补一条 `local_bash` 任务通知，明确写「runtime 进程在命令结束前
     退出，结果未回报，命令可能随 runtime 被终止，也可能仍在外部运行；先检查输出文件」。
  2. **可控停机精确终态**：runtime 正在关闭（`shuttingDown`）时后台 Bash 的终端通知会被守卫丢弃；在丢弃
     之前把已知终态写进持久 session entry `runtime/previous_runtime_background_notice`
     （id 稳定为 `previous-runtime-background-notice:<taskId>`）。下次恢复读到该 entry 时补发带精确
     状态、退出码与输出文件的通知，不再使用「结果未知」话术。
- **D3 启动事实结构化，旧 part 回退解析回执**：新 Bash 后台启动在 tool part
  `metadata.backgroundTask = { taskId, outputFile? }` 写入结构化事实（经 `recordBackgroundTask` →
  `ToolExecutionResult.backgroundTask` → 结算写入，与 Agent 的 `result.subagent` 同一套路）；
  没有该字段的旧 part 按四种后台启动回执文本解析 taskId 与 `Output is being written to:` 路径。
  `backgroundTask` 只在 `status === "backgrounded"` 的结果上写入，前台 Bash 不写。
- **D4 判据只读可证明事实**：
  - 未知结果路径：launch part 的 `state.time.start < runtimeStartedAt`（`performance.timeOrigin`）、
    当前 `runtimeTaskRegistry` 没有该 taskId、active transcript 没有该 taskId 的非 `parked`
    `<task-notification>`、没有该 taskId 的停机精确 entry。
  - 停机精确路径：对应的后台 Bash launch part 仍在 active transcript 中（防 rewind 后旧 entry 误报）、
    当前 registry 没有该 taskId、transcript 没有该 taskId 的通知。不按进程启动时间过滤：同进程重建
    runtime（常驻池回收后再打开）同样要补发上一实例关闭时记下的终态。
  - 去重以 transcript 中 `<task-notification>` 块的 `<task-id>` 为准（与 Agent 对账共用同一组解析正则）。
- **D5 停机记录的写入点覆盖取消与自然结束**：
  - `stopLocalBashBackgroundTask` 在 `cancelBackgroundTask` 返回快照后、`shuttingDown` 为真时写入；
  - `shouldEnqueueRuntimeBackgroundTaskNotification` 在 `shuttingDown` 分支、工具为 Bash 且不是被封存的
    `subagent_child` 时，用 registry 已更新的终态再写一次（覆盖 retire 等自然结束场景）。
  同一 taskId 写同一条 entry（幂等 upsert），缺失字段从 registry 补齐。
- **D6 不自动恢复、不改变 registry / 事件流 / 历史**：只写一条待发 session entry 和下一轮的隐藏提醒；
  不重放命令、不复活任务、不修改已有 tool part 或事件流。

## 行为

`resumeFromStore` 在 `discardPersistedPendingSteerInputs` 之后调用两个对账：

1. `collectPreviousRuntimeAgentInterruptions`（原有，不变）产出 Agent 中断提醒；
2. `collectPreviousRuntimeBashInterruptions`（新增）：
   - 扫描 active messages 的 `text` part 收集已通知 taskId（忽略 `parked`）；
   - 扫描 `tool == "Bash"`、`state.status == "completed"` 的 part，读取结构化 `metadata.backgroundTask`
     或解析四种回执文本（显式 `run_in_background`、超时转后台、用户手动转后台、assistant 模式自动转后台），
     取得 `taskId` 与输出文件路径；
   - 读取本会话 `runtime/previous_runtime_background_notice` entries，仅保留 launch part 仍在、未通知、
     不在当前 registry 的条目，格式化为精确通知；
   - 对剩余上一代 launch part 做未知结果判定并格式化为未知通知；
   - 两类通知各带一段说明，拼成一段字符串（与 Agent 提醒以空行连接）；
3. `pendingPreviousRuntimeNotice` 在下一轮 `collectInputAttachments` 中以一条
   `systemReminderAttachmentEntry("task_status", notice)` 落盘，随后清空。

可控停机记录数据：
`{ taskId, toolCallId?, command?, description?, status, exitCode?, outputFile?, completedAt? }`。
通知格式沿用 `formatTaskNotification({ taskType: "local_bash", ... })`：
- 精确通知：`<status>` 使用现有归一化（completed / killed / failed），`<summary>` 写明
  「因 ZCode runtime 停机被停止（退出码 N）」或「在停机前完成（退出码 N）」；
- 未知通知：`<status>failed</status>`，`<summary>` 写明 runtime 进程在命令结束前退出、结果未知；
  输出文件路径写入 `<output-file>`。

## 所有权与不变式

- **唯一所有者**：runtime 装配内 `resumeFromStore` 负责对账；`stopLocalBashBackgroundTask` 与
  `shouldEnqueueRuntimeBackgroundTaskNotification` 负责在停机路径写精确 entry；`session entry` 是
  停机事实的持久载体；transcript tool part 是启动事实的载体；transcript 中的 `<task-notification>`
  是唯一送达记录与去重依据。
- **不变式**：
  - 不对当前 registry 里存在的 taskId 发中断通知（活体豁免）；
  - 不对已经在 transcript 通知过的 taskId 重复补发（含上次对账落盘的隐藏提醒）；
  - active 分支之外（rewind 掉）的旧停机 entry 不生效；
  - entry id 稳定，同一 task 重复写入覆盖同一行；
  - 对账不改 registry、不发事件、不改 tool part、不触发模型轮次；
  - `subagent_child` 已封存的后台 Bash 通知不写停机 entry、不补发（保持「封存即不通知」语义）。

## 失败语义

- 读取 session entries 抛错 → `warn`，继续做未知结果对账，不阻断 resume；
- 写停机 entry 抛错 → `warn`（不阻断关闭）；下次 resume 走未知结果对账兜底；
- sessionStore 缺 `saveSessionEntry` / `sessionEntries` → 静默跳过对应能力（能力缺席不是故障）；
- part metadata 形状不合法或回执文本无法解析 → 跳过该 part，不猜测；
- 无法取得输出文件路径 → 通知仍发出，但不带 `<output-file>`，正文提示结果未知；
- 停机时若未拿到终端快照（如 `cancelBackgroundTask` 返回 undefined），不写精确 entry，由下次恢复的
  未知结果对账兜底；
- 停机 entry 仅在对应 launch part 仍存在于 active transcript 时生效，避免 rewind 后的幽灵通知。

## 迁移边界

- 升级前写下的旧 Bash part 通过回执文本解析照常对账；升级后的新 part 走结构化字段。
- 历史 session 中上一代 runtime 遗留的后台 Bash，在用户下次打开并发送下一轮时收到一次中断提醒；不会主动
  为未打开的会话发通知，也不会自动执行任何命令。
- 不改动 `TaskOutput` / `BashOutput` 工具面与 UI 投影；本提醒是隐藏的 `task_status` 附件，不产生新的可见消息。
- 回滚：移除 `resumeFromStore` 的 Bash 对账调用、停机写入调用及 `backgroundTask` metadata 即可回到现状；
  新增 entry 类型和旧数据无副作用。

## 验收

- **A1** 旧 part（仅回执文本）后台 Bash → 下一轮模型请求文本包含中断说明、`<task-id>`、`<tool-use-id>`、
  `<status>failed</status>`、`<output-file>` 与「结果未知」摘要，且恢复本身不发起模型请求。
- **A2** 新 part（`part.metadata.backgroundTask`）即使回执文本缺失也能识别并通知。
- **A3** 四种回执文案（显式后台、超时转后台、用户手动、assistant 模式）均能解析出 taskId 与输出文件。
- **A4** 本进程 runtime 启动的（`start >= runtimeStartedAt`）不报。
- **A5** 当前 registry 存在的 taskId 不报。
- **A6** transcript 已存在该 taskId 的 `<task-notification>` 不报。
- **A7** 前台完成的 Bash 不报。
- **A8** 连续两次 resume + 下一轮后不重复补发（第二次请求只出现历史里那一条提醒）。
- **A9** 存在停机精确 entry 时优先发精确通知（`<status>killed</status>`、退出码、停机说明），且与同 task 的
  未知通知不重复。
- **A10** 停机精确 entry 在 launch part 已被 rewind 掉（不在 active messages）时不生效。
- **A11** `stopLocalBashBackgroundTask` 在 `shuttingDown` 时把精确终态（status/exitCode/outputFile）写入
  `runtime/previous_runtime_background_notice` entry，id 稳定为 `previous-runtime-background-notice:<taskId>`。
- **A12** `subagent_child` 且通知已封存时不写停机 entry、不补发。
