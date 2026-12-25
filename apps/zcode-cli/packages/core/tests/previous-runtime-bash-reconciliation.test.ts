import { describe, expect, it } from "vitest";
import {
  createSessionId,
  modelMessageContentToText,
  SESSION_ENTRY_PREVIOUS_RUNTIME_BACKGROUND_NOTICE,
  type ExecutionPort,
  type ModelInputMessage,
  type SessionEntryInfo,
  type SessionStorePort,
} from "@zcode/contracts";
import { createTestAgentRuntime } from "./test-agent-runtime.js";
import { createTestSessionEventStore } from "./test-event-store.js";
import { createTestModelFactory } from "./test-runtime-model.js";
import { createRecordingMessageStore } from "./runtime-output-token-continuation-test-helpers.js";
import { InMemoryRuntimeTaskRegistry } from "../src/runtime-task/index.js";
import {
  collectPreviousRuntimeBashInterruptions,
  recordShutdownBackgroundTaskNotice,
} from "../src/runtime/methods/previous-runtime-background-bash.js";

// 上一代 runtime 进程退出后，恢复会话时对账仍在后台运行的 Bash。
// 样本时间都远早于本测试进程的 performance.timeOrigin，即「上一代进程」留下的记录。
const PARENT_ID = createSessionId("previous-runtime-bash-parent");
const OLD = { created: 1_000, launched: 1_500, updated: 1_600 };

const UNKNOWN_HEADLINE =
  "The previous ZCode runtime process for this workspace exited before these background Bash commands finished";
const PRECISE_HEADLINE =
  "The previous ZCode runtime process for this workspace shut down before these background Bash commands reported their result";
const UNKNOWN_SUMMARY_TAIL =
  "did not finish: the ZCode runtime process exited before it reported a result, so its outcome is unknown";

interface BashSeed {
  taskId: string;
  description?: string;
  command?: string;
  output?: string;
  metadata?: Record<string, unknown>;
  launchedAt?: number;
  /** 只留停机 entry、不给启动 part（模拟启动被 rewind 掉）。 */
  omitPart?: boolean;
}

interface NotificationSeed {
  taskId: string;
  status?: string;
}

function explicitReceipt(taskId: string, outputFile?: string): string {
  const outputText = outputFile ? ` Output is being written to: ${outputFile}.` : "";
  return `Command running in background with ID: ${taskId}.${outputText} You will be notified when it completes.`;
}

function assistantInfo(id: string, sessionID: string, completed?: number) {
  return {
    id,
    sessionID,
    role: "assistant",
    time: { created: OLD.launched, ...(completed ? { completed } : {}) },
    parentID: "user-1",
    modelID: "model",
    providerID: "provider",
    mode: "build",
    agent: "zcode",
    path: { cwd: "/workspace", root: "/workspace" },
    cost: 0,
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
  };
}

function createStore() {
  const base = createRecordingMessageStore();
  const entries = new Map<string, SessionEntryInfo>();
  const store = {
    ...base,
    entries,
    async messages(input?: { sessionID?: string }) {
      const all = await base.messages();
      return input?.sessionID ? all.filter((m) => m.info.sessionID === input.sessionID) : all;
    },
    async sessionEntries(input?: { sessionID?: string; type?: string }) {
      return [...entries.values()].filter(
        (entry) =>
          (!input?.sessionID || entry.sessionID === input.sessionID) &&
          (!input?.type || entry.type === input.type),
      );
    },
    async saveSessionEntry(entry: SessionEntryInfo) {
      entries.set(entry.id, entry);
      return entry;
    },
  };
  return store;
}

