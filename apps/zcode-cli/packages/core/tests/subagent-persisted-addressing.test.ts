import { describe, expect, it, vi } from "vitest";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  SESSION_ENTRY_SUBAGENT_LAUNCH_SPEC,
  SESSION_ENTRY_SUBAGENT_LIFECYCLE,
  SessionEventType,
  createSessionEvent,
  createSessionId,
  createToolCallId,
  createTraceId,
  createTurnId,
  type Logger,
  type SessionEntryInfo,
  type SessionId,
  type SessionInfo,
  type SessionStorePort,
} from "@zcode/contracts";
import {
  buildSubagentLifecycleEntry,
  readLifecycleData,
  readPersistedSubagentTask,
  subagentLifecycleEntryId,
} from "../src/runtime/methods/subagent-lifecycle-persistence.js";
import { subagentLaunchSpecEntryId } from "../src/subagent/launch-spec.js";
import { createExploreSubagentPort } from "../src/subagent/runner.js";

const sessionId = createSessionId("persisted-task-reader");

function lifecycleRow(agentId: string, payload: Record<string, unknown>): SessionEntryInfo {
  return buildSubagentLifecycleEntry({
    event: createSessionEvent(SessionEventType.SubagentSpawned, sessionId, {
      agentId,
      childSessionId: `subagent_${agentId}`,
      agentType: "explore",
      description: "Persisted work",
      background: true,
      ...payload,
    }),
  });
}

function storeWith(rows: readonly SessionEntryInfo[]): SessionStorePort {
  return {
    sessionEntry: async ({ id }: { id: string }) => rows.find((row) => row.id === id) ?? null,
    sessionEntries: async () => [...rows],
    getSession: async () => null,
  } as unknown as SessionStorePort;
}

function childSession(overrides: Partial<SessionInfo> = {}): SessionInfo {
  return {
    id: createSessionId("subagent_agent_orphan"),
    projectID: "project" as SessionInfo["projectID"],
    parentID: sessionId,
    taskType: "subagent_child",
    slug: "orphan",
    directory: "/workspace",
    title: "Orphan child title",
    version: "test",
    time: { created: 123, updated: 456 },
    ...overrides,
  };
}

function launchSpecRow(
  childSessionId: SessionId,
  overrides: Record<string, unknown> = {},
): SessionEntryInfo {
  return {
    id: subagentLaunchSpecEntryId(childSessionId),
    sessionID: childSessionId,
    type: SESSION_ENTRY_SUBAGENT_LAUNCH_SPEC,
    time: { created: 123, updated: 123 },
    data: {
      agentType: "Explore",
      agentName: "zcode-Explore",
      agentId: "agent_orphan",
      description: "Launch spec description",
      profileName: "Explore",
      profileSource: "built-in",
      toolset: "explore",
      toolAllowlist: ["Read", "Grep"],
      background: true,
      ...overrides,
    },
  };
}

