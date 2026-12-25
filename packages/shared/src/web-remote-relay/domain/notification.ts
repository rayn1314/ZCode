import type { MobilePushEvent } from "#src/web-remote-relay/contract.js";
import { isSessionSettled, type SessionSummary } from "#src/zcode-protocol-v4/sessions-index.js";
import type { SessionPhase } from "#src/zcode-protocol-v4/snapshot.js";

/**
 * ZBot 把任务派到桌面 ZCode 时，建会话与续发命令的信封 clientId 固定使用此前缀（跨产品契约，ZBot 侧已确认）。
 * ZBot 在自己的对话里已报告进度，手机推送跳过这类执行（docs/web-remote-control/mobile-event-push.md §3.3）。
 */
export const ZBOT_DISPATCH_CLIENT_ID_PREFIX = "zworker-dispatch-";

export function isZBotDispatchClientId(clientId: string | null | undefined): boolean {
  return clientId?.startsWith(ZBOT_DISPATCH_CLIENT_ID_PREFIX) === true;
}

export interface MobilePushObservation {
  sessionId: string;
  title?: string;
  phase: SessionPhase;
  lastActivityAt: number;
  pendingInteraction?: SessionSummary["pendingInteraction"];
  // 与 SessionSummary 同口径的停稳判据输入（旧调用方缺省时由共享判据回退）。
  settled?: boolean;
  hasBackgroundWork?: boolean;
  hasCompactWork?: boolean;
  workflowActivity?: SessionSummary["workflowActivity"];
  pendingInteractionSummary?: SessionSummary["pendingInteractionSummary"];
  runningSubagentCount?: number;
  goalStatus?: SessionSummary["goalStatus"];
}

function pushTerminalKind(phase: SessionPhase): "task_completed" | "task_failed" | null {
  if (phase === "completedSuccess") return "task_completed";
  if (phase === "error") return "task_failed";
  return null;
}
/** 只接受相邻实时投影；调用方在 snapshot/recovery 时只更新基线。 */
export function collectMobilePushEvents(
  workspaceId: string,
  previous: MobilePushObservation | undefined,
  next: MobilePushObservation,
): MobilePushEvent[] {
  if (!previous) return [];
  const events: MobilePushEvent[] = [];
  const interaction = (value: MobilePushObservation, state: "open" | "resolved") => {
    const pending = value.pendingInteraction;
    if (!pending || pending.autoResolution) return;
    const kind =
      pending.kind === "permission"
        ? "approval"
        : pending.toolName === "ExitPlanMode"
          ? "plan"
          : "question";
    events.push({
      version: 1,
      event_id: `${pending.interactionId}:${state}`,
      kind,
      workspace_id: workspaceId,
      session_id: next.sessionId,
      run_id: pending.interactionId,
      interaction_id: pending.interactionId,
      state,
      occurred_at: Math.floor(next.lastActivityAt / 1000),
    });
  };
  if (previous.pendingInteraction?.interactionId !== next.pendingInteraction?.interactionId) {
    interaction(previous, "resolved");
    interaction(next, "open");
  }
  // 任务完成/失败只在会话真正停稳后发一次；中间轮次结束（自动续跑队列、goal、后台工作仍在）
  // 不发，终态未停稳转停稳时补发。completedInterrupted 不产 task_completed。
  const kind = pushTerminalKind(next.phase);
  if (kind && isSessionSettled(next)) {
    const previousKind = pushTerminalKind(previous.phase);
    const startedExecution = previous.phase === "running" || previous.phase === "prewarming";
    const settledAfterUnsettledTerminal = previousKind === kind && !isSessionSettled(previous);
    if (startedExecution || settledAfterUnsettledTerminal) {
      events.push({
        version: 1,
        event_id: `${next.sessionId}:${next.lastActivityAt}:${kind}`,
        kind,
        workspace_id: workspaceId,
        session_id: next.sessionId,
        run_id: String(next.lastActivityAt),
        state: "open",
        occurred_at: Math.floor(next.lastActivityAt / 1000),
      });
    }
  }
  return events.map((event) => ({
    ...event,
    session_title: next.title ? Array.from(next.title).slice(0, 256).join("") : undefined,
  }));
}
