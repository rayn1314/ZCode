# 定时任务：拆分「开始时间」与「重复频率」，并支持一次性任务

涉及包：`shared`（领域类型）、`services`（调度语义 / 仓储 / 迁移）、`desktop`（scheduler）、`ui`（表单与卡片）。

## 背景与问题

改造前，触发时机被压在一个字段里：

- 权威规则是 `scheduleRule { unit, interval, hour, minute, weekdays, monthDays, months, anchorAt }`，
  其中 `anchorAt` 由 `AutomationService` 在写入时填成 **本次创建/修改的真实时刻**，用户无法指定。
- 间隔类规则（每 N 分钟 / 每 N 小时）以 `anchorAt + k * interval` 推进，相位被锁死在「点保存的那一刻」。
- 日历类规则（每天 / 每周 / 每月 / 每年）从 `anchorAt` 所在的日/周/月/年开始搜索，用户无法表达「从某天才开始」。
- 一次性任务在管理页**没有入口**：`AutomationEditView` 写死 `recurring: editing?.recurring ?? true`，
  「无限重复」「最大运行次数」两个 i18n 键没有任何控件引用；频率下拉里也没有「不重复」。
  只能靠会话内的 `CronCreate` 工具（`delayMinutes` 或绝对日期 cron + 省略 `maxRuns`）创建，
  而且卡片上会被显示成「自定义」。

结论：这是两个正交概念被合并成一个：**什么时候开始** 与 **多久重复一次**。

## 设计决策

1. **增加 `scheduleRule.startAt`（毫秒，绝对墙钟）作为「首次触发时刻」**，`anchorAt` 降级为「推进基准」。
   - 创建/修改时 `anchorAt = startAt ?? 本次保存时刻`，保持所有既有计算路径与旧数据语义不变。
   - 字段落在 `schedule_rule` 的 JSON 里，**不需要列迁移**。
2. **一次性任务不新增 `repeat` 字段**，继续以既有唯一真源 `recurring === false && (maxRuns ?? 1) <= 1`
   表达（`isOneShotAutomation` 已按此判定，调度器终态、仓库 `markDispatched` 上限判定、卡片展示都复用它）。
   引入第二个「是否重复」标志会形成双真源，任何一处写入遗漏就是矛盾状态。
   - 一次性任务的 `scheduleRule` 仍然落库，承载 `startAt` 与展示用的时分；`unit` 取 `daily`/`interval 1`
     作为中性载体，真实触发时刻由 `startAt` 决定。
3. **新增任务级 `catchUpMissed`（默认 false）**：错过触发窗口（关机 / 休眠 / 退出）时是否补跑一次。
   - `false`：维持现状，misfire 记 `skipped` 并推进下一周期；一次性任务直接进入终态。
   - `true`：照常派发一次（`runId` 仍按原 `scheduledAt` 生成，幂等边界不变），派发后按正常结算推进。
4. **结束条件补齐控件**：`maxRuns`（最多运行 N 次）与 `endAt`（重复到某天）都进主表单；
   一次性任务隐藏次数控件（固定为 1）。

## 行为

### 开始时间

| 频率                                 | `startAt` 缺省                      | `startAt` 显式                                    |
| ------------------------------------ | ----------------------------------- | ------------------------------------------------- |
| 间隔类（每 N 分钟/小时/天/周/月/年） | 相位 = 保存时刻（现状）             | 相位 = `startAt`，首轮就是 `startAt`              |
| 日历类（每天/工作日/每周/每月/每年） | 搜索起点 = 保存时刻所在周期（现状） | 搜索起点 = `startAt` 所在周期，且不早于 `startAt` |
| 一次性                               | 不允许（UI 必填）                   | 触发时刻 = `startAt`，跑一次进入 completed        |

`startAt` 位于未来时，间隔类必须返回 `startAt` 本身而不是 `startAt + interval`。

### 结束条件

- `maxRuns`：只统计定时派发（`scheduled_run_count`），手动运行不计入；达到上限转 `completed`。
- `endAt`：首次 `nextRunAt` 晚于 `endAt` 时直接 `completed`，不产生运行记录。
- 两者可同时存在，先到者生效。

### 错过窗口

`nextRunAt <= now - 5 分钟` 判定为 misfire：

- `catchUpMissed=false` → 记 `skipped`，按周期推进（一次性进入终态）。
- `catchUpMissed=true` → 照常派发，`scheduledAt` 保留原计划时刻，历史里能看到迟到的一轮。

### 通道覆盖

管理页、协议 `automation/create|update` 与会话内 `CronCreate`/`CronUpdate` 使用同一组字段：
`objective` / `deadlineMs` / `catchUpMissed` / `endAt`。CLI 通道对 update 采用
undefined=保留、null=清除；create 时空目标描述等同于不设目标。

## 所有权与不变式

- `AutomationRepo` 是 `automations` 表的唯一写入者；`AutomationService` 是调度语义（`startAt`/`anchorAt`/`nextRunAt`/
  `recurring`/`maxRuns`/`endAt` 的重算）的唯一所有者。
- `scheduler` 只读 `nextRunAt` 并认领，不重新解释 `startAt`。
- 不变式：`anchorAt === startAt ?? 保存时刻`；`startAt` 一旦写入不被后续保存悄悄改写（规则内容未变时保留原值）。
- 一次性语义只由 `recurring/maxRuns` 推导，`scheduleRule` 不承载「是否一次性」。

## 失败语义

- `startAt` 非正数 / 非有限值 → `InvalidAutomationScheduleRuleError`，写库前拒绝。
- 一次性固定月日目标已陈旧（超过一分钟）→ `StaleOneShotAutomationScheduleError`，沿用既有逻辑。
- 补跑同样受 `maxRuns` 与 `endAt` 约束：达到上限或越过截止都不会额外派发。

## 迁移边界

- `schedule_rule` 新增 `startAt`：旧记录缺省，`computeScheduleRuleNextRunAt` 回退 `anchorAt`，行为与改造前完全一致。
- `catch_up_missed` 通过 `0008_automation_catch_up` 迁移以 `ALTER TABLE ... ADD COLUMN` 幂等补列；
  `AUTOMATION_SCHEMA` 与 `columns` 参与 0001 的 checksum，保持冻结不改。
- 旧 UI 不传 `catchUpMissed` 时保持 `false`，行为不变。
