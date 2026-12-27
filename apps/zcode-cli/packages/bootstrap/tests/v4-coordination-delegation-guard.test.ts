// B 阶段（RT06–RT09）：统筹委派复核在 CLI 侧的三处生效点——
// 1. CommandInbox 异步准入（迟到旧统筹 sendText 被拒）；
// 2. sendQueuedNow / guideQueueItem 手动提升前复核（失效项移除并拒绝，不影响其它项）；
// 3. 自动续跑遇到失效统筹队列项：移除后重评下一条，不暂停 autoDrain、不动人工队列顺序。
import { describe, expect, it, vi } from "vitest";
import {
  SessionEventType,
  createTraceId,
  createTurnId,
  type SessionEvent,
  type SessionId,
} from "@zcode/contracts";
import { zcodeProtocolMethods, type CoordinationClientPort, type ZCodeProtocolMessage } from "@zcode/shared";
import { V4_METHODS } from "@zcode/shared/zcode-protocol-v4";
import type { CommandEnvelope, QueueItem } from "@zcode/shared/zcode-protocol-v4";
import type { ZCodeApp, ZCodeAppOptions } from "../src/app/types.js";
import { V4CommandExecutor } from "../src/zcode-protocol-v4/commands/executor.js";
import { V4CoordinationDelegationRevokedError } from "../src/zcode-protocol-v4/commands/handlers/queue.js";
import type {
  V4CommandCoreHost,
  V4SessionRecordView,
} from "../src/zcode-protocol-v4/commands/types.js";
import { ZCodeProtocolAgentServer } from "../src/zcode-protocol/server.js";
import { createFakeApp } from "./helpers/fake-zcode-app.js";

const workspace = {
  workspacePath: "/workspace/v4-coordination-guard",
  workspaceKey: "/workspace/v4-coordination-guard",
};

function makeQueueApp(overrides: Record<string, unknown> = {}) {
  return {
    sessionId: "s1",
    sendInput: vi.fn().mockResolvedValue({ kind: "started_turn", turnId: "turn-1" }),
    readTarget: vi.fn().mockResolvedValue(null),
    getMode: vi.fn().mockReturnValue("plan"),
    reserveQueueItem: vi.fn().mockResolvedValue(true),
    markQueueItemPromoting: vi.fn().mockResolvedValue(true),
    releaseQueueItemReservation: vi.fn().mockResolvedValue(true),
    removeQueueItem: vi.fn().mockResolvedValue(true),
    guideQueueItem: vi.fn().mockResolvedValue({ kind: "guided" }),
    setQueueAutoDrain: vi.fn().mockResolvedValue(undefined),
    runtime: {
      acquireForegroundPromotionLease: vi.fn().mockImplementation(({ leaseId }) => ({
        kind: "acquired",
        leaseId,
      })),
      getActiveForegroundExecutionId: vi.fn(() => undefined),
      releaseForegroundPromotionLease: vi.fn(() => true),
      stopActiveForegroundExecution: vi.fn().mockReturnValue({ kind: "idle" }),
    },
    ...overrides,
  };
}

function queueItem(overrides: Partial<QueueItem> = {}): QueueItem {
  return {
    sourceCommandId: "coord-deleg-1",
    queueItemId: "q-coord",
    clientId: "session-coordination",
    kind: "sendText",
    text: "旧委派正文",
    attachments: [],
    delivery: { requested: "queue", admitted: "queue" },
    order: { admissionSeq: 1, queuePosition: 0 },
    steer: { state: "notRequested" },
    dispatch: { state: "queued" },
    admittedAt: 1234,
    ...overrides,
  };
}

function makeRecord(app = makeQueueApp()): V4SessionRecordView {
  return {
    app: app as unknown as V4SessionRecordView["app"],
    workspace: { workspacePath: "/w" },
    persistence: "immediate",
    traceContext: undefined,
  } as V4SessionRecordView;
}

function makeHost(
  record: V4SessionRecordView,
  item: QueueItem,
  overrides: Partial<V4CommandCoreHost> = {},
): V4CommandCoreHost {
  return {
    getRecord: (id) => (id === "s1" ? record : undefined),
    afterLegacyStateMutation: async () => {},
    waitForProjectionEventCommit: async () => {},
    getQueueItem: vi.fn().mockReturnValue(item),
    deleteQueuedTurnExecution: vi.fn(),
    ...overrides,
  };
}

