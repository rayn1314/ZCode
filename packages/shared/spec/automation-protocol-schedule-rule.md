# 协议面承载结构化 automation 调度规则与结束/模型/模式字段

涉及包：`shared`（本 spec 与协议 schema）、`services`（协议 handler 透传与回读投影）、
`desktop` / `web`（协议消费方，行为不变）、`apps/zcode-cli`（本轮不动，见「遗留」）。

对应台账：`docs/architecture/remote-workspace-capability-ledger.md` 的 RWS-019 / RWS-020；
决策依据：`docs/adr/0005-remote-workspace-execution-ownership.md`「决策补充（2026-11-09）」。

## 背景与问题

`automation/create` / `automation/update` 是桌面 host 与手机远控共用的公共协议入口。
改造前它只接受「散字段 + 短 cron 表达式」这一种时间语义：

- `automation/create` 只有 `cronExpr` 与 `intervalUnit + interval` 长间隔 carrier，
  没有 `scheduleRule`。于是协议侧（手机、V4 网关、任何非 UI 调用方）无法表达
  「首次触发的绝对时刻（`startAt`）」与「一次性任务在某个时刻跑」，而
  `packages/services/spec/automation-schedule-start-and-oneshot.md` 已经把这些能力做进了领域层。
- `automation/update` 缺 `modelSelection` / `mode`，`create` 与 `update` 都缺 `endAt`。
  手机端因此改不了模型、改不了权限模式、设不了重复截止；这些字段只能由 UI 直连通道写入。
- 回读投影 `toProtocolAutomation` 不输出 `endAt`。上一轮 `catchUpMissed` 就是同一类病：
  schema 声明了字段、handler 丢掉、投影也不回读，结果是「写得进去读不出来」的静默失效，
  用户只能反复重试同一个开关。本次一并把 `endAt` 补进回读。

## 设计决策

1. **协议直接承载结构化 `scheduleRule`，不新增第二套时间语义。**
   形状与 `packages/shared/src/automation-types.ts` 的 `ZCodeAutomationScheduleRule` 同构
   （`unit` / `interval` / `hour` / `minute` / `anchorAt` / `startAt` / `weekdays` /
   `monthDays` / `months` / `monthlyMode`），不凭猜测增删字段。原则是「把界面已经有的旋钮
   搬进协议」；**不在协议里再用 cron 字符串把同一份时间语义表达一遍**。
2. **`scheduleRule` 与散字段的优先级（唯一解释）：**

   | 组合                                                 | 结果                                                                              |
   | ---------------------------------------------------- | --------------------------------------------------------------------------------- |
   | `scheduleRule` + `cronExpr`                          | 接受。`scheduleRule` 是调度权威，`cronExpr` 只作兼容展示（同领域层）              |
   | `scheduleRule` + `intervalUnit` / `interval`         | **拒绝**（schema refine 直接返回 `-32602`），两者都是周期载体，无法确定哪个是权威 |
   | `scheduleRule` + `relativeDelayMinutes`（仅 create） | **拒绝**，相对延迟是一次性触发时刻，与显式规则冲突                                |
   | `scheduleRule` + 空 `cronExpr`（模板任务）           | **拒绝**，模板形态会丢弃调度规则，属静默失效                                      |
   | `scheduleRule` + `recurring` / `maxRuns`             | 接受。一次性/有限次只由 `recurring` / `maxRuns` 表达，规则不承载「是否一次性」    |

   拒绝一律在协议 schema 层完成，不等到 service 抛异常再包成 `-32603`；公共合同要给出
   确定的「参数非法」语义。

3. **`endAt` 是「重复截止」，与 `deadlineMs`（会话执行截止）不同义。**
   两字段同时存在，互不替代：`endAt` 控制调度何时停止，`deadlineMs` 控制被触发会话的执行时长。
   create 为可选非负整数；update 支持 `null` 显式清除。
4. **update 的 `modelSelection` / `mode` 与领域层保持同一套三态语义**：
   `undefined` = 不修改，`null` = 清空并回退到 workspace 默认，值 = 固定该选择。
   不由协议另造「传空字符串表示清除」之类的约定。
5. **`scheduleRule: null` 是显式清除**：update 时清除已有规则，调度回退到 `cronExpr` 语义。
   `undefined` 表示不修改，两者不得合并。
6. **回读投影必须与新入参一一对应**：`toProtocolAutomation` 输出 `endAt`
   （`scheduleRule` / `modelSelection` / `mode` 已输出）。协议是双向合同，
   「写进去读不出来」按缺陷处理。

## 行为

### automation/create

新增入参：

- `scheduleRule?: ZCodeAutomationScheduleRule`（strict 子 schema，同领域类型）；
- `endAt?: number`（正整数毫秒）。

落库与回读：

- `scheduleRule` 透传 `AutomationService.create`；服务层把它作为权威规则，
  写入时 `anchorAt = scheduleRule.startAt ?? 本次创建时刻`，`startAt` 原样保留。
