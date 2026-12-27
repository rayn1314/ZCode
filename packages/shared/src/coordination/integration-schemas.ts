import { z } from "zod";
import { rationaleSchema } from "./rationale-schema.js";

// ── D 阶段：集成计划、候选与落地 ──

export const coordinationIntegrationPlanStatusSchema = z.enum([
  "collecting",
  "merging",
  "merge_conflict",
  "verifying",
  "verified",
  "rework_pending",
  "pending_landing",
  "landing",
  "landed",
  "landed_recheck_failed",
  "blocked",
  "stale",
  "cancelled",
]);
export type CoordinationIntegrationPlanStatus = z.infer<
  typeof coordinationIntegrationPlanStatusSchema
>;

export const coordinationCandidateStatusSchema = z.enum([
  "building",
  "merge_conflict",
  "ready",
  "verifying",
  "verified",
  "failed",
  "needs_review",
  "superseded",
  "invalidated",
]);
export type CoordinationCandidateStatus = z.infer<typeof coordinationCandidateStatusSchema>;

export const coordinationLandingStatusSchema = z.enum([
  "pending_authorization",
  "pending_landing",
  "landing",
  "landed",
  "landed_recheck_failed",
  "blocked",
  "needs_review",
  "cancelled",
]);
export type CoordinationLandingStatus = z.infer<typeof coordinationLandingStatusSchema>;

export const coordinationIntegrationFailureKindSchema = z.enum([
  "code",
  "environment",
  "baseline_changed",
  "gate_changed",
  "conflict",
  "unknown",
]);
export type CoordinationIntegrationFailureKind = z.infer<
  typeof coordinationIntegrationFailureKindSchema
>;

/** 领域原因码：界面按它映射文案；未知值回退通用文案，不暴露内部 code。 */
export const coordinationIntegrationReasonSchema = z.enum([
  "inputs_incomplete",
  "commit_missing",
  "merge_conflict",
  "merge_failed",
  "base_changed",
  "input_changed",
  "gate_missing",
  "gate_pending",
  "gate_changed",
  "check_failed",
  "check_parser_unsupported",
  "resource_waiting",
  "rework_limit_reached",
  "authorization_missing",
  "authorization_stale",
  "dirty_worktree",
  "untracked_conflict",
  "ignored_conflict",
  "non_fast_forward",
  "target_busy",
  "not_git",
  "target_branch_missing",
  "isolation_unavailable",
  "executor_lost",
  "outcome_unknown",
  "draft_recheck_failed",
]);
export type CoordinationIntegrationReason = z.infer<typeof coordinationIntegrationReasonSchema>;

export const coordinationIntegrationInputPublicSchema = z.strictObject({
  inputId: z.string(),
  order: z.number().int().positive(),
  sessionId: z.string(),
  delegationId: z.string().optional(),
  commit: z.string(),
  branchName: z.string().optional(),
  status: z.enum(["pending", "merged", "conflict", "rework_required", "skipped"]),
  mergedCommit: z.string().optional(),
  createdAt: z.number(),
  updatedAt: z.number(),
});
export type CoordinationIntegrationInputPublic = z.infer<
  typeof coordinationIntegrationInputPublicSchema
>;

export const coordinationCandidatePublicSchema = z.strictObject({
  candidateId: z.string(),
  planId: z.string(),
  planVersion: z.number().int().positive(),
  status: coordinationCandidateStatusSchema,
  baseCommit: z.string(),
  candidateCommit: z.string().optional(),
  gateConfigVersion: z.string().optional(),
  executionKey: z.string().optional(),
  inputCommits: z.array(z.string()),
  conflictPaths: z.array(z.string()),
  failureKind: coordinationIntegrationFailureKindSchema.optional(),
  reworkDelegationId: z.string().optional(),
  reworkAttempt: z.number().int().nonnegative().optional(),
  createdAt: z.number(),
  updatedAt: z.number(),
});
export type CoordinationCandidatePublic = z.infer<typeof coordinationCandidatePublicSchema>;

export const coordinationLandingAuthorizationSchema = z.strictObject({
  targetBranch: z.string(),
  expectedBaseCommit: z.string(),
  planVersion: z.number().int().positive(),
  authVersion: z.number().int().positive(),
  authorizedBy: z.literal("human"),
  authorizedAt: z.number(),
});
export type CoordinationLandingAuthorization = z.infer<
  typeof coordinationLandingAuthorizationSchema
>;

export const coordinationLandingPublicSchema = z.strictObject({
  landingId: z.string(),
  planId: z.string(),
  candidateId: z.string(),
  planVersion: z.number().int().positive(),
  status: coordinationLandingStatusSchema,
  targetBranch: z.string(),
  beforeCommit: z.string().optional(),
  afterCommit: z.string().optional(),
  authorization: coordinationLandingAuthorizationSchema.optional(),
  blockedReason: coordinationIntegrationReasonSchema.optional(),
  resultCode: z.string().optional(),
  attempts: z.number().int().nonnegative(),
  startedAt: z.number().optional(),
  finishedAt: z.number().optional(),
  updatedAt: z.number(),
});
export type CoordinationLandingPublic = z.infer<typeof coordinationLandingPublicSchema>;

export const coordinationIntegrationPublicSchema = z.strictObject({
  planId: z.string(),
  groupId: z.string(),
  version: z.number().int().positive(),
  status: coordinationIntegrationPlanStatusSchema,
  failureKind: coordinationIntegrationFailureKindSchema.optional(),
  reason: coordinationIntegrationReasonSchema.optional(),
  inputs: z.array(coordinationIntegrationInputPublicSchema),
  candidate: coordinationCandidatePublicSchema.optional(),
  landing: coordinationLandingPublicSchema.optional(),
  reworkDelegationId: z.string().optional(),
  createdAt: z.number(),
  updatedAt: z.number(),
});
export type CoordinationIntegrationPublic = z.infer<typeof coordinationIntegrationPublicSchema>;

/** D 阶段：读取当前集成计划、候选与落地状态（只读）。 */
export const coordGetIntegrationInputSchema = z.strictObject({
  planId: z.string().min(1).max(200).optional(),
});
export const coordGetIntegrationResultSchema = z.strictObject({
  integration: coordinationIntegrationPublicSchema.optional(),
});
export type CoordGetIntegrationInput = z.infer<typeof coordGetIntegrationInputSchema>;
export type CoordGetIntegrationOutput = z.infer<typeof coordGetIntegrationResultSchema>;

/** D 阶段：统筹处理机械冲突后通知 Host 复核冲突现场（不提交 argv / 路径）。 */
export const coordResolveIntegrationConflictInputSchema = z.strictObject({
  rationale: rationaleSchema,
  planId: z.string().min(1).max(200),
  resolution: z.enum(["resolved", "needs_human"]),
  note: z.string().trim().max(1000).optional(),
});
export const coordResolveIntegrationConflictResultSchema = z.strictObject({
  integration: coordinationIntegrationPublicSchema,
});
export type CoordResolveIntegrationConflictInput = z.infer<
  typeof coordResolveIntegrationConflictInputSchema
>;
export type CoordResolveIntegrationConflictOutput = z.infer<
  typeof coordResolveIntegrationConflictResultSchema
>;
