import { randomUUID } from "node:crypto";
import {
  DELIVERED_INBOX_READ_WINDOW_MS,
  EPISODE_WINDOW_MS,
  mapInbox,
  nowOf,
  previousOccurrenceCount,
  safeJson,
  type CoordinationInboxRow,
  type InsertInboxCardInput,
} from "#src/session-coordination/repo/entities.js";
import { CoordinationGroupsBase } from "#src/session-coordination/repo/groups.js";

export class CoordinationInboxBase extends CoordinationGroupsBase {
  // ── inbox ──
  async insertInboxCard(
    groupId: string,
    input: InsertInboxCardInput,
  ): Promise<{ inboxId: string; created: boolean; row: CoordinationInboxRow }> {
    const db = await this.db();
    const at = nowOf(input.now);
    const bodyJson = safeJson(input.body, 8_000);
    return this.transaction(db, () => {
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
              `UPDATE coord_inbox SET occurrence_count = occurrence_count + 1,
                 title = ?, body_json = ?, updated_at = ?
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
      const occurrence =
        input.fingerprint && previousOccurrenceCount(db, groupId, input.fingerprint) > 0
          ? previousOccurrenceCount(db, groupId, input.fingerprint) + 1
          : 1;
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
        occurrence,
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
    });
  }

  async readInbox(
    groupId: string,
    options: { cursor?: string; limit?: number; now?: number } = {},
  ): Promise<{ cards: CoordinationInboxRow[]; nextCursor?: string }> {
    const db = await this.db();
    const at = nowOf(options.now);
    const limit = Math.min(Math.max(options.limit ?? 20, 1), 50);
    const rows = db
      .prepare(
        `SELECT * FROM coord_inbox
         WHERE group_id = ?
           AND (status = 'unread' OR (status = 'delivered' AND delivered_at IS NOT NULL AND delivered_at >= ?))
         ORDER BY CASE status WHEN 'unread' THEN 0 ELSE 1 END, created_at ASC, inbox_id ASC`,
      )
      .all(groupId, at - DELIVERED_INBOX_READ_WINDOW_MS) as Array<Record<string, unknown>>;
    let cards = rows.map(mapInbox);
    if (options.cursor) {
      const index = cards.findIndex((card) => card.inboxId === options.cursor);
      if (index >= 0) cards = cards.slice(index + 1);
    }
    const page = cards.slice(0, limit);
    return {
      cards: page,
      ...(cards.length > limit ? { nextCursor: page[page.length - 1]?.inboxId } : {}),
    };
  }

  async drainInbox(
    groupId: string,
    limit: number,
    callerSessionId: string,
    now?: number,
  ): Promise<{ cards: CoordinationInboxRow[]; remainingUnread: number }> {
    const db = await this.db();
    const at = nowOf(now);
    const bounded = Math.min(Math.max(limit, 1), 20);
    return this.transaction(db, () => {
      const rows = db
        .prepare(
          `SELECT * FROM coord_inbox WHERE group_id = ? AND status = 'unread'
           ORDER BY created_at ASC, inbox_id ASC LIMIT ?`,
        )
        .all(groupId, bounded) as Array<Record<string, unknown>>;
      if (rows.length === 0) return { cards: [], remainingUnread: 0 };
      const cards = rows.map(mapInbox);
      const update = db.prepare(
        `UPDATE coord_inbox SET status = 'delivered', delivered_at = ?, delivered_to_session_id = ?,
           updated_at = ?
         WHERE inbox_id = ? AND group_id = ? AND status = 'unread'`,
      );
      for (const card of cards) update.run(at, callerSessionId, at, card.inboxId, groupId);
      const remaining = db
        .prepare(
          `SELECT COUNT(*) AS count FROM coord_inbox WHERE group_id = ? AND status = 'unread'`,
        )
        .get(groupId) as { count: number };
      return {
        cards: cards.map((card) => ({
          ...card,
          status: "delivered" as const,
          deliveredAt: at,
          deliveredToSessionId: callerSessionId,
          updatedAt: at,
        })),
        remainingUnread: Number(remaining.count ?? 0),
      };
    });
  }

  async restoreInbox(
    groupId: string,
    inboxIds: string[],
    callerSessionId: string,
    now?: number,
  ): Promise<number> {
    if (inboxIds.length === 0) return 0;
    const db = await this.db();
    const at = nowOf(now);
    return this.transaction(db, () => {
      let restored = 0;
      const update = db.prepare(
        `UPDATE coord_inbox SET status = 'unread', delivered_at = NULL, delivered_to_session_id = NULL,
           updated_at = ?
         WHERE group_id = ? AND inbox_id = ? AND status = 'delivered' AND delivered_to_session_id = ?`,
      );
      for (const inboxId of inboxIds) {
        const result = update.run(at, groupId, inboxId, callerSessionId);
        restored += Number(result.changes);
      }
      return restored;
    });
  }

  async countUnreadInbox(groupId: string): Promise<number> {
    const db = await this.db();
    const row = db
      .prepare(`SELECT COUNT(*) AS count FROM coord_inbox WHERE group_id = ? AND status = 'unread'`)
      .get(groupId) as { count: number };
    return Number(row.count ?? 0);
  }
}
