import { z } from "zod";
import { rationaleSchema } from "./rationale-schema.js";

/**
 * 跨会话统筹（session-coordination）反向协议：模型工具 action + 三支内部桥 action。
 * Host 只在 app-server stdio 的 client.onRequest 上挂载它，绝不注册进 /ws。
 */
export const COORDINATION_SUBSCRIBER_SCOPE = "session-coordination";
export const COORDINATION_CLIENT_ID = "session-coordination";
export const COORDINATION_COMMAND_PREFIX = "coord-";
export const COORDINATION_SEND_COMMAND_PREFIX = "coord-send-";
export const COORDINATION_MEMBER_COMMAND_PREFIX = "coord-member-";
export const COORDINATION_DELEGATE_COMMAND_PREFIX = "coord-deleg-";
export const COORDINATION_GOAL_COMMAND_PREFIX = "coord-goal-";

/** 委派类型与状态：B 阶段委派事实的唯一枚举，Host 持久化与 CLI 展示共用。 */
export const coordinationDelegationKindSchema = z.enum(["create", "assign", "followup", "retry"]);
export type CoordinationDelegationKind = z.infer<typeof coordinationDelegationKindSchema>;
export const coordinationDelegationStatusSchema = z.enum([
  "pending",
  "accepted",
  "running",
  "stopping",
  "delivered",
  "failed",
  "interrupted",
  "stopped",
  "withdrawn",
  "cancelled",
  "blocked",
]);
export type CoordinationDelegationStatus = z.infer<typeof coordinationDelegationStatusSchema>;
export const coordinationDelegationRequirementSchema = z.strictObject({
  kind: z.enum(["code", "research", "review"]),
  summary: z.string().max(500).optional(),
});
export type CoordinationDelegationRequirement = z.infer<
  typeof coordinationDelegationRequirementSchema
>;

export const delegationViewSchema = z.strictObject({
  delegationId: z.string(),
  sessionId: z.string(),
  kind: coordinationDelegationKindSchema,
  status: coordinationDelegationStatusSchema,
  attempt: z.number().int().positive(),
  dependsOn: z.array(z.string()),
  contentPreview: z.string().optional(),
  requirement: coordinationDelegationRequirementSchema.optional(),
  error: z.string().optional(),
  withdrawState: z.enum(["not_queued", "withdrawn", "in_flight", "unknown"]).optional(),
  stopState: z.enum(["requested", "confirmed", "not_matched"]).optional(),
  stoppedBy: z.enum(["human", "leader", "system"]).optional(),
  createdAt: z.number(),
  updatedAt: z.number(),
  acceptedAt: z.number().optional(),
  startedAt: z.number().optional(),
  deliveredAt: z.number().optional(),
  finishedAt: z.number().optional(),
});
export type CoordinationDelegationView = z.infer<typeof delegationViewSchema>;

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
  /** B 阶段成员来源/预留态/控制态（旧 Host 不返回时缺省视为 active/auto）。 */
  origin: z.enum(["human", "leader"]).optional(),
  state: z.enum(["reserved", "active"]).optional(),
  controlMode: z.enum(["auto", "taking_over", "human"]).optional(),
  takenOverAt: z.number().optional(),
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
    /** B 阶段暂停调度：暂停期间禁止新派发与依赖推进。 */
    paused: z.boolean().optional(),
    pausedAt: z.number().optional(),
    authVersion: z.number().int().positive().optional(),
    charterSummary: z.string(),
    authorizationSummary: z.string(),
  }),
  /** 当前桌委派列表（B 阶段；旧 Host 不返回）。 */
  delegations: z.array(delegationViewSchema).optional(),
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
  /** 该成员最近的委派记录（B 阶段；旧 Host 不返回）。 */
  delegations: z.array(delegationViewSchema).optional(),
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

// ── B 阶段写工具：自主建员、委派、停止本桌委派 ──
export const coordCreateMemberInputSchema = z.strictObject({
  rationale: rationaleSchema,
  brief: z.string().trim().min(1).max(4000),
  title: z.string().trim().min(1).max(100).optional(),
  batchLabel: z.string().max(100).optional(),
  modelSelection: z.unknown().optional(),
  mode: z.string().max(64).optional(),
  operationId: z.string().trim().min(1).max(200).optional(),
});
export const coordCreateMemberResultSchema = z.strictObject({
  sessionId: z.string(),
  state: z.enum(["reserved", "active"]),
  delegationId: z.string().optional(),
  commandId: z.string().optional(),
  title: z.string().optional(),
});
export type CoordCreateMemberInput = z.infer<typeof coordCreateMemberInputSchema>;
export type CoordCreateMemberOutput = z.infer<typeof coordCreateMemberResultSchema>;

