import { randomUUID } from "node:crypto";
import { CoordinationError } from "#src/session-coordination/errors.js";
import {
  SEVERITY_RANK,
  mapRecipe,
  mapRequest,
  mapResource,
  mapWorkOrder,
  nowOf,
  requestColumns,
  safeJson,
  truncate,
  type CoordinationDecisionInput,
  type CoordinationRecipeRow,
  type CoordinationRequestRow,
  type CoordinationResourceRow,
  type CoordinationWorkOrderRow,
} from "#src/session-coordination/repo/entities.js";
import { CoordinationRequestsBase } from "#src/session-coordination/repo/requests.js";

export class CoordinationBatchesBase extends CoordinationRequestsBase {
  async listUnsentBatches(groupId: string): Promise<
    Array<{
      batchKey: string;
      commandId: string;
      messageText: string;
      rows: CoordinationRequestRow[];
    }>
  > {
    const db = await this.db();
    const rows = db
      .prepare(
        `SELECT ${requestColumns()} FROM coord_requests
         WHERE group_id = ? AND target = 'leader' AND delivery_status IN ('pending','sending')
           AND batch_key IS NOT NULL
         ORDER BY batch_key ASC, created_at ASC`,
      )
      .all(groupId) as Array<Record<string, unknown>>;
    const byBatch = new Map<string, CoordinationRequestRow[]>();
    for (const raw of rows) {
      const row = mapRequest(raw);
      if (!row.batchKey) continue;
      const list = byBatch.get(row.batchKey) ?? [];
      list.push(row);
      byBatch.set(row.batchKey, list);
    }
    const batches: Array<{
      batchKey: string;
      commandId: string;
      messageText: string;
      rows: CoordinationRequestRow[];
    }> = [];
    for (const [batchKey, list] of byBatch) {
      const first = list.find((row) => row.commandId && row.batchMessageText) ?? list[0]!;
      if (!first.commandId || !first.batchMessageText) continue;
      batches.push({
        batchKey,
        commandId: first.commandId,
        messageText: first.batchMessageText,
        rows: list,
      });
    }
    return batches;
  }

  async closeResolvedBatch(batchKey: string, groupId: string, now?: number): Promise<void> {
    const db = await this.db();
    db.prepare(
      `UPDATE coord_requests SET delivery_status = 'sent', updated_at = ?
       WHERE group_id = ? AND target = 'leader' AND batch_key = ?
         AND delivery_status IN ('sending','pending')`,
    ).run(nowOf(now), groupId, batchKey);
  }

  async markBatchSending(batchKey: string, groupId: string, now?: number): Promise<number> {
    const db = await this.db();
    const at = nowOf(now);
    const result = db
      .prepare(
        `UPDATE coord_requests SET delivery_status = 'sending',
           dispatch_attempts = dispatch_attempts + 1,
           dispatched_at = COALESCE(dispatched_at, ?), updated_at = ?
         WHERE group_id = ? AND target = 'leader' AND batch_key = ? AND status = 'open'`,
      )
      .run(at, at, groupId, batchKey);
    return Number(result.changes);
  }

  async markBatchAccepted(batchKey: string, groupId: string, now?: number): Promise<void> {
    const db = await this.db();
    const at = nowOf(now);
    db.prepare(
      `UPDATE coord_requests SET delivery_status = 'sent', dispatched_at = ?,
         first_dispatched_at = COALESCE(first_dispatched_at, ?), updated_at = ?
       WHERE group_id = ? AND target = 'leader' AND batch_key = ?`,
    ).run(at, at, at, groupId, batchKey);
  }

  async markBatchFailed(batchKey: string, groupId: string, now?: number): Promise<void> {
    const db = await this.db();
    db.prepare(
      `UPDATE coord_requests SET delivery_status = 'pending', updated_at = ?
       WHERE group_id = ? AND target = 'leader' AND batch_key = ?`,
    ).run(nowOf(now), groupId, batchKey);
  }