async function seedStore(
  input: {
    bash?: readonly BashSeed[];
    notifications?: readonly NotificationSeed[];
    entries?: readonly SessionEntryInfo[];
  } = {},
) {
  const store = createStore();
  await store.createSession({
    id: PARENT_ID,
    projectID: "project",
    directory: "/workspace",
    title: "parent",
    version: "test",
    time: { created: OLD.created, updated: OLD.updated },
  });
  await store.saveMessage({
    id: "user-1",
    sessionID: PARENT_ID,
    role: "user",
    time: { created: OLD.created },
    agent: "zcode",
  });
  await store.savePart({
    id: "user-1-text",
    sessionID: PARENT_ID,
    messageID: "user-1",
    type: "text",
    text: "Run the command in the background.",
  });
  await store.saveMessage(assistantInfo("assistant-1", PARENT_ID, OLD.launched));
  for (const seed of input.bash ?? []) {
    if (seed.omitPart) continue;
    const launchedAt = seed.launchedAt ?? OLD.launched;
    const description = seed.description ?? "Run long command";
    await store.savePart({
      id: `part-${seed.taskId}`,
      sessionID: PARENT_ID,
      messageID: "assistant-1",
      type: "tool",
      callID: `call-${seed.taskId}`,
      tool: "Bash",
      ...(seed.metadata ? { metadata: seed.metadata } : {}),
      state: {
        status: "completed",
        input: { command: seed.command ?? "sleep 600", description },
        output: seed.output ?? "",
        title: description,
        time: { start: launchedAt, end: launchedAt + 1 },
      },
    });
  }
  if (input.notifications && input.notifications.length > 0) {
    await store.saveMessage({
      id: "user-2",
      sessionID: PARENT_ID,
      role: "user",
      time: { created: OLD.updated },
      agent: "zcode",
    });
    await store.savePart({
      id: "user-2-text",
      sessionID: PARENT_ID,
      messageID: "user-2",
      type: "text",
      text: input.notifications
        .map(
          (notification) =>
            `<task-notification>\n<task-id>${notification.taskId}</task-id>\n<status>${notification.status ?? "completed"}</status>\n</task-notification>`,
        )
        .join("\n"),
    });
  }
  for (const entry of input.entries ?? []) {
    await store.saveSessionEntry(entry);
  }
  return store;
}

function buildRuntime(
  store: Awaited<ReturnType<typeof seedStore>>,
  requests: ModelInputMessage[][],
  options: {
    runtimeTaskRegistry?: InMemoryRuntimeTaskRegistry;
    taskType?: "interactive" | "subagent_child";
    executionPort?: ExecutionPort;
  } = {},
) {
  return createTestAgentRuntime(
    PARENT_ID,
    {
      titleGeneration: { enabled: false },
      ...(options.taskType ? { taskType: options.taskType } : {}),
    },
    {
      eventStore: createTestSessionEventStore(),
      runtimeTaskRegistry: options.runtimeTaskRegistry ?? new InMemoryRuntimeTaskRegistry(),
      sessionStore: store as unknown as SessionStorePort,
      ...(options.executionPort ? { executionPort: options.executionPort } : {}),
      modelFactory: createTestModelFactory({
        async generateText(request: { messages: ModelInputMessage[] }) {
          requests.push(structuredClone(request.messages));
          return {
            text: "ok",
            finishReason: "stop",
            usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
          };
        },
      } as never),
    },
  );
}

const requestText = (messages: readonly ModelInputMessage[]) =>
  messages.map((message) => modelMessageContentToText(message.content)).join("\n");

async function firstTurnAfterResume(input: Parameters<typeof seedStore>[0]) {
  const store = await seedStore(input);
  const requests: ModelInputMessage[][] = [];
  const runtime = buildRuntime(store, requests);
  await runtime.resumeFromStore();
  await runtime.executeTurn("What happened to the background command?");
  return { store, text: requestText(requests[0]!), requests };
}

function preciseNoticeEntry(overrides: {
  taskId: string;
  status?: string;
  exitCode?: number;
  outputFile?: string;
}): SessionEntryInfo {
  return {
    id: `previous-runtime-background-notice:${overrides.taskId}`,
    sessionID: PARENT_ID,
    type: SESSION_ENTRY_PREVIOUS_RUNTIME_BACKGROUND_NOTICE,
    touchSession: false,
    time: { created: OLD.updated, updated: OLD.updated },
    data: {
      taskId: overrides.taskId,
      status: overrides.status ?? "cancelled",
      ...(overrides.exitCode !== undefined ? { exitCode: overrides.exitCode } : {}),
      ...(overrides.outputFile ? { outputFile: overrides.outputFile } : {}),
    },
  };
}

