import type { CoordinationGroupRow } from "#src/session-coordination/repo.js";
import type { ZCodeAgentWorkspaceTarget } from "#src/zcode-agent/zcodeAgent.js";

/**
 * 跨工作区隔离判据：必须同时匹配 workspacePath 与 workspaceIdentity。
 * 异设备同名路径的 identity 不同，不能只按 sessionId 把所有组的成员观察串在一起。
 */
export function workspaceMatchesGroup(
  group: CoordinationGroupRow,
  target: ZCodeAgentWorkspaceTarget,
): boolean {
  if (group.workspacePath !== target.workspacePath) return false;
  const groupIdentity = group.workspaceIdentity?.trim() ?? "";
  const targetIdentity = target.workspaceIdentity?.trim() ?? "";
  return groupIdentity === targetIdentity;
}

export function parsePendingReason(raw: string | null): string | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    return typeof parsed.reason === "string" ? parsed.reason : null;
  } catch {
    return null;
  }
}
