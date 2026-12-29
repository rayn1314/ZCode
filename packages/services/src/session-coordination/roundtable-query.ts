import { z } from "zod";
import {
  coordinationExecutionStatusSchema,
  coordinationIntegrationPublicSchema,
  coordinationWorkOrderPublicSchema,
  type CoordinationInboxCard,
} from "@zcode/shared";
import {
  coordinationDelegationPublicSchema,
  coordinationGroupPublicSchema,
  coordinationLeaderStateSchema,
  coordinationMemberPublicSchema,
  coordinationRequestPublicSchema,
  type CoordinationGroupPublic,
  type CoordinationMemberPublic,
  type CoordinationRequestPublic,
} from "./public-schemas.js";

/** 圆桌工作台只读投影契约：能力、操作结果、组快照与文件变更；与写/管理面分文件，避免契约过宽。 */

export const getCapabilitiesInputSchema = z.strictObject({});
export const coordinationCapabilitiesSchema = z.strictObject({
  protocolVersion: z.literal(1),
  coordinationEnabled: z.boolean(),
  /** 当前 Host 的后台协调循环是否已启动（standalone-server 或桌面 desktop-local Window Host）。 */
  runtimeAvailable: z.boolean(),
  /** B 阶段恒为 false：新桌默认 delegated，不再强制仅建议。 */
  advisoryOnly: z.boolean(),
  /** B 阶段 Host 能力：支持自主建员、委派、依赖推进与停止。旧 Host 缺省按 false。 */
  delegationAvailable: z.boolean().optional(),
  /** C 阶段能力：隔离执行是否可用（随探针与总开关变化）。 */
  executionAvailable: z.boolean().optional(),
  /** C 阶段能力：工单队列是否可用（与 executionAvailable 同源）。 */
  workOrdersAvailable: z.boolean().optional(),
  /** C 阶段能力：检查配置读取与复核不依赖隔离，恒可用。 */
  checkConfigAvailable: z.boolean().optional(),
  /** C 阶段能力：受管副本能力随执行能力开放。 */
  leaderWorkspaceAvailable: z.boolean().optional(),
  /** D 阶段能力握手：Host 支持集成计划/试合/落地；旧 Host 缺省按 false。 */
  integrationAvailable: z.boolean().optional(),
});
export type CoordinationCapabilities = z.infer<typeof coordinationCapabilitiesSchema>;

export const getOperationInputSchema = z.strictObject({
  operationId: z.string().trim().min(1).max(200),
});
export const coordinationOperationPublicSchema = z.strictObject({
  operationId: z.string(),
  kind: z.string(),
  status: z.enum(["pending", "completed", "failed"]),
  groupId: z.string().optional(),
  result: z.unknown().optional(),
  createdAt: z.number(),
  updatedAt: z.number(),
});
export type CoordinationOperationPublic = z.infer<typeof coordinationOperationPublicSchema>;

export const getRoundtableSnapshotInputSchema = z.strictObject({ groupId: z.string().min(1) });
export const coordinationLeaderSnapshotSchema = z.strictObject({
  sessionId: z.string().nullable(),
  state: coordinationLeaderStateSchema,
  missing: z.boolean(),
  phase: z.string().optional(),
  lastActivityAt: z.number().optional(),
  lastAssistantPreview: z.string().optional(),
});
export type CoordinationLeaderSnapshot = z.infer<typeof coordinationLeaderSnapshotSchema>;

export const coordinationPendingInteractionSchema = z.strictObject({
  sessionId: z.string(),
  permissionCount: z.number().int().nonnegative(),
  userInputCount: z.number().int().nonnegative(),
  interactionId: z.string().optional(),
  kind: z.enum(["permission", "userInput"]).optional(),
  toolName: z.string().optional(),
  phase: z.string().optional(),
  lastOutcome: z.string().optional(),
  lastActivityAt: z.number().optional(),
  lastAssistantPreview: z.string().optional(),
  pendingReason: z.string().optional(),
});
export type CoordinationPendingInteraction = z.infer<typeof coordinationPendingInteractionSchema>;

