import { z } from "zod";
import {
  coordinationDelegationKindSchema,
  coordinationDelegationRequirementSchema,
  coordinationDelegationStatusSchema,
} from "@zcode/shared";

export const coordinationGroupStatusSchema = z.enum(["active", "ended"]);
export type CoordinationGroupStatus = z.infer<typeof coordinationGroupStatusSchema>;

/** advisory = A 阶段仅提供建议（禁止自动向成员派发文本）；delegated 留给后续授权委派阶段与既有 P1 测试显式声明。 */
export const coordinationGroupModeSchema = z.enum(["advisory", "delegated"]);
export type CoordinationGroupMode = z.infer<typeof coordinationGroupModeSchema>;

export const coordinationLeaderStateSchema = z.enum(["not_ready", "ready"]);
export type CoordinationLeaderState = z.infer<typeof coordinationLeaderStateSchema>;

export const coordinationRejectedMemberSchema = z.strictObject({
  sessionId: z.string(),
  code: z.enum([
    "not_found",
    "archived",
    "deleted",
    "no_first_turn",
    "not_root_session",
    "automation",
    "workspace_mismatch",
    "already_in_group",
    "is_leader",
  ]),
  reason: z.string(),
});
export type CoordinationRejectedMember = z.infer<typeof coordinationRejectedMemberSchema>;

export const coordinationGroupPublicSchema = z.strictObject({
  groupId: z.string(),
  title: z.string(),
  workspaceKey: z.string(),
  workspacePath: z.string(),
  workspaceIdentity: z.string().optional(),
  enabled: z.boolean(),
  status: coordinationGroupStatusSchema,
  mode: coordinationGroupModeSchema,
  leaderState: coordinationLeaderStateSchema,
  goal: z.string().optional(),
  leaderSessionId: z.string().nullable(),
  policy: z.record(z.string(), z.unknown()),
  /** B 阶段暂停调度态：暂停期间禁止新派发与依赖推进。 */
  paused: z.boolean(),
  pausedAt: z.number().optional(),
  /** 组授权版本：换统筹/停用/收紧权限/结束时递增，旧委派随之失效。 */
  authVersion: z.number().int().positive(),
  createdAt: z.number(),
  updatedAt: z.number(),
});
export type CoordinationGroupPublic = z.infer<typeof coordinationGroupPublicSchema>;

export const coordinationMemberPublicSchema = z.strictObject({
  groupId: z.string(),
  sessionId: z.string(),
  batchLabel: z.string().optional(),
  branchName: z.string().optional(),
  worktreePath: z.string().optional(),
  ownedPaths: z.array(z.string()),
  notifyOnComplete: z.boolean(),
  enabled: z.boolean(),
  lastPhase: z.string().optional(),
  lastOutcome: z.string().optional(),
  lastSeenAt: z.number().optional(),
  pendingPermissionCount: z.number().int().nonnegative().optional(),
  pendingUserInputCount: z.number().int().nonnegative().optional(),
  /** B 阶段：成员来源（人类登记 / 统筹新建）。 */
  origin: z.enum(["human", "leader"]),
  /** B 阶段：预留（会话已请求创建、首轮索引尚未可见）或已登记。 */
  state: z.enum(["reserved", "active"]),
  /** B 阶段：控制态（统筹自动 / 接管中 / 人类负责）。 */
  controlMode: z.enum(["auto", "taking_over", "human"]),
  takenOverAt: z.number().optional(),
  disabledBy: z.enum(["human", "leader"]).optional(),
});
export type CoordinationMemberPublic = z.infer<typeof coordinationMemberPublicSchema>;

/** B 阶段委派公开投影：字段与共享协议 delegationViewSchema 对齐。 */
export const coordinationDelegationPublicSchema = z.strictObject({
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
export type CoordinationDelegationPublic = z.infer<typeof coordinationDelegationPublicSchema>;

export const coordinationRequestPublicSchema = z.strictObject({
  requestId: z.string(),
  groupId: z.string(),
  target: z.enum(["leader", "human"]),
  kind: z.string(),
  category: z.string().optional(),
  severity: z.enum(["info", "warn", "critical"]),
  sessionId: z.string().optional(),
  title: z.string(),
  payload: z.unknown(),
  status: z.string(),
  resolutionKind: z.string().optional(),
  resolutionNote: z.string().optional(),
  deferExpiresAt: z.number().optional(),
  deliveryStatus: z.string(),
  firstDispatchedAt: z.number().optional(),
  dispatchedAt: z.number().optional(),
  reminderCount: z.number().int().nonnegative(),
  createdAt: z.number(),
  updatedAt: z.number(),
});
export type CoordinationRequestPublic = z.infer<typeof coordinationRequestPublicSchema>;
