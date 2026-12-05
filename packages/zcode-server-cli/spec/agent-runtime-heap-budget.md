# Agent runtime 堆上限预算

涉及其它包：`packages/shared`（预算解析器）、`packages/services`（agent 子进程启动）、`apps/zcode-cli`（读取预算的运行侧；本 spec 不改其代码）。

## 背景与问题

2026-12-06 01:39 CST，自建版云机（`server-rayn` 4.0.0，systemd unit 设了 `MemoryHigh=8G`）上承载全部会话的 agent worker 撞到堆上限后静默死亡，5 个根会话 + 1 个子代理停在半截。

取证结论：

- 死进程自诊断 `heapLimit=2197815296`（≈2096MiB），崩溃前 `heapUsed` 1.99–2.03GB。
- 同一份 Node 二进制在同一台机器上：无 cgroup 约束时默认堆上限 4144MB；`MemoryHigh`/`MemoryMax` 低于整机内存时被压到 2096MB；显式 `--max-old-space-size=3072` 时是 3120MB。
- 内核与外部看护都没有动手（cgroup `oom_kill=0`，无 earlyoom / lscz-guard 击杀），是 V8 撞到自设上限后 abort。
- 另一个未设该 drop-in 的官方实例默认 4144MB，未受影响。

根因不是「机器内存不足」，而是**堆上限由部署环境隐式决定，代码里看不见**：换一台机器、加一条 systemd drop-in，agent 可用内存就从 4GB 变成 2GB，且没有任何日志说明这件事。

## 设计决策

1. **显式预算，缺省写死。** `packages/shared/src/agent-heap-budget.ts` 提供 `resolveAgentHeapBudget` / `resolveCoreHeapBudget`：缺省 agent 3072MB、core 1024MB，`ZCODE_AGENT_MAX_OLD_SPACE_MB` / `ZCODE_CORE_MAX_OLD_SPACE_MB` 覆盖。非法值（非数字、< 256、> 16384）回落到缺省，不做「取 0 等于取消限制」这类静默行为。
2. **预算口径与进程内闸门对齐。** 闸门限制的是「同时在飞的活」，不是「常驻状态的堆积」：
   - 子代理座位闸门缺省 10 并发（`apps/zcode-cli` 进程级单例）；
   - 常驻会话池缺省 highWater 6 / target 3（protected 会话允许超额）；
   - 命令超时看门狗保证单条长工具不会无限期占内存。

   闸门让峰值有上界，但 detached publisher、会话事件行这类残留状态不受闸门约束（事故现场 126 个残留 publisher 对 10 个座位）。因此**堆上限是兜底，不是主要手段**：残留回收由运行时的内存压力回收负责（见 `apps/zcode-cli/packages/bootstrap/spec/session-resident-pool-heap-pressure.md` 与 `v4-detached-publisher-and-event-retention.md`），本 spec 只保证「被逼到边界时死的是一个进程，而不是毫无痕迹地越界」。

3. **不按单 worker 拍 4096。** 同一 unit 下可能同时跑 2 个 worker 加 core：3072 × 2 + 1024 ≈ 7.2GB，在 `MemoryHigh=8G` 下给 ArrayBuffer / sqlite / stdio 这些不在老年代里的占用留余量。两个 4GB 会直接顶到软上限，换来的是持续 throttle。
4. **注入通道按命令形态区分。** 三条解析链（release wiring 的 `ZCODE_AGENT_SERVER_COMMAND`、monorepo dev、桌面 Electron Node）全部汇聚到 `resolveDefaultZCodeAgentCommand`，只在该函数出口注入一次：
   - Node 运行时命令（含 `ELECTRON_RUN_AS_NODE`）：`--max-old-space-size=<n>` 前置到入口脚本之前；
   - 原生 SEA 二进制：只写 `NODE_OPTIONS`，绝不把旗标塞进 args（SEA 的严格 parseArgs 会直接报错退出，dynamic-workflow 侧已踩过同一坑）；
   - 调用方已显式写入上限：原样保留（显式配置优先于缺省预算）。
5. **不改 `ZCODE_AGENT_RUNTIME.spawnArgs`。** 该描述符同时被原生二进制复用，塞 Node 旗标会污染原生路径。
6. **Core 由 Supervisor fork 时单独钉住。** `fork` 缺省继承父进程 `execArgv`，这里归一成 `appendHeapLimitFlag(process.execArgv, coreLimit)`（去掉同名旗标再追加），保证 Core 的上限不再取决于 Supervisor 的启动方式。
7. **事实写进启动日志。** 每次 agent 启动的 `ZCode agent spawn preflight` 记录 `heapBudget`：实际数值、来源（env/default）、通道（argv/node-options/preserved）。这是这次事故里最缺的信息——事后能直接看出「这台机器上 agent 被允许用多少内存、为什么」。

## 行为与不变式

- 缺省行为：每个 agent worker 堆上限 3072MB，Core 1024MB。
- 同一 workspace 只起一个 agent 进程（既有语义不变）；多个 workspace 各自一个 worker，总量按上面的预算估算。
- 显式配置永远优先：`ZCODE_AGENT_SERVER_ARGS_JSON` 里已带 `--max-old-space-size`，或 `NODE_OPTIONS` 里已带，则不再叠加。
- 调大闸门（`subagents.maxConcurrent > 10`、常驻池 highWater 上调）必须同步调高 `ZCODE_AGENT_MAX_OLD_SPACE_MB`；否则放开闸门后的并发会先撞堆上限。这条是运维契约，不是代码可以自动保证的。
- 预算解析器不依赖任何 Node API，浏览器侧 import 安全。

## 失败语义

- 环境变量值非法：回落缺省并在启动日志里体现为 `source: "default"`，不阻止启动。
- 原生二进制忽略 `NODE_OPTIONS`：上限不生效，日志仍显示 `channel: "node-options"`。这属于运行时自身能力边界，不在本 spec 承诺范围内。
- 堆上限被调到低于实际最低需求（如 256MB）：V8 会更早 OOM 崩溃；这是运维显式配置的后果，不做二次保护。

## 迁移边界

- 已有部署行为改变：原来「按 cgroup 自动算」变成「固定 3072」。对云机是放宽（2096 → 3072）；对未设 cgroup 约束的机器是收紧（4144 → 3072）。需要更高上限的环境显式设置 `ZCODE_AGENT_MAX_OLD_SPACE_MB`。
- 本 spec 不改 systemd unit、不改 `.wslconfig`、不改任何机器级配置。
