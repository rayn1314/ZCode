import { CoordinationError } from "#src/session-coordination/errors.js";

export interface SessionWorkspaceOwnershipDeps {
  taskIndexRepo: Pick<import("#src/session/taskIndexRepo.js").TaskIndexRepo, "listTaskMetas">;
  zcodeTaskService: Pick<
    import("#src/session/zcodeTaskService.js").IZCodeTaskService,
    "listDeletedTaskIds"
  >;
}

/**
 * 会话归属本 workspace 的唯一判据：只查 tasks-index.sqlite 的未归档未删除任务；
 * 不传 pinned/provider（避免把侧栏置顶或非默认 provider 会话误拒）。
 */
export async function assertSessionInWorkspace(
  deps: SessionWorkspaceOwnershipDeps,
  input: {
    workspacePath: string;
    workspaceIdentity?: string | null;
    sessionId: string;
  },
): Promise<void> {
  const workspaceIdentity = input.workspaceIdentity ?? undefined;
  const target = {
    workspacePath: input.workspacePath,
    ...(workspaceIdentity ? { workspaceIdentity } : {}),
  };
  const [metas, deletedIds] = await Promise.all([
    deps.taskIndexRepo.listTaskMetas({
      ...target,
      includeDeleted: false,
      archived: false,
    }),
    deps.zcodeTaskService.listDeletedTaskIds(target),
  ]);
  const present = metas.some((meta) => meta.taskId === input.sessionId);
  const deleted = deletedIds.includes(input.sessionId);
  if (!present || deleted) {
    throw new CoordinationError(
      "invalid_input",
      "会话不在本组 workspace 的未归档任务索引内：可能不属于该 workspace、已归档、已删除或刚创建尚未落首轮索引（listTaskMetas SQL 含 cli_created_at IS NOT NULL），请核对后重试",
    );
  }
}
