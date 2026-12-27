import type { DatabaseSync } from "node:sqlite";
import type { CoordinationDelegationKind, CoordinationDelegationStatus } from "@zcode/shared";
import { CoordinationError } from "#src/session-coordination/errors.js";
import { resolveCoordinationPolicy } from "#src/session-coordination/policy.js";
import {
  mapMember,
  nowOf,
  type CoordinationMemberRow,
} from "#src/session-coordination/repo/entities.js";
import { CoordinationBatchesBase } from "#src/session-coordination/repo/batches.js";

export type DelegationWithdrawState = "not_queued" | "withdrawn" | "in_flight" | "unknown";
export type DelegationStopState = "requested" | "confirmed" | "not_matched";
export type DelegationStoppedBy = "human" | "leader" | "system";

export interface CoordinationDelegationRow {
  delegationId: string;
  groupId: string;
  sessionId: string;
  leaderSessionId: string;
  kind: CoordinationDelegationKind;
  status: CoordinationDelegationStatus;
  attempt: number;
  authVersion: number;
  memberAuthVersion: number;
  commandId: string;
  withdrawState: DelegationWithdrawState | null;
  stopState: DelegationStopState | null;
  stoppedBy: DelegationStoppedBy | null;
  executionId: string | null;
  idempotencyKey: string;
  contentPreview: string;
  requirementJson: string | null;
  dependsOnJson: string | null;
  resumeAfterPause: boolean;
  errorJson: string | null;
  createdAt: number;
  updatedAt: number;
  acceptedAt: number | null;
  startedAt: number | null;
  deliveredAt: number | null;
  finishedAt: number | null;
}

export function mapDelegation(row: Record<string, unknown>): CoordinationDelegationRow {
  return {
    delegationId: String(row.delegation_id),
    groupId: String(row.group_id),
    sessionId: String(row.session_id),
    leaderSessionId: String(row.leader_session_id),
    kind: String(row.kind) as CoordinationDelegationKind,
    status: String(row.status) as CoordinationDelegationStatus,
    attempt: Number(row.attempt ?? 1),
    authVersion: Number(row.auth_version ?? 1),
    memberAuthVersion: Number(row.member_auth_version ?? 1),
    commandId: String(row.command_id),
    withdrawState: row.withdraw_state
      ? (String(row.withdraw_state) as DelegationWithdrawState)
      : null,
    stopState: row.stop_state ? (String(row.stop_state) as DelegationStopState) : null,
    stoppedBy: row.stopped_by ? (String(row.stopped_by) as DelegationStoppedBy) : null,
    executionId: row.execution_id ? String(row.execution_id) : null,
    idempotencyKey: String(row.idempotency_key),
    contentPreview: String(row.content_preview ?? ""),
    requirementJson: row.requirement_json ? String(row.requirement_json) : null,
    dependsOnJson: row.depends_on_json ? String(row.depends_on_json) : null,
    resumeAfterPause: Number(row.resume_after_pause ?? 0) === 1,
    errorJson: row.error_json ? String(row.error_json) : null,
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
    acceptedAt: row.accepted_at == null ? null : Number(row.accepted_at),
    startedAt: row.started_at == null ? null : Number(row.started_at),
    deliveredAt: row.delivered_at == null ? null : Number(row.delivered_at),
    finishedAt: row.finished_at == null ? null : Number(row.finished_at),
  };
}

export interface NewDelegationInput {
  delegationId: string;
  groupId: string;
  sessionId: string;
  leaderSessionId: string;
  kind: CoordinationDelegationKind;
  status: CoordinationDelegationStatus;
  attempt?: number;
  authVersion: number;
  memberAuthVersion: number;
  commandId: string;
  idempotencyKey: string;
  contentPreview: string;
  requirementJson?: string | null;
  dependsOnJson?: string | null;
  now?: number;
}

