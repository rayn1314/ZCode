import type {
  CoordGetOverviewInput,
  CoordGetOverviewOutput,
  CoordReadInboxInput,
  CoordReadInboxOutput,
  CoordReadMemberInput,
  CoordReadMemberOutput,
  CoordAckRequestInput,
  CoordAckRequestOutput,
  CoordSendMemberInput,
  CoordSendMemberOutput,
  CoordRetryMemberInput,
  CoordUpdateMemberInput,
  CoordUpdateMemberOutput,
  CoordEscalateHumanInput,
  CoordEscalateHumanOutput,
  CoordCreateMemberInput,
  CoordCreateMemberOutput,
  CoordDelegateInput,
  CoordDelegateOutput,
  CoordStopMemberInput,
  CoordStopMemberOutput,
  CoordRequestWorkOrderInput,
  CoordRequestWorkOrderOutput,
  CoordGetWorkOrderInput,
  CoordGetWorkOrderOutput,
  CoordGetIntegrationInput,
  CoordGetIntegrationOutput,
  CoordResolveIntegrationConflictInput,
  CoordResolveIntegrationConflictOutput,
} from "./schemas.js";

// ── CLI ↔ bootstrap 受信桥类型（与 session-control 同构，不共享其包类型以保持 shared 零上层依赖） ──
export interface CoordinationRootSessionRef {
  kind: "app";
  workspacePath: string;
  sessionId: string;
  workspaceIdentity?: string;
  sourceServerId?: string;
}

export interface CoordinationTrustedContext {
  callerId: string;
  caller?: "client";
  rootSession: CoordinationRootSessionRef;
  allowedScopes: Array<CoordinationRootSessionRef & { scope: "workspace" }>;
  toolCallId?: string;
  turnId?: string;
  traceId?: string;
  signal?: AbortSignal;
}

export interface CoordinationControlMethods {
  getOverview(
    trusted: CoordinationTrustedContext,
    input: CoordGetOverviewInput,
  ): Promise<CoordGetOverviewOutput>;
  readInbox(
    trusted: CoordinationTrustedContext,
    input: CoordReadInboxInput,
  ): Promise<CoordReadInboxOutput>;
  readMember(
    trusted: CoordinationTrustedContext,
    input: CoordReadMemberInput,
  ): Promise<CoordReadMemberOutput>;
  ackRequest(
    trusted: CoordinationTrustedContext,
    input: CoordAckRequestInput,
  ): Promise<CoordAckRequestOutput>;
  sendMember(
    trusted: CoordinationTrustedContext,
    input: CoordSendMemberInput,
  ): Promise<CoordSendMemberOutput>;
  retryMember(
    trusted: CoordinationTrustedContext,
    input: CoordRetryMemberInput,
  ): Promise<CoordSendMemberOutput>;
  updateMember(
    trusted: CoordinationTrustedContext,
    input: CoordUpdateMemberInput,
  ): Promise<CoordUpdateMemberOutput>;
  escalateHuman(
    trusted: CoordinationTrustedContext,
    input: CoordEscalateHumanInput,
  ): Promise<CoordEscalateHumanOutput>;
  createMember(
    trusted: CoordinationTrustedContext,
    input: CoordCreateMemberInput,
  ): Promise<CoordCreateMemberOutput>;
  delegate(
    trusted: CoordinationTrustedContext,
    input: CoordDelegateInput,
  ): Promise<CoordDelegateOutput>;
  stopMember(
    trusted: CoordinationTrustedContext,
    input: CoordStopMemberInput,
  ): Promise<CoordStopMemberOutput>;
  requestWorkOrder(
    trusted: CoordinationTrustedContext,
    input: CoordRequestWorkOrderInput,
  ): Promise<CoordRequestWorkOrderOutput>;
  getWorkOrder(
    trusted: CoordinationTrustedContext,
    input: CoordGetWorkOrderInput,
  ): Promise<CoordGetWorkOrderOutput>;
  getIntegration(
    trusted: CoordinationTrustedContext,
    input: CoordGetIntegrationInput,
  ): Promise<CoordGetIntegrationOutput>;
  resolveIntegrationConflict(
    trusted: CoordinationTrustedContext,
    input: CoordResolveIntegrationConflictInput,
  ): Promise<CoordResolveIntegrationConflictOutput>;
}
