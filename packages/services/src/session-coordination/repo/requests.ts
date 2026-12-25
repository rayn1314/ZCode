import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { CoordinationError } from "#src/session-coordination/errors.js";
import {
  DEFAULT_COORDINATION_POLICY,
  type CoordinationPolicy,
} from "#src/session-coordination/policy.js";
import {
  DEFERRED_MAX_MS,
  EPISODE_WINDOW_MS,
  mapInbox,
  mapRequest,
  nowOf,
  parseJson,
  previousOccurrenceCount,
  requestColumns,
  safeJson,
  truncate,
  type AckLeaderItem,
  type AckLeaderResult,
  type CoordinationInboxRow,
  type CoordinationRequestRow,
  type CoordinationRequestTarget,
  type InsertHumanRequestInput,
  type InsertHumanRequestResult,
  type InsertInboxCardInput,
  type InsertLeaderRequestInput,
  type InsertLeaderRequestResult,
} from "#src/session-coordination/repo/entities.js";
import { CoordinationInboxBase } from "#src/session-coordination/repo/inbox.js";

export class CoordinationRequestsBase extends CoordinationInboxBase {
  // ── requests ──
  private getRequestInTx(db: DatabaseSync, requestId: string): CoordinationRequestRow | null {
    const row = db
      .prepare(`SELECT ${requestColumns()} FROM coord_requests WHERE request_id = ?`)
      .get(requestId) as Record<string, unknown> | undefined;
    return row ? mapRequest(row) : null;
  }

  async getRequest(requestId: string): Promise<CoordinationRequestRow | null> {
    const db = await this.db();
    return this.getRequestInTx(db, requestId);
  }

  private insertHumanRequestInTx(
    db: DatabaseSync,
    groupId: string,
    input: InsertHumanRequestInput,
    at: number,
  ): InsertHumanRequestResult {
    if (input.dedupeOpenKey) {
      const existing = db
        .prepare(
          `SELECT ${requestColumns()} FROM coord_requests
           WHERE group_id = ? AND dedupe_open_key = ? AND status IN ('open','deferred')`,
        )
        .get(groupId, input.dedupeOpenKey) as Record<string, unknown> | undefined;
      if (existing) {
        const row = mapRequest(existing);
        db.prepare(
          `UPDATE coord_requests SET occurrence_count = occurrence_count + 1, updated_at = ?
           WHERE request_id = ?`,
        ).run(at, row.requestId);
        return {
          requestId: row.requestId,
          created: false,
          merged: true,
          row: this.getRequestInTx(db, row.requestId)!,
        };
      }
    }
    const requestId = `req_${randomUUID()}`;
    db.prepare(
      `INSERT INTO coord_requests(request_id, group_id, target, kind, category, severity,
         dedupe_open_key, fingerprint, occurrence_count, session_id, title, payload_json, status,
         delivery_status, first_dispatched_at, created_at, updated_at)
       VALUES (?, ?, 'human', ?, ?, ?, ?, ?, 1, ?, ?, ?, 'open', 'sent', NULL, ?, ?)`,
    ).run(
      requestId,
      groupId,
      input.kind,
      input.category ?? null,
      input.severity ?? "warn",
      input.dedupeOpenKey ?? null,
      input.fingerprint ?? null,
      input.sessionId ?? null,
      input.title,
      safeJson(input.payload, 16_000),
      at,
      at,
    );
    return {
      requestId,
      created: true,
      merged: false,
      row: this.getRequestInTx(db, requestId)!,
    };
  }

  async insertHumanRequest(
    groupId: string,
    input: InsertHumanRequestInput,
  ): Promise<InsertHumanRequestResult> {
    const db = await this.db();
    const at = nowOf(input.now);
    return this.transaction(db, () => this.insertHumanRequestInTx(db, groupId, input, at));
  }

