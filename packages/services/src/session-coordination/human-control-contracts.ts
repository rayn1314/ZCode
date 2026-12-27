import { z } from "zod";
import type {
  CoordinationGroupPublic,
  CoordinationMemberPublic,
} from "#src/session-coordination/public-schemas.js";

const rationaleSchema = z.string().trim().max(500).optional();

// ── B 阶段人类管理面：暂停/恢复调度、接管/交还成员、停止本桌工作 ──
export const pauseGroupInputSchema = z.strictObject({
  groupId: z.string().min(1),
  operationId: z.string().trim().min(1).max(200).optional(),
  rationale: rationaleSchema,
});
export const resumeGroupInputSchema = z.strictObject({
  groupId: z.string().min(1),
  operationId: z.string().trim().min(1).max(200).optional(),
  rationale: rationaleSchema,
});
export const takeoverMemberInputSchema = z.strictObject({
  groupId: z.string().min(1),
  sessionId: z.string().min(1),
  operationId: z.string().trim().min(1).max(200).optional(),
  rationale: rationaleSchema,
});
export const releaseMemberInputSchema = z.strictObject({
  groupId: z.string().min(1),
  sessionId: z.string().min(1),
  operationId: z.string().trim().min(1).max(200).optional(),
  rationale: rationaleSchema,
});
export const stopGroupWorkInputSchema = z.strictObject({
  groupId: z.string().min(1),
  /** 可选限定到某个成员会话；与 delegationId 同时给出时必须属于该会话。 */
  sessionId: z.string().min(1).optional(),
  /** 可选限定到单条委派；缺省停该范围内全部非终态委派。 */
  delegationId: z.string().min(1).optional(),
  operationId: z.string().trim().min(1).max(200).optional(),
  rationale: rationaleSchema,
});
export const coordinationStopWorkResultSchema = z.strictObject({
  results: z.array(
    z.strictObject({
      delegationId: z.string(),
      status: z.string(),
    }),
  ),
});
export type CoordinationStopWorkResult = z.infer<typeof coordinationStopWorkResultSchema>;

/** B 阶段人类管理面方法集（与基础命令面组合成完整写契约，避免单契约方法数超限）。 */
export interface ISessionCoordinationControlService {
  pauseGroup(
    input: z.infer<typeof pauseGroupInputSchema>,
  ): Promise<{ group: CoordinationGroupPublic }>;
  resumeGroup(
    input: z.infer<typeof resumeGroupInputSchema>,
  ): Promise<{ group: CoordinationGroupPublic }>;
  takeoverMember(
    input: z.infer<typeof takeoverMemberInputSchema>,
  ): Promise<{ member: CoordinationMemberPublic }>;
  releaseMember(
    input: z.infer<typeof releaseMemberInputSchema>,
  ): Promise<{ member: CoordinationMemberPublic }>;
  stopGroupWork(
    input: z.infer<typeof stopGroupWorkInputSchema>,
  ): Promise<CoordinationStopWorkResult>;
}
