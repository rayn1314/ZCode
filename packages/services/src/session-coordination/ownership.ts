import { isAuxiliarySessionKind } from "@zcode/shared";
import { CoordinationError } from "#src/session-coordination/errors.js";
import type { CoordinationRejectedMember } from "#src/session-coordination/contract.js";

export interface SessionWorkspaceOwnershipDeps {
  taskIndexRepo: Pick<import("#src/session/taskIndexRepo.js").TaskIndexRepo, "listTaskMetas"> &
    Partial<
      Pick<import("#src/session/taskIndexRepo.js").TaskIndexRepo, "getTaskMeta" | "isTaskArchived">
    >;
  zcodeTaskService: Pick<
    import("#src/session/zcodeTaskService.js").IZCodeTaskService,
    "listDeletedTaskIds"
  > &
    Partial<
      Pick<
        import("#src/session/zcodeTaskService.js").IZCodeTaskService,
        "listArchivedTasks" | "getTaskMeta"
      >
    >;
  /**
   * 查询会话是否被任意启用圆桌占用（组长/组员）。缺省时跳过占用检查（仅限无组上下文的旧单测）；
   * human-service 会默认注入 CoordinationRepo.findActiveOccupancy，避免调用方漏接。
   */
  findActiveOccupancy?: (
    sessionId: string,
  ) => Promise<{ groupId: string; role: "leader" | "member" } | null>;
  /**
   * 查询会话真实类型（interactive / fork / subagent_child / selection_side_chat...）。
   * tasks-index 只登记根会话，无法区分辅助会话；由 Host 通过 zcodeAgentService.listSessions 提供。
   * 缺省时按普通根会话处理（最保守判据：只有权威 sessionKind 明确为辅助会话才拒绝）。
   */
  lookupSessionKind?: (
    target: { workspacePath: string; workspaceIdentity?: string },
    sessionId: string,
  ) => Promise<string | undefined>;
}

export type SessionEligibilityCode = CoordinationRejectedMember["code"];

export type SessionEligibilityResult =
  | { ok: true }
  | { ok: false; code: SessionEligibilityCode; reason: string };

export interface EvaluateSessionEligibilityInput {
  workspacePath: string;
  workspaceIdentity?: string | null;
  sessionId: string;
  /** 目标组；用于区分「本组占用」与「他桌占用」，也用于允许同组组长重发/重派。 */
  groupId?: string;
  /** 拟任角色：member（默认）或 leader。组长不能同时登记为组员。 */
  role?: "leader" | "member";
  /** 更新本组已有成员元数据时允许保留原成员身份（不当作 already_in_group 拒绝）。 */
  allowExistingInGroup?: boolean;
}

function workspaceTarget(input: { workspacePath: string; workspaceIdentity?: string | null }): {
  workspacePath: string;
  workspaceIdentity?: string;
} {
  const workspaceIdentity = input.workspaceIdentity?.trim();
  return {
    workspacePath: input.workspacePath,
    ...(workspaceIdentity ? { workspaceIdentity } : {}),
  };
}

function sameWorkspaceKey(
  meta: { workspacePath?: string; workspaceIdentity?: string },
  target: { workspacePath: string; workspaceIdentity?: string },
): boolean {
  if (meta.workspacePath !== target.workspacePath) return false;
  return (meta.workspaceIdentity?.trim() ?? "") === (target.workspaceIdentity?.trim() ?? "");
}

/**
 * 会话加入/统筹圆桌的逐项资格校验。
 * 顺序：先查任务索引归属与状态（存在/删除/归档/无首轮/自动化/根会话），再查启用圆桌占用。
 * 异设备同路径按 workspacePath + workspaceIdentity 隔离；跨工作区直接报 workspace_mismatch。
 */
