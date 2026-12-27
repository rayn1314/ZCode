import { COORDINATION_CLIENT_ID, type ModelSelection } from "@zcode/shared";
import { createHostCommandEnvelope } from "#src/zcode-agent/zcodeV4HostCommand.js";
import { CoordinationError } from "#src/session-coordination/errors.js";
import {
  CHARTER_TIMEOUT_NOTE,
  leaderCharterPrompt,
  type CoordinationGroupWorkspaceTarget,
  type HumanCoordinationServiceDeps,
  type SessionWorkspaceLookupDeps,
} from "#src/session-coordination/human-public.js";
import type { CoordinationGroupMode } from "#src/session-coordination/contract.js";
import { evaluateMemberEligibility } from "#src/session-coordination/ownership.js";

/** 组长生命周期相关逻辑：建会话、投递章程、占用与忙碌校验。 */
export function createLeaderHelpers(input: {
  deps: HumanCoordinationServiceDeps;
  ownershipDeps: SessionWorkspaceLookupDeps;
}) {
  const { deps, ownershipDeps } = input;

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
    leaderSessionId: string | null;
    title: string;
    mode: CoordinationGroupMode;
  }): Promise<{ accepted: boolean; reason?: string }> {
    if (!group.leaderSessionId) return { accepted: false, reason: "leader_missing" };
    if (!deps.agent) return { accepted: false, reason: "agent_unavailable" };
    const envelope = createHostCommandEnvelope({
      type: "sendText",
      sessionId: group.leaderSessionId,
      commandId: `coord-charter-${group.groupId.slice(-24)}`,
      clientId: COORDINATION_CLIENT_ID,
      payload: {
        text: `你是组「${group.title}」的专责组长。\n\n${leaderCharterPrompt(group.mode)}`,
        requestedDelivery: "queue",
      },
    });
    try {
      const ack = await deps.agent.sendConversationCommandV4({
        workspacePath: group.workspacePath,
        ...(group.workspaceIdentity ? { workspaceIdentity: group.workspaceIdentity } : {}),
        envelope,
      });
      if (ack?.status === "accepted" || ack?.status === "duplicate") {
        return { accepted: true };
      }
      const reason =
        ack?.reasonCode?.trim() || (ack?.status ? `status_${ack.status}` : "charter_rejected");
      deps.logger?.warn?.(`组长章程未获接受（不影响建组）：${reason}`);
      return { accepted: false, reason };
    } catch (error) {
      deps.logger?.warn?.(CHARTER_TIMEOUT_NOTE, error);
      return {
        accepted: false,
        reason: error instanceof Error ? error.message.slice(0, 200) : "charter_send_failed",
      };
    }
  }

  async function assertLeaderFree(leaderSessionId: string, groupId?: string): Promise<void> {
    if (groupId) {
      const group = await deps.repo.getGroup(groupId);
      if (group?.leaderSessionId === leaderSessionId) return;
    }
    // getGroupByLeader 只返回 active 组：结束圆桌转只读历史后，组长会话可被新圆桌复用。
    const existing = await deps.repo.getGroupByLeader(leaderSessionId);
    if (existing && existing.groupId !== groupId) {
      throw new CoordinationError("conflict", "该会话已经是另一个组的组长");
    }
  }

  async function assertLeaderNotBusy(
    target: CoordinationGroupWorkspaceTarget,
    sessionId: string,
  ): Promise<void> {
    const summary = deps.getSessionSummary?.(target, sessionId);
    if (!summary) return;
    const counts = summary.pendingInteractionSummary;
    const hasPending =
      summary.pendingInteraction !== undefined ||
      (counts !== undefined && counts.permissionCount + counts.userInputCount > 0);
    if (summary.phase === "running" || summary.phase === "prewarming" || hasPending) {
      throw new CoordinationError("conflict", "该会话正在运行或已有待处理输入，不能改任统筹组长");
    }
  }

  async function assertLeaderCandidate(
    target: { workspacePath: string; workspaceIdentity?: string | null },
    sessionId: string,
    groupId?: string,
  ): Promise<void> {
    const result = await evaluateMemberEligibility(ownershipDeps, {
      workspacePath: target.workspacePath,
      workspaceIdentity: target.workspaceIdentity ?? null,
      sessionId,
      ...(groupId ? { groupId } : {}),
      role: "leader",
    });
    if (!result.ok) {
      const code =
        result.code === "is_leader" || result.code === "already_in_group"
          ? "conflict"
          : "invalid_input";
      throw new CoordinationError(code, result.reason);
    }
    await assertLeaderNotBusy(
      { workspacePath: target.workspacePath, workspaceIdentity: target.workspaceIdentity ?? null },
      sessionId,
    );
  }

  return { createLeaderSession, sendCharter, assertLeaderFree, assertLeaderCandidate };
}