export const coordinationRoundtableSnapshotSchema = z.strictObject({
  group: coordinationGroupPublicSchema,
  members: z.array(coordinationMemberPublicSchema),
  leader: coordinationLeaderSnapshotSchema,
  humanRequests: z.array(coordinationRequestPublicSchema),
  pendingInteractions: z.array(coordinationPendingInteractionSchema),
  /** B 阶段：本桌全部委派（按 created_at 升序）。 */
  delegations: z.array(coordinationDelegationPublicSchema),
  advisoryOnly: z.boolean(),
  /** C 阶段：执行能力、降级原因与门禁配置状态。 */
  execution: coordinationExecutionStatusSchema,
  /** C 阶段：最近 10 条工单与步骤证据。 */
  workOrders: z.array(coordinationWorkOrderPublicSchema),
  /** D 阶段：最新集成计划及输入、候选与落地记录；无计划时缺省省略。 */
  integration: coordinationIntegrationPublicSchema.optional(),
});
export type CoordinationRoundtableSnapshot = z.infer<typeof coordinationRoundtableSnapshotSchema>;

export const getGroupFileChangesInputSchema = z.strictObject({ groupId: z.string().min(1) });
export const coordinationWorktreeFileSchema = z.strictObject({
  path: z.string(),
  status: z.string(),
  added: z.number().int().nonnegative().optional(),
  removed: z.number().int().nonnegative().optional(),
});
export const coordinationWorktreeChangesSchema = z.strictObject({
  worktreePath: z.string(),
  shared: z.boolean(),
  sessionIds: z.array(z.string()),
  available: z.boolean(),
  unavailableReason: z.enum(["not_git", "read_failed"]).optional(),
  files: z.array(coordinationWorktreeFileSchema),
});
export type CoordinationWorktreeChanges = z.infer<typeof coordinationWorktreeChangesSchema>;
export const getGroupFileChangesResultSchema = z.strictObject({
  worktrees: z.array(coordinationWorktreeChangesSchema),
});

export const listMembersInputSchema = z.strictObject({ groupId: z.string().min(1) });
export const getOverviewInputSchema = z.strictObject({
  groupId: z.string().min(1).optional(),
});
export const listInboxInputSchema = z.strictObject({
  groupId: z.string().min(1),
  cursor: z.string().min(1).max(500).optional(),
  limit: z.number().int().min(1).max(50).optional(),
});
export const listRequestsInputSchema = z.strictObject({
  groupId: z.string().min(1).optional(),
  target: z.enum(["leader", "human"]).optional(),
  status: z.string().max(100).optional(),
  limit: z.number().int().min(1).max(200).optional(),
});

export interface CoordinationGroupOverview extends CoordinationGroupPublic {
  memberCount: number;
  unreadInboxCount: number;
  openLeaderRequestCount: number;
  deferredLeaderRequestCount: number;
  openHumanRequestCount: number;
}

/** 只读投影面（9 个方法）：供 UI 查询圆桌状态，不产生写操作。 */
export interface ISessionCoordinationQueryService {
  getCapabilities(
    input: z.infer<typeof getCapabilitiesInputSchema>,
  ): Promise<CoordinationCapabilities>;
  getOperation(
    input: z.infer<typeof getOperationInputSchema>,
  ): Promise<CoordinationOperationPublic>;
  getRoundtableSnapshot(
    input: z.infer<typeof getRoundtableSnapshotInputSchema>,
  ): Promise<CoordinationRoundtableSnapshot>;
  getGroupFileChanges(
    input: z.infer<typeof getGroupFileChangesInputSchema>,
  ): Promise<{ worktrees: CoordinationWorktreeChanges[] }>;
  listGroups(): Promise<{ groups: CoordinationGroupPublic[] }>;
  listMembers(
    input: z.infer<typeof listMembersInputSchema>,
  ): Promise<{ members: CoordinationMemberPublic[] }>;
  getOverview(
    input: z.infer<typeof getOverviewInputSchema>,
  ): Promise<{ groups: CoordinationGroupOverview[] }>;
  listInbox(
    input: z.infer<typeof listInboxInputSchema>,
  ): Promise<{ cards: CoordinationInboxCard[]; nextCursor?: string }>;
  listRequests(
    input: z.infer<typeof listRequestsInputSchema>,
  ): Promise<{ requests: CoordinationRequestPublic[] }>;
}
