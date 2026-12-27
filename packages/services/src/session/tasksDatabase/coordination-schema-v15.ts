import type { DatabaseSync } from "node:sqlite";

// 圆桌工作台 C 阶段：受管副本、已批准检查配置、工单与步骤的 C 字段。
// 新列用 PRAGMA table_info 判存在后 ALTER，老库首次打开即补齐且重复执行无副作用。
const ROUNDTABLE_C_WORK_ORDER_COLUMNS = [
  ["requested_by_session_id", "TEXT"],
  ["resource_pool", "TEXT NOT NULL DEFAULT 'heavy'"],
  ["waiting_reason", "TEXT"],
  ["attempt_count", "INTEGER NOT NULL DEFAULT 0"],
  ["log_root", "TEXT"],
] as const;

const ROUNDTABLE_C_WORK_ORDER_RUN_COLUMNS = [
  ["pool_slot", "TEXT"],
  ["fencing_token", "INTEGER"],
  ["log_bytes", "INTEGER"],
  ["result_code", "TEXT"],
] as const;

export const COORDINATION_ROUNDTABLE_C_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS coord_leader_workspaces (
  group_id TEXT PRIMARY KEY,
  workspace_key TEXT NOT NULL,
  workspace_path TEXT NOT NULL,
  repo_root TEXT NOT NULL,
  leader_workspace_path TEXT NOT NULL,
  base_commit TEXT,
  status TEXT NOT NULL DEFAULT 'ready',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS coord_check_configs (
  workspace_key TEXT PRIMARY KEY,
  config_path TEXT NOT NULL,
  config_version TEXT NOT NULL,
  config_json TEXT NOT NULL,
  approved_by TEXT NOT NULL DEFAULT 'human',
  approved_at INTEGER NOT NULL
);
`;

export const COORDINATION_ROUNDTABLE_C_CHECKSUM_INPUT = [
  "coord_work_orders.roundtable_c_columns_v1",
  ROUNDTABLE_C_WORK_ORDER_COLUMNS,
  "coord_work_order_runs.roundtable_c_columns_v1",
  ROUNDTABLE_C_WORK_ORDER_RUN_COLUMNS,
  COORDINATION_ROUNDTABLE_C_SCHEMA_SQL,
] as const;

function tableColumns(db: DatabaseSync, table: string): Set<string> {
  return new Set(
    db
      .prepare(`PRAGMA table_info(${table})`)
      .all()
      .map((entry) => String(entry.name)),
  );
}

export function applyCoordinationRoundtableCMigration(db: DatabaseSync): void {
  const workOrderColumns = tableColumns(db, "coord_work_orders");
  for (const [column, definition] of ROUNDTABLE_C_WORK_ORDER_COLUMNS) {
    if (!workOrderColumns.has(column)) {
      db.exec(`ALTER TABLE coord_work_orders ADD COLUMN ${column} ${definition}`);
    }
  }
  const runColumns = tableColumns(db, "coord_work_order_runs");
  for (const [column, definition] of ROUNDTABLE_C_WORK_ORDER_RUN_COLUMNS) {
    if (!runColumns.has(column)) {
      db.exec(`ALTER TABLE coord_work_order_runs ADD COLUMN ${column} ${definition}`);
    }
  }
  db.exec(COORDINATION_ROUNDTABLE_C_SCHEMA_SQL);
}