// spec `subagent-session-messaging.md` D9：`agent_*` 跨进程持久可寻址，句柄来源是 lifecycle entry。
describe("readPersistedSubagentTask（spec D9）", () => {
  it("把 lifecycle entry 重建为终态快照，并保留句柄与子会话", async () => {
    const snapshot = await readPersistedSubagentTask(
      storeWith([
        lifecycleRow("agent_reader", {
          parentToolCallId: "tool_agent_reader",
          status: "completed",
        }),
      ]),
      sessionId,
      "agent_reader",
    );

    expect(snapshot).toMatchObject({
      agentId: "agent_reader",
      childSessionId: "subagent_agent_reader",
      parentToolCallId: "tool_agent_reader",
      status: "completed",
      isBackgrounded: true,
      type: "local_agent",
      // 上一条命里已宣告过终态：重建不得再触发一遍通知。
      notified: true,
    });
  });

  it("spawn-only 的陈旧 entry 归一为 lost（不是 running）", async () => {
    const snapshot = await readPersistedSubagentTask(
      storeWith([lifecycleRow("agent_stale", { status: "running" })]),
      sessionId,
      "agent_stale",
    );

    expect(snapshot?.status).toBe("lost");
  });

  it("entry 不存在时返回 undefined，让调用方维持原失败文案", async () => {
    await expect(
      readPersistedSubagentTask(storeWith([]), sessionId, "agent_missing"),
    ).resolves.toBeUndefined();
  });

  it("entry 缺失时按确定性 child session 与 launch spec 重建 lost 快照", async () => {
    const child = childSession();
    const requested: SessionId[] = [];
    const spec = launchSpecRow(child.id);
    const store = {
      sessionEntry: async ({ id }: { id: string }) => (id === spec.id ? spec : null),
      getSession: async (id: SessionId) => {
        requested.push(id);
        return id === child.id ? child : null;
      },
    } as unknown as SessionStorePort;

    const snapshot = await readPersistedSubagentTask(store, sessionId, "agent_orphan");

    expect(requested).toEqual([createSessionId("subagent_agent_orphan")]);
    expect(snapshot).toMatchObject({
      agentId: "agent_orphan",
      childSessionId: child.id,
      agentType: "Explore",
      description: "Launch spec description",
      isBackgrounded: true,
      status: "lost",
      startedAt: new Date(123),
      notified: true,
      type: "local_agent",
    });
  });

  it("孤儿 launch spec 缺失、损坏或 agentId 不匹配时失败关闭", async () => {
    const child = childSession();
    const storeFor = (spec: SessionEntryInfo | undefined) =>
      ({
        sessionEntry: async ({ id }: { id: string }) => (spec?.id === id ? spec : null),
        getSession: async () => child,
      }) as unknown as SessionStorePort;

    await expect(
      readPersistedSubagentTask(storeFor(undefined), sessionId, "agent_orphan"),
    ).resolves.toBeUndefined();
    await expect(
      readPersistedSubagentTask(
        storeFor({ ...launchSpecRow(child.id), data: { agentType: "Explore" } }),
        sessionId,
        "agent_orphan",
      ),
    ).resolves.toBeUndefined();
    await expect(
      readPersistedSubagentTask(
        storeFor(launchSpecRow(child.id, { agentId: "agent_other" })),
        sessionId,
        "agent_orphan",
      ),
    ).resolves.toBeUndefined();
  });

  it("孤儿快照的真实 agentType 可直接用于 SendMessage 续跑", async () => {
    const child = childSession();
    const spec = launchSpecRow(child.id);
    const store = {
      sessionEntry: async ({ id }: { id: string }) => (id === spec.id ? spec : null),
      getSession: async () => child,
    } as unknown as SessionStorePort;
    const snapshot = await readPersistedSubagentTask(store, sessionId, "agent_orphan");
    const port = createExploreSubagentPort({
      createAgentId: () => "agent_orphan",
      emitParentEvent: async () => {},
      findPersistedSubagentTask: async () => snapshot,
      runExploreAgent: async (request) => {
        await request.onSessionReady?.();
        return { events: [], response: "Resumed orphan.", traceId: "trace_resumed" };
      },
    });
    const turnId = createTurnId("turn_orphan_resume");
    const result = await port.sendMessage!({
      message: "Continue from the persisted history.",
      parentToolCallId: createToolCallId("call_orphan_resume"),
      sessionId,
      summary: "continue orphan work",
      to: "agent_orphan",
      trace: { traceId: createTraceId(), sessionId, turnId },
      turnId,
      workingDirectory: "/workspace",
      workspaceRoot: "/workspace",
    });
    await port.waitForTask?.("agent_orphan");
    await port.close?.();

    expect(result).toMatchObject({ status: "success", delivery: "resumed_background" });
    expect(result.error ?? "").not.toContain("profile unavailable");
  });

  it("孤儿 session 的父会话或任务类型不匹配时拒绝跨会话寻址", async () => {
    const child = childSession();
    const storeFor = (value: SessionInfo) =>
      ({
        sessionEntry: async () => null,
        getSession: async () => value,
      }) as unknown as SessionStorePort;

    await expect(
      readPersistedSubagentTask(
        storeFor({ ...child, parentID: createSessionId("another-parent") }),
        sessionId,
        "agent_orphan",
      ),
    ).resolves.toBeUndefined();
    await expect(
      readPersistedSubagentTask(
        storeFor({ ...child, taskType: "interactive" }),
        sessionId,
        "agent_orphan",
      ),
    ).resolves.toBeUndefined();
  });

  it("孤儿 session 读取失败只 warn 并返回 undefined", async () => {
    const warn = vi.fn();
    const store = {
      sessionEntry: async () => null,
      getSession: async () => {
        throw new Error("database is locked");
      },
    } as unknown as SessionStorePort;

    await expect(
      readPersistedSubagentTask(store, sessionId, "agent_orphan", {
        logger: { warn } as unknown as Logger,
      }),
    ).resolves.toBeUndefined();
    expect(warn).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({
        event: "subagent.persisted_task.read_failed",
        agentId: "agent_orphan",
      }),
    );
  });

  it("旧宿主未实现单行读时回退到 sessionEntries", async () => {
    const rows = [lifecycleRow("agent_fallback", { status: "failed" })];
    const store = {
      sessionEntries: async () => rows,
    } as unknown as SessionStorePort;

    await expect(
      readPersistedSubagentTask(store, sessionId, "agent_fallback"),
    ).resolves.toMatchObject({ agentId: "agent_fallback", status: "failed" });
  });

  it("读存储抛错只降级，不断言 agent 不存在", async () => {
    const store = {
      sessionEntry: async () => {
        throw new Error("database is locked");
      },
    } as unknown as SessionStorePort;

    await expect(
      readPersistedSubagentTask(store, sessionId, "agent_broken"),
    ).resolves.toBeUndefined();
  });

  // TaskOutput 重启后要读上一命的产物：entry 不存路径，按 runner 建目录的同一公式推出来。
  it("按输出根推导 outputFile（与 runner 的建目录公式一致）", async () => {
    const store = storeWith([lifecycleRow("agent_output", { status: "completed" })]);

    const snapshot = await readPersistedSubagentTask(store, sessionId, "agent_output", {
      outputRootDir: "/data/cli/exec",
    });

    expect(snapshot?.outputFile).toBe(
      join("/data/cli/exec", sessionId, "agent_output", "output.txt"),
    );
  });

  it("没给输出根时与 runner 一样回落到 <tmp>/zcode-agents", async () => {
    const store = storeWith([lifecycleRow("agent_output_default", { status: "completed" })]);

    const snapshot = await readPersistedSubagentTask(store, sessionId, "agent_output_default");

    expect(snapshot?.outputFile).toBe(
      join(tmpdir(), "zcode-agents", sessionId, "agent_output_default", "output.txt"),
    );
  });
});

