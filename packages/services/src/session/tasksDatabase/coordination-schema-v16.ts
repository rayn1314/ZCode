import type { DatabaseSync } from "node:sqlite";

// 圆桌工作台 D 阶段 D0：工单运行记录绑定隔离端口 runToken，供 processTreeExited=false 事后复查。
const ROUNDTABLE_D_RUN_COLUMNS = [["run_token", "TEXT"]] as const;

export const COORDINATION_ROUNDTABLE_D_CHECKSUM_INPUT = [
  "coord_work_order_runs.roundtable_d_columns_v1",
  ROUNDTABLE_D_RUN_COLUMNS,
] as const;

function tableColumns(db: DatabaseSync, table: string): Set<string> {
  return new Set(
    db
      .prepare(`PRAGMA table_info(${table})`)
      .all()
      .map((entry) => String(entry.name)),
  );
}

export function applyCoordinationRoundtableDMigration(db: DatabaseSync): void {
  const runColumns = tableColumns(db, "coord_work_order_runs");
  for (const [column, definition] of ROUNDTABLE_D_RUN_COLUMNS) {
    if (!runColumns.has(column)) {
      db.exec(`ALTER TABLE coord_work_order_runs ADD COLUMN ${column} ${definition}`);
    }
  }
}
