import { describe, expect, it } from "vitest";
import {
  isSessionSettled,
  type SessionSettledFacts,
} from "../src/zcode-protocol-v4/sessions-index.js";
import {
  collectMobilePushEvents,
  type MobilePushObservation,
} from "../src/web-remote-relay/domain/notification.js";

function settledFacts(overrides: Partial<SessionSettledFacts> = {}): SessionSettledFacts {
  return { phase: "completedSuccess", ...overrides };
}

function observation(overrides: Partial<MobilePushObservation> = {}): MobilePushObservation {
  return {
    sessionId: "sess-1",
    title: "任务",
    phase: "running",
    lastActivityAt: 1_700_000_000_000,
    ...overrides,
  };
}

describe("isSessionSettled", () => {
  it("只认终态；停稳字段在场时以 CLI 权威值为准", () => {
    expect(isSessionSettled(settledFacts({ phase: "running", settled: true }))).toBe(false);
    expect(isSessionSettled(settledFacts({ settled: true }))).toBe(true);
    expect(isSessionSettled(settledFacts({ settled: false }))).toBe(false);
  });

  it("旧 CLI 缺 settled 时按摘要现有字段回退", () => {
    expect(isSessionSettled(settledFacts())).toBe(true);
    expect(isSessionSettled(settledFacts({ hasBackgroundWork: true }))).toBe(false);
    expect(isSessionSettled(settledFacts({ hasCompactWork: true }))).toBe(false);
    expect(isSessionSettled(settledFacts({ runningSubagentCount: 1 }))).toBe(false);
    expect(
      isSessionSettled(
        settledFacts({
          workflowActivity: {
            runs: [{ runId: "run-1", status: "running", phases: [], agentsWorking: 1 }],
          },
        }),
      ),
    ).toBe(false);
    for (const goalStatus of ["active", "verifying", "notSatisfied"] as const) {
      expect(isSessionSettled(settledFacts({ goalStatus }))).toBe(false);
    }
    for (const goalStatus of ["paused", "verified", "failed"] as const) {
      expect(isSessionSettled(settledFacts({ goalStatus }))).toBe(true);
    }
    expect(
      isSessionSettled(
        settledFacts({
          pendingInteraction: { interactionId: "i1", kind: "permission" },
        }),
      ),
    ).toBe(false);
    expect(
      isSessionSettled(
        settledFacts({ pendingInteractionSummary: { permissionCount: 1, userInputCount: 0 } }),
      ),
    ).toBe(false);
  });
});

describe("collectMobilePushEvents 只在停稳时产任务完成/失败", () => {
  it("running→completedSuccess 且停稳：产一条 task_completed", () => {
    const events = collectMobilePushEvents(
      "ws-1",
      observation(),
      observation({ phase: "completedSuccess", settled: true }),
    );
    expect(events.map((event) => event.kind)).toEqual(["task_completed"]);
  });

  it("中间轮次结束不产事件；随后停稳补发一次且不重复", () => {
    const unsettled = observation({ phase: "completedSuccess", settled: false });
    expect(collectMobilePushEvents("ws-1", observation(), unsettled)).toEqual([]);
    const settled = observation({
      phase: "completedSuccess",
      settled: true,
      lastActivityAt: 1_700_000_100_000,
    });
    expect(collectMobilePushEvents("ws-1", unsettled, settled).map((event) => event.kind)).toEqual([
      "task_completed",
    ]);
    const later = observation({
      phase: "completedSuccess",
      settled: true,
      lastActivityAt: 1_700_000_200_000,
    });
    expect(collectMobilePushEvents("ws-1", settled, later)).toEqual([]);
  });

  it("失败终态同样按停稳判断，completedInterrupted 不产 task_completed", () => {
    const unsettledError = observation({ phase: "error", settled: false });
    expect(collectMobilePushEvents("ws-1", observation(), unsettledError)).toEqual([]);
    const settledError = observation({ phase: "error", settled: true });
    expect(
      collectMobilePushEvents("ws-1", unsettledError, settledError).map((event) => event.kind),
    ).toEqual(["task_failed"]);
    expect(
      collectMobilePushEvents(
        "ws-1",
        observation(),
        observation({ phase: "completedInterrupted", settled: true }),
      ),
    ).toEqual([]);
  });

  it("draft 直接落到终态不产任务完成事件", () => {
    expect(
      collectMobilePushEvents(
        "ws-1",
        observation({ phase: "draft" }),
        observation({ phase: "completedSuccess", settled: true }),
      ),
    ).toEqual([]);
  });

  it("旧 CLI 无 settled 时按摘要字段回退", () => {
    const busy = observation({ phase: "completedSuccess", hasBackgroundWork: true });
    expect(collectMobilePushEvents("ws-1", observation(), busy)).toEqual([]);
    const idle = observation({ phase: "completedSuccess", hasBackgroundWork: false });
    expect(collectMobilePushEvents("ws-1", busy, idle).map((event) => event.kind)).toEqual([
      "task_completed",
    ]);
  });
});
