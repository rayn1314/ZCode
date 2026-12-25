import { afterEach, describe, expect, it, vi } from "vitest";
import { COORDINATION_SUBSCRIBER_SCOPE } from "@zcode/shared";
import {
  encodeTopicWireFrames,
  measureTopicNotificationEnvelopeBytes,
  sessionsIndexTopic,
  sessionsIndexTopicWireCandidateSchema,
  type SessionSummary,
  type SessionsIndexTopicFrame,
  type SessionsIndexTopicWireCandidate,
} from "@zcode/shared/zcode-protocol-v4";
import { CoordinationDeliveryEngine } from "../src/session-coordination/delivery.js";
import { HumanEscalationNotifier } from "../src/session-coordination/escalation.js";
import { createSessionCoordinationRuntime } from "../src/session-coordination/runtime.js";
import {
  createCoordinationWatcher,
  type CoordinationWatcherSummaryChange,
} from "../src/session-coordination/watcher.js";
import {
  createCoordinationFixture,
  FIXTURE_GROUP_ID,
  FIXTURE_LEADER,
  FIXTURE_MEMBER,
  FIXTURE_NOW,
  FIXTURE_WORKSPACE,
  type CoordinationTestFixture,
} from "./coordination-test-support.js";

const TARGET = { workspacePath: FIXTURE_WORKSPACE };
const TOPIC = sessionsIndexTopic(FIXTURE_WORKSPACE);
const OWN_SUB = "sub-session-coordination-1";
const FOREIGN_SUB = "sub-task-index-1";

function makeSummary(sessionId: string, overrides: Partial<SessionSummary> = {}): SessionSummary {
  return {
    sessionId,
    workspaceId: FIXTURE_WORKSPACE,
    title: sessionId,
    phase: "draft",
    sessionEnded: false,
    hasBackgroundWork: false,
    lastActivityAt: FIXTURE_NOW,
    createdAt: FIXTURE_NOW,
    ...overrides,
  };
}

function snapshotFrame(
  subscriptionId: string,
  sessions: SessionSummary[],
  toSeq = 1,
  logEpoch = "epoch-1",
): SessionsIndexTopicFrame {
  return {
    topic: TOPIC,
    subscriptionId,
    fromSeq: 0,
    toSeq,
    sentAt: FIXTURE_NOW,
    payload: {
      kind: "snapshot",
      snapshot: {
        protocolVersion: 1,
        workspaceId: FIXTURE_WORKSPACE,
        logEpoch,
        sessions,
      },
    },
  };
}

type IndexDelta =
  | { op: "session.upserted"; session: SessionSummary }
  | { op: "session.removed"; sessionId: string };

function deltaFrame(
  subscriptionId: string,
  fromSeq: number,
  toSeq: number,
  deltas: IndexDelta[],
): SessionsIndexTopicFrame {
  return {
    topic: TOPIC,
    subscriptionId,
    fromSeq,
    toSeq,
    sentAt: FIXTURE_NOW,
    payload: { kind: "deltas", deltas },
  };
}

/** 走真实 TopicWireFrameAssembler 编码管线：小 maxPhysicalFrameBytes 强制产分片。 */
function encodeWires(
  frame: SessionsIndexTopicFrame,
  deliveryKind: "initial" | "online" | "recovery",
  maxPhysicalFrameBytes = 4096,
): SessionsIndexTopicWireCandidate[] {
  return encodeTopicWireFrames(frame, {
    deliveryKind,
    topic: frame.topic,
    subscriptionId: frame.subscriptionId,
    logicalFrameId: `logical-${frame.subscriptionId}-${frame.toSeq}-${deliveryKind}`,
    logicalFrameOrdinal: frame.toSeq,
    maxPhysicalFrameBytes,
    measurePhysicalFrameBytes: (wire) => measureTopicNotificationEnvelopeBytes(wire).maxBytes,
  }).map((wire) => sessionsIndexTopicWireCandidateSchema.parse(wire));
}

function emitWires(agent: FakeAgent, wires: SessionsIndexTopicWireCandidate[]): void {
  for (const wire of wires) agent.emitFrame(wire);
}

