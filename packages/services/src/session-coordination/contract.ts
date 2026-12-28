import { z } from "zod";
import { ServiceChannels } from "@zcode/shared";
import { createServiceDescriptor } from "#src/descriptors.js";
import {
  coordinationDelegationPublicSchema,
  coordinationGroupPublicSchema,
  coordinationLeaderStateSchema,
  coordinationMemberPublicSchema,
  coordinationRejectedMemberSchema,
  type CoordinationDelegationPublic,
  type CoordinationGroupPublic,
  type CoordinationLeaderState,
  type CoordinationMemberPublic,
  type CoordinationRejectedMember,
  type CoordinationRequestPublic,
} from "./public-schemas.js";
import type { ISessionCoordinationControlService } from "./human-control-contracts.js";
import type { ISessionCoordinationRoundtableCCommands } from "./execution-contracts.js";
import type { ISessionCoordinationIntegrationCommands } from "./human-integration-contracts.js";
import type { ISessionCoordinationQueryService } from "./roundtable-query.js";

export {
  coordinationDelegationPublicSchema,
  coordinationGroupModeSchema,
  coordinationGroupPublicSchema,
  coordinationGroupStatusSchema,
  coordinationLeaderStateSchema,
  coordinationMemberPublicSchema,
  coordinationRejectedMemberSchema,
  coordinationRequestPublicSchema,
  type CoordinationDelegationPublic,
  type CoordinationGroupMode,
  type CoordinationGroupPublic,
  type CoordinationGroupStatus,
  type CoordinationLeaderState,
  type CoordinationMemberPublic,
  type CoordinationRejectedMember,
  type CoordinationRequestPublic,
} from "./public-schemas.js";
export {
  coordinationCapabilitiesSchema,
  coordinationLeaderSnapshotSchema,
  coordinationOperationPublicSchema,
  coordinationPendingInteractionSchema,
  coordinationRoundtableSnapshotSchema,
  coordinationWorktreeChangesSchema,
  coordinationWorktreeFileSchema,
  getCapabilitiesInputSchema,
  getGroupFileChangesInputSchema,
  getGroupFileChangesResultSchema,
  getOperationInputSchema,
  getOverviewInputSchema,
  getRoundtableSnapshotInputSchema,
  listInboxInputSchema,
  listMembersInputSchema,
  listRequestsInputSchema,
  type CoordinationCapabilities,
  type CoordinationGroupOverview,
  type CoordinationLeaderSnapshot,
  type CoordinationOperationPublic,
  type CoordinationPendingInteraction,
  type CoordinationRoundtableSnapshot,
  type CoordinationWorktreeChanges,
  type ISessionCoordinationQueryService,
} from "./roundtable-query.js";
export {
  approveCheckConfigInputSchema,
  cancelWorkOrderInputSchema,
  coordinationCheckConfigStatusSchema,
  getCheckConfigStatusInputSchema,
  listWorkOrdersInputSchema,
  type CoordinationCheckConfigStatus,
  type ISessionCoordinationRoundtableCCommands,
} from "./execution-contracts.js";
export {
  coordinationRecipeParamSchemaSchema,
  coordinationRecipeParamValidatorRegistry,
  coordinationUpsertRecipeInputSchema,
  validateCoordinationRecipeParams,
  type CoordinationRecipeParamSchema,
  type CoordinationRecipeParamValidatorName,
  type CoordinationUpsertRecipeInput,
  type CoordinationUpsertRecipeParsed,
} from "./recipe-contract.js";
export {
  authorizeLandingInputSchema,
  cancelIntegrationInputSchema,
  coordinationIntegrationResultSchema,
  coordinationIntegrationStatusResultSchema,
  getIntegrationStatusInputSchema,
  revokeLandingAuthorizationInputSchema,
  submitIntegrationDecisionInputSchema,
  type CoordinationIntegrationResult,
  type CoordinationIntegrationStatusResult,
  type ISessionCoordinationIntegrationCommands,
} from "./human-integration-contracts.js";

const rationaleSchema = z.string().trim().max(500).optional();

export const createGroupInputSchema = z.strictObject({
  title: z.string().trim().min(1).max(200),
  workspaceKey: z.string().trim().min(1).max(4096),
  workspacePath: z.string().trim().min(1).max(4096),
  workspaceIdentity: z.string().trim().min(1).max(4096).optional(),
  leaderSessionId: z.string().trim().min(1).max(4096).optional(),
  /** 稳定操作编号：同编号同参数重试返回原结果，不重复建组/建人。 */
  operationId: z.string().trim().min(1).max(200).optional(),
  /** 用户交代的目标（「说说你想完成什么」）；至少与 memberSessionIds 二选一。 */
  goal: z.string().trim().max(4000).optional(),
  /** 建桌时同时加入的已有会话；逐项校验，不可加入项在 rejectedMembers 返回原因。 */
  memberSessionIds: z.array(z.string().trim().min(1).max(4096)).max(50).optional(),
  modelSelection: z.unknown().optional(),
  mode: z.string().optional(),
  policy: z.unknown().optional(),
  rationale: rationaleSchema,
});

export const coordinationCreateGroupResultSchema = z.strictObject({
  group: coordinationGroupPublicSchema,
  leaderSessionId: z.string(),
  leaderState: coordinationLeaderStateSchema,
  members: z.array(coordinationMemberPublicSchema),
  rejectedMembers: z.array(coordinationRejectedMemberSchema),
  operationId: z.string().optional(),
});
export type CoordinationCreateGroupResult = z.infer<typeof coordinationCreateGroupResultSchema>;

