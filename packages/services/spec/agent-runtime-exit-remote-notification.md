# Agent runtime 异常退出的远端通知

> 涉及其它包：`packages/ui`（会话窗格横幅与去重）、`packages/desktop`（Host 通过同一 RPC 事件转发远端连接）、
> `packages/server` 与 `packages/zcode-server-cli`（两条 `clientMode` 入口都经同一个连接作用域）。

## 背景与问题

同一个 workspace 的主会话与全部子代理跑在同一个 agent runtime（app-server）进程里。该进程意外退出后：

- 本机桌面链路已有 `IZCodeAgentService.onAgentRuntimeExited`，窗格底部显示横幅（见
  [后台 runtime 意外退出的会话提示](../../../docs/ui/agent-runtime-exit-notice.md)）；
- 远端链路（远端桌面、手机远控、自建云机直连 Web）此前没有任何提示：会话静默停住，用户只能看到
  胶囊计时不再前进、消息不再返回。

`docs/ui/agent-runtime-exit-notice.md` 曾明确写着「手机远控：远端服务面没有该事件，不显示横幅」。实际上
`IZCodeAgentService` 在 `desktop-continuous` 与 `web-remote-replayable` 两条链路都经
`createZCodeAgentConnectionScope` 暴露，事件本身可以跨 RPC 到达远端；缺的是：

1. 事件跨 RPC / Source Server 的 workspace identity 映射后，`workspaceKey` 可能是发送端 canonical 口径，
   而客户端比较的是 stable identity 或纯路径，导致横幅不触发；
2. 连接层的普通事件会被 `ProxyChannel` 缓冲，晚挂载或重订时可能把同一次退出再放一遍；
3. 远端文案没有说明「会话停在半截，需要重新发起」，与本机「自动重连」的语义混在一起。

## 设计决策

**不新增协议 schema，也不新增平行通道。** 复用既有的宿主级服务事件
`IZCodeAgentService.onAgentRuntimeExited`：

- 它由 `ZCodeAgentProcessManager` 在 stderr 收齐、退出码可用后发布，只表达「非主动终止」的退出
  （回收 / 换代 / 关闭不发布），与 `onAgentRuntimeLifecycle` 的 `unavailable` 分工明确；
- `createZCodeAgentConnectionScope` 是三条服务入口（`packages/server/src/stdio.ts`、
  `packages/server/src/http.ts`、`packages/zcode-server-cli/src/server-core/http.ts`）与桌面 Host
  MessagePort 共用的唯一连接作用域，天然覆盖两种 `clientMode`；在这里投影一次，等于两条链路各接一次；
- 该事件不进入 v4 conversation topic / snapshot，因此不会与 v4 事件流产生第二条横幅来源。

**投影规则**（`packages/services/src/zcode-agent/zcodeAgentConnectionScope.ts`）：

- `workspaceKey = workspaceIdentity?.trim() || workspacePath`，并同步写回 `runtimeIdentity.workspaceKey`；
- 按 `runtimeIdentity.identity`（含 workspaceKey + generation + pid）去重；`identity` 缺失时退回
  `workspaceKey + generation + exitedAt`。窗口有界（默认 32 条），只保留最近若干次退出；
- 文案侧的「远端 / 本机」判定与去重窗口在 UI：带 `remoteSessionId` 或 `remote:…` identity 的目标按远端文案，
  本地目标保持原文案。

## 事件顺序与所有者

```text
app-server         ZCodeAgentProcessManager           连接作用域（per attachment）        Renderer / 手机
   │ 崩溃
   ├ exit(code,signal) ──► 收齐 stderr ──► runtimeExitedEmitter
   │                                        (terminationKind=unexpected)
   │                                              │
   │                                  projectAgentRuntimeExitEvent
   │                                  （identity 优先口径 + 去重）
   │                                              ▼
   │                                RPC event → 客户端代理 → 会话窗格订阅
   │                                              ▼
   │                                        横幅（原因 + 关闭）
```

