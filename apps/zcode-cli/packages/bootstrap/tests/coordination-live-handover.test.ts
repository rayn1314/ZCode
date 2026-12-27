import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { HookEventName, type HookInput } from "@zcode/contracts";
import {
  coordinationProtocol,
  type CoordinationInboxCard,
  type CoordinationRpcParams,
} from "@zcode/shared";
import { createAppCoordinationBridge } from "../src/session-coordination/index.js";
import {
  createCoordinationLeaderGuardHooks,
  createCoordinationLeaderInboxHooks,
} from "../../core/src/hooks/session-coordination.js";
import { InMemoryHookRunner } from "../../core/src/hooks/runner.js";
import type { AgentRuntimeInternal } from "../../core/src/runtime/internal.js";
import { getTurnTools } from "../../core/src/runtime/methods/turn-tool-visibility.js";
import type { RegularTurnLoopState } from "../../core/src/runtime/methods/turn-loop-state.js";
import {
  COORD_TOOL_NAMES,
  COORD_ADVISORY_FORBIDDEN_TOOL_NAMES,
} from "../../core/src/tool/coordination/index.js";

const SESSION_S = "sess-S";
const OTHER_LEADER = "sess-other-leader";
const MEMBER_SESSION = "sess-member-1";
const GROUP_ID = "grp-live-handover";
const START_NOW = Date.UTC(2026, 11, 25, 12, 0, 0);

/** 不 sleep：只冲掉已排队的微任务（fake RPC 本身就是已 resolve 的 Promise）。 */
async function settle(): Promise<void> {
  for (let i = 0; i < 8; i += 1) await Promise.resolve();
}

/** Date.now 全程可控，finally 无条件还原，不污染同进程其它用例。 */
async function withFakeNow<T>(
  startMs: number,
  fn: (clock: { advance: (ms: number) => void }) => Promise<T>,
): Promise<T> {
  const realNow = Date.now;
  let now = startMs;
  Date.now = () => now;
  try {
    return await fn({
      advance: (ms) => {
        now += ms;
      },
    });
  } finally {
    Date.now = realNow;
  }
}

function inboxCard(inboxId: string): CoordinationInboxCard {
  const at = Date.now();
  return {
    inboxId,
    kind: "completion",
    severity: "info",
    title: "组员完成",
    body: "已修复并落盘",
    occurrenceCount: 1,
    status: "unread",
    createdAt: at,
    updatedAt: at,
  };
}

/**
 * 可控 Host DB + 协议级 fake requestClient：所有应答都按 coordinationProtocol
 * 的 method 匹配，并用 endpoint.params / endpoint.result 双向校验，绝不手写松形状桩。
 */
