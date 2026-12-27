import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, realpathSync, symlinkSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  CoreErrorType,
  HookEventName,
  SessionEventType,
  createRootTraceContext,
  createSessionId,
  createToolCallId,
  createTurnId,
  type HookInput,
  type HookJSONOutput,
} from "@zcode/contracts";
import type { McpPort } from "@zcode/contracts";
import type {
  CoordBridgeResolveOutput,
  CoordinationClientPort,
  LeaderMemory,
  LeaderStateCache,
} from "@zcode/shared";
import {
  createCoordinationLeaderGuardHooks,
  formatCoordinationInbox,
} from "../src/hooks/session-coordination.js";
import { processHookOutput } from "../src/hooks/output.js";
import { InMemoryHookRunner } from "../src/hooks/runner.js";
import { PermissionService, defaultPermissionConfig } from "../src/permission/service.js";
import { COORD_TOOL_NAMES } from "../src/tool/coordination/index.js";
import { hasSensitiveCoordinationPathPart } from "../src/tool/coordination/execution-boundary.js";
import { evaluateLeaderToolPolicy } from "../src/tool/coordination/leader-policy.js";
import { agentToolEntry, taskToolEntry } from "../src/tool/handlers/agent.js";
import { sendMessageToolEntry } from "../src/tool/handlers/send-message.js";
import { taskOutputToolEntry } from "../src/tool/handlers/task-output.js";
import { builtInTools } from "../src/tool/handlers/index.js";
import { createMcpToolEntry } from "../src/mcp/index.js";
import { createToolExecutor } from "../src/tool/executor.js";
import { createToolRegistry } from "../src/tool/registry.js";
import type { ToolEntry, ToolExecutionContext } from "../src/tool/types.js";
import { getTurnTools } from "../src/runtime/methods/turn-tool-visibility.js";
import type { RegularTurnLoopState } from "../src/runtime/methods/turn-loop-state.js";

function makeInput(hookEventName: HookEventName, extra: Record<string, unknown> = {}): HookInput {
  return {
    hookEventName,
    cwd: "/tmp",
    mode: "build",
    sessionId: "sess_leader",
    timestamp: "2026-12-25T00:00:00.000Z",
    traceId: "trace_1",
    ...extra,
  } as HookInput;
}

function preToolInput(toolName: string, toolInput: unknown, cwd = "/tmp"): HookInput {
  return makeInput(HookEventName.PreToolUse, {
    cwd,
    riskLevel: "low",
    toolCallId: "call_1",
    toolInput,
    toolName,
  });
}

/**
 * 可变的桥桩：leaderMemory 与 stateCache 是共享可变对象，resolve 可随时切换成功/失败，
 * 用来复现「成功响应改写三态」「RPC 失联」「局部 st 与 leaderMemory 不一致」等真实时序。
 */
function createMutableBridge(input: {
  kind: LeaderMemory["kind"];
  allowedRealRoots?: string[];
  advisoryOnly?: boolean;
  resolve?: (forceRefresh?: boolean) => Promise<CoordBridgeResolveOutput>;
}) {
  const roots = input.allowedRealRoots ?? [];
  const leaderMemory: LeaderMemory = { kind: input.kind, allowedRealRoots: [...roots] };
  const stateCache: LeaderStateCache = {
    isLeader: input.kind === "leader",
    allowedRoots: [...roots],
    allowedRealRoots: [...roots],
    advisoryOnly: input.kind === "leader" && input.advisoryOnly === true,
    updatedAt: Date.now(),
  };
  const resolveCalls: boolean[] = [];
  const port: CoordinationClientPort = {
    control: {} as CoordinationClientPort["control"],
    context: () => {
      throw new Error("not used");
    },
    stateCache,
    bridge: {
      leaderMemory,
      async resolve(forceRefresh = false) {
        resolveCalls.push(forceRefresh);
        return input.resolve
          ? input.resolve(forceRefresh)
          : { enabled: true, isLeader: input.kind === "leader" };
      },
      async drainInbox() {
        return { groupId: null, cards: [], remainingUnread: 0 };
      },
      async restoreInbox() {
        return { restored: 0 };
      },
      async checkDelegation() {
        return { allowed: true };
      },
      async runLeaderCommand() {
        return {
          status: "exited" as const,
          exitCode: 0,
          stdout: "ok",
          stderr: "",
          processTreeExited: true,
          startedAt: 1,
          finishedAt: 2,
        };
      },
    },
  };
  return { leaderMemory, port, resolveCalls, stateCache };
}

function guardRunner(port: CoordinationClientPort): InMemoryHookRunner {
  return new InMemoryHookRunner({ hooks: createCoordinationLeaderGuardHooks(port) });
}

function createBridgeStub(input: {
  kind: LeaderMemory["kind"];
  allowedRealRoots?: string[];
  resolve?: () => Promise<unknown>;
}): CoordinationClientPort {
  return createMutableBridge({
    kind: input.kind,
    allowedRealRoots: input.allowedRealRoots,
    resolve: input.resolve
      ? async () => (await input.resolve!()) as CoordBridgeResolveOutput
      : undefined,
  }).port;
}

