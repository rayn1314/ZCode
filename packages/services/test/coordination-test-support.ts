import { DatabaseSync } from "node:sqlite";
import { COORDINATION_SCHEMA_SQL } from "../src/session/tasksDatabase/coordination-schema-v12.js";
import { applyCoordinationRoundtableAMigration } from "../src/session/tasksDatabase/coordination-schema-v13.js";
import { applyCoordinationRoundtableBMigration } from "../src/session/tasksDatabase/coordination-schema-v14.js";
import { applyCoordinationRoundtableCMigration } from "../src/session/tasksDatabase/coordination-schema-v15.js";
import { applyCoordinationRoundtableDMigration } from "../src/session/tasksDatabase/coordination-schema-v16.js";
import { applyCoordinationRoundtableDIntegrationMigration } from "../src/session/tasksDatabase/coordination-schema-v17.js";
import { applyCoordinationRoundtableDVerificationMigration } from "../src/session/tasksDatabase/coordination-schema-v18.js";
import { CoordinationRepo } from "../src/session-coordination/repo.js";
import type { TaskIndexRepo } from "../src/session/taskIndexRepo.js";

export interface CoordinationTestFixture {
  db: DatabaseSync;
  repo: CoordinationRepo;
  close(): void;
}

export function createCoordinationFixture(): CoordinationTestFixture {
  const db = new DatabaseSync(":memory:");
  db.exec(COORDINATION_SCHEMA_SQL);
  applyCoordinationRoundtableAMigration(db);
  applyCoordinationRoundtableBMigration(db);
  applyCoordinationRoundtableCMigration(db);
  applyCoordinationRoundtableDMigration(db);
  applyCoordinationRoundtableDIntegrationMigration(db);
  applyCoordinationRoundtableDVerificationMigration(db);
  const fake = {
    ensureReady: async () => undefined,
    getOrganizationDatabase: () => db,
  } as unknown as TaskIndexRepo;
  return {
    db,
    repo: new CoordinationRepo(fake),
    close: () => db.close(),
  };
}

export const FIXTURE_NOW = 1_800_000_000_000;
export const FIXTURE_WORKSPACE = "/tmp/zcode-coord-fixture";
export const FIXTURE_GROUP_ID = "g-test";
export const FIXTURE_LEADER = "sess-leader";
export const FIXTURE_MEMBER = "sess-member";
