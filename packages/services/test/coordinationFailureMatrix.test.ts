import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { COORDINATION_CLIENT_ID } from "@zcode/shared";
import { CoordinationDeliveryEngine } from "../src/session-coordination/delivery.js";
import { HumanEscalationNotifier } from "../src/session-coordination/escalation.js";
import { buildGitProbeArgv, probeMemberWorktree } from "../src/session-coordination/git-probes.js";
import {
  createHumanCoordinationService,
  type SessionWorkspaceLookupDeps,
} from "../src/session-coordination/human-service.js";
import { CoordinationToolService } from "../src/session-coordination/tool-service.js";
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
  payload: { text?: string; requestedDelivery?: string };
}

interface MatrixContext {
  fixture: CoordinationTestFixture;
  delivery: CoordinationDeliveryEngine;
  human: HumanEscalationNotifier;
  agent: { sendConversationCommandV4: ReturnType<typeof vi.fn> };
  tasks: { resumeTask: ReturnType<typeof vi.fn> };
  sends: EnvelopeLike[];
  resumes: string[];
  now: { value: number };
  group: Awaited<ReturnType<CoordinationTestFixture["repo"]["getGroup"]>>;
}

let fixture: CoordinationTestFixture | undefined;

function setup(options: { isSessionRunning?: () => boolean } = {}): MatrixContext {
  fixture = createCoordinationFixture();
  const now = { value: FIXTURE_NOW };
  const sends: EnvelopeLike[] = [];
  const resumes: string[] = [];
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
  const human = new HumanEscalationNotifier({ repo: fixture.repo, now: () => now.value });
  const delivery = new CoordinationDeliveryEngine({
    repo: fixture.repo,
    agent: agent as never,
    tasks: tasks as never,
    human,
    now: () => now.value,
    isSessionRunning: options.isSessionRunning ?? (() => true),
  });
  return { fixture, delivery, human, agent, tasks, sends, resumes, now, group: null };
}

async function seedGroup(ctx: MatrixContext): Promise<void> {
  await ctx.fixture.repo.createGroup({
    groupId: FIXTURE_GROUP_ID,
    title: "协调组",
    workspaceKey: "ws-key",
    workspacePath: FIXTURE_WORKSPACE,
    leaderSessionId: FIXTURE_LEADER,
    mode: "delegated",
    now: ctx.now.value,
  });
  await ctx.fixture.repo.acquireGroupLease(FIXTURE_GROUP_ID, "owner-matrix", 60_000, ctx.now.value);
  await ctx.fixture.repo.upsertMember(
    FIXTURE_GROUP_ID,
    { sessionId: FIXTURE_MEMBER },
    ctx.now.value,
  );
  ctx.group = (await ctx.fixture.repo.getGroup(FIXTURE_GROUP_ID))!;
}

afterEach(() => {
  fixture?.close();
  fixture = undefined;
});