function queueEnvelope(type: string, payload: unknown): CommandEnvelope {
  return {
    type,
    payload,
    sessionId: "s1",
    commandId: "cmd-promote-1",
    baseRevision: 0,
  } as unknown as CommandEnvelope;
}

const revokedGuard: V4CommandCoreHost["checkCoordinationDelegation"] = vi.fn().mockResolvedValue({
  verdict: "reject",
  reasonCode: "guard.coordinationRevoked",
  message: "委派已失效",
});

describe("v4 队列提升统筹委派复核（手动 sendQueuedNow / guideQueueItem）", () => {
  it("sendQueuedNow：失效统筹项先移除再抛出 guard.coordinationRevoked，不 reserve、不改 autoDrain", async () => {
    const app = makeQueueApp();
    const record = makeRecord(app);
    const host = makeHost(record, queueItem(), { checkCoordinationDelegation: revokedGuard });
    await expect(
      new V4CommandExecutor(host).execute(
        queueEnvelope("sendQueuedNow", { queueItemId: "q-coord" }),
      ),
    ).rejects.toMatchObject({
      name: "V4CoordinationDelegationRevokedError",
      reasonCode: "guard.coordinationRevoked",
    });
    expect(host.checkCoordinationDelegation).toHaveBeenCalledWith("s1", "coord-deleg-1");
    expect(app.removeQueueItem).toHaveBeenCalledWith(
      "q-coord",
      expect.objectContaining({ reason: "user_removed" }),
    );
    expect(app.reserveQueueItem).not.toHaveBeenCalled();
    expect(app.setQueueAutoDrain).not.toHaveBeenCalled();
  });

  it("guideQueueItem：失效统筹项先移除再拒绝，不调用 app.guideQueueItem", async () => {
    const app = makeQueueApp();
    const record = makeRecord(app);
    const host = makeHost(record, queueItem(), { checkCoordinationDelegation: revokedGuard });
    await expect(
      new V4CommandExecutor(host).execute(
        queueEnvelope("guideQueueItem", { queueItemId: "q-coord" }),
      ),
    ).rejects.toBeInstanceOf(V4CoordinationDelegationRevokedError);
    expect(app.removeQueueItem).toHaveBeenCalledWith(
      "q-coord",
      expect.objectContaining({ reason: "user_removed" }),
    );
    expect(app.guideQueueItem).not.toHaveBeenCalled();
  });

  it("普通来源队列项不触发统筹复核，按原路径提升", async () => {
    const app = makeQueueApp();
    const record = makeRecord(app);
    const item = queueItem({ clientId: "desktop-terminal", sourceCommandId: "user-1" });
    const checkCoordinationDelegation = vi.fn();
    const host = makeHost(record, item, { checkCoordinationDelegation });
    await new V4CommandExecutor(host).execute(
      queueEnvelope("sendQueuedNow", { queueItemId: "q-coord" }),
    );
    expect(checkCoordinationDelegation).not.toHaveBeenCalled();
    expect(app.reserveQueueItem).toHaveBeenCalledWith(
      "q-coord",
      expect.any(String),
      expect.anything(),
    );
    expect(app.sendInput).toHaveBeenCalledOnce();
  });
});

async function requestResult(
  server: ZCodeProtocolAgentServer,
  message: ZCodeProtocolMessage,
): Promise<unknown> {
  const response = await server.handleMessage(message);
  if (!response || !("result" in response)) {
    throw new Error(`Expected protocol success response: ${JSON.stringify(response)}`);
  }
  return response.result;
}

interface CoordinationHarness {
  server: ZCodeProtocolAgentServer;
  sessionId: SessionId;
  coordination: CoordinationClientPort;
  emitEvent(type: SessionEvent["type"], payload: unknown, turnId?: string): SessionEvent;
  sendInput: ReturnType<typeof vi.fn>;
  reserveQueueItem: ReturnType<typeof vi.fn>;
  markQueueItemPromoting: ReturnType<typeof vi.fn>;
  removeQueueItem: ReturnType<typeof vi.fn>;
  setQueueAutoDrain: ReturnType<typeof vi.fn>;
  guideQueueItem: ReturnType<typeof vi.fn>;
}

