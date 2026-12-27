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
import { evaluateLeaderToolPolicy } from "../src/tool/coordination/leader-policy.js";
import { createToolExecutor } from "../src/tool/executor.js";
import { createToolRegistry } from "../src/tool/registry.js";
import type { ToolEntry } from "../src/tool/types.js";

function makeInput(
  hookEventName: HookEventName,
  extra: Record<string, unknown> = {},
): HookInput {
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
      ? (async () => (await input.resolve!()) as CoordBridgeResolveOutput)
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
    assert.equal(evaluateLeaderToolPolicy("CoordSendMember", {}, roots, workspace).decision, "allow");
    assert.equal(evaluateLeaderToolPolicy("Bash", { command: "git status" }, roots, workspace).decision, "deny");
    assert.equal(evaluateLeaderToolPolicy("Edit", { file_path: join(workspace, "ok.txt") }, roots, workspace).decision, "deny");
    assert.equal(
      evaluateLeaderToolPolicy("Read", { file_path: join(workspace, "ok.txt") }, roots, workspace).decision,
      "allow",
    );
    assert.equal(
      evaluateLeaderToolPolicy("Read", { file_path: join(outside, "ok.txt") }, roots, workspace).decision,
      "deny",
    );
    assert.equal(
      evaluateLeaderToolPolicy("Read", { file_path: join(link, "ok.txt") }, roots, workspace).decision,
      "deny",
    );
    assert.equal(evaluateLeaderToolPolicy("Read", { file_path: secret }, roots, workspace).decision, "deny");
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
    [{ title: "组员完成", severity: "info", body: "done", occurrenceCount: 1, sessionId: "sess-m" }],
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
    const runner = guardRunner(createMutableBridge({ kind: "leader", allowedRealRoots: [root] }).port);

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

    assert.equal(COORD_TOOL_NAMES.size, 11);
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
    assert.equal(processHookOutput(HookEventName.PreToolUse, mutated).permissionBehavior, undefined);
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
    const toolCall = { id: createToolCallId("call_coord_bash"), input: { command: "git status" }, name: "Bash" };

    const makeExecutor = (port: CoordinationClientPort) =>
      createToolExecutor({
        emitEvent: async (event) => {
          events.push(event);
        },
        hookRunner: guardRunner(port),
        // 本仓 CollaborationMode 中「绕过权限」等价模式是 yolo，permissionBroker 也放行。
        mode: "yolo",
        permissionBroker: { async requestPermission() { return { decision: "allow" as const }; } },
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
    assert.equal(events.some((event) => event.type === SessionEventType.PermissionRequested), false);

    const allowed = await makeExecutor(
      createMutableBridge({ kind: "nonLeader" }).port,
    ).execute({ ...toolCall, id: createToolCallId("call_coord_bash_nonleader") }, { traceContext });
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
    ];
    const allowedCoordTools = [
      "CoordGetOverview",
      "CoordReadInbox",
      "CoordReadMember",
      "CoordAckRequest",
      "CoordEscalateHuman",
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
        (await workspaceRunner.run(preToolInput("Read", { file_path: join(workspace, alias) }, workspace)))
          .permissionBehavior,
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
            { pattern: "/root/.ssh/id_rsa provider_config.json ../../outside/.env", path: "ok.txt" },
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
      (await hostRootRunner.run(preToolInput("Read", { file_path: ".", }, outside)))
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
