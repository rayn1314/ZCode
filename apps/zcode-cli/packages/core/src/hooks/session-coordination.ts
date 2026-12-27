import { HookEventName, HookOnError, type HookInput, type HookJSONOutput } from "@zcode/contracts";
import type { CoordinationClientPort } from "@zcode/shared";
import {
  evaluateLeaderToolPolicy,
  type LeaderToolExecutionPolicy,
} from "../tool/coordination/leader-policy.js";
import type { HookRegistration } from "./types.js";

const INBOX_EVENTS: readonly HookEventName[] = [
  HookEventName.UserPromptSubmit,
  HookEventName.PostToolUse,
  HookEventName.PostToolUseFailure,
];
const INBOX_DRAIN_LIMIT = 20;
const INBOX_DRAIN_THROTTLE_MS = 15_000;
const INBOX_CARD_MAX_CHARS = 1_500;
const INBOX_CONTEXT_MAX_CHARS = 16_000;
const ADVISORY_MODE_NOTICE = [
  "<coordination-mode>",
  "当前圆桌为「仅提供建议」模式：你只能只读查看（CoordGetOverview / CoordReadInbox / CoordReadMember）、回执处置请求（CoordAckRequest）与升级人类（CoordEscalateHuman），不能向成员派发消息、重试或修改成员状态。",
  "请用建议和需要用户决定的事项沟通，不要承诺尚未开放的按钮或自动调度能力。",
  "</coordination-mode>",
].join("\n");

