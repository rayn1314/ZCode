import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { CoordinationError } from "#src/session-coordination/errors.js";
import {
  validateCoordinationPolicy,
  type CoordinationPolicy,
} from "#src/session-coordination/policy.js";
import {
  mapGroup,
  mapMember,
  nowOf,
  type CoordinationGroupRow,
  type CoordinationMemberControlMode,
  type CoordinationMemberDisabledBy,
  type CoordinationMemberRow,
  type PreDeductMemberSendResult,
  type UpsertMemberInput,
} from "#src/session-coordination/repo/entities.js";
import { CoordinationOperationsBase } from "#src/session-coordination/repo/operations.js";
import type {
  CoordinationGroupMode,
  CoordinationGroupStatus,
  CoordinationLeaderState,
} from "#src/session-coordination/contract.js";

export class CoordinationGroupsBase extends CoordinationOperationsBase {
  // ── groups ──
  async createGroup(input: {
    groupId?: string;
    title: string;
    workspaceKey: string;
    workspacePath: string;
    workspaceIdentity?: string | null;
    leaderSessionId: string;
    policy?: unknown;
    status?: CoordinationGroupStatus;
    mode?: CoordinationGroupMode;
    leaderState?: CoordinationLeaderState;
    leaderStateReason?: string | null;
    goal?: string | null;
    now?: number;
  }): Promise<CoordinationGroupRow> {
    const db = await this.db();
    const now = nowOf(input.now);
    const policyOverrides = validateCoordinationPolicy(input.policy ?? {});
    const groupId = input.groupId ?? `group_${randomUUID()}`;
    const status = input.status ?? "active";
    // B 阶段：新桌默认 delegated（可委派）；存量 advisory 组保持原值不扩权。
    const mode = input.mode ?? "delegated";
    const leaderState = input.leaderState ?? "not_ready";
    return this.transaction(db, () => {
      const existing = db
        .prepare(
          `SELECT group_id FROM coord_groups
           WHERE leader_session_id = ? AND group_id != ? AND status = 'active'`,
        )
        .get(input.leaderSessionId, groupId);
      if (existing)
        throw new CoordinationError(
          "conflict",
          "该会话已经是另一个进行中圆桌的组长；一个会话同时只能当一个组的组长",
        );
      db.prepare(
        `INSERT INTO coord_groups(group_id, title, workspace_key, workspace_path, workspace_identity,
          enabled, leader_session_id, policy_json, status, mode, leader_state, leader_state_reason,
          goal, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        groupId,
        input.title,
        input.workspaceKey,
        input.workspacePath,
        input.workspaceIdentity ?? null,
        input.leaderSessionId,
        JSON.stringify(policyOverrides),
        status,
        mode,
        leaderState,
        input.leaderStateReason ?? null,
        input.goal ?? null,
        now,
        now,
      );
      return this.getGroupInTx(db, groupId)!;
    });
  }

  private getGroupInTx(db: DatabaseSync, groupId: string): CoordinationGroupRow | null {
    const row = db.prepare(`SELECT * FROM coord_groups WHERE group_id = ?`).get(groupId) as
      | Record<string, unknown>
      | undefined;
    return row ? mapGroup(row) : null;
  }

  async getGroup(groupId: string): Promise<CoordinationGroupRow | null> {
    const db = await this.db();
    return this.getGroupInTx(db, groupId);
  }

  /** 只返回 active 组：结束圆桌转只读历史后，同一组长会话可以被新圆桌复用。 */
  async getGroupByLeader(leaderSessionId: string): Promise<CoordinationGroupRow | null> {
    const db = await this.db();
    const row = db
      .prepare(
        `SELECT * FROM coord_groups WHERE leader_session_id = ? AND status = 'active' LIMIT 1`,
      )
      .get(leaderSessionId) as Record<string, unknown> | undefined;
    return row ? mapGroup(row) : null;
  }

  async listGroups(): Promise<CoordinationGroupRow[]> {
    const db = await this.db();
    const rows = db.prepare(`SELECT * FROM coord_groups ORDER BY created_at ASC`).all() as Array<
      Record<string, unknown>
    >;
    return rows.map(mapGroup);
  }

  async listEnabledGroups(): Promise<CoordinationGroupRow[]> {
    const db = await this.db();
    const rows = db
      .prepare(
        `SELECT * FROM coord_groups WHERE enabled = 1 AND status = 'active' ORDER BY created_at ASC`,
      )
      .all() as Array<Record<string, unknown>>;
    return rows.map(mapGroup);
  }

  /** 结束圆桌：只置状态与结束时间并停用，保留成员/请求/审计行供只读查看。 */
  async endGroup(groupId: string, now?: number): Promise<CoordinationGroupRow> {
    const db = await this.db();
    const at = nowOf(now);
    return this.transaction(db, () => {
      const current = this.getGroupInTx(db, groupId);
      if (!current) throw new CoordinationError("not_found", "组不存在");
      // 结束时递增组授权版本，使所有旧委派在 Host 与 CLI 两侧同时失效。
      db.prepare(
        `UPDATE coord_groups SET status = 'ended', enabled = 0,
           auth_version = auth_version + 1,
           ended_at = COALESCE(ended_at, ?), updated_at = ?
         WHERE group_id = ?`,
      ).run(at, at, groupId);
      return this.getGroupInTx(db, groupId)!;
    });
  }

  async updateLeaderState(
    groupId: string,
    state: CoordinationLeaderState,
    reason: string | null,
    now?: number,
  ): Promise<CoordinationGroupRow> {
    const db = await this.db();
    const at = nowOf(now);
    return this.transaction(db, () => {
      const current = this.getGroupInTx(db, groupId);
      if (!current) throw new CoordinationError("not_found", "组不存在");
      db.prepare(
        `UPDATE coord_groups SET leader_state = ?, leader_state_reason = ?, updated_at = ?
         WHERE group_id = ?`,
      ).run(state, reason, at, groupId);
      return this.getGroupInTx(db, groupId)!;
    });
  }

  /**
   * 查询会话是否被任意启用中的圆桌占用（组长或组员）。
   * 一个会话同时只能接受一桌调度；结束组 enabled=0 不再占用。
   */
  async findActiveOccupancy(
    sessionId: string,
  ): Promise<{ groupId: string; role: "leader" | "member" } | null> {
    const db = await this.db();
    const leaderRow = db
      .prepare(
        `SELECT group_id FROM coord_groups
         WHERE leader_session_id = ? AND enabled = 1 AND status = 'active' LIMIT 1`,
      )
      .get(sessionId) as Record<string, unknown> | undefined;
    if (leaderRow) return { groupId: String(leaderRow.group_id), role: "leader" };
    const memberRow = db
      .prepare(
        `SELECT m.group_id FROM coord_members m
         JOIN coord_groups g ON g.group_id = m.group_id
         WHERE m.session_id = ? AND g.enabled = 1 AND g.status = 'active' LIMIT 1`,
      )
      .get(sessionId) as Record<string, unknown> | undefined;
    if (memberRow) return { groupId: String(memberRow.group_id), role: "member" };
    return null;
  }

  async updateGroup(
    groupId: string,
    patch: { title?: string; enabled?: boolean; policy?: unknown },
    now?: number,
  ): Promise<CoordinationGroupRow> {
    const db = await this.db();
    const at = nowOf(now);
    return this.transaction(db, () => {
      const current = this.getGroupInTx(db, groupId);
      if (!current) throw new CoordinationError("not_found", "组不存在");
      const policyJson =
        patch.policy === undefined
          ? current.policyJson
          : JSON.stringify(validateCoordinationPolicy(patch.policy));
      const nextEnabled = patch.enabled ?? current.enabled;
      // 仅改名不撤权；停用/启用状态变化或策略收紧时递增授权版本，旧委派随之失效。
      const bumpAuthVersion =
        nextEnabled !== current.enabled ||
        (patch.policy !== undefined && policyJson !== current.policyJson);
      db.prepare(
        `UPDATE coord_groups SET title = ?, enabled = ?, policy_json = ?,
           auth_version = auth_version + ?, updated_at = ?
         WHERE group_id = ?`,
      ).run(
        patch.title ?? current.title,
        nextEnabled ? 1 : 0,
        policyJson,
        bumpAuthVersion ? 1 : 0,
        at,
        groupId,
      );
      return this.getGroupInTx(db, groupId)!;
    });
  }

  /** B 阶段暂停/恢复调度：只改暂停态，不递增授权版本（版本管撤权，暂停只管新派发与依赖推进）。 */
  async setGroupPaused(
    groupId: string,
    paused: boolean,
    reason: string | null,
    now?: number,
  ): Promise<CoordinationGroupRow> {
    const db = await this.db();
    const at = nowOf(now);
    return this.transaction(db, () => {
      const current = this.getGroupInTx(db, groupId);
      if (!current) throw new CoordinationError("not_found", "组不存在");
      if (paused) {
        // 幂等：已暂停时不覆盖原 paused_at。
        if (current.pausedAt === null) {
          db.prepare(
            `UPDATE coord_groups SET paused_at = ?, pause_reason = ?, updated_at = ?
             WHERE group_id = ?`,
          ).run(at, reason, at, groupId);
        }
      } else if (current.pausedAt !== null) {
        db.prepare(
          `UPDATE coord_groups SET paused_at = NULL, pause_reason = NULL, updated_at = ?
           WHERE group_id = ?`,
        ).run(at, groupId);
      }
      return this.getGroupInTx(db, groupId)!;
    });
  }

  async deleteGroup(groupId: string): Promise<void> {
    const db = await this.db();
    this.transaction(db, () => {
      const group = this.getGroupInTx(db, groupId);
      if (!group) throw new CoordinationError("not_found", "组不存在");
      if (group.enabled)
        throw new CoordinationError("conflict", "删除前必须先停用该组（enabled=0）");
      db.prepare(`DELETE FROM coord_members WHERE group_id = ?`).run(groupId);
      db.prepare(`DELETE FROM coord_inbox WHERE group_id = ?`).run(groupId);
      db.prepare(`DELETE FROM coord_requests WHERE group_id = ?`).run(groupId);
      db.prepare(`DELETE FROM coord_resources WHERE group_id = ?`).run(groupId);
      db.prepare(`DELETE FROM coord_groups WHERE group_id = ?`).run(groupId);
    });
  }

  async reassignLeader(
    groupId: string,
    leaderSessionId: string,
    now?: number,
  ): Promise<CoordinationGroupRow> {
    const db = await this.db();
    const at = nowOf(now);
    return this.transaction(db, () => {
      const group = this.getGroupInTx(db, groupId);
      if (!group) throw new CoordinationError("not_found", "组不存在");
      const conflict = db
        .prepare(
          `SELECT group_id FROM coord_groups
           WHERE leader_session_id = ? AND group_id != ? AND status = 'active'`,
        )
        .get(leaderSessionId, groupId);
      if (conflict)
        throw new CoordinationError(
          "conflict",
          "该会话已经是另一个进行中圆桌的组长；请先结束另一组或换一个会话",
        );
      // 换人后旧就绪态不能沿用：先复位 not_ready，由调用方发送章程后再更新；
      // 同时递增组授权版本，旧组长名下委派全部失效（调用方随后撤回/停止）。
      db.prepare(
        `UPDATE coord_groups SET leader_session_id = ?, leader_state = 'not_ready',
           leader_state_reason = NULL, auth_version = auth_version + 1, updated_at = ?
         WHERE group_id = ?`,
      ).run(leaderSessionId, at, groupId);
      // 仅清组长侧未发出的批次；target='human' 行绝不动。deferred 行也清旧批键，防换班后把旧
      // command_id 发给新组长（回放开旧 ACK）。
      db.prepare(
        `UPDATE coord_requests
         SET batch_key = NULL, command_id = NULL, batch_message_text = NULL,
             delivery_status = 'pending', updated_at = ?
         WHERE group_id = ? AND target = 'leader' AND status IN ('open','deferred')
           AND delivery_status IN ('pending','sending')`,
      ).run(at, groupId);
      return this.getGroupInTx(db, groupId)!;
    });
  }

  async acquireGroupLease(
    groupId: string,
    ownerToken: string,
    ttlMs: number,
    now?: number,
  ): Promise<boolean> {
    const db = await this.db();
    const at = nowOf(now);
    return this.transaction(db, () => {
      const group = this.getGroupInTx(db, groupId);
      if (!group || !group.enabled) return false;
      const staleBefore = at - ttlMs;
      if (
        group.execOwnerToken !== null &&
        group.execOwnerToken !== ownerToken &&
        (group.execHeartbeatAt === null || group.execHeartbeatAt >= staleBefore)
      ) {
        return false;
      }
      const result = db
        .prepare(
          `UPDATE coord_groups SET exec_owner_token = ?, exec_heartbeat_at = ?
           WHERE group_id = ? AND (exec_owner_token IS NULL OR exec_owner_token = ?
             OR exec_heartbeat_at IS NULL OR exec_heartbeat_at < ?)`,
        )
        .run(ownerToken, at, groupId, ownerToken, staleBefore);
      return Number(result.changes) > 0;
    });
  }

  async renewGroupLease(groupId: string, ownerToken: string, now?: number): Promise<boolean> {
    const db = await this.db();
    const at = nowOf(now);
    const result = db
      .prepare(
        `UPDATE coord_groups SET exec_heartbeat_at = ?
         WHERE group_id = ? AND exec_owner_token = ?`,
      )
      .run(at, groupId, ownerToken);
    return Number(result.changes) > 0;
  }

  async releaseGroupLease(groupId: string, ownerToken: string): Promise<void> {
    const db = await this.db();
    db.prepare(
      `UPDATE coord_groups SET exec_owner_token = NULL, exec_heartbeat_at = NULL
       WHERE group_id = ? AND exec_owner_token = ?`,
    ).run(groupId, ownerToken);
  }

  async isGroupLeaseHeld(
    groupId: string,
    ownerToken: string,
    ttlMs: number,
    now?: number,
  ): Promise<boolean> {
    const db = await this.db();
    const at = nowOf(now);
    const group = this.getGroupInTx(db, groupId);
    return (
      group !== null &&
      group.execOwnerToken === ownerToken &&
      group.execHeartbeatAt !== null &&
      group.execHeartbeatAt >= at - ttlMs
    );
  }

  // ── members ──
  private getMemberInTx(
    db: DatabaseSync,
    groupId: string,
    sessionId: string,
  ): CoordinationMemberRow | null {
    const row = db
      .prepare(`SELECT * FROM coord_members WHERE group_id = ? AND session_id = ?`)
      .get(groupId, sessionId) as Record<string, unknown> | undefined;
    return row ? mapMember(row) : null;
  }

  async getMember(groupId: string, sessionId: string): Promise<CoordinationMemberRow | null> {
    const db = await this.db();
    return this.getMemberInTx(db, groupId, sessionId);
  }

  async listMembers(groupId: string): Promise<CoordinationMemberRow[]> {
    const db = await this.db();
    const rows = db
      .prepare(`SELECT * FROM coord_members WHERE group_id = ? ORDER BY session_id ASC`)
      .all(groupId) as Array<Record<string, unknown>>;
    return rows.map(mapMember);
  }

  async upsertMember(
    groupId: string,
    input: UpsertMemberInput,
    now?: number,
  ): Promise<CoordinationMemberRow> {
    const db = await this.db();
    const at = nowOf(now);
    return this.transaction(db, () => {
      const existing = this.getMemberInTx(db, groupId, input.sessionId);
      if (!existing) {
        const state = input.state ?? "active";
        const enabled = input.enabled ?? true;
        db.prepare(
          `INSERT INTO coord_members(group_id, session_id, batch_label, branch_name, worktree_path,
             owned_paths_json, notify_on_complete, enabled, origin, state, control_mode,
             member_auth_version, disabled_by, reserved_at, registered_at, taken_over_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?)`,
        ).run(
          groupId,
          input.sessionId,
          input.batchLabel ?? null,
          input.branchName ?? null,
          input.worktreePath ?? null,
          input.ownedPaths ? JSON.stringify(input.ownedPaths) : null,
          (input.notifyOnComplete ?? true) ? 1 : 0,
          enabled ? 1 : 0,
          input.origin ?? "human",
          state,
          input.controlMode ?? "auto",
          input.disabledBy !== undefined ? input.disabledBy : enabled ? null : "human",
          input.reservedAt ?? null,
          input.registeredAt !== undefined ? input.registeredAt : state === "active" ? at : null,
          input.takenOverAt ?? null,
          at,
        );
      } else {
        const nextEnabled = input.enabled ?? existing.enabled;
        const nextState = input.state ?? existing.state;
        const nextControlMode = input.controlMode ?? existing.controlMode;
        const nextDisabledBy =
          input.disabledBy !== undefined
            ? input.disabledBy
            : nextEnabled !== existing.enabled
              ? nextEnabled
                ? null
                : "human"
              : existing.disabledBy;
        // 启用状态/控制态/预留态变化都算授权变化：递增成员版本，旧委派随之失效。
        const bump =
          nextEnabled !== existing.enabled ||
          nextControlMode !== existing.controlMode ||
          nextState !== existing.state;
        const nextRegisteredAt =
          input.registeredAt !== undefined
            ? input.registeredAt
            : nextState === "active" && existing.state === "reserved"
              ? at
              : existing.registeredAt;
        db.prepare(
          `UPDATE coord_members SET
             batch_label = ?, branch_name = ?, worktree_path = ?, owned_paths_json = ?,
             notify_on_complete = ?, enabled = ?, origin = ?, state = ?, control_mode = ?,
             member_auth_version = ?, disabled_by = ?, reserved_at = ?, registered_at = ?,
             taken_over_at = ?, updated_at = ?
           WHERE group_id = ? AND session_id = ?`,
        ).run(
          input.batchLabel !== undefined ? input.batchLabel : existing.batchLabel,
          input.branchName !== undefined ? input.branchName : existing.branchName,
          input.worktreePath !== undefined ? input.worktreePath : existing.worktreePath,
          input.ownedPaths !== undefined
            ? input.ownedPaths
              ? JSON.stringify(input.ownedPaths)
              : null
            : existing.ownedPaths.length > 0
              ? JSON.stringify(existing.ownedPaths)
              : null,
          (input.notifyOnComplete ?? existing.notifyOnComplete) ? 1 : 0,
          nextEnabled ? 1 : 0,
          input.origin ?? existing.origin,
          nextState,
          nextControlMode,
          existing.memberAuthVersion + (bump ? 1 : 0),
          nextDisabledBy,
          input.reservedAt !== undefined ? input.reservedAt : existing.reservedAt,
          nextRegisteredAt,
          input.takenOverAt !== undefined ? input.takenOverAt : existing.takenOverAt,
          at,
          groupId,
          input.sessionId,
        );
      }
      return this.getMemberInTx(db, groupId, input.sessionId)!;
    });
  }

  /** B 阶段：预留成员首轮索引可见后转 active，并只写一次 registered_at。 */
  async activateReservedMember(
    groupId: string,
    sessionId: string,
    now?: number,
  ): Promise<CoordinationMemberRow | null> {
    const db = await this.db();
    const at = nowOf(now);
    return this.transaction(db, () => {
      const existing = this.getMemberInTx(db, groupId, sessionId);
      if (!existing || existing.state !== "reserved") return null;
      db.prepare(
        `UPDATE coord_members SET state = 'active', registered_at = COALESCE(registered_at, ?),
           updated_at = ? WHERE group_id = ? AND session_id = ?`,
      ).run(at, at, groupId, sessionId);
      return this.getMemberInTx(db, groupId, sessionId);
    });
  }

  /** B 阶段：接管/交还/收口修改成员控制态与禁用来源，可按需递增成员版本。 */
  async updateMemberControl(
    groupId: string,
    sessionId: string,
    patch: {
      controlMode?: CoordinationMemberControlMode;
      takenOverAt?: number | null;
      disabledBy?: CoordinationMemberDisabledBy | null;
      enabled?: boolean;
      bumpAuthVersion?: boolean;
    },
    now?: number,
  ): Promise<CoordinationMemberRow> {
    const db = await this.db();
    const at = nowOf(now);
    return this.transaction(db, () => {
      const existing = this.getMemberInTx(db, groupId, sessionId);
      if (!existing) throw new CoordinationError("not_found", "组员不在本组");
      const nextControlMode = patch.controlMode ?? existing.controlMode;
      const nextEnabled = patch.enabled ?? existing.enabled;
      const nextDisabledBy =
        patch.disabledBy !== undefined ? patch.disabledBy : existing.disabledBy;
      const bump = patch.bumpAuthVersion === true;
      db.prepare(
        `UPDATE coord_members SET control_mode = ?, taken_over_at = ?, disabled_by = ?,
           enabled = ?, member_auth_version = ?, updated_at = ?
         WHERE group_id = ? AND session_id = ?`,
      ).run(
        nextControlMode,
        patch.takenOverAt !== undefined ? patch.takenOverAt : existing.takenOverAt,
        nextDisabledBy,
        nextEnabled ? 1 : 0,
        existing.memberAuthVersion + (bump ? 1 : 0),
        at,
        groupId,
        sessionId,
      );
      return this.getMemberInTx(db, groupId, sessionId)!;
    });
  }

  /**
   * 按成员会话查活跃组成员身份：供 bridgeDelegationCheck 判断「无委派记录的统筹命令」
   * 是否仍属于某活跃组成员，以及是否被暂停/接管/停用。
   */
  async findActiveMembership(sessionId: string): Promise<{
    group: CoordinationGroupRow;
    member: CoordinationMemberRow;
  } | null> {
    const db = await this.db();
    const row = db
      .prepare(
        `SELECT g.group_id AS member_group_id FROM coord_members m
         JOIN coord_groups g ON g.group_id = m.group_id
         WHERE m.session_id = ? AND g.enabled = 1 AND g.status = 'active'
         ORDER BY g.created_at ASC LIMIT 1`,
      )
      .get(sessionId) as Record<string, unknown> | undefined;
    if (!row) return null;
    const groupId = String(row.member_group_id);
    const group = this.getGroupInTx(db, groupId);
    const member = this.getMemberInTx(db, groupId, sessionId);
    if (!group || !member) return null;
    return { group, member };
  }

  async removeMember(groupId: string, sessionId: string): Promise<boolean> {
    const db = await this.db();
    const result = db
      .prepare(`DELETE FROM coord_members WHERE group_id = ? AND session_id = ?`)
      .run(groupId, sessionId);
    return Number(result.changes) > 0;
  }

  async updateMemberMetadata(
    groupId: string,
    sessionId: string,
    patch: {
      enabled?: boolean;
      batchLabel?: string;
      notifyOnComplete?: boolean;
      disabledBy?: CoordinationMemberDisabledBy | null;
      bumpAuthVersion?: boolean;
    },
    now?: number,
  ): Promise<CoordinationMemberRow> {
    const db = await this.db();
    const at = nowOf(now);
    return this.transaction(db, () => {
      const existing = this.getMemberInTx(db, groupId, sessionId);
      if (!existing) throw new CoordinationError("not_found", "组员不在本组");
      const nextEnabled = patch.enabled ?? existing.enabled;
      const enabledChanged = nextEnabled !== existing.enabled;
      const nextDisabledBy =
        patch.disabledBy !== undefined
          ? patch.disabledBy
          : enabledChanged
            ? nextEnabled
              ? null
              : existing.disabledBy
            : existing.disabledBy;
      const bump = patch.bumpAuthVersion === true || enabledChanged;
      db.prepare(
        `UPDATE coord_members SET batch_label = ?, notify_on_complete = ?, enabled = ?,
           disabled_by = ?, member_auth_version = ?, updated_at = ?
         WHERE group_id = ? AND session_id = ?`,
      ).run(
        patch.batchLabel !== undefined ? patch.batchLabel : existing.batchLabel,
        (patch.notifyOnComplete ?? existing.notifyOnComplete) ? 1 : 0,
        nextEnabled ? 1 : 0,
        nextDisabledBy,
        existing.memberAuthVersion + (bump ? 1 : 0),
        at,
        groupId,
        sessionId,
      );
      return this.getMemberInTx(db, groupId, sessionId)!;
    });
  }

  async disableMember(groupId: string, sessionId: string, now?: number): Promise<void> {
    const db = await this.db();
    // 会话不存在时停用成员：同时递增成员版本，避免旧委派继续被放行。
    db.prepare(
      `UPDATE coord_members SET enabled = 0, member_auth_version = member_auth_version + 1,
         updated_at = ? WHERE group_id = ? AND session_id = ?`,
    ).run(nowOf(now), groupId, sessionId);
  }

  async updateMemberObservation(
    groupId: string,
    sessionId: string,
    observation: {
      phase?: string | null;
      outcome?: string | null;
      pendingSummaryJson?: string | null;
      lastEventSequence?: number;
      lastSeenAt?: number;
    },
    now?: number,
  ): Promise<void> {
    const db = await this.db();
    const at = nowOf(now);
    this.transaction(db, () => {
      const existing = this.getMemberInTx(db, groupId, sessionId);
      if (!existing) return;
      db.prepare(
        `UPDATE coord_members SET last_phase = ?, last_outcome = ?, last_pending_summary_json = ?,
           last_event_sequence = ?, last_seen_at = ?, updated_at = ?
         WHERE group_id = ? AND session_id = ?`,
      ).run(
        observation.phase !== undefined ? observation.phase : existing.lastPhase,
        observation.outcome !== undefined ? observation.outcome : existing.lastOutcome,
        observation.pendingSummaryJson !== undefined
          ? observation.pendingSummaryJson
          : existing.lastPendingSummaryJson,
        observation.lastEventSequence !== undefined
          ? observation.lastEventSequence
          : existing.lastEventSequence,
        observation.lastSeenAt !== undefined ? observation.lastSeenAt : existing.lastSeenAt,
        at,
        groupId,
        sessionId,
      );
    });
  }

  /**
   * 带租约门禁的观察记录写入：在同一个事务里复核持租与心跳，非持租窗口不得改成员观察行。
   * 多窗口同时打开同一工作区时，只有持有组租约的窗口能推进状态，避免互相覆盖 lastPhase 等业务事实。
   */
  async updateMemberObservationIfLeaseHeld(
    groupId: string,
    sessionId: string,
    observation: {
      phase?: string | null;
      outcome?: string | null;
      pendingSummaryJson?: string | null;
      lastEventSequence?: number;
      lastSeenAt?: number;
    },
    lease: { ownerToken: string; ttlMs: number; now?: number },
  ): Promise<boolean> {
    const db = await this.db();
    const at = nowOf(lease.now);
    return this.transaction(db, () => {
      const group = this.getGroupInTx(db, groupId);
      if (
        !group ||
        !group.enabled ||
        group.status !== "active" ||
        group.execOwnerToken !== lease.ownerToken ||
        group.execHeartbeatAt === null ||
        group.execHeartbeatAt < at - lease.ttlMs
      ) {
        return false;
      }
      const existing = this.getMemberInTx(db, groupId, sessionId);
      if (!existing) return false;
      db.prepare(
        `UPDATE coord_members SET last_phase = ?, last_outcome = ?, last_pending_summary_json = ?,
           last_event_sequence = ?, last_seen_at = ?, updated_at = ?
         WHERE group_id = ? AND session_id = ?`,
      ).run(
        observation.phase !== undefined ? observation.phase : existing.lastPhase,
        observation.outcome !== undefined ? observation.outcome : existing.lastOutcome,
        observation.pendingSummaryJson !== undefined
          ? observation.pendingSummaryJson
          : existing.lastPendingSummaryJson,
        observation.lastEventSequence !== undefined
          ? observation.lastEventSequence
          : existing.lastEventSequence,
        observation.lastSeenAt !== undefined ? observation.lastSeenAt : existing.lastSeenAt,
        at,
        groupId,
        sessionId,
      );
      return true;
    });
  }

  async preDeductMemberSendQuota(
    groupId: string,
    sessionId: string,
    delivery: "queue" | "guide",
    policy: CoordinationPolicy,
    now?: number,
  ): Promise<PreDeductMemberSendResult> {
    const db = await this.db();
    const at = nowOf(now);
    return this.transaction(db, () => {
      const member = this.getMemberInTx(db, groupId, sessionId);
      if (!member) return { ok: false, reason: "not_found" as const };
      if (!member.enabled) return { ok: false, reason: "disabled" as const };
      if (
        member.lastCoordSentAt !== null &&
        at - member.lastCoordSentAt < policy.memberSendCooldownMs
      )
        return { ok: false, reason: "cooldown" as const };
      let windowStart = member.sendWindowStartAt;
      let sendCount = member.sendWindowCount;
      let guideCount = member.guideWindowCount;
      if (windowStart === null || at - windowStart >= 60 * 60_000) {
        windowStart = at;
        sendCount = 0;
        guideCount = 0;
      }
      if (sendCount >= policy.memberSendHourlyMax) return { ok: false, reason: "hourly" as const };
      if (delivery === "guide" && guideCount >= policy.guideHourlyMax)
        return { ok: false, reason: "guide_hourly" as const };
      db.prepare(
        `UPDATE coord_members SET send_window_start_at = ?, send_window_count = ?,
           guide_window_count = ?, last_coord_sent_at = ?, updated_at = ?
         WHERE group_id = ? AND session_id = ?`,
      ).run(
        windowStart,
        sendCount + 1,
        guideCount + (delivery === "guide" ? 1 : 0),
        at,
        at,
        groupId,
        sessionId,
      );
      return { ok: true, member: { ...member, lastCoordSentAt: at } };
    });
  }
}
