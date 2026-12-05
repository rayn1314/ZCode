import { describe, expect, it, vi } from "vitest";
import {
  SessionEventType,
  createMessageId,
  createPartId,
  createProjectId,
  createSessionId,
  type MessagePart,
  type MessageWithParts,
  type SessionEvent,
  type SessionEventStorePort,
  type SessionInfo,
  type SessionStorePort,
} from "@zcode/contracts";
import { AgentRuntime } from "../src/runtime.js";
import { createTestSessionEventStore } from "./test-event-store.js";
import {
  createTestModelFactory,
  type TestModelExecutionObservation,
} from "./test-runtime-model.js";

/**
 * 崩溃边界标记的契约（spec core/spec/crash-boundary-marker.md）：
 * 冷恢复发现上一轮没走完时补写 `process_crash` 隐藏提醒，与用户取消区分、去重、幂等；
 * SessionResumed 用可选 interruptedTurn 留痕；不自动重放。
 */

const SESSION = createSessionId("crash-boundary");
const MARKER_TEXT = "[Previous turn interrupted by process crash]";

interface FixtureOptions {
  /** 最后一个 assistant 是否带 time.completed（false = 崩溃在响应中途）。 */
  assistantCompleted: boolean;
  /** 尾部已有标记：用户取消 / 上一次崩溃恢复。 */
  trailingMarker?: "user_cancel" | "process_crash";
  /** 在最后一轮之前放一段「用户取消过」的旧轮次，验证只按最后一轮判定。 */
  earlierCancelledTurn?: boolean;
}

function userMessage(id: string): MessageWithParts["info"] {
  return {
    id: createMessageId(id),
    sessionID: SESSION,
    role: "user",
    time: { created: 1 },
    agent: "zcode-agent",
  } as MessageWithParts["info"];
}

function assistantMessage(
  id: string,
  parentID: string,
  options: { completed: boolean },
): MessageWithParts["info"] {
  return {
    id: createMessageId(id),
    sessionID: SESSION,
    role: "assistant",
    time: options.completed ? { created: 2, completed: 3 } : { created: 2 },
    parentID: createMessageId(parentID),
    mode: "build",
    agent: "zcode-agent",
    path: { cwd: "/tmp/project", root: "/tmp/project" },
    cost: 0,
    tokens: { input: 1, output: 1, reasoning: 0, cache: { read: 0, write: 0 }, total: 2 },
  } as MessageWithParts["info"];
}

function userText(messageID: MessageWithParts["info"]["id"], id: string): MessagePart {
  return {
    id: createPartId(id),
    messageID,
    sessionID: SESSION,
    type: "text",
    text: "request",
  } as MessagePart;
}

function toolPart(
  messageID: MessageWithParts["info"]["id"],
  callID: string,
  id: string,
  state: Record<string, unknown>,
): MessagePart {
  return {
    id: createPartId(id),
    messageID,
    sessionID: SESSION,
    type: "tool",
    tool: "Read",
    callID,
    state,
  } as unknown as MessagePart;
}

function markerMessage(
  source: "interrupt_marker" | "process_crash",
  body: string,
): MessageWithParts {
  const id = createMessageId(`marker-${source}`);
  return {
    info: {
      id,
      sessionID: SESSION,
      role: "user",
      time: { created: 9 },
      agent: "zcode-agent",
      synthetic: true,
      visibility: "model-only",
      semantics: {
        origin: "agent_runtime",
        kind: "system_reminder",
        source,
        uiVisibility: "hidden",
        providerVisibility: "visible",
        transcriptVisibility: "hidden",
      },
      metadata: {
        runtimeMessage: { source },
        source,
        visibility: "model-only",
      },
    },
    parts: [
      {
        id: createPartId(`marker-part-${source}`),
        messageID: id,
        sessionID: SESSION,
        type: "text",
        text: body,
        synthetic: true,
      },
    ],
  };
}

function pushTurn(
  messages: MessageWithParts[],
  input: { userID: string; assistantID: string; completed: boolean; callID: string },
): void {
  const userInfo = userMessage(input.userID);
  const assistantInfo = assistantMessage(input.assistantID, input.userID, {
    completed: input.completed,
  });
  messages.push({ info: userInfo, parts: [userText(userInfo.id, `${input.userID}-text`)] });
  messages.push({
    info: assistantInfo,
    parts: [
      toolPart(
        assistantInfo.id,
        input.callID,
        `${input.callID}-part`,
        input.completed
          ? {
              input: { file_path: "b.md" },
              status: "completed",
              output: "ok",
              time: { start: 3, end: 4 },
            }
          : { input: { file_path: "b.md" }, status: "running", time: { start: 3 } },
      ),
    ],
  });
}

function buildMessages(options: FixtureOptions): MessageWithParts[] {
  const messages: MessageWithParts[] = [];
  if (options.earlierCancelledTurn) {
    pushTurn(messages, {
      userID: "earlier-user",
      assistantID: "earlier-assistant",
      completed: false,
      callID: "tool_earlier",
    });
    messages.push(markerMessage("interrupt_marker", "[Request interrupted by user]"));
  }
  pushTurn(messages, {
    userID: "last-user",
    assistantID: "last-assistant",
    completed: options.assistantCompleted,
    callID: "tool_last",
  });
  if (options.trailingMarker === "user_cancel") {
    messages.push(markerMessage("interrupt_marker", "[Request interrupted by user]"));
  } else if (options.trailingMarker === "process_crash") {
    messages.push(markerMessage("process_crash", MARKER_TEXT));
  }
  return messages;
}

