// 回归：自动续跑单飞重入死锁（spec `spec/queue-auto-drain-reentrant-deadlock.md` A1/A2）。
// 走真实 v4 bridge 的 autoDrainV4QueueIfReady 单飞：compact / sendGoalCommand 队首被自动提升时，
// handler 末尾的 afterLegacyStateMutation 会重入单飞；修复前会等待自己这次评估永不返回。
import { describe, expect, it, vi } from "vitest";
import {
  SessionEventType,
  createTraceId,
  createTurnId,
  type SessionEvent,
  type SessionId,
} from "@zcode/contracts";
import { zcodeProtocolMethods, type ZCodeProtocolMessage } from "@zcode/shared";
import {
  V4_METHODS,
  conversationTopic,
  conversationTopicFrameSchema,
  reassembleTopicWireFrames,
  routedTopicWireFrameSchema,
} from "@zcode/shared/zcode-protocol-v4";
import type { ZCodeApp, ZCodeAppOptions } from "../src/app/types.js";
import { ZCodeProtocolAgentServer } from "../src/zcode-protocol/server.js";
import { createFakeApp } from "./helpers/fake-zcode-app.js";

const workspace = {
  workspacePath: "/workspace/v4-auto-drain-reentrant-deadlock",
  workspaceKey: "/workspace/v4-auto-drain-reentrant-deadlock",
};

const GUARD_MS = 1_500;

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

async function withTimeout<T>(promise: Promise<T>, message: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | null = null;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(message)), GUARD_MS);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

interface Harness {
  server: ZCodeProtocolAgentServer;
  sessionId: SessionId;
  emitEvent(type: SessionEvent["type"], payload: unknown, turnId?: string): SessionEvent;
  submitPrompt: ReturnType<typeof vi.fn>;
  setTarget: ReturnType<typeof vi.fn>;
  reserveQueueItem: ReturnType<typeof vi.fn>;
  markQueueItemPromoting: ReturnType<typeof vi.fn>;
  removeQueueItem: ReturnType<typeof vi.fn>;
}

