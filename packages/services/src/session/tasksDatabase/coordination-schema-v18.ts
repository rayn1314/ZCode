import type { DatabaseSync } from "node:sqlite";

// 圆桌工作台 D 阶段 D2：候选验证记录自动返修委派、返修次数与最近失败签名。
const CANDIDATE_VERIFICATION_COLUMNS = [
  ["rework_delegation_id", "TEXT"],
  ["rework_attempt", "INTEGER NOT NULL DEFAULT 0"],
  ["failure_signature", "TEXT"],
] as const;

export const COORDINATION_ROUNDTABLE_D_VERIFICATION_CHECKSUM_INPUT = [
  "coord_candidate_verification_v1",
  CANDIDATE_VERIFICATION_COLUMNS,
] as const;

function candidateColumns(db: DatabaseSync): Set<string> {
  return new Set(
    db
      .prepare("PRAGMA table_info(coord_candidates)")
      .all()
      .map((entry) => String(entry.name)),
  );
}

export function applyCoordinationRoundtableDVerificationMigration(db: DatabaseSync): void {
  const columns = candidateColumns(db);
  for (const [column, definition] of CANDIDATE_VERIFICATION_COLUMNS) {
    if (!columns.has(column)) {
      db.exec(`ALTER TABLE coord_candidates ADD COLUMN ${column} ${definition}`);
    }
  }
}