function createFixture(options: FixtureOptions) {
  const session: SessionInfo = {
    id: SESSION,
    projectID: createProjectId("crash-boundary"),
    directory: "/tmp/project",
    slug: "crash-boundary",
    title: "crash boundary",
    version: "test",
    taskType: "interactive",
    time: { created: 1, updated: 1 },
  };
  const messages = buildMessages(options);
  const savedMessages: MessageWithParts["info"][] = [];
  const savedParts: MessagePart[] = [];
  const eventStore: SessionEventStorePort = createTestSessionEventStore();
  const store = {
    getSession: vi.fn(async () => session),
    messages: vi.fn(async () => messages),
    sessionEntries: vi.fn(async () => []),
    readTodos: vi.fn(async () => []),
    readTarget: vi.fn(async () => null),
    saveMessage: vi.fn(async (info: MessageWithParts["info"]) => {
      savedMessages.push(info);
      // 模拟持久化：第二次 resume 必须能读到上一轮补写的标记（幂等用例）。
      messages.push({ info, parts: [] });
    }),
    savePart: vi.fn(async (part: MessagePart) => {
      savedParts.push(part);
      messages.find((message) => message.info.id === part.messageID)?.parts.push(part);
    }),
    updateSession: vi.fn(async () => session),
  } as unknown as SessionStorePort;
  const runtime = new AgentRuntime(
    SESSION,
    { workingDirectory: session.directory, titleGeneration: { enabled: false } },
    {
      eventStore,
      sessionStore: store,
      modelFactory: vi.fn(
        createTestModelFactory({
          generateText: async (_request, observation: TestModelExecutionObservation) => ({
            finishReason: "stop" as const,
            model: observation.model,
            text: "ok",
            usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
          }),
        }),
      ),
      hookRunner: { run: vi.fn(async () => ({ additionalContexts: [] })) },
    },
  );
  return { runtime, savedMessages, savedParts, eventStore };
}

function crashMarkers(saved: MessageWithParts["info"][]) {
  return saved.filter((info) => info.semantics?.source === "process_crash");
}

async function resumedEvent(eventStore: SessionEventStorePort): Promise<SessionEvent | undefined> {
  const events = await eventStore.getEvents(SESSION);
  return [...events].reverse().find((event) => event.type === SessionEventType.SessionResumed);
}

describe("crash boundary marker", () => {
  it("最后一轮未完成：补写 process_crash 标记并标记 interruptedTurn", async () => {
    const { runtime, savedMessages, savedParts, eventStore } = createFixture({
      assistantCompleted: false,
    });

    await runtime.resumeFromStore();

    const markers = crashMarkers(savedMessages);
    expect(markers).toHaveLength(1);
    const markerParts = savedParts.filter((part) => part.messageID === markers[0]!.id);
    expect(markerParts).toHaveLength(1);
    expect(markerParts[0]).toMatchObject({ type: "text", text: MARKER_TEXT, synthetic: true });
    expect(await resumedEvent(eventStore)).toMatchObject({
      payload: { interruptedTurn: true, interruptedToolCount: 1 },
    });
  });

  it("正常结束：不写崩溃标记，interruptedTurn=false", async () => {
    const { runtime, savedMessages, eventStore } = createFixture({ assistantCompleted: true });

    await runtime.resumeFromStore();

    expect(crashMarkers(savedMessages)).toHaveLength(0);
    expect(await resumedEvent(eventStore)).toMatchObject({
      payload: { interruptedTurn: false, interruptedToolCount: 0 },
    });
  });

  it("该轮已有用户取消标记：不重复写崩溃标记", async () => {
    const { runtime, savedMessages, eventStore } = createFixture({
      assistantCompleted: false,
      trailingMarker: "user_cancel",
    });

    await runtime.resumeFromStore();

    expect(crashMarkers(savedMessages)).toHaveLength(0);
    expect(await resumedEvent(eventStore)).toMatchObject({ payload: { interruptedTurn: true } });
  });

  it("历史轮次被用户取消、最后一轮正常结束：不误标崩溃", async () => {
    const { runtime, savedMessages, eventStore } = createFixture({
      assistantCompleted: true,
      earlierCancelledTurn: true,
    });

    await runtime.resumeFromStore();

    expect(crashMarkers(savedMessages)).toHaveLength(0);
    expect(await resumedEvent(eventStore)).toMatchObject({
      payload: { interruptedTurn: false, interruptedToolCount: 1 },
    });
  });

  it("重复 resume 只写一条崩溃标记（幂等）", async () => {
    const { runtime, savedMessages } = createFixture({ assistantCompleted: false });

    await runtime.resumeFromStore();
    await runtime.resumeFromStore();

    expect(crashMarkers(savedMessages)).toHaveLength(1);
  });
});