  async insertLeaderRequest(
    groupId: string,
    input: InsertLeaderRequestInput,
    policy: CoordinationPolicy = DEFAULT_COORDINATION_POLICY,
  ): Promise<InsertLeaderRequestResult> {
    const db = await this.db();
    const at = nowOf(input.now);
    const dedupeKey = input.dedupeOpenKey ?? `req:${input.fingerprint}`;
    return this.transaction(db, () => {
      if (dedupeKey) {
        const existing = db
          .prepare(
            `SELECT ${requestColumns()} FROM coord_requests
             WHERE group_id = ? AND dedupe_open_key = ? AND status IN ('open','deferred')`,
          )
          .get(groupId, dedupeKey) as Record<string, unknown> | undefined;
        if (existing) {
          const row = mapRequest(existing);
          db.prepare(
            `UPDATE coord_requests SET occurrence_count = occurrence_count + 1, title = ?,
               payload_json = ?, updated_at = ?
             WHERE request_id = ?`,
          ).run(input.title, safeJson(input.payload, 16_000), at, row.requestId);
          return {
            status: "merged" as const,
            requestId: row.requestId,
            row: this.getRequestInTx(db, row.requestId)!,
          };
        }
      }
      const openCount = db
        .prepare(
          `SELECT COUNT(*) AS count FROM coord_requests
           WHERE group_id = ? AND target = 'leader' AND status IN ('open','deferred')`,
        )
        .get(groupId) as { count: number };
      if (
        Number(openCount.count ?? 0) >= policy.maxOpenLeaderRequests &&
        input.severity !== "critical"
      ) {
        const inbox = this.insertInboxCardInTx(db, groupId, {
          kind: input.kind,
          severity: input.severity,
          fingerprint: input.fingerprint,
          sessionId: input.sessionId ?? null,
          title: input.title,
          body: { downgraded: "max_open_leader_requests", payload: input.payload },
          now: at,
        });
        return { status: "downgraded_to_inbox" as const, inboxId: inbox.inboxId };
      }
      const requestId = `req_${randomUUID()}`;
      db.prepare(
        `INSERT INTO coord_requests(request_id, group_id, target, kind, category, severity,
           dedupe_open_key, fingerprint, occurrence_count, session_id, title, payload_json, status,
           delivery_status, dispatch_attempts, reminder_count, created_at, updated_at)
         VALUES (?, ?, 'leader', ?, ?, ?, ?, ?, 1, ?, ?, ?, 'open', 'pending', 0, 0, ?, ?)`,
      ).run(
        requestId,
        groupId,
        input.kind,
        input.category ?? null,
        input.severity,
        dedupeKey,
        input.fingerprint,
        input.sessionId ?? null,
        input.title,
        safeJson(input.payload, 16_000),
        at,
        at,
      );
      return {
        status: "created" as const,
        requestId,
        row: this.getRequestInTx(db, requestId)!,
      };
    });
  }

  private insertInboxCardInTx(
    db: DatabaseSync,
    groupId: string,
    input: InsertInboxCardInput,
  ): { inboxId: string; created: boolean; row: CoordinationInboxRow } {
    const at = nowOf(input.now);
    const bodyJson = safeJson(input.body, 8_000);
    if (input.fingerprint) {
      const previous = db
        .prepare(
          `SELECT * FROM coord_inbox WHERE group_id = ? AND fingerprint = ?
           ORDER BY created_at DESC LIMIT 1`,
        )
        .get(groupId, input.fingerprint) as Record<string, unknown> | undefined;
      if (previous) {
        const mapped = mapInbox(previous);
        const canAggregate =
          mapped.status === "unread" ||
          (mapped.status === "delivered" &&
            mapped.deliveredAt !== null &&
            at - mapped.deliveredAt < EPISODE_WINDOW_MS);
        if (canAggregate) {
          db.prepare(
            `UPDATE coord_inbox SET occurrence_count = occurrence_count + 1, title = ?, body_json = ?,
               updated_at = ?
             WHERE inbox_id = ?`,
          ).run(input.title, bodyJson, at, mapped.inboxId);
          const updated = db
            .prepare(`SELECT * FROM coord_inbox WHERE inbox_id = ?`)
            .get(mapped.inboxId) as Record<string, unknown>;
          return { inboxId: mapped.inboxId, created: false, row: mapInbox(updated) };
        }
      }
    }
    const inboxId = `inbox_${randomUUID()}`;
    const prior = input.fingerprint ? previousOccurrenceCount(db, groupId, input.fingerprint) : 0;
    db.prepare(
      `INSERT INTO coord_inbox(inbox_id, group_id, kind, severity, fingerprint, occurrence_count,
         session_id, title, body_json, status, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'unread', ?, ?)`,
    ).run(
      inboxId,
      groupId,
      input.kind,
      input.severity,
      input.fingerprint ?? null,
      prior + 1,
      input.sessionId ?? null,
      input.title,
      bodyJson,
      at,
      at,
    );
    const row = db.prepare(`SELECT * FROM coord_inbox WHERE inbox_id = ?`).get(inboxId) as Record<
      string,
      unknown
    >;
    return { inboxId, created: true, row: mapInbox(row) };
  }