  async batchFirstAttemptAt(batchKey: string, groupId: string): Promise<number | null> {
    const db = await this.db();
    const row = db
      .prepare(
        `SELECT MIN(dispatched_at) AS first_attempt FROM coord_requests
         WHERE group_id = ? AND target = 'leader' AND batch_key = ?`,
      )
      .get(groupId, batchKey) as { first_attempt: number | null } | undefined;
    return row?.first_attempt == null ? null : Number(row.first_attempt);
  }

  async listNewLeaderRequests(groupId: string, limit = 5): Promise<CoordinationRequestRow[]> {
    const db = await this.db();
    const rows = db
      .prepare(
        `SELECT ${requestColumns()} FROM coord_requests
         WHERE group_id = ? AND target = 'leader' AND batch_key IS NULL
           AND delivery_status = 'pending' AND status = 'open'`,
      )
      .all(groupId) as Array<Record<string, unknown>>;
    const sorted = rows.map(mapRequest).sort((a, b) => {
      const rankDiff = (SEVERITY_RANK[a.severity] ?? 9) - (SEVERITY_RANK[b.severity] ?? 9);
      if (rankDiff !== 0) return rankDiff;
      return a.createdAt - b.createdAt;
    });
    return sorted.slice(0, limit);
  }

  async packBatch(input: {
    groupId: string;
    requestIds: string[];
    batchKey: string;
    commandId: string;
    messageText: string;
    now?: number;
  }): Promise<number> {
    const db = await this.db();
    const at = nowOf(input.now);
    return this.transaction(db, () => {
      let changed = 0;
      const update = db.prepare(
        `UPDATE coord_requests SET batch_key = ?, command_id = ?, batch_message_text = ?,
           delivery_status = 'sending', dispatch_attempts = dispatch_attempts + 1,
           dispatched_at = COALESCE(dispatched_at, ?), updated_at = ?
         WHERE request_id = ? AND group_id = ? AND target = 'leader'
           AND batch_key IS NULL AND status = 'open' AND delivery_status = 'pending'`,
      );
      for (const requestId of input.requestIds) {
        const result = update.run(
          input.batchKey,
          input.commandId,
          input.messageText,
          at,
          at,
          requestId,
          input.groupId,
        );
        changed += Number(result.changes);
      }
      return changed;
    });
  }

  async listSentOpenRequests(groupId: string): Promise<CoordinationRequestRow[]> {
    const db = await this.db();
    const rows = db
      .prepare(
        `SELECT ${requestColumns()} FROM coord_requests
         WHERE group_id = ? AND target = 'leader' AND status = 'open'
           AND delivery_status = 'sent' AND first_dispatched_at IS NOT NULL
         ORDER BY first_dispatched_at ASC, created_at ASC`,
      )
      .all(groupId) as Array<Record<string, unknown>>;
    return rows.map(mapRequest);
  }

  async setReminderSnapshot(
    requestIds: string[],
    commandId: string,
    messageText: string,
    now?: number,
  ): Promise<void> {
    const db = await this.db();
    const at = nowOf(now);
    this.transaction(db, () => {
      const update = db.prepare(
        `UPDATE coord_requests SET reminder_command_id = ?, reminder_message_text = ?, updated_at = ?
         WHERE request_id = ? AND target = 'leader' AND status = 'open'`,
      );
      for (const requestId of requestIds) update.run(commandId, messageText, at, requestId);
    });
  }

  async markReminderSent(requestIds: string[], now?: number): Promise<void> {
    const db = await this.db();
    const at = nowOf(now);
    this.transaction(db, () => {
      const update = db.prepare(
        `UPDATE coord_requests SET reminder_count = 1, updated_at = ?
         WHERE request_id = ? AND target = 'leader'`,
      );
      for (const requestId of requestIds) update.run(at, requestId);
    });
  }

  async markTurnCompletedForCommand(
    leaderSessionId: string,
    commandId: string,
    now?: number,
  ): Promise<void> {
    const db = await this.db();
    const at = nowOf(now);
    db.prepare(
      `UPDATE coord_requests SET last_turn_completed_at = ?, updated_at = ?
       WHERE command_id = ? AND target = 'leader' AND status IN ('open','deferred')`,
    ).run(at, at, commandId);
    db.prepare(
      `UPDATE coord_requests SET last_turn_completed_at = ?, updated_at = ?
       WHERE reminder_command_id = ? AND target = 'leader' AND status IN ('open','deferred')`,
    ).run(at, at, commandId);
  }