export async function evaluateMemberEligibility(
  deps: SessionWorkspaceOwnershipDeps,
  input: EvaluateSessionEligibilityInput,
): Promise<SessionEligibilityResult> {
  const target = workspaceTarget(input);
  const sessionId = input.sessionId;
  const role = input.role ?? "member";

  const [activeMetas, deletedIds] = await Promise.all([
    deps.taskIndexRepo.listTaskMetas({
      ...target,
      includeDeleted: false,
      archived: false,
    }),
    deps.zcodeTaskService.listDeletedTaskIds(target),
  ]);

  const activeMeta = activeMetas.find((meta) => meta.taskId === sessionId);
  if (!activeMeta) {
    if (deletedIds.includes(sessionId)) {
      return { ok: false, code: "deleted", reason: "会话已删除，不能加入圆桌" };
    }

    // 归档判定优先用仓库提供的精确查询；缺省时退回 listArchivedTasks / 归档列表查询。
    let archived = false;
    if (typeof deps.taskIndexRepo.isTaskArchived === "function") {
      archived = await deps.taskIndexRepo.isTaskArchived({ ...target, taskId: sessionId });
    } else if (typeof deps.zcodeTaskService.listArchivedTasks === "function") {
      const archivedMetas = await deps.zcodeTaskService.listArchivedTasks(target);
      archived = archivedMetas.some((meta) => meta.taskId === sessionId);
    } else {
      const archivedMetas = await deps.taskIndexRepo.listTaskMetas({
        ...target,
        includeDeleted: false,
        archived: true,
      });
      archived = archivedMetas.some((meta) => meta.taskId === sessionId);
    }
    if (archived) {
      return { ok: false, code: "archived", reason: "会话已归档，不能加入圆桌" };
    }

    // listTaskMetas 的未删除查询额外要求 cli_created_at IS NOT NULL；
    // 若 getTaskMeta 能读到行但活跃列表没有，说明它尚未落首轮索引（区别于彻底不存在）。
    const getTaskMeta =
      typeof deps.taskIndexRepo.getTaskMeta === "function"
        ? deps.taskIndexRepo.getTaskMeta.bind(deps.taskIndexRepo)
        : typeof deps.zcodeTaskService.getTaskMeta === "function"
          ? deps.zcodeTaskService.getTaskMeta.bind(deps.zcodeTaskService)
          : null;
    if (getTaskMeta) {
      const meta = await getTaskMeta({ ...target, taskId: sessionId });
      if (meta) {
        return {
          ok: false,
          code: "no_first_turn",
          reason: "会话尚未落首轮索引，稍后再试",
        };
      }
    }

    // 本工作区 includeDeleted 仍查不到，再全局找同 id（含未落首轮索引的行）：
    // 若命中且工作区不一致，说明它属于其它工作区（含异设备同路径），不能误报成 not_found。
    const globalMetas = await deps.taskIndexRepo.listTaskMetas({
      includeDeleted: true,
      includeNoFirstTurn: true,
    });
    const globalMeta = globalMetas.find((meta) => meta.taskId === sessionId);
    if (globalMeta) {
      if (!sameWorkspaceKey(globalMeta, target)) {
        return {
          ok: false,
          code: "workspace_mismatch",
          reason: "会话属于其它工作区（或另一设备的同名路径），不能跨工作区加入圆桌",
        };
      }
      // 同工作区：宿主提供了 getTaskMeta 时，未落首轮索引的行已在上面返回 no_first_turn，
      // 这里命中说明是已删除（deleted / cli_deleted）；未提供时无法区分，按未落首轮索引保守返回，
      // 避免把同工作区尚未落索引的会话误报成已删除。
      if (!getTaskMeta) {
        return { ok: false, code: "no_first_turn", reason: "会话尚未落首轮索引，稍后再试" };
      }
      return { ok: false, code: "deleted", reason: "会话已删除，不能加入圆桌" };
    }

    return {
      ok: false,
      code: "not_found",
      reason: "会话不在本圆桌工作区的任务索引内，可能不存在或尚未创建",
    };
  }

  if (activeMeta.cronAutomationId || activeMeta.offPeakTaskId) {
    return {
      ok: false,
      code: "automation",
      reason: "自动化或闲时任务会话不能加入圆桌",
    };
  }

  if (deps.lookupSessionKind) {
    try {
      const kind = await deps.lookupSessionKind(target, sessionId);
      if (kind && isAuxiliarySessionKind(kind)) {
        return {
          ok: false,
          code: "not_root_session",
          reason: "子代理、工作流子会话或侧边问答不能作为圆桌成员",
        };
      }
    } catch {
      // 查询会话类型失败时不臆断拒绝，按普通根会话继续；真正占用仍由后续检查兜底。
    }
  }

  const occupancy = deps.findActiveOccupancy ? await deps.findActiveOccupancy(sessionId) : null;
  if (occupancy) {
    if (input.groupId && occupancy.groupId === input.groupId) {
      if (role === "leader") {
        if (occupancy.role !== "leader") {
          return {
            ok: false,
            code: "already_in_group",
            reason: "该会话已是本圆桌成员，不能担任组长",
          };
        }
      } else if (occupancy.role === "leader") {
        return { ok: false, code: "is_leader", reason: "组长不能同时登记为组员" };
      } else if (!input.allowExistingInGroup) {
        return { ok: false, code: "already_in_group", reason: "该会话已在本圆桌中" };
      }
    } else if (occupancy.role === "leader") {
      return {
        ok: false,
        code: "is_leader",
        reason: "该会话已是另一个启用圆桌的组长，一个会话同时只能接受一桌调度",
      };
    } else {
      return {
        ok: false,
        code: "already_in_group",
        reason: "该会话已被另一个启用圆桌调度，一个会话同时只能接受一桌调度",
      };
    }
  }

  return { ok: true };
}

/**
 * 会话归属本 workspace 的唯一判据（兼容旧调用方）：校验失败统一抛 invalid_input。
 * 新代码需要区分逐项原因时直接使用 evaluateMemberEligibility。
 */
export async function assertSessionInWorkspace(
  deps: SessionWorkspaceOwnershipDeps,
  input: {
    workspacePath: string;
    workspaceIdentity?: string | null;
    sessionId: string;
    groupId?: string;
    role?: "leader" | "member";
    allowExistingInGroup?: boolean;
  },
): Promise<void> {
  const result = await evaluateMemberEligibility(deps, input);
  if (!result.ok) {
    throw new CoordinationError("invalid_input", result.reason);
  }
}
