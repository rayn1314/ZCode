import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { CoordinationError } from "#src/session-coordination/errors.js";
import {
  validateCoordinationPolicy,
  type CoordinationPolicy,
} from "#src/session-coordination/policy.js";
import {
  CoordinationEntitiesBase,
  mapGroup,
  mapMember,
  nowOf,
  type CoordinationGroupRow,
  type CoordinationMemberRow,
  type PreDeductMemberSendResult,
  type UpsertMemberInput,
} from "#src/session-coordination/repo/entities.js";

export class CoordinationGroupsBase extends CoordinationEntitiesBase {
  // ── groups ──
  async createGroup(input: {
    groupId?: string;
    title: string;
    workspaceKey: string;
    workspacePath: string;
    workspaceIdentity?: string | null;
    leaderSessionId: string;
    policy?: unknown;
    now?: number;
  }): Promise<CoordinationGroupRow> {
    const db = await this.db();
    const now = nowOf(input.now);
    const policyOverrides = validateCoordinationPolicy(input.policy ?? {});
    const groupId = input.groupId ?? `group_${randomUUID()}`;
    return this.transaction(db, () => {
      const existing = db
        .prepare(`SELECT group_id FROM coord_groups WHERE leader_session_id = ? AND group_id != ?`)
        .get(input.leaderSessionId, groupId);
      if (existing)
        throw new CoordinationError(
          "conflict",
          "该会话已经是另一个组的组长；一个会话全库至多当一个组的组长",
        );
      db.prepare(
        `INSERT INTO coord_groups(group_id, title, workspace_key, workspace_path, workspace_identity,
          enabled, leader_session_id, policy_json, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, 1, ?, ?, ?, ?)`,
      ).run(
        groupId,
        input.title,
        input.workspaceKey,
        input.workspacePath,
        input.workspaceIdentity ?? null,
        input.leaderSessionId,
        JSON.stringify(policyOverrides),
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

  async getGroupByLeader(leaderSessionId: string): Promise<CoordinationGroupRow | null> {
    const db = await this.db();
    const row = db
      .prepare(`SELECT * FROM coord_groups WHERE leader_session_id = ?`)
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
      .prepare(`SELECT * FROM coord_groups WHERE enabled = 1 ORDER BY created_at ASC`)
      .all() as Array<Record<string, unknown>>;
    return rows.map(mapGroup);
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
      db.prepare(
        `UPDATE coord_groups SET title = ?, enabled = ?, policy_json = ?, updated_at = ?
         WHERE group_id = ?`,
      ).run(
        patch.title ?? current.title,
        (patch.enabled ?? current.enabled) ? 1 : 0,
        policyJson,
        at,
        groupId,
      );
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
        .prepare(`SELECT group_id FROM coord_groups WHERE leader_session_id = ? AND group_id != ?`)
        .get(leaderSessionId, groupId);
      if (conflict)
        throw new CoordinationError(
          "conflict",
          "该会话已经是另一个组的组长；请先解除另一组或换一个会话",
        );
      db.prepare(
        `UPDATE coord_groups SET leader_session_id = ?, updated_at = ? WHERE group_id = ?`,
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
        db.prepare(
          `INSERT INTO coord_members(group_id, session_id, batch_label, branch_name, worktree_path,
             owned_paths_json, notify_on_complete, enabled, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ).run(
          groupId,
          input.sessionId,
          input.batchLabel ?? null,
          input.branchName ?? null,
          input.worktreePath ?? null,
          input.ownedPaths ? JSON.stringify(input.ownedPaths) : null,
          (input.notifyOnComplete ?? true) ? 1 : 0,
          (input.enabled ?? true) ? 1 : 0,
          at,
        );
      } else {
        db.prepare(
          `UPDATE coord_members SET
             batch_label = ?, branch_name = ?, worktree_path = ?, owned_paths_json = ?,
             notify_on_complete = ?, enabled = ?, updated_at = ?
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
          (input.enabled ?? existing.enabled) ? 1 : 0,
          at,
          groupId,
          input.sessionId,
        );
      }
      return this.getMemberInTx(db, groupId, input.sessionId)!;
    });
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
    patch: { enabled?: boolean; batchLabel?: string; notifyOnComplete?: boolean },
    now?: number,
  ): Promise<CoordinationMemberRow> {
    const db = await this.db();
    const at = nowOf(now);
    return this.transaction(db, () => {
      const existing = this.getMemberInTx(db, groupId, sessionId);
      if (!existing) throw new CoordinationError("not_found", "组员不在本组");
      db.prepare(
        `UPDATE coord_members SET batch_label = ?, notify_on_complete = ?, enabled = ?, updated_at = ?
         WHERE group_id = ? AND session_id = ?`,
      ).run(
        patch.batchLabel !== undefined ? patch.batchLabel : existing.batchLabel,
        (patch.notifyOnComplete ?? existing.notifyOnComplete) ? 1 : 0,
        (patch.enabled ?? existing.enabled) ? 1 : 0,
        at,
        groupId,
        sessionId,
      );
      return this.getMemberInTx(db, groupId, sessionId)!;
    });
  }

  async disableMember(groupId: string, sessionId: string, now?: number): Promise<void> {
    const db = await this.db();
    db.prepare(
      `UPDATE coord_members SET enabled = 0, updated_at = ? WHERE group_id = ? AND session_id = ?`,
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