  async hasOpenHumanRequestByDedupe(groupId: string, dedupeOpenKey: string): Promise<boolean> {
    const db = await this.db();
    const row = db
      .prepare(
        `SELECT 1 AS found FROM coord_requests
         WHERE group_id = ? AND target = 'human' AND dedupe_open_key = ?
           AND status IN ('open','deferred') LIMIT 1`,
      )
      .get(groupId, dedupeOpenKey);
    return Boolean(row);
  }

  async countHumanUrgentInLastHour(groupId: string, now?: number): Promise<number> {
    const db = await this.db();
    const row = db
      .prepare(
        `SELECT COUNT(*) AS count FROM coord_requests
         WHERE group_id = ? AND target = 'human' AND kind = 'escalation'
           AND payload_json LIKE '%"urgent":true%' AND created_at >= ?`,
      )
      .get(groupId, nowOf(now) - 60 * 60_000) as { count: number };
    return Number(row.count ?? 0);
  }

  // ── decisions ──
  async insertDecision(input: CoordinationDecisionInput): Promise<string> {
    const db = await this.db();
    const decisionId = `dec_${randomUUID()}`;
    db.prepare(
      `INSERT INTO coord_decisions(decision_id, group_id, actor_kind, actor_session_id, tool_name,
         args_json, rationale, result_code, result_summary, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      decisionId,
      input.groupId,
      input.actorKind,
      input.actorSessionId ?? null,
      input.toolName,
      safeJson(input.args, 4_000),
      truncate(input.rationale, 1_000),
      input.resultCode,
      truncate(input.resultSummary, 1_000),
      nowOf(input.createdAt),
    );
    return decisionId;
  }

  // ── recipes（P1 仅 Repo 读写与参数校验，不暴露人类 RPC） ──
  async upsertRecipe(input: {
    recipeId: string;
    kind: string;
    workspaceKey: string;
    displayName: string;
    argvTemplate: unknown;
    artifactSteps?: unknown;
    cwdTemplate: string;
    paramSchema: unknown;
    timeoutMs: number;
    env?: unknown;
    resultParser?: string;
    enabled?: boolean;
    createdBy?: string;
    now?: number;
  }): Promise<CoordinationRecipeRow> {
    const db = await this.db();
    const at = nowOf(input.now);
    return this.transaction(db, () => {
      const existing = db
        .prepare(`SELECT * FROM coord_recipes WHERE recipe_id = ?`)
        .get(input.recipeId) as Record<string, unknown> | undefined;
      if (existing) {
        db.prepare(
          `UPDATE coord_recipes SET kind = ?, workspace_key = ?, display_name = ?,
             argv_template_json = ?, artifact_steps_json = ?, cwd_template = ?,
             param_schema_json = ?, timeout_ms = ?, env_json = ?, result_parser = ?,
             enabled = ?, updated_at = ?
           WHERE recipe_id = ?`,
        ).run(
          input.kind,
          input.workspaceKey,
          input.displayName,
          JSON.stringify(input.argvTemplate),
          input.artifactSteps === undefined ? null : JSON.stringify(input.artifactSteps),
          input.cwdTemplate,
          JSON.stringify(input.paramSchema ?? {}),
          input.timeoutMs,
          input.env === undefined ? null : JSON.stringify(input.env),
          input.resultParser ?? "exit_code",
          (input.enabled ?? true) ? 1 : 0,
          at,
          input.recipeId,
        );
      } else {
        db.prepare(
          `INSERT INTO coord_recipes(recipe_id, kind, workspace_key, display_name,
             argv_template_json, artifact_steps_json, cwd_template, param_schema_json, timeout_ms,
             env_json, result_parser, enabled, created_by, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ).run(
          input.recipeId,
          input.kind,
          input.workspaceKey,
          input.displayName,
          JSON.stringify(input.argvTemplate),
          input.artifactSteps === undefined ? null : JSON.stringify(input.artifactSteps),
          input.cwdTemplate,
          JSON.stringify(input.paramSchema ?? {}),
          input.timeoutMs,
          input.env === undefined ? null : JSON.stringify(input.env),
          input.resultParser ?? "exit_code",
          (input.enabled ?? true) ? 1 : 0,
          input.createdBy ?? "human",
          at,
          at,
        );
      }
      const row = db
        .prepare(`SELECT * FROM coord_recipes WHERE recipe_id = ?`)
        .get(input.recipeId) as Record<string, unknown>;
      return mapRecipe(row);
    });
  }

  async getRecipe(recipeId: string): Promise<CoordinationRecipeRow | null> {
    const db = await this.db();
    const row = db.prepare(`SELECT * FROM coord_recipes WHERE recipe_id = ?`).get(recipeId) as
      | Record<string, unknown>
      | undefined;
    return row ? mapRecipe(row) : null;
  }

  async listRecipes(workspaceKey?: string): Promise<CoordinationRecipeRow[]> {
    const db = await this.db();
    const rows = (
      workspaceKey
        ? db
            .prepare(`SELECT * FROM coord_recipes WHERE workspace_key = ? ORDER BY recipe_id ASC`)
            .all(workspaceKey)
        : db.prepare(`SELECT * FROM coord_recipes ORDER BY recipe_id ASC`).all()
    ) as Array<Record<string, unknown>>;
    return rows.map(mapRecipe);
  }

  async setRecipeEnabled(
    recipeId: string,
    enabled: boolean,
    now?: number,
  ): Promise<CoordinationRecipeRow> {
    const db = await this.db();
    db.prepare(`UPDATE coord_recipes SET enabled = ?, updated_at = ? WHERE recipe_id = ?`).run(
      enabled ? 1 : 0,
      nowOf(now),
      recipeId,
    );
    const row = db.prepare(`SELECT * FROM coord_recipes WHERE recipe_id = ?`).get(recipeId) as
      | Record<string, unknown>
      | undefined;
    if (!row) throw new CoordinationError("not_found", "配方不存在");
    return mapRecipe(row);
  }

  // ── resources / work orders（P1 只读展示；执行器 P2 接入） ──
  async listResourceLocks(): Promise<CoordinationResourceRow[]> {
    const db = await this.db();
    const rows = db
      .prepare(`SELECT * FROM coord_resources ORDER BY resource_key ASC`)
      .all() as Array<Record<string, unknown>>;
    return rows.map(mapResource);
  }

  async listRecentWorkOrders(groupId: string, limit = 10): Promise<CoordinationWorkOrderRow[]> {
    const db = await this.db();
    const rows = db
      .prepare(
        `SELECT * FROM coord_work_orders WHERE group_id = ?
         ORDER BY created_at DESC LIMIT ?`,
      )
      .all(groupId, Math.min(Math.max(limit, 1), 50)) as Array<Record<string, unknown>>;
    return rows.map(mapWorkOrder);
  }

  async listActiveWorkOrdersForMember(
    groupId: string,
    sessionId: string,
  ): Promise<CoordinationWorkOrderRow[]> {
    const db = await this.db();
    const rows = db
      .prepare(
        `SELECT * FROM coord_work_orders
         WHERE group_id = ? AND status IN ('queued','running') AND params_json LIKE ?
         ORDER BY created_at DESC LIMIT 20`,
      )
      .all(groupId, `%"sessionId":"${sessionId.replace(/"/g, '\\"')}"%`) as Array<
      Record<string, unknown>
    >;
    return rows.map(mapWorkOrder);
  }

  /** 测试与人类管理查询用：按 request 查询最近审计。 */
  async listDecisions(groupId: string, limit = 50): Promise<Array<Record<string, unknown>>> {
    const db = await this.db();
    return db
      .prepare(`SELECT * FROM coord_decisions WHERE group_id = ? ORDER BY created_at DESC LIMIT ?`)
      .all(groupId, Math.min(Math.max(limit, 1), 200)) as Array<Record<string, unknown>>;
  }
}
