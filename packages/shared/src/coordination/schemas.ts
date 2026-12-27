import { z } from "zod";

/**
 * 跨会话统筹（session-coordination）反向协议：模型工具 action + 三支内部桥 action。
 * Host 只在 app-server stdio 的 client.onRequest 上挂载它，绝不注册进 /ws。
 */
export const COORDINATION_SUBSCRIBER_SCOPE = "session-coordination";
export const COORDINATION_CLIENT_ID = "session-coordination";
export const COORDINATION_COMMAND_PREFIX = "coord-";
export const COORDINATION_SEND_COMMAND_PREFIX = "coord-send-";

export const coordinationSeveritySchema = z.enum(["info", "warn", "critical"]);
export type CoordinationSeverity = z.infer<typeof coordinationSeveritySchema>;

export const coordinationPendingInteractionSummarySchema = z.strictObject({
  permissionCount: z.number().int().nonnegative(),
  userInputCount: z.number().int().nonnegative(),
});

export const coordinationInboxCardSchema = z.strictObject({
  inboxId: z.string(),
  kind: z.string(),
  severity: coordinationSeveritySchema,
  sessionId: z.string().optional(),
  title: z.string(),
  body: z.string(),
  occurrenceCount: z.number().int().nonnegative(),
  status: z.enum(["unread", "delivered", "expired"]),
  createdAt: z.number(),
  updatedAt: z.number(),
  deliveredAt: z.number().optional(),
});
export type CoordinationInboxCard = z.infer<typeof coordinationInboxCardSchema>;

const memberViewSchema = z.strictObject({
  sessionId: z.string(),
  batchLabel: z.string().optional(),
  branchName: z.string().optional(),
  worktreePath: z.string().optional(),
  enabled: z.boolean(),
  notifyOnComplete: z.boolean(),
  phase: z.string().optional(),
  lastOutcome: z.string().optional(),
  lastActivityAt: z.number().optional(),
  pendingInteractionSummary: coordinationPendingInteractionSummarySchema.optional(),
  activeWorkOrderCount: z.number().int().nonnegative(),
  lastSeenAt: z.number().optional(),
});

// ── 只读工具（P1：3 个） ──
export const coordGetOverviewInputSchema = z.strictObject({});
export const coordGetOverviewResultSchema = z.strictObject({
  group: z.strictObject({
    groupId: z.string(),
    title: z.string(),
    leaderSessionId: z.string().nullable(),
    enabled: z.boolean(),
    workspacePath: z.string(),
    workspaceIdentity: z.string().optional(),
    /** A 阶段仅建议模式：组长只可读、回执与升级人类，不能派发成员。 */
    advisoryOnly: z.boolean().optional(),
    charterSummary: z.string(),
    authorizationSummary: z.string(),
  }),
  recipes: z.array(
    z.strictObject({
      recipeId: z.string(),
      kind: z.string(),
      displayName: z.string(),
      enabled: z.boolean(),
    }),
  ),
  members: z.array(memberViewSchema),
  unreadInboxCount: z.number().int().nonnegative(),
  openRequestCount: z.number().int().nonnegative(),
  deferredRequestCount: z.number().int().nonnegative(),
  openHumanRequestCount: z.number().int().nonnegative(),
  resourceLocks: z.record(
    z.string(),
    z.strictObject({
      ownerToken: z.string().nullable(),
      workOrderId: z.string().nullable(),
      heartbeatAt: z.number().nullable(),
    }),
  ),
  recentWorkOrders: z.array(
    z.strictObject({
      workOrderId: z.string(),
      kind: z.string(),
      title: z.string(),
      status: z.string(),
      createdAt: z.number(),
    }),
  ),
});
export type CoordGetOverviewInput = z.infer<typeof coordGetOverviewInputSchema>;
export type CoordGetOverviewOutput = z.infer<typeof coordGetOverviewResultSchema>;

export const coordReadInboxInputSchema = z.strictObject({
  cursor: z.string().min(1).max(500).optional(),
  limit: z.number().int().min(1).max(50).optional(),
});
export const coordReadInboxResultSchema = z.strictObject({
  cards: z.array(coordinationInboxCardSchema),
  nextCursor: z.string().optional(),
});
export type CoordReadInboxInput = z.infer<typeof coordReadInboxInputSchema>;
export type CoordReadInboxOutput = z.infer<typeof coordReadInboxResultSchema>;

export const coordReadMemberInputSchema = z.strictObject({
  sessionId: z.string().min(1).max(4096),
});
export const coordReadMemberResultSchema = z.strictObject({
  member: memberViewSchema,
  phase: z.string().optional(),
  lastOutcome: z.string().optional(),
  lastActivityAt: z.number().optional(),
  lastError: z.string().optional(),
  pending: z
    .strictObject({
      permissionCount: z.number().int().nonnegative(),
      userInputCount: z.number().int().nonnegative(),
      reason: z.string().optional(),
    })
    .optional(),
  activeWorkOrders: z.array(
    z.strictObject({
      workOrderId: z.string(),
      status: z.string(),
    }),
  ),
  git: z
    .strictObject({
      statusShort: z.string(),
      diffStat: z.string(),
    })
    .optional(),
  probeSkipped: z.boolean(),
  logPointers: z.array(z.string()),
});
export type CoordReadMemberInput = z.infer<typeof coordReadMemberInputSchema>;
export type CoordReadMemberOutput = z.infer<typeof coordReadMemberResultSchema>;

