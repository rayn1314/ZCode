import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { TaskIndexRepo } from "#src/session/taskIndexRepo.js";
import {
  resolveCoordinationPolicy,
  type CoordinationPolicy,
} from "#src/session-coordination/policy.js";
import type {
  CoordinationGroupMode,
  CoordinationGroupStatus,
  CoordinationLeaderState,
} from "#src/session-coordination/contract.js";

export const EPISODE_WINDOW_MS = 10 * 60_000;
export const DELIVERED_INBOX_READ_WINDOW_MS = 60 * 60_000;
export const DEFERRED_MAX_MS = 2 * 60 * 60_000;
export const REMINDER_RETRY_AFTER_ESCALATE_MS = 10 * 60_000;
export const SEVERITY_RANK: Record<string, number> = { critical: 0, warn: 1, info: 2 };

export type CoordinationSeverity = "info" | "warn" | "critical";
export type CoordinationRequestTarget = "leader" | "human";
export type CoordinationDeliveryStatus = "pending" | "sending" | "sent";
export type CoordinationMemberOrigin = "human" | "leader";
export type CoordinationMemberState = "reserved" | "active";
export type CoordinationMemberControlMode = "auto" | "taking_over" | "human";
export type CoordinationMemberDisabledBy = "human" | "leader";

export interface CoordinationGroupRow {
  groupId: string;
  title: string;
  workspaceKey: string;
  workspacePath: string;
  workspaceIdentity: string | null;
  enabled: boolean;
  leaderSessionId: string | null;
  policyJson: string;
  policy: CoordinationPolicy;
  execOwnerToken: string | null;
  execHeartbeatAt: number | null;
  status: CoordinationGroupStatus;
  mode: CoordinationGroupMode;
  leaderState: CoordinationLeaderState;
  leaderStateReason: string | null;
  goal: string | null;
  /** B 阶段授权版本：换统筹/停用/收紧权限/结束时递增，旧委派随之失效。 */
  authVersion: number;
  /** B 阶段暂停调度时刻；非空即暂停中。 */
  pausedAt: number | null;
  pauseReason: string | null;
  endedAt: number | null;
  createdAt: number;
  updatedAt: number;
}

export interface CoordinationOperationRow {
  operationId: string;
  groupId: string | null;
  leaderSessionId: string | null;
  kind: string;
  requestHash: string;
  status: "pending" | "completed" | "failed";
  resultJson: string | null;
  /** 当前执行认领者令牌与租约到期时间；空/过期表示可被同编号重试接管。 */
  claimOwner: string | null;
  claimExpiresAt: number | null;
  createdAt: number;
  updatedAt: number;
}

export interface PendingSummarySnapshot {
  permissionCount: number;
  userInputCount: number;
  reason?: string;
}

export interface CoordinationMemberRow {
  groupId: string;
  sessionId: string;
  batchLabel: string | null;
  branchName: string | null;
  worktreePath: string | null;
  ownedPaths: string[];
  notifyOnComplete: boolean;
  enabled: boolean;
  origin: CoordinationMemberOrigin;
  state: CoordinationMemberState;
  controlMode: CoordinationMemberControlMode;
  memberAuthVersion: number;
  disabledBy: CoordinationMemberDisabledBy | null;
  reservedAt: number | null;
  registeredAt: number | null;
  takenOverAt: number | null;
  lastPhase: string | null;
  lastOutcome: string | null;
  lastPendingSummaryJson: string | null;
  lastEventSequence: number;
  sendWindowStartAt: number | null;
  sendWindowCount: number;
  guideWindowCount: number;
  lastCoordSentAt: number | null;
  lastSeenAt: number | null;
  updatedAt: number;
}

