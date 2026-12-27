import { describe, expect, it, vi } from "vitest";
import {
  assertSessionInWorkspace,
  evaluateMemberEligibility,
  type SessionWorkspaceOwnershipDeps,
} from "../src/session-coordination/ownership.js";

describe("assertSessionInWorkspace：归属校验单一判据", () => {
  it("只查未归档未删除的任务索引，不传 pinned/provider", async () => {
    const listTaskMetas = vi.fn(async () => [{ taskId: "sess-pinned" }]);
    const listDeletedTaskIds = vi.fn(async () => [] as string[]);
    await assertSessionInWorkspace(
      {
        taskIndexRepo: { listTaskMetas } as never,
        zcodeTaskService: { listDeletedTaskIds } as never,
      },
      { workspacePath: "/tmp/ws", sessionId: "sess-pinned" },
    );
    expect(listTaskMetas).toHaveBeenCalledWith({
      workspacePath: "/tmp/ws",
      includeDeleted: false,
      archived: false,
    });
    expect(listDeletedTaskIds).toHaveBeenCalledWith({ workspacePath: "/tmp/ws" });
    expect(listTaskMetas.mock.calls[0]?.[0]).not.toHaveProperty("pinned");
    expect(listTaskMetas.mock.calls[0]?.[0]).not.toHaveProperty("provider");
  });

  it("workspace_identity 同时透传给 listTaskMetas 与 listDeletedTaskIds", async () => {
    const listTaskMetas = vi.fn(async () => [{ taskId: "sess-remote" }]);
    const listDeletedTaskIds = vi.fn(async () => [] as string[]);
    await assertSessionInWorkspace(
      {
        taskIndexRepo: { listTaskMetas } as never,
        zcodeTaskService: { listDeletedTaskIds } as never,
      },
      {
        workspacePath: "/tmp/ws",
        workspaceIdentity: "ws-identity-1",
        sessionId: "sess-remote",
      },
    );
    expect(listTaskMetas).toHaveBeenCalledWith({
      workspacePath: "/tmp/ws",
      workspaceIdentity: "ws-identity-1",
      includeDeleted: false,
      archived: false,
    });
    expect(listDeletedTaskIds).toHaveBeenCalledWith({
      workspacePath: "/tmp/ws",
      workspaceIdentity: "ws-identity-1",
    });
  });

  it("不在索引或已删除会话抛 invalid_input", async () => {
    const deps = {
      taskIndexRepo: { listTaskMetas: vi.fn(async () => []) } as never,
      zcodeTaskService: { listDeletedTaskIds: vi.fn(async () => ["sess-deleted"]) } as never,
    };
    await expect(
      assertSessionInWorkspace(deps, { workspacePath: "/tmp/ws", sessionId: "sess-missing" }),
    ).rejects.toMatchObject({ code: "invalid_input" });
    await expect(
      assertSessionInWorkspace(deps, { workspacePath: "/tmp/ws", sessionId: "sess-deleted" }),
    ).rejects.toMatchObject({ code: "invalid_input" });
  });
});

interface EligibilityFixtureInput {
  active?: Array<Record<string, unknown>>;
  archivedIds?: string[];
  deleted?: string[];
  metaById?: Record<string, Record<string, unknown> | null>;
  global?: Array<Record<string, unknown>>;
  occupancy?: Record<string, { groupId: string; role: "leader" | "member" }>;
  kinds?: Record<string, string>;
}

function makeEligibilityDeps(input: EligibilityFixtureInput): SessionWorkspaceOwnershipDeps {
  const active = input.active ?? [];
  const archivedIds = input.archivedIds ?? [];
  const listTaskMetas = vi.fn(
    async (params: {
      workspacePath?: string;
      workspaceIdentity?: string;
      includeDeleted?: boolean;
      archived?: boolean;
    }) => {
      if (!params.workspacePath) return input.global ?? [];
      if (params.archived === true) {
        return archivedIds.map((taskId) => ({
          taskId,
          workspacePath: params.workspacePath,
          ...(params.workspaceIdentity ? { workspaceIdentity: params.workspaceIdentity } : {}),
        }));
      }
      if (params.includeDeleted) {
        return [...active, ...(input.global ?? []).map((meta) => ({ ...meta }))];
      }
      return active;
    },
  );
  return {
    taskIndexRepo: {
      listTaskMetas,
      isTaskArchived: vi.fn(async ({ taskId }: { taskId: string }) => archivedIds.includes(taskId)),
      getTaskMeta: vi.fn(
        async ({ taskId }: { taskId: string }) => input.metaById?.[taskId] ?? null,
      ),
    } as never,
    zcodeTaskService: {
      listDeletedTaskIds: vi.fn(async () => input.deleted ?? []),
    } as never,
    findActiveOccupancy: vi.fn(async (sessionId: string) => input.occupancy?.[sessionId] ?? null),
    lookupSessionKind: vi.fn(
      async (_target: unknown, sessionId: string) => input.kinds?.[sessionId],
    ),
  };
}

