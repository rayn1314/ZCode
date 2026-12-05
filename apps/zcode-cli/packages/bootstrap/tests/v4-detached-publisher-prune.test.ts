// Detached subagent child publisher 回收（v4-gateway）。
//
// 覆盖 spec: bootstrap/spec/v4-detached-publisher-and-event-retention.md §2：
// - 非终态 + idle 超时 + 无订阅者 → 释放（崩溃/parked 的 child 永远没有 TurnComplete）
// - 有订阅者 → 不释放
// - detachedLive 超硬上限 → 按最久无活动释放回 80%
// - 已终态但不足 grace → 不释放（既有语义）
// - 堆压力采样收紧 idle TTL（注入假采样器，不真的吃内存）
import { describe, expect, it } from "vitest";
import type {
  EventId,
  SessionEvent,
  SessionEventType as SessionEventTypeUnion,
  SessionId,
  TraceId,
  TurnId,
} from "@zcode/contracts";
import { SessionEventType } from "@zcode/contracts";
import {
  ConversationV4Gateway,
  type ConversationV4GatewayOptions,
  type V4GatewayHost,
} from "../src/zcode-protocol-v4/index.js";

class EventLog {
  private seq = 0;
  constructor(private readonly sessionId: string) {}
  push(type: SessionEventTypeUnion, payload: unknown, turnId?: string): SessionEvent {
    this.seq += 1;
    return {
      id: `event-${this.sessionId}-${this.seq}` as EventId,
      sessionId: this.sessionId as SessionId,
      turnId: turnId as TurnId | undefined,
      type,
      timestamp: new Date(1_700_000_000_000 + this.seq * 1000),
      traceId: "trace-1" as TraceId,
      sequenceNumber: this.seq,
      payload,
    } as SessionEvent;
  }
}

interface PruneHost extends V4GatewayHost {
  sessions: Set<string>;
  logs: Array<{ event: string; fields: Record<string, unknown> }>;
}

function makeHost(overrides: Partial<V4GatewayHost> = {}): PruneHost {
  const host: PruneHost = {
    sessions: new Set<string>(),
    logs: [],
    sessionExists: (sessionId) => host.sessions.has(sessionId),
    emitWireFrame: () => {},
    executeCommand: async () => undefined,
    onInfo: (event, fields) => {
      host.logs.push({ event, fields });
    },
    ...overrides,
  };
  return host;
}

function makeGateway(
  host: V4GatewayHost,
  options: ConversationV4GatewayOptions = {},
): ConversationV4Gateway {
  return new ConversationV4Gateway(host, {
    now: () => 1_700_000_999_000,
    createLogEpoch: () => "epoch-1",
    ...options,
  });
}

/** 注册一个 child 并让它进入一个未终态的 turn（父 runtime 转发 child 事件）。 */
function registerRunningChild(
  gateway: ConversationV4Gateway,
  host: V4GatewayHost,
  childId: string,
  parentId = "session-1",
): void {
  const log = new EventLog(childId);
  gateway.ingestDetachedLiveSession(
    childId,
    log.push(SessionEventType.SessionCreated, { mode: "default", contextWindow: 200_000 }),
    parentId,
  );
  gateway.ingestDetachedLiveSession(
    childId,
    log.push(SessionEventType.TurnStarted, { turnNumber: 1, input: "child task" }, "turn-1"),
    parentId,
  );
  // 父会话本身在册，child 没有自己的 record。
  host.sessions.add(parentId);
}

function registerTerminalChild(
  gateway: ConversationV4Gateway,
  host: V4GatewayHost,
  childId: string,
  parentId = "session-1",
): void {
  const log = new EventLog(childId);
  gateway.ingestDetachedLiveSession(
    childId,
    log.push(SessionEventType.SessionCreated, { mode: "default", contextWindow: 200_000 }),
    parentId,
  );
  gateway.ingestDetachedLiveSession(
    childId,
    log.push(SessionEventType.TurnStarted, { turnNumber: 1, input: "child task" }, "turn-1"),
    parentId,
  );
  gateway.ingestDetachedLiveSession(
    childId,
    log.push(
      SessionEventType.TurnComplete,
      { duration: 1, response: "done", resultType: "success", tokenCount: 1, toolCallCount: 0 },
      "turn-1",
    ),
    parentId,
  );
  host.sessions.add(parentId);
}