export interface CoordinationInboxRow {
  inboxId: string;
  groupId: string;
  kind: string;
  severity: CoordinationSeverity;
  fingerprint: string | null;
  occurrenceCount: number;
  sessionId: string | null;
  title: string;
  bodyJson: string;
  status: "unread" | "delivered" | "expired";
  deliveredAt: number | null;
  deliveredToSessionId: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface CoordinationRequestRow {
  requestId: string;
  groupId: string;
  target: CoordinationRequestTarget;
  kind: string;
  category: string | null;
  severity: CoordinationSeverity;
  dedupeOpenKey: string | null;
  fingerprint: string | null;
  occurrenceCount: number;
  sessionId: string | null;
  title: string;
  payloadJson: string;
  status: "open" | "deferred" | "resolved" | "closed";
  resolutionKind: string | null;
  resolutionNote: string | null;
  deferExpiresAt: number | null;
  deliveryStatus: CoordinationDeliveryStatus;
  batchKey: string | null;
  commandId: string | null;
  batchMessageText: string | null;
  reminderCommandId: string | null;
  reminderMessageText: string | null;
  dispatchAttempts: number;
  reminderCount: number;
  firstDispatchedAt: number | null;
  dispatchedAt: number | null;
  lastTurnCompletedAt: number | null;
  ackedAt: number | null;
  createdAt: number;
  updatedAt: number;
}

export interface CoordinationRecipeRow {
  recipeId: string;
  kind: string;
  workspaceKey: string;
  displayName: string;
  argvTemplateJson: string;
  artifactStepsJson: string | null;
  cwdTemplate: string;
  paramSchemaJson: string;
  timeoutMs: number;
  envJson: string | null;
  resultParser: string;
  enabled: boolean;
  createdBy: string;
  createdAt: number;
  updatedAt: number;
}

export interface CoordinationResourceRow {
  resourceKey: string;
  ownerToken: string | null;
  workOrderId: string | null;
  groupId: string;
  fencingToken: number;
  acquiredAt: number;
  heartbeatAt: number;
}

export interface CoordinationWorkOrderRow {
  workOrderId: string;
  groupId: string;
  kind: string;
  title: string;
  recipeId: string;
  status: string;
  idempotencyKey: string;
  paramsJson: string;
  filesByMemberJson: string | null;
  resultJson: string | null;
  rationale: string | null;
  /** C 阶段：请求工单的组长会话。 */
  requestedBySessionId: string | null;
  /** C 阶段：资源池名，默认 heavy。 */
  resourcePool: string;
  /** C 阶段：进入 waiting_resource/needs_review 的原因。 */
  waitingReason: string | null;
  /** C 阶段：已开始执行的尝试次数。 */
  attemptCount: number;
  /** C 阶段：日志根目录（日志落在 <logRoot>/<workOrderId>/<stepIndex>.log）。 */
  logRoot: string | null;
  /** D 阶段：集成计划/候选/执行键绑定（旧工单为空）。 */
  planId: string | null;
  planVersion: number | null;
  candidateId: string | null;
  executionKey: string | null;
  gateConfigVersion: string | null;
  createdAt: number;
  startedAt: number | null;
  finishedAt: number | null;
}

export interface CoordinationDecisionInput {
  groupId: string;
  actorKind: "leader" | "human_rpc" | "system";
  actorSessionId?: string | null;
  toolName: string;
  args?: unknown;
  rationale: string;
  resultCode: string;
  resultSummary: string;
  createdAt?: number;
}

export function nowOf(now?: number): number {
  return now ?? Date.now();
}

export function parseJson<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

export function sha256Hex(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

export function truncate(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`;
}

export function safeJson(value: unknown, maxBytes: number): string {
  let raw: string;
  try {
    raw = JSON.stringify(value ?? {});
  } catch {
    raw = "{}";
  }
  if (Buffer.byteLength(raw, "utf8") <= maxBytes) return raw;
  let cut = raw;
  while (Buffer.byteLength(cut, "utf8") > maxBytes && cut.length > 2) {
    cut = cut.slice(0, Math.max(0, Math.floor(cut.length * 0.8)));
  }
  return JSON.stringify({ truncated: true, preview: cut });
}

export function mapGroup(row: Record<string, unknown>): CoordinationGroupRow {
  const policyJson = String(row.policy_json ?? "{}");
  return {
    groupId: String(row.group_id),
    title: String(row.title ?? ""),
    workspaceKey: String(row.workspace_key),
    workspacePath: String(row.workspace_path),
    workspaceIdentity: row.workspace_identity ? String(row.workspace_identity) : null,
    enabled: Number(row.enabled ?? 0) === 1,
    leaderSessionId: row.leader_session_id ? String(row.leader_session_id) : null,
    policyJson,
    policy: resolveCoordinationPolicy(policyJson),
    execOwnerToken: row.exec_owner_token ? String(row.exec_owner_token) : null,
    execHeartbeatAt: row.exec_heartbeat_at == null ? null : Number(row.exec_heartbeat_at),
    // 老库升级瞬间或旧测试直接插表时可能缺新列，按 A 阶段默认值兜底。
    status: (row.status ? String(row.status) : "active") as CoordinationGroupStatus,
    mode: (row.mode ? String(row.mode) : "advisory") as CoordinationGroupMode,
    leaderState: (row.leader_state
      ? String(row.leader_state)
      : "not_ready") as CoordinationLeaderState,
    leaderStateReason: row.leader_state_reason ? String(row.leader_state_reason) : null,
    goal: row.goal ? String(row.goal) : null,
    // B 阶段新列：老库升级瞬间缺列时按默认值兜底（auth_version=1、未暂停）。
    authVersion: row.auth_version == null ? 1 : Number(row.auth_version),
    pausedAt: row.paused_at == null ? null : Number(row.paused_at),
    pauseReason: row.pause_reason ? String(row.pause_reason) : null,
    endedAt: row.ended_at == null ? null : Number(row.ended_at),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

export function mapOperation(row: Record<string, unknown>): CoordinationOperationRow {
  return {
    operationId: String(row.operation_id),
    groupId: row.group_id ? String(row.group_id) : null,
    leaderSessionId: row.leader_session_id ? String(row.leader_session_id) : null,
    kind: String(row.kind),
    requestHash: String(row.request_hash),
    status: String(row.status) as CoordinationOperationRow["status"],
    resultJson: row.result_json ? String(row.result_json) : null,
    claimOwner: row.claim_owner ? String(row.claim_owner) : null,
    claimExpiresAt: row.claim_expires_at == null ? null : Number(row.claim_expires_at),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

/** 解析成员持久化的待处理摘要（权限/提问计数与原因）；损坏 JSON 按无待处理处理。 */
export function parsePendingSummaryJson(
  raw: string | null | undefined,
): PendingSummarySnapshot | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown> | null;
    if (!parsed || typeof parsed !== "object") return null;
    const permissionCount = Number(parsed.permissionCount ?? 0);
    const userInputCount = Number(parsed.userInputCount ?? 0);
    if (!Number.isFinite(permissionCount) || !Number.isFinite(userInputCount)) return null;
    const reason =
      typeof parsed.reason === "string" && parsed.reason.length > 0 ? parsed.reason : undefined;
    return {
      permissionCount: Math.max(0, permissionCount),
      userInputCount: Math.max(0, userInputCount),
      ...(reason ? { reason } : {}),
    };
  } catch {
    return null;
  }
}

export function mapMember(row: Record<string, unknown>): CoordinationMemberRow {
  return {
    groupId: String(row.group_id),
    sessionId: String(row.session_id),
    batchLabel: row.batch_label ? String(row.batch_label) : null,
    branchName: row.branch_name ? String(row.branch_name) : null,
    worktreePath: row.worktree_path ? String(row.worktree_path) : null,
    ownedPaths: parseJson<string[]>(row.owned_paths_json ? String(row.owned_paths_json) : null, []),
    notifyOnComplete: Number(row.notify_on_complete ?? 1) === 1,
    enabled: Number(row.enabled ?? 1) === 1,
    // B 阶段新列：缺省按人工登记、已活跃、自动控制、版本 1 兜底。
    origin: (row.origin ? String(row.origin) : "human") as CoordinationMemberOrigin,
    state: (row.state ? String(row.state) : "active") as CoordinationMemberState,
    controlMode: (row.control_mode
      ? String(row.control_mode)
      : "auto") as CoordinationMemberControlMode,
    memberAuthVersion: row.member_auth_version == null ? 1 : Number(row.member_auth_version),
    disabledBy: row.disabled_by ? (String(row.disabled_by) as CoordinationMemberDisabledBy) : null,
    reservedAt: row.reserved_at == null ? null : Number(row.reserved_at),
    registeredAt: row.registered_at == null ? null : Number(row.registered_at),
    takenOverAt: row.taken_over_at == null ? null : Number(row.taken_over_at),
    lastPhase: row.last_phase ? String(row.last_phase) : null,
    lastOutcome: row.last_outcome ? String(row.last_outcome) : null,
    lastPendingSummaryJson: row.last_pending_summary_json
      ? String(row.last_pending_summary_json)
      : null,
    lastEventSequence: Number(row.last_event_sequence ?? 0),
    sendWindowStartAt: row.send_window_start_at == null ? null : Number(row.send_window_start_at),
    sendWindowCount: Number(row.send_window_count ?? 0),
    guideWindowCount: Number(row.guide_window_count ?? 0),
    lastCoordSentAt: row.last_coord_sent_at == null ? null : Number(row.last_coord_sent_at),
    lastSeenAt: row.last_seen_at == null ? null : Number(row.last_seen_at),
    updatedAt: Number(row.updated_at),
  };
}

export function mapInbox(row: Record<string, unknown>): CoordinationInboxRow {
  return {
    inboxId: String(row.inbox_id),
    groupId: String(row.group_id),
    kind: String(row.kind),
    severity: String(row.severity) as CoordinationSeverity,
    fingerprint: row.fingerprint ? String(row.fingerprint) : null,
    occurrenceCount: Number(row.occurrence_count ?? 1),
    sessionId: row.session_id ? String(row.session_id) : null,
    title: String(row.title),
    bodyJson: String(row.body_json ?? "{}"),
    status: String(row.status) as CoordinationInboxRow["status"],
    deliveredAt: row.delivered_at == null ? null : Number(row.delivered_at),
    deliveredToSessionId: row.delivered_to_session_id ? String(row.delivered_to_session_id) : null,
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

export function mapRequest(row: Record<string, unknown>): CoordinationRequestRow {
  return {
    requestId: String(row.request_id),
    groupId: String(row.group_id),
    target: String(row.target) as CoordinationRequestTarget,
    kind: String(row.kind),
    category: row.category ? String(row.category) : null,
    severity: String(row.severity) as CoordinationSeverity,
    dedupeOpenKey: row.dedupe_open_key ? String(row.dedupe_open_key) : null,
    fingerprint: row.fingerprint ? String(row.fingerprint) : null,
    occurrenceCount: Number(row.occurrence_count ?? 1),
    sessionId: row.session_id ? String(row.session_id) : null,
    title: String(row.title),
    payloadJson: String(row.payload_json ?? "{}"),
    status: String(row.status) as CoordinationRequestRow["status"],
    resolutionKind: row.resolution_kind ? String(row.resolution_kind) : null,
    resolutionNote: row.resolution_note ? String(row.resolution_note) : null,
    deferExpiresAt: row.defer_expires_at == null ? null : Number(row.defer_expires_at),
    deliveryStatus: String(row.delivery_status) as CoordinationDeliveryStatus,
    batchKey: row.batch_key ? String(row.batch_key) : null,
    commandId: row.command_id ? String(row.command_id) : null,
    batchMessageText: row.batch_message_text ? String(row.batch_message_text) : null,
    reminderCommandId: row.reminder_command_id ? String(row.reminder_command_id) : null,
    reminderMessageText: row.reminder_message_text ? String(row.reminder_message_text) : null,
    dispatchAttempts: Number(row.dispatch_attempts ?? 0),
    reminderCount: Number(row.reminder_count ?? 0),
    firstDispatchedAt: row.first_dispatched_at == null ? null : Number(row.first_dispatched_at),
    dispatchedAt: row.dispatched_at == null ? null : Number(row.dispatched_at),
    lastTurnCompletedAt:
      row.last_turn_completed_at == null ? null : Number(row.last_turn_completed_at),
    ackedAt: row.acked_at == null ? null : Number(row.acked_at),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

export function mapRecipe(row: Record<string, unknown>): CoordinationRecipeRow {
  return {
    recipeId: String(row.recipe_id),
    kind: String(row.kind),
    workspaceKey: String(row.workspace_key),
    displayName: String(row.display_name),
    argvTemplateJson: String(row.argv_template_json),
    artifactStepsJson: row.artifact_steps_json ? String(row.artifact_steps_json) : null,
    cwdTemplate: String(row.cwd_template),
    paramSchemaJson: String(row.param_schema_json ?? "{}"),
    timeoutMs: Number(row.timeout_ms),
    envJson: row.env_json ? String(row.env_json) : null,
    resultParser: String(row.result_parser ?? "exit_code"),
    enabled: Number(row.enabled ?? 1) === 1,
    createdBy: String(row.created_by ?? "human"),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

export function mapResource(row: Record<string, unknown>): CoordinationResourceRow {
  return {
    resourceKey: String(row.resource_key),
    ownerToken: row.owner_token ? String(row.owner_token) : null,
    workOrderId: row.work_order_id ? String(row.work_order_id) : null,
    groupId: String(row.group_id),
    fencingToken: Number(row.fencing_token ?? 0),
    acquiredAt: Number(row.acquired_at),
    heartbeatAt: Number(row.heartbeat_at),
  };
}

export function mapWorkOrder(row: Record<string, unknown>): CoordinationWorkOrderRow {
  return {
    workOrderId: String(row.work_order_id),
    groupId: String(row.group_id),
    kind: String(row.kind),
    title: String(row.title),
    recipeId: String(row.recipe_id),
    status: String(row.status),
    idempotencyKey: String(row.idempotency_key),
    paramsJson: String(row.params_json ?? "{}"),
    filesByMemberJson: row.files_by_member_json ? String(row.files_by_member_json) : null,
    resultJson: row.result_json ? String(row.result_json) : null,
    rationale: row.rationale ? String(row.rationale) : null,
    requestedBySessionId: row.requested_by_session_id ? String(row.requested_by_session_id) : null,
    resourcePool: row.resource_pool ? String(row.resource_pool) : "heavy",
    waitingReason: row.waiting_reason ? String(row.waiting_reason) : null,
    attemptCount: Number(row.attempt_count ?? 0),
    logRoot: row.log_root ? String(row.log_root) : null,
    planId: row.plan_id ? String(row.plan_id) : null,
    planVersion: row.plan_version == null ? null : Number(row.plan_version),
    candidateId: row.candidate_id ? String(row.candidate_id) : null,
    executionKey: row.execution_key ? String(row.execution_key) : null,
    gateConfigVersion: row.gate_config_version ? String(row.gate_config_version) : null,
    createdAt: Number(row.created_at),
    startedAt: row.started_at == null ? null : Number(row.started_at),
    finishedAt: row.finished_at == null ? null : Number(row.finished_at),
  };
}

export function requestColumns(): string {
  return `request_id, group_id, target, kind, category, severity, dedupe_open_key, fingerprint,
    occurrence_count, session_id, title, payload_json, status, resolution_kind, resolution_note,
    defer_expires_at, delivery_status, batch_key, command_id, batch_message_text,
    reminder_command_id, reminder_message_text, dispatch_attempts, reminder_count,
    first_dispatched_at, dispatched_at, last_turn_completed_at, acked_at, created_at, updated_at`;
}

export interface UpsertMemberInput {
  sessionId: string;
  batchLabel?: string | null;
  branchName?: string | null;
  worktreePath?: string | null;
  ownedPaths?: string[] | null;
  notifyOnComplete?: boolean;
  enabled?: boolean;
  origin?: CoordinationMemberOrigin;
  state?: CoordinationMemberState;
  controlMode?: CoordinationMemberControlMode;
  disabledBy?: CoordinationMemberDisabledBy | null;
  reservedAt?: number | null;
  registeredAt?: number | null;
  takenOverAt?: number | null;
}

export interface InsertInboxCardInput {
  kind: string;
  severity: CoordinationSeverity;
  fingerprint?: string | null;
  sessionId?: string | null;
  title: string;
  body: unknown;
  now?: number;
}

export interface InsertLeaderRequestInput {
  kind: string;
  category?: string | null;
  severity: CoordinationSeverity;
  fingerprint: string;
  dedupeOpenKey?: string | null;
  sessionId?: string | null;
  title: string;
  payload: unknown;
  now?: number;
}

export type InsertLeaderRequestResult =
  | { status: "created" | "merged"; requestId: string; row: CoordinationRequestRow }
  | { status: "downgraded_to_inbox"; inboxId: string };

export interface InsertHumanRequestInput {
  kind: string;
  category?: string | null;
  severity?: CoordinationSeverity;
  dedupeOpenKey?: string | null;
  fingerprint?: string | null;
  sessionId?: string | null;
  title: string;
  payload: unknown;
  now?: number;
}

export interface InsertHumanRequestResult {
  requestId: string;
  created: boolean;
  merged: boolean;
  row: CoordinationRequestRow;
}

export interface AckLeaderItem {
  requestId: string;
  outcome: "resolved" | "delegated" | "needs_human" | "deferred";
  note: string;
}

export interface AckLeaderResult {
  results: Array<{ requestId: string; status: string; outcome?: string }>;
  createdHumanRequests: CoordinationRequestRow[];
}

export interface PreDeductMemberSendResult {
  ok: boolean;
  reason?: "cooldown" | "hourly" | "guide_hourly" | "disabled" | "not_found";
  member?: CoordinationMemberRow;
}

export class CoordinationEntitiesBase {
  constructor(private readonly taskIndexRepo: TaskIndexRepo) {}

  async ensureReady(): Promise<void> {
    await this.taskIndexRepo.ensureReady();
  }

  protected async db(): Promise<DatabaseSync> {
    await this.taskIndexRepo.ensureReady();
    return this.taskIndexRepo.getOrganizationDatabase();
  }

  protected transaction<T>(db: DatabaseSync, fn: () => T): T {
    db.exec("BEGIN IMMEDIATE");
    try {
      const value = fn();
      db.exec("COMMIT");
      return value;
    } catch (error) {
      try {
        if (db.isTransaction) db.exec("ROLLBACK");
      } catch {
        // ignore rollback failure; original error is more important
      }
      throw error;
    }
  }
}

export function previousOccurrenceCount(
  db: DatabaseSync,
  groupId: string,
  fingerprint: string,
): number {
  const row = db
    .prepare(
      `SELECT occurrence_count FROM coord_inbox WHERE group_id = ? AND fingerprint = ?
       ORDER BY created_at DESC LIMIT 1`,
    )
    .get(groupId, fingerprint) as { occurrence_count: number } | undefined;
  return Number(row?.occurrence_count ?? 0);
}

export function coordinationFingerprint(parts: Array<string | null | undefined>): string {
  return sha256Hex(parts.map((part) => part ?? "").join("\u0000"));
}

export { sha256Hex as coordinationSha256Hex };
