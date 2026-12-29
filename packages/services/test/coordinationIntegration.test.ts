import { execFileSync } from "node:child_process";
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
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
  assertCoordinationGroupEnabled,
  CoordinationDeliveryEngine,
  leaderBatchCommandId,
  leaderReminderCommandId,
} from "../src/session-coordination/delivery.js";
import { HumanEscalationNotifier } from "../src/session-coordination/escalation.js";
import {
  createHumanCoordinationService,
  type SessionWorkspaceLookupDeps,
} from "../src/session-coordination/human-service.js";
import { operationHash } from "../src/session-coordination/human-public.js";
import { createSessionCoordinationRuntime } from "../src/session-coordination/runtime.js";
import {
  CoordinationToolService,
  createCoordinationBridgeHandlers,
} from "../src/session-coordination/tool-service.js";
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
    mode: "delegated",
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

function makeSessionSummary(
  sessionId: string,
  overrides: Partial<SessionSummary> = {},
): SessionSummary {
  return {
    sessionId,
    workspaceId: FIXTURE_WORKSPACE,
    title: sessionId,
    phase: "running",
    sessionEnded: false,
    hasBackgroundWork: false,
    lastActivityAt: FIXTURE_NOW,
    createdAt: FIXTURE_NOW,
    ...overrides,
  };
}

interface ServiceHarnessOptions {
  f: CoordinationTestFixture;
  activeSessions: Set<string>;
  enabled?: boolean;
  runtimeAvailable?: () => boolean;
  createTask?: ReturnType<typeof vi.fn>;
  agent?: { sendConversationCommandV4: ReturnType<typeof vi.fn> };
  getSessionSummary?: (
    group: { workspacePath: string; workspaceIdentity: string | null },
    sessionId: string,
  ) => SessionSummary | null | undefined;
  sessionExists?: (
    group: { workspacePath: string; workspaceIdentity: string | null },
    sessionId: string,
  ) => Promise<boolean>;
  now?: { value: number };
}

function createServiceHarness(options: ServiceHarnessOptions) {
  const listTaskMetas = vi.fn(
    async (params: {
      workspacePath?: string;
      workspaceIdentity?: string;
      archived?: boolean;
      includeDeleted?: boolean;
    }) => {
      if (!params.workspacePath) return [];
      if (params.archived === true) return [];
      return [...options.activeSessions].map((taskId) => ({
        taskId,
        workspacePath: params.workspacePath,
        ...(params.workspaceIdentity ? { workspaceIdentity: params.workspaceIdentity } : {}),
      }));
    },
  );
  const listDeletedTaskIds = vi.fn(async () => [] as string[]);
  const service = createHumanCoordinationService({
    repo: options.f.repo,
    ownership: {
      taskIndexRepo: { listTaskMetas } as never,
      zcodeTaskService: { listDeletedTaskIds } as never,
    } as SessionWorkspaceLookupDeps,
    coordinationEnabled: options.enabled ?? true,
    runtimeAvailable: options.runtimeAvailable ?? (() => true),
    ...(options.createTask ? { createTask: options.createTask as never } : {}),
    ...(options.agent ? { agent: options.agent as never } : {}),
    ...(options.getSessionSummary ? { getSessionSummary: options.getSessionSummary } : {}),
    ...(options.sessionExists ? { sessionExists: options.sessionExists } : {}),
    now: () => options.now?.value ?? FIXTURE_NOW,
  });
  return { service, listTaskMetas, listDeletedTaskIds };
}