function createFakeHost(
  workspacePath: string,
  initial: { enabled: boolean; leaderSessionId: string | null; advisoryOnly?: boolean },
) {
  const db = {
    enabled: initial.enabled,
    groupId: GROUP_ID,
    leaderSessionId: initial.leaderSessionId,
    allowedRoots: [workspacePath],
    advisoryOnly: initial.advisoryOnly === true,
    inboxCards: [] as CoordinationInboxCard[],
    execution: undefined as Record<string, unknown> | undefined,
    memberExecution: undefined as "read_only" | "isolated" | undefined,
  };
  const counters = { resolveCalls: 0, drainCalls: 0, restoreCalls: 0, sendMemberCalls: 0 };
  const endpoints: Array<{
    method: string;
    params: { parse: (value: unknown) => unknown };
    result: { parse: (value: unknown) => unknown };
  }> = Object.values(coordinationProtocol);

  const requestClient = vi.fn(async (method: string, params: unknown, resultSchema: unknown) => {
    const endpoint = endpoints.find((entry) => entry.method === method);
    if (!endpoint) throw new Error(`unexpected coordination rpc method: ${method}`);
    if (resultSchema !== endpoint.result) throw new Error(`result schema mismatch for ${method}`);
    const parsed = endpoint.params.parse(params) as Omit<
      CoordinationRpcParams<"bridgeResolve">,
      "input"
    > & {
      input: Record<string, unknown>;
    };
    if (parsed.callerSessionId !== SESSION_S || !parsed.callId) {
      throw new Error(`unexpected coordination params for ${method}`);
    }

    const isLeader = db.enabled && db.leaderSessionId === SESSION_S;
    let raw: unknown;
    switch (method) {
      case coordinationProtocol.bridgeResolve.method: {
        counters.resolveCalls += 1;
        raw = {
          ok: true,
          result: {
            enabled: db.enabled,
            isLeader,
            ...(isLeader
              ? {
                  groupId: db.groupId,
                  allowedRoots: [...db.allowedRoots],
                  advisoryOnly: db.advisoryOnly,
                }
              : {}),
            ...(isLeader && db.execution ? { execution: db.execution } : {}),
            ...(db.memberExecution ? { memberExecution: db.memberExecution } : {}),
          },
        };
        break;
      }
      case coordinationProtocol.bridgeInboxDrain.method: {
        counters.drainCalls += 1;
        if (!isLeader) {
          raw = { ok: false, error: { code: "forbidden", message: "not leader" } };
          break;
        }
        const limit = Number(parsed.input.limit);
        const cards = db.inboxCards
          .filter((card) => card.status === "unread")
          .slice(0, limit)
          .map((card) => ({ ...card, status: "delivered" as const, deliveredAt: Date.now() }));
        const deliveredIds = new Set(cards.map((card) => card.inboxId));
        db.inboxCards = db.inboxCards.map((card) =>
          deliveredIds.has(card.inboxId) ? { ...card, status: "delivered" as const } : card,
        );
        raw = { ok: true, result: { groupId: db.groupId, cards, remainingUnread: 0 } };
        break;
      }
      case coordinationProtocol.bridgeInboxRestore.method: {
        counters.restoreCalls += 1;
        const ids = new Set(parsed.input.inboxIds as string[]);
        db.inboxCards = db.inboxCards.map((card) =>
          ids.has(card.inboxId) ? { ...card, status: "unread" as const } : card,
        );
        raw = { ok: true, result: { restored: ids.size } };
        break;
      }
      case coordinationProtocol.sendMember.method: {
        counters.sendMemberCalls += 1;
        if (!isLeader) {
          raw = { ok: false, error: { code: "forbidden", message: "not leader" } };
          break;
        }
        raw = { ok: true, result: { status: "sent" as const, commandId: "coord-send-live-1" } };
        break;
      }
      default:
        throw new Error(`unhandled coordination rpc method: ${method}`);
    }
    return endpoint.result.parse(raw);
  });

  const host = {
    db,
    counters,
    requestClient,
    reassignLeader(sessionId: string | null): void {
      db.leaderSessionId = sessionId;
    },
    setEnabled(enabled: boolean): void {
      db.enabled = enabled;
    },
    setAdvisoryOnly(advisoryOnly: boolean): void {
      db.advisoryOnly = advisoryOnly;
    },
    setExecution(execution: Record<string, unknown> | undefined): void {
      db.execution = execution;
    },
    setMemberExecution(memberExecution: "read_only" | "isolated" | undefined): void {
      db.memberExecution = memberExecution;
    },
    seedInbox(inboxId: string): void {
      db.inboxCards.push(inboxCard(inboxId));
    },
  };
  return host;
}

function makeHookInput(
  hookEventName: typeof HookEventName.UserPromptSubmit,
  cwd: string,
  extra: { prompt: string },
): HookInput;
function makeHookInput(
  hookEventName: typeof HookEventName.PreToolUse,
  cwd: string,
  extra: { toolName: string; toolInput: unknown; riskLevel: string; toolCallId: string },
): HookInput;
function makeHookInput(
  hookEventName: typeof HookEventName.UserPromptSubmit | typeof HookEventName.PreToolUse,
  cwd: string,
  extra: Record<string, unknown>,
): HookInput {
  return {
    cwd,
    hookEventName,
    mode: "build",
    sessionId: SESSION_S,
    timestamp: new Date(Date.now()).toISOString(),
    traceId: "trace_live_handover",
    ...extra,
  } as HookInput;
}