export const coordDelegateInputSchema = z.strictObject({
  rationale: rationaleSchema,
  sessionId: z.string().min(1).max(4096),
  task: z.string().trim().min(1).max(4000),
  kind: z.enum(["assign", "followup", "retry"]).optional(),
  dependsOn: z.array(z.string().min(1).max(200)).max(20).optional(),
  requirement: coordinationDelegationRequirementSchema.optional(),
  batchLabel: z.string().max(100).optional(),
});
export const coordDelegateResultSchema = z.strictObject({
  delegationId: z.string(),
  status: z.enum(["sent", "pending", "rate_limited", "unavailable"]),
  attempt: z.number().int().positive(),
  commandId: z.string().optional(),
});
export type CoordDelegateInput = z.infer<typeof coordDelegateInputSchema>;
export type CoordDelegateOutput = z.infer<typeof coordDelegateResultSchema>;

export const coordStopMemberInputSchema = z.strictObject({
  rationale: rationaleSchema,
  sessionId: z.string().min(1).max(4096),
  delegationId: z.string().min(1).max(200).optional(),
});
export const coordStopMemberResultSchema = z.strictObject({
  results: z.array(
    z.strictObject({
      delegationId: z.string(),
      status: z.string(),
    }),
  ),
});
export type CoordStopMemberInput = z.infer<typeof coordStopMemberInputSchema>;
export type CoordStopMemberOutput = z.infer<typeof coordStopMemberResultSchema>;

// ── C 阶段：工单、执行状态与组长工具 ──
/** C 阶段工单类型：自由命令（只供排障，不产生「验证通过」）与正式检查（受保护门禁）；D 阶段追加 Host 生成的 merge/land。 */
export const coordinationWorkOrderKindSchema = z.enum(["command", "check", "merge", "land"]);
export type CoordinationWorkOrderKind = z.infer<typeof coordinationWorkOrderKindSchema>;

/** C 阶段工单状态：queued / waiting_resource / running 为在途，其余为终态。 */
export const coordinationWorkOrderStatusSchema = z.enum([
  "queued",
  "waiting_resource",
  "running",
  "succeeded",
  "failed",
  "needs_review",
  "cancelled",
]);
export type CoordinationWorkOrderStatus = z.infer<typeof coordinationWorkOrderStatusSchema>;

/** C 阶段步骤状态：waiting_resource 表示尚未真正执行（资源准入被拒），不得结算为通过。 */
export const coordinationWorkOrderStepStatusSchema = z.enum([
  "pending",
  "running",
  "succeeded",
  "failed",
  "waiting_resource",
  "needs_review",
  "cancelled",
]);
export type CoordinationWorkOrderStepStatus = z.infer<typeof coordinationWorkOrderStepStatusSchema>;

/** C 阶段步骤公开投影：只给摘要与日志引用，不返回完整 stdout / stderr。 */
export const coordinationWorkOrderStepPublicSchema = z.strictObject({
  runId: z.string(),
  stepIndex: z.number().int().nonnegative(),
  label: z.string(),
  status: coordinationWorkOrderStepStatusSchema,
  exitCode: z.number().int().nullable().optional(),
  resultCode: z.string().optional(),
  logPath: z.string().optional(),
  startedAt: z.number().optional(),
  finishedAt: z.number().optional(),
  summary: z.string().optional(),
});
export type CoordinationWorkOrderStepPublic = z.infer<typeof coordinationWorkOrderStepPublicSchema>;

/** C 阶段工单公开投影：自由命令只产生 diagnostic，正式检查通过才是 check_passed。 */
export const coordinationWorkOrderPublicSchema = z.strictObject({
  workOrderId: z.string(),
  groupId: z.string(),
  kind: coordinationWorkOrderKindSchema,
  title: z.string(),
  status: coordinationWorkOrderStatusSchema,
  recipeId: z.string(),
  requestedBySessionId: z.string().optional(),
  resourcePool: z.string(),
  waitingReason: z.string().optional(),
  attemptCount: z.number().int().nonnegative(),
  resultCode: z.string().optional(),
  evidenceKind: z.enum(["diagnostic", "check_passed"]).optional(),
  /** D 阶段：集成相关工单绑定信息；旧 Host 不返回。 */
  planId: z.string().optional(),
  planVersion: z.number().int().positive().optional(),
  candidateId: z.string().optional(),
  executionKey: z.string().optional(),
  gateConfigVersion: z.string().optional(),
  createdAt: z.number(),
  startedAt: z.number().optional(),
  finishedAt: z.number().optional(),
  steps: z.array(coordinationWorkOrderStepPublicSchema),
});
export type CoordinationWorkOrderPublic = z.infer<typeof coordinationWorkOrderPublicSchema>;

