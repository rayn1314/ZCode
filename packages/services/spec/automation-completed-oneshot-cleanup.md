# 定时任务：已完成的一次性任务自动清理并释放创建额度

涉及包：`services`（仓储、运行终态收口、调度循环）。

## 背景与问题

- 创建额度上限 `AUTOMATION_CREATE_LIMIT=20` 按 `automations` 全表行数计数（含已完成行），额度被跑完的一次性任务长期占用，用户新建任务会被拒绝；UI 快速拒绝同样按列表行数计数。
- 一次性任务跑完转 `completed` 后行与 `automation_runs` 历史永久留在库里；`restart()` 早已拒绝 `completed`（只有 `failed` 可重启），保留这类行没有功能价值。
- 历史存量（已躺着的 `completed` 一次性行）同样占名额，必须一并清掉。

## 设计决策

1. **清理范围只有一个谓词**：`lifecycle_status='completed'` 且 `isOneShotAutomation`（`!recurring && (maxRuns ?? 1) <= 1`，权威判定在 `automationCron.ts`，仓储层不用第二份手写 `recurring=0` 判定）。
   - 循环任务（`recurring=1`）即使因 `end_at` 到期转 `completed`，保留（历史与重启语义不变）。
   - `recurring=0` 但 `maxRuns>1` 的有限次任务跑完保留完成态，不自动删。
   - `failed` / `paused` / `active` 一律不删。
2. **挂载在运行真正终态收口之后**，不在 `markDispatched` 派发瞬间删：此刻 turn 还在跑，提前删行会让后续 `markRunOutcome` / `listRuns` / 宿主回写找不到行而孤儿化。
   - 唯一清理入口 `AutomationRepo.cleanupCompletedOneShot(automationId?)`：传 id 清单行、不传扫全表；lifecycle 层在 schedule / manual 两类触发的 outcome 回写成功并写入终态后调用它。`outcome='running'` 不清。
   - 不经过 turn 的收口点（`skipAndReschedule(finalize=true)`、`claimDue` 的 `end_at` 过期转 `completed`）由调度循环在收口之后补一次清理尝试；`claimDue` 那批过期行不在本轮认领返回中，靠下次 `list()` 惰性扫表兜底，启动初始化再兜一次最终存量。
3. **存量清理只挂一处**：`AutomationRepo.initialize()` 每次真实初始化（含启动准备流程的 `ensureReady`）后扫一次全表。清理语句本身幂等，多进程并发调用无副作用。不在 `list()` 重复挂载。
4. **事务与防误删**：单行清理在 `BEGIN IMMEDIATE` 事务内先尝试删 `automations` 行——`DELETE` 自带完整谓词（`completed` + 一次性语义），删不到（行不存在 / 状态已变 / 不是一次性）就提交空事务并返回 `false`，不碰其 runs；只有 automation 真删了才在同一事务删其全部 runs，保证「有行必有历史、无半删」。扫表清理同样逐行同一谓词、同一事务批量执行。
5. **best-effort 语义不变**：清理失败只记 `warn` 不抛错，不能改变 outcome 回写的结果；`cleanupCompletedOneShot` 返回实际删除行数供调用方记日志。

## 行为

- 一次性任务自然走到 `completed` 且 turn 真终态回写（`succeeded` / `failed` / `stopped`）完成后，`automations` 行与全部 `automation_runs` 行被删除，服务端计数与 UI 列表计数同时释放一个名额。
- 手动「立即运行」一次性任务：manual run 不是调度派发，不会推进 `scheduled_run_count`、不会转 `completed`，终态收口后清单行因仍是 `active` 不删除。
- `skipAndReschedule(finalize=true)` 收口的一次性任务在调度循环认领轮次后被删除；其 skipped run 一并清掉（无 turn、无后续回写，安全）。
- `claimDue` 因 `end_at` 过期转 `completed` 的一次性任务在下次 `list()` 或实例初始化时被清掉。

## 所有权与不变式

- `AutomationRepo` 是 `automations` / `automation_runs` 两表的唯一写入者，清理谓词与事务所有权全部收在仓储层；`automationRunLifecycle.ts` 只在终态回写后发出「尝试清理」请求，不拼 SQL。
- 不变式：一行只要不是「`completed` 且一次性」就永不被自动清理碰到；被清理的行，其 runs 必在同一事务内全部删除。

## 失败语义

- 清理接口调用失败（锁等待超时等）→ 调用方记 `warn` 继续主流程；存量行留待下次初始化扫表或下次终态收口重试，不抛、不重试、不阻塞。
- outcome 回写本身失败时不触发清理（行要等下次收口或扫表）。

## 迁移边界

- 无 schema 变更、无协议变更、不改 `AUTOMATION_CREATE_LIMIT` 与 UI 计数逻辑（删行后 UI 列表行数自然下降，计数逻辑无需改动）。
- UI 无现成订阅推送通路：被自动删除的卡片要到下次列表重拉才消失，但服务端额度已即时释放。
