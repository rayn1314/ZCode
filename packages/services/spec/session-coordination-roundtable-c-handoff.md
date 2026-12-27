# 圆桌工作台 C 阶段｜交接文档

> 更新：2026-12-27（第三轮复审后更新）。给下一个对话窗口接续用；读完本文件 + [C 阶段规格](./session-coordination-roundtable-c.md) 即可继续，不需要回看上一轮对话。

## 1. 一句话现状

A、B 阶段已完成并提交；**C 阶段已实现并完成第三轮复审修复（尚未 commit）**，包括 `packages/shared`、`packages/services`（Host 迁移 0015 / 工单执行 / 检查配置 / 隔离端口）、`apps/zcode-cli`（护栏 / 成员边界 / 执行边界 / 桥）、`packages/ui`（执行与工单区块 / 10 locale）与测试。C 规格与契约按第三轮复审同步，新增 §9 Errata（组长 Bash 隔离端口注入暂缓、由 D0 补通道清账；TaskOutput 只读委派轮保守拒绝；AskUserQuestion 保持允许）。工作区另有其它任务的改动与未跟踪 `.trae/`，保留不动，不 commit。

## 2. 仓库状态

- 分支：`main`
- 最近提交：
  - `ff1322fc feat(roundtable): 落地圆桌工作台 B 阶段自主组队与派发`（81 文件）
  - `4de9fa85 fix(queue): 轮次失败不再暂停队列`
  - `fff76ea1 feat(roundtable): 落地圆桌工作台 A 阶段并修复错误与状态文案`
- 工作区未提交改动：C 阶段全部实现文件（`packages/shared`、`packages/services`、`packages/ui`、`apps/zcode-cli` 与相关测试）＋规格文档：
  - `packages/services/spec/session-coordination-roundtable-c.md`（C 阶段实施规格与冻结契约，含 §9 Errata）
  - `packages/services/spec/session-coordination-roundtable-c-handoff.md`（本文件）
  - `packages/services/spec/session-coordination-roundtable-d-research.md`（D 阶段调研草案，已标为历史调研快照）
- 未跟踪的 `.trae/` 属于其它任务，不要提交/删除。

## 3. 背景与蓝图

- 蓝图：`packages/services/spec/session-coordination-roundtable.md`（C 阶段在 L229，RT10–RT12 在 L254–256，接口/迁移顺序在 L232–237）。
- A 规格：`packages/services/spec/session-coordination-roundtable-a.md`（顶部有 B 指针）。
- B 规格：`packages/services/spec/session-coordination-roundtable-b.md`（已实现，可当写法和风格模板）。
- **C 规格（已同步第三轮复审）**：`packages/services/spec/session-coordination-roundtable-c.md`（含 §9 Errata）。
- 当前进度：A ✅ 已提交、B ✅ 已提交（未做真实桌面端 E2E）、C ✅ 已实现（未提交，单测覆盖，未做真实桌面端 E2E；组长 Bash 隔离端口注入暂缓至 D0）、D ⬜ 未开始（调研快照见 `session-coordination-roundtable-d-research.md`）。

## 4. C 阶段已实现内容（速览）