/** C 阶段执行能力与门禁状态投影（圆桌快照 execution 字段）。 */
export const coordinationExecutionStatusSchema = z.strictObject({
  available: z.boolean(),
  isolationKind: z.string().optional(),
  degradationReasons: z.array(
    z.enum([
      "isolation_unavailable",
      "no_leader_workspace",
      "check_config_missing",
      "check_config_invalid",
      "check_config_pending",
    ]),
  ),
  leaderWorkspaceAvailable: z.boolean(),
  checkConfig: z.strictObject({
    configured: z.boolean(),
    valid: z.boolean(),
    currentVersion: z.string().optional(),
    approvedVersion: z.string().optional(),
    approved: z.boolean(),
    pendingApproval: z.boolean(),
  }),
});
export type CoordinationExecutionStatus = z.infer<typeof coordinationExecutionStatusSchema>;

/** 工单 cwd 必须是受管副本内的安全相对路径：拒绝绝对路径、盘符、`..` 越级与 NUL 字符。 */
function isSafeRelativeWorkOrderCwd(value: string): boolean {
  if (value.length === 0 || value.includes("\0")) return false;
  if (value.startsWith("/") || value.startsWith("\\")) return false;
  if (/^[a-zA-Z]:/.test(value)) return false;
  return !value.split(/[\\/]/).includes("..");
}

/** C 阶段：请求受控工单（command 自由命令 / check 正式检查），每次经隔离端口执行。 */
export const coordRequestWorkOrderInputSchema = z
  .strictObject({
    rationale: z.string().trim().min(1).max(500),
    kind: coordinationWorkOrderKindSchema,
    title: z.string().trim().min(1).max(200),
    /** 自由命令 argv：数组形式不经 shell，每项禁止 NUL 字符。 */
    argv: z
      .array(
        z
          .string()
          .min(1)
          .max(2000)
          .refine((item) => !item.includes("\0"), "argv 参数不能包含 NUL 字符"),
      )
      .min(1)
      .max(50)
      .optional(),
    /** 相对受管副本根的 cwd；schema 先拒绝明显越界，Host 仍做权威的副本内解析校验。 */
    cwd: z
      .string()
      .min(1)
      .max(4096)
      .refine(isSafeRelativeWorkOrderCwd, "cwd 必须是受管副本内的相对路径")
      .optional(),
    /** 正式检查编号：只能是已批准检查配置中的 checkId，不接受路径或 argv。 */
    checkId: z
      .string()
      .min(1)
      .max(64)
      .regex(/^[a-zA-Z0-9_-]+$/, "checkId 格式非法")
      .optional(),
    timeoutMs: z.number().int().min(1000).max(7_200_000).optional(),
    idempotencyKey: z.string().trim().min(1).max(200).optional(),
  })
  .superRefine((value, ctx) => {
    if (value.kind === "merge" || value.kind === "land") {
      // merge/land 工单只由 Host 集成引擎按固定 argv 生成，模型没有请求入口。
      ctx.addIssue({
        code: "custom",
        path: ["kind"],
        message: "merge/land 工单由 Host 生成，不接受模型请求",
      });
      return;
    }
    if (value.kind === "command") {
      // 自由命令必须给出 argv，且不能混入正式检查的 checkId。
      if (value.argv === undefined) {
        ctx.addIssue({ code: "custom", path: ["argv"], message: "command 工单必须提供 argv" });
      }
      if (value.checkId !== undefined) {
        ctx.addIssue({ code: "custom", path: ["checkId"], message: "command 工单不接受 checkId" });
      }
      return;
    }
    // 正式检查只引用已批准配置中的 checkId，模型不能自带 argv 替换门禁定义。
    if (value.checkId === undefined) {
      ctx.addIssue({ code: "custom", path: ["checkId"], message: "check 工单必须提供 checkId" });
    }
    if (value.argv !== undefined) {
      ctx.addIssue({ code: "custom", path: ["argv"], message: "check 工单不接受 argv" });
    }
  });
export type CoordRequestWorkOrderInput = z.infer<typeof coordRequestWorkOrderInputSchema>;

