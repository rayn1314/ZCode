# 任务完成通知只在会话真正停稳时触发

涉及包：`packages/shared`（sessions-index 事实与共享判据，本 spec 主责）、
`apps/zcode-cli/packages/bootstrap`（从 ConversationSnapshot 派生 settled）、
`apps/zcode-cli/packages/core` 与 `apps/zcode-cli/packages/contracts`（mid-turn 通知投递事件）、
`packages/ui`（桌面任务通知）、`packages/desktop`（手机推送 Host 观察器）。
配套规格：`docs/web-remote-control/mobile-event-push.md`。

## 背景与问题

桌面“任务通知”和手机推送的 `task_completed` / `task_failed` 都按 sessions-index 的 phase
边沿触发：`running/prewarming → completedSuccess/error` 就发一次。但 `phase` 是**回合级**的
`SessionControl.phase`，不是整条任务的结束状态：后台任务通知轮、goal 续跑轮、队列自动续跑轮、
每个 agent 回合结束时都会把它置成 `completedSuccess`，下一轮开始又回到 `running`。

于是长任务会在每个中间回合结束弹一次“任务已完成”，本机日志里 `sess_9c524410` 一天产生
90 条 `task_completed`，最短间隔只有数秒。上一轮“任意轮次终态都触发队列自动续跑”的改动
（`54c631b7`）和 v4.2.0 的子代理 parked 中间通知又把中间回合变多，放大了噪声。

## 设计决策

- **D1 `settled` 是 CLI 从完整快照派生的权威事实**：`deriveSessionSummary` 计算并下发
  `SessionSummary.settled`（additive optional boolean），唯一判据来自 `ConversationSnapshot`：
  - `control.phase` 已终态（`completedSuccess` / `completedInterrupted` / `error`）；
  - `control.activeWorks` 为空（含 compact、goalVerifier、primaryTurn）；
  - 没有 `backgroundWorks` 处于 `running`，也没有 `resultPending` 且尚未投递结果
    （`resultDelivered !== true`）的条目；`resultPending` 条目作为活动历史保留在面板，
    通知注入模型上下文后由 `resultDelivered=true` 消除阻挡（idle 轮由 `TurnStarted` 消费，
    mid-turn 由 `BackgroundTaskNotificationDelivered` 事件告知投影）；
  - `subagents.running` 为空，没有在跑的 workflow run；
  - goal 不在会自动续跑的状态：`active` / `verifying` / `notSatisfied`；
  - 没有会自动提升的队列项：`queue.items.length > 0 && queue.autoDrain`；
  - `pendingCommands` 为空；
  - `pendingInteractions` 为空（等待用户的交互由各自的权限/提问通知负责）。
- **D2 共享判据 `isSessionSettled`**：`packages/shared` 导出唯一消费判据；`settled` 字段在场时
  直接采信；旧 CLI 缺省时用摘要现有字段（terminal phase + 无 background/compact/subagent/
  live workflow/自动续跑 goal/pending interaction）保守回退。桌面通知与手机推送共用该函数。
- **D3 进入终态停稳才通知，停稳期间不重复**：同一终态且上一帧已停稳不发第二遍；从“终态未停稳”
  变成“终态停稳”（如后台工作收口、compact 结束而没有新回合）补发一次。
- **D4 不用定时器/debounce**：队列、goal、后台工作、交互都是快照里可枚举的事实；`settled` 变化
  参与 `summariesEqual`，变化时一定产出 sessions-index delta。
- **D5 hydration 降级保护延续**：冷恢复 draft 窗口沿用基线 phase 时必须沿用基线 `settled`
  （基线缺失则保持缺失），避免 hydration 补齐 `settled=true` 被误判成一次任务完成。

## 行为

| 场景                                                     | 通知                                              |
| -------------------------------------------------------- | ------------------------------------------------- |
| 普通用户回合结束，无排队/后台/续跑                       | 发一次完成通知                                    |
| 回合结束但 autoDrain 队列还有消息                        | 不发；队列跑完、最后一个回合停稳后发一次          |
| 回合结束但后台 Bash/子代理/workflow 仍在跑或结果尚未投递 | 不发；全部收口且停稳后发一次                      |
| goal 处于 active/verifying/notSatisfied                  | 不发；goal 暂停/验证失败/完成且会话停稳后按终态发 |
| 队列被 Stop 暂停（autoDrain=false 且有项）               | 队列不会自动续跑，按当前终态停稳判断              |
| compact 进行中、有 pendingCommands、有待处理交互         | 不发完成通知                                      |
| 旧 CLI 不下发 settled                                    | 用摘要现有字段回退；缺字段视为无该阻碍            |
| 冷恢复/重连快照、hydration 补齐                          | 只建基线，不补发历史通知                          |

## 所有权与不变式

- `settled` 的唯一生产方是 CLI `deriveSessionSummary`；消费方只读，不各自拼装条件。
- `web-remote-relay` 为复用共享判据显式声明依赖 `shared`（`architecture-policy.yaml` 与
  `packages/shared/src/web-remote-relay/module.ts` 同步）。
- 手机推送沿用既有约束：ZBot 派发的执行不推、初始/恢复快照不推、交互通知仍按各自边沿触发。
- 桌面通知的窗口聚焦抑制、3 秒去重与短信道不变。
- `hasBackgroundWork` 保持“running 后台工作”的既有侧栏语义，不把 `resultPending` 混进去。

## 失败语义

- 旧 CLI 缺 `settled` 时不会报错，回退判据可能对排队自动续跑较宽松，但不产生额外通知。
- 通知发送失败维持既有 warn 语义，不重试、不阻塞 sessions-index 投影。
- 不新增定时器或重试机制。

## 迁移边界

`SessionSummary.settled` 与 `BackgroundWorkSummary.resultDelivered` 均为 additive optional
字段，无持久化格式迁移；旧桌面忽略这些字段，新桌面连接旧 CLI 走回退判据；旧手机推送服务不受
字段影响。新增 `BackgroundTaskNotificationDelivered` 仅为内存事件（`MEMORY_ONLY_EVENT_TYPES`），
不落 transcript/DB。

## 验收

- A1 CLI 派生：普通完成回合 `settled=true`；队列 autoDrain、后台 running、
  resultPending 尚未投递、active/verifying/notSatisfied goal、live workflow、pending
  command/interaction 时为 false，结果投递后转为 true；`settled` 翻转会产出 sessions-index
  upsert delta。
- A2 桌面通知：`running → 终态未停稳` 不发；随后同终态 `settled=true` 发一次；重复停稳帧不重发。
- A3 手机推送：`running → 终态未停稳` 不产 `task_completed` / `task_failed`；进入停稳后产一次；
  `completedInterrupted` 仍不产 `task_completed`。
- A4 旧 CLI 无 `settled` 时按现有摘要字段回退且不抛错。