describe("previous runtime background Bash reconciliation", () => {
  it("tells the model on the next turn which background Bash commands the previous runtime interrupted", async () => {
    const store = await seedStore({
      bash: [
        {
          taskId: "exec_interrupted",
          description: "Run the closure gate",
          command: "pnpm test:closure",
          output: explicitReceipt("exec_interrupted", "/tmp/closure.log"),
        },
      ],
    });
    const requests: ModelInputMessage[][] = [];
    const runtime = buildRuntime(store, requests);
    await runtime.resumeFromStore();
    expect(requests).toHaveLength(0);

    await runtime.executeTurn("What happened to the background command?");
    const text = requestText(requests[0]!);
    expect(text).toContain(UNKNOWN_HEADLINE);
    expect(text).toContain("<task-id>exec_interrupted</task-id>");
    expect(text).toContain("<tool-use-id>call-exec_interrupted</tool-use-id>");
    expect(text).toContain("<output-file>/tmp/closure.log</output-file>");
    expect(text).toContain("<status>failed</status>");
    expect(text).toContain(`Background command "Run the closure gate" ${UNKNOWN_SUMMARY_TAIL}`);
    expect(text).toContain("Check each output file");

    const reminderPart = store.savedParts.find(
      (part) =>
        part.metadata?.runtimeMessage?.source === "task_status" &&
        String(part.text).includes("<task-id>exec_interrupted</task-id>"),
    );
    expect(reminderPart).toBeDefined();
    expect(store.savedMessages.find((m) => m.id === reminderPart?.messageID)).toMatchObject({
      semantics: { kind: "system_reminder", uiVisibility: "hidden" },
    });
  });

  it("recognizes a structured background launch without parsing the receipt text", async () => {
    const text = (
      await firstTurnAfterResume({
        bash: [
          {
            taskId: "exec_structured",
            description: "Run the long build",
            output: "Command running in background.",
            metadata: {
              backgroundTask: { taskId: "exec_structured", outputFile: "/tmp/structured.log" },
            },
          },
        ],
      })
    ).text;
    expect(text).toContain("<task-id>exec_structured</task-id>");
    expect(text).toContain("<output-file>/tmp/structured.log</output-file>");
    expect(text).toContain(`Background command "Run the long build" ${UNKNOWN_SUMMARY_TAIL}`);
  });

  it("parses all four background receipt formats", async () => {
    const text = (
      await firstTurnAfterResume({
        bash: [
          {
            taskId: "exec_explicit",
            description: "Explicit background",
            output:
              "Command running in background with ID: exec_explicit. Output is being written to: /tmp/explicit.log. You will be notified when it completes. To check interim output, use Read on that file path.",
          },
          {
            taskId: "exec_assistant",
            description: "Assistant auto background",
            output:
              "Command exceeded the assistant-mode blocking budget (120s) and was moved to the background with ID: exec_assistant. It is still running \u2014 you will be notified when it completes. Output is being written to: /tmp/assistant.log. In assistant mode, delegate long-running work to a subagent or use run_in_background to keep this conversation responsive.",
          },
          {
            taskId: "exec_manual",
            description: "Manual background",
            output:
              "Command was manually backgrounded by user with ID: exec_manual. Output is being written to: /tmp/manual.log",
          },
          {
            taskId: "exec_timeout",
            description: "Timed out background",
            output:
              "Command did not complete within its 30s timeout and was moved to the background (ID: exec_timeout). Output is being written to: /tmp/timeout.log. You will be notified when it completes. To check interim output, use Read on that file path.",
          },
        ],
      })
    ).text;
    for (const taskId of ["exec_explicit", "exec_assistant", "exec_manual", "exec_timeout"]) {
      expect(text).toContain(`<task-id>${taskId}</task-id>`);
    }
    for (const outputFile of [
      "/tmp/explicit.log",
      "/tmp/assistant.log",
      "/tmp/manual.log",
      "/tmp/timeout.log",
    ]) {
      expect(text).toContain(`<output-file>${outputFile}</output-file>`);
    }
  });

  it("does not report a launch from this runtime", async () => {
    const text = (
      await firstTurnAfterResume({
        bash: [
          {
            taskId: "exec_current",
            launchedAt: Date.now(),
            output: explicitReceipt("exec_current", "/tmp/current.log"),
          },
        ],
      })
    ).text;
    expect(text).not.toContain("<task-id>exec_current</task-id>");
  });

  it("does not report a task that this runtime's registry still tracks", async () => {
    const registry = new InMemoryRuntimeTaskRegistry();
    registry.register({
      taskId: "exec_tracked",
      type: "local_bash",
      isBackgrounded: true,
      status: "running",
      startedAt: new Date(),
    } as never);
    const store = await seedStore({
      bash: [
        {
          taskId: "exec_tracked",
          output: explicitReceipt("exec_tracked", "/tmp/tracked.log"),
        },
      ],
    });
    const requests: ModelInputMessage[][] = [];
    const runtime = buildRuntime(store, requests, { runtimeTaskRegistry: registry });
    await runtime.resumeFromStore();
    await runtime.executeTurn("status?");
    expect(requestText(requests[0]!)).not.toContain("<task-id>exec_tracked</task-id>");
  });

  it("does not report a task whose terminal notification is already in the transcript", async () => {
    const store = await seedStore({
      bash: [
        {
          taskId: "exec_notified",
          output: explicitReceipt("exec_notified", "/tmp/notified.log"),
        },
      ],
      notifications: [{ taskId: "exec_notified" }],
    });
    const requests: ModelInputMessage[][] = [];
    const runtime = buildRuntime(store, requests);
    await runtime.resumeFromStore();
    await runtime.executeTurn("status?");
    const text = requestText(requests[0]!);
    expect(text.match(/<task-id>exec_notified<\/task-id>/g)).toHaveLength(1);
    expect(text).not.toContain("outcome is unknown");
  });

  it("reports a task that only had a parked interim notification", async () => {
    const text = (
      await firstTurnAfterResume({
        bash: [
          {
            taskId: "exec_parked",
            output: explicitReceipt("exec_parked", "/tmp/parked.log"),
          },
        ],
        notifications: [{ taskId: "exec_parked", status: "parked" }],
      })
    ).text;
    expect(text.match(/<task-id>exec_parked<\/task-id>/g)).toHaveLength(2);
    expect(text).toContain(UNKNOWN_SUMMARY_TAIL);
  });

  it("does not report a foreground Bash command", async () => {
    const text = (
      await firstTurnAfterResume({
        bash: [{ taskId: "exec_foreground", output: "all tests passed" }],
      })
    ).text;
    expect(text).not.toContain("<task-id>exec_foreground</task-id>");
    expect(text).not.toContain(UNKNOWN_HEADLINE);
  });

  it("does not repeat the notice after the next resume", async () => {
    const store = await seedStore({
      bash: [
        {
          taskId: "exec_interrupted",
          output: explicitReceipt("exec_interrupted", "/tmp/closure.log"),
        },
      ],
    });
    const requests: ModelInputMessage[][] = [];
    const first = buildRuntime(store, requests);
    await first.resumeFromStore();
    await first.executeTurn("first turn after crash");

    const second = buildRuntime(store, requests);
    await second.resumeFromStore();
    await second.executeTurn("second turn");

    const text = requestText(requests.at(-1)!);
    expect(text.match(/<task-id>exec_interrupted<\/task-id>/g)).toHaveLength(1);
    expect(text.match(new RegExp(UNKNOWN_SUMMARY_TAIL, "g"))).toHaveLength(1);
  });

  it("prefers the precise shutdown record and does not also emit an unknown-result notice", async () => {
    const text = (
      await firstTurnAfterResume({
        bash: [
          {
            taskId: "exec_precise",
            description: "Run the closure gate",
            output: explicitReceipt("exec_precise", "/tmp/launch.log"),
          },
        ],
        entries: [
          preciseNoticeEntry({
            taskId: "exec_precise",
            status: "cancelled",
            exitCode: 130,
            outputFile: "/tmp/precise.log",
          }),
        ],
      })
    ).text;
    expect(text).toContain(PRECISE_HEADLINE);
    expect(text).toContain("was stopped when the ZCode runtime shut down (exit code 130)");
    expect(text).toContain("<status>killed</status>");
    expect(text).toContain("<output-file>/tmp/precise.log</output-file>");
    expect(text.match(/<task-id>exec_precise<\/task-id>/g)).toHaveLength(1);
    expect(text).not.toContain("outcome is unknown");
  });

  it("ignores a stored shutdown record whose launch part is no longer in the active transcript", async () => {
    const text = (
      await firstTurnAfterResume({
        bash: [
          {
            taskId: "exec_rewound",
            omitPart: true,
            output: explicitReceipt("exec_rewound", "/tmp/rewound.log"),
          },
        ],
        entries: [
          preciseNoticeEntry({
            taskId: "exec_rewound",
            status: "cancelled",
            exitCode: 130,
            outputFile: "/tmp/rewound.log",
          }),
        ],
      })
    ).text;
    expect(text).not.toContain("<task-id>exec_rewound</task-id>");
    expect(text).not.toContain(PRECISE_HEADLINE);
  });

  it("records the precise terminal state when shutdown cancels a background Bash task", async () => {
    const store = await seedStore({
      bash: [
        {
          taskId: "exec_shutdown",
          description: "Run long command",
          command: "sleep 600",
          output: explicitReceipt("exec_shutdown", "/tmp/launch.log"),
        },
      ],
    });
    const registry = new InMemoryRuntimeTaskRegistry();
    registry.register({
      taskId: "exec_shutdown",
      type: "local_bash",
      isBackgrounded: true,
      status: "running",
      startedAt: new Date(OLD.launched),
      description: "Run long command",
      command: "sleep 600",
      parentToolCallId: "call-exec_shutdown",
    } as never);
    const executionPort = {
      async run() {
        throw new Error("unused");
      },
      async cancelBackgroundTask(taskId: string) {
        return {
          taskId,
          status: "cancelled",
          startedAt: new Date(OLD.launched),
          completedAt: new Date(OLD.updated),
          outputPath: "/tmp/shutdown.log",
          result: { exitCode: 130 },
        };
      },
    } as unknown as ExecutionPort;
    const requests: ModelInputMessage[][] = [];
    const runtime = buildRuntime(store, requests, {
      runtimeTaskRegistry: registry,
      executionPort,
    });
    runtime.beginShutdown();
    const result = await runtime.stopBackgroundTask("exec_shutdown", { initiator: "user" });
    expect(result).toMatchObject({ ok: true, status: "cancelled", taskId: "exec_shutdown" });

    const entry = [...store.entries.values()].find(
      (candidate) => candidate.type === SESSION_ENTRY_PREVIOUS_RUNTIME_BACKGROUND_NOTICE,
    );
    expect(entry).toMatchObject({
      id: "previous-runtime-background-notice:exec_shutdown",
      sessionID: PARENT_ID,
      type: SESSION_ENTRY_PREVIOUS_RUNTIME_BACKGROUND_NOTICE,
      data: {
        taskId: "exec_shutdown",
        status: "cancelled",
        exitCode: 130,
        outputFile: "/tmp/shutdown.log",
        toolCallId: "call-exec_shutdown",
        command: "sleep 600",
        description: "Run long command",
      },
    });

    // 重启后恢复：精确终态进入下一轮上下文。
    const restartedRequests: ModelInputMessage[][] = [];
    const restarted = buildRuntime(store, restartedRequests);
    await restarted.resumeFromStore();
    await restarted.executeTurn("What happened?");
    const text = requestText(restartedRequests[0]!);
    expect(text).toContain(PRECISE_HEADLINE);
    expect(text).toContain("<status>killed</status>");
    expect(text).toContain("(exit code 130)");
    expect(text).toContain("<output-file>/tmp/shutdown.log</output-file>");
    expect(text.match(/<task-id>exec_shutdown<\/task-id>/g)).toHaveLength(1);
    expect(text).not.toContain("outcome is unknown");
  });

  it("fills missing shutdown record fields from the registry and updates the same entry id", async () => {
    const store = await seedStore();
    const registry = new InMemoryRuntimeTaskRegistry();
    registry.register({
      taskId: "exec_completed",
      type: "local_bash",
      isBackgrounded: true,
      status: "completed",
      startedAt: new Date(OLD.launched),
      description: "Finished during shutdown",
      command: "pnpm build",
      parentToolCallId: "call-exec_completed",
      outputFile: "/tmp/completed.log",
      exitCode: 0,
    } as never);
    const requests: ModelInputMessage[][] = [];
    const runtime = buildRuntime(store, requests, { runtimeTaskRegistry: registry });
    await recordShutdownBackgroundTaskNotice.call(runtime, {
      taskId: "exec_completed",
      status: "completed",
    });
    await recordShutdownBackgroundTaskNotice.call(runtime, {
      taskId: "exec_completed",
      status: "completed",
      exitCode: 0,
      outputFile: "/tmp/completed.log",
    });
    expect(store.entries.size).toBe(1);
    const entry = store.entries.get("previous-runtime-background-notice:exec_completed");
    expect(entry).toMatchObject({
      data: {
        taskId: "exec_completed",
        status: "completed",
        exitCode: 0,
        outputFile: "/tmp/completed.log",
        toolCallId: "call-exec_completed",
        command: "pnpm build",
        description: "Finished during shutdown",
      },
    });
  });

  it("does not fail shutdown when the shutdown notice cannot be persisted", async () => {
    const store = await seedStore();
    const failingStore = {
      ...store,
      saveSessionEntry() {
        throw new Error("store closed");
      },
    };
    const requests: ModelInputMessage[][] = [];
    const runtime = buildRuntime(failingStore as unknown as typeof store, requests);
    await expect(
      recordShutdownBackgroundTaskNotice.call(runtime, {
        taskId: "exec_persist_failed",
        status: "cancelled",
      }),
    ).resolves.toBeUndefined();
  });

  it("still emits the unknown-result notice when stored shutdown records cannot be read", async () => {
    const store = await seedStore({
      bash: [
        {
          taskId: "exec_read_failed",
          output: explicitReceipt("exec_read_failed", "/tmp/read-failed.log"),
        },
      ],
    });
    const failingStore = {
      ...store,
      sessionEntries() {
        throw new Error("store unavailable");
      },
    };
    const requests: ModelInputMessage[][] = [];
    const runtime = buildRuntime(failingStore as unknown as typeof store, requests);
    const notice = await collectPreviousRuntimeBashInterruptions.call(
      runtime,
      await store.messages(),
    );
    expect(notice).toContain(UNKNOWN_HEADLINE);
    expect(notice).toContain("<task-id>exec_read_failed</task-id>");
  });

  it("does not record or report background Bash for a sealed subagent child", async () => {
    const store = await seedStore({
      bash: [
        {
          taskId: "exec_sealed",
          output: explicitReceipt("exec_sealed", "/tmp/sealed.log"),
        },
      ],
    });
    const registry = new InMemoryRuntimeTaskRegistry();
    registry.register({
      taskId: "exec_sealed",
      type: "local_bash",
      isBackgrounded: true,
      status: "running",
      startedAt: new Date(OLD.launched),
      description: "Sealed child command",
    } as never);
    const executionPort = {
      async run() {
        throw new Error("unused");
      },
      async cancelBackgroundTask(taskId: string) {
        return {
          taskId,
          status: "cancelled",
          startedAt: new Date(OLD.launched),
          completedAt: new Date(OLD.updated),
          outputPath: "/tmp/sealed.log",
        };
      },
    } as unknown as ExecutionPort;
    const requests: ModelInputMessage[][] = [];
    const runtime = buildRuntime(store, requests, {
      taskType: "subagent_child",
      runtimeTaskRegistry: registry,
      executionPort,
    });
    (
      runtime as unknown as { backgroundTaskNotificationsSealed: boolean }
    ).backgroundTaskNotificationsSealed = true;
    runtime.beginShutdown();
    await runtime.stopBackgroundTask("exec_sealed", { initiator: "user" });
    expect(store.entries.size).toBe(0);
    const notice = await collectPreviousRuntimeBashInterruptions.call(
      runtime,
      await store.messages(),
    );
    expect(notice).toBeUndefined();
    expect(requests).toHaveLength(0);
  });
});