describe("E10 与发送失败矩阵", () => {
  it("组长会话不存在（proto.sessionNotFound）→ 落 target='human' 找人单，未闭合请求保留", async () => {
    const ctx = setup();
    await seedGroup(ctx);
    const created = await ctx.fixture.repo.insertLeaderRequest(FIXTURE_GROUP_ID, {
      kind: "turn_error",
      severity: "warn",
      fingerprint: "fp-leader-missing",
      title: "组员报错",
      payload: {},
      now: ctx.now.value,
    });
    if (created.status === "downgraded_to_inbox") throw new Error("unexpected");

    ctx.agent.sendConversationCommandV4.mockImplementationOnce(
      async (input: { envelope: EnvelopeLike }) => {
        ctx.sends.push(input.envelope);
        return { ok: false, status: "rejected", reasonCode: "proto.sessionNotFound" };
      },
    );
    ctx.now.value = FIXTURE_NOW + 21_000;
    await ctx.delivery.tickGroup(ctx.group!, "owner-matrix");

    const humanRows = await ctx.fixture.repo.listRequests({
      groupId: FIXTURE_GROUP_ID,
      target: "human",
    });
    expect(humanRows).toHaveLength(1);
    expect(humanRows[0]).toMatchObject({
      kind: "leader_missing",
      severity: "critical",
      deliveryStatus: "sent",
      firstDispatchedAt: null,
    });
    const leaderRow = (await ctx.fixture.repo.getRequest(created.requestId))!;
    expect(leaderRow.status).toBe("open");
    expect(leaderRow.deliveryStatus).toBe("pending");
    expect(leaderRow.batchKey).not.toBeNull();
  });

  it("组员会话不存在（resumeTask 抛错或 ACK proto.sessionNotFound）→ enabled=0 + member_missing 知会卡", async () => {
    const ctx = setup({ isSessionRunning: () => false });
    await seedGroup(ctx);
    await ctx.fixture.repo.upsertMember(
      FIXTURE_GROUP_ID,
      { sessionId: "sess-member-2" },
      ctx.now.value,
    );

    ctx.tasks.resumeTask.mockImplementationOnce(async () => {
      throw Object.assign(new Error("session not found"), { code: "proto.sessionNotFound" });
    });
    const first = await ctx.delivery.sendToMemberWithQuota({
      group: ctx.group!,
      sessionId: FIXTURE_MEMBER,
      content: "请修复",
      delivery: "queue",
      commandId: "coord-send-missing-1",
      now: ctx.now.value,
    });
    expect(first.status).toBe("unavailable");
    expect(ctx.sends).toHaveLength(0);
    expect((await ctx.fixture.repo.getMember(FIXTURE_GROUP_ID, FIXTURE_MEMBER))?.enabled).toBe(
      false,
    );

    ctx.agent.sendConversationCommandV4.mockImplementationOnce(
      async (input: { envelope: EnvelopeLike }) => {
        ctx.sends.push(input.envelope);
        return { ok: false, status: "rejected", reasonCode: "proto.sessionNotFound" };
      },
    );
    const second = await ctx.delivery.sendToMemberWithQuota({
      group: ctx.group!,
      sessionId: "sess-member-2",
      content: "请修复",
      delivery: "queue",
      commandId: "coord-send-missing-2",
      now: ctx.now.value + 31_000,
    });
    expect(second.status).toBe("unavailable");
    expect((await ctx.fixture.repo.getMember(FIXTURE_GROUP_ID, "sess-member-2"))?.enabled).toBe(
      false,
    );

    const cards = (await ctx.fixture.repo.readInbox(FIXTURE_GROUP_ID)).cards;
    expect(cards).toHaveLength(2);
    expect(cards.every((card) => card.kind === "member_missing" && card.status === "unread")).toBe(
      true,
    );
  });

  it("resumeTask 抛错 → sendConversationCommandV4 0 次且返回 unavailable，配额不回退（30s 内重试 rate_limited）", async () => {
    const ctx = setup({ isSessionRunning: () => false });
    await seedGroup(ctx);
    ctx.tasks.resumeTask.mockImplementationOnce(async () => {
      throw new Error("host busy");
    });
    const failed = await ctx.delivery.sendToMemberWithQuota({
      group: ctx.group!,
      sessionId: FIXTURE_MEMBER,
      content: "hi",
      delivery: "queue",
      commandId: "coord-send-resume-fail",
      now: ctx.now.value,
    });
    expect(failed.status).toBe("unavailable");
    expect(ctx.sends).toHaveLength(0);
    expect(ctx.agent.sendConversationCommandV4).not.toHaveBeenCalled();
    const member = (await ctx.fixture.repo.getMember(FIXTURE_GROUP_ID, FIXTURE_MEMBER))!;
    expect(member.lastCoordSentAt).toBe(ctx.now.value);
    expect(member.sendWindowCount).toBe(1);

    ctx.tasks.resumeTask.mockClear();
    const retry = await ctx.delivery.sendToMemberWithQuota({
      group: ctx.group!,
      sessionId: FIXTURE_MEMBER,
      content: "hi",
      delivery: "queue",
      commandId: "coord-send-resume-retry",
      now: ctx.now.value + 10_000,
    });
    expect(retry.status).toBe("rate_limited");
    expect(ctx.tasks.resumeTask).not.toHaveBeenCalled();
    expect(ctx.agent.sendConversationCommandV4).not.toHaveBeenCalled();
  });

  it("明确非接纳 ACK 在第 2 次返回 rejected 时总调用 2 次立即停，不做额外传输重试", async () => {
    const ctx = setup();
    await seedGroup(ctx);
    ctx.agent.sendConversationCommandV4
      .mockImplementationOnce(async (input: { envelope: EnvelopeLike }) => {
        ctx.sends.push(input.envelope);
        throw new Error("simulated network timeout");
      })
      .mockImplementationOnce(async (input: { envelope: EnvelopeLike }) => {
        ctx.sends.push(input.envelope);
        return { ok: false, status: "rejected", reasonCode: "proto.rejected" };
      });
    const outcome = await ctx.delivery.sendToMemberWithQuota({
      group: ctx.group!,
      sessionId: FIXTURE_MEMBER,
      content: "same text",
      delivery: "queue",
      commandId: "coord-send-rejected-second",
      now: ctx.now.value,
    });
    expect(outcome.status).toBe("unavailable");
    expect(ctx.sends).toHaveLength(2);
    expect(ctx.agent.sendConversationCommandV4).toHaveBeenCalledTimes(2);
    expect(ctx.sends[0]!.commandId).toBe(ctx.sends[1]!.commandId);
    expect(ctx.sends[0]!.payload.text).toBe(ctx.sends[1]!.payload.text);
  });

  it("预扣成功后传输持续超时恰好 3 次同 envelope、配额只扣一份，30s 内重试 rate_limited；预扣失败则 0 调用", async () => {
    const ctx = setup();
    await seedGroup(ctx);
    // 预扣失败（冷却中）时 resumeTask 与 sendConversationCommandV4 均为 0 次。
    const quota = await ctx.fixture.repo.preDeductMemberSendQuota(
      FIXTURE_GROUP_ID,
      FIXTURE_MEMBER,
      "queue",
      ctx.group!.policy,
      ctx.now.value,
    );
    expect(quota.ok).toBe(true);
    const blocked = await ctx.delivery.sendToMemberWithQuota({
      group: ctx.group!,
      sessionId: FIXTURE_MEMBER,
      content: "blocked",
      delivery: "queue",
      commandId: "coord-send-blocked",
      now: ctx.now.value + 1_000,
    });
    expect(blocked.status).toBe("rate_limited");
    expect(ctx.resumes).toHaveLength(0);
    expect(ctx.agent.sendConversationCommandV4).not.toHaveBeenCalled();

    ctx.agent.sendConversationCommandV4.mockImplementation(
      async (input: { envelope: EnvelopeLike }) => {
        ctx.sends.push(input.envelope);
        throw new Error("network timeout");
      },
    );
    const failed = await ctx.delivery.sendToMemberWithQuota({
      group: ctx.group!,
      sessionId: FIXTURE_MEMBER,
      content: "hello",
      delivery: "queue",
      commandId: "coord-send-timeout",
      now: ctx.now.value + 31_000,
    });
    expect(failed.status).toBe("unavailable");
    expect(ctx.sends).toHaveLength(3);
    expect(new Set(ctx.sends.map((envelope) => envelope.commandId)).size).toBe(1);
    expect(new Set(ctx.sends.map((envelope) => envelope.payload.text)).size).toBe(1);
    expect(ctx.sends[0]!.clientId).toBe(COORDINATION_CLIENT_ID);
    const after = (await ctx.fixture.repo.getMember(FIXTURE_GROUP_ID, FIXTURE_MEMBER))!;
    expect(after.lastCoordSentAt).toBe(ctx.now.value + 31_000);
    expect(after.sendWindowCount).toBe(2);

    const retry = await ctx.delivery.sendToMemberWithQuota({
      group: ctx.group!,
      sessionId: FIXTURE_MEMBER,
      content: "hello",
      delivery: "queue",
      commandId: "coord-send-timeout-retry",
      now: ctx.now.value + 41_000,
    });
    expect(retry.status).toBe("rate_limited");
    expect(ctx.sends).toHaveLength(3);
  });
});

