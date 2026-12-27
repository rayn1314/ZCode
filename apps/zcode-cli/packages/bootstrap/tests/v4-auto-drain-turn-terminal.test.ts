import { describe, expect, it, vi } from "vitest";
import {
  SessionEventType,
  createTraceId,
  createTurnId,
  type SessionEvent,
  type SessionId,
} from "@zcode/contracts";
import { zcodeProtocolMethods, type ZCodeProtocolMessage } from "@zcode/shared";
import type { ZCodeApp, ZCodeAppOptions } from "../src/app/types.js";
import { ZCodeProtocolAgentServer } from "../src/zcode-protocol/server.js";
import { createFakeApp } from "./helpers/fake-zcode-app.js";

const workspace = {
  workspacePath: "/workspace/v4-auto-drain-turn-terminal",
  workspaceKey: "/workspace/v4-auto-drain-turn-terminal",
};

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

interface AutoDrainHarness {
  server: ZCodeProtocolAgentServer;
  sessionId: SessionId;
  emitEvent(type: SessionEvent["type"], payload: unknown, turnId?: string): SessionEvent;
  setActiveForegroundExecutionId(value: string | undefined): void;
  sendInput: ReturnType<typeof vi.fn>;
  reserveQueueItem: ReturnType<typeof vi.fn>;
  markQueueItemPromoting: ReturnType<typeof vi.fn>;
  removeQueueItem: ReturnType<typeof vi.fn>;
  setQueueAutoDrain: ReturnType<typeof vi.fn>;
}