describe("生命周期终态行身份与执行隔离", () => {
  function lifecycleEvent(input: {
    type: typeof SessionEventType.SubagentSpawned | typeof SessionEventType.SubagentStopped;
    payload: Record<string, unknown>;
  }): Parameters<typeof buildSubagentLifecycleEntry>[0]["event"] {
    return createSessionEvent(input.type, sessionId, input.payload);
  }

  it("首次 spawn 与 resume spawn 保留 initial 键，latest 键随续跑更新", () => {
    const spawnRow = buildSubagentLifecycleEntry({
      event: lifecycleEvent({
        type: SessionEventType.SubagentSpawned,
        payload: {
          agentId: "agent_1",
          childSessionId: "sess_subagent_1",
          agentType: "explore",
          parentToolCallId: "tool_agent_1",
          executionId: "execution_1",
        },
      }),
    });
    expect(readLifecycleData(spawnRow)).toMatchObject({
      parentToolCallId: "tool_agent_1",
      initialParentToolCallId: "tool_agent_1",
      executionId: "execution_1",
    });

    const stopRow = buildSubagentLifecycleEntry({
      event: lifecycleEvent({
        type: SessionEventType.SubagentStopped,
        payload: { agentId: "agent_1", status: "completed", executionId: "execution_1" },
      }),
      existing: spawnRow,
    });
    expect(readLifecycleData(stopRow)?.parentToolCallId).toBe("tool_agent_1");

    const resumeRow = buildSubagentLifecycleEntry({
      event: lifecycleEvent({
        type: SessionEventType.SubagentSpawned,
        payload: {
          agentId: "agent_1",
          childSessionId: "sess_subagent_1",
          agentType: "explore",
          parentToolCallId: "tool_agent_resume",
          executionId: "execution_2",
        },
      }),
      existing: stopRow,
    });
    expect(readLifecycleData(resumeRow)).toMatchObject({
      parentToolCallId: "tool_agent_resume",
      initialParentToolCallId: "tool_agent_1",
      executionId: "execution_2",
    });
  });

  it("旧 entry 的 initial 键回退到当时的 parentToolCallId", () => {
    const legacyRow: SessionEntryInfo = {
      id: subagentLifecycleEntryId("agent_legacy"),
      sessionID: sessionId,
      type: SESSION_ENTRY_SUBAGENT_LIFECYCLE,
      time: { created: 1, updated: 2 },
      data: {
        agentId: "agent_legacy",
        childSessionId: "sess_subagent_legacy",
        agentType: "explore",
        description: "legacy",
        background: false,
        parentToolCallId: "tool_legacy",
        startedAt: 1,
      },
    };
    expect(readLifecycleData(legacyRow)).toMatchObject({
      parentToolCallId: "tool_legacy",
      initialParentToolCallId: "tool_legacy",
    });
    expect(readLifecycleData(legacyRow)?.executionId).toBeUndefined();
  });

  it("旧 execution 的迟到 stop 不覆写新 execution", () => {
    const firstRow = buildSubagentLifecycleEntry({
      event: lifecycleEvent({
        type: SessionEventType.SubagentSpawned,
        payload: {
          agentId: "agent_1",
          childSessionId: "sess_subagent_1",
          executionId: "execution_1",
        },
      }),
    });
    const resumedRow = buildSubagentLifecycleEntry({
      event: lifecycleEvent({
        type: SessionEventType.SubagentSpawned,
        payload: {
          agentId: "agent_1",
          childSessionId: "sess_subagent_1",
          executionId: "execution_2",
        },
      }),
      existing: firstRow,
    });
    const lateStop = buildSubagentLifecycleEntry({
      event: lifecycleEvent({
        type: SessionEventType.SubagentStopped,
        payload: { agentId: "agent_1", status: "failed", executionId: "execution_1" },
      }),
      existing: resumedRow,
    });
    expect(lateStop).toBeUndefined();
    expect(readLifecycleData(resumedRow)?.executionId).toBe("execution_2");

    const stopWithoutExecution = buildSubagentLifecycleEntry({
      event: lifecycleEvent({
        type: SessionEventType.SubagentStopped,
        payload: { agentId: "agent_1", status: "failed" },
      }),
      existing: resumedRow,
    });
    expect(stopWithoutExecution).toBeUndefined();
  });

  it("进程接管对账可给带 executionId 的孤儿行补 interrupted，并保留原执行身份", () => {
    const spawnRow = buildSubagentLifecycleEntry({
      event: lifecycleEvent({
        type: SessionEventType.SubagentSpawned,
        payload: {
          agentId: "agent_orphan",
          childSessionId: "sess_subagent_agent_orphan",
          executionId: "execution_orphan",
        },
      }),
    });
    const reconciledRow = buildSubagentLifecycleEntry({
      event: lifecycleEvent({
        type: SessionEventType.SubagentStopped,
        payload: { agentId: "agent_orphan", status: "interrupted" },
      }),
      existing: spawnRow,
    });

    expect(readLifecycleData(reconciledRow)).toMatchObject({
      agentId: "agent_orphan",
      status: "interrupted",
      executionId: "execution_orphan",
    });
  });
});
