# chat agent 进程的空闲回收

涉及包：`packages/services`（主责）、`packages/shared`（资源样本 schema）、
`apps/zcode-cli/packages/bootstrap`（样本上报）。

## 背景与问题

`zcodeAgentProcessManager` 早就实现了空闲回收（`scheduleIdleReclaim`）：在飞请求归零后
计时，到点仍无请求就整棵进程树回收，下一次 `getClient` 重新拉起。但这条路径只配给了
`mcp-status` 控制面泳道（`MCP_STATUS_LANE_IDLE_TIMEOUT_MS = 5 分钟`），chat agent 主进程
没有 `idleTimeoutMs`。

结果是远程 workspace 的 agent 进程从启动起只增不减：实测单个 `app-server --stdio`
运行 18 小时后 RSS 从 406 MB 涨到 1.33 GB，桌面端重启也不会重启它——它由远端 server 持有，
不随渲染进程生命周期变化。

不能直接打开原有回收条件的原因写在代码注释里：「仅供 MCP 状态探测进程使用，不能把空闲
回收传给 chat」。`pendingOperationRequestCount === 0` 只说明**没有在飞 RPC**，不说明
**没人在用**：常驻会话（用户正开着、但没在跑 turn）不产生 RPC，按请求判空会把它们一起回收，
用户切回来就要冷恢复两三秒。

## 设计决策

1. **回收条件收紧为「无驻留会话且无订阅者」。** 协议侧的资源样本（每 60s 一次）已经带
   `counters.sessions` 与 `counters["v4.publishers"]`，现在把这两个数随样本上报给宿主。
   只有两者都为 0 时，宿主才武装空闲计时器。
2. **未知即不回收。** 旧 CLI 不发送这两个字段；解析后缺失时 `residentIdle` 保持
   `undefined`，一律不回收。这保证滚动升级期间旧远端 server 行为完全不变。
3. **计时器只被事实驱动。** 样本显示出现驻留会话或订阅者时立即 `clearIdleTimer`；
   到点再复核一次 `residentIdle === true`，避免 60s 采样窗口内的竞态。
4. **沿用既有回收实现。** 不新增定时器、不新增退出协议：仍走
   `cleanupManagedProcessWithRetry(..., "idle-timeout")`，归因为 expected，不触发崩溃预算。
5. **可关闭。** `ZCODE_AGENT_IDLE_TIMEOUT_MS=0` 关闭；省略时默认 30 分钟，
   也可通过 `agentIdleTimeoutMs` 选项覆盖。

## 行为

```text
每 60s 资源样本
   ├─ residentSessions > 0 或 residentSubscribers > 0 → 撤销计时器（residentIdle=false）
   ├─ 两者都为 0 → residentIdle=true，武装 30 分钟计时器
   └─ 字段缺失 → 保持未知，不动计时器

计时器到点
   ├─ 进程已退出 / 已被替换 / 有在飞请求 / storage 启动中 → 放弃本次
   ├─ residentIdle !== true → 放弃本次
   └─ 否则回收整棵进程树（含插件 MCP 宿主），下次 getClient 重新拉起
```

## 所有权与不变式

- 驻留事实的唯一来源是协议侧样本；宿主不自己推断会话数量。
- 回收仍由 `zcodeAgentProcessManager` 单点执行，与 mcp-status 泳道共用同一条实现。
- chat agent 的回收前提严格强于 mcp-status 泳道：前者还要求驻留/订阅为 0。

## 失败语义

- 样本校验失败或计数读取失败 → 视为未知，不回收（fail-safe 方向是「保留进程」）。
- 回收失败沿用既有重试与日志，不影响后续 spawn。

## 迁移边界

- 协议字段全部可选，不递增握手版本；旧 CLI 样本仍通过 `.strict()` 校验。
- 旧远端 server 不上报驻留计数，因此升级前不产生任何回收行为。