  async countRequests(
    groupId: string,
    target: CoordinationRequestTarget,
  ): Promise<{ open: number; deferred: number; closedOrResolved: number }> {
    const db = await this.db();
    const rows = db
      .prepare(
        `SELECT status, COUNT(*) AS count FROM coord_requests
         WHERE group_id = ? AND target = ? GROUP BY status`,
      )
      .all(groupId, target) as Array<{ status: string; count: number }>;
    let open = 0;
    let deferred = 0;
    let closedOrResolved = 0;
    for (const row of rows) {
      const count = Number(row.count ?? 0);
      if (row.status === "open") open = count;
      else if (row.status === "deferred") deferred = count;
      else closedOrResolved += count;
    }
    return { open, deferred, closedOrResolved };
  }

  async countOpenCriticalLeaderRequests(groupId: string): Promise<number> {
    const db = await this.db();
    const row = db
      .prepare(
        `SELECT COUNT(*) AS count FROM coord_requests
         WHERE group_id = ? AND target = 'leader' AND severity = 'critical' AND status IN ('open','deferred')`,
      )
      .get(groupId) as { count: number };
    return Number(row.count ?? 0);
  }

  async listRequests(filter: {
    groupId?: string;
    target?: CoordinationRequestTarget;
    status?: string;
    limit?: number;
  }): Promise<CoordinationRequestRow[]> {
    const db = await this.db();
    const where: string[] = [];
    const args: Array<string | number> = [];
    if (filter.groupId) {
      where.push("group_id = ?");
      args.push(filter.groupId);
    }
    if (filter.target) {
      where.push("target = ?");
      args.push(filter.target);
    }
    if (filter.status) {
      where.push("status = ?");
      args.push(filter.status);
    }
    const limit = Math.min(Math.max(filter.limit ?? 50, 1), 200);
    const rows = db
      .prepare(
        `SELECT ${requestColumns()} FROM coord_requests
         ${where.length ? `WHERE ${where.join(" AND ")}` : ""}
         ORDER BY created_at DESC LIMIT ?`,
      )
      .all(...args, limit) as Array<Record<string, unknown>>;
    return rows.map(mapRequest);
  }

