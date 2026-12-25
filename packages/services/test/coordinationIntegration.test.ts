import { afterEach, describe, expect, it, vi } from "vitest";
import { COORDINATION_CLIENT_ID } from "@zcode/shared";
import {
  encodeTopicWireFrames,
  measureTopicNotificationEnvelopeBytes,
  sessionsIndexTopic,
  sessionsIndexTopicWireCandidateSchema,
  type SessionSummary,
  type SessionsIndexTopicFrame,
} from "@zcode/shared/zcode-protocol-v4";
import {
  CoordinationDeliveryEngine,
  leaderBatchCommandId,
  leaderReminderCommandId,
} from "../src/session-coordination/delivery.js";
import { HumanEscalationNotifier } from "../src/session-coordination/escalation.js";
import {
  createHumanCoordinationService,
  type SessionWorkspaceLookupDeps,
} from "../src/session-coordination/human-service.js";
import { createSessionCoordinationRuntime } from "../src/session-coordination/runtime.js";
import { createCoordinationWatcher } from "../src/session-coordination/watcher.js";
import {
  createCoordinationFixture,
  FIXTURE_GROUP_ID,
  FIXTURE_LEADER,
  FIXTURE_MEMBER,
  FIXTURE_NOW,
  FIXTURE_WORKSPACE,
  type CoordinationTestFixture,
} from "./coordination-test-support.js";

interface EnvelopeLike {
  commandId: string;
  clientId: string;
  sessionId: string | null;
  type: string;
  payload: { text?: string; requestedDelivery?: string };
}

interface HostStack {
  agent: {
    sendConversationCommandV4: ReturnType<typeof vi.fn>;
    subscribeSessionsIndexV4: ReturnType<typeof vi.fn>;
    resyncSessionsIndexV4: ReturnType<typeof vi.fn>;
    unsubscribeSessionsIndexV4: ReturnType<typeof vi.fn>;
    onDynamicSessionsIndexFrame: ReturnType<typeof vi.fn>;
    readSessionEvents: ReturnType<typeof vi.fn>;
    onAgentRuntimeLifecycle: ReturnType<typeof vi.fn>;
    onAgentRuntimeExited: ReturnType<typeof vi.fn>;
    emitFrame(wire: unknown): void;
  };
  tasks: { resumeTask: ReturnType<typeof vi.fn> };
  human: HumanEscalationNotifier;
  delivery: CoordinationDeliveryEngine;
  watcher: ReturnType<typeof createCoordinationWatcher>;
  runtime: ReturnType<typeof createSessionCoordinationRuntime>;
  sends: EnvelopeLike[];
  resumes: string[];
  tick(): Promise<void>;
  dispose(): Promise<void>;
}