function truncate(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, Math.max(0, max - 1))}…`;
}

export function formatCoordinationInbox(
  cards: readonly {
    title: string;
    severity: string;
    body: string;
    occurrenceCount: number;
    sessionId?: string;
  }[],
  remainingUnread: number,
): string {
  const blocks: string[] = [];
  let total = 0;
  for (const card of cards) {
    const header = `- [${card.severity}] ${card.title}${card.occurrenceCount > 1 ? ` (x${card.occurrenceCount})` : ""}`;
    const session = card.sessionId ? `  session=${card.sessionId}` : "";
    const body = truncate(card.body, INBOX_CARD_MAX_CHARS);
    const block = [header, session, body].filter(Boolean).join("\n");
    if (total + block.length > INBOX_CONTEXT_MAX_CHARS) break;
    blocks.push(block);
    total += block.length + 1;
  }
  if (remainingUnread > 0) {
    blocks.push(`另有 ${remainingUnread} 张未读知会，调 CoordReadInbox 查看`);
  }
  return `<coordination-inbox>\n${blocks.join("\n\n")}\n</coordination-inbox>`;
}

/**
 * 知会 drain 钩子：只对已成功 resolve 为 leader 的根会话工作；任何失败都 fail-open。
 * 正常返回后不自动回滚（CoordReadInbox 仍能看到最近 1 小时 delivered 卡）。
 */
export function createCoordinationLeaderInboxHooks(
  coordination: CoordinationClientPort,
): HookRegistration[] {
  let lastDrainAt = 0;
  // 同一组在 advisory 模式下只提示一次，避免每次自然活动重复堆叠；换组、撤权或退出 advisory 后复位。
  let advisoryNoticedGroupId: string | null = null;
  const callback: HookRegistration["callback"] = async (input: HookInput) => {
    let state;
    try {
      state = await coordination.bridge.resolve(
        input.hookEventName === HookEventName.UserPromptSubmit,
      );
    } catch {
      return undefined;
    }
    if (!state.enabled || !state.isLeader || !state.groupId) {
      advisoryNoticedGroupId = null;
      return undefined;
    }
    const advisoryOnly = state.advisoryOnly === true;
    if (!advisoryOnly) advisoryNoticedGroupId = null;
    const groupId = state.groupId;
    const force = input.hookEventName === HookEventName.UserPromptSubmit;
    const throttled = !force && Date.now() - lastDrainAt < INBOX_DRAIN_THROTTLE_MS;
    const advisoryNotice =
      advisoryOnly && advisoryNoticedGroupId !== groupId ? ADVISORY_MODE_NOTICE : undefined;
    // 节流窗口内若无待发模式提示就保持静默；有提示时只发提示，不额外 drain。
    if (throttled && !advisoryNotice) return undefined;

    let inboxContext: string | undefined;
    if (!throttled) {
      let drained;
      try {
        drained = await coordination.bridge.drainInbox(INBOX_DRAIN_LIMIT);
      } catch {
        drained = undefined;
      }
      if (drained?.groupId && drained.cards.length > 0) {
        lastDrainAt = Date.now();
        const drainedGroupId = drained.groupId;
        try {
          inboxContext = formatCoordinationInbox(drained.cards, drained.remainingUnread);
        } catch {
          try {
            await coordination.bridge.restoreInbox(
              drainedGroupId,
              drained.cards.map((card) => card.inboxId),
            );
          } catch {
            // 回滚失败也不阻断组长干活；卡在库中仍可由 CoordReadInbox 读到。
          }
          return undefined;
        }
      }
    }
    if (!advisoryNotice && !inboxContext) return undefined;
    if (advisoryNotice) advisoryNoticedGroupId = groupId;
    const additionalContext = [advisoryNotice, inboxContext].filter(Boolean).join("\n\n");
    return {
      hookSpecificOutput: {
        hookEventName: input.hookEventName,
        additionalContext,
      },
    } satisfies HookJSONOutput;
  };

  return INBOX_EVENTS.map((event) => ({
    callback,
    descriptor: {
      clientVisible: false,
      commandDisplay: "Coordination inbox",
      executionMode: "foreground",
      executionType: "process",
      sourceKind: "internal",
      timeoutMs: 8_000,
    },
    event,
    source: "builtin.coordination.leaderInbox",
    timeoutMs: 8_000,
  }));
}

/** C 阶段：护栏与可见性共用 stateCache 里的执行能力快照（Host 每次 resolve 整体改写）。 */
function leaderExecutionPolicy(coordination: CoordinationClientPort): LeaderToolExecutionPolicy {
  return {
    available: coordination.stateCache.executionAvailable === true,
    ...(coordination.stateCache.leaderWorkspaceRealPath
      ? { leaderWorkspaceRealPath: coordination.stateCache.leaderWorkspaceRealPath }
      : {}),
    leaderCommandViaHost: coordination.stateCache.leaderCommandViaHost === true,
  };
}

function denyOutput(input: HookInput, reason: string): HookJSONOutput {
  return {
    continue: false,
    reason,
    hookSpecificOutput: {
      hookEventName: input.hookEventName,
      permissionDecision: "deny",
      permissionDecisionReason: reason,
    },
  };
}

/**
 * 组长 PreToolUse 护栏：零 Bash、白名单外一律拒、身份三态 fail-closed。
 * 身份只读共享 leaderMemory；RPC 失联不会按时间自动解锁。
 */
export function createCoordinationLeaderGuardHooks(
  coordination: CoordinationClientPort,
): HookRegistration[] {
  const callback: HookRegistration["callback"] = async (input) => {
    if (input.hookEventName !== HookEventName.PreToolUse) return undefined;
    try {
      await coordination.bridge.resolve(false);
    } catch (error) {
      if (coordination.bridge.leaderMemory.kind === "nonLeader") return undefined;
      if (coordination.bridge.leaderMemory.kind === "unknown") throw error;
      // 已知 leader：Host 失联期间继续按本地缓存的 allowedRealRoots 与 advisory 模式拦截。
      const decision = evaluateLeaderToolPolicy(
        input.toolName,
        input.toolInput,
        coordination.bridge.leaderMemory.allowedRealRoots,
        input.cwd,
        coordination.stateCache.advisoryOnly === true,
        leaderExecutionPolicy(coordination),
      );
      return decision.decision === "allow" ? undefined : denyOutput(input, decision.reason);
    }
    if (coordination.bridge.leaderMemory.kind === "nonLeader") return undefined;
    const decision = evaluateLeaderToolPolicy(
      input.toolName,
      input.toolInput,
      coordination.bridge.leaderMemory.allowedRealRoots,
      input.cwd,
      // resolve 成功后 stateCache 已同步最新模式；这里现读，避免用 resolve 之前的快照。
      coordination.stateCache.advisoryOnly === true,
      leaderExecutionPolicy(coordination),
    );
    return decision.decision === "allow" ? undefined : denyOutput(input, decision.reason);
  };

  return [
    {
      callback,
      descriptor: {
        clientVisible: false,
        commandDisplay: "Coordination leader guard",
        executionMode: "foreground",
        executionType: "process",
        sourceKind: "internal",
        timeoutMs: 5_000,
      },
      event: HookEventName.PreToolUse,
      failClosed: true,
      onError: HookOnError.Deny,
      source: "builtin.coordination.leaderGuard",
      timeoutMs: 5_000,
    },
  ];
}
