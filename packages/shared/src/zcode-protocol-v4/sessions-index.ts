// sessions-index topic：列表活性数据源；conflated 最新态，永不溢出。
import { z } from "zod";
import { timestampSchema } from "./core.js";
import {
  isSessionWorkflowRunLive,
  sessionWorkflowActivitySchema,
} from "./sessions-index-workflow-activity.js";
import {
  goalStateSchema,
  interactionAutoResolutionSchema,
  sessionMetaStateSchema,
  sessionPhaseSchema,
  type SessionPhase,
} from "./snapshot.js";

/**
 * 该 phase 是否表示本轮已收口（已到终态）。
 *
 * 单一实现：`services` 的两种消费方（phase 终态迁移判据、CLI 事实摄入的 status 兜底）
 * 必须用同一份词表，否则新增 phase 词时两处判据会静默分叉。非终态（`draft` /
 * `prewarming` / `running`）一律返回 false。
 */
export function isTerminalSessionPhase(phase: SessionPhase): boolean {
  return phase === "completedSuccess" || phase === "completedInterrupted" || phase === "error";
}

export const sessionPendingInteractionSummarySchema = z.object({
  interactionId: z.string(),
  kind: z.enum(["permission", "userInput"]),
  // 只下发轻量工具身份，侧栏据此区分 AskUserQuestion 与其他阻塞确认；不携带问题或答案。
  toolName: z.string().optional(),
  autoResolution: interactionAutoResolutionSchema.optional(),
});
export type SessionPendingInteractionSummary = z.infer<
  typeof sessionPendingInteractionSummarySchema
>;

export const pendingInteractionSummarySchema = z.object({
  permissionCount: z.number().int().nonnegative(),
  userInputCount: z.number().int().nonnegative(),
});
export type PendingInteractionSummary = z.infer<typeof pendingInteractionSummarySchema>;

export const sessionSummarySchema = z.object({
  sessionId: z.string(),
  workspaceId: z.string(),
  // fork 树。
  parentSessionId: z.string().optional(),
  title: z.string(),
  // custom = 用户显式重命名；default/generated 都不是产品语义上的手动标题。
  // optional 是为了兼容旧 sessions-index frame / 旧持久化摘要。
  titleSource: sessionMetaStateSchema.shape.titleSource.optional(),
  lastOutcome: z.enum(["completed", "error", "interrupted"]).optional(),
  phase: sessionPhaseSchema,
  sessionEnded: z.boolean(),
  // 列表小圆点用（此处保留布尔，避免为侧栏订阅整个 backgroundWorks）。
  hasBackgroundWork: z.boolean(),
  // 独立 compact 不改变 phase；关闭保护需读取当前活跃工作，旧帧缺失按 false 处理。
  hasCompactWork: z.boolean().optional(),
  // 侧栏工作流运行行：有界的 run 摘要，
  // 只装画迷你轨道要的字段；会话没有任何 run 时缺席。optional 兼容旧 frame / 旧 CLI。
  workflowActivity: sessionWorkflowActivitySchema.optional(),
  pendingInteraction: sessionPendingInteractionSummarySchema.optional(),
  // 侧栏只需要 kind/count，不下发问题、命令或答案等敏感 payload。
  // optional 兼容旧 sessions-index frame / stored summary。
  pendingInteractionSummary: pendingInteractionSummarySchema.optional(),
  // 左栏父条目计数角标：该会话名下"在跑"的子代理数。
  // `running` / `waiting` / `blocked` 都算在跑——三者都是尚未收口的子代理。
  // 为 0 或缺席时整键不出；optional 兼容旧 frame / 旧持久化摘要。
  runningSubagentCount: z.number().int().nonnegative().optional(),
  goalStatus: goalStateSchema.shape.status.optional(),
  // 启动当前执行的输入的 clientId（= activeWorks 中 primaryTurn 的 clientId），执行结束后缺席。
  // CLI 只透传原值；Host 手机推送据此跳过 ZBot 派发的执行（mobile-event-push.md §3.3）。
  // optional 兼容旧 frame / 旧 CLI，缺失按非 ZBot 处理。
  activeInputClientId: z.string().min(1).optional(),
  // 会话是否真正停稳：phase 终态且没有会自动续跑/仍在进行的工作（队列 autoDrain、goal 续跑、
  // 后台工作/子代理/workflow、compact、pending 命令或交互）。CLI 从完整快照派生；旧 CLI 缺省，
  // 消费方统一走 isSessionSettled 回退判据。
  settled: z.boolean().optional(),
  // 未读推导：客户端本地记 lastSeenActivityAt 比较（不用 seq，epoch 会重置）。
  lastActivityAt: timestampSchema,
  // ≤120 字符。
  lastAssistantPreview: z.string().optional(),
  createdAt: timestampSchema,
});
export type SessionSummary = z.infer<typeof sessionSummarySchema>;