export interface CreateDelegationInput {
  delegationId: string;
  groupId: string;
  sessionId: string;
  leaderSessionId: string;
  kind: "assign" | "followup" | "retry";
  commandId: string;
  idempotencyKey: string;
  contentPreview: string;
  requirementJson?: string | null;
  dependsOnJson?: string | null;
  batchLabel?: string | null;
  now?: number;
}

export interface ReserveLeaderMemberInput {
  groupId: string;
  sessionId: string;
  leaderSessionId: string;
  delegationId: string;
  commandId: string;
  idempotencyKey: string;
  contentPreview: string;
  requirementJson?: string | null;
  batchLabel?: string | null;
  now?: number;
}

export interface UpdateDelegationPatch {
  expectedStatuses?: CoordinationDelegationStatus[];
  status?: CoordinationDelegationStatus;
  attempt?: number;
  commandId?: string;
  withdrawState?: DelegationWithdrawState | null;
  stopState?: DelegationStopState | null;
  stoppedBy?: DelegationStoppedBy | null;
  executionId?: string | null;
  resumeAfterPause?: boolean;
  errorJson?: string | null;
  acceptedAt?: number | null;
  startedAt?: number | null;
  deliveredAt?: number | null;
  finishedAt?: number | null;
  authVersion?: number;
  memberAuthVersion?: number;
}

/** 委派事实表（迁移 0014）：与组成员同库同事务，CoordinationRepo 仍是唯一写者。 */
export class CoordinationDelegationsBase extends CoordinationBatchesBase {
  private getDelegationInTx(
    db: DatabaseSync,
    delegationId: string,
  ): CoordinationDelegationRow | null {
    const row = db
      .prepare(`SELECT * FROM coord_delegations WHERE delegation_id = ?`)
      .get(delegationId) as Record<string, unknown> | undefined;
    return row ? mapDelegation(row) : null;
  }

  private getDelegationByIdempotencyKeyInTx(
    db: DatabaseSync,
    groupId: string,
    idempotencyKey: string,
  ): CoordinationDelegationRow | null {
    const row = db
      .prepare(`SELECT * FROM coord_delegations WHERE group_id = ? AND idempotency_key = ?`)
      .get(groupId, idempotencyKey) as Record<string, unknown> | undefined;
    return row ? mapDelegation(row) : null;
  }

  private getDelegationByCommandIdInTx(
    db: DatabaseSync,
    commandId: string,
  ): CoordinationDelegationRow | null {
    const row = db.prepare(`SELECT * FROM coord_delegations WHERE command_id = ?`).get(commandId) as
      | Record<string, unknown>
      | undefined;
    return row ? mapDelegation(row) : null;
  }

  async getDelegation(delegationId: string): Promise<CoordinationDelegationRow | null> {
    const db = await this.db();
    return this.getDelegationInTx(db, delegationId);
  }

  async getDelegationByCommandId(commandId: string): Promise<CoordinationDelegationRow | null> {
    const db = await this.db();
    return this.getDelegationByCommandIdInTx(db, commandId);
  }

  async getDelegationByIdempotencyKey(
    groupId: string,
    idempotencyKey: string,
  ): Promise<CoordinationDelegationRow | null> {
    const db = await this.db();
    return this.getDelegationByIdempotencyKeyInTx(db, groupId, idempotencyKey);
  }

  async listDelegations(groupId: string): Promise<CoordinationDelegationRow[]> {
    const db = await this.db();
    const rows = db
      .prepare(
        `SELECT * FROM coord_delegations WHERE group_id = ?
         ORDER BY created_at ASC, delegation_id ASC`,
      )
      .all(groupId) as Array<Record<string, unknown>>;
    return rows.map(mapDelegation);
  }

  async listDelegationsBySession(
    groupId: string,
    sessionId: string,
  ): Promise<CoordinationDelegationRow[]> {
    const db = await this.db();
    const rows = db
      .prepare(
        `SELECT * FROM coord_delegations WHERE group_id = ? AND session_id = ?
         ORDER BY created_at ASC, delegation_id ASC`,
      )
      .all(groupId, sessionId) as Array<Record<string, unknown>>;
    return rows.map(mapDelegation);
  }

