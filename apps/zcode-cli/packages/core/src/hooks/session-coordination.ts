import { HookEventName, HookOnError, type HookInput, type HookJSONOutput } from "@zcode/contracts";
import type { CoordinationClientPort } from "@zcode/shared";
import { evaluateLeaderToolPolicy } from "../tool/coordination/leader-policy.js";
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
  const callback: HookRegistration["callback"] = async (input: HookInput) => {
    let state;
    try {
      state = await coordination.bridge.resolve(input.hookEventName === HookEventName.UserPromptSubmit);
    } catch {
      return undefined;
    }
    if (!state.enabled || !state.isLeader || !state.groupId) return undefined;
    const force = input.hookEventName === HookEventName.UserPromptSubmit;
    if (!force && Date.now() - lastDrainAt < INBOX_DRAIN_THROTTLE_MS) return undefined;
    let drained;
    try {
      drained = await coordination.bridge.drainInbox(INBOX_DRAIN_LIMIT);
    } catch {
      return undefined;
    }
    if (!drained.groupId || drained.cards.length === 0) return undefined;
    lastDrainAt = Date.now();
    const groupId = drained.groupId;
    try {
      const additionalContext = formatCoordinationInbox(
        drained.cards,
        drained.remainingUnread,
      );
      return {
        hookSpecificOutput: {
          hookEventName: input.hookEventName,
          additionalContext,
        },
      } satisfies HookJSONOutput;
    } catch {
      try {
        await coordination.bridge.restoreInbox(
          groupId,
          drained.cards.map((card) => card.inboxId),
        );
      } catch {
        // 回滚失败也不阻断组长干活；卡在库中仍可由 CoordReadInbox 读到。
      }
      return undefined;
    }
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
      // 已知 leader：Host 失联期间继续按本地缓存的 allowedRealRoots 拦截非白名单工具。
      const decision = evaluateLeaderToolPolicy(
        input.toolName,
        input.toolInput,
        coordination.bridge.leaderMemory.allowedRealRoots,
        input.cwd,
      );
      return decision.decision === "allow" ? undefined : denyOutput(input, decision.reason);
    }
    if (coordination.bridge.leaderMemory.kind === "nonLeader") return undefined;
    const decision = evaluateLeaderToolPolicy(
      input.toolName,
      input.toolInput,
      coordination.bridge.leaderMemory.allowedRealRoots,
      input.cwd,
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