describe("归属校验与 CoordReadMember 固定 argv git 探针", () => {
  it("archived=1 会话返回 invalid_input 且不写成员表，pinned=1 会话在 createGroup/reassignLeader/upsertMember 正常通过", async () => {
    fixture = createCoordinationFixture();
    const listTaskMetas = vi.fn(async (params: { archived?: boolean; pinned?: boolean }) => {
      expect(params).not.toHaveProperty("pinned");
      return params.archived === false
        ? [
            { taskId: "sess-pinned-1", pinned: true, archived: false },
            { taskId: "sess-pinned-2", pinned: true, archived: false },
            { taskId: "sess-pinned-3", pinned: true, archived: false },
            { taskId: FIXTURE_MEMBER, pinned: false, archived: false },
          ]
        : [];
    });
    const listDeletedTaskIds = vi.fn(async (_params: Record<string, unknown>) => [] as string[]);
    const ownership: SessionWorkspaceLookupDeps = {
      taskIndexRepo: { listTaskMetas } as never,
      zcodeTaskService: { listDeletedTaskIds } as never,
    };
    const service = createHumanCoordinationService({
      repo: fixture.repo,
      ownership,
      coordinationEnabled: true,
      now: () => FIXTURE_NOW,
    });
    const base = {
      title: "协调组",
      workspaceKey: "ws-key",
      workspacePath: FIXTURE_WORKSPACE,
    };

    await expect(
      service.createGroup({ ...base, goal: "收口", leaderSessionId: "sess-archived" }),
    ).rejects.toMatchObject({ code: "invalid_input" });
    expect(await fixture.repo.listGroups()).toEqual([]);

    const created = await service.createGroup({
      ...base,
      goal: "收口",
      leaderSessionId: "sess-pinned-1",
    });
    const groupId = created.group.groupId;
    await expect(
      service.upsertMember({ groupId, sessionId: "sess-archived" }),
    ).rejects.toMatchObject({ code: "invalid_input" });
    expect(await fixture.repo.getMember(groupId, "sess-archived")).toBeNull();
    expect(await fixture.repo.listMembers(groupId)).toEqual([]);
    await expect(
      service.reassignLeader({ groupId, leaderSessionId: "sess-archived" }),
    ).rejects.toMatchObject({ code: "invalid_input" });
    expect((await fixture.repo.getGroup(groupId))?.leaderSessionId).toBe("sess-pinned-1");

    const member = await service.upsertMember({
      groupId,
      sessionId: "sess-pinned-2",
      worktreePath: null,
    });
    expect(member.member.sessionId).toBe("sess-pinned-2");
    const reassigned = await service.reassignLeader({ groupId, leaderSessionId: "sess-pinned-3" });
    expect(reassigned.leaderSessionId).toBe("sess-pinned-3");
    for (const call of listTaskMetas.mock.calls) {
      expect(call[0]).not.toHaveProperty("pinned");
      expect(call[0]).not.toHaveProperty("provider");
      if (call[0].archived === false) {
        expect(call[0]).toMatchObject({ includeDeleted: false, archived: false });
      }
    }
  });

  it("带 workspace_identity 的组在 createGroup/reassignLeader/upsertMember 全程透传身份且命中归属于本 workspace_key 的会话", async () => {
    fixture = createCoordinationFixture();
    const identity = "remote:server:cloud-1:/srv/proj";
    const listTaskMetas = vi.fn(async (params: Record<string, unknown>) =>
      params.workspaceIdentity === identity
        ? [
            { taskId: "sess-pinned-remote", pinned: true, archived: false },
            { taskId: "sess-pinned-remote-2", pinned: true, archived: false },
          ]
        : [],
    );
    const listDeletedTaskIds = vi.fn(async (_params: Record<string, unknown>) => [] as string[]);
    const service = createHumanCoordinationService({
      repo: fixture.repo,
      ownership: {
        taskIndexRepo: { listTaskMetas } as never,
        zcodeTaskService: { listDeletedTaskIds } as never,
      },
      coordinationEnabled: true,
      now: () => FIXTURE_NOW,
    });
    const created = await service.createGroup({
      title: "远端协调组",
      workspaceKey: identity,
      workspacePath: FIXTURE_WORKSPACE,
      workspaceIdentity: identity,
      goal: "远端收口",
      leaderSessionId: "sess-pinned-remote",
    });
    expect(created.group.workspaceIdentity).toBe(identity);
    await service.upsertMember({
      groupId: created.group.groupId,
      sessionId: "sess-pinned-remote-2",
      worktreePath: null,
    });
    expect(
      (
        await service.reassignLeader({
          groupId: created.group.groupId,
          leaderSessionId: "sess-pinned-remote",
        })
      ).leaderSessionId,
    ).toBe("sess-pinned-remote");
    for (const call of listTaskMetas.mock.calls) {
      expect(call[0]).toMatchObject({ workspaceIdentity: identity });
    }
    for (const call of listDeletedTaskIds.mock.calls) {
      expect(call[0]).toMatchObject({ workspaceIdentity: identity });
    }
  });

  it("固定 argv git 探针无 shell，失败/超时只返回 probeSkipped；CoordReadMember 透传 probeSkipped", async () => {
    expect(buildGitProbeArgv("/tmp/wt", "status")).toEqual([
      "--no-pager",
      "-c",
      "core.fsmonitor=false",
      "-c",
      "core.pager=cat",
      "-C",
      "/tmp/wt",
      "status",
      "--short",
    ]);
    expect(buildGitProbeArgv("/tmp/wt", "diff")).toEqual([
      "--no-pager",
      "-c",
      "core.fsmonitor=false",
      "-c",
      "core.pager=cat",
      "-C",
      "/tmp/wt",
      "diff",
      "--no-ext-diff",
      "--no-textconv",
      "--stat",
    ]);
    expect(await probeMemberWorktree({ worktreePath: "" })).toEqual({ probeSkipped: true });
    expect(
      await probeMemberWorktree({
        worktreePath: path.join(tmpdir(), "zcode-coord-no-such-worktree"),
      }),
    ).toEqual({ probeSkipped: true });

    const dir = mkdtempSync(path.join(tmpdir(), "zcode-coord-probe-"));
    try {
      execFileSync("git", ["init", "-q", dir]);
      expect(await probeMemberWorktree({ worktreePath: dir, timeoutMs: 1 })).toEqual({
        probeSkipped: true,
      });
      const ok = await probeMemberWorktree({ worktreePath: dir });
      expect(ok.probeSkipped).toBe(false);
      expect(typeof ok.git?.statusShort).toBe("string");
      expect(typeof ok.git?.diffStat).toBe("string");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }

    const ctx = setup();
    await seedGroup(ctx);
    const probeWorktree = vi.fn(async () => ({ probeSkipped: true }));
    const toolService = new CoordinationToolService({
      repo: ctx.fixture.repo,
      delivery: ctx.delivery,
      human: ctx.human,
      coordinationEnabled: () => true,
      probeWorktree,
      now: () => ctx.now.value,
    });
    const output = await toolService.readMember(
      { group: ctx.group!, callerSessionId: FIXTURE_LEADER, callId: "call-probe" },
      { sessionId: FIXTURE_MEMBER },
    );
    expect(probeWorktree).toHaveBeenCalledWith(null);
    expect(output.probeSkipped).toBe(true);
    expect(output.git).toBeUndefined();
  });
});
