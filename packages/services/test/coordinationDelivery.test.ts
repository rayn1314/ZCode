import { afterEach, describe, expect, it, vi } from "vitest";
import {
  CoordinationDeliveryEngine,
  leaderBatchCommandId,
} from "../src/session-coordination/delivery.js";
import { HumanEscalationNotifier } from "../src/session-coordination/escalation.js";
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
  payload: { text?: string; requestedDelivery?: string };
}

let fixture: CoordinationTestFixture | undefined;

function setup() {
  fixture = createCoordinationFixture();
  const sends: EnvelopeLike[] = [];
  const resumes: string[] = [];
  const now = { value: FIXTURE_NOW };
  const agent = {
    sendConversationCommandV4: vi.fn(async (input: { envelope: EnvelopeLike }) => {
      sends.push(input.envelope);
      return { ok: true, status: "accepted", duplicate: false, reasonCode: null };
    }),
  };
  const tasks = {
    resumeTask: vi.fn(async (input: { taskId: string }) => {
      resumes.push(input.taskId);
      return undefined;
    }),
  };
  const human = new HumanEscalationNotifier({
    repo: fixture.repo,
    now: () => now.value,
  });
  const delivery = new CoordinationDeliveryEngine({
    repo: fixture.repo,
    agent,
    tasks,
    human,
    now: () => now.value,
    isSessionRunning: () => true,
  });
  return { fixture, delivery, agent, tasks, sends, resumes, now };
}

afterEach(() => {
  fixture?.close();
  fixture = undefined;
});

async function seedGroup(f: CoordinationTestFixture) {
  const group = await f.repo.createGroup({
    groupId: FIXTURE_GROUP_ID,
    title: "协调组",
    workspaceKey: "ws-key",
    workspacePath: FIXTURE_WORKSPACE,
    leaderSessionId: FIXTURE_LEADER,
    mode: "delegated",
    now: FIXTURE_NOW,
  });
  await f.repo.acquireGroupLease(FIXTURE_GROUP_ID, "owner-test", 60_000, FIXTURE_NOW);
  await f.repo.upsertMember(FIXTURE_GROUP_ID, { sessionId: FIXTURE_MEMBER }, FIXTURE_NOW);
  return group;
}