function createLiveHarness(
  workspacePath: string,
  initial: { enabled: boolean; leaderSessionId: string | null; advisoryOnly?: boolean },
) {
  const host = createFakeHost(workspacePath, initial);
  const port = createAppCoordinationBridge({
    requestClient: host.requestClient as never,
    sessionId: SESSION_S,
    workspacePath,
  });
  const resolveSpy = vi.spyOn(port.bridge, "resolve");

  // 只 compose getTurnTools 真正读取的形状：共享 stateCache 与静态工具注册表。
  const runtime = {
    coordinationLeaderStateCache: port.stateCache,
    getTools: () => [
      { name: "Bash" },
      { name: "Edit" },
      { name: "Read" },
      ...[...COORD_TOOL_NAMES].map((name) => ({ name })),
    ],
  } as unknown as AgentRuntimeInternal;
  const turnState = {
    pluginDiscoveryUi: true,
    turnTraceContext: { queryId: undefined },
  } as unknown as RegularTurnLoopState;
  const inboxRunner = new InMemoryHookRunner({ hooks: createCoordinationLeaderInboxHooks(port) });
  const guardRunner = new InMemoryHookRunner({ hooks: createCoordinationLeaderGuardHooks(port) });

  return {
    host,
    port,
    resolveSpy,
    runtime,
    turnTools: () => getTurnTools(runtime, turnState).map((tool) => tool.name),
    runUserPromptSubmit: () =>
      inboxRunner.run(
        makeHookInput(HookEventName.UserPromptSubmit, workspacePath, { prompt: "继续" }),
      ),
    runPreToolUse: (toolName: string, toolInput: unknown = {}) =>
      guardRunner.run(
        makeHookInput(HookEventName.PreToolUse, workspacePath, {
          toolName,
          toolInput,
          riskLevel: "low",
          toolCallId: "call_live_handover",
        }),
      ),
  };
}

function expectAllCoordToolsVisible(toolNames: string[]): void {
  expect(COORD_TOOL_NAMES.size).toBe(13);
  for (const name of COORD_TOOL_NAMES) expect(toolNames).toContain(name);
}

function expectNoCoordToolsVisible(toolNames: string[]): void {
  for (const name of COORD_TOOL_NAMES) expect(toolNames).not.toContain(name);
}

function expectAdvisoryCoordToolsVisible(toolNames: string[]): void {
  for (const name of COORD_TOOL_NAMES) {
    if (COORD_ADVISORY_FORBIDDEN_TOOL_NAMES.has(name)) expect(toolNames).not.toContain(name);
    else expect(toolNames).toContain(name);
  }
}

