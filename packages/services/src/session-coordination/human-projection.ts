import type { SessionSummary } from "@zcode/shared/zcode-protocol-v4";
import type {
  CoordinationLeaderSnapshot,
  CoordinationMemberPublic,
  CoordinationPendingInteraction,
  CoordinationRoundtableSnapshot,
  CoordinationWorktreeChanges,
} from "#src/session-coordination/contract.js";
import { delegationToView } from "#src/session-coordination/delegation-contracts.js";
import { probeWorktreeChanges } from "#src/session-coordination/git-probes.js";
import { integrationRowToPublic } from "#src/session-coordination/integration-contracts.js";
import {
  groupToPublic,
  memberToPublic,
  normalizePathForCompare,
  requestToPublic,
  type HumanCoordinationServiceDeps,
} from "#src/session-coordination/human-public.js";
import {
  parsePendingSummaryJson,
  type CoordinationGroupRow,
  type CoordinationMemberRow,
  type CoordinationRepo,
} from "#src/session-coordination/repo.js";
import type { CoordinationWorkOrderEngine } from "#src/session-coordination/work-order-engine.js";
import { toPublicWorkOrder } from "#src/session-coordination/work-order-engine.js";

/** 把实时摘要的待处理计数投影到成员公开数据；摘要缺失时退回持久化计数。 */
export function memberToPublicForGroup(
  deps: Pick<HumanCoordinationServiceDeps, "getSessionSummary">,
  group: Pick<CoordinationGroupRow, "workspacePath" | "workspaceIdentity">,
  row: CoordinationMemberRow,
  summary?: SessionSummary | null,
): CoordinationMemberPublic {
  const resolved =
    summary === undefined ? (deps.getSessionSummary?.(group, row.sessionId) ?? null) : summary;
  if (!resolved) return memberToPublic(row);
  const pending =
    resolved.pendingInteractionSummary ??
    (resolved.pendingInteraction
      ? {
          permissionCount: resolved.pendingInteraction.kind === "permission" ? 1 : 0,
          userInputCount: resolved.pendingInteraction.kind === "userInput" ? 1 : 0,
        }
      : { permissionCount: 0, userInputCount: 0 });
  return memberToPublic(row, pending);
}

