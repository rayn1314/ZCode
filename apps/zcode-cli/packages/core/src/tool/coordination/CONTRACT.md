# CLI 协调工具与组长钩子（cli-coordination-tools）

把 `@zcode/shared` 的 `coordinationProtocol` 在 CLI 根会话侧暴露为 8 个 `Coord*` 模型工具，并在 `PreToolUse` / `UserPromptSubmit` / `PostToolUse` / `PostToolUseFailure` 钩子中落实组长工具护栏与知会注入。本模块只做校验、调用与上下文格式化，不持久化、不直接向宿主发文本。

单一真源与不变量：

- 8 个工具的输入/输出 schema 与权限名 `session_coordination.<method>` 全部来自 `@zcode/shared` 的 `coordinationProtocol` / `CoordinationControlMethods`；`COORD_TOOL_NAMES` 由 `coordinationTools` 派生，工具注册、可见性过滤与组长护栏共用这一个集合。
- 工具只对非子代理根会话且注入 `context.coordination` 时开放；handler 再核对 `rootSession.sessionId === context.sessionId`、abort 信号与输入输出 schema，稳定错误码由 `CoordinationToolError` 给出。写工具强制 `rationale`，结果预算 32 KiB、超时 30s，取消不停止目标工作。
- 组长护栏默认 fail-closed：零 `Bash`，非白名单工具一律拒；只读文件工具（Read/Grep/Glob）以会话 cwd 解析并对稳定前缀做 realpath，只允许落在 `allowedRealRoots` 且排除 `.git` / 凭证路径；解析异常一律 deny。
- 身份三态只由成功的 `bridge.resolve` 原地改写 `leaderMemory`；RPC 失联不会按时间自动解锁，已知 leader 继续用本地缓存的根目录拦截，身份 `unknown` 时抛错交 `failClosed` deny。
- 知会 drain 只对已解析为 leader 的根会话生效，失败 fail-open；`UserPromptSubmit` 强制刷新且跳过节流，其余事件 15s 节流；注入格式化失败时尝试 `restoreInbox` 回滚，正常返回不自动回滚（`CoordReadInbox` 仍可读最近 1 小时 delivered 卡）。

依赖方向：

- 只允许依赖 `shared`、`coordination-protocol` 与 `zcode-cli`（`@zcode/contracts`、`../types.js`、`../hooks/types.js`）；禁止依赖 `packages/services`、Host DB、runtime 实现或 `sendText` 传输层。授权与落库由 `session-coordination` 在 Host 侧事务内负责。