test("组长护栏策略：Coord* 放行，Bash/非白名单/越界路径/敏感文件一律拒", () => {
  const root = mkdtempSync(join(tmpdir(), "zcode-coord-guard-"));
  try {
    const workspace = join(root, "workspace");
    const outside = join(root, "outside");
    mkdirSync(workspace);
    mkdirSync(outside);
    const secret = join(workspace, ".env");
    writeFileSync(secret, "TOKEN=1");
    writeFileSync(join(workspace, "ok.txt"), "hi");
    const link = join(workspace, "escape-link");
    symlinkSync(outside, link);

    const roots = [workspace];
    assert.equal(
      evaluateLeaderToolPolicy("CoordSendMember", {}, roots, workspace).decision,
      "allow",
    );
    assert.equal(
      evaluateLeaderToolPolicy("Bash", { command: "git status" }, roots, workspace).decision,
      "deny",
    );
    assert.equal(
      evaluateLeaderToolPolicy("Edit", { file_path: join(workspace, "ok.txt") }, roots, workspace)
        .decision,
      "deny",
    );
    assert.equal(
      evaluateLeaderToolPolicy("Read", { file_path: join(workspace, "ok.txt") }, roots, workspace)
        .decision,
      "allow",
    );
    assert.equal(
      evaluateLeaderToolPolicy("Read", { file_path: join(outside, "ok.txt") }, roots, workspace)
        .decision,
      "deny",
    );
    assert.equal(
      evaluateLeaderToolPolicy("Read", { file_path: join(link, "ok.txt") }, roots, workspace)
        .decision,
      "deny",
    );
    assert.equal(
      evaluateLeaderToolPolicy("Read", { file_path: secret }, roots, workspace).decision,
      "deny",
    );
    assert.equal(evaluateLeaderToolPolicy("Grep", {}, roots, workspace).decision, "allow");
    assert.equal(
      evaluateLeaderToolPolicy("Glob", { path: 123 }, roots, workspace).decision,
      "deny",
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("PreToolUse 护栏三态：nonLeader 放行，leader 拒 Bash，unknown fail-closed 拒", async () => {
  const root = mkdtempSync(join(tmpdir(), "zcode-coord-guard3-"));
  try {
    const bashInput = makeInput(HookEventName.PreToolUse, {
      toolName: "Bash",
      toolInput: { command: "git status" },
      cwd: root,
    });
    const allowInput = makeInput(HookEventName.PreToolUse, {
      toolName: "CoordReadInbox",
      toolInput: {},
      cwd: root,
    });

    const nonLeader = new InMemoryHookRunner({
      hooks: createCoordinationLeaderGuardHooks(createBridgeStub({ kind: "nonLeader" })),
    });
    assert.equal((await nonLeader.run(bashInput)).permissionBehavior, undefined);

    const leader = new InMemoryHookRunner({
      hooks: createCoordinationLeaderGuardHooks(
        createBridgeStub({ kind: "leader", allowedRealRoots: [root] }),
      ),
    });
    assert.equal((await leader.run(bashInput)).permissionBehavior, "deny");
    assert.equal((await leader.run(allowInput)).permissionBehavior, undefined);

    const unknown = new InMemoryHookRunner({
      hooks: createCoordinationLeaderGuardHooks(
        createBridgeStub({
          kind: "unknown",
          resolve: async () => {
            throw new Error("host unreachable");
          },
        }),
      ),
    });
    assert.equal((await unknown.run(allowInput)).permissionBehavior, "deny");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("formatCoordinationInbox 输出结构化知会并提示剩余未读", () => {
  const text = formatCoordinationInbox(
    [
      {
        title: "组员完成",
        severity: "info",
        body: "done",
        occurrenceCount: 1,
        sessionId: "sess-m",
      },
    ],
    3,
  );
  assert.match(text, /<coordination-inbox>/);
  assert.match(text, /组员完成/);
  assert.match(text, /CoordReadInbox/);
});

// ── A. 真 runner/output 管线、反向变异、call-runner 集成与红队反例 ──

test("A1 InMemoryHookRunner.run 真管线：leader 态拒所有非白名单工具，放行 Coord* 与根内只读工具", async () => {
  const root = mkdtempSync(join(tmpdir(), "zcode-coord-runner-"));
  try {
    const okFile = join(root, "ok.txt");
    writeFileSync(okFile, "hello");
    const runner = guardRunner(
      createMutableBridge({ kind: "leader", allowedRealRoots: [root] }).port,
    );

    const deniedTools = [
      "Bash",
      "Edit",
      "Write",
      "SendMessage",
      "SendToSession",
      "ApplyPatch",
      "DeferredToolCall",
      "ToolSearch",
      "CreateSession",
      "ForkSession",
      "InterruptSession",
      "NotebookEdit",
      "SomeUnknownFutureTool",
    ];
    for (const toolName of deniedTools) {
      const result = await runner.run(
        preToolInput(toolName, { command: "git status", file_path: okFile }, root),
      );
      assert.equal(result.permissionBehavior, "deny", `${toolName} 必须被 deny`);
      assert.equal(result.preventContinuation, true);
    }

    assert.equal(COORD_TOOL_NAMES.size, 13);
    for (const toolName of COORD_TOOL_NAMES) {
      assert.equal(
        (await runner.run(preToolInput(toolName, {}, root))).permissionBehavior,
        undefined,
        `${toolName} 必须放行`,
      );
    }

    const allowedReadOnly: [string, Record<string, unknown>][] = [
      ["Read", { file_path: okFile }],
      ["Grep", { pattern: "hello", path: "." }],
      ["Glob", { pattern: "*.txt" }],
    ];
    for (const [toolName, toolInput] of allowedReadOnly) {
      assert.equal(
        (await runner.run(preToolInput(toolName, toolInput, root))).permissionBehavior,
        undefined,
        `${toolName} 根内只读必须放行`,
      );
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("A2 反向变异：顶层 permissionDecision 不被 processHookOutput 识别，必须位于 hookSpecificOutput", async () => {
  const root = mkdtempSync(join(tmpdir(), "zcode-coord-mutate-"));
  try {
    const hooks = createCoordinationLeaderGuardHooks(
      createMutableBridge({ kind: "leader", allowedRealRoots: [root] }).port,
    );
    const callback = hooks[0].callback;
    assert.ok(callback);
    const raw = await callback(preToolInput("Bash", { command: "git status" }, root), {
      hookIndex: 0,
    });
    assert.ok(raw && !("kind" in raw));
    const output = raw as HookJSONOutput;
    assert.equal(output.continue, false);
    const specific = output.hookSpecificOutput;
    assert.ok(specific && specific.hookEventName === HookEventName.PreToolUse);
    assert.equal(specific.permissionDecision, "deny");
    // 正对照：callback 原始返回经 processHookOutput 产生 deny。
    assert.equal(processHookOutput(HookEventName.PreToolUse, output).permissionBehavior, "deny");

    // 反向变异：把 deny 提到顶层并删掉 hookSpecificOutput、去掉 continue:false
    // → 顶层 permissionDecision 不被 processHookOutput 识别，契约失效而放行。
    const mutated = {
      ...output,
      continue: true,
      permissionDecision: "deny",
      hookSpecificOutput: undefined,
    } as unknown as HookJSONOutput;
    assert.equal(
      processHookOutput(HookEventName.PreToolUse, mutated).permissionBehavior,
      undefined,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("A3 call-runner 集成：yolo（绕过权限询问）模式下 leader 护栏仍 deny Bash 且不执行 handler", async () => {
  const root = mkdtempSync(join(tmpdir(), "zcode-coord-callrunner-"));
  try {
    writeFileSync(join(root, "ok.txt"), "hello");
    let handlerCalls = 0;
    const stubEntry: ToolEntry = {
      capability: "Probe Bash tool execution",
      metadata: {
        name: "Bash",
        description: "Probe Bash",
        searchHint: "probe",
        shouldDefer: false,
        readOnly: false,
        destructive: false,
        concurrentSafe: false,
        sideEffectScope: "workspace",
        riskLevel: "medium",
        needsApproval: false,
        maxOutputBytes: 1024,
        timeoutMs: 1_000,
      },
      inputSchema: { type: "object" },
      outputSchema: { type: "object" },
      permission: {
        permission: "probe.bash",
        reason: "probe",
        riskLevel: "medium",
        sideEffectScope: "workspace",
        needsApproval: false,
        patternSources: ["toolName"],
        denyPriority: "beforeAsk",
      },
      resultBudget: { maxInlineBytes: 1024, maxModelBytes: 1024, strategy: "truncate" },
      timeout: { defaultMs: 1_000, maxMs: 1_000, allowCallOverride: false },
      cancellation: { supported: false, cleanup: "none", userVisibleMessage: "n/a" },
      trace: {
        required: true,
        propagateToAdapters: false,
        recordInput: "summary",
        recordOutput: "summary",
      },
      handler: async () => {
        handlerCalls += 1;
        return { ran: true };
      },
    };
    const sessionId = createSessionId("sess_coord_callrunner");
    const turnId = createTurnId("turn_coord_callrunner");
    const traceContext = createRootTraceContext({ sessionId, turnId });
    const events: { type?: string }[] = [];
    const registry = createToolRegistry();
    registry.register(stubEntry);
    const toolCall = {
      id: createToolCallId("call_coord_bash"),
      input: { command: "git status" },
      name: "Bash",
    };

    const makeExecutor = (port: CoordinationClientPort) =>
      createToolExecutor({
        emitEvent: async (event) => {
          events.push(event);
        },
        hookRunner: guardRunner(port),
        // 本仓 CollaborationMode 中「绕过权限」等价模式是 yolo，permissionBroker 也放行。
        mode: "yolo",
        permissionBroker: {
          async requestPermission() {
            return { decision: "allow" as const };
          },
        },
        permissionService: new PermissionService(defaultPermissionConfig),
        registry,
        sessionId,
        traceContext,
        turnId,
        workingDirectory: root,
      });

    const denied = await makeExecutor(
      createMutableBridge({ kind: "leader", allowedRealRoots: [root] }).port,
    ).execute(toolCall, { traceContext });
    assert.equal(denied.success, false);
    assert.equal(denied.error?.type, CoreErrorType.PermissionDenied);
    assert.equal(handlerCalls, 0);
    assert.equal(
      events.some((event) => event.type === SessionEventType.PermissionRequested),
      false,
    );

    const allowed = await makeExecutor(createMutableBridge({ kind: "nonLeader" }).port).execute(
      { ...toolCall, id: createToolCallId("call_coord_bash_nonleader") },
      { traceContext },
    );
    assert.equal(allowed.success, true);
    assert.equal(handlerCalls, 1);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("A4 失联三态矩阵：reject/超时下 leader 继续本地拦截、unknown fail-closed、nonLeader 放行，关组后不锁死", async () => {
  const root = mkdtempSync(join(tmpdir(), "zcode-coord-offline-"));
  try {
    writeFileSync(join(root, "ok.txt"), "hello");
    const reject = async (): Promise<CoordBridgeResolveOutput> => {
      throw new Error("host unreachable");
    };
    const timeout = (): Promise<CoordBridgeResolveOutput> =>
      new Promise((_, rejectPromise) =>
        setTimeout(() => rejectPromise(new Error("bridgeResolve timeout")), 1),
      );
    const failures: [string, () => Promise<CoordBridgeResolveOutput>][] = [
      ["reject", reject],
      ["timeout", timeout],
    ];
    for (const [label, resolve] of failures) {
      // leader：即使距上次成功 resolve 超过 1 小时（无自动解锁窗口）仍按缓存继续拦。
      const leader = createMutableBridge({
        kind: "leader",
        allowedRealRoots: [root],
        resolve,
      });
      leader.stateCache.updatedAt = Date.now() - 3_600_000;
      const leaderRunner = guardRunner(leader.port);
      assert.equal(
        (await leaderRunner.run(preToolInput("Bash", { command: "git status" }, root)))
          .permissionBehavior,
        "deny",
        `${label}: leader Bash`,
      );
      assert.equal(
        (await leaderRunner.run(preToolInput("Edit", { file_path: join(root, "ok.txt") }, root)))
          .permissionBehavior,
        "deny",
        `${label}: leader Edit`,
      );
      assert.equal(
        (await leaderRunner.run(preToolInput("Read", { file_path: join(root, "ok.txt") }, root)))
          .permissionBehavior,
        undefined,
        `${label}: leader 根内 Read`,
      );

      // unknown：从未成功 resolve → failClosed + onError:Deny 产生 deny。
      const unknownRunner = guardRunner(createMutableBridge({ kind: "unknown", resolve }).port);
      assert.equal(
        (await unknownRunner.run(preToolInput("Bash", { command: "git status" }, root)))
          .permissionBehavior,
        "deny",
        `${label}: unknown Bash`,
      );

      // nonLeader：已知非组长 / 协调关闭 → 失联也放行。
      const nonLeaderRunner = guardRunner(createMutableBridge({ kind: "nonLeader", resolve }).port);
      assert.equal(
        (await nonLeaderRunner.run(preToolInput("Bash", { command: "git status" }, root)))
          .permissionBehavior,
        undefined,
        `${label}: nonLeader Bash`,
      );
    }

    // 成功返回 enabled:false 后 leaderMemory 转 nonLeader，随后 RPC reject 也放行（不永久锁死）。
    const switching = createMutableBridge({
      kind: "leader",
      allowedRealRoots: [root],
      resolve: async () => {
        switching.leaderMemory.kind = "nonLeader";
        switching.leaderMemory.allowedRealRoots = [];
        return { enabled: false, isLeader: false };
      },
    });
    const switchRunner = guardRunner(switching.port);
    assert.equal(
      (await switchRunner.run(preToolInput("Bash", { command: "git status" }, root)))
        .permissionBehavior,
      undefined,
    );
    switching.port.bridge.resolve = reject;
    assert.equal(
      (await switchRunner.run(preToolInput("Bash", { command: "git status" }, root)))
        .permissionBehavior,
      undefined,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("A5 st 与 leaderMemory 不一致：局部 resolve 返回 isLeader:false 仍以 leaderMemory 为准 deny", async () => {
  const root = mkdtempSync(join(tmpdir(), "zcode-coord-stale-"));
  try {
    const bridge = createMutableBridge({
      kind: "leader",
      allowedRealRoots: [root],
      resolve: async () => ({ enabled: true, isLeader: false }),
    });
    assert.equal(bridge.leaderMemory.kind, "leader");
    assert.equal(
      (await guardRunner(bridge.port).run(preToolInput("Bash", { command: "git status" }, root)))
        .permissionBehavior,
      "deny",
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("A7 advisory 模式：派发/建员/委派/停止写工具被护栏拒绝，只读/回执/升级人类仍放行，恢复 delegated 后放行", async () => {
  const root = mkdtempSync(join(tmpdir(), "zcode-coord-advisory-"));
  try {
    writeFileSync(join(root, "ok.txt"), "hello");
    const writeTools = [
      "CoordSendMember",
      "CoordRetryMember",
      "CoordUpdateMember",
      "CoordCreateMember",
      "CoordDelegate",
      "CoordStopMember",
      "CoordRequestWorkOrder",
    ];
    const allowedCoordTools = [
      "CoordGetOverview",
      "CoordReadInbox",
      "CoordReadMember",
      "CoordAckRequest",
      "CoordEscalateHuman",
      "CoordGetWorkOrder",
    ];

    // 纯函数：advisoryOnly 只拦三个派发/改成员写工具，其余 Coord* 与根内只读不受影响。
    for (const toolName of writeTools) {
      const decision = evaluateLeaderToolPolicy(toolName, {}, [root], root, true);
      assert.equal(decision.decision, "deny", `${toolName} 在 advisory 下必须拒绝`);
      assert.match(
        decision.decision === "deny" ? decision.reason : "",
        /仅提供建议/,
        `${toolName} 拒绝原因需说明 advisory 模式`,
      );
    }
    for (const toolName of allowedCoordTools) {
      assert.equal(
        evaluateLeaderToolPolicy(toolName, {}, [root], root, true).decision,
        "allow",
        `${toolName} 在 advisory 下必须放行`,
      );
    }

    const bridge = createMutableBridge({
      kind: "leader",
      allowedRealRoots: [root],
      advisoryOnly: true,
    });
    const runner = guardRunner(bridge.port);

    for (const toolName of writeTools) {
      const result = await runner.run(preToolInput(toolName, {}, root));
      assert.equal(result.permissionBehavior, "deny", `${toolName} 必须被 deny`);
      assert.match(result.hookPermissionDecisionReason ?? "", /仅提供建议/);
    }
    for (const toolName of allowedCoordTools) {
      assert.equal(
        (await runner.run(preToolInput(toolName, {}, root))).permissionBehavior,
        undefined,
        `${toolName} 必须放行`,
      );
    }
    assert.equal(
      (await runner.run(preToolInput("Read", { file_path: join(root, "ok.txt") }, root)))
        .permissionBehavior,
      undefined,
    );

    // 已知 leader 但 Host 失联：继续按缓存的 advisoryOnly 拦截写工具（不因失联放开）。
    bridge.port.bridge.resolve = async () => {
      throw new Error("host unreachable");
    };
    assert.equal(
      (await runner.run(preToolInput("CoordSendMember", {}, root))).permissionBehavior,
      "deny",
    );
    assert.equal(
      (await runner.run(preToolInput("CoordReadInbox", {}, root))).permissionBehavior,
      undefined,
    );

    // resolve 变回 delegated：写工具恢复放行。
    bridge.port.bridge.resolve = async () => {
      bridge.stateCache.advisoryOnly = false;
      return { enabled: true, isLeader: true, advisoryOnly: false };
    };
    for (const toolName of writeTools) {
      assert.equal(
        (await runner.run(preToolInput(toolName, {}, root))).permissionBehavior,
        undefined,
        `${toolName} 在 delegated 下应放行`,
      );
    }

    // 未知身份仍 fail-closed：即使 stateCache 残留 advisory，也由 onError:Deny 拒绝。
    const unknown = createMutableBridge({
      kind: "unknown",
      advisoryOnly: true,
      resolve: async () => {
        throw new Error("host unreachable");
      },
    });
    assert.equal(
      (await guardRunner(unknown.port).run(preToolInput("CoordReadInbox", {}, root)))
        .permissionBehavior,
      "deny",
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("A6 路径反例：按 input.cwd 而非 process.cwd、软链敏感别名、Grep/Glob 缺省 path、pattern 不误判", async () => {
  const base = mkdtempSync(join(tmpdir(), "zcode-coord-paths-"));
  try {
    let workspace = join(base, "workspace");
    let outside = join(base, "outside");
    mkdirSync(workspace);
    mkdirSync(outside);
    workspace = realpathSync(workspace);
    outside = realpathSync(outside);
    writeFileSync(join(workspace, "ok.txt"), "hello");
    writeFileSync(join(outside, "ok.txt"), "outside");
    writeFileSync(join(workspace, ".env"), "TOKEN=1");
    writeFileSync(join(workspace, "provider_config.json"), "{}");
    symlinkSync(join(workspace, ".env"), join(workspace, "env-alias"));
    symlinkSync(join(workspace, "provider_config.json"), join(workspace, "provider-alias"));
    symlinkSync(outside, join(workspace, "outside-alias"));

    const workspaceRunner = guardRunner(
      createMutableBridge({ kind: "leader", allowedRealRoots: [workspace] }).port,
    );
    // cwd 在根内、process.cwd() 不在根内 → 相对路径与缺省 path 按 cwd 放行。
    assert.notEqual(process.cwd(), workspace);
    assert.equal(
      (await workspaceRunner.run(preToolInput("Read", { file_path: "ok.txt" }, workspace)))
        .permissionBehavior,
      undefined,
    );
    assert.equal(
      (await workspaceRunner.run(preToolInput("Grep", { pattern: "hello" }, workspace)))
        .permissionBehavior,
      undefined,
    );
    assert.equal(
      (await workspaceRunner.run(preToolInput("Glob", { pattern: "*.txt" }, workspace)))
        .permissionBehavior,
      undefined,
    );
    // 软链别名在允许根内，但 realpath 指向 .env / provider_config.json / 外部目录 → deny。
    for (const alias of ["env-alias", "provider-alias", "outside-alias/ok.txt"]) {
      assert.equal(
        (
          await workspaceRunner.run(
            preToolInput("Read", { file_path: join(workspace, alias) }, workspace),
          )
        ).permissionBehavior,
        "deny",
        alias,
      );
    }
    // Grep/Glob 不传 path 按 cwd 判：cwd 落在根外即 deny。
    assert.equal(
      (await workspaceRunner.run(preToolInput("Grep", { pattern: "hello" }, outside)))
        .permissionBehavior,
      "deny",
    );
    assert.equal(
      (await workspaceRunner.run(preToolInput("Glob", { pattern: "*.txt" }, outside)))
        .permissionBehavior,
      "deny",
    );
    // pattern 像路径或凭证字样但 path 在根内 → 不按 pattern 误判。
    assert.equal(
      (
        await workspaceRunner.run(
          preToolInput(
            "Grep",
            {
              pattern: "/root/.ssh/id_rsa provider_config.json ../../outside/.env",
              path: "ok.txt",
            },
            workspace,
          ),
        )
      ).permissionBehavior,
      undefined,
    );
    assert.equal(
      (
        await workspaceRunner.run(
          preToolInput("Glob", { pattern: "../../outside/.env", path: "." }, workspace),
        )
      ).permissionBehavior,
      undefined,
    );

    // 反向一组：允许根是 process.cwd()，但 input.cwd 在根外 → deny；input.cwd 等于 process.cwd() → allow。
    const hostCwd = realpathSync(process.cwd());
    const hostRootRunner = guardRunner(
      createMutableBridge({ kind: "leader", allowedRealRoots: [hostCwd] }).port,
    );
    assert.equal(
      (await hostRootRunner.run(preToolInput("Read", { file_path: "." }, outside)))
        .permissionBehavior,
      "deny",
    );
    assert.equal(
      (await hostRootRunner.run(preToolInput("Read", { file_path: "." }, hostCwd)))
        .permissionBehavior,
      undefined,
    );
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

// ── C. 圆桌下场执行边界、成员只读边界与权限模式叠加 ──

function makeProbeEntry(input: {
  name: string;
  readOnly: boolean;
  permissionName: string;
  needsApproval?: boolean;
  onCall?: (context: ToolExecutionContext) => void;
}): ToolEntry {
  const needsApproval = input.needsApproval === true;
  const riskLevel = input.readOnly ? ("low" as const) : ("medium" as const);
  const sideEffectScope = input.readOnly ? ("none" as const) : ("workspace" as const);
  return {
    capability: `Probe ${input.name}`,
    metadata: {
      name: input.name,
      description: `Probe ${input.name}`,
      searchHint: "probe",
      shouldDefer: false,
      readOnly: input.readOnly,
      // 与内置工具一致显式声明能力：探针按 readOnly 映射成「允许只读委派」或「写工具」。
      coordinationCapabilities: input.readOnly
        ? { readOnlyDelegation: true, spawnsExecutionSession: false, modifiesWorkspace: false }
        : { readOnlyDelegation: false, spawnsExecutionSession: false, modifiesWorkspace: true },
      destructive: false,
      concurrentSafe: input.readOnly,
      sideEffectScope,
      riskLevel,
      needsApproval,
      maxOutputBytes: 1024,
      timeoutMs: 1_000,
    },
    inputSchema: { type: "object" },
    outputSchema: { type: "object" },
    permission: {
      permission: input.permissionName,
      reason: "probe",
      riskLevel,
      sideEffectScope,
      needsApproval,
      patternSources: ["toolName"],
      denyPriority: "beforeAsk",
    },
    resultBudget: { maxInlineBytes: 1024, maxModelBytes: 1024, strategy: "truncate" },
    timeout: { defaultMs: 1_000, maxMs: 1_000, allowCallOverride: false },
    cancellation: { supported: false, cleanup: "none", userVisibleMessage: "n/a" },
    trace: {
      required: true,
      propagateToAdapters: false,
      recordInput: "summary",
      recordOutput: "summary",
    },
    handler: async (_input, context) => {
      input.onCall?.(context);
      return { ran: true };
    },
  };
}

test("C1 组长执行边界：执行可用时允许受管副本内 Bash/写工具，越界/敏感/软链仍拒，不可用或 advisory 回退拒绝", () => {
  const base = mkdtempSync(join(tmpdir(), "zcode-coord-exec-"));
  try {
    const workspace = join(base, "workspace");
    const copyRaw = join(base, "managed-copy");
    const outside = join(base, "outside");
    mkdirSync(workspace);
    mkdirSync(copyRaw);
    mkdirSync(outside);
    const copyRoot = realpathSync(copyRaw);
    const realWorkspace = realpathSync(workspace);
    writeFileSync(join(realWorkspace, "ok.txt"), "hello");
    writeFileSync(join(copyRoot, "in-copy.txt"), "hello");
    writeFileSync(join(copyRoot, ".env"), "TOKEN=1");
    writeFileSync(join(outside, "secret.txt"), "secret");
    // Windows 无开发者模式时文件软链会 EPERM；目录 junction 不需要提权，仍覆盖“软链逃逸”判定。
    symlinkSync(
      outside,
      join(copyRoot, "escape-link"),
      process.platform === "win32" ? "junction" : "dir",
    );
    // 大小写变体的真实目标：input/resolved 都不含敏感段，只有 realTarget 落到 .Git/config 上。
    mkdirSync(join(copyRoot, ".Git"));
    writeFileSync(join(copyRoot, ".Git", "config"), "x");
    symlinkSync(
      join(copyRoot, ".Git"),
      join(copyRoot, "case-sensitive-link"),
      process.platform === "win32" ? "junction" : "dir",
    );

    const roots = [realWorkspace];
    const execution = {
      available: true,
      leaderWorkspaceRealPath: copyRoot,
      leaderCommandViaHost: true,
    };

    assert.equal(
      evaluateLeaderToolPolicy(
        "Bash",
        { command: "pnpm typecheck" },
        roots,
        realWorkspace,
        false,
        execution,
      ).decision,
      "allow",
    );
    for (const toolName of ["Write", "Edit"]) {
      assert.equal(
        evaluateLeaderToolPolicy(
          toolName,
          { file_path: "src/new-file.ts" },
          roots,
          realWorkspace,
          false,
          execution,
        ).decision,
        "allow",
        `${toolName} 相对路径按受管副本解析`,
      );
      assert.equal(
        evaluateLeaderToolPolicy(
          toolName,
          { file_path: join(copyRoot, "in-copy.txt") },
          roots,
          realWorkspace,
          false,
          execution,
        ).decision,
        "allow",
        `${toolName} 副本内绝对路径`,
      );
    }
    assert.equal(
      evaluateLeaderToolPolicy(
        "ApplyPatch",
        {
          patch_text:
            "*** Begin Patch\n*** Add File: src/added.ts\n+console.log(1);\n*** End Patch",
        },
        roots,
        realWorkspace,
        false,
        execution,
      ).decision,
      "allow",
    );

    const deniedCases: Array<[string, Record<string, unknown>]> = [
      ["Write", { file_path: "../outside/x.txt" }],
      ["Write", { file_path: join(outside, "x.txt") }],
      ["Write", { file_path: join(realWorkspace, "ok.txt") }],
      ["Write", { file_path: "escape-link/x.txt" }],
      ["Write", { file_path: ".env" }],
      ["Write", { file_path: ".git/config" }],
      ["Write", { file_path: "provider_config.json" }],
      ["Write", { file_path: "certs/server.pem" }],
      ["Edit", { file_path: "keys/a.key" }],
      // I1：大小写变体与 realTarget 大小写变体都必须拦截（Windows/macOS 大小写不敏感）。
      ["Write", { file_path: ".ENV" }],
      ["Write", { file_path: ".Env.local" }],
      ["Write", { file_path: ".Git/config" }],
      ["Write", { file_path: "src/.GIT/HEAD" }],
      ["Write", { file_path: "Provider_Config.json" }],
      ["Write", { file_path: "CERT.PEM" }],
      ["Edit", { file_path: "certs/Server.Key" }],
      ["Write", { file_path: "case-sensitive-link/config" }],
      ["Write", { file_path: "" }],
      ["Edit", { file_path: 123 }],
      [
        "ApplyPatch",
        {
          patch_text:
            "*** Begin Patch\n*** Update File: ../outside/x.txt\n@@\n-a\n+b\n*** End Patch",
        },
      ],
      [
        "ApplyPatch",
        { patch_text: "*** Begin Patch\n*** Add File: .env\n+TOKEN=1\n*** End Patch" },
      ],
      ["ApplyPatch", { patch_text: "malformed patch" }],
    ];
    // I1：Windows 尾部点/空格归一后仍命中敏感段或后缀（其他平台保持原样路径语义）。
    if (process.platform === "win32") {
      deniedCases.push(
        ["Write", { file_path: ".git." }],
        ["Write", { file_path: ".env " }],
        ["Write", { file_path: ".Git/config." }],
        ["Write", { file_path: "CERT.PEM." }],
        ["Write", { file_path: "keys/a.key " }],
      );
    }
    for (const [toolName, toolInput] of deniedCases) {
      const decision = evaluateLeaderToolPolicy(
        toolName,
        toolInput,
        roots,
        realWorkspace,
        false,
        execution,
      );
      assert.equal(decision.decision, "deny", `${toolName} ${JSON.stringify(toolInput)} 必须拒绝`);
    }

    // I1 直接断言归一化判据：大小写变体恒拒，Windows 额外归一尾部点与空格。
    for (const sensitive of [
      ".ENV",
      ".Env.local",
      ".Git/config",
      "src/.GIT/HEAD",
      "Provider_Config.json",
      "CERT.PEM",
      "certs/Server.Key",
    ]) {
      assert.equal(hasSensitiveCoordinationPathPart(sensitive), true, sensitive);
    }
    if (process.platform === "win32") {
      for (const sensitive of [".git.", ".env ", ".Git/config.", "CERT.PEM.", "keys/a.key "]) {
        assert.equal(hasSensitiveCoordinationPathPart(sensitive), true, sensitive);
      }
    }

    // 只读：受管副本并入允许根，但敏感文件仍拒；主工作区照旧可读。
    assert.equal(
      evaluateLeaderToolPolicy(
        "Read",
        { file_path: join(copyRoot, "in-copy.txt") },
        roots,
        realWorkspace,
        false,
        execution,
      ).decision,
      "allow",
    );
    assert.equal(
      evaluateLeaderToolPolicy(
        "Read",
        { file_path: join(copyRoot, ".env") },
        roots,
        realWorkspace,
        false,
        execution,
      ).decision,
      "deny",
    );
    assert.equal(
      evaluateLeaderToolPolicy(
        "Read",
        { file_path: join(realWorkspace, "ok.txt") },
        roots,
        realWorkspace,
        false,
        execution,
      ).decision,
      "allow",
    );

    // 执行不可用：即使残留副本路径也回到原护栏（Bash/写拒，受管副本不并入只读根）。
    const unavailable = { available: false, leaderWorkspaceRealPath: copyRoot };
    for (const toolName of ["Bash", "Write", "Edit", "ApplyPatch"]) {
      const toolInput =
        toolName === "Bash"
          ? { command: "git status" }
          : toolName === "ApplyPatch"
            ? { patch_text: "*** Begin Patch\n*** Add File: a.ts\n+x\n*** End Patch" }
            : { file_path: "a.ts" };
      assert.equal(
        evaluateLeaderToolPolicy(toolName, toolInput, roots, realWorkspace, false, unavailable)
          .decision,
        "deny",
        `${toolName} 执行不可用必须拒绝`,
      );
    }
    assert.equal(
      evaluateLeaderToolPolicy(
        "Read",
        { file_path: join(copyRoot, "in-copy.txt") },
        roots,
        realWorkspace,
        false,
        unavailable,
      ).decision,
      "deny",
    );
    // advisory 即使 Host 误报执行可用也不得放开执行工具。
    assert.equal(
      evaluateLeaderToolPolicy(
        "Bash",
        { command: "git status" },
        roots,
        realWorkspace,
        true,
        execution,
      ).decision,
      "deny",
    );
    // D 阶段握手：旧 Host 未声明 leaderCommandViaHost 时只拒 Bash，写工具仍按副本规则放行。
    const legacyHost = { available: true, leaderWorkspaceRealPath: copyRoot };
    const legacyBash = evaluateLeaderToolPolicy(
      "Bash",
      { command: "pnpm typecheck" },
      roots,
      realWorkspace,
      false,
      legacyHost,
    );
    assert.equal(legacyBash.decision, "deny");
    assert.match(
      legacyBash.decision === "deny" ? legacyBash.reason : "",
      /当前 Host 不支持经隔离端口执行组长命令/,
    );
    assert.equal(
      evaluateLeaderToolPolicy(
        "Write",
        { file_path: "src/new-file.ts" },
        roots,
        realWorkspace,
        false,
        legacyHost,
      ).decision,
      "allow",
    );
    // 受管副本内 Bash 只允许前台、不能关闭沙箱。
    for (const forbiddenInput of [
      { command: "pnpm typecheck", run_in_background: true },
      { command: "pnpm typecheck", dangerouslyDisableSandbox: true },
    ]) {
      assert.equal(
        evaluateLeaderToolPolicy("Bash", forbiddenInput, roots, realWorkspace, false, execution)
          .decision,
        "deny",
        JSON.stringify(forbiddenInput),
      );
    }
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("C2 PreToolUse 护栏接入 stateCache 执行能力：可用时放行，握手缺失拒 Bash，能力回落拒绝", async () => {
  const base = mkdtempSync(join(tmpdir(), "zcode-coord-exec-hook-"));
  try {
    const workspace = join(base, "workspace");
    const copyRaw = join(base, "managed-copy");
    const outside = join(base, "outside");
    mkdirSync(workspace);
    mkdirSync(copyRaw);
    mkdirSync(outside);
    const realWorkspace = realpathSync(workspace);
    const copyRoot = realpathSync(copyRaw);
    writeFileSync(join(copyRoot, "ok.txt"), "hello");
    writeFileSync(join(outside, "secret.txt"), "secret");

    const bridge = createMutableBridge({ kind: "leader", allowedRealRoots: [realWorkspace] });
    bridge.stateCache.executionAvailable = true;
    bridge.stateCache.leaderCommandViaHost = true;
    bridge.stateCache.leaderWorkspaceRealPath = copyRoot;
    const runner = guardRunner(bridge.port);

    assert.equal(
      (await runner.run(preToolInput("Bash", { command: "pnpm typecheck" }, realWorkspace)))
        .permissionBehavior,
      undefined,
    );
    assert.equal(
      (await runner.run(preToolInput("Write", { file_path: "src/new.ts" }, realWorkspace)))
        .permissionBehavior,
      undefined,
    );
    assert.equal(
      (await runner.run(preToolInput("Edit", { file_path: "ok.txt" }, realWorkspace)))
        .permissionBehavior,
      undefined,
    );
    assert.equal(
      (await runner.run(preToolInput("Write", { file_path: "../outside.ts" }, realWorkspace)))
        .permissionBehavior,
      "deny",
    );
    assert.equal(
      (await runner.run(preToolInput("Write", { file_path: ".env" }, realWorkspace)))
        .permissionBehavior,
      "deny",
    );
    assert.equal(
      (
        await runner.run(
          preToolInput("Read", { file_path: join(copyRoot, "ok.txt") }, realWorkspace),
        )
      ).permissionBehavior,
      undefined,
    );

    // 旧 Host 未握手：Bash 拒，写工具仍按受管副本规则放行。
    bridge.stateCache.leaderCommandViaHost = false;
    assert.equal(
      (await runner.run(preToolInput("Bash", { command: "pnpm typecheck" }, realWorkspace)))
        .permissionBehavior,
      "deny",
    );
    assert.equal(
      (await runner.run(preToolInput("Write", { file_path: "src/new.ts" }, realWorkspace)))
        .permissionBehavior,
      undefined,
    );
    bridge.stateCache.leaderCommandViaHost = true;

    // H5：resolve 失败时 bootstrap 桥会把执行能力整体回落不可用（见 bootstrap 桥测试），
    // 护栏在 stateCache 回落态下立即拒绝命令与写工具。
    bridge.stateCache.executionAvailable = false;
    bridge.stateCache.leaderCommandViaHost = false;
    assert.equal(
      (await runner.run(preToolInput("Bash", { command: "pnpm typecheck" }, realWorkspace)))
        .permissionBehavior,
      "deny",
    );
    assert.equal(
      (await runner.run(preToolInput("Write", { file_path: "src/new.ts" }, realWorkspace)))
        .permissionBehavior,
      "deny",
    );
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("C3 工具可见性：组长执行不可用时隐藏执行/写工具，可用时恢复；非组长隐藏 Coord*，advisory 隐藏工单请求", () => {
  const toolNames = [
    "Bash",
    "Write",
    "Edit",
    "ApplyPatch",
    "Read",
    "CoordGetOverview",
    "CoordGetWorkOrder",
    "CoordRequestWorkOrder",
  ];
  const runtimeWith = (state: LeaderStateCache) =>
    ({
      coordinationLeaderStateCache: state,
      getTools: () => toolNames.map((name) => ({ name })),
    }) as unknown as Parameters<typeof getTurnTools>[0];
  const turnState = {
    pluginDiscoveryUi: false,
    toolDisallowlist: [],
    turnTraceContext: {},
  } as unknown as RegularTurnLoopState;
  const baseCache: LeaderStateCache = {
    isLeader: true,
    allowedRoots: [],
    allowedRealRoots: [],
    updatedAt: 1,
  };

  const unavailable = getTurnTools(
    runtimeWith({ ...baseCache, executionAvailable: false }),
    turnState,
  ).map((tool) => tool.name);
  for (const name of ["Bash", "Write", "Edit", "ApplyPatch"]) {
    assert.equal(unavailable.includes(name), false, `${name} 执行不可用应隐藏`);
  }
  assert.equal(unavailable.includes("Read"), true);
  assert.equal(unavailable.includes("CoordGetWorkOrder"), true);

  const available = getTurnTools(
    runtimeWith({ ...baseCache, executionAvailable: true, leaderCommandViaHost: true }),
    turnState,
  ).map((tool) => tool.name);
  for (const name of ["Bash", "Write", "Edit", "ApplyPatch"]) {
    assert.equal(available.includes(name), true, `${name} 执行可用应可见`);
  }
  // D 阶段握手：旧 Host 未声明 leaderCommandViaHost 时只隐藏 Bash，写工具继续可见。
  const legacyHost = getTurnTools(
    runtimeWith({ ...baseCache, executionAvailable: true }),
    turnState,
  ).map((tool) => tool.name);
  assert.equal(legacyHost.includes("Bash"), false);
  for (const name of ["Write", "Edit", "ApplyPatch", "Read"]) {
    assert.equal(legacyHost.includes(name), true, `${name} 旧 Host 仍应可见`);
  }

  const nonLeader = getTurnTools(runtimeWith({ ...baseCache, isLeader: false }), turnState).map(
    (tool) => tool.name,
  );
  for (const name of COORD_TOOL_NAMES) {
    assert.equal(nonLeader.includes(name), false, `${name} 非组长应隐藏`);
  }
  assert.equal(nonLeader.includes("Bash"), true);

  const advisory = getTurnTools(runtimeWith({ ...baseCache, advisoryOnly: true }), turnState).map(
    (tool) => tool.name,
  );
  assert.equal(advisory.includes("CoordRequestWorkOrder"), false);
  assert.equal(advisory.includes("CoordGetWorkOrder"), true);
  // 即便状态异常同时带 executionAvailable，advisory 组也不暴露执行/写工具。
  const advisoryWithExecution = getTurnTools(
    runtimeWith({ ...baseCache, advisoryOnly: true, executionAvailable: true }),
    turnState,
  ).map((tool) => tool.name);
  for (const name of ["Bash", "Write", "Edit", "ApplyPatch"]) {
    assert.equal(advisoryWithExecution.includes(name), false);
  }
});

test("C4 权限模式与组长执行边界叠加：plan 仍拒写/命令，guarded 危险命令保持单次确认，五模式行为一致", async () => {
  const root = mkdtempSync(join(tmpdir(), "zcode-coord-modes-"));
  try {
    writeFileSync(join(root, "ok.txt"), "hello");
    const sessionId = createSessionId("sess_coord_modes");
    const turnId = createTurnId("turn_coord_modes");
    const traceContext = createRootTraceContext({ sessionId, turnId });

    // 权限服务层：guarded 危险命令仍走 user-once 确认；plan 仍按非只读拒绝，不被执行能力绕过。
    const service = new PermissionService(defaultPermissionConfig);
    const dangerousCapability = {
      ...makeProbeEntry({ name: "Bash", readOnly: false, permissionName: "probe.bash" }).metadata,
      userApprovalRule: "safety.bash.remove-critical-path",
    };
    const guardedDecision = service.checkPermission(
      { toolName: "Bash", input: { command: "rm -rf build" }, mode: "guarded", riskLevel: "high" },
      dangerousCapability,
    );
    assert.equal(guardedDecision.decision, "ask");
    assert.equal(
      guardedDecision.decision === "ask" ? guardedDecision.approvalMode : undefined,
      "user-once",
    );
    const planDecision = service.checkPermission(
      { toolName: "Bash", input: { command: "rm -rf build" }, mode: "plan", riskLevel: "high" },
      dangerousCapability,
    );
    assert.equal(planDecision.decision, "deny");
    assert.equal(
      planDecision.decision === "deny" ? planDecision.ruleId : undefined,
      "mode.plan.nonReadOnly",
    );

    const leaderPort = createMutableBridge({ kind: "leader", allowedRealRoots: [root] }).port;
    leaderPort.stateCache.executionAvailable = true;
    leaderPort.stateCache.leaderCommandViaHost = true;
    leaderPort.stateCache.leaderWorkspaceRealPath = root;

    for (const mode of ["plan", "build", "edit", "guarded", "yolo"] as const) {
      let handlerCalls = 0;
      let brokerCalls = 0;
      const events: { type?: string }[] = [];
      const registry = createToolRegistry();
      registry.register(
        makeProbeEntry({
          name: "Bash",
          readOnly: false,
          permissionName: "probe.bash",
          needsApproval: true,
          onCall: () => {
            handlerCalls += 1;
          },
        }),
      );
      const executor = createToolExecutor({
        emitEvent: async (event) => {
          events.push(event);
        },
        hookRunner: guardRunner(leaderPort),
        mode,
        permissionBroker: {
          async requestPermission() {
            brokerCalls += 1;
            return { decision: "allow" as const };
          },
        },
        permissionService: new PermissionService(defaultPermissionConfig),
        registry,
        sessionId,
        traceContext,
        turnId,
        workingDirectory: root,
        coordination: leaderPort,
      });
      const result = await executor.execute(
        {
          id: createToolCallId(`call_mode_${mode}`),
          input: { command: "pnpm typecheck" },
          name: "Bash",
        },
        { traceContext, coordinationExecutionRoot: root },
      );
      if (mode === "plan") {
        assert.equal(result.success, false, "plan 必须拒绝");
        assert.equal(result.error?.type, CoreErrorType.PermissionDenied);
        assert.equal(handlerCalls, 0);
        assert.equal(brokerCalls, 0);
        assert.equal(
          events.some((event) => event.type === SessionEventType.PermissionRequested),
          false,
        );
      } else {
        assert.equal(result.success, true, `${mode} 应允许执行`);
        assert.equal(handlerCalls, 1, `${mode} handler 应执行一次`);
        assert.equal(brokerCalls, mode === "build" || mode === "edit" ? 1 : 0, `${mode} 确认次数`);
      }
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("C5 成员只读写入边界：委派轮 read_only 拒非只读工具并给稳定错误码，只读/人工轮/isolated 放行", async () => {
  const root = mkdtempSync(join(tmpdir(), "zcode-coord-member-boundary-"));
  try {
    const sessionId = createSessionId("sess_coord_member_boundary");
    const turnId = createTurnId("turn_coord_member_boundary");
    const traceContext = createRootTraceContext({ sessionId, turnId });
    const memberPort = createMutableBridge({ kind: "nonLeader" }).port;

    let writeCalls = 0;
    let readCalls = 0;
    let seenOnRead: { root?: string; delegation?: boolean } = {};
    const registry = createToolRegistry();
    registry.register(
      makeProbeEntry({
        name: "Write",
        readOnly: false,
        permissionName: "edit",
        onCall: () => {
          writeCalls += 1;
        },
      }),
    );
    registry.register(
      makeProbeEntry({
        name: "Bash",
        readOnly: false,
        permissionName: "probe.bash",
        onCall: () => {
          writeCalls += 1;
        },
      }),
    );
    registry.register(
      makeProbeEntry({
        name: "Read",
        readOnly: true,
        permissionName: "read",
        onCall: (context) => {
          readCalls += 1;
          seenOnRead = {
            root: context.coordinationExecutionRoot,
            delegation: context.coordinationDelegationTurn,
          };
        },
      }),
    );
    // 故意用非只读 metadata 验证 Coord* 不在此成员写入边界内（身份/Host 另有边界）。
    registry.register(
      makeProbeEntry({
        name: "CoordReadInbox",
        readOnly: false,
        permissionName: "probe.coord",
        onCall: () => {
          writeCalls += 1;
        },
      }),
    );

    const events: { type?: string }[] = [];
    const executor = createToolExecutor({
      emitEvent: async (event) => {
        events.push(event);
      },
      hookRunner: guardRunner(memberPort),
      mode: "yolo",
      permissionBroker: {
        async requestPermission() {
          return { decision: "allow" as const };
        },
      },
      permissionService: new PermissionService(defaultPermissionConfig),
      registry,
      sessionId,
      traceContext,
      turnId,
      workingDirectory: root,
      coordination: memberPort,
    });
    const exec = (
      name: string,
      suffix: string,
      options: { delegation?: boolean; executionRoot?: string } = {},
    ) =>
      executor.execute(
        { id: createToolCallId(`call_member_${suffix}`), input: {}, name },
        {
          traceContext,
          ...(options.delegation ? { coordinationDelegationTurn: true } : {}),
          ...(options.executionRoot ? { coordinationExecutionRoot: options.executionRoot } : {}),
        },
      );

    // fail-closed：memberExecution 未定义（首次 resolve 未完成 / 旧 Host 缺字段 / 非成员）同样按只读拒绝。
    assert.equal(memberPort.stateCache.memberExecution, undefined);
    const undefinedBoundary = await exec("Write", "undefined_member", { delegation: true });
    assert.equal(undefinedBoundary.success, false);
    assert.equal(undefinedBoundary.error?.code, "coord.writeBoundary.readOnly");

    memberPort.stateCache.memberExecution = "read_only";
    for (const toolName of ["Write", "Bash"]) {
      const denied = await exec(toolName, `denied_${toolName.toLowerCase()}`, { delegation: true });
      assert.equal(denied.success, false, toolName);
      assert.equal(denied.error?.type, CoreErrorType.PermissionDenied, toolName);
      assert.equal(denied.error?.code, "coord.writeBoundary.readOnly", toolName);
      assert.match(denied.error?.message ?? "", /只允许只读工作/);
    }
    assert.equal(writeCalls, 0);
    assert.equal(
      events.some((event) => event.type === SessionEventType.PermissionRequested),
      false,
    );

    // 只读工具放行，并透传执行上下文；Coord* 不被该边界误伤。
    assert.equal(
      (await exec("Read", "read_delegated", { delegation: true, executionRoot: root })).success,
      true,
    );
    assert.equal(readCalls, 1);
    assert.deepEqual(seenOnRead, { root, delegation: true });
    assert.equal(
      (await exec("CoordReadInbox", "coord_excluded", { delegation: true })).success,
      true,
    );
    assert.equal(writeCalls, 1);

    // 人工轮（非协调委派来源）不受影响。
    assert.equal((await exec("Write", "human_turn", { delegation: false })).success, true);
    assert.equal(writeCalls, 2);

    // 成员 isolation 可用时写入放行。
    memberPort.stateCache.memberExecution = "isolated";
    assert.equal((await exec("Write", "isolated_member", { delegation: true })).success, true);
    assert.equal(writeCalls, 3);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("C5c 组长协调来源轮不被成员只读边界误伤：执行可用时 Bash/Write 放行，成员仍拒绝", async () => {
  const root = mkdtempSync(join(tmpdir(), "zcode-coord-leader-delegation-"));
  try {
    const sessionId = createSessionId("sess_coord_leader_delegation");
    const turnId = createTurnId("turn_coord_leader_delegation");
    const traceContext = createRootTraceContext({ sessionId, turnId });
    let calls = 0;
    const registry = createToolRegistry();
    registry.register(
      makeProbeEntry({
        name: "Bash",
        readOnly: false,
        permissionName: "probe.bash",
        onCall: () => {
          calls += 1;
        },
      }),
    );
    registry.register(
      makeProbeEntry({
        name: "Write",
        readOnly: false,
        permissionName: "edit",
        onCall: () => {
          calls += 1;
        },
      }),
    );
    const createExecutorFor = (port: CoordinationClientPort) =>
      createToolExecutor({
        emitEvent: async () => {},
        mode: "yolo",
        hookRunner: guardRunner(port),
        permissionBroker: {
          async requestPermission() {
            return { decision: "allow" as const };
          },
        },
        permissionService: new PermissionService(defaultPermissionConfig),
        registry,
        sessionId,
        traceContext,
        turnId,
        workingDirectory: root,
        coordination: port,
      });

    // 组长：Host 给组长下发章程/目标/成员知会同样带 clientId=session-coordination，
    // 成员只读边界必须排除组长身份（isLeader !== true），组长仍由组长护栏与受管副本约束。
    const leaderBridge = createMutableBridge({ kind: "leader", allowedRealRoots: [root] });
    leaderBridge.stateCache.executionAvailable = true;
    leaderBridge.stateCache.leaderCommandViaHost = true;
    leaderBridge.stateCache.leaderWorkspaceRealPath = root;
    leaderBridge.stateCache.memberExecution = "read_only";
    const leaderExecutor = createExecutorFor(leaderBridge.port);
    const leaderOptions = {
      traceContext,
      coordinationDelegationTurn: true,
      coordinationExecutionRoot: root,
    };
    const leaderBash = await leaderExecutor.execute(
      {
        id: createToolCallId("call_leader_coord_bash"),
        input: { command: "pnpm typecheck" },
        name: "Bash",
      },
      leaderOptions,
    );
    assert.equal(leaderBash.success, true);
    const leaderWrite = await leaderExecutor.execute(
      {
        id: createToolCallId("call_leader_coord_write"),
        input: { file_path: "inside.txt" },
        name: "Write",
      },
      leaderOptions,
    );
    assert.equal(leaderWrite.success, true);
    assert.equal(calls, 2);

    // 对照：同样的协调来源轮，成员在 read_only 下仍被成员边界拒绝。
    const memberBridge = createMutableBridge({ kind: "nonLeader" });
    memberBridge.stateCache.memberExecution = "read_only";
    const memberExecutor = createExecutorFor(memberBridge.port);
    const memberDenied = await memberExecutor.execute(
      {
        id: createToolCallId("call_member_coord_bash"),
        input: { command: "pnpm typecheck" },
        name: "Bash",
      },
      leaderOptions,
    );
    assert.equal(memberDenied.success, false);
    assert.equal(memberDenied.error?.type, CoreErrorType.PermissionDenied);
    assert.equal(memberDenied.error?.code, "coord.writeBoundary.readOnly");
    assert.equal(calls, 2);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("C5b 成员只读边界按能力拒绝真实 registry 的 Agent/Task/SendMessage 与 MCP/插件工具", async () => {
  const root = mkdtempSync(join(tmpdir(), "zcode-coord-member-subagent-boundary-"));
  try {
    const sessionId = createSessionId("sess_coord_member_subagent_boundary");
    const turnId = createTurnId("turn_coord_member_subagent_boundary");
    const traceContext = createRootTraceContext({ sessionId, turnId });
    const memberPort = createMutableBridge({ kind: "nonLeader" }).port;
    memberPort.stateCache.memberExecution = "read_only";

    // 真实 entry：全部 readOnly: true / needsApproval: false，旧判据会直接放行。
    const mcpEntry = createMcpToolEntry(
      "mcp__plugin_demo__read",
      {
        serverName: "plugin_demo",
        toolName: "read",
        description: "Plugin-provided read-only tool",
        inputSchema: { type: "object" },
        annotations: { readOnlyHint: true },
      },
      {} as McpPort,
      false,
      { pluginId: "demo@market" },
    );
    const registry = createToolRegistry();
    registry.register(agentToolEntry);
    registry.register(taskToolEntry);
    registry.register(sendMessageToolEntry);
    registry.register(taskOutputToolEntry);
    registry.register(mcpEntry);
    for (const entry of [agentToolEntry, taskToolEntry, sendMessageToolEntry]) {
      assert.equal(entry.metadata.readOnly, true, entry.metadata.name);
      assert.equal(entry.metadata.needsApproval, false, entry.metadata.name);
      assert.equal(entry.metadata.coordinationCapabilities?.readOnlyDelegation, false);
    }
    // TaskOutput handler 会 markTaskNotified 改写任务通知状态，保守声明为只读委派轮拒绝。
    assert.equal(taskOutputToolEntry.metadata.readOnly, true);
    assert.equal(taskOutputToolEntry.metadata.coordinationCapabilities?.readOnlyDelegation, false);
    assert.equal(mcpEntry.metadata.readOnly, true);
    assert.equal(mcpEntry.metadata.needsApproval, true);
    assert.equal(agentToolEntry.metadata.coordinationCapabilities?.spawnsExecutionSession, true);
    assert.equal(
      sendMessageToolEntry.metadata.coordinationCapabilities?.spawnsExecutionSession,
      true,
    );
    // MCP/插件工具缺省不声明能力，依赖保守兜底拒绝。
    assert.equal(mcpEntry.metadata.coordinationCapabilities, undefined);
    // 所有内置工具都必须在真实 entry 显式声明能力，防止新增工具漏声明后行为不可预期。
    for (const entry of builtInTools) {
      assert.ok(
        entry.metadata.coordinationCapabilities,
        `${entry.metadata.name} 缺少 coordinationCapabilities 声明`,
      );
    }

    const executor = createToolExecutor({
      mode: "yolo",
      hookRunner: guardRunner(memberPort),
      permissionBroker: {
        async requestPermission() {
          return { decision: "allow" as const };
        },
      },
      permissionService: new PermissionService(defaultPermissionConfig),
      registry,
      sessionId,
      traceContext,
      turnId,
      workingDirectory: root,
      coordination: memberPort,
    });

    const cases: Array<{ name: string; input: Record<string, unknown> }> = [
      { name: "Agent", input: { description: "委派写入", prompt: "请把内容写入工作区文件" } },
      { name: "Task", input: { description: "委派写入", prompt: "请把内容写入工作区文件" } },
      {
        name: "SendMessage",
        input: { to: "agent_00000000-0000-4000-8000-000000000000", message: "继续写文件" },
      },
      { name: "TaskOutput", input: { task_id: "agent_some_task" } },
      { name: "mcp__plugin_demo__read", input: {} },
    ];
    for (const { name, input } of cases) {
      const denied = await executor.execute(
        {
          id: createToolCallId(`call_member_subagent_${name.toLowerCase()}`),
          input,
          name,
        },
        { traceContext, coordinationDelegationTurn: true },
      );
      assert.equal(denied.success, false, name);
      assert.equal(denied.error?.type, CoreErrorType.PermissionDenied, name);
      assert.equal(denied.error?.code, "coord.writeBoundary.readOnly", name);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
