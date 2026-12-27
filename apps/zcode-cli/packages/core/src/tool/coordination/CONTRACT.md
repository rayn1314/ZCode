# CLI 协调工具与组长钩子（cli-coordination-tools）

把 `@zcode/shared` 的 `coordinationProtocol` 在 CLI 根会话侧暴露为 13 个 `Coord*` 模型工具（A 阶段 8 个 + B 阶段 `CoordCreateMember` / `CoordDelegate` / `CoordStopMember` + C 阶段 `CoordRequestWorkOrder` / `CoordGetWorkOrder`），并在 `PreToolUse` / `UserPromptSubmit` / `PostToolUse` / `PostToolUseFailure` 钩子中落实组长工具护栏与知会注入。本模块只做校验、调用与上下文格式化，不持久化、不直接向宿主发文本。

单一真源与不变量：

- 13 个工具的输入/输出 schema 与权限名 `session_coordination.<method>` 全部来自 `@zcode/shared` 的 `coordinationProtocol` / `CoordinationControlMethods`；`COORD_TOOL_NAMES` 由 `coordinationTools` 派生，工具注册、可见性过滤与组长护栏共用这一个集合。
- advisory（仅提供建议）组只开放只读、`CoordAckRequest` 与 `CoordEscalateHuman`：`COORD_ADVISORY_FORBIDDEN_TOOL_NAMES`（`CoordSendMember` / `CoordRetryMember` / `CoordUpdateMember`、B 阶段的 `CoordCreateMember` / `CoordDelegate` / `CoordStopMember` 与 C 阶段的 `CoordRequestWorkOrder`）在工具可见性中隐藏、在组长护栏中拒绝，并向组长注入一次中文模式提示（同一组不重复堆叠，退出 advisory 后复位）；这些只是展示过滤与纵深防御，最终安全边界仍在 Host 事务校验。
- 工具只对非子代理根会话且注入 `context.coordination` 时开放；handler 再核对 `rootSession.sessionId === context.sessionId`、abort 信号与输入输出 schema，稳定错误码由 `CoordinationToolError` 给出。写工具强制 `rationale`，结果预算 32 KiB、超时 30s，取消不停止目标工作。
- 组长护栏默认 fail-closed：隔离执行不可用时零 `Bash`/写工具，非白名单工具一律拒；隔离执行可用（`execution.available && leaderWorkspaceRealPath`）且非 advisory 时，允许 `Bash`，以及落在受管副本内且非敏感路径的 `Write`/`Edit`/`ApplyPatch`（相对路径以受管副本为基准，绝对路径直接解析，realpath 后的落点同样必须在内；判定与写入 handler 共用 `execution-boundary`）；只读文件工具（Read/Grep/Glob）以会话 cwd 解析并对稳定前缀做 realpath，只允许落在 `allowedRealRoots`（执行可用时并入受管副本）且排除 `.git` / 凭证路径；解析异常一律 deny。**Errata**：C 阶段未在 CLI 注入隔离端口，组长 `Bash` 实际走普通 `ExecutionPort`（仅 cwd 覆盖为受管副本），隔离执行边界由 D0 补 `bridgeRunLeaderCommand` 通道后清账。
- 工具可见性：非组长隐藏全部 `Coord*`；组长在 `executionAvailable !== true` 时隐藏 `Bash`/`Write`/`Edit`/`ApplyPatch`（`COORD_LEADER_EXECUTION_TOOL_NAMES`），执行可用时才随角色护栏开放。
- 成员委派轮只读边界在 call-runner 权限判定前统一判定，采用「显式能力声明 + 默认拒绝」而不信任工具自报的 `readOnly`（MCP / 插件的 `readOnlyHint` 来自远端不可信，`SendMessage` / `Agent` / `Task` 即使 `readOnly: true` 也能唤醒或派生执行会话）。`ToolMetadata.coordinationCapabilities` 声明 `readOnlyDelegation`、`spawnsExecutionSession`、`modifiesWorkspace`：每个内置工具在自己的真实 entry 元数据中声明，缺省（MCP、插件、App 提供工具及未来未声明的新工具）视为能力不可判定并保守拒绝；`Agent` / `Task` / `SendMessage` 等显式声明 `spawnsExecutionSession: true`、`readOnlyDelegation: false` 并在只读委派轮拒绝。判定条件为 `coordinationDelegationTurn === true` 且 `stateCache.isLeader !== true`（成员边界只作用于成员身份；组长经协调来源收到的章程/目标/成员知会同样带 `clientId = "session-coordination"`，不能被当成成员只读委派）且 `stateCache.memberExecution !== "isolated"`（含缺省 / 首次 resolve 失败 / 快照过期 / 旧 Host 缺字段，非 isolated 即只读）且非 `Coord*` 且未满足 `readOnlyDelegation === true && spawnsExecutionSession === false && modifiesWorkspace === false` → 稳定错误码 `coord.writeBoundary.readOnly`；人工轮与 `isolated` 成员不受影响。`TaskOutput` 的 handler 会 `markTaskNotified` 改写任务通知状态，保守声明 `readOnlyDelegation: false` 并在只读委派轮拒绝；`AskUserQuestion` 保持允许（只读委派轮可打断人类澄清）。
- 执行上下文：`turn.ts` 仅在组长且执行可用时注入 `coordinationExecutionRoot = stateCache.leaderWorkspaceRealPath`（Bash cwd 与写工具相对路径基准，不由模型指定），并按 `intent.clientId === "session-coordination"` 注入 `coordinationDelegationTurn`；两者随 turn → executeTools → call-runner 透传到 `ToolExecutionContext`。成员只读边界在 call-runner 同时检查 `stateCache.isLeader !== true`，因此组长轮即使来源为协调且 `memberExecution = read_only` 也放行 Bash/Write/Edit/ApplyPatch（仍受组长护栏约束）。
- 身份三态只由成功的 `bridge.resolve` 原地改写 `leaderMemory`；RPC 失联不会按时间自动解锁，已知 leader 继续用本地缓存的根目录拦截，身份 `unknown` 时抛错交 `failClosed` deny。
- 知会 drain 只对已解析为 leader 的根会话生效，失败 fail-open；`UserPromptSubmit` 强制刷新且跳过节流，其余事件 15s 节流；注入格式化失败时尝试 `restoreInbox` 回滚，正常返回不自动回滚（`CoordReadInbox` 仍可读最近 1 小时 delivered 卡）。

依赖方向：

- 只允许依赖 `shared`、`coordination-protocol` 与 `zcode-cli`（`@zcode/contracts`、`../types.js`、`../hooks/types.js`）；禁止依赖 `packages/services`、Host DB、runtime 实现或 `sendText` 传输层。授权与落库由 `session-coordination` 在 Host 侧事务内负责。
