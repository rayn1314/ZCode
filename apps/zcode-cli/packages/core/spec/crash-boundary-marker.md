# 崩溃边界标记与会话在线表判活（process crash marker + presence liveness）

涉及包：`core`（本 spec 主责：冷恢复判定、崩溃边界标记、hydration 尾部计数）、
`adapters`（`session_runtime_presence` 迁移、注册写入、启动清扫、删除预检判活）、
`contracts`（`SessionResumed` 增加可选字段）。其它消费方（`bootstrap` / V4 投影、CLI 展示）
只读事件，不引入新写入路径。

## 背景与问题

自建版云机上的 agent worker 是承载全部会话的单个进程。一次撞到 V8 堆上限后它被静默杀掉，
5 个根会话 + 1 个子代理停在半截。事后核查发现两个正确性缺陷：

1. **崩溃不留痕。** 中断标记只在用户取消路径写：
   `core/src/runtime/methods/turn.ts` → `interrupt-marker.ts`，source 固定
   `interrupt_marker`，文案 `[Request interrupted by user]`。硬崩什么都不写；
   `resume.ts` 只 hydrate 历史、不重放，`SessionResumed.interruptedToolCount` 是唯一痕迹。
   实测崩溃后 DB 里 0 条 interrupt marker，6 条未完成的 assistant 消息就那么停着。
2. **presence 是坟场。** `session_runtime_presence(session_id, owner_id, process_id)`，
   `owner_id = pid:uuid`；只在 `unregister` / `close()` 删行，启动不清理死 pid。实测
   186 行 / 173 会话 / 7 个 pid，其中 178 行是死 pid，同会话多代 owner。唯一清理逻辑在删除会话
   的 inspection（`repositories/sessions.ts`）里用 `process.kill(pid, 0)` 判活，会被 pid 复用骗。
   外部看护 `lscz-auto-continue` 因此把陈旧行当成「会话仍在跑」。

## 设计决策

### D1 崩溃用「边界标记」留痕，**不自动重放**被打断的回合

最后一条 assistant 缺 `time.completed`，或最后一轮仍有未完成 tool part，只能证明进程在
那一轮中途死亡；不能证明工具没执行。工具可能已经写文件、发请求、扣费，重放会重复副作用。
因此冷恢复只补一条隐藏提醒（模型可见、UI 不可见），把「上一轮为什么停」告诉模型，由模型
在下一轮自行判断是否需要继续。代价是恢复后不会自动接着跑，需要外部看护或用户发起下一轮；
这是有意的取舍。

判定只取 hydration 已有的两件事，不另起一套：

- `interruptedToolCount`：已有计数，按 part 状态（非 completed / error）统计；
- 新增 `trailingInterruptedToolCount`：同一段 `addToolResultsFromParts` 产出，只在**最后一个
  真实用户输入之后**累加。全历史计数会把「早先被用户取消过的轮次」算进来，导致正常结束的
  会话被误标崩溃，所以崩溃判定用尾部计数。

### D2 source 语义：`process_crash` 与 `interrupt_marker` 区分

`appendInterruptMarker` 抽出一条共用的落盘函数，保留默认行为（source `interrupt_marker`、
原文案），崩溃路径用：

- source：`process_crash`（`RuntimeMessageSource` 新成员，写入
  `info.semantics.source` 与 `metadata.runtimeMessage.source`）；
- 文案：`[Previous turn interrupted by process crash]`（与现有 marker 同风格）。

两者都是普通 user 文本、hidden system_reminder、`visibility: model-only`、provider 可见、
transcript 隐藏；区别只在 source 与文案。外部统计 / 看护可以只认 `interrupt_marker`
（用户主动停止），不会把崩溃混进取消率。

### D3 去重与幂等

只在「最后一条 assistant 之后」找中断类标记（`interrupt_marker` / `process_crash`）：

- 用户取消时标记就在被取消轮次末尾，命中则不写崩溃标记，避免把用户主动停止误报成崩溃；
- 上一次 resume 已补过 `process_crash` 时，再恢复一次仍会命中同一条标记，只保留一条；
- 更早轮次的标记不属于本轮，不作为去重依据。

`SessionResumed.interruptedTurn` 独立于「是否写了标记」：它是「上一轮没走完」的事实，
用户取消与崩溃都为 true。

### D4 在线表判活：boot_id + pid_start_time，一个判据两处共用

`session_runtime_presence` 追加两列（迁移 `0029`，历史 SQL 不动）：

- `boot_id`：Linux `/proc/sys/kernel/random/boot_id`，每次开机唯一；
- `pid_start_time`：Linux `/proc/<pid>/stat` 第 22 列（从最后一个 `)` 之后数下标 19）。

判活顺序（`adapters/src/storage/session-store/presence-liveness.ts` 的
`isPresenceRowLive`）：

