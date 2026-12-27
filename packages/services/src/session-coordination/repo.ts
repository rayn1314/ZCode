import { CoordinationBatchesBase } from "#src/session-coordination/repo/batches.js";

export {
  coordinationFingerprint,
  coordinationSha256Hex,
  parsePendingSummaryJson,
  type AckLeaderItem,
  type AckLeaderResult,
  type CoordinationDecisionInput,
  type CoordinationDeliveryStatus,
  type CoordinationGroupRow,
  type CoordinationInboxRow,
  type CoordinationMemberRow,
  type CoordinationOperationRow,
  type CoordinationRecipeRow,
  type CoordinationRequestRow,
  type CoordinationRequestTarget,
  type CoordinationResourceRow,
  type CoordinationSeverity,
  type CoordinationWorkOrderRow,
  type InsertHumanRequestInput,
  type InsertHumanRequestResult,
  type InsertInboxCardInput,
  type InsertLeaderRequestInput,
  type InsertLeaderRequestResult,
  type PendingSummarySnapshot,
  type PreDeductMemberSendResult,
  type UpsertMemberInput,
} from "#src/session-coordination/repo/entities.js";

/** 统筹域唯一 SQL 写者：按职责继承链组合，公开方法与旧单类完全一致。 */
export class CoordinationRepo extends CoordinationBatchesBase {}