| 能力               | 要点                                                                                                                                                                                                                                       |
| ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 执行能力与降级     | Host 探测隔离端口；不可用时 `executionAvailable=false`，统筹维持只读/协调，CLI 隐藏并拒绝 Bash/Write/Edit，UI 提示「当前环境只能协调，不能自动执行命令」                                                                                   |
| 统筹受管副本       | 每桌独立仓库副本（`git clone --no-hardlinks` 到受管根，不用 worktree），路径 Host 解析落库，模型不能填                                                                                                                                     |
| 隔离执行端口       | `probe()` + `run()`，argv 数组不经 shell、只允许副本与临时目录、禁网、等整棵进程树结束；默认 `createPlatformIsolationPort()`（Linux bwrap / macOS sandbox-exec / Windows 不可用），可注入覆盖                                              |
| 资源租约与统一排队 | 复用 `coord_resources` 槽位（`<pool>:<slot>` + fencing token + 心跳）、`coord_work_orders`、`coord_work_order_runs`；每步单独申请/释放，不跨步持额；预算拒绝与 exit 78 有原因 → `waiting_resource`；exit 78 无原因 → `needs_review` 不重试 |
| 项目检查与复核     | 项目根 `.zcode/roundtable-checks.json` 受保护配置；`config_version=sha256`；人类 `approveCheckConfig` 批准后才执行；未配置「缺少验收规则」、变更未批准「门禁配置待复核」；`check` 工单不接受 argv                                          |
| 组长工具           | `CoordRequestWorkOrder`（command/check）、`CoordGetWorkOrder`（步骤证据）；协议 17 entry                                                                                                                                                   |
| CLI 护栏           | 仅 `executionAvailable && leaderWorkspaceRealPath` 时允许组长 Bash/Write/Edit/ApplyPatch，且只作用于受管副本；Plan/guarded/yolo 权限模式不绕过；成员圆桌委派轮 `read_only` 时写工具拒绝（`coord.writeBoundary.readOnly`）                  |
| UI                 | 降级提示、工单/步骤证据、门禁待复核 + 批准按钮、10 locale                                                                                                                                                                                  |

完整行为、失败语义、验收映射见 C 规格 §3–§8。

## 5. 实施顺序（已按此落地，留作追溯）

1. **先读**：C 规格 §8（冻结契约）+ B 阶段实现（见 §6 文件索引），确认命名一致。
2. **主代理先改 `packages/shared` 契约**：`src/coordination/schemas.ts`、`src/coordination/contract.ts`、`src/zcode-protocol/index.ts`（新增 2 个协议方法）。之后 Host / CLI / UI 才能并行。
3. **并行三块**（可派子代理）：
   - **块 A · Host**：迁移 0015 + `repo/execution.ts` + 隔离/资源/副本/检查配置/工单引擎与运行时 + 人类接口 + 投影 + runtime tick + `node.ts` 装配 + Host 测试（登记 `scripts/engineering-test-files.json`）。
   - **块 B · CLI**：`bootstrap/src/session-coordination/index.ts`（stateCache/resolve）、`core/src/tool/coordination/{index,leader-policy,contract,CONTRACT.md}`、`hooks/session-coordination.ts`、`turn.ts`、`turn-tool-visibility.ts`、`tool/types.ts`、Bash/Write/Edit/ApplyPatch handler 执行边界、成员只读边界、协议路由（`bootstrap/src/zcode-protocol/server-operations.ts`）、CLI 测试。
   - **块 C · UI**：`packages/ui/src/roundtable/{contract,pure,errorIds,operations}.ts`、`RoundtableDetailsPane.tsx`、`RoundtableWorkspace.tsx`、10 个 locale、`roundtable.test.ts`。
4. **门禁**：根 `pnpm typecheck`、`pnpm lint`、`pnpm --dir apps/zcode-cli typecheck`、受影响测试、`pnpm architecture:check -- --changed`（只看本次相关文件）。
5. **独立审计**：重点审「隔离不可用时是否仍能写」「组长能否越界写主目录」「工单是否可能跨步持额或误报通过」「门禁配置能否被模型绕过」「成员人工轮是否被误伤」；修完 delta 复审。
6. 完成后向用户汇报；**不要擅自 git commit**（用户明确要求才提交）。

## 6. 关键文件索引（B 阶段现状，写 C 时照着改）

### Host（`packages/services/src/session-coordination/`）