describe("P1 已常驻 runtime 换班（无 runtime / app-server 重启）", () => {
  it("1. 普通会话 S 初始非 leader：bridgeResolve 成功返回 isLeader:false 后 Bash/Edit 放行、getTurnTools 不含 Coord*", async () => {
    const workspace = mkdtempSync(join(tmpdir(), "zcode-coord-live-"));
    try {
      const realWorkspace = realpathSync(workspace);
      await withFakeNow(START_NOW, async () => {
        const h = createLiveHarness(realWorkspace, {
          enabled: true,
          leaderSessionId: OTHER_LEADER,
        });
        const state = await h.port.bridge.resolve(false);
        await settle();

        expect(state).toEqual({ enabled: true, isLeader: false });
        expect(h.port.stateCache.isLeader).toBe(false);
        expect(h.port.bridge.leaderMemory.kind).toBe("nonLeader");
        expect(h.host.counters.resolveCalls).toBe(1);

        const tools = h.turnTools();
        expect(tools).toContain("Bash");
        expect(tools).toContain("Edit");
        expectNoCoordToolsVisible(tools);

        expect(
          (await h.runPreToolUse("Bash", { command: "git status" })).permissionBehavior,
        ).toBeUndefined();
        expect(
          (await h.runPreToolUse("Edit", { file_path: join(realWorkspace, "a.txt") }))
            .permissionBehavior,
        ).toBeUndefined();
        expect(h.resolveSpy).toHaveBeenCalledWith(false);
        expect(h.host.counters.drainCalls).toBe(0);
      });
    } finally {
      rmSync(workspace, { recursive: true, force: true });
    }
  });

  it("2. reassignLeader 指向 S：UserPromptSubmit 强制刷新后当轮 13 个 Coord* 可见、Bash/Edit 被拒、CoordSendMember 可用", async () => {
    const workspace = mkdtempSync(join(tmpdir(), "zcode-coord-live-"));
    try {
      const realWorkspace = realpathSync(workspace);
      await withFakeNow(START_NOW, async () => {
        const h = createLiveHarness(realWorkspace, {
          enabled: true,
          leaderSessionId: OTHER_LEADER,
        });
        expect((await h.port.bridge.resolve(false)).isLeader).toBe(false);
        expect(h.host.counters.resolveCalls).toBe(1);

        // 2s 缓存尚未过期时换班；只有 UserPromptSubmit 的 forceRefresh 能当场查到新身份。
        h.host.reassignLeader(SESSION_S);
        await h.runUserPromptSubmit();
        await settle();

        expect(h.resolveSpy).toHaveBeenCalledWith(true);
        expect(h.host.counters.resolveCalls).toBe(2);
        expect(h.port.stateCache.isLeader).toBe(true);
        expect(h.port.stateCache.allowedRealRoots).toEqual([realWorkspace]);
        expect(h.port.bridge.leaderMemory.kind).toBe("leader");
        expect(h.runtime.coordinationLeaderStateCache).toBe(h.port.stateCache);

        expectAllCoordToolsVisible(h.turnTools());
        expect((await h.runPreToolUse("Bash", { command: "git status" })).permissionBehavior).toBe(
          "deny",
        );
        expect(
          (await h.runPreToolUse("Edit", { file_path: join(realWorkspace, "a.txt") }))
            .permissionBehavior,
        ).toBe("deny");

        // CoordSendMember 在护栏放行且控制面真实可用：没有重启 runtime，也没有重启 app-server。
        expect(
          (
            await h.runPreToolUse("CoordSendMember", {
              rationale: "要求组员回报进度",
              sessionId: MEMBER_SESSION,
              content: "请回报当前进度",
            })
          ).permissionBehavior,
        ).toBeUndefined();
        const trusted = { ...h.port.context(), toolCallId: "call_send_live" };
        const sent = await h.port.control.sendMember(trusted, {
          rationale: "要求组员回报进度",
          sessionId: MEMBER_SESSION,
          content: "请回报当前进度",
        });
        expect(sent).toEqual({ status: "sent", commandId: "coord-send-live-1" });
        expect(h.host.counters.sendMemberCalls).toBe(1);
      });
    } finally {
      rmSync(workspace, { recursive: true, force: true });
    }
  });

  it("3. reassignLeader 换走：UserPromptSubmit 强制刷新后 Bash/Edit 恢复、Coord* 消失", async () => {
    const workspace = mkdtempSync(join(tmpdir(), "zcode-coord-live-"));
    try {
      const realWorkspace = realpathSync(workspace);
      await withFakeNow(START_NOW, async () => {
        const h = createLiveHarness(realWorkspace, {
          enabled: true,
          leaderSessionId: OTHER_LEADER,
        });
        h.host.reassignLeader(SESSION_S);
        await h.runUserPromptSubmit();
        expect(h.port.stateCache.isLeader).toBe(true);
        expectAllCoordToolsVisible(h.turnTools());

        // 仍在 2s 缓存窗口内换走组长，必须靠 forceRefresh 立即生效。
        h.host.reassignLeader(OTHER_LEADER);
        await h.runUserPromptSubmit();
        await settle();

        expect(h.resolveSpy).toHaveBeenLastCalledWith(true);
        expect((await h.port.bridge.resolve(false)).isLeader).toBe(false);
        expect(h.port.stateCache.isLeader).toBe(false);
        expect(h.port.bridge.leaderMemory.kind).toBe("nonLeader");
        expectNoCoordToolsVisible(h.turnTools());
        expect(
          (await h.runPreToolUse("Bash", { command: "git status" })).permissionBehavior,
        ).toBeUndefined();
        expect(
          (await h.runPreToolUse("Edit", { file_path: join(realWorkspace, "a.txt") }))
            .permissionBehavior,
        ).toBeUndefined();
      });
    } finally {
      rmSync(workspace, { recursive: true, force: true });
    }
  });

  it("4. 关组 enabled=0：UserPromptSubmit 强制刷新后恢复且不 drain inbox", async () => {
    const workspace = mkdtempSync(join(tmpdir(), "zcode-coord-live-"));
    try {
      const realWorkspace = realpathSync(workspace);
      await withFakeNow(START_NOW, async () => {
        const h = createLiveHarness(realWorkspace, { enabled: true, leaderSessionId: SESSION_S });
        h.host.seedInbox("inbox_before_disable");
        const before = await h.runUserPromptSubmit();
        expect(h.host.counters.drainCalls).toBe(1);
        expect(before.additionalContexts.join("\n")).toContain("<coordination-inbox>");
        expect((await h.runPreToolUse("Bash", { command: "git status" })).permissionBehavior).toBe(
          "deny",
        );

        h.host.seedInbox("inbox_after_disable");
        const drainCallsBeforeDisable = h.host.counters.drainCalls;
        h.host.setEnabled(false);
        await h.runUserPromptSubmit();
        await settle();

        expect(h.resolveSpy).toHaveBeenLastCalledWith(true);
        expect(h.port.stateCache.isLeader).toBe(false);
        expect(h.port.stateCache.allowedRealRoots).toEqual([]);
        expect(h.port.bridge.leaderMemory.kind).toBe("nonLeader");
        expectNoCoordToolsVisible(h.turnTools());
        expect(
          (await h.runPreToolUse("Bash", { command: "git status" })).permissionBehavior,
        ).toBeUndefined();
        expect(
          (await h.runPreToolUse("Edit", { file_path: join(realWorkspace, "a.txt") }))
            .permissionBehavior,
        ).toBeUndefined();
        expect(h.host.counters.drainCalls).toBe(drainCallsBeforeDisable);
        expect(
          h.host.db.inboxCards.find((card) => card.inboxId === "inbox_after_disable")?.status,
        ).toBe("unread");
      });
    } finally {
      rmSync(workspace, { recursive: true, force: true });
    }
  });

  it("5. 非 UserPromptSubmit 路径：时钟推进 2.1s 使微缓存过期，下一次 PreToolUse 查新状态同样切换", async () => {
    const workspace = mkdtempSync(join(tmpdir(), "zcode-coord-live-"));
    try {
      const realWorkspace = realpathSync(workspace);
      await withFakeNow(START_NOW, async ({ advance }) => {
        const h = createLiveHarness(realWorkspace, {
          enabled: true,
          leaderSessionId: OTHER_LEADER,
        });
        expect((await h.port.bridge.resolve(false)).isLeader).toBe(false);

        h.host.reassignLeader(SESSION_S);
        // 缓存仍有效（<2s）：PreToolUse 尚未查新状态，仍是普通会话。
        expect(
          (await h.runPreToolUse("Bash", { command: "git status" })).permissionBehavior,
        ).toBeUndefined();
        expectNoCoordToolsVisible(h.turnTools());

        advance(2_100);
        expect((await h.runPreToolUse("Bash", { command: "git status" })).permissionBehavior).toBe(
          "deny",
        );
        expect(
          (await h.runPreToolUse("Edit", { file_path: join(realWorkspace, "a.txt") }))
            .permissionBehavior,
        ).toBe("deny");
        expectAllCoordToolsVisible(h.turnTools());
        expect(h.port.bridge.leaderMemory.kind).toBe("leader");
        expect(h.resolveSpy.mock.calls.every(([force]) => force === false)).toBe(true);
        expect(h.host.counters.drainCalls).toBe(0);

        h.host.reassignLeader(OTHER_LEADER);
        advance(2_100);
        expect(
          (await h.runPreToolUse("Bash", { command: "git status" })).permissionBehavior,
        ).toBeUndefined();
        expect(
          (await h.runPreToolUse("Edit", { file_path: join(realWorkspace, "a.txt") }))
            .permissionBehavior,
        ).toBeUndefined();
        expectNoCoordToolsVisible(h.turnTools());
        expect(h.port.bridge.leaderMemory.kind).toBe("nonLeader");
        expect(h.resolveSpy.mock.calls.every(([force]) => force === false)).toBe(true);
      });
    } finally {
      rmSync(workspace, { recursive: true, force: true });
    }
  });

  it("6. coordinationEnabled=false 时创建的已存活 runtime，开总开关并指定 S 为组长后 UserPromptSubmit 即切换（无 spawn env 门控残留）", async () => {
    const workspace = mkdtempSync(join(tmpdir(), "zcode-coord-live-"));
    try {
      const realWorkspace = realpathSync(workspace);
      await withFakeNow(START_NOW, async () => {
        const coordEnvBefore = Object.entries(process.env).filter(([key]) => key.includes("COORD"));
        const h = createLiveHarness(realWorkspace, { enabled: false, leaderSessionId: null });
        expect(await h.port.bridge.resolve(false)).toEqual({ enabled: false, isLeader: false });
        expectNoCoordToolsVisible(h.turnTools());
        expect(
          (await h.runPreToolUse("Bash", { command: "git status" })).permissionBehavior,
        ).toBeUndefined();

        h.host.setEnabled(true);
        h.host.reassignLeader(SESSION_S);
        await h.runUserPromptSubmit();
        await settle();

        expect(Object.entries(process.env).filter(([key]) => key.includes("COORD"))).toEqual(
          coordEnvBefore,
        );
        expect(h.resolveSpy).toHaveBeenCalledWith(true);
        expect(h.port.stateCache.isLeader).toBe(true);
        expect(h.port.bridge.leaderMemory.kind).toBe("leader");
        expectAllCoordToolsVisible(h.turnTools());
        expect((await h.runPreToolUse("Bash", { command: "git status" })).permissionBehavior).toBe(
          "deny",
        );
        expect(
          (await h.runPreToolUse("Edit", { file_path: join(realWorkspace, "a.txt") }))
            .permissionBehavior,
        ).toBe("deny");
      });
    } finally {
      rmSync(workspace, { recursive: true, force: true });
    }
  });

  it("7. advisory 组：隐藏三个写工具、护栏拒绝写工具、只读/回执/升级人类放行，模式提示不重复，切回 delegated 恢复", async () => {
    const workspace = mkdtempSync(join(tmpdir(), "zcode-coord-live-"));
    try {
      const realWorkspace = realpathSync(workspace);
      await withFakeNow(START_NOW, async () => {
        const h = createLiveHarness(realWorkspace, {
          enabled: true,
          leaderSessionId: SESSION_S,
          advisoryOnly: true,
        });
        const firstPrompt = await h.runUserPromptSubmit();
        await settle();

        expect(h.port.stateCache.isLeader).toBe(true);
        expect(h.port.stateCache.advisoryOnly).toBe(true);
        expect(h.port.bridge.leaderMemory.kind).toBe("leader");
        expect(firstPrompt.additionalContexts.join("\n")).toContain("仅提供建议");

        // 同一组再次自然活动：模式提示不重复堆叠。
        const secondPrompt = await h.runUserPromptSubmit();
        await settle();
        expect(secondPrompt.additionalContexts.join("\n")).not.toContain("仅提供建议");

        expectAdvisoryCoordToolsVisible(h.turnTools());
        for (const toolName of COORD_ADVISORY_FORBIDDEN_TOOL_NAMES) {
          const denied = await h.runPreToolUse(toolName, {});
          expect(denied.permissionBehavior, toolName).toBe("deny");
          expect(denied.hookPermissionDecisionReason ?? "").toContain("仅提供建议");
        }
        for (const toolName of [
          "CoordGetOverview",
          "CoordReadInbox",
          "CoordReadMember",
          "CoordAckRequest",
          "CoordEscalateHuman",
        ]) {
          expect(
            (await h.runPreToolUse(toolName, {})).permissionBehavior,
            toolName,
          ).toBeUndefined();
        }

        // 切回 delegated：写工具重新可见并放行。
        h.host.setAdvisoryOnly(false);
        await h.runUserPromptSubmit();
        await settle();
        expect(h.port.stateCache.advisoryOnly).toBe(false);
        expectAllCoordToolsVisible(h.turnTools());
        expect((await h.runPreToolUse("CoordSendMember", {})).permissionBehavior).toBeUndefined();

        // 再次进入 advisory：重新提示并恢复护栏拦截。
        h.host.setAdvisoryOnly(true);
        const reEntered = await h.runUserPromptSubmit();
        await settle();
        expect(h.port.stateCache.advisoryOnly).toBe(true);
        expect(reEntered.additionalContexts.join("\n")).toContain("仅提供建议");
        expect((await h.runPreToolUse("CoordSendMember", {})).permissionBehavior).toBe("deny");
      });
    } finally {
      rmSync(workspace, { recursive: true, force: true });
    }
  });

  it("8. advisory 组长被换走或关组：stateCache.advisoryOnly 复位，Coord* 全部隐藏", async () => {
    const workspace = mkdtempSync(join(tmpdir(), "zcode-coord-live-"));
    try {
      const realWorkspace = realpathSync(workspace);
      await withFakeNow(START_NOW, async () => {
        const h = createLiveHarness(realWorkspace, {
          enabled: true,
          leaderSessionId: SESSION_S,
          advisoryOnly: true,
        });
        await h.runUserPromptSubmit();
        await settle();
        expect(h.port.stateCache.advisoryOnly).toBe(true);

        // 换走组长：非 leader 不残留旧 advisory 模式。
        h.host.reassignLeader(OTHER_LEADER);
        await h.runUserPromptSubmit();
        await settle();
        expect(h.port.stateCache.isLeader).toBe(false);
        expect(h.port.stateCache.advisoryOnly).toBe(false);
        expectNoCoordToolsVisible(h.turnTools());

        // 重新指定为组长且 advisory 仍为 true，再关组：同样复位。
        h.host.reassignLeader(SESSION_S);
        await h.runUserPromptSubmit();
        await settle();
        expect(h.port.stateCache.advisoryOnly).toBe(true);
        h.host.setEnabled(false);
        await h.runUserPromptSubmit();
        await settle();
        expect(h.port.stateCache.isLeader).toBe(false);
        expect(h.port.stateCache.advisoryOnly).toBe(false);
        expectNoCoordToolsVisible(h.turnTools());
      });
    } finally {
      rmSync(workspace, { recursive: true, force: true });
    }
  });

  it("9. C 阶段执行能力：resolve 下发 execution 后组长 Bash 与受管副本内写入放行、越界被拒，清除后回退拒绝并隐藏", async () => {
    const workspace = mkdtempSync(join(tmpdir(), "zcode-coord-live-"));
    const copyDir = mkdtempSync(join(tmpdir(), "zcode-coord-copy-"));
    try {
      const realWorkspace = realpathSync(workspace);
      const realCopy = realpathSync(copyDir);
      writeFileSync(join(realCopy, "in-copy.txt"), "hello");
      await withFakeNow(START_NOW, async () => {
        const h = createLiveHarness(realWorkspace, { enabled: true, leaderSessionId: SESSION_S });
        h.host.setExecution({
          available: true,
          isolationKind: "bwrap",
          leaderWorkspacePath: realCopy,
          checkConfigReady: true,
          workOrderAvailable: true,
        });
        await h.runUserPromptSubmit();
        await settle();

        expect(h.port.stateCache.executionAvailable).toBe(true);
        expect(h.port.stateCache.isolationKind).toBe("bwrap");
        expect(h.port.stateCache.leaderWorkspacePath).toBe(realCopy);
        expect(h.port.stateCache.leaderWorkspaceRealPath).toBe(realCopy);
        expect(h.port.stateCache.checkConfigReady).toBe(true);
        expect(h.port.stateCache.workOrderAvailable).toBe(true);
        expect(h.port.bridge.leaderMemory.leaderWorkspaceRealPath).toBe(realCopy);

        const tools = h.turnTools();
        expect(tools).toContain("Bash");
        expect(tools).toContain("Edit");
        expectAllCoordToolsVisible(tools);
        expect(
          (await h.runPreToolUse("Bash", { command: "pnpm typecheck" })).permissionBehavior,
        ).toBeUndefined();
        expect(
          (await h.runPreToolUse("Edit", { file_path: "src/app.ts" })).permissionBehavior,
        ).toBeUndefined();
        expect(
          (await h.runPreToolUse("Write", { file_path: join(realCopy, "src/new.ts") }))
            .permissionBehavior,
        ).toBeUndefined();
        expect(
          (await h.runPreToolUse("Write", { file_path: "../outside.ts" })).permissionBehavior,
        ).toBe("deny");
        expect((await h.runPreToolUse("Write", { file_path: ".env" })).permissionBehavior).toBe(
          "deny",
        );
        expect(
          (await h.runPreToolUse("Read", { file_path: join(realCopy, "in-copy.txt") }))
            .permissionBehavior,
        ).toBeUndefined();

        // 清除执行能力后：状态复位、执行工具隐藏、Bash/写工具回到拒绝，受管副本不再并入只读根。
        h.host.setExecution(undefined);
        await h.runUserPromptSubmit();
        await settle();
        expect(h.port.stateCache.executionAvailable).toBe(false);
        expect(h.port.stateCache.leaderWorkspacePath).toBeUndefined();
        expect(h.port.stateCache.leaderWorkspaceRealPath).toBeUndefined();
        expect(h.port.stateCache.checkConfigReady).toBe(false);
        expect(h.port.stateCache.workOrderAvailable).toBe(false);
        expect(h.port.bridge.leaderMemory.leaderWorkspaceRealPath).toBeUndefined();
        const afterTools = h.turnTools();
        for (const name of ["Bash", "Write", "Edit", "ApplyPatch"]) {
          expect(afterTools).not.toContain(name);
        }
        expect(
          (await h.runPreToolUse("Bash", { command: "pnpm typecheck" })).permissionBehavior,
        ).toBe("deny");
        expect(
          (await h.runPreToolUse("Write", { file_path: "src/new.ts" })).permissionBehavior,
        ).toBe("deny");
        expect(
          (await h.runPreToolUse("Read", { file_path: join(realCopy, "in-copy.txt") }))
            .permissionBehavior,
        ).toBe("deny");
      });
    } finally {
      rmSync(workspace, { recursive: true, force: true });
      rmSync(copyDir, { recursive: true, force: true });
    }
  });
});
