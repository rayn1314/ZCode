import { describe, expect, it, vi } from "vitest";
import { assertSessionInWorkspace } from "../src/session-coordination/ownership.js";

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
