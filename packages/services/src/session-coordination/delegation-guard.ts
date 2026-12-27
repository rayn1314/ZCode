import {
  COORDINATION_DELEGATE_COMMAND_PREFIX,
  COORDINATION_MEMBER_COMMAND_PREFIX,
  type CoordBridgeDelegationCheckInput,
  type CoordBridgeDelegationCheckOutput,
} from "@zcode/shared";
import type { CoordinationRepo } from "#src/session-coordination/repo.js";

const REVOKED_REASON = "guard.coordinationRevoked";

/**
 * CLI 队列准入/提升前复核（规格 §3.10）：
 * - 有委派记录：组 active/enabled/未暂停、组版本一致、组长未变、会话匹配、成员 enabled/auto/版本一致，
 *   且委派仍可执行（pending 是 Host 刚发出命令、尚未收到 ACK 的状态；accepted/running 为在途；
 *   create 委派允许 failed 以便同编号重试）；
 * - 无委派记录：若 sessionId 是某活跃组成员，按组/成员状态判定；否则放行非统筹命令。
 */
export async function evaluateDelegationGuard(
  repo: CoordinationRepo,
  input: CoordBridgeDelegationCheckInput,
): Promise<CoordBridgeDelegationCheckOutput> {
  const deny = (message: string, delegationId?: string): CoordBridgeDelegationCheckOutput => ({
    allowed: false,
    reasonCode: REVOKED_REASON,
    message,
    ...(delegationId ? { delegationId } : {}),
  });
  const delegation = await repo.getDelegationByCommandId(input.commandId);
  if (delegation) {
    const group = await repo.getGroup(delegation.groupId);
    if (!group || !group.enabled || group.status !== "active") {
      return deny("圆桌已结束或已停用，委派已失效", delegation.delegationId);
    }
    if (group.pausedAt !== null) {
      return deny("圆桌已暂停调度，委派暂不可执行", delegation.delegationId);
    }
    if (delegation.authVersion !== group.authVersion) {
      return deny("组授权版本已变更，旧委派已失效", delegation.delegationId);
    }
    if (group.leaderSessionId !== delegation.leaderSessionId) {
      return deny("组长已变更，旧委派已失效", delegation.delegationId);
    }
    if (delegation.sessionId !== input.sessionId) {
      return deny("委派与执行会话不匹配", delegation.delegationId);
    }
    // pending：Host 已落委派但 ACK 尚未回来，CLI 此刻收到的正是这次派发；
    // 已撤回/停止/取消/阻塞等状态仍拒绝，保证撤权后旧命令无法执行。
    const executable =
      delegation.status === "pending" ||
      delegation.status === "accepted" ||
      delegation.status === "running" ||
      (delegation.kind === "create" && delegation.status === "failed");
    if (!executable) {
      return deny(`委派当前状态为 ${delegation.status}，不可执行`, delegation.delegationId);
    }
    const member = await repo.getMember(group.groupId, delegation.sessionId);
    if (!member || !member.enabled) {
      return deny("成员已停用或已移出圆桌", delegation.delegationId);
    }
    if (member.controlMode !== "auto") {
      return deny("成员已被人类接管，统筹委派不可执行", delegation.delegationId);
    }
    if (delegation.memberAuthVersion !== member.memberAuthVersion) {
      return deny("成员授权版本已变更，旧委派已失效", delegation.delegationId);
    }
    return { allowed: true, delegationId: delegation.delegationId };
  }
  // B 阶段委派命令必须能对应到委派记录：记录不存在说明已被恢复重派的新尝试替换、
  // 成员已移出或属于无效命令，不能因会话仍是成员就放行（否则恢复后的旧命令会绕过撤权）。
  if (
    input.commandId.startsWith(COORDINATION_DELEGATE_COMMAND_PREFIX) ||
    input.commandId.startsWith(COORDINATION_MEMBER_COMMAND_PREFIX)
  ) {
    return deny("委派记录不存在或已被新尝试替换，旧命令已失效");
  }
  // 组长收到的章程/目标/知会不是成员执行：当前活跃组长放行，换人后的旧组长不再放行。
  const ledGroup = await repo.getGroupByLeader(input.sessionId);
  if (ledGroup && ledGroup.enabled) return { allowed: true };
  const membership = await repo.findActiveMembership(input.sessionId);
  if (!membership) return deny("会话不属于任何活跃圆桌，统筹命令已失效");
  const { group, member } = membership;
  if (!group.enabled || group.status !== "active") {
    return deny("圆桌已结束或已停用");
  }
  if (group.pausedAt !== null) {
    return deny("圆桌已暂停调度，统筹来源命令暂不可执行");
  }
  if (!member.enabled) {
    return deny("成员已停用，统筹来源命令不可执行");
  }
  if (member.controlMode !== "auto") {
    return deny("成员已被人类接管，统筹来源命令不可执行");
  }
  return { allowed: true };
}