async function setupHarness(): Promise<CoordinationHarness> {
  let sessionEventSink: ((event: SessionEvent) => void) | undefined;
  let sequenceNumber = 0;
  let sessionId = "sess_coord_guard" as SessionId;
  let traceId = createTraceId("trace-coord-guard");
  let coordination: CoordinationClientPort | undefined;

  const emitEvent: CoordinationHarness["emitEvent"] = (type, payload, turnId) => {
    sequenceNumber += 1;
    const event = {
      id: `event-coord-guard-${sequenceNumber}`,
      payload,
      sequenceNumber,
      sessionId,
      timestamp: new Date(1_700_000_000_000 + sequenceNumber),
      traceId,
      type,
      ...(turnId ? { turnId: createTurnId(turnId) } : {}),
    } as SessionEvent;
    sessionEventSink?.(event);
    return event;
  };

  const acquireForegroundPromotionLease = vi
    .fn()
    .mockImplementation(({ leaseId }) => ({ kind: "acquired" as const, leaseId }));
  const stopActiveForegroundExecution = vi.fn().mockReturnValue({ kind: "idle" as const });
  const setQueueAutoDrain = vi.fn().mockResolvedValue(undefined);
  const reserveQueueItem = vi
    .fn()
    .mockImplementation(async (queueItemId: string, reservationId: string) => {
      emitEvent(SessionEventType.TurnSteerDispatchChanged, {
        pendingInputId: queueItemId,
        reservationId,
        state: "reserved",
        targetTurnId: "turn-before",
      });
      return true;
    });
  const markQueueItemPromoting = vi
    .fn()
    .mockImplementation(async (queueItemId: string, reservationId: string) => {
      emitEvent(SessionEventType.TurnSteerDispatchChanged, {
        pendingInputId: queueItemId,
        reservationId,
        state: "promoting",
        targetTurnId: "turn-before",
      });
      return true;
    });
  const removeQueueItem = vi
    .fn()
    .mockImplementation(
      async (queueItemId: string, options?: { reason?: string }) => {
        emitEvent(SessionEventType.TurnSteerDiscarded, {
          pendingInputIds: [queueItemId],
          reason: options?.reason ?? "promoted",
          targetTurnId: "turn-before",
        });
        return true;
      },
    );
  const guideQueueItem = vi.fn().mockResolvedValue({ kind: "guided" });
  const sendInput = vi
    .fn()
    .mockImplementation(
      async (
        _input: unknown,
        options?: { onTurnStartedObserved?: (event: SessionEvent) => void },
      ) => {
        const turnStarted = emitEvent(
          SessionEventType.TurnStarted,
          {
            input: "queued message",
            inputId: "source-terminal",
            messageId: "message-promoted",
            turnNumber: 2,
          },
          "turn-promoted",
        );
        options?.onTurnStartedObserved?.(turnStarted);
        return {};
      },
    );

  const server = new ZCodeProtocolAgentServer({
    createZCodeApp: (options: ZCodeAppOptions) => {
      coordination = options.coordination;
      const app = createFakeApp(options);
      return {
        ...app,
        completeExternalQueueDrain: vi.fn(),
        markQueueItemPromoting,
        guideQueueItem,
        readTarget: vi.fn().mockResolvedValue(null),
        releaseQueueItemReservation: vi.fn().mockResolvedValue(true),
        removeQueueItem,
        reserveQueueItem,
        sendInput,
        setQueueAutoDrain,
        runtime: {
          ...app.runtime,
          acquireForegroundPromotionLease,
          getActiveForegroundExecutionId: () => undefined,
          stopActiveForegroundExecution,
          subscribeEvents: (sink: { onSessionEvent: (event: SessionEvent) => void }) => {
            sessionEventSink = sink.onSessionEvent;
            return () => {};
          },
        },
      } as ZCodeApp;
    },
    cwd: workspace.workspacePath,
    version: "test-version",
  });

  const created = (await requestResult(server, {
    id: "create-coord-guard",
    method: zcodeProtocolMethods.sessionCreate,
    params: { workspace },
  })) as { session: { sessionId: string } };
  sessionId = created.session.sessionId as SessionId;
  traceId = createTraceId("trace-coord-guard");
  if (!coordination) throw new Error("expected coordination bridge on session app options");

  emitEvent(SessionEventType.SessionCreated, {
    contextWindow: 128_000,
    mode: "build",
  });

  return {
    server,
    sessionId,
    coordination,
    emitEvent,
    sendInput,
    reserveQueueItem,
    markQueueItemPromoting,
    removeQueueItem,
    setQueueAutoDrain,
    guideQueueItem,
  };
}

