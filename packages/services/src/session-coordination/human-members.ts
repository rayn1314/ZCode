import { evaluateMemberEligibility } from "#src/session-coordination/ownership.js";
import type { SessionWorkspaceLookupDeps } from "#src/session-coordination/human-public.js";
import type { CoordinationRejectedMember } from "#src/session-coordination/contract.js";
import type {
  CoordinationGroupRow,
  CoordinationMemberRow,
  CoordinationRepo,
} from "#src/session-coordination/repo.js";

export async function addMembersToGroup(input: {
  repo: CoordinationRepo;
  ownershipDeps: SessionWorkspaceLookupDeps;
  group: CoordinationGroupRow;
  sessionIds: string[];
  treatExistingInGroupAsAdded: boolean;
  now: () => number;
}): Promise<{ added: CoordinationMemberRow[]; rejectedMembers: CoordinationRejectedMember[] }> {
  const { repo, ownershipDeps, group, sessionIds, now } = input;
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
      if (input.treatExistingInGroupAsAdded && eligibility.code === "already_in_group") {
        const existing = await repo.getMember(group.groupId, sessionId);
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
    const member = await repo.upsertMember(group.groupId, { sessionId }, now());
    added.push(member);
  }
  return { added, rejectedMembers };
}
