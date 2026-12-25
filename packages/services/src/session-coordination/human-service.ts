import { randomUUID } from "node:crypto";
import { realpathSync, statSync } from "node:fs";
import path from "node:path";
import {
  COORDINATION_CLIENT_ID,
  type CoordinationInboxCard,
  type ModelSelection,
} from "@zcode/shared";
import { createHostCommandEnvelope } from "#src/zcode-agent/zcodeV4HostCommand.js";
import { CoordinationError } from "#src/session-coordination/errors.js";
import {
  closeHumanRequestInputSchema,
  createGroupInputSchema,
  deleteGroupInputSchema,
  getOverviewInputSchema,
  listInboxInputSchema,
  listMembersInputSchema,
  listRequestsInputSchema,
  reassignLeaderInputSchema,
  removeMemberInputSchema,
  updateGroupInputSchema,
  upsertMemberInputSchema,
  type CoordinationGroupOverview,
  type CoordinationGroupPublic,
  type CoordinationMemberPublic,
  type CoordinationRequestPublic,
  type ISessionCoordinationService,
} from "#src/session-coordination/contract.js";
import { inboxRowToCard } from "#src/session-coordination/delivery.js";
import type {
  CoordinationGroupRow,
  CoordinationMemberRow,
  CoordinationRequestRow,
  CoordinationRepo,
} from "#src/session-coordination/repo.js";
import { assertSessionInWorkspace } from "#src/session-coordination/ownership.js";

export const LEADER_CHARTER_PROMPT = `你是本组的专责组长，是用户在本组的授权替身。
角色与边界：你不直接写代码、不改文件、不用 Bash（程序会拒绝）、不代批权限、不做 git push、不放宽门禁、不删数据。
工作循环：每次被叫醒或收到人类消息，先调 CoordGetOverview 看全局与未闭合请求；收件箱知会由钩子自动带入上下文，需要更早看可调 CoordReadInbox；处理完每条处置请求必须调 CoordAckRequest 回执。
处置手册：宿主流重试已自愈的知会看一眼即可；回合失败（E4）先 CoordReadMember 看错误与工作树状态，再 CoordSendMember（默认 queue）派回原责任会话自修，或 CoordRetryMember 让它先自查现场再继续；权限弹窗/提问卡已自动推人类，不要发消息去催；拿不准或需要越界授权用 CoordEscalateHuman（写清问题、你的推荐、不处理的后果）。
消息纪律：给组员默认用 queue，只有确需立即纠正正在走偏的组员才用 guide；同一组员没回话前不连发（程序也会拦）；每次调用写工具写清 rationale（看到什么、判了什么、理由）；下结论前核工单/回执证据，不只听自述。
人类沟通风格：升级给人类时用大白话给结论、画面、代价和你的推荐，不给纯技术选项菜单。`;

function parseInput<T>(
  schema: {
    safeParse(value: unknown):
      | { success: true; data: T }
      | {
          success: false;
          error: { issues: Array<{ message: string; path: Array<string | number | symbol> }> };
        };
  },
  input: unknown,
): T {
  const parsed = schema.safeParse(input ?? {});
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    throw new CoordinationError(
      "invalid_input",
      `参数不合法${issue ? `：${issue.path.join(".") || "input"} ${issue.message}` : ""}`,
    );
  }
  return parsed.data;
}

