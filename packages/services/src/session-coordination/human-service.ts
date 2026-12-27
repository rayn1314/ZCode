import { randomUUID } from "node:crypto";
import { realpathSync, statSync } from "node:fs";
import path from "node:path";
import type { CoordinationInboxCard, ModelSelection } from "@zcode/shared";
import type { SessionSummary } from "@zcode/shared/zcode-protocol-v4";
import {
  addMembersInputSchema,
  closeHumanRequestInputSchema,
  createGroupInputSchema,
  deleteGroupInputSchema,
  endGroupInputSchema,
  getCapabilitiesInputSchema,
  getGroupFileChangesInputSchema,
  getOperationInputSchema,
  getOverviewInputSchema,
  getRoundtableSnapshotInputSchema,
  listInboxInputSchema,
  listMembersInputSchema,
  listRequestsInputSchema,
  reassignLeaderInputSchema,
  removeMemberInputSchema,
  retryLeaderInitInputSchema,
  updateGroupInputSchema,
  upsertMemberInputSchema,
  type AddMembersResult,
  type CoordinationCapabilities,
  type CoordinationCreateGroupResult,
  type CoordinationGroupOverview,
  type CoordinationGroupPublic,
  type CoordinationLeaderState,
  type CoordinationMemberPublic,
  type CoordinationOperationPublic,
  type CoordinationRejectedMember,
  type ISessionCoordinationService,
} from "#src/session-coordination/contract.js";
import { CoordinationDelegationEngine } from "#src/session-coordination/delegation-engine.js";
import { inboxRowToCard } from "#src/session-coordination/delivery.js";
import { CoordinationError } from "#src/session-coordination/errors.js";
import { createHumanControl } from "#src/session-coordination/human-control.js";
import { createLeaderHelpers } from "#src/session-coordination/human-leader.js";
import { createOperationLedger } from "#src/session-coordination/human-operations.js";
import {
  buildGroupFileChanges,
  buildRoundtableSnapshot,
  memberToPublicForGroup as projectMemberToPublic,
} from "#src/session-coordination/human-projection.js";
import {
  groupToPublic,
  memberToPublic,
  operationHash,
  parseInput,
  parseResultJson,
  requestToPublic,
  type CoordinationGroupWorkspaceTarget,
  type HumanCoordinationServiceDeps,
  type SessionWorkspaceLookupDeps,
} from "#src/session-coordination/human-public.js";
import { evaluateMemberEligibility } from "#src/session-coordination/ownership.js";
import {
  coordinationSha256Hex,
  type CoordinationGroupRow,
  type CoordinationMemberRow,
} from "#src/session-coordination/repo.js";

export {
  LEADER_CHARTER_PROMPT,
  LEADER_CHARTER_PROMPT_ADVISORY,
  LEADER_CHARTER_PROMPT_DELEGATED,
  leaderCharterPrompt,
  groupToPublic,
  memberToPublic,
  requestToPublic,
} from "#src/session-coordination/human-public.js";
export type {
  CoordinationGroupWorkspaceTarget,
  HumanCoordinationServiceDeps,
  SessionWorkspaceLookupDeps,
} from "#src/session-coordination/human-public.js";