async function setupHarness(queueItem: {
  queueItemId: string;
  sourceCommandId: string;
  kind: "compact" | "sendGoalCommand";
  text: string;
}): Promise<Harness> {
  let sessionEventSink: ((event: SessionEvent) => void) | undefined;
  let sequenceNumber = 0;
  let sessionId = "sess_auto_drain_reentrant" as SessionId;
  let traceId = createTraceId("trace-auto-drain-reentrant");

  const emitEvent: Harness["emitEvent"] = (type, payload, turnId) => {
    sequenceNumber += 1;
    const event = {
      id: `event-reentrant-${sequenceNumber}`,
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
  const submitPrompt = vi.fn().mockResolvedValue(undefined);
  const setTarget = vi.fn().mockResolvedValue({});
  const setQueueAutoDrain = vi.fn().mockResolvedValue(undefined);
  const completeExternalQueueDrain = vi.fn();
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
  const removeQueueItem = vi.fn().mockImplementation(async (queueItemId: string) => {
    emitEvent(SessionEventType.TurnSteerDiscarded, {
      pendingInputIds: [queueItemId],
      reason: "promoted",
      targetTurnId: "turn-before",
    });
    return true;
  });

  const server = new ZCodeProtocolAgentServer({
    createZCodeApp: (options: ZCodeAppOptions) => {
      const app = createFakeApp(options);
      return {
        ...app,
        completeExternalQueueDrain,
        markQueueItemPromoting,
        readTarget: vi.fn().mockResolvedValue(null),
        releaseQueueItemReservation: vi.fn().mockResolvedValue(true),
        removeQueueItem,
        reserveQueueItem,
        setQueueAutoDrain,
        setTarget,
        submitPrompt,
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
    id: "create-auto-drain-reentrant",
    method: zcodeProtocolMethods.sessionCreate,
    params: { workspace },
  })) as { session: { sessionId: string } };
  sessionId = created.session.sessionId as SessionId;
  traceId = createTraceId("trace-auto-drain-reentrant");

  emitEvent(SessionEventType.SessionCreated, {
    contextWindow: 128_000,
    mode: "build",
  });
  emitEvent(
    SessionEventType.TurnSteerQueued,
    {
      pendingInputId: queueItem.queueItemId,
      inputId: queueItem.sourceCommandId,
      input: queueItem.text,
      inputPreview: queueItem.text,
      inputSize: queueItem.text.length,
      delivery: "queue",
      targetTurnId: "turn-before",
      queueLength: 1,
      intent: {
        sourceCommandId: queueItem.sourceCommandId,
        queueItemId: queueItem.queueItemId,
        clientId: "desktop-reentrant",
        kind: queueItem.kind,
        text: queueItem.text,
        modelSelection: { providerId: "glm", modelId: "glm-4.6" },
        admissionSeq: 1,
        admittedAt: 1_700_000_000_002,
        requestedDelivery: "queue",
        admittedDelivery: "queue",
      },
    },
    "turn-before",
  );
  emitEvent(SessionEventType.QueueAutoDrainChanged, { autoDrain: true });

  return {
    server,
    sessionId,
    emitEvent,
    submitPrompt,
    setTarget,
    reserveQueueItem,
    markQueueItemPromoting,
    removeQueueItem,
  };
}

async function resumeAutoDrain(harness: Harness): Promise<unknown> {
  const subscriptionRequestId = "subscribe-reentrant";
  await requestResult(harness.server, {
    id: subscriptionRequestId,
    method: V4_METHODS.conversationSubscribe,
    params: {
      clientMode: "desktop-continuous",
      connectionId: "connection-reentrant",
      topic: conversationTopic(harness.sessionId),
    },
  });
  const assembled = reassembleTopicWireFrames(
    harness.server
      .takePostResponseMessages(subscriptionRequestId)
      .map((message) => routedTopicWireFrameSchema.parse(message.params)),
    conversationTopicFrameSchema,
  );
  if (assembled.kind !== "complete" || assembled.frame.payload.kind !== "snapshot") {
    throw new Error("Expected complete reentrant conversation snapshot");
  }
  return await withTimeout(
    requestResult(harness.server, {
      id: "resume-auto-drain-reentrant",
      method: V4_METHODS.command,
      params: {
        baseRevision: assembled.frame.payload.snapshot.revision,
        clientId: "desktop-reentrant",
        commandId: "set-auto-drain-reentrant",
        issuedAt: 1_700_000_000_010,
        payload: { autoDrain: true },
        sessionId: harness.sessionId,
        type: "setAutoDrain",
      },
    }),
    "自动续跑提升队首后命令必须在有限时间内返回（不得在 mutation 边界等待自己）",
  );
}

describe("v4 队列自动续跑单飞重入安全", () => {
  it("A1：自动提升 compact 队首不挂死，compact 启动且队列项移除", async () => {
    const harness = await setupHarness({
      queueItemId: "queue-compact",
      sourceCommandId: "source-compact",
      kind: "compact",
      text: "/compact",
    });
    const ack = await resumeAutoDrain(harness);
    expect((ack as { status?: string }).status).toBe("accepted");
    await vi.waitFor(() => {
      expect(harness.submitPrompt).toHaveBeenCalledWith(
        "/compact",
        expect.objectContaining({ inputId: "source-compact" }),
      );
      expect(harness.removeQueueItem).toHaveBeenCalledWith(
        "queue-compact",
        expect.objectContaining({ reason: "promoted" }),
      );
    });
  });

  it("A2：自动提升 sendGoalCommand 队首不挂死，目标写入且队列项移除", async () => {
    const harness = await setupHarness({
      queueItemId: "queue-goal",
      sourceCommandId: "source-goal",
      kind: "sendGoalCommand",
      text: "/goal 排队目标",
    });
    const ack = await resumeAutoDrain(harness);
    expect((ack as { status?: string }).status).toBe("accepted");
    await vi.waitFor(() => {
      expect(harness.setTarget).toHaveBeenCalledWith(
        expect.objectContaining({ objective: "排队目标", status: "active" }),
      );
      expect(harness.removeQueueItem).toHaveBeenCalledWith(
        "queue-goal",
        expect.objectContaining({ reason: "promoted" }),
      );
    });
  });
});
