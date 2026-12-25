import { describe, expect, it } from "vitest";
import type { ConversationRow } from "@zcode/shared/zcode-protocol-v4";
import {
  clearLandedPendingModelSwitchHint,
  clearPendingModelSwitchHint,
  isPendingModelSwitchLanded,
  recordPendingModelSwitchHint,
  updatePendingModelSwitchHint,
  type PendingModelSwitchHintMap,
  type PendingModelSwitchHintState,
} from "@/v4/composer/pendingModelSwitchHint.js";

const fromA = { provider: "provider-a", model: "model-a" };
const toB = { provider: "provider-b", model: "model-b" };

function timelineMarkerRow(rowId: number, toProvider: string, toModel: string): ConversationRow {
  return {
    rowId,
    turnId: "turn-1",
    createdAt: rowId,
    createdAtSeq: rowId,
    kind: "timelineMarker",
    marker: {
      type: "modelChange",
      fromProvider: "provider-a",
      fromModel: "model-a",
      toProvider,
      toModel,
      toThought: "high",
    },
  };
}

function userRow(rowId: number): ConversationRow {
  return {
    rowId,
    turnId: "turn-1",
    createdAt: rowId,
    createdAtSeq: rowId,
    kind: "userInput",
    text: "hello",
    origin: "realUser",
  };
}

/** 引导消费后的 userInput 行：guided=true 且携带提交时的冻结选型（core userInputSubmittedConfig）。 */
function guidedUserRow(
  rowId: number,
  selection: { providerId: string; modelId: string } | undefined,
): ConversationRow {
  return {
    ...userRow(rowId),
    text: "请继续",
    guided: true,
    ...(selection ? { modelSelection: selection } : {}),
  };
}

describe("recordPendingModelSwitchHint", () => {
  it("记录切换前模型与目标模型", () => {
    const hint = recordPendingModelSwitchHint(null, {
      from: fromA,
      fromThought: "high",
      to: toB,
      toLabel: "Provider B/model-b",
      baselineRowId: 3,
    });
    expect(hint).toEqual({
      from: fromA,
      fromThought: "high",
      to: toB,
      toLabel: "Provider B/model-b",
      baselineRowId: 3,
    });
  });

  it("链式切换保留第一次切换前的 from，只更新目标与基线", () => {
    const first = recordPendingModelSwitchHint(null, {
      from: fromA,
      fromThought: "high",
      to: toB,
      toLabel: "Provider B/model-b",
      baselineRowId: 3,
    })!;
    const second = recordPendingModelSwitchHint(first, {
      from: toB,
      fromThought: "low",
      to: { provider: "provider-c", model: "model-c" },
      toLabel: "Provider C/model-c",
      baselineRowId: 9,
    });
    expect(second).toEqual({
      // 与 runtime `existing?.fromModel ?? from` 同语义：撤回永远回到最初始的 A。
      from: fromA,
      fromThought: "high",
      to: { provider: "provider-c", model: "model-c" },
      toLabel: "Provider C/model-c",
      baselineRowId: 9,
    });
  });

  it("链式回到首个 from（原模型）时提示消失", () => {
    const first = recordPendingModelSwitchHint(null, {
      from: fromA,
      to: toB,
      toLabel: "Provider B/model-b",
      baselineRowId: 3,
    })!;
    expect(
      recordPendingModelSwitchHint(first, {
        from: toB,
        to: fromA,
        toLabel: "Provider A/model-a",
        baselineRowId: 5,
      }),
    ).toBeNull();
  });

  it("缺少可撤回的原模型时不生成提示", () => {
    expect(
      recordPendingModelSwitchHint(null, {
        from: null,
        to: toB,
        toLabel: "Provider B/model-b",
        baselineRowId: 0,
      }),
    ).toBeNull();
    expect(
      recordPendingModelSwitchHint(null, {
        from: { provider: "", model: "" },
        to: toB,
        toLabel: "Provider B/model-b",
        baselineRowId: 0,
      }),
    ).toBeNull();
  });

  it("same-model picker 噪声不生成提示", () => {
    expect(
      recordPendingModelSwitchHint(null, {
        from: fromA,
        to: fromA,
        toLabel: "Provider A/model-a",
        baselineRowId: 1,
      }),
    ).toBeNull();
  });
});

