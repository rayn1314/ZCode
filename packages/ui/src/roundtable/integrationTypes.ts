/** D 阶段集成公开投影类型（@zcode/shared 冻结契约），由 contract.ts / index.ts 统一转出。 */
import type {
  CoordinationCandidatePublic as SharedCoordinationCandidatePublic,
  CoordinationCandidateStatus as SharedCoordinationCandidateStatus,
  CoordinationIntegrationInputPublic as SharedCoordinationIntegrationInputPublic,
  CoordinationIntegrationPlanStatus as SharedCoordinationIntegrationPlanStatus,
  CoordinationIntegrationPublic as SharedCoordinationIntegrationPublic,
  CoordinationIntegrationReason as SharedCoordinationIntegrationReason,
  CoordinationLandingPublic as SharedCoordinationLandingPublic,
  CoordinationLandingStatus as SharedCoordinationLandingStatus,
} from "@zcode/shared";

export type CoordinationIntegrationPublic = SharedCoordinationIntegrationPublic;
export type CoordinationIntegrationPlanStatus = SharedCoordinationIntegrationPlanStatus;
export type CoordinationIntegrationReason = SharedCoordinationIntegrationReason;
export type CoordinationIntegrationInputPublic = SharedCoordinationIntegrationInputPublic;
export type CoordinationIntegrationInputStatus = CoordinationIntegrationInputPublic["status"];
export type CoordinationCandidatePublic = SharedCoordinationCandidatePublic;
export type CoordinationCandidateStatus = SharedCoordinationCandidateStatus;
export type CoordinationLandingPublic = SharedCoordinationLandingPublic;
export type CoordinationLandingStatus = SharedCoordinationLandingStatus;