  async ackLeaderRequests(
    groupId: string,
    items: AckLeaderItem[],
    now?: number,
  ): Promise<AckLeaderResult> {
    const db = await this.db();
    const at = nowOf(now);
    return this.transaction(db, () => {
      const results: AckLeaderResult["results"] = [];
      const createdHumanRequests: CoordinationRequestRow[] = [];
      const update = db.prepare(
        `UPDATE coord_requests SET status = ?, resolution_kind = ?, resolution_note = ?,
           defer_expires_at = ?, acked_at = ?, updated_at = ?
         WHERE request_id = ? AND group_id = ? AND target = 'leader'
           AND status IN ('open','deferred')`,
      );
      for (const item of items) {
        const row = this.getRequestInTx(db, item.requestId);
        if (
          !row ||
          row.groupId !== groupId ||
          row.target !== "leader" ||
          (row.status !== "open" && row.status !== "deferred")
        ) {
          results.push({ requestId: item.requestId, status: "not_found" });
          continue;
        }
        if (item.outcome === "resolved" || item.outcome === "delegated") {
          update.run("resolved", item.outcome, item.note, null, at, at, row.requestId, groupId);
        } else if (item.outcome === "needs_human") {
          update.run("closed", "needs_human", item.note, null, at, at, row.requestId, groupId);
          const human = this.insertHumanRequestInTx(
            db,
            groupId,
            {
              kind: "escalation",
              category: row.category,
              severity: row.severity,
              dedupeOpenKey: `from-leader:${row.requestId}`,
              fingerprint: row.fingerprint,
              sessionId: row.sessionId,
              title: `组长请求人类处理：${row.title}`,
              payload: {
                sourceRequestId: row.requestId,
                sourceTitle: row.title,
                note: item.note,
                sourcePayload: parseJson<unknown>(row.payloadJson, {}),
              },
              now: at,
            },
            at,
          );
          if (human.created) createdHumanRequests.push(human.row);
        } else {
          update.run(
            "deferred",
            "deferred",
            item.note,
            at + DEFERRED_MAX_MS,
            row.ackedAt,
            at,
            row.requestId,
            groupId,
          );
        }
        results.push({
          requestId: row.requestId,
          status:
            item.outcome === "deferred"
              ? "deferred"
              : item.outcome === "needs_human"
                ? "closed"
                : "resolved",
          outcome: item.outcome,
        });
      }
      return { results, createdHumanRequests };
    });
  }

  async closeHumanRequest(
    requestId: string,
    rationale: string,
    now?: number,
  ): Promise<CoordinationRequestRow> {
    const db = await this.db();
    const at = nowOf(now);
    return this.transaction(db, () => {
      const row = this.getRequestInTx(db, requestId);
      if (!row) throw new CoordinationError("not_found", "请求不存在");
      if (row.target !== "human")
        throw new CoordinationError("invalid_input", "只能关闭 target='human' 的升级单");
      if (row.status !== "open" && row.status !== "deferred")
        throw new CoordinationError("conflict", "该升级单已关闭");
      db.prepare(
        `UPDATE coord_requests SET status = 'closed', resolution_kind = 'human_closed',
           resolution_note = ?, defer_expires_at = NULL, acked_at = ?, updated_at = ?
         WHERE request_id = ?`,
      ).run(truncate(rationale, 500), at, at, requestId);
      return this.getRequestInTx(db, requestId)!;
    });
  }

  async autoCloseHumanWaitRequest(
    groupId: string,
    kind: "permission_wait" | "user_input_wait",
    sessionId: string,
    now?: number,
  ): Promise<number> {
    const db = await this.db();
    const at = nowOf(now);
    const result = db
      .prepare(
        `UPDATE coord_requests SET status = 'closed', resolution_kind = 'auto_cleared', updated_at = ?
         WHERE group_id = ? AND target = 'human' AND kind = ? AND session_id = ? AND status = 'open'`,
      )
      .run(at, groupId, kind, sessionId);
    return Number(result.changes);
  }

  /** deferred 到期回 open：恢复投递与提醒时钟资格；原地更新，不重新插入。 */
  async expireDeferredRequests(now?: number): Promise<number> {
    const db = await this.db();
    const at = nowOf(now);
    const result = db
      .prepare(
        `UPDATE coord_requests
         SET status = 'open', defer_expires_at = NULL, reminder_count = 0, updated_at = ?,
             delivery_status = CASE
               WHEN first_dispatched_at IS NULL AND batch_key IS NOT NULL THEN 'pending'
               ELSE delivery_status END
         WHERE target = 'leader' AND status = 'deferred'
           AND defer_expires_at IS NOT NULL AND defer_expires_at <= ?`,
      )
      .run(at, at);
    return Number(result.changes);
  }
}