- **事实所有者**：进程管理器对「本次进程退出」负责，一代 runtime 只发一次；会话 / 回合终态仍由重连后的
  CLI 冷恢复投影给出，横幅不改写会话状态。
- **传输所有者**：连接作用域只做投影与去重，不缓存业务状态、不改写其它字段。
- **展示所有者**：会话窗格内的横幅是纯展示状态；`runtimeOffline` 仍由订阅状态派生，不形成第二份运行态。

## 行为

- 两种 `clientMode` 都收到同一份事件；本机路径（`packages/desktop`）行为不变，只是多了投影与去重。
- 远端文案：
  - 通用：「后台运行时异常退出，会话停在半截，需要重新发起。」
  - 内存不足：在上述基础上说明系统内存不足，可能由其它程序占用导致。
- 同一代 runtime 的同一次退出只提示一次：重复投递、连接层缓冲重放都不再弹回；用户关闭后也不会回弹。
- 重启成功后再次异常退出：新 runtime 的 `generation` / pid 进入 `identity`，会再次提示。
- 同一远端 Host 的其它 workspace 退出不会出现在当前窗格：带 identity 的目标只按 identity 比较；
  没有 identity 的目标（Server 直连 Web）按路径比较，事件本身已经过 Source Server 的 identity 映射。

## 不变式

1. 事件只表达「非主动终止」：回收、换代、指标 / 插件泳道的退出不发布。
2. `workspaceKey` 统一口径为 `workspaceIdentity?.trim() || workspacePath`（与任务、会话、订阅一致）。
3. 去重键必须包含 runtime 实例身份；同一代的重复投递被丢弃，换代后允许再次通知。
4. 远端事件只能落在它所属 Host 的窗格；不得因为路径相同把远端退出显示成本机运行时状态。
5. 横幅不改写会话事实；CLI 投影仍是回合 / 子代理终态的唯一来源。

## 失败语义

- 事件是**尽力通知**：客户端在崩溃发生时尚未来得及订阅（连接重建、页面刚加载）时可能收不到。
  这是可接受的——会话历史里仍有中断痕迹，重连后的 CLI 冷恢复会把回合与子代理收成已取消 / lost，
  下一轮还会告诉模型上一代 runtime 已退出。
- 去重窗口有界，极端情况下被淘汰的旧键理论上不会重新出现（同一 runtime 实例只能退出一次）。
- 事件跨版本：旧 Host 没有该事件时客户端拿不到，不报错、不回落成本机横幅。

## 迁移边界

- 不改 `apps/zcode-cli/packages/bootstrap/**` 的 v4 网关、事件保留策略或 `CommandInbox`。
- 不改桌面连接注册表、Host attachment 调度；桌面本机路径保持原行为。
- 新增的 i18n key 只影响远端文案，本机文案不变。
- 不属于本 spec：进程管理器如何判定「意外终止」、Windows 退出码分类（属
  `@zcode/shared/agent-crash-diagnostic`），以及胶囊计时 / 重连策略。

## 验收

- `packages/services/test/agentRuntimeExitRemoteNotification.test.ts`：
  - 两种 `clientMode` 都能通过真实 ChannelServer / ChannelClient 收到退出事件；
  - `workspaceKey` 按 identity 优先口径统一，退出码 / 信号 / 原因 / 时间原样透传；
  - 同一代重复退出只通知一次，重启后的新一代再次通知。
- `packages/ui/test/agentRuntimeExitRemoteNotice.test.tsx`：
  - 远端来源显示远端横幅与「会话停在半截，需要重新发起」文案；
  - 本机窗格不显示其他 workspace / 远端 Host 的退出；
  - 关闭后重复投递不再弹出，换代后可再次提示。
- 手动验证：在远端 Host 的 workspace 启动长任务后 kill 掉 app-server，桌面（远端 tab）与手机远控都应出现远端横幅；
  本机其他 workspace 窗格不出现。