1. 两边 boot_id 都可读且不一致 ⇒ 跨开机陈旧，删；
2. Linux 上 `/proc/<pid>/stat` 不存在，或进程状态为 `Z` / `X` ⇒ 删
   （`kill(pid, 0)` 对僵尸同样成功）；
3. 行里有 `pid_start_time` 且读得到当前值 ⇒ 一致才活（不一致即 pid 被复用）；
4. 证据不足（旧行没有 starttime、非 Linux）⇒ 只在 boot_id 不一致时删，其余退回
   `kill(pid, 0)`：ESRCH 判死、EPERM 保守判活。

注册时写入本进程身份；`owner_id = pid:uuid` 的语义与主键不变，同一 pid 的新代次仍是新 owner。
启动清扫在 store 打开后、任何 owner 注册前执行，删除所有判死行；不删 `owner_id` 等于本实例的
行。并发多进程注册：同一 boot 的活进程行带同一 boot_id 与自己的 starttime，判活保留，不会互删。

这里是**降级边界**：非 Linux 或旧行没有 starttime 时，pid 复用识别不出来，只能靠 boot_id
与 kill 近似判活。不再出现「裸 kill(pid, 0) 是唯一判据」的路径。

### D5 两处判据只能有一份

启动清扫（`SqliteSessionStore.sweepStaleSessionRuntimePresence`）与删除预检
（`inspectSessionDeletions`）都调用 `isPresenceRowLive`。删除预检命中死行时顺手删除，
活行仍置 `foreignRuntime`，阻止误删别人正在跑的会话。

### D6 时序

```mermaid
sequenceDiagram
    participant P as 新进程 (worker)
    participant S as SqliteSessionStore
    participant DB as sqlite
    participant R as AgentRuntime
    P->>S: open(dbPath)
    S->>DB: migrate (0029 加列)
    S->>DB: sweep 判死行 (无 owner 注册)
    P->>S: registerSessionRuntime(sessionId)
    S->>DB: insert(owner_id, boot_id, pid_start_time)
    P->>R: resumeFromStore()
    R->>DB: 读 messages / hydrate 历史
    R->>R: interruptedTurn = 尾部未完成 || 最后 assistant 无完成时间
    alt interruptedTurn 且尾部无标记
        R->>DB: 写 process_crash 隐藏提醒（不进可见对话）
    end
    R-->>P: append SessionResumed{interruptedTurn, ...}
```

## 行为

- 崩溃后首次打开会话：补一条 `process_crash` 隐藏提醒，接回当前进程 messageHistory，
  `SessionResumed.interruptedTurn = true`，不启动模型请求。
- 正常结束的会话：不写标记，`interruptedTurn = false`。
- 用户取消后再恢复：已有 `interrupt_marker`，不重复写；`interruptedTurn = true`。
- 同一会话重复 resume：只保留一条崩溃标记。
- 启动时：跨 boot_id / 同 boot 内 pid 复用 / 死 pid 的 presence 行被清；当前进程与活进程行保留。
- 删除预检：死行清掉且不阻塞删除；活行仍报告 `foreignRuntime`。

## 不变式

1. 崩溃标记只写一次，且只在「上一轮没走完」时写；不重放。
2. 崩溃标记与用户取消标记共存时，以已有的为准，不叠加。
3. presence 行的存活判定只有一个实现（`isPresenceRowLive`），启动清扫与删除预检共用。
4. 本进程自己注册的行永不被清扫；并发活进程的行不被互相删除。
5. migration 只追加，历史迁移 SQL 与 checksum 不变；`schema.baseline.sql` 同步新列。

## 失败语义

- 崩溃标记落盘失败：只丢这一条上下文，resume 继续；`interruptedTurn` 事件仍按事实上报。
- presence 清扫失败：启动直接失败（SQLite 级错误，与其它迁移/写入失败同等对待），不静默带病运行。
- boot_id / starttime 读不到：退化为 kill 判活，可能保留 pid 复用的旧行；下一次开机 boot_id
  变化后仍会被清。不会因为读不到而删掉真正存活的 owner。

## 迁移边界

- 老库升级：`0029` 只加两列可空列，旧行 `boot_id` / `pid_start_time` 为 NULL。启动清扫对这类行
  没有精确证据，按 kill 判活：死 pid 立即清掉；被复用的活 pid 会暂时保留，下次开机因 boot_id
  不匹配（新行）或人工清理消失。这是明确接受的一代遗留。
- 旧版本进程与新版本混跑：旧进程写入的行没有 boot_id，仍按旧语义注册与删除；新进程清扫不会
  误删它的活行（kill 判活），但无法排除 pid 复用。
- 历史迁移 `0027` 的建表 SQL 保持不变；`0029` 在其后补列。删除预检的清理行为从「只删 ESRCH」
  改为「按统一判据删」，属于同一职责内的判据替换，不改变表结构语义。
