import { z } from "zod";
import { ServiceChannels } from "@zcode/shared";
import { createServiceDescriptor } from "#src/descriptors.js";
import type { CoordinationInboxCard } from "@zcode/shared";

export const coordinationGroupPublicSchema = z.strictObject({
  groupId: z.string(),
  title: z.string(),
  workspaceKey: z.string(),
  workspacePath: z.string(),
  workspaceIdentity: z.string().optional(),
  enabled: z.boolean(),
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

const rationaleSchema = z.string().trim().max(500).optional();

export const createGroupInputSchema = z.strictObject({
  title: z.string().trim().min(1).max(200),
  workspaceKey: z.string().trim().min(1).max(4096),
  workspacePath: z.string().trim().min(1).max(4096),
  workspaceIdentity: z.string().trim().min(1).max(4096).optional(),
  leaderSessionId: z.string().trim().min(1).max(4096).optional(),
  modelSelection: z.unknown().optional(),
  mode: z.string().optional(),
  policy: z.unknown().optional(),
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

export const closeHumanRequestInputSchema = z.strictObject({
  requestId: z.string().min(1),
  rationale: z.string().trim().max(500).optional(),
});

export interface CoordinationGroupOverview extends CoordinationGroupPublic {
  memberCount: number;
  unreadInboxCount: number;
  openLeaderRequestCount: number;
  deferredLeaderRequestCount: number;
  openHumanRequestCount: number;
}

export interface ISessionCoordinationService {
  createGroup(input: z.infer<typeof createGroupInputSchema>): Promise<{
    group: CoordinationGroupPublic;
    leaderSessionId: string;
    warning?: "coordination_disabled_globally";
  }>;
  listGroups(): Promise<{ groups: CoordinationGroupPublic[] }>;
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
  closeHumanRequest(
    input: z.infer<typeof closeHumanRequestInputSchema>,
  ): Promise<{ request: CoordinationRequestPublic }>;
}

export const ISessionCoordinationService = createServiceDescriptor<ISessionCoordinationService>(
  ServiceChannels.SessionCoordination,
);