export const coordRequestWorkOrderResultSchema = z.strictObject({
  workOrderId: z.string(),
  status: coordinationWorkOrderStatusSchema,
  kind: coordinationWorkOrderKindSchema,
  steps: z.array(
    z.strictObject({
      index: z.number().int().nonnegative(),
      label: z.string(),
      status: coordinationWorkOrderStepStatusSchema,
    }),
  ),
  waitingReason: z.string().optional(),
  resultCode: z.string().optional(),
});
export type CoordRequestWorkOrderOutput = z.infer<typeof coordRequestWorkOrderResultSchema>;

/** C 阶段：查看本组最近工单与步骤证据（不返回完整 stdout）。 */
export const coordGetWorkOrderInputSchema = z.strictObject({
  workOrderId: z.string().trim().min(1).max(200).optional(),
});
export type CoordGetWorkOrderInput = z.infer<typeof coordGetWorkOrderInputSchema>;

export const coordGetWorkOrderResultSchema = z.strictObject({
  workOrders: z.array(coordinationWorkOrderPublicSchema),
});
export type CoordGetWorkOrderOutput = z.infer<typeof coordGetWorkOrderResultSchema>;

export * from "./integration-schemas.js";

// ── D 阶段：组长命令经 Host 隔离端口执行（G1/G4） ──
/** CLI 按会话 shell 选择构造好 argv；Host 解析受管副本内 cwd 并走隔离端口，一律前台。 */
export const coordBridgeRunLeaderCommandInputSchema = z.strictObject({
  argv: z
    .array(
      z
        .string()
        .min(1)
        .max(4000)
        .refine((item) => !item.includes("\0"), "argv 参数不能包含 NUL 字符"),
    )
    .min(1)
    .max(50),
  /** 相对受管副本根的 cwd；缺省 "."；Host 仍做副本内解析与 realpath 校验。 */
  cwd: z
    .string()
    .min(1)
    .max(4096)
    .refine(isSafeRelativeWorkOrderCwd, "cwd 必须是受管副本内的相对路径")
    .optional(),
  timeoutMs: z.number().int().min(1000).max(3_600_000),
});
export type CoordBridgeRunLeaderCommandInput = z.infer<
  typeof coordBridgeRunLeaderCommandInputSchema
>;

export const coordBridgeRunLeaderCommandResultSchema = z.strictObject({
  status: z.enum(["exited", "timed_out", "cancelled", "spawn_failed"]),
  exitCode: z.number().int().nullable(),
  signal: z.string().nullable().optional(),
  stdout: z.string(),
  stderr: z.string(),
  processTreeExited: z.boolean(),
  startedAt: z.number(),
  finishedAt: z.number(),
});
export type CoordBridgeRunLeaderCommandOutput = z.infer<
  typeof coordBridgeRunLeaderCommandResultSchema
>;

// ── 内部桥 action（5 个：resolve / inbox drain / inbox restore / delegation check / run leader command） ──
export const coordBridgeResolveInputSchema = z.strictObject({});
export const coordBridgeResolveResultSchema = z.strictObject({
  enabled: z.boolean(),
  isLeader: z.boolean(),
  groupId: z.string().optional(),
  allowedRoots: z.array(z.string()).optional(),
  /** advisory 组：CLI 隐藏/拒绝派发类工具，仅保留只读、回执与升级人类。 */
  advisoryOnly: z.boolean().optional(),
  /** B 阶段 Host 能力：true 时 CLI 对统筹来源输入执行队列/准入复核。 */
  delegationGuard: z.boolean().optional(),
  paused: z.boolean().optional(),
  /** C 阶段执行能力：仅组长且执行可用时下发受管副本路径；旧 Host 不返回时按不可用处理。 */
  execution: z
    .strictObject({
      available: z.boolean(),
      isolationKind: z.string().optional(),
      leaderWorkspacePath: z.string().optional(),
      checkConfigReady: z.boolean().optional(),
      workOrderAvailable: z.boolean().optional(),
      /** D 阶段握手：Host 支持组长命令经隔离端口执行；旧 Host 缺字段按 false（CLI 拒绝 Bash）。 */
      leaderCommandViaHost: z.boolean().optional(),
    })
    .optional(),
  /** C 阶段成员委派轮写入边界：隔离可用为 isolated，否则 read_only；非成员不下发。 */
  memberExecution: z.enum(["read_only", "isolated"]).optional(),
});
export type CoordBridgeResolveOutput = z.infer<typeof coordBridgeResolveResultSchema>;

