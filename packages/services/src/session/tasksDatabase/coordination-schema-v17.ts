import type { DatabaseSync } from "node:sqlite";

// 圆桌工作台 D 阶段 D1：集成计划/输入/候选/落地四表、工单集成绑定列、门禁批准来源列。
const INTEGRATION_TABLES_SQL = `
CREATE TABLE IF NOT EXISTS coord_integration_plans (
  plan_id TEXT NOT NULL,
  group_id TEXT NOT NULL,
  version INTEGER NOT NULL,
  status TEXT NOT NULL,
  target_branch TEXT,
  base_commit TEXT,
  gate_config_version TEXT,
  failure_kind TEXT,
  reason TEXT,
  rework_delegation_id TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (plan_id),
  UNIQUE (group_id, version)
);
CREATE TABLE IF NOT EXISTS coord_integration_inputs (
  input_id TEXT NOT NULL,
  plan_id TEXT NOT NULL,
  plan_version INTEGER NOT NULL,
  order_index INTEGER NOT NULL,
  session_id TEXT NOT NULL,
  delegation_id TEXT,
  commit_sha TEXT NOT NULL,
  branch_name TEXT,
  status TEXT NOT NULL,
  merged_commit TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (input_id),
  UNIQUE (plan_id, order_index)
);
CREATE TABLE IF NOT EXISTS coord_candidates (
  candidate_id TEXT NOT NULL,
  plan_id TEXT NOT NULL,
  plan_version INTEGER NOT NULL,
  status TEXT NOT NULL,
  base_commit TEXT NOT NULL,
  candidate_commit TEXT,
  gate_config_version TEXT,
  execution_key TEXT,
  input_commits_json TEXT NOT NULL DEFAULT '[]',
  conflict_paths_json TEXT NOT NULL DEFAULT '[]',
  failure_kind TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (candidate_id),
  UNIQUE (execution_key)
);
CREATE INDEX IF NOT EXISTS idx_coord_candidates_plan
  ON coord_candidates (plan_id, created_at);
CREATE TABLE IF NOT EXISTS coord_landings (
  landing_id TEXT NOT NULL,
  plan_id TEXT NOT NULL,
  candidate_id TEXT NOT NULL,
  plan_version INTEGER NOT NULL,
  group_id TEXT NOT NULL,
  status TEXT NOT NULL,
  target_branch TEXT NOT NULL,
  authorization_json TEXT,
  before_commit TEXT,
  after_commit TEXT,
  blocked_reason TEXT,
  result_code TEXT,
  attempts INTEGER NOT NULL DEFAULT 0,
  started_at INTEGER,
  finished_at INTEGER,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (landing_id),
  UNIQUE (group_id, plan_version, candidate_id)
);
`;

const WORK_ORDER_BINDING_COLUMNS = [
  ["plan_id", "TEXT"],
  ["plan_version", "INTEGER"],
  ["candidate_id", "TEXT"],
  ["execution_key", "TEXT"],
  ["gate_config_version", "TEXT"],
] as const;

const CHECK_CONFIG_APPROVAL_COLUMNS = [
  ["approved_group_id", "TEXT"],
  ["approval_rationale", "TEXT"],
] as const;

export const COORDINATION_ROUNDTABLE_D_INTEGRATION_CHECKSUM_INPUT = [
  "coord_integration_tables_v1",
  INTEGRATION_TABLES_SQL,
  WORK_ORDER_BINDING_COLUMNS,
  CHECK_CONFIG_APPROVAL_COLUMNS,
] as const;

function tableExists(db: DatabaseSync, table: string): boolean {
  return Boolean(
    db.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?`).get(table),
  );
}

function tableColumns(db: DatabaseSync, table: string): Set<string> {
  return new Set(
    db
      .prepare(`PRAGMA table_info(${table})`)
      .all()
      .map((entry) => String(entry.name)),
  );
}

export function applyCoordinationRoundtableDIntegrationMigration(db: DatabaseSync): void {
  db.exec(INTEGRATION_TABLES_SQL);
  if (tableExists(db, "coord_work_orders")) {
    const workOrderColumns = tableColumns(db, "coord_work_orders");
    for (const [column, definition] of WORK_ORDER_BINDING_COLUMNS) {
      if (!workOrderColumns.has(column)) {
        db.exec(`ALTER TABLE coord_work_orders ADD COLUMN ${column} ${definition}`);
      }
    }
  }
  if (tableExists(db, "coord_check_configs")) {
    const checkConfigColumns = tableColumns(db, "coord_check_configs");
    for (const [column, definition] of CHECK_CONFIG_APPROVAL_COLUMNS) {
      if (!checkConfigColumns.has(column)) {
        db.exec(`ALTER TABLE coord_check_configs ADD COLUMN ${column} ${definition}`);
      }
    }
  }
}