- 契约与投影：`contract.ts`、`roundtable-query.ts`、`public-schemas.ts`、`human-public.ts`、`human-projection.ts`、`human-service.ts`（`getCapabilities` 在 L206）
- 控制面：`human-control.ts`、`human-control-contracts.ts`、`human-leader.ts`（章程按 mode 区分）
- 委派：`delegation-contracts.ts`、`delegation-engine.ts`、`delegation-control.ts`、`delegation-guard.ts`、`delegation-runtime.ts`、`delegation-tools.ts`、`repo/delegations.ts`
- 既有表与只读：`repo/batches.ts`（`upsertRecipe`/`listResourceLocks`/`listRecentWorkOrders` 等，L280 起）、`recipe-contract.ts`
- 运行时与装配：`runtime.ts`（`tickOnce` L605，`delegationRuntime` 注入在 L83/137）、`reverseRpc.ts`、`tool-service.ts`、`node.ts`（装配在 L3320–3435）、`index.ts`
- 迁移：`packages/services/src/session/tasksDatabase/coordination-schema-v12.ts`（9 张表定义）、`coordination-schema-v14.ts`（B 模板）、`migrations.ts`（登记 0014 在 L249）
- 测试：`packages/services/test/coordination-roundtable-b.test.ts`（B 的 9 个用例，C 照此新建 `coordination-roundtable-c.test.ts` 并登记 `scripts/engineering-test-files.json`）

### Shared

- `packages/shared/src/coordination/schemas.ts`（B 新增在 L340 附近；`coordBridgeResolveResultSchema` 在 L342）
- `packages/shared/src/coordination/contract.ts`（`coordinationProtocol` 15 entry 在 L66；`CoordinationControlMethods` L141；`LeaderStateCache` L197）
- `packages/shared/src/zcode-protocol/index.ts`（`zcodeProtocolMethods` 已有 4 条 `sessionCoord*` 桥/控制方法）

### CLI（`apps/zcode-cli/packages/`）

- `core/src/tool/coordination/index.ts`（11 工具定义 + `COORD_TOOL_NAMES` + `COORD_ADVISORY_FORBIDDEN_TOOL_NAMES`）
- `core/src/tool/coordination/leader-policy.ts`（`evaluateLeaderToolPolicy`，现签名 5 参数，零 Bash）
- `core/src/hooks/session-coordination.ts`（组长 PreToolUse 护栏，L153 起，调用点 L164/174）
- `core/src/runtime/methods/turn-tool-visibility.ts`（组长工具可见性过滤，L29–38）
- `core/src/runtime/methods/turn.ts`（输入 intent `clientId` 在 L799；工具上下文组装在此文件附近）
- `core/src/tool/types.ts`（`ToolExecutionContext` L202；`executionPort` L240）
- `core/src/tool/handlers/bash.ts`（`executeBashHandler` L165，`request.cwd` 来自 context）、`write.ts`、`edit.ts`、`apply-patch.ts`
- `core/src/permission/service.ts`（Plan/guarded/yolo 判定：`checkPlanMode` L514、guarded 单次确认 L495）
- `bootstrap/src/session-coordination/index.ts`（`stateCache` L67、`applySuccess` L91、`control` L248、`bridge` L262）
- `bootstrap/src/zcode-protocol/server-operations.ts`（协调桥单实例注入与协议路由）
- 测试：`core/test/coordination-leader-guard.test.ts`、`core/test/coordination-tools-contract.test.ts`、`bootstrap/tests/coordination-bridge.test.ts`、`bootstrap/tests/coordination-live-handover.test.ts`、`bootstrap/tests/v4-coordination-delegation-guard.test.ts`

### UI（`packages/ui/src/roundtable/`）

- `contract.ts`、`pure.ts`、`errorIds.ts`、`operations.ts`、`RoundtableDetailsPane.tsx`、`RoundtableWorkspace.tsx`、`RoundtableHeader.tsx`、`RoundtableMemberList.tsx`、`AddMembersDialog.tsx`、`RoundtableDialogs.tsx`、`roundtable.test.ts`
- i18n：`packages/ui/src/i18n/locales/*.ts`（10 个 locale；B 阶段各加 45 key，zh-CN 中文、其余英文占位）