describe("evaluateMemberEligibility：逐项拒绝原因", () => {
  const workspacePath = "/tmp/ws";
  const activeMetas = [
    { taskId: "sess-ok", workspacePath },
    { taskId: "sess-automation", workspacePath, cronAutomationId: "cron-1" },
    { taskId: "sess-offpeak", workspacePath, offPeakTaskId: "off-1" },
    { taskId: "sess-child", workspacePath },
    { taskId: "sess-member-elsewhere", workspacePath },
    { taskId: "sess-leader-elsewhere", workspacePath },
    { taskId: "sess-leader-self", workspacePath },
    { taskId: "sess-member-self", workspacePath },
  ];

  function deps(): SessionWorkspaceOwnershipDeps {
    return makeEligibilityDeps({
      active: activeMetas,
      archivedIds: ["sess-archived"],
      deleted: ["sess-deleted"],
      metaById: { "sess-no-first": { taskId: "sess-no-first" } },
      global: [{ taskId: "sess-other-workspace", workspacePath: "/tmp/other" }],
      kinds: { "sess-child": "subagent_child" },
      occupancy: {
        "sess-member-elsewhere": { groupId: "g-other", role: "member" },
        "sess-leader-elsewhere": { groupId: "g-other", role: "leader" },
        "sess-leader-self": { groupId: "g-self", role: "leader" },
        "sess-member-self": { groupId: "g-self", role: "member" },
      },
    });
  }

  async function codeOf(
    sessionId: string,
    extra: Partial<Parameters<typeof evaluateMemberEligibility>[1]> = {},
  ) {
    const result = await evaluateMemberEligibility(deps(), {
      workspacePath,
      sessionId,
      ...extra,
    });
    return result.ok ? "ok" : result.code;
  }

  it("索引状态：存在/不存在/删除/归档/无首轮/自动化/子代理/跨工作区", async () => {
    expect(await codeOf("sess-ok")).toBe("ok");
    expect(await codeOf("sess-ghost")).toBe("not_found");
    expect(await codeOf("sess-deleted")).toBe("deleted");
    expect(await codeOf("sess-archived")).toBe("archived");
    expect(await codeOf("sess-no-first")).toBe("no_first_turn");
    expect(await codeOf("sess-automation")).toBe("automation");
    expect(await codeOf("sess-offpeak")).toBe("automation");
    expect(await codeOf("sess-child")).toBe("not_root_session");
    expect(await codeOf("sess-other-workspace")).toBe("workspace_mismatch");
  });

  it("异设备同路径：workspaceIdentity 不同报 workspace_mismatch", async () => {
    const depsWithIdentity = makeEligibilityDeps({
      active: [],
      global: [
        {
          taskId: "sess-same-path-other-device",
          workspacePath,
          workspaceIdentity: "device-b",
        },
      ],
    });
    const result = await evaluateMemberEligibility(depsWithIdentity, {
      workspacePath,
      workspaceIdentity: "device-a",
      sessionId: "sess-same-path-other-device",
    });
    expect(result).toMatchObject({ ok: false, code: "workspace_mismatch" });
  });

  it("异工作区且未落首轮索引：全局回查包含未落首轮索引行，报 workspace_mismatch 而非 not_found", async () => {
    const depsWithNoFirst = makeEligibilityDeps({
      active: [],
      global: [{ taskId: "sess-other-no-first", workspacePath: "/tmp/other" }],
    });
    const result = await evaluateMemberEligibility(depsWithNoFirst, {
      workspacePath,
      sessionId: "sess-other-no-first",
    });
    expect(result).toMatchObject({ ok: false, code: "workspace_mismatch" });
    const listTaskMetas = depsWithNoFirst.taskIndexRepo.listTaskMetas as ReturnType<typeof vi.fn>;
    const globalCall = listTaskMetas.mock.calls.find((call) => !call[0]?.workspacePath);
    expect(globalCall?.[0]).toMatchObject({ includeDeleted: true, includeNoFirstTurn: true });
  });

  it("一桌占用：他桌成员/组长、本组成员/组长与重复登记", async () => {
    expect(await codeOf("sess-member-elsewhere")).toBe("already_in_group");
    expect(await codeOf("sess-leader-elsewhere")).toBe("is_leader");
    // 本组组长不能当组员；本组成员不能重复加入
    expect(await codeOf("sess-leader-self", { groupId: "g-self", role: "member" })).toBe(
      "is_leader",
    );
    expect(await codeOf("sess-member-self", { groupId: "g-self", role: "member" })).toBe(
      "already_in_group",
    );
    // 允许更新本组已有成员元数据
    expect(
      await codeOf("sess-member-self", {
        groupId: "g-self",
        role: "member",
        allowExistingInGroup: true,
      }),
    ).toBe("ok");
    // 同组组长可继续担任组长；本组成员不能改任组长
    expect(await codeOf("sess-leader-self", { groupId: "g-self", role: "leader" })).toBe("ok");
    expect(await codeOf("sess-member-self", { groupId: "g-self", role: "leader" })).toBe(
      "already_in_group",
    );
  });
});