  private insertDelegationInTx(
    db: DatabaseSync,
    input: NewDelegationInput,
  ): CoordinationDelegationRow {
    const at = nowOf(input.now);
    db.prepare(
      `INSERT INTO coord_delegations(
         delegation_id, group_id, session_id, leader_session_id, kind, status, attempt,
         auth_version, member_auth_version, command_id, idempotency_key, content_preview,
         requirement_json, depends_on_json, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      input.delegationId,
      input.groupId,
      input.sessionId,
      input.leaderSessionId,
      input.kind,
      input.status,
      input.attempt ?? 1,
      input.authVersion,
      input.memberAuthVersion,
      input.commandId,
      input.idempotencyKey,
      input.contentPreview,
      input.requirementJson ?? null,
      input.dependsOnJson ?? null,
      at,
      at,
    );
    return this.getDelegationInTx(db, input.delegationId)!;
  }

  /**
   * 普通委派（assign/followup/retry）落库：事务内复核组/成员状态与版本，
   * 同 idempotencyKey 重放返回原委派，绝不产生第二份委派。
   */
  async createDelegation(input: CreateDelegationInput): Promise<{
    created: boolean;
    row: CoordinationDelegationRow;
  }> {
    const db = await this.db();
    return this.transaction(db, () => {
      const existing = this.getDelegationByIdempotencyKeyInTx(
        db,
        input.groupId,
        input.idempotencyKey,
      );
      if (existing) return { created: false, row: existing };
      const groupRow = db
        .prepare(`SELECT * FROM coord_groups WHERE group_id = ?`)
        .get(input.groupId) as Record<string, unknown> | undefined;
      if (!groupRow) throw new CoordinationError("not_found", "组不存在");
      if (Number(groupRow.enabled ?? 0) !== 1 || String(groupRow.status ?? "active") !== "active") {
        throw new CoordinationError("disabled", "圆桌已结束或已停用");
      }
      if (String(groupRow.mode ?? "advisory") === "advisory") {
        throw new CoordinationError("forbidden", "当前圆桌仅提供建议（A 阶段），不能委派");
      }
      if (groupRow.paused_at != null) {
        throw new CoordinationError("conflict", "圆桌已暂停调度，不能派发新委派");
      }
      if (String(groupRow.leader_session_id ?? "") !== input.leaderSessionId) {
        throw new CoordinationError("forbidden", "调用会话不是本桌当前组长");
      }
      if (input.sessionId === String(groupRow.leader_session_id ?? "")) {
        throw new CoordinationError("forbidden", "不能给组长自己派发委派");
      }
      const memberRow = db
        .prepare(`SELECT * FROM coord_members WHERE group_id = ? AND session_id = ?`)
        .get(input.groupId, input.sessionId) as Record<string, unknown> | undefined;
      if (!memberRow) throw new CoordinationError("not_found", "目标会话不是本组成员");
      const member = mapMember(memberRow);
      if (!member.enabled) throw new CoordinationError("conflict", "目标组员已停用");
      if (member.state !== "active") {
        throw new CoordinationError("conflict", "目标组员仍在准备中（reserved），暂不能派发委派");
      }
      if (member.controlMode !== "auto") {
        throw new CoordinationError("conflict", "目标组员已被人类接管，不能派发委派");
      }
      if (input.batchLabel !== undefined && input.batchLabel !== null) {
        db.prepare(
          `UPDATE coord_members SET batch_label = ?, updated_at = ?
           WHERE group_id = ? AND session_id = ?`,
        ).run(input.batchLabel, nowOf(input.now), input.groupId, input.sessionId);
      }
      const row = this.insertDelegationInTx(db, {
        delegationId: input.delegationId,
        groupId: input.groupId,
        sessionId: input.sessionId,
        leaderSessionId: input.leaderSessionId,
        kind: input.kind,
        status: "pending",
        attempt: 1,
        authVersion: Number(groupRow.auth_version ?? 1),
        memberAuthVersion: member.memberAuthVersion,
        commandId: input.commandId,
        idempotencyKey: input.idempotencyKey,
        contentPreview: input.contentPreview,
        requirementJson: input.requirementJson ?? null,
        dependsOnJson: input.dependsOnJson ?? null,
        now: input.now,
      });
      return { created: true, row };
    });
  }

  /**
   * 自主建员：事务内复核组状态与限额后，原子插入 reserved 成员与 pending 创建委派。
   * 同 operationId（idempotencyKey）重放返回既有成员与委派，绝不建第二个会话。
   */
  async reserveLeaderMemberAndDelegation(input: ReserveLeaderMemberInput): Promise<{
    created: boolean;
    member: CoordinationMemberRow;
    delegation: CoordinationDelegationRow;
  }> {
    const db = await this.db();
    const at = nowOf(input.now);
    return this.transaction(db, () => {
      const existing = this.getDelegationByIdempotencyKeyInTx(
        db,
        input.groupId,
        input.idempotencyKey,
      );
      if (existing) {
        const memberRow = db
          .prepare(`SELECT * FROM coord_members WHERE group_id = ? AND session_id = ?`)
          .get(input.groupId, existing.sessionId) as Record<string, unknown> | undefined;
        if (!memberRow) throw new CoordinationError("conflict", "预留成员记录缺失，无法恢复");
        return { created: false, member: mapMember(memberRow), delegation: existing };
      }
      const groupRow = db
        .prepare(`SELECT * FROM coord_groups WHERE group_id = ?`)
        .get(input.groupId) as Record<string, unknown> | undefined;
      if (!groupRow) throw new CoordinationError("not_found", "组不存在");
      if (Number(groupRow.enabled ?? 0) !== 1 || String(groupRow.status ?? "active") !== "active") {
        throw new CoordinationError("disabled", "圆桌已结束或已停用，不能新建成员");
      }
      if (String(groupRow.mode ?? "advisory") === "advisory") {
        throw new CoordinationError("forbidden", "当前圆桌仅提供建议（A 阶段），不能新建成员");
      }
      if (groupRow.paused_at != null) {
        throw new CoordinationError("conflict", "圆桌已暂停调度，不能新建成员");
      }
      if (String(groupRow.leader_session_id ?? "") !== input.leaderSessionId) {
        throw new CoordinationError("forbidden", "调用会话不是本桌当前组长");
      }
      const existingMemberRow = db
        .prepare(`SELECT * FROM coord_members WHERE group_id = ? AND session_id = ?`)
        .get(input.groupId, input.sessionId) as Record<string, unknown> | undefined;
      if (existingMemberRow) {
        const existingMember = mapMember(existingMemberRow);
        if (existingMember.origin !== "leader" || existingMember.state !== "reserved") {
          throw new CoordinationError("conflict", "该会话已是本组成员，不能重复预留");
        }
      } else {
        const memberRows = db
          .prepare(`SELECT origin FROM coord_members WHERE group_id = ?`)
          .all(input.groupId) as Array<Record<string, unknown>>;
        const total = memberRows.length;
        const autoCreated = memberRows.filter(
          (row) => String(row.origin ?? "human") === "leader",
        ).length;
        const policy = resolveCoordinationPolicy(
          groupRow.policy_json == null ? null : String(groupRow.policy_json),
        );
        if (total >= policy.maxMembers) {
          throw new CoordinationError(
            "quota_exceeded",
            `本桌成员已达上限（${policy.maxMembers}），不能再新建成员`,
          );
        }
        if (autoCreated >= policy.maxAutoCreatedMembers) {
          throw new CoordinationError(
            "quota_exceeded",
            `统筹自主新建成员已达上限（${policy.maxAutoCreatedMembers}），不能再新建成员`,
          );
        }
        db.prepare(
          `INSERT INTO coord_members(group_id, session_id, batch_label, worktree_path,
             owned_paths_json, notify_on_complete, enabled, origin, state, control_mode,
             member_auth_version, disabled_by, reserved_at, updated_at)
           VALUES (?, ?, ?, ?, NULL, 1, 1, 'leader', 'reserved', 'auto', 1, NULL, ?, ?)`,
        ).run(
          input.groupId,
          input.sessionId,
          input.batchLabel ?? null,
          String(groupRow.workspace_path),
          at,
          at,
        );
      }
      const memberRow = db
        .prepare(`SELECT * FROM coord_members WHERE group_id = ? AND session_id = ?`)
        .get(input.groupId, input.sessionId) as Record<string, unknown>;
      const member = mapMember(memberRow);
      const delegation = this.insertDelegationInTx(db, {
        delegationId: input.delegationId,
        groupId: input.groupId,
        sessionId: input.sessionId,
        leaderSessionId: input.leaderSessionId,
        kind: "create",
        status: "pending",
        attempt: 1,
        authVersion: Number(groupRow.auth_version ?? 1),
        memberAuthVersion: member.memberAuthVersion,
        commandId: input.commandId,
        idempotencyKey: input.idempotencyKey,
        contentPreview: input.contentPreview,
        requirementJson: input.requirementJson ?? null,
        now: input.now,
      });
      return { created: true, member, delegation };
    });
  }

  /**
   * 条件状态迁移：只有当前状态命中 expectedStatuses 才写入，避免迟到/重复事件覆盖终态。
   * 返回 updated=false 时 row 为当前实际行（便于调用方判断是否已被别处推进）。
   */
  async updateDelegation(
    delegationId: string,
    patch: UpdateDelegationPatch,
    now?: number,
  ): Promise<{ updated: boolean; row: CoordinationDelegationRow | null }> {
    const db = await this.db();
    const at = nowOf(now);
    return this.transaction(db, () => {
      const current = this.getDelegationInTx(db, delegationId);
      if (!current) return { updated: false, row: null };
      if (patch.expectedStatuses && !patch.expectedStatuses.includes(current.status)) {
        return { updated: false, row: current };
      }
      const nextCommandId = patch.commandId ?? current.commandId;
      if (nextCommandId !== current.commandId) {
        const conflict = this.getDelegationByCommandIdInTx(db, nextCommandId);
        if (conflict && conflict.delegationId !== delegationId) {
          throw new CoordinationError("conflict", "委派命令编号冲突");
        }
      }
      db.prepare(
        `UPDATE coord_delegations SET
           status = ?, attempt = ?, command_id = ?, withdraw_state = ?, stop_state = ?,
           stopped_by = ?, execution_id = ?, resume_after_pause = ?, error_json = ?,
           auth_version = ?, member_auth_version = ?, accepted_at = ?, started_at = ?,
           delivered_at = ?, finished_at = ?, updated_at = ?
         WHERE delegation_id = ?`,
      ).run(
        patch.status ?? current.status,
        patch.attempt ?? current.attempt,
        nextCommandId,
        patch.withdrawState !== undefined ? patch.withdrawState : current.withdrawState,
        patch.stopState !== undefined ? patch.stopState : current.stopState,
        patch.stoppedBy !== undefined ? patch.stoppedBy : current.stoppedBy,
        patch.executionId !== undefined ? patch.executionId : current.executionId,
        (patch.resumeAfterPause !== undefined ? patch.resumeAfterPause : current.resumeAfterPause)
          ? 1
          : 0,
        patch.errorJson !== undefined ? patch.errorJson : current.errorJson,
        patch.authVersion !== undefined ? patch.authVersion : current.authVersion,
        patch.memberAuthVersion !== undefined ? patch.memberAuthVersion : current.memberAuthVersion,
        patch.acceptedAt !== undefined ? patch.acceptedAt : current.acceptedAt,
        patch.startedAt !== undefined ? patch.startedAt : current.startedAt,
        patch.deliveredAt !== undefined ? patch.deliveredAt : current.deliveredAt,
        patch.finishedAt !== undefined ? patch.finishedAt : current.finishedAt,
        at,
        delegationId,
      );
      return { updated: true, row: this.getDelegationInTx(db, delegationId) };
    });
  }
}