/** B 阶段委派复核桥：CLI 在准入与队列提升前向 Host 核对委派是否仍有效。 */
export const coordBridgeDelegationCheckInputSchema = z.strictObject({
  sessionId: z.string().min(1).max(4096),
  commandId: z.string().min(1).max(4096),
});
export const coordBridgeDelegationCheckResultSchema = z.strictObject({
  allowed: z.boolean(),
  reasonCode: z.string().optional(),
  message: z.string().optional(),
  delegationId: z.string().optional(),
});
export type CoordBridgeDelegationCheckInput = z.infer<typeof coordBridgeDelegationCheckInputSchema>;
export type CoordBridgeDelegationCheckOutput = z.infer<
  typeof coordBridgeDelegationCheckResultSchema
>;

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

// ── C 阶段端口类型（Host 装配注入的内部边界；不走 RPC，不经 zod 序列化） ──

/** 隔离端口能力探测结果；不可用时给出稳定 reason（如 Windows 的 no_platform_isolation）。 */
export interface CoordinationIsolationProbe {
  available: boolean;
  kind?: string;
  reason?: string;
}

/** 隔离执行输入：argv 数组不经 shell；只允许在 allowedRoots 内读写，denyNetwork 为禁网标志。 */
export interface CoordinationIsolationRunInput {
  argv: string[];
  cwd: string;
  env?: Record<string, string>;
  allowedRoots: string[];
  denyNetwork: boolean;
  timeoutMs: number;
  signal?: AbortSignal;
}

/** 隔离执行结果：端口在 resolve 前必须确认整棵进程树已结束（processTreeExited）。 */
export interface CoordinationIsolationRunResult {
  status: "exited" | "timed_out" | "cancelled" | "spawn_failed";
  exitCode: number | null;
  signal?: string | null;
  stdout: string;
  stderr: string;
  processTreeExited: boolean;
  startedAt: number;
  finishedAt: number;
  /** D 阶段：端口在 run 开始时生成；processTreeExited=false 时 Host 落库用于 reconcile。 */
  runToken?: string;
}

/** D 阶段：进程树再对账结果；无法确认时为 unknown，由 Host 按既有取消/TTL 语义收口。 */
export type CoordinationIsolationReconcileResult = "exited" | "still_running" | "unknown";

/** 隔离执行端口：probe 探测当前平台能力，run 在隔离边界内执行单条 argv。 */
export interface CoordinationExecutionIsolationPort {
  probe(): Promise<CoordinationIsolationProbe>;
  run(input: CoordinationIsolationRunInput): Promise<CoordinationIsolationRunResult>;
  /** D 阶段可选：按 runToken 复查未确认退出的进程树；端口无法复查时省略。 */
  reconcile?(input: { runToken: string }): Promise<CoordinationIsolationReconcileResult>;
}

/** 资源准入申请输入：pool 为资源池名（默认 heavy），ownerToken 为执行器实例标识。 */
export interface CoordinationResourceAcquireInput {
  pool: string;
  ownerToken: string;
  workOrderId: string;
  groupId: string;
  timeoutMs: number;
}

/**
 * 资源准入申请结果：granted 时 slot 为租约槽位键（即 coord_resources.resource_key，形如 `<pool>:<slotIndex>`），
 * fencingToken 每次获取递增；rejected 时 reason 固定为 budget_exhausted 或 rejected。
 */
export type CoordinationResourceAcquireResult =
  | { granted: true; slot: string; fencingToken: number }
  | { granted: false; reason: "budget_exhausted" | "rejected"; retryable: boolean };

/** 资源池探测结果：pools 为池名到容量的映射（与策略 resourcePools 对齐）。 */
export interface CoordinationResourceProbeResult {
  available: boolean;
  pools: Record<string, number>;
}

/** 租约操作引用：slot + fencingToken 必须与当前租约一致，旧租约不能释放/续租新租约。 */
export interface CoordinationResourceLeaseRef {
  slot: string;
  fencingToken: number;
}

/** 资源准入端口：coord_resources 槽位的唯一写入边界；默认本地实现，可注入外部 lane 管理器。 */
export interface CoordinationResourceAdmissionPort {
  /** 传入 groupId 时按该组策略容量返回；不传时返回默认池容量（仅作默认展示）。 */
  probe(input?: { groupId?: string }): Promise<CoordinationResourceProbeResult>;
  acquire(input: CoordinationResourceAcquireInput): Promise<CoordinationResourceAcquireResult>;
  /** 按 slot + fencingToken 条件释放槽位；fencing 不匹配时静默不生效。 */
  release(input: CoordinationResourceLeaseRef): Promise<void>;
  /** 按 slot + fencingToken 条件更新心跳；fencing 不匹配时静默不生效。 */
  heartbeat(input: CoordinationResourceLeaseRef): Promise<void>;
}
