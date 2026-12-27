import { z } from "zod";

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
});
export type CoordinationMemberPublic = z.infer<typeof coordinationMemberPublicSchema>;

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
