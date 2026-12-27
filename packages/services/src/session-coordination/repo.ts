import { CoordinationExecutionBase } from "#src/session-coordination/repo/execution.js";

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
  type CoordinationMemberControlMode,
  type CoordinationMemberDisabledBy,
  type CoordinationMemberOrigin,
  type CoordinationMemberRow,
  type CoordinationMemberState,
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
export {
  mapDelegation,
  type CoordinationDelegationRow,
  type CreateDelegationInput,
  type DelegationStopState,
  type DelegationStoppedBy,
  type DelegationWithdrawState,
  type NewDelegationInput,
  type ReserveLeaderMemberInput,
  type UpdateDelegationPatch,
} from "#src/session-coordination/repo/delegations.js";
export {
  type AcquireResourceLeaseInput,
  type CoordinationCheckConfigRow,
  type CoordinationLeaderWorkspaceRow,
  type CoordinationLeaderWorkspaceStatus,
  type CoordinationWorkOrderRunRow,
  type EnqueueWorkOrderInput,
  type EnqueueWorkOrderStepInput,
  type ReclaimExpiredLeasesInput,
  type WorkOrderStepCompletion,
} from "#src/session-coordination/execution-contracts.js";
export type { EnqueueWorkOrderResult } from "#src/session-coordination/repo/execution.js";
export type {
  CoordinationCandidateRow,
  CoordinationIntegrationInputRow,
  CoordinationIntegrationPlanRow,
  CoordinationLandingRow,
  CoordinationCandidateStatus,
  CoordinationIntegrationInputStatus,
  CoordinationIntegrationPlanStatus,
  CoordinationLandingStatus,
} from "#src/session-coordination/integration-contracts.js";
export type {
  UpdateCandidatePatch,
  UpdateIntegrationInputPatch,
  UpdateIntegrationPlanPatch,
} from "#src/session-coordination/repo/integration.js";

/** 统筹域唯一 SQL 写者：按职责继承链组合，公开方法与旧单类完全一致。 */
export class CoordinationRepo extends CoordinationExecutionBase {}
