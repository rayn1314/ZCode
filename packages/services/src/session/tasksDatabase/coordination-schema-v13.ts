import type { DatabaseSync } from "node:sqlite";

// 0013 圆桌工作台 A 阶段：coord_groups 追加状态/模式/组长就绪度/目标/结束时间，新增操作幂等表 coord_operations。
// 发布后 SQL 冻结不改；沿用 0010/0012 的幂等写法，新库与老库首次打开都会补齐列与表。
const ROUNDTABLE_A_GROUP_COLUMNS = [
  ["status", "TEXT NOT NULL DEFAULT 'active'"],
  ["mode", "TEXT NOT NULL DEFAULT 'advisory'"],
  ["leader_state", "TEXT NOT NULL DEFAULT 'not_ready'"],
  ["leader_state_reason", "TEXT"],
  ["goal", "TEXT"],
  ["ended_at", "INTEGER"],
] as const;

// 操作执行认领列（claim_owner / claim_expires_at）随建表语句一并创建：
// 同 operationId 同一时刻只允许一个调用方推进，防并发重试重复建组长。
export const COORDINATION_OPERATIONS_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS coord_operations (
  operation_id TEXT PRIMARY KEY,
  group_id TEXT,
  leader_session_id TEXT,
  kind TEXT NOT NULL,
  request_hash TEXT NOT NULL,
  status TEXT NOT NULL,
  result_json TEXT,
  claim_owner TEXT,
  claim_expires_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_coord_operations_group
  ON coord_operations(group_id, created_at);
-- 0012 的组长唯一索引覆盖全库，导致结束圆桌转只读历史后组长会话无法复用；
-- 改为只约束 active 组：结束组保留历史行，但不再占用组长身份。
DROP INDEX IF EXISTS idx_coord_groups_leader;
CREATE UNIQUE INDEX IF NOT EXISTS idx_coord_groups_active_leader
  ON coord_groups(leader_session_id)
  WHERE leader_session_id IS NOT NULL AND status = 'active';
`;

export const COORDINATION_ROUNDTABLE_A_CHECKSUM_INPUT = [
  "coord_groups.roundtable_a_columns_v1",
  ROUNDTABLE_A_GROUP_COLUMNS,
  COORDINATION_OPERATIONS_SCHEMA_SQL,
] as const;

export function applyCoordinationRoundtableAMigration(db: DatabaseSync): void {
  const existing = new Set(
    db
      .prepare("PRAGMA table_info(coord_groups)")
      .all()
      .map((entry) => String(entry.name)),
  );
  for (const [column, definition] of ROUNDTABLE_A_GROUP_COLUMNS) {
    if (!existing.has(column)) {
      db.exec(`ALTER TABLE coord_groups ADD COLUMN ${column} ${definition}`);
    }
  }
  db.exec(COORDINATION_OPERATIONS_SCHEMA_SQL);
}
