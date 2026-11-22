// 会话级子智能体覆盖的三态写入：具体选型 / 显式继承父模型（null）/ 清除（字段缺席）。
// 覆盖同时落 session entry（跨进程事实）与事件（投影事实），这里两者都验。
import { describe, expect, it } from "vitest";
import { SessionEventType, createSessionId, type SessionEvent } from "@zcode/contracts";
import { readSubagentModelSelectionOverridesEntry } from "../src/index.js";
import { createTestAgentRuntime } from "./test-agent-runtime.js";
import { createTestModelSelection } from "./test-model-selection.js";
import { createTestSessionEventStore } from "./test-event-store.js";
import { createRecordingSubagentSessionStore } from "./subagent-test-store.js";

const RUNTIME_CONFIG = {
  modelSelection: createTestModelSelection("test-provider/test-model"),
  titleGeneration: { enabled: false },
  workingDirectory: "/workspace/project",
};

const OVERRIDE_ENTRY_ID_SUFFIX = "runtime-subagent-model-overrides";

function createRuntime() {
  const sessionId = createSessionId("runtime-subagent-override");
  const eventStore = createTestSessionEventStore();
  const sessionStore = createRecordingSubagentSessionStore();
  const runtime = createTestAgentRuntime(sessionId, RUNTIME_CONFIG, { eventStore, sessionStore });
  const readEvents = async (): Promise<SessionEvent[]> =>
    (await eventStore.getEvents(sessionId)).filter(
      (event) => event.type === SessionEventType.SubagentModelOverrideChanged,
    );
  const readEntry = async () =>
    (await sessionStore.sessionEntries({ sessionID: sessionId })).find((entry) =>
      entry.id.endsWith(OVERRIDE_ENTRY_ID_SUFFIX),
    );
  return { sessionId, runtime, readEvents, readEntry };
}

describe("AgentRuntime session subagent model overrides", () => {
  it("persists a fixed selection and skips the duplicate write", async () => {
    const { runtime, readEvents, readEntry } = createRuntime();
    const selection = {
      providerId: "test-provider",
      modelId: "test-model-a",
      options: { reasoningLevel: "high" },
    };

    await expect(
      runtime.setSubagentModelSelectionOverride({
        agentName: "general-purpose",
        selection,
      }),
    ).resolves.toBe(true);
    expect(runtime.getSubagentModelSelectionOverride("general-purpose")).toEqual(selection);
    expect(runtime.listSubagentModelSelectionOverrides()).toEqual({
      "general-purpose": selection,
    });

    await expect(
      runtime.setSubagentModelSelectionOverride({
        agentName: "general-purpose",
        selection: { ...selection, options: { reasoningLevel: "high" } },
      }),
    ).resolves.toBe(false);
    expect(await readEvents()).toHaveLength(1);

    const entry = await readEntry();
    expect(entry?.type).toBe("runtime/subagent_model_overrides");
    expect(entry?.data).toEqual({ "general-purpose": selection });
  });

  it("keeps null as an explicit inherit-parent record", async () => {
    const { runtime, readEntry } = createRuntime();
    await runtime.setSubagentModelSelectionOverride({
      agentName: "Explore",
      selection: { providerId: "test-provider", modelId: "test-model-a" },
    });

    await expect(
      runtime.setSubagentModelSelectionOverride({ agentName: "Explore", selection: null }),
    ).resolves.toBe(true);

    expect(runtime.getSubagentModelSelectionOverride("Explore")).toBeNull();
    expect(runtime.listSubagentModelSelectionOverrides()).toEqual({ Explore: null });
    expect((await readEntry())?.data).toEqual({ Explore: null });
  });

  it("clears the override when selection is absent, and noops when there is nothing to clear", async () => {
    const { runtime, readEvents, readEntry } = createRuntime();
    await runtime.setSubagentModelSelectionOverride({
      agentName: "general-purpose",
      selection: { providerId: "test-provider", modelId: "test-model-a" },
    });

    await expect(
      runtime.setSubagentModelSelectionOverride({ agentName: "general-purpose" }),
    ).resolves.toBe(true);

    expect(runtime.getSubagentModelSelectionOverride("general-purpose")).toBeUndefined();
    expect(runtime.listSubagentModelSelectionOverrides()).toBeUndefined();
    expect((await readEntry())?.data).toEqual({});
    // 清除同样是一次可见变更，必须发布事件（投影按「字段缺席」删键）。
    expect(await readEvents()).toHaveLength(2);

    await expect(
      runtime.setSubagentModelSelectionOverride({ agentName: "general-purpose" }),
    ).resolves.toBe(false);
    expect(await readEvents()).toHaveLength(2);
  });
});

describe("readSubagentModelSelectionOverridesEntry", () => {
  it("skips malformed records instead of dropping the whole table", () => {
    const map = readSubagentModelSelectionOverridesEntry({
      "general-purpose": { providerId: "p", modelId: "m" },
      Explore: null,
      broken: { providerId: "p" },
      garbage: "nope",
    });

    expect(map && Object.fromEntries(map)).toEqual({
      "general-purpose": { providerId: "p", modelId: "m" },
      Explore: null,
    });
  });

  it("returns undefined for empty or non-object data", () => {
    expect(readSubagentModelSelectionOverridesEntry({})).toBeUndefined();
    expect(readSubagentModelSelectionOverridesEntry(null)).toBeUndefined();
    expect(readSubagentModelSelectionOverridesEntry([])).toBeUndefined();
    expect(readSubagentModelSelectionOverridesEntry({ broken: { modelId: "m" } })).toBeUndefined();
  });
});
