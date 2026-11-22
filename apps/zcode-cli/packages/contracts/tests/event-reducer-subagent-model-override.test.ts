// 会话级子智能体覆盖的三态归约：字段缺席 = 删除覆盖；null = 显式继承父模型。
// 这条区分是协议契约（见 packages/shared/spec/session-subagent-model-overrides.md），
// 用 JSON 往返构造事件，避免 createSessionEvent 在类型层吞掉「缺席」这一态。
import { describe, expect, it } from "vitest";
import { EventReducer } from "../src/events/event-reducer.js";
import { SessionEventType } from "../src/events/session.events.js";
import type { SessionEvent } from "../src/events/session.events.js";
import type { SessionId } from "../src/interfaces/shared.js";

const sessionId = "sess_override" as SessionId;
const fixedSelection = { providerId: "provider-a", modelId: "model-a" };

function overrideEvent(payload: Record<string, unknown>, timestamp: number): SessionEvent {
  return {
    type: SessionEventType.SubagentModelOverrideChanged,
    sessionId,
    timestamp,
    payload: { agentName: "general-purpose", source: "command", ...payload },
  } as SessionEvent;
}

describe("EventReducer: SubagentModelOverrideChanged", () => {
  it("sets a fixed selection", () => {
    const projection = new EventReducer().reduce([overrideEvent({ selection: fixedSelection }, 1)]);

    expect(projection.subagentModelSelectionOverrides).toEqual({
      "general-purpose": fixedSelection,
    });
  });

  it("keeps an explicit inherit-parent record when selection is null", () => {
    const projection = new EventReducer().reduce([
      overrideEvent({ selection: fixedSelection }, 1),
      overrideEvent({ selection: null }, 2),
    ]);

    expect(projection.subagentModelSelectionOverrides).toEqual({ "general-purpose": null });
  });

  it("deletes the key when selection is absent, and drops the field when the table empties", () => {
    const projection = new EventReducer().reduce([
      overrideEvent({ selection: fixedSelection }, 1),
      overrideEvent({}, 2),
    ]);

    expect(projection.subagentModelSelectionOverrides).toBeUndefined();
  });

  it("deleting one agent keeps the others", () => {
    const projection = new EventReducer().reduce([
      overrideEvent({ selection: fixedSelection }, 1),
      overrideEvent({ agentName: "Explore", selection: null }, 2),
      overrideEvent({}, 3),
    ]);

    expect(projection.subagentModelSelectionOverrides).toEqual({ Explore: null });
  });
});