function settle(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

interface FakeAgent {
  subscribeSessionsIndexV4: ReturnType<typeof vi.fn>;
  resyncSessionsIndexV4: ReturnType<typeof vi.fn>;
  unsubscribeSessionsIndexV4: ReturnType<typeof vi.fn>;
  onDynamicSessionsIndexFrame: ReturnType<typeof vi.fn>;
  readSessionEvents: ReturnType<typeof vi.fn>;
  onAgentRuntimeLifecycle: ReturnType<typeof vi.fn>;
  onAgentRuntimeExited: ReturnType<typeof vi.fn>;
  emitFrame(wire: SessionsIndexTopicWireCandidate): void;
  emitLifecycle(state: "available" | "unavailable", generation: number): void;
  resolvePendingAck(ack: { subscriptionId: string; logEpoch: string; mode: string }): void;
  hasPendingAck(): boolean;
}

function createFakeAgent(options: { holdAck?: boolean } = {}): FakeAgent {
  const frameListeners = new Set<(frame: SessionsIndexTopicWireCandidate) => void>();
  const lifecycleListeners = new Set<(event: never) => void>();
  let pendingAck:
    | ((ack: { subscriptionId: string; logEpoch: string; mode: string }) => void)
    | null = null;
  let subscribeCount = 0;

  return {
    subscribeSessionsIndexV4: vi.fn(async () => {
      subscribeCount += 1;
      const ack = {
        subscriptionId: `${OWN_SUB}-gen${subscribeCount}`,
        logEpoch: "epoch-1",
        mode: "snapshot",
      };
      if (options.holdAck) {
        return new Promise((resolve) => {
          pendingAck = resolve;
        });
      }
      return { ack };
    }),
    resyncSessionsIndexV4: vi.fn(async (params: { subscriptionId: string }) => ({
      ack: { subscriptionId: params.subscriptionId, mode: "snapshot" },
    })),
    unsubscribeSessionsIndexV4: vi.fn(async () => undefined),
    onDynamicSessionsIndexFrame: vi.fn(
      () => (listener: (frame: SessionsIndexTopicWireCandidate) => void) => {
        frameListeners.add(listener);
        return () => frameListeners.delete(listener);
      },
    ),
    readSessionEvents: vi.fn(async () => []),
    onAgentRuntimeLifecycle: vi.fn((listener: (event: never) => void) => {
      lifecycleListeners.add(listener);
      return () => lifecycleListeners.delete(listener);
    }),
    onAgentRuntimeExited: vi.fn(() => () => undefined),
    emitFrame(wire) {
      for (const listener of frameListeners) listener(wire);
    },
    emitLifecycle(state, generation) {
      const event = {
        workspacePath: FIXTURE_WORKSPACE,
        workspaceKey: FIXTURE_WORKSPACE,
        state,
        runtimeIdentity: {
          generation,
          identity: `runtime-gen-${generation}`,
          workspaceKey: FIXTURE_WORKSPACE,
        },
      } as never;
      for (const listener of lifecycleListeners) listener(event);
    },
    resolvePendingAck(ack) {
      const resolve = pendingAck;
      pendingAck = null;
      if (!resolve) throw new Error("没有待 resolve 的 subscribe ACK");
      resolve(ack);
    },
    hasPendingAck() {
      return pendingAck !== null;
    },
  };
}

let fixture: CoordinationTestFixture | undefined;
let watcher: ReturnType<typeof createCoordinationWatcher> | undefined;
let runtime: ReturnType<typeof createSessionCoordinationRuntime> | undefined;

afterEach(async () => {
  if (runtime) await runtime.dispose();
  watcher?.dispose();
  runtime = undefined;
  watcher = undefined;
  fixture?.close();
  fixture = undefined;
});

describe("MemberWatcher：订阅隔离、ACK 前 staging 与组帧管线", () => {
  it("所有 subscribe/resync/readSessionEvents/unsubscribe 入参固定现有 runtime 与统筹作用域", async () => {
    const agent = createFakeAgent();
    watcher = createCoordinationWatcher({
      agentService: agent as never,
      fallbackIntervalMs: 60_000,
      now: () => FIXTURE_NOW,
    });
    watcher.watchWorkspace(TARGET);
    await settle();

    expect(agent.subscribeSessionsIndexV4).toHaveBeenCalledTimes(1);
    expect(agent.subscribeSessionsIndexV4.mock.calls[0]?.[0]).toMatchObject({
      subscriberScope: COORDINATION_SUBSCRIBER_SCOPE,
      runtimePolicy: "existing-only",
      visibility: "background",
    });

    const subId = (await agent.subscribeSessionsIndexV4.mock.results[0]!.value).ack
      .subscriptionId as string;
    emitWires(agent, encodeWires(snapshotFrame(subId, [makeSummary(FIXTURE_MEMBER)]), "initial"));
    await settle();

    // 断序增量帧触发 resync，入参必须带 existing-only；不因断序启动新 runtime。
    emitWires(agent, encodeWires(deltaFrame(subId, 99, 100, []), "online"));
    await settle();
    expect(agent.resyncSessionsIndexV4).toHaveBeenCalledTimes(1);
    expect(agent.resyncSessionsIndexV4.mock.calls[0]?.[0]).toMatchObject({
      subscriptionId: subId,
      runtimePolicy: "existing-only",
      forceSnapshot: true,
    });

    await watcher.readSessionEvents(TARGET, FIXTURE_MEMBER, 7);
    expect(agent.readSessionEvents).toHaveBeenCalledWith({
      workspacePath: FIXTURE_WORKSPACE,
      sessionId: FIXTURE_MEMBER,
      afterSeq: 7,
      runtimePolicy: "existing-only",
    });

    await watcher.resubscribe(TARGET);
    await settle();
    expect(agent.unsubscribeSessionsIndexV4.mock.calls[0]?.[0]).toMatchObject({
      subscriptionId: subId,
      runtimePolicy: "existing-only",
    });
    expect(agent.subscribeSessionsIndexV4).toHaveBeenCalledTimes(2);
    for (const call of agent.subscribeSessionsIndexV4.mock.calls) {
      expect(call[0]).toMatchObject({
        subscriberScope: COORDINATION_SUBSCRIBER_SCOPE,
        runtimePolicy: "existing-only",
      });
    }
  });

  it("foreign subscriptionId 与异 topic 帧直接丢弃，不触发 resync 或退订对方", async () => {
    const agent = createFakeAgent();
    const changes: CoordinationWatcherSummaryChange[] = [];
    watcher = createCoordinationWatcher({
      agentService: agent as never,
      onSummariesChanged: (input) => {
        changes.push(...input.changes);
      },
      fallbackIntervalMs: 60_000,
      now: () => FIXTURE_NOW,
    });
    watcher.watchWorkspace(TARGET);
    await settle();
    const subId = (await agent.subscribeSessionsIndexV4.mock.results[0]!.value).ack
      .subscriptionId as string;

    emitWires(agent, encodeWires(snapshotFrame(subId, [makeSummary(FIXTURE_MEMBER)]), "initial"));
    await settle();
    changes.length = 0;

    // 另一消费者（task-index scope）发同 topic、异 subscriptionId 的 snapshot 与断序 delta。
    emitWires(
      agent,
      encodeWires(snapshotFrame(FOREIGN_SUB, [makeSummary("sess-foreign")]), "online"),
    );
    emitWires(agent, encodeWires(deltaFrame(FOREIGN_SUB, 500, 501, []), "online"));
    emitWires(
      agent,
      encodeWires(snapshotFrame(subId, [makeSummary("sess-other-topic")]), "online").map(
        (wire) =>
          ({ ...wire, topic: "sessions-index/other-workspace" }) as SessionsIndexTopicWireCandidate,
      ),
    );
    await settle();

    expect(agent.resyncSessionsIndexV4).not.toHaveBeenCalled();
    expect(agent.unsubscribeSessionsIndexV4).not.toHaveBeenCalled();
    expect(changes).toEqual([]);
    expect([...watcher.getSummaries(TARGET).keys()]).toEqual([FIXTURE_MEMBER]);
  });

  it("ACK 前 staging 回放：拼片只消费本 subscriptionId 的完整帧，foreign 片被丢弃", async () => {
    const agent = createFakeAgent({ holdAck: true });
    const changes: CoordinationWatcherSummaryChange[] = [];
    watcher = createCoordinationWatcher({
      agentService: agent as never,
      onSummariesChanged: (input) => {
        changes.push(...input.changes);
      },
      fallbackIntervalMs: 60_000,
      now: () => Date.now(),
    });
    watcher.watchWorkspace(TARGET);
    await settle();
    expect(agent.hasPendingAck()).toBe(true);

    const ownFrame = snapshotFrame(
      OWN_SUB,
      [
        makeSummary(FIXTURE_MEMBER, { title: "x".repeat(8000) }),
        makeSummary("sess-other", { phase: "running", title: "y".repeat(8000) }),
      ],
      1,
    );
    const ownWires = encodeWires(ownFrame, "initial", 8192);
    expect(ownWires.length).toBeGreaterThan(1);
    const foreignWires = encodeWires(
      snapshotFrame(FOREIGN_SUB, [makeSummary("sess-foreign", { title: "z".repeat(8000) })], 1),
      "initial",
      8192,
    );
    expect(foreignWires.length).toBeGreaterThan(1);

    // 同一 read 内 ACK 尚未 resolve：先发 foreign 片，再发本订阅全部分片。
    for (const wire of [foreignWires[0]!, ...ownWires, ...foreignWires.slice(1)]) {
      agent.emitFrame(wire);
    }
    expect(changes).toEqual([]);
    expect(watcher.getSummaries(TARGET).size).toBe(0);

    agent.resolvePendingAck({
      ack: { subscriptionId: OWN_SUB, logEpoch: "epoch-1", mode: "snapshot" },
    });
    await settle();

    expect(changes.map((change) => change.sessionId).sort()).toEqual(
      [FIXTURE_MEMBER, "sess-other"].sort(),
    );
    expect(changes.every((change) => change.baseline)).toBe(true);
    expect(watcher.getSummaries(TARGET).has("sess-foreign")).toBe(false);
    expect([...watcher.getSummaries(TARGET).keys()].sort()).toEqual(
      [FIXTURE_MEMBER, "sess-other"].sort(),
    );

    // ACK 后增量同样经 assembler 拼片且限本 subscriptionId。
    changes.length = 0;
    const onlineFrame = deltaFrame(OWN_SUB, 1, 2, [
      {
        op: "session.upserted",
        session: makeSummary(FIXTURE_MEMBER, { phase: "running", title: "r".repeat(8000) }),
      },
    ]);
    const onlineWires = encodeWires(onlineFrame, "online", 8192);
    expect(onlineWires.length).toBeGreaterThan(1);
    for (const wire of onlineWires.slice(0, -1)) agent.emitFrame(wire);
    await settle();
    expect(changes).toEqual([]);
    agent.emitFrame(onlineWires.at(-1)!);
    await settle();
    expect(changes).toHaveLength(1);
    expect(changes[0]).toMatchObject({ sessionId: FIXTURE_MEMBER, baseline: false });
    expect(watcher.getSummary(TARGET, FIXTURE_MEMBER)?.phase).toBe("running");
  });

  it("首帧基线存量 completedSuccess 组员不写 E5 知会卡，后续真实迁移才产生", async () => {
    fixture = createCoordinationFixture();
    const agent = createFakeAgent();
    const human = new HumanEscalationNotifier({ repo: fixture.repo, now: () => FIXTURE_NOW });
    const delivery = new CoordinationDeliveryEngine({
      repo: fixture.repo,
      agent: agent as never,
      tasks: { resumeTask: vi.fn(async () => undefined) },
      human,
      now: () => FIXTURE_NOW,
      isSessionRunning: () => true,
    });
    watcher = createCoordinationWatcher({
      agentService: agent as never,
      onSummariesChanged: (input) => {
        void runtime?.handleSummaryChange(input.target, input.changes);
      },
      fallbackIntervalMs: 60_000,
      now: () => FIXTURE_NOW,
    });
    runtime = createSessionCoordinationRuntime({
      repo: fixture.repo,
      watcher,
      delivery,
      human,
      coordinationEnabled: () => true,
      autoTimers: false,
      now: () => FIXTURE_NOW,
    });
    await fixture.repo.createGroup({
      groupId: FIXTURE_GROUP_ID,
      title: "协调组",
      workspaceKey: "ws-key",
      workspacePath: FIXTURE_WORKSPACE,
      leaderSessionId: FIXTURE_LEADER,
      now: FIXTURE_NOW,
    });
    await fixture.repo.upsertMember(FIXTURE_GROUP_ID, { sessionId: FIXTURE_MEMBER }, FIXTURE_NOW);
    await runtime.tickOnce();

    const subId = (await agent.subscribeSessionsIndexV4.mock.results[0]!.value).ack
      .subscriptionId as string;
    const completed = makeSummary(FIXTURE_MEMBER, {
      phase: "completedSuccess",
      lastOutcome: "completed",
    });
    emitWires(agent, encodeWires(snapshotFrame(subId, [completed]), "initial"));
    await settle();
    await settle();
    expect((await fixture.repo.readInbox(FIXTURE_GROUP_ID)).cards).toEqual([]);
    expect(await fixture.repo.countUnreadInbox(FIXTURE_GROUP_ID)).toBe(0);

    // 真实状态迁移：completedSuccess → running → completedSuccess 才写 E5 知会卡。
    emitWires(
      agent,
      encodeWires(
        deltaFrame(subId, 1, 2, [
          { op: "session.upserted", session: makeSummary(FIXTURE_MEMBER, { phase: "running" }) },
        ]),
        "online",
      ),
    );
    await settle();
    emitWires(
      agent,
      encodeWires(
        deltaFrame(subId, 2, 3, [{ op: "session.upserted", session: completed }]),
        "online",
      ),
    );
    await settle();
    await settle();
    const cards = (await fixture.repo.readInbox(FIXTURE_GROUP_ID)).cards;
    expect(cards).toHaveLength(1);
    expect(cards[0]).toMatchObject({
      kind: "member_completed",
      title: "组员已完成本轮",
      sessionId: FIXTURE_MEMBER,
      status: "unread",
    });
  });

  it("unavailable 不发 unsubscribe RPC；available 新 generation 重新订阅且 error 帧能到组长", async () => {
    fixture = createCoordinationFixture();
    const agent = createFakeAgent();
    const human = new HumanEscalationNotifier({ repo: fixture.repo, now: () => FIXTURE_NOW });
    const delivery = new CoordinationDeliveryEngine({
      repo: fixture.repo,
      agent: agent as never,
      tasks: { resumeTask: vi.fn(async () => undefined) },
      human,
      now: () => FIXTURE_NOW,
      isSessionRunning: () => true,
    });
    watcher = createCoordinationWatcher({
      agentService: agent as never,
      onSummariesChanged: (input) => {
        void runtime?.handleSummaryChange(input.target, input.changes);
      },
      fallbackIntervalMs: 60_000,
      now: () => FIXTURE_NOW,
    });
    runtime = createSessionCoordinationRuntime({
      repo: fixture.repo,
      watcher,
      delivery,
      human,
      coordinationEnabled: () => true,
      autoTimers: false,
      now: () => FIXTURE_NOW,
    });
    await fixture.repo.createGroup({
      groupId: FIXTURE_GROUP_ID,
      title: "协调组",
      workspaceKey: "ws-key",
      workspacePath: FIXTURE_WORKSPACE,
      leaderSessionId: FIXTURE_LEADER,
      now: FIXTURE_NOW,
    });
    await fixture.repo.upsertMember(FIXTURE_GROUP_ID, { sessionId: FIXTURE_MEMBER }, FIXTURE_NOW);
    await runtime.tickOnce();
    expect(agent.subscribeSessionsIndexV4).toHaveBeenCalledTimes(1);

    agent.emitLifecycle("unavailable", 1);
    await settle();
    expect(agent.unsubscribeSessionsIndexV4).not.toHaveBeenCalled();

    agent.emitLifecycle("available", 2);
    await settle();
    expect(agent.subscribeSessionsIndexV4).toHaveBeenCalledTimes(2);
    expect(agent.unsubscribeSessionsIndexV4).not.toHaveBeenCalled();

    const subId = (await agent.subscribeSessionsIndexV4.mock.results[1]!.value).ack
      .subscriptionId as string;
    emitWires(
      agent,
      encodeWires(
        snapshotFrame(subId, [makeSummary(FIXTURE_MEMBER, { phase: "running" })]),
        "initial",
      ),
    );
    await settle();
    emitWires(
      agent,
      encodeWires(
        deltaFrame(subId, 1, 2, [
          {
            op: "session.upserted",
            session: makeSummary(FIXTURE_MEMBER, {
              phase: "error",
              lastOutcome: "error",
              lastAssistantPreview: "boom",
            }),
          },
        ]),
        "online",
      ),
    );
    await settle();
    await settle();

    const requests = await fixture.repo.listRequests({ groupId: FIXTURE_GROUP_ID });
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({
      target: "leader",
      kind: "turn_error",
      sessionId: FIXTURE_MEMBER,
    });
    expect(agent.readSessionEvents.mock.calls[0]?.[0]).toMatchObject({
      runtimePolicy: "existing-only",
    });
  });
});
