import { parseDependsOn } from "#src/session-coordination/delegation-contracts.js";
import type {
  CoordinationIntegrationInputRow,
  CoordinationIntegrationPlanRow,
} from "#src/session-coordination/integration-contracts.js";
import type { CoordinationWorkOrderRow } from "#src/session-coordination/repo.js";

export interface SnapshotMember {
  sessionId: string;
  delegationId: string | null;
  branchName: string | null;
  commit: string | null;
}

export interface IntegrationSnapshot {
  targetBranch: string;
  baseCommit: string;
  gateConfigVersion: string | null;
  gateReason: "gate_missing" | "gate_pending" | null;
  members: SnapshotMember[];
}

export function terminalPlanStatus(status: string): boolean {
  return status === "landed" || status === "landed_recheck_failed" || status === "cancelled";
}

export function isTerminalCandidateStatus(status: string): boolean {
  return (
    status === "superseded" ||
    status === "invalidated" ||
    status === "verified" ||
    status === "failed"
  );
}

export function snapshotHasMissingCommit(snapshot: IntegrationSnapshot): boolean {
  return snapshot.members.some((member) => !member.commit);
}

export function snapshotMatchesPlan(
  plan: CoordinationIntegrationPlanRow,
  inputs: CoordinationIntegrationInputRow[],
  snapshot: IntegrationSnapshot,
): boolean {
  if (
    plan.targetBranch !== snapshot.targetBranch ||
    plan.baseCommit !== snapshot.baseCommit ||
    plan.gateConfigVersion !== snapshot.gateConfigVersion
  ) {
    return false;
  }
  if (inputs.length !== snapshot.members.length) return false;
  for (let index = 0; index < inputs.length; index += 1) {
    const input = inputs[index]!;
    const member = snapshot.members[index]!;
    if (
      input.orderIndex !== index + 1 ||
      input.sessionId !== member.sessionId ||
      input.commit !== (member.commit ?? "") ||
      input.branchName !== member.branchName ||
      input.delegationId !== member.delegationId
    ) {
      return false;
    }
  }
  return true;
}

export function classifyStalePlan(
  plan: CoordinationIntegrationPlanRow,
  snapshot: IntegrationSnapshot,
): {
  reason: "base_changed" | "gate_changed" | "input_changed";
  failureKind: "baseline_changed" | "gate_changed" | "unknown";
} {
  const reason =
    plan.baseCommit !== snapshot.baseCommit || plan.targetBranch !== snapshot.targetBranch
      ? "base_changed"
      : plan.gateConfigVersion !== snapshot.gateConfigVersion
        ? "gate_changed"
        : "input_changed";
  const failureKind =
    reason === "base_changed"
      ? "baseline_changed"
      : reason === "gate_changed"
        ? "gate_changed"
        : "unknown";
  return { reason, failureKind };
}

export function workOrderResultCode(order: CoordinationWorkOrderRow): string | undefined {
  if (!order.resultJson) return undefined;
  try {
    const parsed = JSON.parse(order.resultJson) as Record<string, unknown>;
    return typeof parsed.resultCode === "string" ? parsed.resultCode : undefined;
  } catch {
    return undefined;
  }
}

/** 按委派依赖拓扑与创建顺序推导成员试合顺序；无委派依赖的活跃成员按登记顺序追加。 */
export function orderedMembers(
  members: Array<{
    sessionId: string;
    enabled: boolean;
    state: string;
    branchName: string | null;
    worktreePath: string | null;
  }>,
  delegations: Array<{
    delegationId: string;
    sessionId: string;
    dependsOnJson: string | null;
    createdAt: number;
  }>,
): Array<{
  sessionId: string;
  delegationId: string | null;
  branchName: string | null;
  worktreePath: string | null;
}> {
  const eligible = new Map(
    members
      .filter((member) => member.enabled && member.state === "active")
      .map((member) => [
        member.sessionId,
        {
          sessionId: member.sessionId,
          branchName: member.branchName,
          worktreePath: member.worktreePath,
        },
      ]),
  );
  if (eligible.size === 0) return [];
  const sorted = [...delegations].sort(
    (left, right) =>
      left.createdAt - right.createdAt || left.delegationId.localeCompare(right.delegationId),
  );
  const byId = new Map(sorted.map((delegation) => [delegation.delegationId, delegation]));
  const indegree = new Map<string, number>();
  const dependents = new Map<string, string[]>();
  for (const delegation of sorted) {
    const deps = parseDependsOn(delegation).filter((id) => byId.has(id));
    indegree.set(delegation.delegationId, deps.length);
    for (const dep of deps) {
      const list = dependents.get(dep) ?? [];
      list.push(delegation.delegationId);
      dependents.set(dep, list);
    }
  }
  const queue = sorted
    .filter((delegation) => (indegree.get(delegation.delegationId) ?? 0) === 0)
    .map((delegation) => delegation.delegationId);
  const visited = new Set<string>();
  const orderedDelegations: string[] = [];
  while (queue.length > 0) {
    queue.sort((left, right) => {
      const a = byId.get(left)!;
      const b = byId.get(right)!;
      return a.createdAt - b.createdAt || a.delegationId.localeCompare(b.delegationId);
    });
    const id = queue.shift()!;
    if (visited.has(id)) continue;
    visited.add(id);
    orderedDelegations.push(id);
    for (const next of dependents.get(id) ?? []) {
      const remaining = (indegree.get(next) ?? 0) - 1;
      indegree.set(next, remaining);
      if (remaining <= 0 && !visited.has(next)) queue.push(next);
    }
  }
  for (const delegation of sorted) {
    if (!visited.has(delegation.delegationId)) orderedDelegations.push(delegation.delegationId);
  }
  const result: Array<{
    sessionId: string;
    delegationId: string | null;
    branchName: string | null;
    worktreePath: string | null;
  }> = [];
  const seen = new Set<string>();
  for (const id of orderedDelegations) {
    const delegation = byId.get(id)!;
    const member = eligible.get(delegation.sessionId);
    if (!member || seen.has(member.sessionId)) continue;
    seen.add(member.sessionId);
    result.push({
      sessionId: member.sessionId,
      delegationId: delegation.delegationId,
      branchName: member.branchName,
      worktreePath: member.worktreePath,
    });
  }
  for (const member of eligible.values()) {
    if (seen.has(member.sessionId)) continue;
    seen.add(member.sessionId);
    result.push({
      sessionId: member.sessionId,
      delegationId: null,
      branchName: member.branchName,
      worktreePath: member.worktreePath,
    });
  }
  return result;
}