## 7. 验证命令与已知坑

- 根类型检查：`pnpm typecheck`（必须真实执行并报告结果）
- Lint：`pnpm lint`（必须真实执行；B 阶段为 0 errors + 既有 warnings）
- CLI 独立检查：本机 `apps/zcode-cli` 未安装 turbo（`pnpm --dir apps/zcode-cli typecheck` 会报 turbo 不存在），改为逐包执行 `pnpm --dir apps/zcode-cli/packages/<pkg> typecheck` 与 `lint`（仅对 package.json 声明了对应脚本的子包）。已知 `debug` 与 `telemetry` 的 lint 各有一个既有 `max-lines` 报错，与 C 阶段无关。
- 架构检查：`pnpm architecture:check -- --changed`（工作区若有其它任务文件可能整体退出 1，看本次相关文件是否 0 违规）
- 单测：
  - services：`pnpm vitest run packages/services/test/coordination-roundtable-c.test.ts`（及 `coordinationRepo` 等既有）
  - UI：`pnpm vitest run packages/ui/src/roundtable/roundtable.test.ts`
  - CLI core：`pnpm --dir apps/zcode-cli exec vitest run packages/core/test/coordination-leader-guard.test.ts` 等
- **已知坑**：
  - 本机 Node v22.23.5（仓库要求 24.14.0）；CLI `bootstrap` 的 vitest 可能报 `@zcode/core` dist 的 `using` 语法错误 → 临时用 vitest 别名 `@zcode/core → ../core/src/index.ts` 跑通后删除临时配置（B 阶段已遇到）。
  - CLI core 协调测试有 2 个既有 Windows symlink `EPERM` 失败（`coordination-leader-guard.test.ts`），与改动无关。
  - 本机 Windows：`createPlatformIsolationPort().probe()` 应返回不可用（`no_platform_isolation`），隔离可用分支只能用 fake 端口测。
  - 不要用 `grep` 直接扫整个仓库（输出可能超长）；优先 Grep 工具带 path/glob。
- 提交前（如用户要求提交）：`pnpm verify:pre-push`。

## 8. 风险与未完成项

- B 阶段真实桌面端跨进程 E2E（RT06–RT09）尚未跑，只有单测与静态核对接线；C 阶段同样先做单测 + fake 端口，真实端到端需后续补。
- C 阶段的平台隔离实现（bwrap/sandbox-exec 参数）在 Windows 开发机上无法真实执行，必须写单元测试覆盖参数构造与降级分支，并在交付说明中如实标注剩余风险。
- 组长 Bash 的隔离端口注入在 C 阶段暂缓（CLI 未注入 `executionPort`，实际只做 cwd 覆盖），见 C 规格 §9 Errata 与 d-research G1；由 D0 补 `bridgeRunLeaderCommand` 契约通道后清账。
- 成员写入边界依赖 `turn.ts` 注入 `coordinationDelegationTurn` 与统一工具执行入口的判定，改 `core` 时注意不要影响普通会话与子代理（子代理不注入协调桥）。
- 工单执行器与资源租约是并发/重启敏感逻辑：严格事务、fencing token、幂等键，不能靠超时兜底。

## 9. 约束与偏好（务必遵守）

- 中文交流、大白话、简洁总结；代码注释中文。
- 先 spec 后代码；行为改动同步测试；不保留重复/旧路径。
- 不擅自 git commit；保留工作区无关改动（`.trae/` 等）。
- 必须真实执行并报告 `pnpm typecheck`、`pnpm lint` 结果，不把已有失败写成通过。
- 测试文件只留核心契约，一次性调试脚本用完清理。
- 完成后可走独立审计（重点：越权、误报通过、跨步持额、人工轮被误伤），修完 delta 复审再汇报。