export function createHumanCoordinationService(
  deps: HumanCoordinationServiceDeps,
): ISessionCoordinationService {
  const now = deps.now ?? (() => Date.now());
  const ownershipDeps: SessionWorkspaceLookupDeps = {
    ...deps.ownership,
    findActiveOccupancy:
      deps.ownership.findActiveOccupancy ??
      ((sessionId) => deps.repo.findActiveOccupancy(sessionId)),
  };
  const isRuntimeAvailable = (): boolean =>
    deps.runtimeAvailable ? deps.runtimeAvailable() : deps.coordinationEnabled;
  const { beginOperation, completeOperation, failOperation } = createOperationLedger(
    deps.repo,
    now,
  );
  const { createLeaderSession, sendCharter, assertLeaderFree, assertLeaderCandidate } =
    createLeaderHelpers({ deps, ownershipDeps });

  /** 会新建会话/加入成员/改任组长的写入口要求总开关开启；结束、停用、移出等清理动作不受限。 */
  function assertCoordinationWritable(): void {
    if (!deps.coordinationEnabled) {
      throw new CoordinationError("disabled", "跨会话统筹总开关未启用，不能执行该操作");
    }
  }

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

  function memberToPublicForGroup(
    group: CoordinationGroupWorkspaceTarget,
    row: CoordinationMemberRow,
    summary?: SessionSummary | null,
  ): CoordinationMemberPublic {
    return projectMemberToPublic(deps, group, row, summary);
  }

  // B 阶段：委派引擎与人类控制面共享同一实例；node.ts 可注入已装配端口的引擎。
  const delegationEngine =
    deps.delegationEngine ??
    new CoordinationDelegationEngine({
      repo: deps.repo,
      ...(deps.delivery ? { delivery: deps.delivery } : {}),
      ...(deps.agent ? { agent: deps.agent } : {}),
      ...(deps.readSessionSnapshot ? { readSnapshot: deps.readSessionSnapshot } : {}),
      ...(deps.isSessionIndexed ? { isSessionIndexed: deps.isSessionIndexed } : {}),
      ...(deps.logger ? { logger: deps.logger } : {}),
      now,
    });
  const control = createHumanControl({
    repo: deps.repo,
    deps,
    now,
    engine: delegationEngine,
    beginOperation,
    completeOperation,
    failOperation,
    audit,
    memberToPublicForGroup: (group, row) => memberToPublicForGroup(group, row),
  });

  async function addMembersInternal(
    group: CoordinationGroupRow,
    sessionIds: string[],
    options: { treatExistingInGroupAsAdded: boolean },
  ): Promise<{ added: CoordinationMemberRow[]; rejectedMembers: CoordinationRejectedMember[] }> {
    const added: CoordinationMemberRow[] = [];
    const rejectedMembers: CoordinationRejectedMember[] = [];
    const seen = new Set<string>();
    for (const sessionId of sessionIds) {
      if (seen.has(sessionId)) {
        rejectedMembers.push({
          sessionId,
          code: "already_in_group",
          reason: "同一请求中重复选择了该会话",
        });
        continue;
      }
      seen.add(sessionId);
      const eligibility = await evaluateMemberEligibility(ownershipDeps, {
        workspacePath: group.workspacePath,
        workspaceIdentity: group.workspaceIdentity,
        sessionId,
        groupId: group.groupId,
        role: "member",
      });
      if (!eligibility.ok) {
        // 幂等补全：上次已把该会话加进本组但操作未收尾时，重试按已加入返回而不是重复报错。
        if (options.treatExistingInGroupAsAdded && eligibility.code === "already_in_group") {
          const existing = await deps.repo.getMember(group.groupId, sessionId);
          if (existing) {
            added.push(existing);
            continue;
          }
        }
        rejectedMembers.push({
          sessionId,
          code: eligibility.code,
          reason: eligibility.reason,
        });
        continue;
      }
      const member = await deps.repo.upsertMember(group.groupId, { sessionId }, now());
      added.push(member);
    }
    return { added, rejectedMembers };
  }

  return {
    async getCapabilities(rawInput) {
      parseInput(getCapabilitiesInputSchema, rawInput);
      return {
        protocolVersion: 1,
        coordinationEnabled: deps.coordinationEnabled,
        runtimeAvailable: isRuntimeAvailable(),
        // B 阶段：新桌默认 delegated，Host 支持自主建员/委派/依赖/停止。
        advisoryOnly: false,
        delegationAvailable: true,
      } satisfies CoordinationCapabilities;
    },

    async createGroup(rawInput) {
      const input = parseInput(createGroupInputSchema, rawInput);
      const goal = input.goal?.trim() || undefined;
      const memberSessionIds = input.memberSessionIds ?? [];
      if (!goal && memberSessionIds.length === 0) {
        throw new CoordinationError(
          "invalid_input",
          "请填写圆桌目标，或至少选择一个已有会话加入圆桌",
        );
      }
      assertCoordinationWritable();
      if (!isRuntimeAvailable()) {
        throw new CoordinationError(
          "unavailable",
          "当前 Host 的跨会话统筹后台未运行，无法创建圆桌",
        );
      }

      const requestHash = operationHash("create_group", {
        title: input.title,
        workspaceKey: input.workspaceKey,
        workspacePath: input.workspacePath,
        workspaceIdentity: input.workspaceIdentity ?? null,
        leaderSessionId: input.leaderSessionId ?? null,
        goal: goal ?? null,
        memberSessionIds,
        modelSelection: input.modelSelection ?? null,
        mode: input.mode ?? null,
        policy: input.policy ?? null,
        rationale: input.rationale ?? null,
      });
      const operation = await beginOperation({
        operationId: input.operationId,
        kind: "create_group",
        requestHash,
      });
      if (operation.replayed) return operation.result as CoordinationCreateGroupResult;
      let opRow = operation.row;

      try {
        // 幂等建桌：有 operationId 时 groupId 由编号派生，崩溃后重试能找回同一组，避免重复建桌。
        const deterministicGroupId = input.operationId
          ? `group_${coordinationSha256Hex(`op:${input.operationId}`).slice(0, 32)}`
          : `group_${randomUUID()}`;
        let group = opRow?.groupId ? await deps.repo.getGroup(opRow.groupId) : null;
        if (!group) group = await deps.repo.getGroup(deterministicGroupId);

        // 组已存在时以库内组长为准：绝不再新建组长会话，避免崩溃重试产生孤儿会话。
        let leaderSessionId = group?.leaderSessionId ?? opRow?.leaderSessionId ?? null;
        if (!leaderSessionId) {
          if (input.leaderSessionId) {
            await assertLeaderFree(input.leaderSessionId);
            await assertLeaderCandidate(
              { workspacePath: input.workspacePath, workspaceIdentity: input.workspaceIdentity },
              input.leaderSessionId,
            );
            leaderSessionId = input.leaderSessionId;
          } else {
            leaderSessionId = await createLeaderSession({
              workspacePath: input.workspacePath,
              workspaceIdentity: input.workspaceIdentity,
              modelSelection: input.modelSelection as ModelSelection | undefined,
              mode: input.mode,
            });
          }
          if (opRow) {
            opRow = await deps.repo.attachOperationLeader(
              input.operationId!,
              { leaderSessionId },
              now(),
              operation.claimOwner,
            );
          }
        }
        if (!group) {
          group = await deps.repo.createGroup({
            groupId: deterministicGroupId,
            title: input.title,
            workspaceKey: input.workspaceKey,
            workspacePath: input.workspacePath,
            workspaceIdentity: input.workspaceIdentity ?? null,
            leaderSessionId,
            policy: input.policy,
            // B 阶段：新桌默认 delegated（可委派）；存量 advisory 组不自动扩权。
            mode: "delegated",
            status: "active",
            leaderState: "not_ready",
            goal: goal ?? null,
            now: now(),
          });
        }
        if (opRow && opRow.groupId !== group.groupId) {
          opRow = await deps.repo.attachOperationLeader(
            input.operationId!,
            { groupId: group.groupId },
            now(),
            operation.claimOwner,
          );
        }

        // 新组与绑定已有组长都要发送章程；失败只把 leaderState 降为 not_ready 并记原因，不回滚组。
        const charter = await sendCharter(group);
        const leaderState: CoordinationLeaderState = charter.accepted ? "ready" : "not_ready";
        const updatedGroup = await deps.repo.updateLeaderState(
          group.groupId,
          leaderState,
          charter.accepted ? null : (charter.reason ?? "charter_not_accepted"),
          now(),
        );
        // 章程接纳后交付目标与 B 阶段工作指引；章程未接纳不发目标。
        if (charter.accepted) await control.sendGoalAfterCharter(updatedGroup);

        const memberOutcome = await addMembersInternal(updatedGroup, memberSessionIds, {
          treatExistingInGroupAsAdded: operation.resumed,
        });
        const members = await deps.repo.listMembers(updatedGroup.groupId);
        const resolvedLeaderSessionId = updatedGroup.leaderSessionId ?? leaderSessionId;
        const result: CoordinationCreateGroupResult = {
          group: groupToPublic(updatedGroup),
          leaderSessionId: resolvedLeaderSessionId,
          leaderState,
          members: members.map((row) => memberToPublicForGroup(updatedGroup, row)),
          rejectedMembers: memberOutcome.rejectedMembers,
          ...(input.operationId ? { operationId: input.operationId } : {}),
        };
        await audit({
          groupId: updatedGroup.groupId,
          toolName: "createGroup",
          args: { ...input, leaderSessionId: resolvedLeaderSessionId },
          rationale: input.rationale,
          resultCode: "ok",
          resultSummary: `创建圆桌并绑定组长 ${resolvedLeaderSessionId}（leaderState=${leaderState}，成员 ${members.length}，拒绝 ${memberOutcome.rejectedMembers.length}）`,
        });
        await completeOperation(input.operationId, result, operation.claimOwner);
        return result;
      } catch (error) {
        await failOperation(input.operationId, error, operation.claimOwner);
        throw error;
      }
    },

    async addMembers(rawInput) {
      const input = parseInput(addMembersInputSchema, rawInput);
      assertCoordinationWritable();
      const group = await deps.repo.getGroup(input.groupId);
      if (!group) throw new CoordinationError("not_found", "组不存在");
      const requestHash = operationHash("add_members", {
        groupId: input.groupId,
        sessionIds: input.sessionIds,
        rationale: input.rationale ?? null,
      });
      const operation = await beginOperation({
        operationId: input.operationId,
        kind: "add_members",
        requestHash,
      });
      if (operation.replayed) return operation.result as AddMembersResult;
      try {
        if (group.status !== "active" || !group.enabled) {
          throw new CoordinationError("disabled", "圆桌已结束或已停用，不能再添加成员");
        }
        const outcome = await addMembersInternal(group, input.sessionIds, {
          treatExistingInGroupAsAdded: operation.resumed,
        });
        const result: AddMembersResult = {
          added: outcome.added.map((row) => memberToPublicForGroup(group, row)),
          rejectedMembers: outcome.rejectedMembers,
        };
        await audit({
          groupId: group.groupId,
          toolName: "addMembers",
          args: input,
          rationale: input.rationale,
          resultCode: "ok",
          resultSummary: `新增成员 ${outcome.added.length}，拒绝 ${outcome.rejectedMembers.length}`,
        });
        await completeOperation(input.operationId, result, operation.claimOwner);
        return result;
      } catch (error) {
        await failOperation(input.operationId, error, operation.claimOwner);
        throw error;
      }
    },

    async retryLeaderInit(rawInput) {
      const input = parseInput(retryLeaderInitInputSchema, rawInput);
      assertCoordinationWritable();
      const group = await deps.repo.getGroup(input.groupId);
      if (!group) throw new CoordinationError("not_found", "组不存在");
      if (group.status !== "active" || !group.enabled) {
        throw new CoordinationError("disabled", "圆桌已结束或已停用，不能重试组长初始化");
      }
      if (!group.leaderSessionId) {
        throw new CoordinationError("conflict", "该圆桌没有绑定组长会话，无法重试初始化");
      }
      // 重发章程只复用既有组长会话，绝不新建会话。
      const charter = await sendCharter(group);
      const leaderState: CoordinationLeaderState = charter.accepted ? "ready" : "not_ready";
      const updated = await deps.repo.updateLeaderState(
        group.groupId,
        leaderState,
        charter.accepted ? null : (charter.reason ?? "charter_not_accepted"),
        now(),
      );
      await audit({
        groupId: group.groupId,
        toolName: "retryLeaderInit",
        args: input,
        rationale: input.rationale,
        resultCode: leaderState,
        resultSummary: charter.accepted
          ? `重新发送组长章程成功（${group.leaderSessionId}）`
          : `重新发送组长章程失败：${charter.reason ?? "unknown"}`,
      });
      return { group: groupToPublic(updated), leaderState };
    },

    async endGroup(rawInput) {
      const input = parseInput(endGroupInputSchema, rawInput);
      const existing = await deps.repo.getGroup(input.groupId);
      if (!existing) throw new CoordinationError("not_found", "组不存在");
      const requestHash = operationHash("end_group", {
        groupId: input.groupId,
        rationale: input.rationale ?? null,
      });
      const operation = await beginOperation({
        operationId: input.operationId,
        kind: "end_group",
        requestHash,
      });
      if (operation.replayed) return operation.result as { group: CoordinationGroupPublic };
      try {
        let updated = existing;
        if (existing.status !== "ended") {
          updated = await deps.repo.endGroup(existing.groupId, now());
          // 结束递增版本后撤回/停止全部非终态委派（旧轮不自动续跑）。
          await control.revokeForEnd(updated);
          await audit({
            groupId: updated.groupId,
            toolName: "endGroup",
            args: input,
            rationale: input.rationale,
            resultCode: "ok",
            resultSummary: "结束圆桌并保留只读记录",
          });
        }
        const result = { group: groupToPublic(updated) };
        await completeOperation(input.operationId, result, operation.claimOwner);
        return result;
      } catch (error) {
        await failOperation(input.operationId, error, operation.claimOwner);
        throw error;
      }
    },

    async getOperation(rawInput) {
      const input = parseInput(getOperationInputSchema, rawInput);
      const row = await deps.repo.getOperation(input.operationId);
      if (!row) throw new CoordinationError("not_found", "操作记录不存在");
      const result: CoordinationOperationPublic = {
        operationId: row.operationId,
        kind: row.kind,
        status: row.status,
        ...(row.groupId ? { groupId: row.groupId } : {}),
        ...(row.resultJson !== null ? { result: parseResultJson(row.resultJson) } : {}),
        createdAt: row.createdAt,
        updatedAt: row.updatedAt,
      };
      return result;
    },

    async getRoundtableSnapshot(rawInput) {
      const input = parseInput(getRoundtableSnapshotInputSchema, rawInput);
      const group = await deps.repo.getGroup(input.groupId);
      if (!group) throw new CoordinationError("not_found", "组不存在");
      return buildRoundtableSnapshot({ repo: deps.repo, deps, group });
    },

    async getGroupFileChanges(rawInput) {
      const input = parseInput(getGroupFileChangesInputSchema, rawInput);
      const group = await deps.repo.getGroup(input.groupId);
      if (!group) throw new CoordinationError("not_found", "组不存在");
      return buildGroupFileChanges({ repo: deps.repo, group });
    },

    async listGroups() {
      const groups = await deps.repo.listGroups();
      return { groups: groups.map(groupToPublic) };
    },

    async updateGroup(rawInput) {
      const input = parseInput(updateGroupInputSchema, rawInput);
      if (input.enabled === true) assertCoordinationWritable();
      const current = await deps.repo.getGroup(input.groupId);
      if (!current) throw new CoordinationError("not_found", "组不存在");
      if (current.status === "ended") {
        throw new CoordinationError("disabled", "圆桌已结束（只读），不能再修改");
      }
      const group = await deps.repo.updateGroup(
        input.groupId,
        {
          ...(input.title !== undefined ? { title: input.title } : {}),
          ...(input.enabled !== undefined ? { enabled: input.enabled } : {}),
          ...(input.policy !== undefined ? { policy: input.policy } : {}),
        },
        now(),
      );
      // 仅改名不撤权；停用/启用变化或策略收紧递增版本并撤回旧委派。
      await control.revokeForUpdateGroup(current, group);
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
      assertCoordinationWritable();
      const current = await deps.repo.getGroup(input.groupId);
      if (!current) throw new CoordinationError("not_found", "组不存在");
      if (current.status === "ended" || !current.enabled) {
        throw new CoordinationError("disabled", "圆桌已结束或已停用，不能更换组长");
      }
      let leaderSessionId = input.leaderSessionId;
      if (leaderSessionId) {
        await assertLeaderFree(leaderSessionId, input.groupId);
        await assertLeaderCandidate(current, leaderSessionId, input.groupId);
      } else {
        leaderSessionId = await createLeaderSession({
          workspacePath: current.workspacePath,
          workspaceIdentity: current.workspaceIdentity ?? undefined,
          modelSelection: input.modelSelection as ModelSelection | undefined,
          mode: input.mode,
        });
      }
      const oldLeaderSessionId = current.leaderSessionId;
      const group = await deps.repo.reassignLeader(input.groupId, leaderSessionId, now());
      // 换统筹：递增版本并撤回/停止旧组长名下非终态委派，再向新组长发送章程与目标摘要。
      if (oldLeaderSessionId) await control.revokeForReassign(group, oldLeaderSessionId);
      // 绑定已有或新建组长都要发送章程并更新就绪态；失败只降级 not_ready，不回滚换人。
      const charter = await sendCharter(group);
      const leaderState: CoordinationLeaderState = charter.accepted ? "ready" : "not_ready";
      const updated = await deps.repo.updateLeaderState(
        group.groupId,
        leaderState,
        charter.accepted ? null : (charter.reason ?? "charter_not_accepted"),
        now(),
      );
      if (charter.accepted) await control.sendReassignGoal(updated, leaderSessionId);
      await audit({
        groupId: input.groupId,
        toolName: "reassignLeader",
        args: { ...input, leaderSessionId },
        rationale: input.rationale,
        resultCode: "ok",
        resultSummary: `组长改为 ${leaderSessionId}（leaderState=${leaderState}）`,
      });
      return { group: groupToPublic(updated), leaderSessionId };
    },

    async deleteGroup(rawInput) {
      const input = parseInput(deleteGroupInputSchema, rawInput);
      const group = await deps.repo.getGroup(input.groupId);
      if (!group) throw new CoordinationError("not_found", "组不存在");
      if (group.status === "ended") {
        throw new CoordinationError("disabled", "圆桌已结束（只读保留），不能物理删除");
      }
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
      assertCoordinationWritable();
      const group = await deps.repo.getGroup(input.groupId);
      if (!group) throw new CoordinationError("not_found", "组不存在");
      if (group.status === "ended" || !group.enabled) {
        throw new CoordinationError("disabled", "圆桌已结束或已停用，不能修改成员");
      }
      if (input.sessionId === group.leaderSessionId) {
        throw new CoordinationError("invalid_input", "组长不能同时登记为组员");
      }
      const existingMember = await deps.repo.getMember(group.groupId, input.sessionId);
      const eligibility = await evaluateMemberEligibility(ownershipDeps, {
        workspacePath: group.workspacePath,
        workspaceIdentity: group.workspaceIdentity,
        sessionId: input.sessionId,
        groupId: group.groupId,
        role: "member",
        // 更新本组已有成员元数据时允许保留原成员身份，不当作 already_in_group。
        allowExistingInGroup: existingMember !== null,
      });
      if (!eligibility.ok) {
        throw new CoordinationError("invalid_input", eligibility.reason);
      }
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
          // 人类显式启停：停用归因 human（统筹不能自行恢复），启用清空归因。
          ...(input.enabled === false
            ? { disabledBy: "human" as const }
            : input.enabled === true
              ? { disabledBy: null }
              : {}),
        },
        now(),
      );
      // 人类停用成员：递增版本并撤回/停止其委派；启用时版本已递增，旧委派不复活。
      await control.revokeForUpsertMember(group, member, existingMember?.enabled ?? true);
      await audit({
        groupId: group.groupId,
        toolName: "upsertMember",
        args: input,
        rationale: input.rationale,
        resultCode: "ok",
        resultSummary: `登记组员 ${input.sessionId}`,
      });
      return { member: memberToPublicForGroup(group, member) };
    },

    async removeMember(rawInput) {
      const input = parseInput(removeMemberInputSchema, rawInput);
      const group = await deps.repo.getGroup(input.groupId);
      if (!group) throw new CoordinationError("not_found", "组不存在");
      if (group.status === "ended" || !group.enabled) {
        throw new CoordinationError("disabled", "圆桌已结束或已停用，不能移除成员");
      }
      // 删除前撤回/停止该成员非终态委派并保留委派历史；依赖未交付的后续委派置 blocked。
      await control.revokeForRemoveMember(group, input.sessionId);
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
      const [group, members] = await Promise.all([
        deps.repo.getGroup(input.groupId),
        deps.repo.listMembers(input.groupId),
      ]);
      return {
        members: members.map((row) =>
          group ? memberToPublicForGroup(group, row) : memberToPublic(row),
        ),
      };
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
      const existingRequest = await deps.repo.getRequest(input.requestId);
      if (!existingRequest) throw new CoordinationError("not_found", "请求不存在");
      const group = await deps.repo.getGroup(existingRequest.groupId);
      if (group?.status === "ended") {
        throw new CoordinationError("disabled", "圆桌已结束（只读），不能再处理待办");
      }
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

    // B 阶段人类管理面（实现集中在 human-control.ts，保持本文件行数受控）。
    pauseGroup: (rawInput) => control.pauseGroup(rawInput),
    resumeGroup: (rawInput) => control.resumeGroup(rawInput),
    takeoverMember: (rawInput) => control.takeoverMember(rawInput),
    releaseMember: (rawInput) => control.releaseMember(rawInput),
    stopGroupWork: (rawInput) => control.stopGroupWork(rawInput),
  };
}
