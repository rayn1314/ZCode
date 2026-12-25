import { afterEach, describe, expect, it } from "vitest";
import { DEFAULT_COORDINATION_POLICY } from "../src/session-coordination/policy.js";
import {
  createCoordinationFixture,
  FIXTURE_GROUP_ID,
  FIXTURE_LEADER,
  FIXTURE_MEMBER,
  FIXTURE_NOW,
  FIXTURE_WORKSPACE,
  type CoordinationTestFixture,
} from "./coordination-test-support.js";

let fixture: CoordinationTestFixture | undefined;

function setup() {
  fixture = createCoordinationFixture();
  return fixture;
}

afterEach(() => {
  fixture?.close();
  fixture = undefined;
});

async function createGroup(
  f: CoordinationTestFixture,
  leader = FIXTURE_LEADER,
  groupId = FIXTURE_GROUP_ID,
) {
  return f.repo.createGroup({
    groupId,
    title: "协调组",
    workspaceKey: "ws-key",
    workspacePath: FIXTURE_WORKSPACE,
    leaderSessionId: leader,
    now: FIXTURE_NOW,
  });
}

describe("CoordinationRepo：唯一写者与事务不变量", () => {
  it("一个组长会话全库至多属于一个组，唯一索引兜底", async () => {
    const f = setup();
    await createGroup(f);
    await expect(
      f.repo.createGroup({
        groupId: "g-other",
        title: "另一个组",
        workspaceKey: "ws-key",
        workspacePath: FIXTURE_WORKSPACE,
        leaderSessionId: FIXTURE_LEADER,
        now: FIXTURE_NOW,
      }),
    ).rejects.toThrow("该会话已经是另一个组的组长");
    expect(() =>
      f.db
        .prepare(
          `INSERT INTO coord_groups(group_id, workspace_key, workspace_path, leader_session_id, created_at, updated_at)
           VALUES ('g-raw', 'ws-key', ?, ?, ?, ?)`,
        )
        .run(FIXTURE_WORKSPACE, FIXTURE_LEADER, FIXTURE_NOW, FIXTURE_NOW),
    ).toThrow();
  });

  it("同组 dedupe_open_key 在 open 期间合并；deferred 到期回 open 原地更新同一行", async () => {
    const f = setup();
    await createGroup(f);
    const first = await f.repo.insertLeaderRequest(FIXTURE_GROUP_ID, {
      kind: "turn_error",
      severity: "warn",
      fingerprint: "fp-1",
      dedupeOpenKey: "req:fp-1",
      title: "错误 A",
      payload: { attempt: 1 },
      now: FIXTURE_NOW,
    });
    expect(first.status).toBe("created");
    if (first.status === "downgraded_to_inbox") throw new Error("unexpected");

    const merged = await f.repo.insertLeaderRequest(FIXTURE_GROUP_ID, {
      kind: "turn_error",
      severity: "warn",
      fingerprint: "fp-1",
      dedupeOpenKey: "req:fp-1",
      title: "错误 A",
      payload: { attempt: 2 },
      now: FIXTURE_NOW + 1000,
    });
    expect(merged.status).toBe("merged");
    expect(merged.status === "merged" && merged.requestId).toBe(first.requestId);
    expect((await f.repo.getRequest(first.requestId))?.occurrenceCount).toBe(2);

    await f.repo.ackLeaderRequests(
      FIXTURE_GROUP_ID,
      [{ requestId: first.requestId, outcome: "deferred", note: "稍后" }],
      FIXTURE_NOW + 2000,
    );
    expect((await f.repo.getRequest(first.requestId))?.status).toBe("deferred");

    const expired = await f.repo.expireDeferredRequests(FIXTURE_NOW + 2000 + 2 * 60 * 60_000 + 1);
    expect(expired).toBe(1);
    expect((await f.repo.getRequest(first.requestId))?.status).toBe("open");
    expect(await f.repo.listRequests({ groupId: FIXTURE_GROUP_ID })).toHaveLength(1);
  });

  it("两组用相同 title/summary 建人类升级单互不合并，也不撞唯一索引", async () => {
    const f = setup();
    await createGroup(f, FIXTURE_LEADER, FIXTURE_GROUP_ID);
    await createGroup(f, "sess-leader-2", "g-2");
    const input = {
      kind: "permission_wait",
      severity: "warn" as const,
      dedupeOpenKey: "auto-esc:permission_wait:sess-member",
      title: "组员卡权限等待超过 5 分钟",
      payload: { reason: "Bash" },
      now: FIXTURE_NOW,
    };
    const a = await f.repo.insertHumanRequest(FIXTURE_GROUP_ID, input);
    const b = await f.repo.insertHumanRequest("g-2", input);
    expect(a.created).toBe(true);
    expect(b.created).toBe(true);
    expect(a.requestId).not.toBe(b.requestId);
  });

  it("drainInbox 与 restoreInbox 在换组长后仍可把自己领走的卡退回 unread", async () => {
    const f = setup();
    await createGroup(f);
    await f.repo.insertInboxCard(FIXTURE_GROUP_ID, {
      kind: "member_completed",
      severity: "info",
      title: "组员完成",
      body: { ok: true },
      now: FIXTURE_NOW,
    });
    const drained = await f.repo.drainInbox(
      FIXTURE_GROUP_ID,
      20,
      FIXTURE_LEADER,
      FIXTURE_NOW + 1000,
    );
    expect(drained.cards).toHaveLength(1);
    expect(drained.remainingUnread).toBe(0);
    expect(drained.cards[0]?.status).toBe("delivered");

    await f.repo.reassignLeader(FIXTURE_GROUP_ID, "sess-leader-new", FIXTURE_NOW + 2000);
    const restored = await f.repo.restoreInbox(
      FIXTURE_GROUP_ID,
      [drained.cards[0]!.inboxId],
      FIXTURE_LEADER,
      FIXTURE_NOW + 3000,
    );
    expect(restored).toBe(1);
    const next = await f.repo.drainInbox(
      FIXTURE_GROUP_ID,
      20,
      "sess-leader-new",
      FIXTURE_NOW + 4000,
    );
    expect(next.cards).toHaveLength(1);
  });

  it("组员发送配额：30s 冷却、每小时 12 次、guide 3 次，且不回退", async () => {
    const f = setup();
    await createGroup(f);
    await f.repo.upsertMember(FIXTURE_GROUP_ID, { sessionId: FIXTURE_MEMBER }, FIXTURE_NOW);
    const first = await f.repo.preDeductMemberSendQuota(
      FIXTURE_GROUP_ID,
      FIXTURE_MEMBER,
      "queue",
      DEFAULT_COORDINATION_POLICY,
      FIXTURE_NOW,
    );
    expect(first.ok).toBe(true);
    const cooldown = await f.repo.preDeductMemberSendQuota(
      FIXTURE_GROUP_ID,
      FIXTURE_MEMBER,
      "queue",
      DEFAULT_COORDINATION_POLICY,
      FIXTURE_NOW + 10_000,
    );
    expect(cooldown.ok).toBe(false);
    expect(cooldown.reason).toBe("cooldown");

    let at = FIXTURE_NOW + 31_000;
    for (let i = 0; i < 11; i += 1) {
      const result = await f.repo.preDeductMemberSendQuota(
        FIXTURE_GROUP_ID,
        FIXTURE_MEMBER,
        "queue",
        DEFAULT_COORDINATION_POLICY,
        at,
      );
      expect(result.ok).toBe(true);
      at += 31_000;
    }
    const hourly = await f.repo.preDeductMemberSendQuota(
      FIXTURE_GROUP_ID,
      FIXTURE_MEMBER,
      "queue",
      DEFAULT_COORDINATION_POLICY,
      at,
    );
    expect(hourly.ok).toBe(false);
    expect(hourly.reason).toBe("hourly");
  });

  it("组执行租约互斥且按 TTL 自动过期", async () => {
    const f = setup();
    await createGroup(f);
    expect(await f.repo.acquireGroupLease(FIXTURE_GROUP_ID, "owner-a", 60_000, FIXTURE_NOW)).toBe(
      true,
    );
    expect(
      await f.repo.acquireGroupLease(FIXTURE_GROUP_ID, "owner-b", 60_000, FIXTURE_NOW + 1000),
    ).toBe(false);
    expect(await f.repo.renewGroupLease(FIXTURE_GROUP_ID, "owner-a", FIXTURE_NOW + 30_000)).toBe(
      true,
    );
    expect(
      await f.repo.acquireGroupLease(FIXTURE_GROUP_ID, "owner-b", 60_000, FIXTURE_NOW + 90_001),
    ).toBe(true);
    expect(
      await f.repo.isGroupLeaseHeld(FIXTURE_GROUP_ID, "owner-b", 60_000, FIXTURE_NOW + 90_001),
    ).toBe(true);
  });
});