export const addMembersInputSchema = z.strictObject({
  groupId: z.string().min(1),
  sessionIds: z.array(z.string().trim().min(1).max(4096)).min(1).max(50),
  operationId: z.string().trim().min(1).max(200).optional(),
  rationale: rationaleSchema,
});
export const addMembersResultSchema = z.strictObject({
  added: z.array(coordinationMemberPublicSchema),
  rejectedMembers: z.array(coordinationRejectedMemberSchema),
});
export type AddMembersResult = z.infer<typeof addMembersResultSchema>;

export const retryLeaderInitInputSchema = z.strictObject({
  groupId: z.string().min(1),
  rationale: rationaleSchema,
});

export const endGroupInputSchema = z.strictObject({
  groupId: z.string().min(1),
  operationId: z.string().trim().min(1).max(200).optional(),
  rationale: rationaleSchema,
});

export const updateGroupInputSchema = z.strictObject({
  groupId: z.string().min(1),
  title: z.string().trim().min(1).max(200).optional(),
  policy: z.unknown().optional(),
  enabled: z.boolean().optional(),
  rationale: rationaleSchema,
});

export const reassignLeaderInputSchema = z.strictObject({
  groupId: z.string().min(1),
  leaderSessionId: z.string().trim().min(1).max(4096).optional(),
  modelSelection: z.unknown().optional(),
  mode: z.string().optional(),
  rationale: rationaleSchema,
});

export const deleteGroupInputSchema = z.strictObject({
  groupId: z.string().min(1),
  rationale: rationaleSchema,
});

export const upsertMemberInputSchema = z.strictObject({
  groupId: z.string().min(1),
  sessionId: z.string().min(1),
  batchLabel: z.string().max(100).optional(),
  branchName: z.string().max(200).nullable().optional(),
  worktreePath: z.string().max(1_000).nullable().optional(),
  ownedPaths: z.array(z.string().max(500)).max(100).nullable().optional(),
  notifyOnComplete: z.boolean().optional(),
  enabled: z.boolean().optional(),
  rationale: rationaleSchema,
});

export const removeMemberInputSchema = z.strictObject({
  groupId: z.string().min(1),
  sessionId: z.string().min(1),
  rationale: rationaleSchema,
});

export const closeHumanRequestInputSchema = z.strictObject({
  requestId: z.string().min(1),
  rationale: z.string().trim().max(500).optional(),
});

export {
  coordinationStopWorkResultSchema,
  pauseGroupInputSchema,
  releaseMemberInputSchema,
  resumeGroupInputSchema,
  stopGroupWorkInputSchema,
  takeoverMemberInputSchema,
  type CoordinationStopWorkResult,
} from "./human-control-contracts.js";

/**
 * 写/管理面（基础 10 个方法 + 继承的 5 个 B 阶段管理方法 + 4 个 C 阶段执行/门禁管理方法 + 5 个 D 阶段集成管理方法）：
 * 建桌、成员、组长初始化、结束、暂停/恢复、接管/交还、停止工作、门禁/工单/授权落地；只读投影见 ISessionCoordinationQueryService。
 * 分阶段方法拆到独立接口文件，控制本契约文件公开方法数量。
 */
export interface ISessionCoordinationCommandService
  extends
    ISessionCoordinationControlService,
    ISessionCoordinationRoundtableCCommands,
    ISessionCoordinationIntegrationCommands {
  createGroup(
    input: z.infer<typeof createGroupInputSchema>,
  ): Promise<CoordinationCreateGroupResult>;
  addMembers(input: z.infer<typeof addMembersInputSchema>): Promise<AddMembersResult>;
  retryLeaderInit(
    input: z.infer<typeof retryLeaderInitInputSchema>,
  ): Promise<{ group: CoordinationGroupPublic; leaderState: CoordinationLeaderState }>;
  endGroup(input: z.infer<typeof endGroupInputSchema>): Promise<{ group: CoordinationGroupPublic }>;
  updateGroup(
    input: z.infer<typeof updateGroupInputSchema>,
  ): Promise<{ group: CoordinationGroupPublic }>;
  reassignLeader(
    input: z.infer<typeof reassignLeaderInputSchema>,
  ): Promise<{ group: CoordinationGroupPublic; leaderSessionId: string }>;
  deleteGroup(input: z.infer<typeof deleteGroupInputSchema>): Promise<{ deleted: boolean }>;
  upsertMember(
    input: z.infer<typeof upsertMemberInputSchema>,
  ): Promise<{ member: CoordinationMemberPublic }>;
  removeMember(input: z.infer<typeof removeMemberInputSchema>): Promise<{ removed: boolean }>;
  closeHumanRequest(
    input: z.infer<typeof closeHumanRequestInputSchema>,
  ): Promise<{ request: CoordinationRequestPublic }>;
}

/** 人类管理面总契约：写/管理面 + 只读投影面；UI 与模型工具都只经此入口。 */
export type ISessionCoordinationService = ISessionCoordinationCommandService &
  ISessionCoordinationQueryService;

export const ISessionCoordinationService = createServiceDescriptor<ISessionCoordinationService>(
  ServiceChannels.SessionCoordination,
);