describe("detached child publisher prune", () => {
  it("非终态 + idle 超过 TTL + 无订阅者 → 释放，并记 idle 原因", () => {
    const host = makeHost();
    const gateway = makeGateway(host);
    registerRunningChild(gateway, host, "child-idle");
    expect(gateway.collectMemoryDiagnostics()).toMatchObject({ detachedLive: 1 });

    // 未到 TTL 不释放。
    expect(gateway.pruneDetachedChildPublishers(Date.now() + 60_000)).toBe(0);
    expect(gateway.collectMemoryDiagnostics()).toMatchObject({ publishers: 1, detachedLive: 1 });

    // 超过默认 10 分钟：abandoned，主动释放。
    expect(gateway.pruneDetachedChildPublishers(Date.now() + 11 * 60_000)).toBe(1);
    expect(gateway.collectMemoryDiagnostics()).toMatchObject({
      detachedLive: 0,
      detachedPrunedIdle: 1,
      detachedPrunedTerminal: 0,
    });
    expect(host.logs.map((entry) => entry.fields.reason)).toContain("idle");
  });

  it("非终态 + idle 超时但有订阅者 → 不释放", async () => {
    const host = makeHost();
    const gateway = makeGateway(host);
    registerRunningChild(gateway, host, "child-watched");
    const { ack } = await gateway.subscribe({
      topic: "conversation/child-watched",
      connectionId: "conn-1",
      clientMode: "desktop-continuous",
    });

    expect(gateway.pruneDetachedChildPublishers(Date.now() + 11 * 60_000)).toBe(0);
    expect(gateway.collectMemoryDiagnostics()).toMatchObject({ detachedLive: 1 });

    gateway.unsubscribe({
      topic: "conversation/child-watched",
      subscriptionId: ack.subscriptionId,
      connectionId: "conn-1",
    });
    expect(gateway.pruneDetachedChildPublishers(Date.now() + 11 * 60_000)).toBe(1);
  });

  it("detachedLive 超硬上限 → 按最久无活动释放回上限的 80%", () => {
    const host = makeHost();
    const gateway = makeGateway(host, {
      detachedChildMaxCount: 5,
      detachedChildIdleTtlMs: 10 * 60_000,
    });
    for (let index = 0; index < 8; index += 1) {
      registerRunningChild(gateway, host, `child-${index}`);
    }
    expect(gateway.collectMemoryDiagnostics()).toMatchObject({ detachedLive: 8 });

    // 上限 5 → 目标 4（floor(5 * 0.8)），释放 4 个最久无活动的 child。
    expect(gateway.pruneDetachedChildPublishers(Date.now())).toBe(4);
    expect(gateway.collectMemoryDiagnostics()).toMatchObject({
      detachedLive: 4,
      detachedPrunedCap: 4,
    });
    expect(host.logs.map((entry) => entry.fields.reason)).toContain("cap");
  });

  it("已终态但不足 120s grace → 不释放（既有语义不变）", () => {
    const host = makeHost();
    const gateway = makeGateway(host);
    registerTerminalChild(gateway, host, "child-terminal");
    expect(gateway.collectMemoryDiagnostics()).toMatchObject({ detachedTerminal: 1 });

    expect(gateway.pruneDetachedChildPublishers(Date.now() + 60_000)).toBe(0);
    expect(gateway.pruneDetachedChildPublishers(Date.now() + 180_000)).toBe(1);
    expect(gateway.collectMemoryDiagnostics()).toMatchObject({
      detachedPrunedTerminal: 1,
      detachedPrunedIdle: 0,
    });
  });

  it("堆压力超过阈值 → idle TTL 收紧到 60s（注入假采样器）", () => {
    const host = makeHost();
    const gateway = makeGateway(host, { heapPressureRatio: () => 0.95 });
    registerRunningChild(gateway, host, "child-pressure");

    // 90s < 默认 10 分钟，但 > 压力态 60s。
    expect(gateway.pruneDetachedChildPublishers(Date.now() + 90_000)).toBe(1);
    expect(gateway.collectMemoryDiagnostics()).toMatchObject({
      detachedPrunedPressure: 1,
      detachedPrunedIdle: 0,
    });
    expect(host.logs.map((entry) => entry.fields.reason)).toContain("pressure");
  });

  it("堆压力低于阈值时 90s 不释放", () => {
    const host = makeHost();
    const gateway = makeGateway(host, { heapPressureRatio: () => 0.4 });
    registerRunningChild(gateway, host, "child-unpressured");

    expect(gateway.pruneDetachedChildPublishers(Date.now() + 90_000)).toBe(0);
    expect(gateway.collectMemoryDiagnostics()).toMatchObject({ detachedLive: 1 });
  });
});