/** 判断会话是否真正停稳所需的事实子集（SessionSummary 与旧的观察者窄视图都满足）。 */
export interface SessionSettledFacts {
  phase: SessionPhase;
  settled?: boolean;
  hasBackgroundWork?: boolean;
  hasCompactWork?: boolean;
  workflowActivity?: SessionSummary["workflowActivity"];
  pendingInteraction?: SessionSummary["pendingInteraction"];
  pendingInteractionSummary?: SessionSummary["pendingInteractionSummary"];
  runningSubagentCount?: number;
  goalStatus?: SessionSummary["goalStatus"];
}

/**
 * 任务完成/失败通知的唯一停稳判据。
 * 新 CLI 的 `settled` 为权威值；旧 CLI 缺省时用摘要现有字段保守回退。
 */
export function isSessionSettled(facts: SessionSettledFacts): boolean {
  if (!isTerminalSessionPhase(facts.phase)) return false;
  if (typeof facts.settled === "boolean") return facts.settled;
  if (facts.hasBackgroundWork === true) return false;
  if (facts.hasCompactWork === true) return false;
  if ((facts.runningSubagentCount ?? 0) > 0) return false;
  if (facts.workflowActivity?.runs.some((run) => isSessionWorkflowRunLive(run.status)) === true) {
    return false;
  }
  if (
    facts.goalStatus === "active" ||
    facts.goalStatus === "verifying" ||
    facts.goalStatus === "notSatisfied"
  ) {
    return false;
  }
  if (facts.pendingInteraction) return false;
  const pending = facts.pendingInteractionSummary;
  if (pending && pending.permissionCount + pending.userInputCount > 0) return false;
  return true;
}

export const sessionsIndexSnapshotSchema = z.object({
  protocolVersion: z.literal(1),
  workspaceId: z.string(),
  // host 级列表日志代际（与各 session 的 logEpoch 无关）。
  logEpoch: z.string(),
  // 无序；排序是客户端展示逻辑。
  sessions: z.array(sessionSummarySchema),
});
export type SessionsIndexSnapshot = z.infer<typeof sessionsIndexSnapshotSchema>;

export const sessionsIndexDeltaSchema = z.discriminatedUnion("op", [
  // conflation key = sessionId。
  z.object({ op: z.literal("session.upserted"), session: sessionSummarySchema }),
  z.object({ op: z.literal("session.removed"), sessionId: z.string() }),
]);
export type SessionsIndexDelta = z.infer<typeof sessionsIndexDeltaSchema>;

/** snapshot 缺席不是删除；按明确 ID 查询持久事实，不会创建或恢复运行实例。 */
export const sessionsIndexReconcileParamsSchema = z
  .object({
    workspaceId: z.string().min(1),
    sessionIds: z.array(z.string().min(1)).max(256),
  })
  .strict();
export type SessionsIndexReconcileParams = z.infer<typeof sessionsIndexReconcileParamsSchema>;
export const sessionsIndexReconcileResultSchema = z
  .object({
    sessions: z
      .array(
        z.discriminatedUnion("exists", [
          z
            .object({ sessionId: z.string(), exists: z.literal(false), deleted: z.literal(false) })
            .strict(),
          z
            .object({
              sessionId: z.string(),
              exists: z.literal(true),
              parentSessionId: z.string().optional(),
              deleted: z.boolean(),
              title: z.string(),
              titleSource: sessionMetaStateSchema.shape.titleSource,
              createdAt: timestampSchema,
              updatedAt: timestampSchema,
              lastOutcome: z.enum(["completed", "error", "interrupted"]).optional(),
            })
            .strict(),
        ]),
      )
      .max(256),
  })
  .strict();
export type SessionsIndexReconcileResult = z.infer<typeof sessionsIndexReconcileResultSchema>;

/** sessions-index topic key 构造（与 parseSessionsIndexTopic 对偶）。 */
export function sessionsIndexTopic(workspaceId: string): string {
  return `sessions-index/${workspaceId}`;
}

/** sessions-index topic key 解析（"sessions-index/<workspaceId>"）。 */
export function parseSessionsIndexTopic(topic: string): string | null {
  if (!topic.startsWith("sessions-index/")) return null;
  const workspaceId = topic.slice("sessions-index/".length);
  return workspaceId.length > 0 ? workspaceId : null;
}