describe("圆桌工作台 A 阶段（Host/services 侧 RT01–RT05）", () => {
  afterEach(async () => {
    await stack?.dispose();
    stack = undefined;
    fixture?.close();
    fixture = undefined;
  });

  it("RT01：开关关闭/后台缺失不建组不建会话；goal/member 必填；新桌一律 advisory", async () => {
    fixture = createCoordinationFixture();
    const activeSessions = new Set(["sess-leader-existing"]);
    const createTask = vi.fn(async () => ({ taskId: "sess-created" }));
    const disabled = createServiceHarness({
      f: fixture,
      activeSessions,
      enabled: false,
      runtimeAvailable: () => true,
      createTask,
    });
    await expect(
      disabled.service.createGroup({
        title: "圆桌",
        workspaceKey: "ws",
        workspacePath: FIXTURE_WORKSPACE,
        goal: "目标",
        leaderSessionId: "sess-leader-existing",
      }),
    ).rejects.toMatchObject({ code: "disabled" });
    expect(await fixture.repo.listGroups()).toEqual([]);
    expect(createTask).not.toHaveBeenCalled();
    expect(await disabled.service.getCapabilities({})).toEqual({
      protocolVersion: 1,
      coordinationEnabled: false,
      runtimeAvailable: true,
      advisoryOnly: false,
      delegationAvailable: true,
      // C/D 阶段能力：关闭总开关时执行/工单/副本与集成能力均为 false，检查配置读取恒可用。
      executionAvailable: false,
      workOrdersAvailable: false,
      checkConfigAvailable: true,
      leaderWorkspaceAvailable: false,
      integrationAvailable: false,
    });

    const unavailable = createServiceHarness({
      f: fixture,
      activeSessions,
      enabled: true,
      runtimeAvailable: () => false,
      createTask,
    });
    await expect(
      unavailable.service.createGroup({
        title: "圆桌",
        workspaceKey: "ws",
        workspacePath: FIXTURE_WORKSPACE,
        goal: "目标",
      }),
    ).rejects.toMatchObject({ code: "unavailable" });
    expect(await fixture.repo.listGroups()).toEqual([]);
    expect(createTask).not.toHaveBeenCalled();
    expect(await unavailable.service.getCapabilities({})).toEqual({
      protocolVersion: 1,
      coordinationEnabled: true,
      runtimeAvailable: false,
      advisoryOnly: false,
      delegationAvailable: true,
      // C/D 阶段：默认装配未注入隔离端口，执行与集成能力降级，检查配置能力仍可用。
      executionAvailable: false,
      workOrdersAvailable: false,
      checkConfigAvailable: true,
      leaderWorkspaceAvailable: false,
      integrationAvailable: false,
    });

    const ready = createServiceHarness({ f: fixture, activeSessions, createTask });
    await expect(
      ready.service.createGroup({
        title: "空桌",
        workspaceKey: "ws",
        workspacePath: FIXTURE_WORKSPACE,
      }),
    ).rejects.toMatchObject({ code: "invalid_input" });
    expect(await fixture.repo.listGroups()).toEqual([]);

    // 无 agent 时章程投递失败只降级 leaderState，不回滚组。
    const created = await ready.service.createGroup({
      title: "圆桌",
      workspaceKey: "ws",
      workspacePath: FIXTURE_WORKSPACE,
      goal: "目标",
    });
    // B 阶段：新桌默认 delegated（可委派），存量 advisory 组不自动扩权。
    expect(created.group).toMatchObject({ status: "active", mode: "delegated" });
    expect(created.leaderState).toBe("not_ready");
    expect(created.group.leaderState).toBe("not_ready");
    expect(created.leaderSessionId).toBe("sess-created");
    expect(createTask).toHaveBeenCalledTimes(1);
    expect(await fixture.repo.listGroups()).toHaveLength(1);

    // 总开关关闭后，增长/改任类写入口同样被拒；清理类动作（改名）仍可用。
    await expect(
      disabled.service.addMembers({
        groupId: created.group.groupId,
        sessionIds: ["sess-leader-existing"],
      }),
    ).rejects.toMatchObject({ code: "disabled" });
    await expect(
      disabled.service.retryLeaderInit({ groupId: created.group.groupId }),
    ).rejects.toMatchObject({ code: "disabled" });
    await expect(
      disabled.service.updateGroup({ groupId: created.group.groupId, enabled: true }),
    ).rejects.toMatchObject({ code: "disabled" });
    await expect(
      disabled.service.updateGroup({ groupId: created.group.groupId, title: "仅改名" }),
    ).resolves.toMatchObject({ group: { title: "仅改名" } });
  });

  it("RT01：章程拒绝→not_ready→retryLeaderInit→ready，不新建会话；绑定已有组长也校验忙碌并发送章程", async () => {
    fixture = createCoordinationFixture();
    const activeSessions = new Set(["sess-existing"]);
    const createTask = vi.fn(async () => ({ taskId: "sess-created" }));
    const agent = {
      sendConversationCommandV4: vi
        .fn()
        .mockResolvedValueOnce({ status: "rejected", reasonCode: "proto.busy" })
        .mockResolvedValueOnce({ status: "accepted" }),
    };
    const harness = createServiceHarness({
      f: fixture,
      activeSessions,
      createTask,
      agent,
    });
    const created = await harness.service.createGroup({
      title: "圆桌",
      workspaceKey: "ws",
      workspacePath: FIXTURE_WORKSPACE,
      goal: "目标",
    });
    expect(created.leaderState).toBe("not_ready");
    expect(created.group.leaderState).toBe("not_ready");
    expect((await fixture.repo.getGroup(created.group.groupId))?.leaderStateReason).toBe(
      "proto.busy",
    );
    expect(createTask).toHaveBeenCalledTimes(1);
    expect(agent.sendConversationCommandV4).toHaveBeenCalledTimes(1);
    const firstEnvelope = agent.sendConversationCommandV4.mock.calls[0]![0]
      .envelope as EnvelopeLike;
    // 新桌 delegated：章程说明建员/委派/停止/暂停边界，不再声明仅建议。
    expect(firstEnvelope.payload.text).toContain("CoordCreateMember");
    expect(firstEnvelope.payload.text).toContain("CoordDelegate");
    expect(firstEnvelope.payload.text).toContain("CoordStopMember");
    expect(firstEnvelope.payload.text).not.toContain("当前仅提供建议（A 阶段）");

    const retried = await harness.service.retryLeaderInit({ groupId: created.group.groupId });
    expect(retried.leaderState).toBe("ready");
    expect(retried.group.leaderState).toBe("ready");
    expect(createTask).toHaveBeenCalledTimes(1);
    expect(agent.sendConversationCommandV4).toHaveBeenCalledTimes(2);
    const secondEnvelope = agent.sendConversationCommandV4.mock.calls[1]![0]
      .envelope as EnvelopeLike;
    expect(secondEnvelope.commandId).toBe(firstEnvelope.commandId);

    const audits = fixture.db
      .prepare(
        `SELECT tool_name, result_code FROM coord_decisions WHERE group_id = ? ORDER BY created_at ASC`,
      )
      .all(created.group.groupId) as Array<{ tool_name: string; result_code: string }>;
    expect(audits.map((row) => row.tool_name)).toEqual(["createGroup", "retryLeaderInit"]);
    expect(audits[1]?.result_code).toBe("ready");

    // 绑定已有组长：忙碌时 conflict 且不建组；空闲时发送章程并 ready。
    const busyHarness = createServiceHarness({
      f: fixture,
      activeSessions,
      agent,
      getSessionSummary: (_group, sessionId) =>
        sessionId === "sess-existing" ? makeSessionSummary(sessionId, { phase: "running" }) : null,
    });
    await expect(
      busyHarness.service.createGroup({
        title: "绑定忙碌组长",
        workspaceKey: "ws",
        workspacePath: FIXTURE_WORKSPACE,
        goal: "目标",
        leaderSessionId: "sess-existing",
      }),
    ).rejects.toMatchObject({ code: "conflict" });
    expect(await fixture.repo.listGroups()).toHaveLength(1);

    agent.sendConversationCommandV4.mockResolvedValue({ status: "accepted" });
    const idleHarness = createServiceHarness({
      f: fixture,
      activeSessions,
      agent,
      getSessionSummary: (_group, sessionId) =>
        sessionId === "sess-existing"
          ? makeSessionSummary(sessionId, { phase: "completedSuccess", lastOutcome: "completed" })
          : null,
    });
    const bound = await idleHarness.service.createGroup({
      title: "绑定空闲组长",
      workspaceKey: "ws",
      workspacePath: FIXTURE_WORKSPACE,
      goal: "目标",
      leaderSessionId: "sess-existing",
    });
    expect(bound.leaderSessionId).toBe("sess-existing");
    expect(bound.leaderState).toBe("ready");
    // 章程 + 目标交付各一条（retried 2 条 + bound 2 条）。
    expect(agent.sendConversationCommandV4).toHaveBeenCalledTimes(4);
    const goalEnvelope = agent.sendConversationCommandV4.mock.calls[3]![0].envelope as EnvelopeLike;
    expect(goalEnvelope.commandId).toBe(`coord-goal-${bound.group.groupId}`);
    expect(goalEnvelope.payload.text).toContain("圆桌目标：目标");
  });

  it("RT01：同 operationId 重试无重复组/会话；不同参数 conflict；失败重试复用已建组长", async () => {
    fixture = createCoordinationFixture();
    let createdLeaderCount = 0;
    const createTask = vi.fn(async () => {
      createdLeaderCount += 1;
      return { taskId: `sess-op-leader-${createdLeaderCount}` };
    });
    const agent = {
      sendConversationCommandV4: vi.fn(async () => ({ status: "accepted" })),
    };
    const { service } = createServiceHarness({
      f: fixture,
      activeSessions: new Set(),
      createTask,
      agent,
    });
    const input = {
      title: "幂等桌",
      workspaceKey: "ws",
      workspacePath: FIXTURE_WORKSPACE,
      goal: "目标",
      operationId: "op-create-1",
    };
    const first = await service.createGroup(input);
    const second = await service.createGroup(input);
    expect(second.group.groupId).toBe(first.group.groupId);
    expect(second.leaderSessionId).toBe(first.leaderSessionId);
    expect(createTask).toHaveBeenCalledTimes(1);
    // 首次建桌：章程 + 目标交付；operationId 重放不再发送。
    expect(agent.sendConversationCommandV4).toHaveBeenCalledTimes(2);
    const replayCalls = agent.sendConversationCommandV4.mock.calls.map(
      (call) => (call[0].envelope as EnvelopeLike).commandId,
    );
    expect(replayCalls[1]).toBe(`coord-goal-${first.group.groupId}`);
    expect(await fixture.repo.listGroups()).toHaveLength(1);
    const op = await service.getOperation({ operationId: "op-create-1" });
    expect(op).toMatchObject({
      operationId: "op-create-1",
      kind: "create_group",
      status: "completed",
      groupId: first.group.groupId,
    });
    expect((op.result as { group: { groupId: string } }).group.groupId).toBe(first.group.groupId);
    await expect(service.createGroup({ ...input, goal: "另一个目标" })).rejects.toMatchObject({
      code: "conflict",
    });

    // 模拟已创建组长并写入操作记录后崩溃（组未落库）：重试复用同一组长，绝不重复建人。
    let failOnce = true;
    const originalCreateGroup = fixture.repo.createGroup.bind(fixture.repo);
    fixture.repo.createGroup = (async (...args: Parameters<typeof originalCreateGroup>) => {
      if (failOnce) {
        failOnce = false;
        throw new Error("simulated crash");
      }
      return originalCreateGroup(...args);
    }) as typeof fixture.repo.createGroup;
    const crashInput = {
      title: "崩溃重试",
      workspaceKey: "ws",
      workspacePath: FIXTURE_WORKSPACE,
      goal: "目标2",
      operationId: "op-create-crash",
    };
    await expect(service.createGroup(crashInput)).rejects.toThrow("simulated crash");
    const failedOp = await service.getOperation({ operationId: "op-create-crash" });
    expect(failedOp.status).toBe("failed");
    expect(failedOp.result).toMatchObject({ error: { code: "internal_error" } });
    const resumed = await service.createGroup(crashInput);
    expect(resumed.leaderSessionId).toBe("sess-op-leader-2");
    expect(resumed.leaderSessionId).not.toBe(first.leaderSessionId);
    expect(createTask).toHaveBeenCalledTimes(2);
    expect(await fixture.repo.listGroups()).toHaveLength(2);
  });

  it("RT01：同 operationId 正在进行中时并发重试被拒且不重复建组长；租约过期后才允许接管", async () => {
    fixture = createCoordinationFixture();
    const nowRef = { value: FIXTURE_NOW };
    const createTask = vi.fn(async () => ({ taskId: "sess-pending-leader" }));
    const agent = { sendConversationCommandV4: vi.fn(async () => ({ status: "accepted" })) };
    const { service } = createServiceHarness({
      f: fixture,
      activeSessions: new Set(),
      createTask,
      agent,
      now: nowRef,
    });
    const input = {
      title: "并发幂等桌",
      workspaceKey: "ws",
      workspacePath: FIXTURE_WORKSPACE,
      goal: "目标",
      operationId: "op-create-busy",
    };
    const requestHash = operationHash("create_group", {
      title: input.title,
      workspaceKey: input.workspaceKey,
      workspacePath: input.workspacePath,
      workspaceIdentity: null,
      leaderSessionId: null,
      goal: input.goal,
      memberSessionIds: [],
      modelSelection: null,
      mode: null,
      policy: null,
      rationale: null,
    });
    await fixture.repo.createPendingOperation({
      operationId: "op-create-busy",
      kind: "create_group",
      requestHash,
      claimOwner: "other-executor",
      claimExpiresAt: FIXTURE_NOW + 1_000,
      now: FIXTURE_NOW,
    });
    // 另一执行者认领租约未过期：并发重试被拒，不创建组长/组。
    await expect(service.createGroup(input)).rejects.toMatchObject({ code: "conflict" });
    expect(createTask).not.toHaveBeenCalled();
    expect(await fixture.repo.listGroups()).toHaveLength(0);
    // 租约过期视为执行者崩溃：重试接管同一操作并只建一个组长。
    nowRef.value = FIXTURE_NOW + 1_001;
    const resumed = await service.createGroup(input);
    expect(resumed.leaderSessionId).toBe("sess-pending-leader");
    expect(createTask).toHaveBeenCalledTimes(1);
    expect(await fixture.repo.listGroups()).toHaveLength(1);
    expect((await service.getOperation({ operationId: "op-create-busy" })).status).toBe(
      "completed",
    );
  });

  it("RT02：addMembers 逐项校验，一桌占用与组长不能兼组员；重复操作幂等", async () => {
    fixture = createCoordinationFixture();
    const activeSessions = new Set([
      "sess-leader-main",
      "sess-member-ok",
      "sess-member-other",
      "sess-leader-other",
    ]);
    const { service } = createServiceHarness({ f: fixture, activeSessions });
    await fixture.repo.createGroup({
      groupId: "g-other",
      title: "另一桌",
      workspaceKey: "ws",
      workspacePath: FIXTURE_WORKSPACE,
      leaderSessionId: "sess-leader-other",
      now: FIXTURE_NOW,
    });
    await fixture.repo.upsertMember("g-other", { sessionId: "sess-member-other" }, FIXTURE_NOW);
    const created = await service.createGroup({
      title: "主桌",
      workspaceKey: "ws",
      workspacePath: FIXTURE_WORKSPACE,
      goal: "目标",
      leaderSessionId: "sess-leader-main",
    });
    const groupId = created.group.groupId;
    const request = {
      groupId,
      sessionIds: [
        "sess-member-ok",
        "sess-member-other",
        "sess-leader-other",
        "sess-leader-main",
        "sess-ghost",
        "sess-member-ok",
      ],
      operationId: "op-add-1",
    };
    const result = await service.addMembers(request);
    expect(result.added.map((member) => member.sessionId)).toEqual(["sess-member-ok"]);
    const rejectedBySession = new Map(
      result.rejectedMembers.map((member) => [member.sessionId, member.code]),
    );
    expect(rejectedBySession.get("sess-member-other")).toBe("already_in_group");
    expect(rejectedBySession.get("sess-leader-other")).toBe("is_leader");
    expect(rejectedBySession.get("sess-leader-main")).toBe("is_leader");
    expect(rejectedBySession.get("sess-ghost")).toBe("not_found");
    expect(
      result.rejectedMembers.filter((member) => member.sessionId === "sess-member-ok"),
    ).toHaveLength(1);
    expect(
      result.rejectedMembers.find((member) => member.sessionId === "sess-member-ok")?.code,
    ).toBe("already_in_group");

    const replay = await service.addMembers(request);
    expect(replay).toEqual(result);
    expect(await fixture.repo.listMembers(groupId)).toHaveLength(1);

    const again = await service.addMembers({ groupId, sessionIds: ["sess-member-ok"] });
    expect(again.added).toEqual([]);
    expect(again.rejectedMembers[0]).toMatchObject({
      sessionId: "sess-member-ok",
      code: "already_in_group",
    });
  });

  it("RT03/RT04：snapshot 投影人类升级/待处理交互/leader.missing；endGroup 只读保留且幂等", async () => {
    fixture = createCoordinationFixture();
    const activeSessions = new Set(["sess-leader-main", "sess-member-ok"]);
    const summaries = new Map<string, SessionSummary>();
    let leaderExists = true;
    const { service } = createServiceHarness({
      f: fixture,
      activeSessions,
      getSessionSummary: (_group, sessionId) => summaries.get(sessionId) ?? null,
      sessionExists: async (_group, sessionId) =>
        sessionId === "sess-leader-main" ? leaderExists : true,
    });
    const created = await service.createGroup({
      title: "主桌",
      workspaceKey: "ws",
      workspacePath: FIXTURE_WORKSPACE,
      goal: "目标",
      leaderSessionId: "sess-leader-main",
    });
    const groupId = created.group.groupId;
    await service.addMembers({ groupId, sessionIds: ["sess-member-ok"] });
    summaries.set(
      "sess-leader-main",
      makeSessionSummary("sess-leader-main", {
        phase: "completedSuccess",
        lastOutcome: "completed",
        lastAssistantPreview: "已收口",
      }),
    );
    summaries.set(
      "sess-member-ok",
      makeSessionSummary("sess-member-ok", {
        phase: "running",
        pendingInteractionSummary: { permissionCount: 1, userInputCount: 1 },
        pendingInteraction: { interactionId: "int-1", kind: "permission", toolName: "Bash" },
      }),
    );
    await fixture.repo.updateMemberObservation(
      groupId,
      "sess-member-ok",
      {
        pendingSummaryJson: JSON.stringify({
          permissionCount: 1,
          userInputCount: 1,
          reason: "等待批准命令",
        }),
      },
      FIXTURE_NOW,
    );
    const openHuman = await fixture.repo.insertHumanRequest(groupId, {
      kind: "permission_wait",
      dedupeOpenKey: "k-open",
      title: "待处理",
      payload: {},
      now: FIXTURE_NOW,
    });
    const closedHuman = await fixture.repo.insertHumanRequest(groupId, {
      kind: "user_input_wait",
      dedupeOpenKey: "k-closed",
      title: "已处理",
      payload: {},
      now: FIXTURE_NOW,
    });
    await fixture.repo.closeHumanRequest(closedHuman.requestId, "已处理", FIXTURE_NOW + 1);

    const snapshot = await service.getRoundtableSnapshot({ groupId });
    expect(snapshot.advisoryOnly).toBe(false);
    expect(snapshot.group).toMatchObject({
      groupId,
      mode: "delegated",
      status: "active",
      leaderState: "not_ready",
      paused: false,
      authVersion: 1,
    });
    expect(snapshot.delegations).toEqual([]);
    expect(snapshot.members.find((member) => member.sessionId === "sess-member-ok")).toMatchObject({
      pendingPermissionCount: 1,
      pendingUserInputCount: 1,
    });
    expect(snapshot.pendingInteractions).toEqual([
      expect.objectContaining({
        sessionId: "sess-member-ok",
        permissionCount: 1,
        userInputCount: 1,
        interactionId: "int-1",
        kind: "permission",
        toolName: "Bash",
        pendingReason: "等待批准命令",
      }),
    ]);
    expect(snapshot.humanRequests.map((request) => request.requestId)).toEqual([
      openHuman.requestId,
    ]);
    expect(snapshot.leader).toMatchObject({
      sessionId: "sess-leader-main",
      state: "not_ready",
      missing: false,
      phase: "completedSuccess",
      lastAssistantPreview: "已收口",
    });
    leaderExists = false;
    expect((await service.getRoundtableSnapshot({ groupId })).leader.missing).toBe(true);

    const ended = await service.endGroup({ groupId, operationId: "op-end-1", rationale: "收工" });
    expect(ended.group).toMatchObject({ status: "ended", enabled: false });
    expect((await fixture.repo.getGroup(groupId))?.endedAt).toBe(FIXTURE_NOW);
    expect(await fixture.repo.listEnabledGroups()).toEqual([]);
    expect(await fixture.repo.listGroups()).toHaveLength(1);
    expect(await fixture.repo.listMembers(groupId)).toHaveLength(1);
    expect(await fixture.repo.listRequests({ groupId })).toHaveLength(2);

    const endReplay = await service.endGroup({
      groupId,
      operationId: "op-end-1",
      rationale: "收工",
    });
    expect(endReplay.group.status).toBe("ended");
    expect((await service.endGroup({ groupId })).group.status).toBe("ended");
    expect((await service.getOperation({ operationId: "op-end-1" })).status).toBe("completed");

    await expect(
      service.addMembers({ groupId, sessionIds: ["sess-leader-main"] }),
    ).rejects.toMatchObject({ code: "disabled" });
    await expect(service.retryLeaderInit({ groupId })).rejects.toMatchObject({ code: "disabled" });
    await expect(
      service.upsertMember({ groupId, sessionId: "sess-member-ok", worktreePath: null }),
    ).rejects.toMatchObject({ code: "disabled" });
    await expect(service.deleteGroup({ groupId })).rejects.toMatchObject({ code: "disabled" });
    await expect(
      service.closeHumanRequest({ requestId: openHuman.requestId, rationale: "迟到的处理" }),
    ).rejects.toMatchObject({ code: "disabled" });
    expect((await service.getRoundtableSnapshot({ groupId })).group.status).toBe("ended");
    const audits = fixture.db
      .prepare(`SELECT tool_name FROM coord_decisions WHERE group_id = ?`)
      .all(groupId) as Array<{ tool_name: string }>;
    expect(audits.some((row) => row.tool_name === "endGroup")).toBe(true);
  });

  it("RT05：getGroupFileChanges 按实际工作树分组，区分 shared/not_git/read_failed 且不伪造零变更", async () => {
    fixture = createCoordinationFixture();
    const root = mkdtempSync(path.join(os.tmpdir(), "zcode-coord-files-"));
    const sharedDir = path.join(root, "shared");
    const otherDir = path.join(root, "other");
    const nonGitDir = path.join(root, "nongit");
    const missingDir = path.join(root, "missing");
    mkdirSync(sharedDir);
    mkdirSync(otherDir);
    mkdirSync(nonGitDir);
    const git = (dir: string, args: string[]) => {
      execFileSync("git", ["-C", dir, ...args], { stdio: "ignore" });
    };
    try {
      for (const dir of [sharedDir, otherDir]) {
        git(dir, ["init", "-q"]);
        git(dir, ["config", "user.email", "test@example.com"]);
        git(dir, ["config", "user.name", "Test"]);
        writeFileSync(path.join(dir, "tracked.txt"), "one\n");
        git(dir, ["add", "."]);
        git(dir, ["commit", "-q", "-m", "init"]);
      }
      appendFileSync(path.join(sharedDir, "tracked.txt"), "two\n");
      writeFileSync(path.join(sharedDir, "untracked.txt"), "hello\n");
      writeFileSync(path.join(sharedDir, "staged.txt"), "staged\n");
      git(sharedDir, ["add", "staged.txt"]);
      appendFileSync(path.join(otherDir, "tracked.txt"), "other\n");

      const activeSessions = new Set([
        "sess-leader",
        "sess-member-shared",
        "sess-member-other",
        "sess-member-nongit",
        "sess-member-missing",
      ]);
      const { service } = createServiceHarness({ f: fixture, activeSessions });
      const created = await service.createGroup({
        title: "文件桌",
        workspaceKey: "ws",
        workspacePath: sharedDir,
        goal: "看文件",
        leaderSessionId: "sess-leader",
      });
      const groupId = created.group.groupId;
      await fixture.repo.upsertMember(groupId, { sessionId: "sess-member-shared" }, FIXTURE_NOW);
      await fixture.repo.upsertMember(
        groupId,
        { sessionId: "sess-member-other", worktreePath: otherDir },
        FIXTURE_NOW,
      );
      await fixture.repo.upsertMember(
        groupId,
        { sessionId: "sess-member-nongit", worktreePath: nonGitDir },
        FIXTURE_NOW,
      );
      await fixture.repo.upsertMember(
        groupId,
        { sessionId: "sess-member-missing", worktreePath: missingDir },
        FIXTURE_NOW,
      );

      const result = await service.getGroupFileChanges({ groupId });
      expect(result.worktrees[0]?.worktreePath).toBe(sharedDir);
      const shared = result.worktrees.find((entry) => entry.worktreePath === sharedDir)!;
      expect(shared).toMatchObject({
        shared: true,
        available: true,
        sessionIds: ["sess-member-shared"],
      });
      expect(shared.files.find((file) => file.path === "tracked.txt")).toMatchObject({
        status: "M",
        added: 1,
        removed: 0,
      });
      const untracked = shared.files.find((file) => file.path === "untracked.txt")!;
      expect(untracked.status).toBe("??");
      expect(untracked.added).toBeUndefined();
      expect(shared.files.find((file) => file.path === "staged.txt")).toMatchObject({
        status: "A",
        added: 1,
        removed: 0,
      });
      const other = result.worktrees.find((entry) => entry.worktreePath === otherDir)!;
      expect(other).toMatchObject({
        shared: false,
        available: true,
        sessionIds: ["sess-member-other"],
      });
      expect(other.files.find((file) => file.path === "tracked.txt")).toMatchObject({
        status: "M",
        added: 1,
        removed: 0,
      });
      const nonGit = result.worktrees.find((entry) => entry.worktreePath === nonGitDir)!;
      expect(nonGit).toMatchObject({ available: false, unavailableReason: "not_git", files: [] });
      const missing = result.worktrees.find((entry) => entry.worktreePath === missingDir)!;
      expect(missing).toMatchObject({
        available: false,
        unavailableReason: "read_failed",
        files: [],
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("advisory 组：send/retry/update 工具拒绝，overview/bridge 标记 advisoryOnly；结束组不再激活组长", async () => {
    fixture = createCoordinationFixture();
    const group = await fixture.repo.createGroup({
      groupId: FIXTURE_GROUP_ID,
      title: "建议桌",
      workspaceKey: "ws",
      workspacePath: FIXTURE_WORKSPACE,
      leaderSessionId: FIXTURE_LEADER,
      // 显式构造存量 advisory 组，验证 A 语义（只读/拒绝写工具）继续保留。
      mode: "advisory",
      now: FIXTURE_NOW,
    });
    await fixture.repo.upsertMember(FIXTURE_GROUP_ID, { sessionId: FIXTURE_MEMBER }, FIXTURE_NOW);
    const sendSpy = vi.fn();
    const tool = new CoordinationToolService({
      repo: fixture.repo,
      delivery: { sendToMemberWithQuota: sendSpy } as never,
      human: { escalateHuman: vi.fn() } as never,
      coordinationEnabled: () => true,
      now: () => FIXTURE_NOW,
    });
    const ctx = { group, callerSessionId: FIXTURE_LEADER, callId: "call-1" };
    await expect(
      tool.sendMember(ctx, { sessionId: FIXTURE_MEMBER, content: "hi", rationale: "测试" }),
    ).rejects.toMatchObject({ code: "forbidden" });
    await expect(
      tool.retryMember(ctx, { sessionId: FIXTURE_MEMBER, rationale: "测试" }),
    ).rejects.toMatchObject({ code: "forbidden" });
    await expect(
      tool.updateMember(ctx, {
        sessionId: FIXTURE_MEMBER,
        enabled: false,
        rationale: "测试",
      }),
    ).rejects.toMatchObject({ code: "forbidden" });
    expect(sendSpy).not.toHaveBeenCalled();
    const overview = await tool.getOverview(ctx);
    expect(overview.group.advisoryOnly).toBe(true);
    const bridge = createCoordinationBridgeHandlers({
      repo: fixture.repo,
      coordinationEnabled: () => true,
      now: () => FIXTURE_NOW,
    });
    expect(await bridge.resolve(FIXTURE_LEADER)).toMatchObject({
      enabled: true,
      isLeader: true,
      groupId: FIXTURE_GROUP_ID,
      advisoryOnly: true,
    });
    expect(await bridge.drainInbox(FIXTURE_LEADER, 5)).toMatchObject({
      groupId: FIXTURE_GROUP_ID,
    });
    await fixture.repo.endGroup(FIXTURE_GROUP_ID, FIXTURE_NOW + 1);
    const ended = (await fixture.repo.getGroup(FIXTURE_GROUP_ID))!;
    expect(await bridge.resolve(FIXTURE_LEADER)).toMatchObject({ enabled: true, isLeader: false });
    expect(await bridge.drainInbox(FIXTURE_LEADER, 5)).toMatchObject({ groupId: null, cards: [] });
    expect(() => assertCoordinationGroupEnabled(ended)).toThrowError(/已结束/);
  });
});