/** 圆桌工作台 A 阶段快照：组、成员、组长、人类升级单与成员待处理交互。 */
export async function buildRoundtableSnapshot(input: {
  repo: CoordinationRepo;
  deps: HumanCoordinationServiceDeps;
  group: CoordinationGroupRow;
  workOrderEngine: CoordinationWorkOrderEngine;
}): Promise<CoordinationRoundtableSnapshot> {
  const { repo, deps, group, workOrderEngine } = input;
  const [memberRows, humanRequestRows, delegationRows, workOrderRows] = await Promise.all([
    repo.listMembers(group.groupId),
    repo.listRequests({
      groupId: group.groupId,
      target: "human",
      status: "open",
      limit: 200,
    }),
    repo.listDelegations(group.groupId),
    repo.listWorkOrders(group.groupId, 10),
  ]);
  const runsByOrder = await repo.listWorkOrderRunsForOrders(
    workOrderRows.map((row) => row.workOrderId),
  );
  const execution = await workOrderEngine.getExecutionStatus(group);
  const latestPlan = await repo.getLatestIntegrationPlan(group.groupId);
  const [integrationInputs, integrationCandidate, integrationLanding] = latestPlan
    ? await Promise.all([
        repo.listIntegrationInputs(latestPlan.planId),
        repo.getLatestCandidateForPlan(latestPlan.planId),
        repo.getLatestLandingForPlan(latestPlan.planId),
      ])
    : [[], null, null];
  const integration = latestPlan
    ? integrationRowToPublic({
        plan: latestPlan,
        inputs: integrationInputs,
        candidate: integrationCandidate ?? undefined,
        landing: integrationLanding ?? undefined,
      })
    : undefined;
  const summaryOf = (sessionId: string): SessionSummary | null =>
    deps.getSessionSummary?.(group, sessionId) ?? null;

  const members: CoordinationMemberPublic[] = [];
  const pendingInteractions: CoordinationPendingInteraction[] = [];
  for (const row of memberRows) {
    const summary = summaryOf(row.sessionId);
    members.push(memberToPublicForGroup(deps, group, row, summary));
    const persisted = parsePendingSummaryJson(row.lastPendingSummaryJson);
    const pendingSummary = summary?.pendingInteractionSummary;
    const permissionCount = pendingSummary?.permissionCount ?? persisted?.permissionCount ?? 0;
    const userInputCount = pendingSummary?.userInputCount ?? persisted?.userInputCount ?? 0;
    const interaction = summary?.pendingInteraction;
    if (permissionCount > 0 || userInputCount > 0 || interaction) {
      const phase = summary?.phase ?? row.lastPhase ?? undefined;
      const lastOutcome = summary?.lastOutcome ?? row.lastOutcome ?? undefined;
      pendingInteractions.push({
        sessionId: row.sessionId,
        permissionCount,
        userInputCount,
        ...(interaction?.interactionId ? { interactionId: interaction.interactionId } : {}),
        ...(interaction?.kind ? { kind: interaction.kind } : {}),
        ...(interaction?.toolName ? { toolName: interaction.toolName } : {}),
        ...(phase ? { phase } : {}),
        ...(lastOutcome ? { lastOutcome } : {}),
        ...(summary?.lastActivityAt !== undefined
          ? { lastActivityAt: summary.lastActivityAt }
          : {}),
        ...(summary?.lastAssistantPreview
          ? { lastAssistantPreview: summary.lastAssistantPreview }
          : {}),
        ...(persisted?.reason ? { pendingReason: persisted.reason } : {}),
      });
    }
  }

  const leaderSessionId = group.leaderSessionId;
  const leaderSummary = leaderSessionId ? summaryOf(leaderSessionId) : null;
  let leaderMissing = false;
  if (leaderSessionId) {
    if (deps.sessionExists) {
      try {
        leaderMissing = !(await deps.sessionExists(group, leaderSessionId));
      } catch {
        leaderMissing = deps.getSessionSummary ? leaderSummary === null : false;
      }
    } else if (deps.getSessionSummary) {
      // 没有可靠存在性查询时，只能用 watcher 摘要是否缺失作保守推断；
      // 窗口未订阅或页面未打开时摘要可能缺失，因此该提示不能用于删数据或改绑。
      leaderMissing = leaderSummary === null;
    }
  }
  const leader: CoordinationLeaderSnapshot = {
    sessionId: leaderSessionId,
    state: group.leaderState,
    missing: leaderMissing,
    ...(leaderSummary?.phase ? { phase: leaderSummary.phase } : {}),
    ...(leaderSummary?.lastActivityAt !== undefined
      ? { lastActivityAt: leaderSummary.lastActivityAt }
      : {}),
    ...(leaderSummary?.lastAssistantPreview
      ? { lastAssistantPreview: leaderSummary.lastAssistantPreview }
      : {}),
  };

  return {
    group: groupToPublic(group),
    members,
    leader,
    humanRequests: humanRequestRows.map(requestToPublic),
    pendingInteractions,
    delegations: delegationRows.map(delegationToView),
    advisoryOnly: group.mode === "advisory",
    execution,
    workOrders: workOrderRows.map((row) =>
      toPublicWorkOrder(row, runsByOrder.get(row.workOrderId) ?? []),
    ),
    ...(integration ? { integration } : {}),
  };
}

/** 按实际工作树分组读取文件变更；共用目录标 shared，不猜作者。 */
export async function buildGroupFileChanges(input: {
  repo: CoordinationRepo;
  group: CoordinationGroupRow;
}): Promise<{ worktrees: CoordinationWorktreeChanges[] }> {
  const { repo, group } = input;
  const members = await repo.listMembers(group.groupId);
  const groupPathKey = normalizePathForCompare(group.workspacePath);
  const buckets = new Map<
    string,
    { worktreePath: string; shared: boolean; sessionIds: string[] }
  >();
  for (const member of members) {
    const worktreePath = member.worktreePath ?? group.workspacePath;
    const key = normalizePathForCompare(worktreePath);
    const shared = key === groupPathKey;
    const existing = buckets.get(key);
    if (existing) {
      existing.sessionIds.push(member.sessionId);
    } else {
      buckets.set(key, { worktreePath, shared, sessionIds: [member.sessionId] });
    }
  }
  const ordered = [...buckets.values()].sort((left, right) => {
    const sharedDiff = Number(right.shared) - Number(left.shared);
    return sharedDiff !== 0 ? sharedDiff : left.worktreePath.localeCompare(right.worktreePath);
  });
  const worktrees: CoordinationWorktreeChanges[] = [];
  for (const bucket of ordered) {
    const probe = await probeWorktreeChanges(bucket.worktreePath);
    worktrees.push({
      worktreePath: bucket.worktreePath,
      shared: bucket.shared,
      sessionIds: bucket.sessionIds,
      available: probe.available,
      ...(probe.unavailableReason ? { unavailableReason: probe.unavailableReason } : {}),
      files: probe.files,
    });
  }
  return { worktrees };
}
