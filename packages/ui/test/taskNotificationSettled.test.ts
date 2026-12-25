import { describe, expect, it } from "vitest";
import type { SessionSummary } from "@zcode/shared/zcode-protocol-v4";
import { collectTerminalTaskNotificationPayloads } from "../src/lib/taskNotificationOrchestrator.js";

const formatMessage = ((descriptor: { id: string }, values?: Record<string, unknown>) =>
  values?.title ? `${descriptor.id}:${String(values.title)}` : descriptor.id) as never;

function summary(overrides: Partial<SessionSummary> = {}): SessionSummary {
  return {
    sessionId: "sess-1",
    workspaceId: "ws-1",
    title: "长任务",
    phase: "running",
    sessionEnded: false,
    hasBackgroundWork: false,
    lastActivityAt: 100,
    createdAt: 1,
    ...overrides,
  };
}

function collect(previous: SessionSummary, next: SessionSummary) {
  return collectTerminalTaskNotificationPayloads({
    previousBySessionId: new Map([[previous.sessionId, previous]]),
    sessions: [next],
    formatMessage,
  });
}

describe("桌面任务通知只在会话停稳后发一次", () => {
  it("普通回合结束且停稳：发一条完成通知", () => {
    const payloads = collect(
      summary(),
      summary({ phase: "completedSuccess", sessionEnded: true, settled: true }),
    );
    expect(payloads).toHaveLength(1);
    expect(payloads[0]).toMatchObject({
      taskId: "sess-1",
      status: "completed",
      title: "notification.completed",
    });
  });

  it("终态未停稳不发；随后同终态转停稳补发一次，重复停稳帧不重发", () => {
    const unsettled = summary({ phase: "completedSuccess", sessionEnded: true, settled: false });
    expect(collect(summary(), unsettled)).toEqual([]);
    const settled = summary({
      phase: "completedSuccess",
      sessionEnded: true,
      settled: true,
      lastActivityAt: 200,
    });
    expect(collect(unsettled, settled)).toHaveLength(1);
    const again = summary({
      phase: "completedSuccess",
      sessionEnded: true,
      settled: true,
      lastActivityAt: 300,
    });
    expect(collect(settled, again)).toEqual([]);
  });

  it("旧 CLI 缺 settled 时按现有摘要字段回退", () => {
    const busy = summary({
      phase: "completedSuccess",
      sessionEnded: true,
      hasBackgroundWork: true,
    });
    expect(collect(summary(), busy)).toEqual([]);
    const idle = summary({
      phase: "completedSuccess",
      sessionEnded: true,
      hasBackgroundWork: false,
    });
    expect(collect(busy, idle)).toHaveLength(1);
  });
});