async function setupHarness(): Promise<AutoDrainHarness> {
  let sessionEventSink: ((event: SessionEvent) => void) | undefined;
  let sequenceNumber = 0;
  let sessionId = "sess_auto_drain_terminal" as SessionId;
  let traceId = createTraceId("trace-auto-drain-terminal");
  let activeForegroundExecutionId: string | undefined;

  const emitEvent: AutoDrainHarness["emitEvent"] = (type, payload, turnId) => {
    sequenceNumber += 1;
    const event = {
      id: `event-auto-drain-${sequenceNumber}`,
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
  const removeQueueItem = vi.fn().mockImplementation(async (queueItemId: string) => {
    emitEvent(SessionEventType.TurnSteerDiscarded, {
      pendingInputIds: [queueItemId],
      reason: "promoted",
      targetTurnId: "turn-before",
    });
    return true;
  });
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
      const app = createFakeApp(options);
      return {
        ...app,
        completeExternalQueueDrain: vi.fn(),
        markQueueItemPromoting,
        readTarget: vi.fn().mockResolvedValue(null),
        releaseQueueItemReservation: vi.fn().mockResolvedValue(true),
        removeQueueItem,
        reserveQueueItem,
        sendInput,
        setQueueAutoDrain,
        runtime: {
          ...app.runtime,
          acquireForegroundPromotionLease,
          getActiveForegroundExecutionId: () => activeForegroundExecutionId,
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
    id: "create-auto-drain-terminal",
    method: zcodeProtocolMethods.sessionCreate,
    params: { workspace },
  })) as { session: { sessionId: string } };
  sessionId = created.session.sessionId as SessionId;
  traceId = createTraceId("trace-auto-drain-terminal");

  emitEvent(SessionEventType.SessionCreated, {
    contextWindow: 128_000,
    mode: "build",
  });
  emitEvent(
    SessionEventType.TurnSteerQueued,
    {
      pendingInputId: "queue-terminal",
      inputId: "source-terminal",
      input: "queued message",
      inputPreview: "queued message",
      inputSize: 14,
      delivery: "queue",
      targetTurnId: "turn-before",
      queueLength: 1,
      intent: {
        sourceCommandId: "source-terminal",
        queueItemId: "queue-terminal",
        clientId: "desktop-terminal",
        kind: "sendText",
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
    setActiveForegroundExecutionId: (value) => {
      activeForegroundExecutionId = value;
    },
    sendInput,
    reserveQueueItem,
    markQueueItemPromoting,
    removeQueueItem,
    setQueueAutoDrain,
  };
}

describe("v4 queue auto-drain 覆盖任意轮次终态", () => {
  it("A1：后台任务通知轮终态后，空闲时自动提升队首且只提升一次", async () => {
    const harness = await setupHarness();
    harness.setActiveForegroundExecutionId("background-notification-turn");

    harness.emitEvent(
      SessionEventType.TurnStarted,
      { turnNumber: 1, input: "background notification" },
      "turn-background-notification",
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
      "turn-background-notification",
    );

    await Promise.resolve();
    expect(harness.sendInput).not.toHaveBeenCalled();
    expect(harness.setQueueAutoDrain).not.toHaveBeenCalled();

    harness.setActiveForegroundExecutionId(undefined);
    await vi.waitFor(() => {
      expect(harness.reserveQueueItem).toHaveBeenCalledOnce();
      expect(harness.markQueueItemPromoting).toHaveBeenCalledOnce();
      expect(harness.sendInput).toHaveBeenCalledOnce();
      expect(harness.removeQueueItem).toHaveBeenCalledOnce();
    });
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(harness.sendInput).toHaveBeenCalledOnce();
    expect(harness.setQueueAutoDrain).not.toHaveBeenCalled();
  });

  it("A2：轮次失败后不暂停队列，空闲时自动提升队首", async () => {
    const harness = await setupHarness();

    harness.emitEvent(
      SessionEventType.TurnStarted,
      { turnNumber: 1, input: "background notification" },
      "turn-error",
    );
    harness.emitEvent(
      SessionEventType.TurnError,
      { error: { type: "ProviderError", message: "failed" }, turnPhase: "model" },
      "turn-error",
    );

    await vi.waitFor(() => {
      expect(harness.reserveQueueItem).toHaveBeenCalledOnce();
      expect(harness.markQueueItemPromoting).toHaveBeenCalledOnce();
      expect(harness.sendInput).toHaveBeenCalledOnce();
      expect(harness.removeQueueItem).toHaveBeenCalledOnce();
    });
    expect(harness.reserveQueueItem.mock.calls[0]?.[0]).toBe("queue-terminal");
    expect(harness.setQueueAutoDrain).not.toHaveBeenCalled();
  });

  it("A4：评估进行中再次触发只合并重评，不并发提升也不误暂停队列", async () => {
    const harness = await setupHarness();
    let releaseReservation!: () => void;
    let reservationStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      reservationStarted = resolve;
    });
    harness.reserveQueueItem.mockImplementationOnce(async () => {
      reservationStarted();
      await new Promise<void>((resolve) => {
        releaseReservation = resolve;
      });
      return true;
    });

    harness.emitEvent(
      SessionEventType.TurnStarted,
      { turnNumber: 1, input: "background notification" },
      "turn-coalesce-1",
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
      "turn-coalesce-1",
    );
    await started;
    expect(harness.reserveQueueItem).toHaveBeenCalledOnce();

    harness.emitEvent(
      SessionEventType.TurnStarted,
      { turnNumber: 2, input: "another notification" },
      "turn-coalesce-2",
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
      "turn-coalesce-2",
    );
    await new Promise((resolve) => setTimeout(resolve, 0));
    releaseReservation();

    await vi.waitFor(() => {
      expect(harness.markQueueItemPromoting).toHaveBeenCalledOnce();
      expect(harness.sendInput).toHaveBeenCalledOnce();
      expect(harness.removeQueueItem).toHaveBeenCalledOnce();
    });
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(harness.reserveQueueItem).toHaveBeenCalledOnce();
    expect(harness.sendInput).toHaveBeenCalledOnce();
    expect(harness.setQueueAutoDrain).not.toHaveBeenCalled();
  });
});