describe("isPendingModelSwitchLanded", () => {
  const hint: PendingModelSwitchHintState = {
    from: fromA,
    to: toB,
    toLabel: "Provider B/model-b",
    baselineRowId: 10,
  };

  it("基线之后出现匹配目标的 modelChange 分隔条即视为落定", () => {
    expect(
      isPendingModelSwitchLanded(hint, [
        userRow(9),
        timelineMarkerRow(11, "provider-b", "model-b"),
      ]),
    ).toBe(true);
  });

  it("基线之前的旧分隔条不触发清除", () => {
    expect(isPendingModelSwitchLanded(hint, [timelineMarkerRow(5, "provider-b", "model-b")])).toBe(
      false,
    );
  });

  it("目标身份不完全一致的分隔条不触发清除", () => {
    expect(isPendingModelSwitchLanded(hint, [timelineMarkerRow(11, "provider-b", "model-x")])).toBe(
      false,
    );
    expect(isPendingModelSwitchLanded(hint, [timelineMarkerRow(11, "provider-x", "model-b")])).toBe(
      false,
    );
  });

  it("普通用户消息行不触发清除（切换未落定前的新轮不属于清除条件）", () => {
    expect(isPendingModelSwitchLanded(hint, [userRow(11), userRow(12)])).toBe(false);
  });

  it("引导消费后提交选型匹配的行视为落定（引导不产分隔条）", () => {
    expect(
      isPendingModelSwitchLanded(hint, [
        userRow(9),
        guidedUserRow(11, { providerId: "provider-b", modelId: "model-b" }),
      ]),
    ).toBe(true);
  });

  it("基线之前的引导行不触发清除", () => {
    expect(
      isPendingModelSwitchLanded(hint, [
        guidedUserRow(5, { providerId: "provider-b", modelId: "model-b" }),
      ]),
    ).toBe(false);
  });

  it("引导提交的是旧模型（排队时冻结）时提示保留——引导实际没用新模型", () => {
    expect(
      isPendingModelSwitchLanded(hint, [
        guidedUserRow(11, { providerId: "provider-a", modelId: "model-a" }),
      ]),
    ).toBe(false);
    expect(isPendingModelSwitchLanded(hint, [guidedUserRow(11, undefined)])).toBe(false);
  });

  it("非引导的普通行即便带匹配选型也不触发清除", () => {
    expect(
      isPendingModelSwitchLanded(hint, [
        {
          ...userRow(11),
          modelSelection: { providerId: "provider-b", modelId: "model-b" },
        },
      ]),
    ).toBe(false);
  });

  it("没有提示或空窗口时为 false", () => {
    expect(isPendingModelSwitchLanded(null, [timelineMarkerRow(11, "provider-b", "model-b")])).toBe(
      false,
    );
    expect(isPendingModelSwitchLanded(hint, [])).toBe(false);
  });
});

describe("按会话索引的弱提示缓存", () => {
  it("切到别的会话再切回来，原会话未落定的提示与撤回信息仍在", () => {
    let hints: PendingModelSwitchHintMap = new Map();
    hints = updatePendingModelSwitchHint(hints, "session-a", {
      from: fromA,
      fromThought: "high",
      to: toB,
      toLabel: "Provider B/model-b",
      baselineRowId: 3,
    });
    // 切到 B（无提示）再切回 A
    expect(hints.get("session-b") ?? null).toBeNull();
    const hintA = hints.get("session-a");
    expect(hintA).toEqual({
      from: fromA,
      fromThought: "high",
      to: toB,
      toLabel: "Provider B/model-b",
      baselineRowId: 3,
    });
    expect(
      isPendingModelSwitchLanded(hintA ?? null, [timelineMarkerRow(11, "provider-b", "model-b")]),
    ).toBe(true);
  });

  it("两个会话的提示互相独立，互不覆盖", () => {
    let hints: PendingModelSwitchHintMap = new Map();
    hints = updatePendingModelSwitchHint(hints, "session-a", {
      from: fromA,
      to: toB,
      toLabel: "Provider B/model-b",
      baselineRowId: 3,
    });
    hints = updatePendingModelSwitchHint(hints, "session-b", {
      from: toB,
      to: { provider: "provider-c", model: "model-c" },
      toLabel: "Provider C/model-c",
      baselineRowId: 7,
    });
    expect(hints.get("session-a")?.to).toEqual(toB);
    expect(hints.get("session-b")?.to).toEqual({ provider: "provider-c", model: "model-c" });
  });

  it("落定或撤回只清除对应会话的提示", () => {
    let hints: PendingModelSwitchHintMap = new Map();
    hints = updatePendingModelSwitchHint(hints, "session-a", {
      from: fromA,
      to: toB,
      toLabel: "Provider B/model-b",
      baselineRowId: 3,
    });
    hints = updatePendingModelSwitchHint(hints, "session-b", {
      from: fromA,
      to: toB,
      toLabel: "Provider B/model-b",
      baselineRowId: 5,
    });
    hints = clearLandedPendingModelSwitchHint(hints, "session-a", [
      timelineMarkerRow(11, "provider-b", "model-b"),
    ]);
    expect(hints.get("session-a") ?? null).toBeNull();
    expect(hints.get("session-b")?.baselineRowId).toBe(5);
    hints = updatePendingModelSwitchHint(hints, "session-b", {
      from: toB,
      to: fromA,
      toLabel: "Provider A/model-a",
      baselineRowId: 6,
    });
    expect(hints.get("session-b") ?? null).toBeNull();
  });

  it("自动 fallback 清除指定会话提示，不影响其它会话", () => {
    let hints: PendingModelSwitchHintMap = new Map();
    hints = updatePendingModelSwitchHint(hints, "session-a", {
      from: fromA,
      to: toB,
      toLabel: "Provider B/model-b",
      baselineRowId: 3,
    });
    hints = updatePendingModelSwitchHint(hints, "session-b", {
      from: fromA,
      to: toB,
      toLabel: "Provider B/model-b",
      baselineRowId: 3,
    });
    hints = clearPendingModelSwitchHint(hints, "session-a");
    expect(hints.get("session-a") ?? null).toBeNull();
    expect(hints.get("session-b")?.to).toEqual(toB);
  });

  it("草稿态没有会话身份时不记录提示", () => {
    let hints: PendingModelSwitchHintMap = new Map();
    for (const id of [null, undefined, ""]) {
      hints = updatePendingModelSwitchHint(hints, id, {
        from: fromA,
        to: toB,
        toLabel: "Provider B/model-b",
        baselineRowId: 0,
      });
    }
    expect(hints.size).toBe(0);
  });
});