describe("v4 统筹委派复核（v4-bridge 接线）", () => {
  it("准入：delegationGuard 开启时迟到旧统筹 sendText 被拒为 guard.coordinationRevoked", async () => {
    const harness = await setupHarness();
    harness.coordination.stateCache.delegationGuard = true;
    const checkDelegation = vi
      .fn()
      .mockResolvedValue({ allowed: false, reasonCode: "guard.coordinationRevoked", message: "已撤权" });
    harness.coordination.bridge.checkDelegation = checkDelegation;

    const ack = (await requestResult(harness.server, {
      id: "send-coord-late",
      method: V4_METHODS.command,
      params: {
        type: "sendText",
        sessionId: harness.sessionId,
        commandId: "coord-old-1",
        clientId: "session-coordination",
        issuedAt: Date.now(),
        payload: { text: "旧委派", requestedDelivery: "queue" },
      },
    })) as { status: string; reasonCode?: string; message?: string };

    expect(ack).toMatchObject({
      status: "rejected",
      reasonCode: "guard.coordinationRevoked",
      message: "已撤权",
    });
    expect(checkDelegation).toHaveBeenCalledWith({
      sessionId: harness.sessionId,
      commandId: "coord-old-1",
    });
    expect(harness.sendInput).not.toHaveBeenCalled();
  });

  it("自动续跑：失效统筹队首被移除后继续提升下一条人工项，不暂停 autoDrain", async () => {
    const harness = await setupHarness();
    harness.coordination.stateCache.delegationGuard = true;
    const checkDelegation = vi.fn().mockImplementation(async ({ commandId }: { commandId: string }) =>
      commandId === "coord-deleg-1"
        ? { allowed: false, reasonCode: "guard.coordinationRevoked", message: "已撤权" }
        : { allowed: true },
    );
    harness.coordination.bridge.checkDelegation = checkDelegation;

    // 队列：队首为旧统筹委派（已撤权），其后是一条人工输入。
    harness.emitEvent(
      SessionEventType.TurnSteerQueued,
      {
        pendingInputId: "q-coord",
        inputId: "coord-deleg-1",
        input: "旧委派",
        inputPreview: "旧委派",
        inputSize: 6,
        delivery: "queue",
        targetTurnId: "turn-before",
        queueLength: 1,
        intent: {
          sourceCommandId: "coord-deleg-1",
          queueItemId: "q-coord",
          clientId: "session-coordination",
          kind: "sendText",
          admissionSeq: 1,
          admittedAt: 1_700_000_000_002,
          requestedDelivery: "queue",
          admittedDelivery: "queue",
        },
      },
      "turn-before",
    );
    harness.emitEvent(
      SessionEventType.TurnSteerQueued,
      {
        pendingInputId: "q-user",
        inputId: "user-2",
        input: "人工排队",
        inputPreview: "人工排队",
        inputSize: 8,
        delivery: "queue",
        targetTurnId: "turn-before",
        queueLength: 2,
        intent: {
          sourceCommandId: "user-2",
          queueItemId: "q-user",
          clientId: "desktop-terminal",
          kind: "sendText",
          admissionSeq: 2,
          admittedAt: 1_700_000_000_003,
          requestedDelivery: "queue",
          admittedDelivery: "queue",
        },
      },
      "turn-before",
    );
    harness.emitEvent(SessionEventType.QueueAutoDrainChanged, { autoDrain: true });

    harness.emitEvent(
      SessionEventType.TurnStarted,
      { turnNumber: 1, input: "background notification" },
      "turn-background",
    );
    harness.emitEvent(
      SessionEventType.TurnComplete,
      {
        response: "done",
        tokenCount: 1,
        toolCallCount: 0,
        duration: 50,
        resultType: "success",
      },
      "turn-background",
    );

    await vi.waitFor(() => {
      expect(harness.reserveQueueItem).toHaveBeenCalledWith(
        "q-user",
        expect.any(String),
        expect.anything(),
      );
      expect(harness.sendInput).toHaveBeenCalledOnce();
    });
    expect(checkDelegation).toHaveBeenCalledWith({
      sessionId: harness.sessionId,
      commandId: "coord-deleg-1",
    });
    expect(harness.removeQueueItem).toHaveBeenNthCalledWith(
      1,
      "q-coord",
      expect.objectContaining({ reason: "user_removed" }),
    );
    expect(harness.removeQueueItem).toHaveBeenNthCalledWith(
      2,
      "q-user",
      expect.objectContaining({ reason: "promoted" }),
    );
    expect(harness.reserveQueueItem).not.toHaveBeenCalledWith(
      "q-coord",
      expect.anything(),
      expect.anything(),
    );
    // autoDrain 保持开启，不因失效项被暂停。
    expect(harness.setQueueAutoDrain).not.toHaveBeenCalledWith(false);
  });
});
