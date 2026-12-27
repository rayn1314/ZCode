import {
  coordinationLandingAuthorizationSchema,
  type CoordinationCandidatePublic,
  type CoordinationIntegrationInputPublic,
  type CoordinationIntegrationPublic,
  type CoordinationLandingPublic,
} from "@zcode/shared";
import { stableStringify } from "#src/session-coordination/execution-contracts.js";
import { coordinationSha256Hex, parseJson } from "#src/session-coordination/repo/entities.js";

export type CoordinationIntegrationPlanStatus = CoordinationIntegrationPublic["status"];
export type CoordinationIntegrationInputStatus = CoordinationIntegrationInputPublic["status"];
export type CoordinationCandidateStatus = CoordinationCandidatePublic["status"];
export type CoordinationLandingStatus = CoordinationLandingPublic["status"];

export interface CoordinationIntegrationPlanRow {
  planId: string;
  groupId: string;
  version: number;
  status: string;
  targetBranch: string | null;
  baseCommit: string | null;
  gateConfigVersion: string | null;
  failureKind: string | null;
  reason: string | null;
  reworkDelegationId: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface CoordinationIntegrationInputRow {
  inputId: string;
  planId: string;
  planVersion: number;
  orderIndex: number;
  sessionId: string;
  delegationId: string | null;
  commit: string;
  branchName: string | null;
  status: string;
  mergedCommit: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface CoordinationCandidateRow {
  candidateId: string;
  planId: string;
  planVersion: number;
  status: string;
  baseCommit: string;
  candidateCommit: string | null;
  gateConfigVersion: string | null;
  executionKey: string | null;
  inputCommits: string[];
  conflictPaths: string[];
  failureKind: string | null;
  reworkDelegationId: string | null;
  reworkAttempt: number;
  failureSignature: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface CoordinationLandingRow {
  landingId: string;
  planId: string;
  candidateId: string;
  planVersion: number;
  groupId: string;
  status: string;
  targetBranch: string;
  authorizationJson: string | null;
  beforeCommit: string | null;
  afterCommit: string | null;
  blockedReason: string | null;
  resultCode: string | null;
  attempts: number;
  startedAt: number | null;
  finishedAt: number | null;
  updatedAt: number;
}

export function computeIntegrationExecutionKey(input: {
  planVersion: number;
  candidateCommit: string;
  gateConfigVersion: string;
  baseCommit: string;
  isolationKind: string;
}): string {
  return coordinationSha256Hex(
    stableStringify({
      planVersion: input.planVersion,
      candidateCommit: input.candidateCommit,
      gateConfigVersion: input.gateConfigVersion,
      baseCommit: input.baseCommit,
      isolationKind: input.isolationKind,
    }),
  );
}

export function integrationInputRowToPublic(
  row: CoordinationIntegrationInputRow,
): CoordinationIntegrationInputPublic {
  return {
    inputId: row.inputId,
    order: row.orderIndex,
    sessionId: row.sessionId,
    ...(row.delegationId ? { delegationId: row.delegationId } : {}),
    commit: row.commit,
    ...(row.branchName ? { branchName: row.branchName } : {}),
    status: row.status as CoordinationIntegrationInputStatus,
    ...(row.mergedCommit ? { mergedCommit: row.mergedCommit } : {}),
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

export function candidateRowToPublic(row: CoordinationCandidateRow): CoordinationCandidatePublic {
  return {
    candidateId: row.candidateId,
    planId: row.planId,
    planVersion: row.planVersion,
    status: row.status as CoordinationCandidateStatus,
    baseCommit: row.baseCommit,
    ...(row.candidateCommit ? { candidateCommit: row.candidateCommit } : {}),
    ...(row.gateConfigVersion ? { gateConfigVersion: row.gateConfigVersion } : {}),
    ...(row.executionKey ? { executionKey: row.executionKey } : {}),
    inputCommits: row.inputCommits,
    conflictPaths: row.conflictPaths,
    ...(row.failureKind
      ? { failureKind: row.failureKind as CoordinationCandidatePublic["failureKind"] }
      : {}),
    ...(row.reworkDelegationId ? { reworkDelegationId: row.reworkDelegationId } : {}),
    ...(row.reworkAttempt > 0 ? { reworkAttempt: row.reworkAttempt } : {}),
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

export function landingRowToPublic(row: CoordinationLandingRow): CoordinationLandingPublic {
  const parsedAuthorization = row.authorizationJson
    ? coordinationLandingAuthorizationSchema.safeParse(parseJson(row.authorizationJson, null))
    : null;
  return {
    landingId: row.landingId,
    planId: row.planId,
    candidateId: row.candidateId,
    planVersion: row.planVersion,
    status: row.status as CoordinationLandingStatus,
    targetBranch: row.targetBranch,
    ...(row.beforeCommit ? { beforeCommit: row.beforeCommit } : {}),
    ...(row.afterCommit ? { afterCommit: row.afterCommit } : {}),
    ...(parsedAuthorization?.success ? { authorization: parsedAuthorization.data } : {}),
    ...(row.blockedReason
      ? { blockedReason: row.blockedReason as CoordinationLandingPublic["blockedReason"] }
      : {}),
    ...(row.resultCode ? { resultCode: row.resultCode } : {}),
    attempts: row.attempts,
    ...(row.startedAt !== null ? { startedAt: row.startedAt } : {}),
    ...(row.finishedAt !== null ? { finishedAt: row.finishedAt } : {}),
    updatedAt: row.updatedAt,
  };
}

export function integrationRowToPublic(input: {
  plan: CoordinationIntegrationPlanRow;
  inputs: CoordinationIntegrationInputRow[];
  candidate?: CoordinationCandidateRow | null;
  landing?: CoordinationLandingRow | null;
}): CoordinationIntegrationPublic {
  const { plan, inputs, candidate, landing } = input;
  return {
    planId: plan.planId,
    groupId: plan.groupId,
    version: plan.version,
    status: plan.status as CoordinationIntegrationPlanStatus,
    ...(plan.failureKind
      ? { failureKind: plan.failureKind as CoordinationIntegrationPublic["failureKind"] }
      : {}),
    ...(plan.reason ? { reason: plan.reason as CoordinationIntegrationPublic["reason"] } : {}),
    inputs: inputs.map(integrationInputRowToPublic),
    ...(candidate ? { candidate: candidateRowToPublic(candidate) } : {}),
    ...(landing ? { landing: landingRowToPublic(landing) } : {}),
    ...(plan.reworkDelegationId ? { reworkDelegationId: plan.reworkDelegationId } : {}),
    createdAt: plan.createdAt,
    updatedAt: plan.updatedAt,
  };
}
