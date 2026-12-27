import type { DatabaseSync } from "node:sqlite";

// 圆桌工作台 B 阶段：组授权版本/暂停态、成员来源/预留态/控制态/成员版本、委派事实表。
// 新列用 PRAGMA table_info 判存在后 ALTER，老库首次打开即补齐且重复执行无副作用。
const ROUNDTABLE_B_GROUP_COLUMNS = [
  ["auth_version", "INTEGER NOT NULL DEFAULT 1"],
  ["paused_at", "INTEGER"],
  ["pause_reason", "TEXT"],
] as const;

const ROUNDTABLE_B_MEMBER_COLUMNS = [
  ["origin", "TEXT NOT NULL DEFAULT 'human'"],
  ["state", "TEXT NOT NULL DEFAULT 'active'"],
  ["control_mode", "TEXT NOT NULL DEFAULT 'auto'"],
  ["member_auth_version", "INTEGER NOT NULL DEFAULT 1"],
  ["disabled_by", "TEXT"],
  ["reserved_at", "INTEGER"],
  ["registered_at", "INTEGER"],
  ["taken_over_at", "INTEGER"],
] as const;

export const COORDINATION_DELEGATIONS_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS coord_delegations (
  delegation_id TEXT PRIMARY KEY,
  group_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  leader_session_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  status TEXT NOT NULL,
  attempt INTEGER NOT NULL DEFAULT 1,
  auth_version INTEGER NOT NULL DEFAULT 1,
  member_auth_version INTEGER NOT NULL DEFAULT 1,
  command_id TEXT NOT NULL,
  withdraw_state TEXT,
  stop_state TEXT,
  stopped_by TEXT,
  execution_id TEXT,
  idempotency_key TEXT NOT NULL,
  content_preview TEXT NOT NULL DEFAULT '',
  requirement_json TEXT,
  depends_on_json TEXT,
  resume_after_pause INTEGER NOT NULL DEFAULT 0,
  error_json TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  accepted_at INTEGER,
  started_at INTEGER,
  delivered_at INTEGER,
  finished_at INTEGER
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_coord_delegations_command
  ON coord_delegations(command_id);
CREATE UNIQUE INDEX IF NOT EXISTS idx_coord_delegations_idem
  ON coord_delegations(group_id, idempotency_key);
CREATE INDEX IF NOT EXISTS idx_coord_delegations_group_status
  ON coord_delegations(group_id, status);
CREATE INDEX IF NOT EXISTS idx_coord_delegations_session
  ON coord_delegations(session_id, created_at);
`;

export const COORDINATION_ROUNDTABLE_B_CHECKSUM_INPUT = [
  "coord_groups.roundtable_b_columns_v1",
  ROUNDTABLE_B_GROUP_COLUMNS,
  "coord_members.roundtable_b_columns_v1",
  ROUNDTABLE_B_MEMBER_COLUMNS,
  COORDINATION_DELEGATIONS_SCHEMA_SQL,
] as const;

function tableColumns(db: DatabaseSync, table: string): Set<string> {
  return new Set(
    db
      .prepare(`PRAGMA table_info(${table})`)
      .all()
      .map((entry) => String(entry.name)),
  );
}

export function applyCoordinationRoundtableBMigration(db: DatabaseSync): void {
  const groupColumns = tableColumns(db, "coord_groups");
  for (const [column, definition] of ROUNDTABLE_B_GROUP_COLUMNS) {
    if (!groupColumns.has(column)) {
      db.exec(`ALTER TABLE coord_groups ADD COLUMN ${column} ${definition}`);
    }
  }
  const memberColumns = tableColumns(db, "coord_members");
  for (const [column, definition] of ROUNDTABLE_B_MEMBER_COLUMNS) {
    if (!memberColumns.has(column)) {
      db.exec(`ALTER TABLE coord_members ADD COLUMN ${column} ${definition}`);
    }
  }
  db.exec(COORDINATION_DELEGATIONS_SCHEMA_SQL);
}