// ── 写工具（P1：5 个，全部强制 rationale） ──
const rationaleSchema = z.string().trim().min(1).max(1000);

export const coordAckRequestInputSchema = z.strictObject({
  rationale: rationaleSchema,
  items: z
    .array(
      z.strictObject({
        requestId: z.string().min(1).max(200),
        outcome: z.enum(["resolved", "delegated", "needs_human", "deferred"]),
        note: z.string().min(1).max(500),
      }),
    )
    .min(1)
    .max(20),
});
export const coordAckRequestResultSchema = z.strictObject({
  results: z.array(
    z.strictObject({
      requestId: z.string(),
      status: z.string(),
      outcome: z.string().optional(),
    }),
  ),
  escalations: z.number().int().nonnegative(),
});
export type CoordAckRequestInput = z.infer<typeof coordAckRequestInputSchema>;
export type CoordAckRequestOutput = z.infer<typeof coordAckRequestResultSchema>;

export const coordSendMemberInputSchema = z.strictObject({
  rationale: rationaleSchema,
  sessionId: z.string().min(1).max(4096),
  content: z.string().min(1).max(4000),
  delivery: z.enum(["queue", "guide"]).optional(),
});
export const coordSendResultSchema = z.strictObject({
  status: z.enum(["sent", "rate_limited", "unavailable"]),
  commandId: z.string().optional(),
});
export type CoordSendMemberInput = z.infer<typeof coordSendMemberInputSchema>;
export type CoordSendMemberOutput = z.infer<typeof coordSendResultSchema>;

export const coordRetryMemberInputSchema = z.strictObject({
  rationale: rationaleSchema,
  sessionId: z.string().min(1).max(4096),
  instruction: z.string().max(1000).optional(),
});
export type CoordRetryMemberInput = z.infer<typeof coordRetryMemberInputSchema>;

export const coordUpdateMemberInputSchema = z.strictObject({
  rationale: rationaleSchema,
  sessionId: z.string().min(1).max(4096),
  enabled: z.boolean().optional(),
  batchLabel: z.string().max(100).optional(),
  notifyOnComplete: z.boolean().optional(),
});
export const coordUpdateMemberResultSchema = z.strictObject({
  sessionId: z.string(),
  enabled: z.boolean(),
  batchLabel: z.string().optional(),
  notifyOnComplete: z.boolean(),
});
export type CoordUpdateMemberInput = z.infer<typeof coordUpdateMemberInputSchema>;
export type CoordUpdateMemberOutput = z.infer<typeof coordUpdateMemberResultSchema>;

export const coordEscalateHumanInputSchema = z.strictObject({
  rationale: rationaleSchema,
  title: z.string().trim().min(1).max(100),
  summary: z.string().min(1).max(1000),
  recommendation: z.string().min(1).max(1000),
  urgent: z.boolean().optional(),
});
export const coordEscalateHumanResultSchema = z.strictObject({
  requestId: z.string(),
  merged: z.boolean(),
});
export type CoordEscalateHumanInput = z.infer<typeof coordEscalateHumanInputSchema>;
export type CoordEscalateHumanOutput = z.infer<typeof coordEscalateHumanResultSchema>;

// ── 内部桥 action（固定 3 个，数量不随阶段变化） ──
export const coordBridgeResolveInputSchema = z.strictObject({});
export const coordBridgeResolveResultSchema = z.strictObject({
  enabled: z.boolean(),
  isLeader: z.boolean(),
  groupId: z.string().optional(),
  allowedRoots: z.array(z.string()).optional(),
  /** advisory 组：CLI 隐藏/拒绝派发类工具，仅保留只读、回执与升级人类。 */
  advisoryOnly: z.boolean().optional(),
});
export type CoordBridgeResolveOutput = z.infer<typeof coordBridgeResolveResultSchema>;

export const coordBridgeInboxDrainInputSchema = z.strictObject({
  limit: z.number().int().min(1).max(20),
});
export const coordBridgeInboxDrainResultSchema = z.strictObject({
  groupId: z.string().nullable(),
  cards: z.array(coordinationInboxCardSchema),
  remainingUnread: z.number().int().nonnegative(),
});
export type CoordBridgeInboxDrainOutput = z.infer<typeof coordBridgeInboxDrainResultSchema>;

export const coordBridgeInboxRestoreInputSchema = z.strictObject({
  groupId: z.string().min(1).max(4096),
  inboxIds: z.array(z.string().min(1).max(200)).max(50),
});
export const coordBridgeInboxRestoreResultSchema = z.strictObject({
  restored: z.number().int().nonnegative(),
});
export type CoordBridgeInboxRestoreOutput = z.infer<typeof coordBridgeInboxRestoreResultSchema>;

const bindingFields = {
  // 由 CLI bootstrap 从受信 runtime 上下文注入；模型参数永远没有这两个字段。
  callerSessionId: z.string().trim().min(1).max(4096),
  callId: z.string().trim().min(1).max(4096),
};
const failure = z.strictObject({
  ok: z.literal(false),
  error: z.strictObject({ code: z.string(), message: z.string() }),
});

export function method<K extends string, I extends z.ZodType, O extends z.ZodType>(
  name: K,
  input: I,
  result: O,
) {
  return {
    method: `sessionCoord/${name}` as const,
    params: z.strictObject({
      ...bindingFields,
      turnId: z.string().trim().min(1).max(4096).optional(),
      input,
    }),
    result: z.discriminatedUnion("ok", [z.strictObject({ ok: z.literal(true), result }), failure]),
  };
}