function settle(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

let fixture: CoordinationTestFixture | undefined;
let stack: HostStack | undefined;

function createHostStack(
  f: CoordinationTestFixture,
  now: { value: number },
  ownerToken: string,
): HostStack {
  const sends: EnvelopeLike[] = [];
  const resumes: string[] = [];
  const frameListeners = new Set<(frame: unknown) => void>();
  const agent = {
    sendConversationCommandV4: vi.fn(async (params: { envelope: EnvelopeLike }) => {
      sends.push(params.envelope);
      return { ok: true, status: "accepted", duplicate: false, reasonCode: null };
    }),
    subscribeSessionsIndexV4: vi.fn(async () => ({
      ack: { subscriptionId: `sub-coord-${ownerToken}`, logEpoch: "epoch-1", mode: "snapshot" },
    })),
    resyncSessionsIndexV4: vi.fn(async (params: { subscriptionId: string }) => ({
      ack: { subscriptionId: params.subscriptionId, mode: "snapshot" },
    })),
    unsubscribeSessionsIndexV4: vi.fn(async () => undefined),
    onDynamicSessionsIndexFrame: vi.fn(() => (listener: (frame: unknown) => void) => {
      frameListeners.add(listener);
      return () => frameListeners.delete(listener);
    }),
    readSessionEvents: vi.fn(async () => []),
    onAgentRuntimeLifecycle: vi.fn(() => () => undefined),
    onAgentRuntimeExited: vi.fn(() => () => undefined),
    emitFrame(wire: unknown) {
      for (const listener of frameListeners) listener(wire);
    },
  };
  const tasks = {
    resumeTask: vi.fn(async (input: { taskId: string }) => {
      resumes.push(input.taskId);
      return undefined;
    }),
  };
  const human = new HumanEscalationNotifier({ repo: f.repo, now: () => now.value });
  const watcher = createCoordinationWatcher({
    agentService: agent as never,
    fallbackIntervalMs: 60_000,
    now: () => now.value,
  });
  const delivery = new CoordinationDeliveryEngine({
    repo: f.repo,
    agent: agent as never,
    tasks,
    human,
    now: () => now.value,
    isSessionRunning: (group, sessionId) => {
      const summary = watcher.getSummary(
        {
          workspacePath: group.workspacePath,
          ...(group.workspaceIdentity ? { workspaceIdentity: group.workspaceIdentity } : {}),
        },
        sessionId,
      );
      return summary ? summary.phase === "running" || summary.phase === "prewarming" : undefined;
    },
  });
  const runtime = createSessionCoordinationRuntime({
    repo: f.repo,
    watcher,
    delivery,
    human,
    coordinationEnabled: () => true,
    autoTimers: false,
    now: () => now.value,
    ownerToken,
  });
  return {
    agent,
    tasks,
    human,
    delivery,
    watcher,
    runtime,
    sends,
    resumes,
    async tick() {
      // tickGroup 以 60s TTL 校验租约；推进时钟后先续租再 tick。
      await runtime.renewOnce();
      await runtime.tickOnce();
    },
    async dispose() {
      await runtime.dispose();
    },
  };
}

function ackOnce(
  s: HostStack,
  ack: { ok: boolean; status?: string; reasonCode?: string | null },
): void {
  s.agent.sendConversationCommandV4.mockImplementationOnce(
    async (params: { envelope: EnvelopeLike }) => {
      s.sends.push(params.envelope);
      return ack;
    },
  );
}

async function seedGroup(
  f: CoordinationTestFixture,
  policy?: Record<string, unknown>,
  leader = FIXTURE_LEADER,
): Promise<void> {
  await f.repo.createGroup({
    groupId: FIXTURE_GROUP_ID,
    title: "协调组",
    workspaceKey: "ws-key",
    workspacePath: FIXTURE_WORKSPACE,
    leaderSessionId: leader,
    policy,
    now: FIXTURE_NOW,
  });
  await f.repo.upsertMember(FIXTURE_GROUP_ID, { sessionId: FIXTURE_MEMBER }, FIXTURE_NOW);
}

async function insertLeaderRequest(
  f: CoordinationTestFixture,
  fingerprint: string,
  title: string,
  severity: "info" | "warn" | "critical" = "warn",
  now = FIXTURE_NOW,
): Promise<string> {
  const result = await f.repo.insertLeaderRequest(FIXTURE_GROUP_ID, {
    kind: "turn_error",
    severity,
    fingerprint,
    title,
    payload: { message: title },
    now,
  });
  if (result.status === "downgraded_to_inbox") throw new Error("unexpected downgrade");
  return result.requestId;
}

/** 让 watcher 持有组长 running 摘要：用于证明纯时钟升级不受组长 phase='running' 影响。 */
async function emitLeaderRunning(s: HostStack, leader = FIXTURE_LEADER): Promise<void> {
  const subId = (await s.agent.subscribeSessionsIndexV4.mock.results.at(-1)!.value).ack
    .subscriptionId as string;
  const summary: SessionSummary = {
    sessionId: leader,
    workspaceId: FIXTURE_WORKSPACE,
    title: leader,
    phase: "running",
    sessionEnded: false,
    hasBackgroundWork: false,
    lastActivityAt: FIXTURE_NOW,
    createdAt: FIXTURE_NOW,
  };
  const frame: SessionsIndexTopicFrame = {
    topic: sessionsIndexTopic(FIXTURE_WORKSPACE),
    subscriptionId: subId,
    fromSeq: 0,
    toSeq: 1,
    sentAt: FIXTURE_NOW,
    payload: {
      kind: "snapshot",
      snapshot: {
        protocolVersion: 1,
        workspaceId: FIXTURE_WORKSPACE,
        logEpoch: "epoch-1",
        sessions: [summary],
      },
    },
  };
  const wires = encodeTopicWireFrames(frame, {
    deliveryKind: "initial",
    topic: frame.topic,
    subscriptionId: subId,
    logicalFrameId: "logical-leader-running",
    logicalFrameOrdinal: 1,
    maxPhysicalFrameBytes: 16_384,
    measurePhysicalFrameBytes: (wire) => measureTopicNotificationEnvelopeBytes(wire).maxBytes,
  });
  for (const wire of wires) s.agent.emitFrame(sessionsIndexTopicWireCandidateSchema.parse(wire));
  await settle();
}

afterEach(async () => {
  if (stack) await stack.dispose();
  stack = undefined;
  fixture?.close();
  fixture = undefined;
});

describe("统筹集成：批次不可混拼、human 隔离与 Host 重建", () => {
  it("批次 K 五行的 command_id/正文落库不可变，失败重发不混入 resolved 行与新 critical，accepted 后五行全 sent", async () => {
    fixture = createCoordinationFixture();
    const now = { value: FIXTURE_NOW };
    stack = createHostStack(fixture, now, "owner-host-k");
    await seedGroup(fixture, { dispatchCoalesceMs: 1_000 });

    const kIds: string[] = [];
    for (let i = 1; i <= 5; i += 1) {
      kIds.push(await insertLeaderRequest(fixture, `fp-k-${i}`, `组成员报错 ${i}`));
    }
    ackOnce(stack, { ok: false, status: "rejected", reasonCode: "proto.transportTimeout" });
    await stack.tick();
    expect(stack.sends).toHaveLength(1);

    const firstRow = (await fixture.repo.getRequest(kIds[0]!))!;
    const batchKey = firstRow.batchKey!;
    const commandId = firstRow.commandId!;
    const originalText = firstRow.batchMessageText!;
    expect(commandId).toBe(leaderBatchCommandId(FIXTURE_GROUP_ID, batchKey));
    expect(stack.sends[0]).toMatchObject({
      commandId,
      clientId: COORDINATION_CLIENT_ID,
      payload: { text: originalText },
    });
    for (const id of kIds) {
      expect((await fixture.repo.getRequest(id))?.deliveryStatus).toBe("pending");
    }

    // 失败与重发之间：关闭 K 中 1 行 + 新到 1 张 critical 请求。
    await fixture.repo.ackLeaderRequests(
      FIXTURE_GROUP_ID,
      [{ requestId: kIds[0]!, outcome: "resolved", note: "已自愈" }],
      FIXTURE_NOW + 1_000,
    );
    const criticalId = await insertLeaderRequest(
      fixture,
      "fp-critical",
      "紧急：流恢复阻断",
      "critical",
      FIXTURE_NOW + 1_000,
    );

    now.value = FIXTURE_NOW + 30_000;
    await stack.tick();
    expect(stack.sends).toHaveLength(2);
    expect(stack.sends[1]!.commandId).toBe(commandId);
    expect(stack.sends[1]!.clientId).toBe(COORDINATION_CLIENT_ID);
    expect(stack.sends[1]!.payload.text).toBe(originalText);
    expect(stack.sends[1]!.payload.text).not.toContain("紧急：流恢复阻断");

    for (const id of kIds) {
      expect((await fixture.repo.getRequest(id))?.deliveryStatus).toBe("sent");
    }
    expect((await fixture.repo.getRequest(criticalId))?.batchKey).toBeNull();
    expect((await fixture.repo.getRequest(criticalId))?.deliveryStatus).toBe("pending");

    // 新 critical 只在后续新批打包，绝不混入 K。
    now.value = FIXTURE_NOW + 60_000;
    await stack.tick();
    expect(stack.sends).toHaveLength(3);
    expect(stack.sends[2]!.commandId).not.toBe(commandId);
    expect(stack.sends[2]!.clientId).toBe(COORDINATION_CLIENT_ID);
    expect(stack.sends[2]!.payload.text).toContain("紧急：流恢复阻断");
    expect(stack.sends[2]!.payload.text).not.toContain(`requestId=${kIds[1]!}`);
  });

  it("批次 L 全行在 first_dispatched_at 写入前被 Ack 闭合：下轮不发 L、全 sent 且无提醒/超时", async () => {
    fixture = createCoordinationFixture();
    const now = { value: FIXTURE_NOW };
    stack = createHostStack(fixture, now, "owner-host-l");
    await seedGroup(fixture, { dispatchCoalesceMs: 1_000 });

    const lIds: string[] = [];
    for (let i = 1; i <= 3; i += 1) {
      lIds.push(await insertLeaderRequest(fixture, `fp-l-${i}`, `组员异常 ${i}`));
    }
    ackOnce(stack, { ok: false, status: "rejected", reasonCode: "proto.transportTimeout" });
    now.value = FIXTURE_NOW + 2_000;
    await stack.tick();
    for (const id of lIds) {
      const row = (await fixture.repo.getRequest(id))!;
      expect(row.batchKey).not.toBeNull();
      expect(row.deliveryStatus).toBe("pending");
      expect(row.firstDispatchedAt).toBeNull();
    }

    await fixture.repo.ackLeaderRequests(
      FIXTURE_GROUP_ID,
      lIds.map((requestId) => ({ requestId, outcome: "resolved" as const, note: "已闭环" })),
      now.value + 1_000,
    );
    now.value += 30_000;
    await stack.tick();
    expect(stack.sends).toHaveLength(1);
    for (const id of lIds) {
      expect((await fixture.repo.getRequest(id))?.deliveryStatus).toBe("sent");
      expect((await fixture.repo.getRequest(id))?.firstDispatchedAt).toBeNull();
      expect((await fixture.repo.getRequest(id))?.reminderCount).toBe(0);
    }
    expect(await fixture.repo.listRequests({ groupId: FIXTURE_GROUP_ID, target: "human" })).toEqual(
      [],
    );

    now.value = FIXTURE_NOW + 60_000;
    await stack.tick();
    expect(stack.sends).toHaveLength(1);
    expect(await fixture.repo.listSentOpenRequests(FIXTURE_GROUP_ID)).toEqual([]);
    expect(await fixture.repo.listNewLeaderRequests(FIXTURE_GROUP_ID)).toEqual([]);
  });

  it("target='human' 行从未走 sendConversationCommandV4，reassignLeader 也不清其 batch_key 或触发 leader_overdue", async () => {
    fixture = createCoordinationFixture();
    const now = { value: FIXTURE_NOW };
    stack = createHostStack(fixture, now, "owner-host-human");
    await seedGroup(fixture, { dispatchCoalesceMs: 1_000 });
    const humanRow = await fixture.repo.insertHumanRequest(FIXTURE_GROUP_ID, {
      kind: "permission_wait",
      severity: "warn",
      dedupeOpenKey: "auto-esc:permission_wait:sess-member",
      title: "组员卡权限等待人类批准",
      payload: { reason: "Bash" },
      now: FIXTURE_NOW,
    });
    expect(humanRow.row.deliveryStatus).toBe("sent");
    expect(humanRow.row.firstDispatchedAt).toBeNull();

    await insertLeaderRequest(fixture, "fp-before", "组长处置请求 A");
    now.value = FIXTURE_NOW + 2_000;
    await stack.tick();
    const sendsBeforeReassign = stack.sends.length;

    const ownership: SessionWorkspaceLookupDeps = {
      taskIndexRepo: {
        listTaskMetas: vi.fn(async () => [
          { taskId: FIXTURE_LEADER },
          { taskId: "sess-leader-new" },
        ]),
      } as never,
      zcodeTaskService: { listDeletedTaskIds: vi.fn(async () => []) } as never,
    };
    const humanService = createHumanCoordinationService({
      repo: fixture.repo,
      ownership,
      coordinationEnabled: true,
      now: () => now.value,
    });
    await humanService.reassignLeader({
      groupId: FIXTURE_GROUP_ID,
      leaderSessionId: "sess-leader-new",
    });

    await insertLeaderRequest(fixture, "fp-after", "组长处置请求 B", "warn", now.value + 1_000);
    now.value += 30_000;
    await stack.tick();

    for (const envelope of stack.sends) {
      expect(envelope.sessionId).not.toBe(humanRow.row.requestId);
      expect(
        envelope.sessionId === FIXTURE_LEADER || envelope.sessionId === "sess-leader-new",
      ).toBe(true);
      expect(envelope.payload.text).not.toContain("组员卡权限等待人类批准");
    }
    expect(stack.sends.length).toBeGreaterThan(sendsBeforeReassign);
    const after = (await fixture.repo.getRequest(humanRow.row.requestId))!;
    expect(after.batchKey).toBeNull();
    expect(after.deliveryStatus).toBe("sent");
    expect(after.firstDispatchedAt).toBeNull();
    expect(
      (await fixture.repo.listRequests({ groupId: FIXTURE_GROUP_ID, target: "human" })).some(
        (row) => row.kind === "leader_overdue",
      ),
    ).toBe(false);
  });

  it("Host 重建指向同库：未发请求保留 command_id/正文与 clientId，accepted 不刷新 first_dispatched_at", async () => {
    fixture = createCoordinationFixture();
    const now = { value: FIXTURE_NOW };
    const first = createHostStack(fixture, now, "owner-host-1");
    stack = first;
    await seedGroup(fixture, { dispatchCoalesceMs: 1_000 });
    await insertLeaderRequest(fixture, "fp-rebuild-1", "重建前请求 A");
    await insertLeaderRequest(fixture, "fp-rebuild-2", "重建前请求 B");
    ackOnce(first, { ok: false, status: "rejected", reasonCode: "proto.transportTimeout" });
    now.value = FIXTURE_NOW + 2_000;
    await first.tick();
    expect(first.sends).toHaveLength(1);
    const originalEnvelope = first.sends[0]!;
    const persisted = (await fixture.repo.listRequests({ groupId: FIXTURE_GROUP_ID }))[0]!;
    const batchKey = persisted.batchKey!;
    expect(persisted.commandId).toBe(originalEnvelope.commandId);
    expect(persisted.batchMessageText).toBe(originalEnvelope.payload.text);
    expect(originalEnvelope.clientId).toBe(COORDINATION_CLIENT_ID);

    await first.dispose();
    stack = createHostStack(fixture, now, "owner-host-2");
    await stack.tick();
    expect(stack.sends).toHaveLength(1);
    expect(stack.sends[0]!.commandId).toBe(originalEnvelope.commandId);
    expect(stack.sends[0]!.payload.text).toBe(originalEnvelope.payload.text);
    expect(stack.sends[0]!.clientId).toBe(originalEnvelope.clientId);
    const accepted = (await fixture.repo.getRequest(persisted.requestId))!;
    expect(accepted.commandId).toBe(persisted.commandId);
    expect(accepted.batchMessageText).toBe(persisted.batchMessageText);
    expect(accepted.firstDispatchedAt).toBe(now.value);

    const firstDispatchedAt = accepted.firstDispatchedAt!;
    now.value = firstDispatchedAt + 20_000;
    await stack.tick();
    expect(stack.sends).toHaveLength(1);

    // 再次接纳（COALESCE 语义）只更新 dispatched_at，不刷新 first_dispatched_at。
    await fixture.repo.markBatchFailed(batchKey, FIXTURE_GROUP_ID, firstDispatchedAt + 21_000);
    now.value = firstDispatchedAt + 40_000;
    await stack.tick();
    expect(stack.sends).toHaveLength(2);
    const afterSecondAccept = (await fixture.repo.getRequest(persisted.requestId))!;
    expect(afterSecondAccept.firstDispatchedAt).toBe(firstDispatchedAt);
    expect(afterSecondAccept.dispatchedAt).toBe(firstDispatchedAt + 40_000);
  });
});

describe("统筹集成：提醒、超时找人、deferred 到期与 fingerprint 去重", () => {
  it("按 first_dispatched_at 只提醒一轮并落快照，超时即使组长 phase='running' 也找人", async () => {
    fixture = createCoordinationFixture();
    const now = { value: FIXTURE_NOW };
    stack = createHostStack(fixture, now, "owner-host-reminder");
    await seedGroup(fixture, {
      dispatchCoalesceMs: 1_000,
      ackReminderAfterMs: 30_000,
      ackEscalateHumanAfterMs: 60_000,
    });
    await stack.tick();
    await emitLeaderRunning(stack);
    expect(
      stack.watcher.getSummary({ workspacePath: FIXTURE_WORKSPACE }, FIXTURE_LEADER)?.phase,
    ).toBe("running");

    const r1 = await insertLeaderRequest(fixture, "fp-rem-1", "未回执请求 A");
    const r2 = await insertLeaderRequest(fixture, "fp-rem-2", "未回执请求 B");
    now.value = FIXTURE_NOW + 1_000;
    await stack.tick();
    const batchKey = (await fixture.repo.getRequest(r1))!.batchKey!;
    expect((await fixture.repo.getRequest(r1))!.firstDispatchedAt).toBe(FIXTURE_NOW + 1_000);

    now.value = FIXTURE_NOW + 32_000;
    await stack.tick();
    expect(stack.sends).toHaveLength(2);
    const expectedReminderId = leaderReminderCommandId(FIXTURE_GROUP_ID, batchKey);
    expect(stack.sends[1]!.commandId).toBe(expectedReminderId);
    expect(stack.sends[1]!.clientId).toBe(COORDINATION_CLIENT_ID);
    expect(stack.sends[1]!.payload.text).toContain("[coord-reminder");
    const reminded = (await fixture.repo.getRequest(r1))!;
    expect(reminded.reminderCommandId).toBe(expectedReminderId);
    expect(reminded.reminderMessageText).toBe(stack.sends[1]!.payload.text);
    expect(reminded.reminderCount).toBe(1);

    // 超时找人：纯时钟驱动，组长 running 不阻断；提醒只发一轮。
    now.value = FIXTURE_NOW + 62_000;
    await stack.tick();
    expect(stack.sends).toHaveLength(2);
    const humanRows = await fixture.repo.listRequests({
      groupId: FIXTURE_GROUP_ID,
      target: "human",
    });
    expect(humanRows).toHaveLength(2);
    expect(
      humanRows.every(
        (row) =>
          row.kind === "leader_overdue" &&
          row.deliveryStatus === "sent" &&
          row.firstDispatchedAt === null,
      ),
    ).toBe(true);
    expect(humanRows.map((row) => row.dedupeOpenKey).sort()).toEqual(
      [`overdue:${r1}`, `overdue:${r2}`].sort(),
    );
  });

  it("deferred 2h 到期回 open：未发请求原地恢复投递，按原 command_id 重发", async () => {
    fixture = createCoordinationFixture();
    const now = { value: FIXTURE_NOW };
    stack = createHostStack(fixture, now, "owner-host-deferred-send");
    await seedGroup(fixture, { dispatchCoalesceMs: 1_000 });
    const id = await insertLeaderRequest(fixture, "fp-def-b", "未发但延期请求 B");
    ackOnce(stack, { ok: false, status: "rejected", reasonCode: "proto.transportTimeout" });
    now.value = FIXTURE_NOW + 2_000;
    await stack.tick();
    const before = (await fixture.repo.getRequest(id))!;
    expect(before.deliveryStatus).toBe("pending");
    expect(before.firstDispatchedAt).toBeNull();
    const commandId = before.commandId!;
    const messageText = before.batchMessageText!;

    await fixture.repo.ackLeaderRequests(
      FIXTURE_GROUP_ID,
      [{ requestId: id, outcome: "deferred", note: "稍后再看" }],
      FIXTURE_NOW + 3_000,
    );
    expect((await fixture.repo.getRequest(id))?.deferExpiresAt).toBe(
      FIXTURE_NOW + 3_000 + 2 * 60 * 60_000,
    );
    const sendsBeforeExpiry = stack.sends.length;

    now.value = FIXTURE_NOW + 3_000 + 2 * 60 * 60_000 - 1;
    await stack.tick();
    expect(stack.sends).toHaveLength(sendsBeforeExpiry);

    now.value = FIXTURE_NOW + 3_000 + 2 * 60 * 60_000 + 1;
    await stack.tick();
    const after = (await fixture.repo.getRequest(id))!;
    expect(after.status).toBe("open");
    expect(after.deferExpiresAt).toBeNull();
    expect(after.reminderCount).toBe(0);
    expect(after.deliveryStatus).toBe("sent");
    expect(after.commandId).toBe(commandId);
    expect(after.batchMessageText).toBe(messageText);
    expect(stack.sends).toHaveLength(sendsBeforeExpiry + 1);
    expect(stack.sends.at(-1)!.commandId).toBe(commandId);
    expect(stack.sends.at(-1)!.payload.text).toBe(messageText);
    // 原地更新同一行，未新插行，也未撞 (group_id, dedupe_open_key) 唯一索引。
    expect(await fixture.repo.listRequests({ groupId: FIXTURE_GROUP_ID })).toHaveLength(1);
  });

  it("deferred 2h 到期回 open：已发请求恢复提醒资格，到期后只提醒一轮", async () => {
    fixture = createCoordinationFixture();
    const now = { value: FIXTURE_NOW };
    stack = createHostStack(fixture, now, "owner-host-deferred-remind");
    await seedGroup(fixture, {
      dispatchCoalesceMs: 1_000,
      ackReminderAfterMs: 30_000,
      ackEscalateHumanAfterMs: 60_000,
    });
    const id = await insertLeaderRequest(fixture, "fp-def-a", "已发但延期请求 A");
    now.value = FIXTURE_NOW + 1_000;
    await stack.tick();
    await fixture.repo.ackLeaderRequests(
      FIXTURE_GROUP_ID,
      [{ requestId: id, outcome: "deferred", note: "稍后再看" }],
      now.value,
    );
    expect((await fixture.repo.getRequest(id))?.reminderCount).toBe(0);

    const expiry = FIXTURE_NOW + 1_000 + 2 * 60 * 60_000 + 1;
    now.value = expiry;
    await stack.tick();
    const reopened = (await fixture.repo.getRequest(id))!;
    expect(reopened.status).toBe("open");
    expect(reopened.deferExpiresAt).toBeNull();
    expect(reopened.reminderCount).toBe(0);
    expect(
      await fixture.repo.listRequests({ groupId: FIXTURE_GROUP_ID, target: "leader" }),
    ).toHaveLength(1);

    // 到期时距首次投递已超 2h，纯时钟逻辑会先走超时找人；这里把观察时钟拨到提醒窗口，
    // 单独验证「deferred 到期后 reminder_count 归零、可再次进入提醒」这一契约。
    fixture.db
      .prepare(`UPDATE coord_requests SET first_dispatched_at = ? WHERE request_id = ?`)
      .run(expiry - 31_000, id);
    const sendsBeforeReminder = stack.sends.length;
    await stack.tick();
    expect(stack.sends).toHaveLength(sendsBeforeReminder + 1);
    const reminded = (await fixture.repo.getRequest(id))!;
    expect(reminded.reminderCount).toBe(1);
    expect(reminded.reminderCommandId).toBe(stack.sends.at(-1)!.commandId);
    expect(reminded.reminderMessageText).toBe(stack.sends.at(-1)!.payload.text);
    await stack.tick();
    expect(stack.sends).toHaveLength(sendsBeforeReminder + 1);
  });

  it("同指纹已 delivered 卡 10 分钟内只累加 occurrence_count，不重置回 unread；满 10 分钟新建卡", async () => {
    fixture = createCoordinationFixture();
    const fingerprint = "fp-inbox-aggregation";
    const first = await fixture.repo.insertInboxCard(FIXTURE_GROUP_ID, {
      kind: "member_completed",
      severity: "info",
      fingerprint,
      title: "组员已完成本轮",
      body: { attempt: 1 },
      now: FIXTURE_NOW,
    });
    const drained = await fixture.repo.drainInbox(
      FIXTURE_GROUP_ID,
      20,
      FIXTURE_LEADER,
      FIXTURE_NOW + 1_000,
    );
    expect(drained.cards).toHaveLength(1);
    expect(drained.cards[0]?.status).toBe("delivered");

    const second = await fixture.repo.insertInboxCard(FIXTURE_GROUP_ID, {
      kind: "member_completed",
      severity: "info",
      fingerprint,
      title: "组员已完成本轮",
      body: { attempt: 2 },
      now: FIXTURE_NOW + 9 * 60_000,
    });
    expect(second.created).toBe(false);
    expect(second.inboxId).toBe(first.inboxId);
    expect(second.row.occurrenceCount).toBe(2);
    expect(second.row.status).toBe("delivered");
    expect(second.row.deliveredAt).toBe(FIXTURE_NOW + 1_000);
    expect(await fixture.repo.countUnreadInbox(FIXTURE_GROUP_ID)).toBe(0);

    const third = await fixture.repo.insertInboxCard(FIXTURE_GROUP_ID, {
      kind: "member_completed",
      severity: "info",
      fingerprint,
      title: "组员已完成本轮",
      body: { attempt: 3 },
      now: FIXTURE_NOW + 1_000 + 10 * 60_000,
    });
    expect(third.created).toBe(true);
    expect(third.inboxId).not.toBe(first.inboxId);
    expect(third.row.status).toBe("unread");
    expect(third.row.occurrenceCount).toBe(3);
    expect(await fixture.repo.countUnreadInbox(FIXTURE_GROUP_ID)).toBe(1);
  });

  it("同 dedupe_open_key 请求在 resolved/closed 后可新建同 key 行", async () => {
    fixture = createCoordinationFixture();
    await seedGroup(fixture);
    const leaderKey = "req:fp-reopen";
    const first = await fixture.repo.insertLeaderRequest(FIXTURE_GROUP_ID, {
      kind: "turn_error",
      severity: "warn",
      fingerprint: "fp-reopen",
      dedupeOpenKey: leaderKey,
      title: "首次错误",
      payload: {},
      now: FIXTURE_NOW,
    });
    expect(first.status).toBe("created");
    if (first.status === "downgraded_to_inbox") throw new Error("unexpected");
    await fixture.repo.ackLeaderRequests(
      FIXTURE_GROUP_ID,
      [{ requestId: first.requestId, outcome: "resolved", note: "已处理" }],
      FIXTURE_NOW + 1_000,
    );
    const second = await fixture.repo.insertLeaderRequest(FIXTURE_GROUP_ID, {
      kind: "turn_error",
      severity: "warn",
      fingerprint: "fp-reopen",
      dedupeOpenKey: leaderKey,
      title: "再次错误",
      payload: {},
      now: FIXTURE_NOW + 2_000,
    });
    expect(second.status).toBe("created");
    expect(second.status === "created" && second.requestId).not.toBe(first.requestId);

    const humanKey = "auto-esc:permission_wait:sess-member";
    const humanFirst = await fixture.repo.insertHumanRequest(FIXTURE_GROUP_ID, {
      kind: "permission_wait",
      dedupeOpenKey: humanKey,
      title: "首次找人",
      payload: {},
      now: FIXTURE_NOW,
    });
    expect(humanFirst.created).toBe(true);
    await fixture.repo.closeHumanRequest(humanFirst.requestId, "已处理", FIXTURE_NOW + 1_000);
    const humanSecond = await fixture.repo.insertHumanRequest(FIXTURE_GROUP_ID, {
      kind: "permission_wait",
      dedupeOpenKey: humanKey,
      title: "再次找人",
      payload: {},
      now: FIXTURE_NOW + 2_000,
    });
    expect(humanSecond.created).toBe(true);
    expect(humanSecond.requestId).not.toBe(humanFirst.requestId);
  });
});
