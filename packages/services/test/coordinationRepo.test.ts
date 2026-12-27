import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { COORDINATION_SCHEMA_SQL } from "../src/session/tasksDatabase/coordination-schema-v12.js";
import { applyCoordinationRoundtableAMigration } from "../src/session/tasksDatabase/coordination-schema-v13.js";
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
  it("同一时刻一个组长会话至多属于一个 active 组，唯一索引兜底", async () => {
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
    ).rejects.toThrow("该会话已经是另一个进行中圆桌的组长");
    expect(() =>
      f.db
        .prepare(
          `INSERT INTO coord_groups(group_id, workspace_key, workspace_path, leader_session_id, created_at, updated_at)
           VALUES ('g-raw', 'ws-key', ?, ?, ?, ?)`,
        )
        .run(FIXTURE_WORKSPACE, FIXTURE_LEADER, FIXTURE_NOW, FIXTURE_NOW),
    ).toThrow();
  });

  it("结束圆桌转只读历史后，组长会话可被新圆桌复用", async () => {
    const f = setup();
    await createGroup(f);
    await f.repo.endGroup(FIXTURE_GROUP_ID, FIXTURE_NOW + 1000);
    expect(await f.repo.getGroupByLeader(FIXTURE_LEADER)).toBeNull();
    const next = await f.repo.createGroup({
      groupId: "g-next",
      title: "新圆桌",
      workspaceKey: "ws-key",
      workspacePath: FIXTURE_WORKSPACE,
      leaderSessionId: FIXTURE_LEADER,
      now: FIXTURE_NOW + 2000,
    });
    expect(next.leaderSessionId).toBe(FIXTURE_LEADER);
    expect(next.status).toBe("active");
    expect((await f.repo.getGroup(FIXTURE_GROUP_ID))?.status).toBe("ended");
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

  it("0013 迁移幂等：老库补齐组新列并新建 coord_operations，默认 active/advisory/not_ready", () => {
    const db = new DatabaseSync(":memory:");
    try {
      db.exec(COORDINATION_SCHEMA_SQL);
      db.prepare(
        `INSERT INTO coord_groups(group_id, title, workspace_key, workspace_path, leader_session_id, created_at, updated_at)
         VALUES ('g-old', '旧组', 'ws', '/tmp/ws', 'sess-old', 1, 1)`,
      ).run();
      applyCoordinationRoundtableAMigration(db);
      applyCoordinationRoundtableAMigration(db);
      const columns = new Set(
        db
          .prepare("PRAGMA table_info(coord_groups)")
          .all()
          .map((entry) => String(entry.name)),
      );
      for (const column of [
        "status",
        "mode",
        "leader_state",
        "leader_state_reason",
        "goal",
        "ended_at",
      ]) {
        expect(columns.has(column)).toBe(true);
      }
      const row = db
        .prepare(`SELECT status, mode, leader_state FROM coord_groups WHERE group_id = 'g-old'`)
        .get() as Record<string, unknown>;
      expect(row).toMatchObject({ status: "active", mode: "advisory", leader_state: "not_ready" });
      expect(
        db
          .prepare(
            `SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'coord_operations'`,
          )
          .get(),
      ).toBeTruthy();
    } finally {
      db.close();
    }
  });

  it("A 阶段组状态：默认字段、updateLeaderState、endGroup 只读保留与 findActiveOccupancy", async () => {
    const f = setup();
    const created = await f.repo.createGroup({
      groupId: FIXTURE_GROUP_ID,
      title: "圆桌",
      workspaceKey: "ws-key",
      workspacePath: FIXTURE_WORKSPACE,
      leaderSessionId: FIXTURE_LEADER,
      goal: "把目标说清楚",
      now: FIXTURE_NOW,
    });
    expect(created).toMatchObject({
      status: "active",
      // B 阶段新桌默认 delegated；存量 advisory 组仍可显式创建并保持只读语义。
      mode: "delegated",
      leaderState: "not_ready",
      goal: "把目标说清楚",
      endedAt: null,
      authVersion: 1,
      pausedAt: null,
    });
    const ready = await f.repo.updateLeaderState(FIXTURE_GROUP_ID, "ready", null, FIXTURE_NOW + 1);
    expect(ready.leaderState).toBe("ready");
    expect(ready.leaderStateReason).toBeNull();
    await f.repo.upsertMember(FIXTURE_GROUP_ID, { sessionId: FIXTURE_MEMBER }, FIXTURE_NOW);
    expect(await f.repo.findActiveOccupancy(FIXTURE_LEADER)).toEqual({
      groupId: FIXTURE_GROUP_ID,
      role: "leader",
    });
    expect(await f.repo.findActiveOccupancy(FIXTURE_MEMBER)).toEqual({
      groupId: FIXTURE_GROUP_ID,
      role: "member",
    });
    expect(await f.repo.findActiveOccupancy("sess-free")).toBeNull();

    const ended = await f.repo.endGroup(FIXTURE_GROUP_ID, FIXTURE_NOW + 2);
    expect(ended).toMatchObject({ status: "ended", enabled: false, endedAt: FIXTURE_NOW + 2 });
    expect(await f.repo.listEnabledGroups()).toEqual([]);
    expect(await f.repo.listGroups()).toHaveLength(1);
    expect(await f.repo.listMembers(FIXTURE_GROUP_ID)).toHaveLength(1);
    expect(await f.repo.findActiveOccupancy(FIXTURE_MEMBER)).toBeNull();
    const endedAgain = await f.repo.endGroup(FIXTURE_GROUP_ID, FIXTURE_NOW + 100);
    expect(endedAgain.endedAt).toBe(FIXTURE_NOW + 2);
  });

  it("操作幂等账本：pending/attach/complete/fail/reopen 事务写且按 operationId 唯一", async () => {
    const f = setup();
    const first = await f.repo.createPendingOperation({
      operationId: "op-1",
      kind: "create_group",
      requestHash: "hash-a",
      now: FIXTURE_NOW,
    });
    expect(first.created).toBe(true);
    expect(first.row).toMatchObject({ status: "pending", requestHash: "hash-a" });
    const duplicate = await f.repo.createPendingOperation({
      operationId: "op-1",
      kind: "create_group",
      requestHash: "hash-b",
      now: FIXTURE_NOW + 1,
    });
    expect(duplicate.created).toBe(false);
    expect(duplicate.row.requestHash).toBe("hash-a");

    const attached = await f.repo.attachOperationLeader(
      "op-1",
      { leaderSessionId: FIXTURE_LEADER, groupId: FIXTURE_GROUP_ID },
      FIXTURE_NOW + 2,
    );
    expect(attached).toMatchObject({
      leaderSessionId: FIXTURE_LEADER,
      groupId: FIXTURE_GROUP_ID,
    });
    const completed = await f.repo.completeOperation(
      "op-1",
      { groupId: FIXTURE_GROUP_ID },
      FIXTURE_NOW + 3,
    );
    expect(completed.status).toBe("completed");
    expect(completed.resultJson).toBe(JSON.stringify({ groupId: FIXTURE_GROUP_ID }));

    await f.repo.createPendingOperation({
      operationId: "op-2",
      kind: "end_group",
      requestHash: "hash-c",
      now: FIXTURE_NOW,
    });
    const failed = await f.repo.failOperation(
      "op-2",
      { error: { code: "conflict", message: "x" } },
      FIXTURE_NOW + 1,
    );
    expect(failed.status).toBe("failed");
    expect((await f.repo.getOperation("op-2"))?.resultJson).toContain("conflict");
    const reopened = await f.repo.claimOperation({
      operationId: "op-2",
      ownerToken: "owner-a",
      leaseMs: 1_000,
      reopenFailed: true,
      now: FIXTURE_NOW + 2,
    });
    expect(reopened.claimed).toBe(true);
    expect(reopened.row).toMatchObject({
      status: "pending",
      resultJson: null,
      claimOwner: "owner-a",
    });
    // 认领租约未过期时，另一执行者不能接管同一操作，避免并发重试重复建组长。
    const busy = await f.repo.claimOperation({
      operationId: "op-2",
      ownerToken: "owner-b",
      leaseMs: 1_000,
      now: FIXTURE_NOW + 3,
    });
    expect(busy.claimed).toBe(false);
    expect(busy.row.claimOwner).toBe("owner-a");
    // 租约过期视为执行者崩溃，可由后续重试接管。
    const takeover = await f.repo.claimOperation({
      operationId: "op-2",
      ownerToken: "owner-b",
      leaseMs: 1_000,
      now: FIXTURE_NOW + 2 + 1_000,
    });
    expect(takeover.claimed).toBe(true);
    expect(takeover.row.claimOwner).toBe("owner-b");
    // 旧认领人迟到的失败回调不能覆盖接管后的记录；已完成操作也不能被失败回调覆盖。
    const staleFail = await f.repo.failOperation(
      "op-2",
      { error: { code: "x", message: "stale" } },
      FIXTURE_NOW + 1_100,
      "owner-a",
    );
    expect(staleFail.status).toBe("pending");
    const failedByOwner = await f.repo.failOperation(
      "op-2",
      { error: { code: "x", message: "real" } },
      FIXTURE_NOW + 1_200,
      "owner-b",
    );
    expect(failedByOwner.status).toBe("failed");
    // 失败清空 claim_owner 后，旧认领人迟到的 complete 也不能把 failed 覆盖成 completed。
    const staleComplete = await f.repo.completeOperation(
      "op-2",
      { ok: true },
      FIXTURE_NOW + 1_300,
      "owner-a",
    );
    expect(staleComplete.status).toBe("failed");
    await f.repo.failOperation("op-1", { error: { code: "x", message: "late" } }, FIXTURE_NOW + 10);
    expect((await f.repo.getOperation("op-1"))?.status).toBe("completed");
    expect(await f.repo.getOperation("op-missing")).toBeNull();
  });
});