- `recurring: false` + `maxRuns: 1`（UI 的一次性形态）时，`nextRunAt` 等于 `startAt`
  （未来时刻首次触发即起点本身），派发一次后进入 `completed`。
- `endAt` 写入 `automations.end_at`；首次 `nextRunAt` 晚于 `endAt` 时直接 `completed`，
  不产生运行记录（沿用领域层语义，协议不另算）。

### automation/update

新增入参（全部可空，三态语义见设计决策 4、5）：

- `modelSelection?: ModelSelection | null`
- `mode?: ZCodeTaskMode | null`
- `endAt?: number | null`
- `scheduleRule?: ZCodeAutomationScheduleRule | null`

「至少一个字段」的校验把这些字段也计入，避免出现「只传 `mode` 被判为空 patch」。

### 回读（create / update / list 共用 `toProtocolAutomation`）

输出 `endAt`、`scheduleRule`、`modelSelection`、`mode` 等真实落库值；
`cronExpr` 仍按既有语义回读（可能只是兼容展示值）。

## 所有权与不变式

- `packages/shared/src/zcode-protocol/index.ts` 是协议 schema 的**单一入口**；
  入参形状、互斥约束（refine）与回读结构只在这里定义，services 不二次改写入参语义。
- `AutomationService` 仍是调度语义的唯一所有者（`anchorAt` / `startAt` / `nextRunAt` /
  `recurring` / `maxRuns` / `endAt` 的重算）；协议层只做透传与校验，不复制领域逻辑。
- `AutomationRepo` 仍是 `automations` 表的唯一写入者。
- 不变式：
  - 协议入参里 `scheduleRule` 与 `intervalUnit`/`interval`、`relativeDelayMinutes` 互斥；
  - `scheduleRule` 存在时它是调度权威，`cronExpr` 不参与时间推进；
  - 一次性只由 `recurring` / `maxRuns` 推导，`scheduleRule` 不承载该语义；
  - 落库后通过协议回读必须能读到写入的 `endAt` / `scheduleRule` / `modelSelection` / `mode`。

## 失败语义

- 互斥组合、字段形状非法、空 patch → schema `safeParse` 失败，host 返回
  `-32602 Invalid automation create/update params`（附 `flatten()` 详情），**不落库**。
- 规则内容本身非法（`interval < 1`、`hour`/`minute` 越界、`startAt` 非正数、
  `weekly` 缺 `weekdays`、`monthly` 缺 `monthDays` 等）→ 领域层
  `InvalidAutomationScheduleRuleError`，host 返回 `-32603` 原文，**不落库**。
- 目标时间已陈旧的一次性固定日历任务 → 沿用 `StaleOneShotAutomationScheduleError`。
- 部分成功不存在：create 要么写一行，要么不写；update 失败时保持原行。

## 迁移边界

老客户端不感知新字段，新服务端必须原样兼容；新客户端连旧服务端也必须是「降级而非报错」。

| 调用方 / 服务端               | 不传新字段                                   | 传 `scheduleRule` / `endAt` / `modelSelection` / `mode`            |
| ----------------------------- | -------------------------------------------- | ------------------------------------------------------------------ |
| 老客户端 → 新服务端           | 行为不变（老 `cronExpr` 直传路径继续可用）   | 不适用（老客户端不会传）                                           |
| 新客户端 → 新服务端           | 行为不变                                     | 正常承载；回读可见                                                 |
| 新客户端 → 旧服务端（未升级） | 行为不变                                     | 旧 schema 为 strict，未知字段被拒 `-32602`；客户端需按能力协商降级 |
| 老 `cronExpr` 直传路径        | 继续可用，`scheduleRule` 缺省时调度回退 cron | —                                                                  |

- `scheduleRule` 与 `endAt` 都落在既有 `schedule_rule` / `end_at` 列，**不需要列迁移**。
- 旧记录缺少 `startAt` 时 `anchorAt` 回退语义不变。
- 已写入的 `catchUpMissed` / `objective` / `deadlineMs` / `modelSelection` / `mode` 回读行为不变，
  本次只新增字段，不改既有字段的映射。

## 遗留（本轮不做，分类登记）

- **RWS-021（能力缺口，待排期）**：`apps/zcode-cli` 的
  `packages/bootstrap/src/zcode-protocol/automation-port.ts` 仍然不发
  `scheduleRule` / `catchUpMissed` / `objective` / `deadlineMs` / `endAt`，
  `toCronAutomation` 回读也不带这些字段。CLI 侧对齐需要同时改 CLI 工具描述与回读投影，
  与本轮的桌面/手机协议面是两条通道，单独排期。
- **能力协商（工程债，待排期）**：旧服务端对未知字段直接 `-32602`，新客户端目前没有
  「先问能力再决定发不发」的通道；跨版本混跑时靠升级服务端收敛。是否引入能力位属独立决定。