describe("CoordinationDeliveryEngine：批次不可变、双通道隔离与配额", () => {
  it("leader 批次固定 command_id/正文，失败后按原批次原正文重发，不新打包", async () => {
    const ctx = setup();
    const group = await seedGroup(ctx.fixture);
    const first = await ctx.fixture.repo.insertLeaderRequest(FIXTURE_GROUP_ID, {
      kind: "turn_error",
      severity: "warn",
      fingerprint: "fp-1",
      title: "组员报错",
      payload: { message: "boom" },
      now: FIXTURE_NOW,
    });
    if (first.status === "downgraded_to_inbox") throw new Error("unexpected");

    ctx.now.value = FIXTURE_NOW + 21_000;
    ctx.agent.sendConversationCommandV4.mockImplementationOnce(
      async (input: { envelope: EnvelopeLike }) => {
        ctx.sends.push(input.envelope);
        return {
          ok: false,
          status: "rejected",
          reasonCode: "proto.transportTimeout",
          duplicate: false,
        };
      },
    );
    await ctx.delivery.tickGroup(group, "owner-test");
    expect(ctx.sends).toHaveLength(1);
    const batchKey = (await ctx.fixture.repo.getRequest(first.requestId))!.batchKey!;
    expect(ctx.sends[0]!.commandId).toBe(leaderBatchCommandId(FIXTURE_GROUP_ID, batchKey));
    const originalText = ctx.sends[0]!.payload.text;

    ctx.now.value = FIXTURE_NOW + 30_000;
    await ctx.delivery.tickGroup(group, "owner-test");
    expect(ctx.sends).toHaveLength(2);
    expect(ctx.sends[1]!.commandId).toBe(ctx.sends[0]!.commandId);
    expect(ctx.sends[1]!.payload.text).toBe(originalText);
    expect((await ctx.fixture.repo.getRequest(first.requestId))!.batchKey).toBe(batchKey);
  });

  it("人类升级单绝不走 sendText，只写库并点亮组长未读", async () => {
    const ctx = setup();
    const setTaskUnread = vi.fn();
    const notifier = new HumanEscalationNotifier({
      repo: ctx.fixture.repo,
      setTaskUnread,
      now: () => FIXTURE_NOW,
    });
    await seedGroup(ctx.fixture);
    const result = await notifier.createRequest(
      (await ctx.fixture.repo.getGroup(FIXTURE_GROUP_ID))!,
      {
        kind: "permission_wait",
        severity: "warn",
        dedupeOpenKey: "auto-esc:permission_wait:sess-member",
        title: "组员卡权限",
        payload: { reason: "Bash" },
      },
    );
    expect(result.created).toBe(true);
    expect(ctx.sends).toHaveLength(0);
    expect(setTaskUnread).toHaveBeenCalledTimes(1);
    expect(
      await ctx.fixture.repo.listRequests({ groupId: FIXTURE_GROUP_ID, target: "human" }),
    ).toHaveLength(1);
  });

  it("sendToMemberWithQuota 预扣失败时不水化也不发送；传输异常最多 3 次同 envelope，配额只扣一份", async () => {
    const ctx = setup();
    const group = await seedGroup(ctx.fixture);
    const quota = await ctx.fixture.repo.preDeductMemberSendQuota(
      FIXTURE_GROUP_ID,
      FIXTURE_MEMBER,
      "queue",
      group.policy,
      FIXTURE_NOW,
    );
    expect(quota.ok).toBe(true);
    const blocked = await ctx.delivery.sendToMemberWithQuota({
      group,
      sessionId: FIXTURE_MEMBER,
      content: "hi",
      delivery: "queue",
      commandId: "coord-send-blocked",
      now: FIXTURE_NOW + 1000,
    });
    expect(blocked.status).toBe("rate_limited");
    expect(ctx.resumes).toHaveLength(0);
    expect(ctx.sends).toHaveLength(0);

    const later = FIXTURE_NOW + 31_000;
    ctx.now.value = FIXTURE_NOW + 51_000;
    ctx.agent.sendConversationCommandV4.mockImplementation(
      async (input: { envelope: EnvelopeLike }) => {
        ctx.sends.push(input.envelope);
        throw new Error("simulated network timeout");
      },
    );
    const failed = await ctx.delivery.sendToMemberWithQuota({
      group,
      sessionId: FIXTURE_MEMBER,
      content: "hello",
      delivery: "queue",
      commandId: "coord-send-retry",
      now: later,
    });
    expect(failed.status).toBe("unavailable");
    expect(ctx.sends).toHaveLength(3);
    expect(new Set(ctx.sends.map((s) => s.commandId)).size).toBe(1);
    expect(new Set(ctx.sends.map((s) => s.payload.text)).size).toBe(1);
    const after = await ctx.fixture.repo.getMember(FIXTURE_GROUP_ID, FIXTURE_MEMBER);
    expect(after?.lastCoordSentAt).toBe(later);
    expect(after?.sendWindowCount).toBe(2);
  });

  it("sendToMemberWithQuota 每次独立调用 commandId 不同；明确非接纳 ACK 立即停止", async () => {
    const ctx = setup();
    const group = await seedGroup(ctx.fixture);
    const first = await ctx.delivery.sendToMemberWithQuota({
      group,
      sessionId: FIXTURE_MEMBER,
      content: "same text",
      delivery: "queue",
      commandId: "coord-send-one",
      now: FIXTURE_NOW,
    });
    expect(first.status).toBe("sent");
    const second = await ctx.delivery.sendToMemberWithQuota({
      group,
      sessionId: FIXTURE_MEMBER,
      content: "same text",
      delivery: "queue",
      commandId: "coord-send-two",
      now: FIXTURE_NOW + 31_000,
    });
    expect(second.status).toBe("sent");
    expect(ctx.sends[0]!.commandId).not.toBe(ctx.sends[1]!.commandId);

    ctx.agent.sendConversationCommandV4.mockImplementation(
      async (input: { envelope: EnvelopeLike }) => {
        ctx.sends.push(input.envelope);
        return { ok: false, status: "rejected", reasonCode: "proto.rejected", duplicate: false };
      },
    );
    const rejected = await ctx.delivery.sendToMemberWithQuota({
      group,
      sessionId: FIXTURE_MEMBER,
      content: "same text",
      delivery: "queue",
      commandId: "coord-send-three",
      now: FIXTURE_NOW + 62_000,
    });
    expect(rejected.status).toBe("unavailable");
    expect(ctx.sends).toHaveLength(3);
  });

  it("advisory 组：tickGroup 只清 deferred，不打包/不重发/不提醒；sendToMemberWithQuota 直接 unavailable", async () => {
    const ctx = setup();
    const group = await ctx.fixture.repo.createGroup({
      groupId: FIXTURE_GROUP_ID,
      title: "建议桌",
      workspaceKey: "ws-key",
      workspacePath: FIXTURE_WORKSPACE,
      leaderSessionId: FIXTURE_LEADER,
      // 新桌默认 delegated；该用例显式构造存量 advisory 组验证 A 语义仍保留。
      mode: "advisory",
      now: FIXTURE_NOW,
    });
    expect(group.mode).toBe("advisory");
    await ctx.fixture.repo.upsertMember(
      FIXTURE_GROUP_ID,
      { sessionId: FIXTURE_MEMBER },
      FIXTURE_NOW,
    );
    await ctx.fixture.repo.acquireGroupLease(FIXTURE_GROUP_ID, "owner-test", 60_000, FIXTURE_NOW);
    const request = await ctx.fixture.repo.insertLeaderRequest(FIXTURE_GROUP_ID, {
      kind: "turn_error",
      severity: "warn",
      fingerprint: "fp-advisory",
      dedupeOpenKey: "req:advisory",
      title: "组员回合失败",
      payload: {},
      now: FIXTURE_NOW,
    });
    if (request.status !== "created") throw new Error("expected created request");

    await ctx.delivery.tickGroup(group, "owner-test");
    expect(ctx.sends).toHaveLength(0);
    const afterTick = (await ctx.fixture.repo.getRequest(request.requestId))!;
    expect(afterTick.status).toBe("open");
    expect(afterTick.batchKey).toBeNull();

    const direct = await ctx.delivery.sendToMemberWithQuota({
      group,
      sessionId: FIXTURE_MEMBER,
      content: "不应发出",
      delivery: "queue",
      commandId: "coord-send-advisory",
      now: FIXTURE_NOW,
    });
    expect(direct.status).toBe("unavailable");
    expect(ctx.sends).toHaveLength(0);
    expect(ctx.resumes).toHaveLength(0);
    const member = await ctx.fixture.repo.getMember(FIXTURE_GROUP_ID, FIXTURE_MEMBER);
    expect(member?.lastCoordSentAt).toBeNull();
  });
});