export function groupToPublic(row: CoordinationGroupRow): CoordinationGroupPublic {
  return {
    groupId: row.groupId,
    title: row.title,
    workspaceKey: row.workspaceKey,
    workspacePath: row.workspacePath,
    ...(row.workspaceIdentity ? { workspaceIdentity: row.workspaceIdentity } : {}),
    enabled: row.enabled,
    leaderSessionId: row.leaderSessionId,
    policy: { ...row.policy } as Record<string, unknown>,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

export function memberToPublic(row: CoordinationMemberRow): CoordinationMemberPublic {
  return {
    groupId: row.groupId,
    sessionId: row.sessionId,
    ...(row.batchLabel ? { batchLabel: row.batchLabel } : {}),
    ...(row.branchName ? { branchName: row.branchName } : {}),
    ...(row.worktreePath ? { worktreePath: row.worktreePath } : {}),
    ownedPaths: [...row.ownedPaths],
    notifyOnComplete: row.notifyOnComplete,
    enabled: row.enabled,
    ...(row.lastPhase ? { lastPhase: row.lastPhase } : {}),
    ...(row.lastOutcome ? { lastOutcome: row.lastOutcome } : {}),
    ...(row.lastSeenAt !== null ? { lastSeenAt: row.lastSeenAt } : {}),
  };
}

function parsePayload(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return raw;
  }
}

export function requestToPublic(row: CoordinationRequestRow): CoordinationRequestPublic {
  return {
    requestId: row.requestId,
    groupId: row.groupId,
    target: row.target,
    kind: row.kind,
    ...(row.category ? { category: row.category } : {}),
    severity: row.severity,
    ...(row.sessionId ? { sessionId: row.sessionId } : {}),
    title: row.title,
    payload: parsePayload(row.payloadJson),
    status: row.status,
    ...(row.resolutionKind ? { resolutionKind: row.resolutionKind } : {}),
    ...(row.resolutionNote ? { resolutionNote: row.resolutionNote } : {}),
    ...(row.deferExpiresAt !== null ? { deferExpiresAt: row.deferExpiresAt } : {}),
    deliveryStatus: row.deliveryStatus,
    ...(row.firstDispatchedAt !== null ? { firstDispatchedAt: row.firstDispatchedAt } : {}),
    ...(row.dispatchedAt !== null ? { dispatchedAt: row.dispatchedAt } : {}),
    reminderCount: row.reminderCount,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

export interface SessionWorkspaceLookupDeps {
  taskIndexRepo: Pick<import("#src/session/taskIndexRepo.js").TaskIndexRepo, "listTaskMetas">;
  zcodeTaskService: Pick<
    import("#src/session/zcodeTaskService.js").IZCodeTaskService,
    "listDeletedTaskIds"
  >;
}

export interface HumanCoordinationServiceDeps {
  repo: CoordinationRepo;
  ownership: SessionWorkspaceLookupDeps;
  coordinationEnabled: boolean;
  createTask?: (params: {
    workspacePath: string;
    workspaceIdentity?: string;
    modelSelection?: ModelSelection;
    mode?: string;
    v4Create?: boolean;
  }) => Promise<{ taskId?: string; sessionId?: string }>;
  agent?: {
    sendConversationCommandV4(params: {
      workspacePath: string;
      workspaceIdentity?: string;
      envelope: ReturnType<typeof createHostCommandEnvelope>;
    }): Promise<{ status?: string }>;
  };
  logger?: { warn?(message: string, data?: unknown): void };
  now?: () => number;
}

const CHARTER_TIMEOUT_NOTE = "组长章程投递失败（不影响建组）";

export function createHumanCoordinationService(
  deps: HumanCoordinationServiceDeps,
): ISessionCoordinationService {
  const now = deps.now ?? (() => Date.now());

  async function audit(input: {
    groupId: string;
    toolName: string;
    args: unknown;
    rationale?: string;
    resultCode: string;
    resultSummary: string;
  }): Promise<void> {
    await deps.repo.insertDecision({
      groupId: input.groupId,
      actorKind: "human_rpc",
      toolName: input.toolName,
      args: input.args,
      rationale: input.rationale?.trim() || `人类管理 RPC：${input.toolName}`,
      resultCode: input.resultCode,
      resultSummary: input.resultSummary,
      createdAt: now(),
    });
  }

  async function createLeaderSession(input: {
    workspacePath: string;
    workspaceIdentity?: string;
    modelSelection?: ModelSelection;
    mode?: string;
  }): Promise<string> {
    if (!deps.createTask)
      throw new CoordinationError("unavailable", "当前 Host 不支持自动创建组长会话");
    const result = await deps.createTask({
      workspacePath: input.workspacePath,
      ...(input.workspaceIdentity ? { workspaceIdentity: input.workspaceIdentity } : {}),
      ...(input.modelSelection ? { modelSelection: input.modelSelection } : {}),
      ...(input.mode ? { mode: input.mode } : {}),
      v4Create: true,
    });
    const sessionId = result.taskId ?? result.sessionId;
    if (!sessionId) throw new CoordinationError("unavailable", "创建组长会话未返回 sessionId");
    return sessionId;
  }

  async function sendCharter(group: {
    groupId: string;
    workspacePath: string;
    workspaceIdentity: string | null;
    leaderSessionId: string;
    title: string;
  }): Promise<void> {
    if (!deps.agent) return;
    const envelope = createHostCommandEnvelope({
      type: "sendText",
      sessionId: group.leaderSessionId,
      commandId: `coord-charter-${group.groupId.slice(-24)}`,
      clientId: COORDINATION_CLIENT_ID,
      payload: {
        text: `你是组「${group.title}」的专责组长。\n\n${LEADER_CHARTER_PROMPT}`,
        requestedDelivery: "queue",
      },
    });
    try {
      await deps.agent.sendConversationCommandV4({
        workspacePath: group.workspacePath,
        ...(group.workspaceIdentity ? { workspaceIdentity: group.workspaceIdentity } : {}),
        envelope,
      });
    } catch (error) {
      deps.logger?.warn?.(CHARTER_TIMEOUT_NOTE, error);
    }
  }

  async function assertLeaderFree(leaderSessionId: string, groupId?: string): Promise<void> {
    if (groupId) {
      const group = await deps.repo.getGroup(groupId);
      if (group?.leaderSessionId === leaderSessionId) return;
    }
    const existing = await deps.repo.getGroupByLeader(leaderSessionId);
    if (existing && existing.groupId !== groupId) {
      throw new CoordinationError("conflict", "该会话已经是另一个组的组长");
    }
  }

  return {
    async createGroup(rawInput) {
      const input = parseInput(createGroupInputSchema, rawInput);
      let leaderSessionId = input.leaderSessionId;
      if (leaderSessionId) {
        await assertLeaderFree(leaderSessionId);
        await assertSessionInWorkspace(deps.ownership, {
          workspacePath: input.workspacePath,
          workspaceIdentity: input.workspaceIdentity,
          sessionId: leaderSessionId,
        });
      } else {
        leaderSessionId = await createLeaderSession({
          workspacePath: input.workspacePath,
          workspaceIdentity: input.workspaceIdentity,
          modelSelection: input.modelSelection as ModelSelection | undefined,
          mode: input.mode,
        });
      }
      const groupId = `group_${randomUUID()}`;
      const group = await deps.repo.createGroup({
        groupId,
        title: input.title,
        workspaceKey: input.workspaceKey,
        workspacePath: input.workspacePath,
        workspaceIdentity: input.workspaceIdentity ?? null,
        leaderSessionId,
        policy: input.policy,
        now: now(),
      });
      if (!input.leaderSessionId) {
        await sendCharter({
          groupId: group.groupId,
          workspacePath: group.workspacePath,
          workspaceIdentity: group.workspaceIdentity,
          leaderSessionId,
          title: group.title,
        });
      }
      await audit({
        groupId,
        toolName: "createGroup",
        args: { ...input, leaderSessionId },
        rationale: input.rationale,
        resultCode: "ok",
        resultSummary: `创建组并绑定组长 ${leaderSessionId}`,
      });
      return {
        group: groupToPublic(group),
        leaderSessionId,
        ...(!deps.coordinationEnabled
          ? { warning: "coordination_disabled_globally" as const }
          : {}),
      };
    },

    async listGroups() {
      const groups = await deps.repo.listGroups();
      return { groups: groups.map(groupToPublic) };
    },

    async updateGroup(rawInput) {
      const input = parseInput(updateGroupInputSchema, rawInput);
      const group = await deps.repo.updateGroup(
        input.groupId,
        {
          ...(input.title !== undefined ? { title: input.title } : {}),
          ...(input.enabled !== undefined ? { enabled: input.enabled } : {}),
          ...(input.policy !== undefined ? { policy: input.policy } : {}),
        },
        now(),
      );
      await audit({
        groupId: group.groupId,
        toolName: "updateGroup",
        args: input,
        rationale: input.rationale,
        resultCode: "ok",
        resultSummary: `更新组 enabled=${group.enabled}`,
      });
      return { group: groupToPublic(group) };
    },

    async reassignLeader(rawInput) {
      const input = parseInput(reassignLeaderInputSchema, rawInput);
      const current = await deps.repo.getGroup(input.groupId);
      if (!current) throw new CoordinationError("not_found", "组不存在");
      let leaderSessionId = input.leaderSessionId;
      if (leaderSessionId) {
        await assertSessionInWorkspace(deps.ownership, {
          workspacePath: current.workspacePath,
          workspaceIdentity: current.workspaceIdentity ?? undefined,
          sessionId: leaderSessionId,
        });
        await assertLeaderFree(leaderSessionId, input.groupId);
      } else {
        leaderSessionId = await createLeaderSession({
          workspacePath: current.workspacePath,
          workspaceIdentity: current.workspaceIdentity ?? undefined,
          modelSelection: input.modelSelection as ModelSelection | undefined,
          mode: input.mode,
        });
      }
      const group = await deps.repo.reassignLeader(input.groupId, leaderSessionId, now());
      if (!input.leaderSessionId) {
        await sendCharter({
          groupId: group.groupId,
          workspacePath: group.workspacePath,
          workspaceIdentity: group.workspaceIdentity,
          leaderSessionId,
          title: group.title,
        });
      }
      await audit({
        groupId: input.groupId,
        toolName: "reassignLeader",
        args: { ...input, leaderSessionId },
        rationale: input.rationale,
        resultCode: "ok",
        resultSummary: `组长改为 ${leaderSessionId}`,
      });
      return { group: groupToPublic(group), leaderSessionId };
    },

    async deleteGroup(rawInput) {
      const input = parseInput(deleteGroupInputSchema, rawInput);
      const group = await deps.repo.getGroup(input.groupId);
      if (!group) throw new CoordinationError("not_found", "组不存在");
      if (group.enabled) throw new CoordinationError("conflict", "删除前必须先停用该组");
      await deps.repo.deleteGroup(input.groupId);
      await deps.repo.insertDecision({
        groupId: input.groupId,
        actorKind: "human_rpc",
        toolName: "deleteGroup",
        args: input,
        rationale: input.rationale?.trim() || "人类管理 RPC：deleteGroup",
        resultCode: "ok",
        resultSummary: "已删除组（审计保留）",
        createdAt: now(),
      });
      return { deleted: true };
    },

    async upsertMember(rawInput) {
      const input = parseInput(upsertMemberInputSchema, rawInput);
      const group = await deps.repo.getGroup(input.groupId);
      if (!group) throw new CoordinationError("not_found", "组不存在");
      if (input.sessionId === group.leaderSessionId) {
        throw new CoordinationError("invalid_input", "组长不能同时登记为组员");
      }
      await assertSessionInWorkspace(deps.ownership, {
        workspacePath: group.workspacePath,
        workspaceIdentity: group.workspaceIdentity ?? undefined,
        sessionId: input.sessionId,
      });
      let worktreePath = input.worktreePath;
      if (worktreePath === undefined) worktreePath = group.workspacePath;
      if (worktreePath !== null && worktreePath !== undefined) {
        if (!path.isAbsolute(worktreePath)) {
          throw new CoordinationError("invalid_input", "worktreePath 必须是绝对目录路径");
        }
        let real: string;
        try {
          real = realpathSync(worktreePath);
          if (!statSync(real).isDirectory()) throw new Error("not directory");
        } catch {
          throw new CoordinationError("invalid_input", "worktreePath 必须是已存在的绝对目录");
        }
        worktreePath = real;
      }
      const member = await deps.repo.upsertMember(
        group.groupId,
        {
          sessionId: input.sessionId,
          ...(input.batchLabel !== undefined ? { batchLabel: input.batchLabel } : {}),
          ...(input.branchName !== undefined ? { branchName: input.branchName } : {}),
          ...(worktreePath !== undefined ? { worktreePath } : {}),
          ...(input.ownedPaths !== undefined ? { ownedPaths: input.ownedPaths } : {}),
          ...(input.notifyOnComplete !== undefined
            ? { notifyOnComplete: input.notifyOnComplete }
            : {}),
          ...(input.enabled !== undefined ? { enabled: input.enabled } : {}),
        },
        now(),
      );
      await audit({
        groupId: group.groupId,
        toolName: "upsertMember",
        args: input,
        rationale: input.rationale,
        resultCode: "ok",
        resultSummary: `登记组员 ${input.sessionId}`,
      });
      return { member: memberToPublic(member) };
    },

    async removeMember(rawInput) {
      const input = parseInput(removeMemberInputSchema, rawInput);
      const removed = await deps.repo.removeMember(input.groupId, input.sessionId);
      if (removed) {
        await audit({
          groupId: input.groupId,
          toolName: "removeMember",
          args: input,
          rationale: input.rationale,
          resultCode: "ok",
          resultSummary: `移除组员 ${input.sessionId}`,
        });
      }
      return { removed };
    },

    async listMembers(rawInput) {
      const input = parseInput(listMembersInputSchema, rawInput);
      const members = await deps.repo.listMembers(input.groupId);
      return { members: members.map(memberToPublic) };
    },

    async getOverview(rawInput) {
      const input = parseInput(getOverviewInputSchema, rawInput);
      const groups = input.groupId
        ? [await deps.repo.getGroup(input.groupId)].filter(
            (group): group is CoordinationGroupRow => group !== null,
          )
        : await deps.repo.listGroups();
      const overviews: CoordinationGroupOverview[] = [];
      for (const group of groups) {
        const [members, inboxUnread, leaderCounts, humanRequests] = await Promise.all([
          deps.repo.listMembers(group.groupId),
          deps.repo.countUnreadInbox(group.groupId),
          deps.repo.countRequests(group.groupId, "leader"),
          deps.repo.listRequests({
            groupId: group.groupId,
            target: "human",
            status: "open",
            limit: 200,
          }),
        ]);
        overviews.push({
          ...groupToPublic(group),
          memberCount: members.length,
          unreadInboxCount: inboxUnread,
          openLeaderRequestCount: leaderCounts.open,
          deferredLeaderRequestCount: leaderCounts.deferred,
          openHumanRequestCount: humanRequests.length,
        });
      }
      return { groups: overviews };
    },

    async listInbox(rawInput) {
      const input = parseInput(listInboxInputSchema, rawInput);
      const result = await deps.repo.readInbox(input.groupId, {
        ...(input.cursor ? { cursor: input.cursor } : {}),
        ...(input.limit ? { limit: input.limit } : {}),
        now: now(),
      });
      const cards: CoordinationInboxCard[] = result.cards.map(inboxRowToCard);
      return {
        cards,
        ...(result.nextCursor ? { nextCursor: result.nextCursor } : {}),
      };
    },

    async listRequests(rawInput) {
      const input = parseInput(listRequestsInputSchema, rawInput);
      const rows = await deps.repo.listRequests({
        ...(input.groupId ? { groupId: input.groupId } : {}),
        ...(input.target ? { target: input.target } : {}),
        ...(input.status ? { status: input.status } : {}),
        ...(input.limit ? { limit: input.limit } : {}),
      });
      return { requests: rows.map(requestToPublic) };
    },

    async closeHumanRequest(rawInput) {
      const input = parseInput(closeHumanRequestInputSchema, rawInput);
      const rationale = input.rationale?.trim() || "人类管理 RPC：closeHumanRequest";
      const row = await deps.repo.closeHumanRequest(input.requestId, rationale, now());
      await audit({
        groupId: row.groupId,
        toolName: "closeHumanRequest",
        args: input,
        rationale,
        resultCode: "ok",
        resultSummary: `关闭人类升级单 ${row.requestId}`,
      });
      return { request: requestToPublic(row) };
    },
  };
}
