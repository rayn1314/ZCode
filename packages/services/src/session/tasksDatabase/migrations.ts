import { TASK_GROUP_ADMISSIONS_SQL } from "#src/task-groups/migration-v6.js";
import { basename, dirname, join } from "node:path";
import { createHash } from "node:crypto";
import { databaseMigrationIdSchema, type DatabaseMigrationFacts } from "@zcode/shared";
import type { DatabaseSync } from "node:sqlite";
import {
  databaseFileLocation,
  IN_MEMORY_BACKUP_DIRECTORY,
  sqliteMigrations,
  type SqliteMigration,
} from "@zcode/shared/sqlite-migrations";
import {
  AUTOMATION_SCHEMA,
  OFF_PEAK_SCHEMA,
  TASK_INDEX_SCHEMA,
} from "#src/session/tasksDatabase/schema-v1.js";
import { importLegacyAutomationSelections } from "#src/session/tasksDatabase/provider-selection-v2.js";
import { OFFICIAL_GLM_SELECTION_MIGRATION_SQL } from "#src/session/tasksDatabase/official-glm-selection-v3.js";
import { CONTROLLER_REMOTE_SCHEMA_SQL } from "#src/session/tasksDatabase/controller-remote-schema-v4.js";
import {
  applyTaskGoalMergeMigration,
  TASK_GOAL_MERGE_MIGRATION_SQL,
} from "#src/session/tasksDatabase/task-goal-merge-v4.js";
import {
  adoptSourceServerWorkspaceSchema,
  SOURCE_SERVER_SCHEMA_CHECKSUM_INPUT,
} from "#src/session/tasksDatabase/source-server-schema-v5.js";
import { COORDINATION_SCHEMA_SQL } from "#src/session/tasksDatabase/coordination-schema-v12.js";
import {
  applyCoordinationRoundtableAMigration,
  COORDINATION_ROUNDTABLE_A_CHECKSUM_INPUT,
} from "#src/session/tasksDatabase/coordination-schema-v13.js";
import {
  applyCoordinationRoundtableBMigration,
  COORDINATION_ROUNDTABLE_B_CHECKSUM_INPUT,
} from "#src/session/tasksDatabase/coordination-schema-v14.js";
import {
  applyCoordinationRoundtableCMigration,
  COORDINATION_ROUNDTABLE_C_CHECKSUM_INPUT,
} from "#src/session/tasksDatabase/coordination-schema-v15.js";
import {
  applyCoordinationRoundtableDMigration,
  COORDINATION_ROUNDTABLE_D_CHECKSUM_INPUT,
} from "#src/session/tasksDatabase/coordination-schema-v16.js";
import {
  applyCoordinationRoundtableDIntegrationMigration,
  COORDINATION_ROUNDTABLE_D_INTEGRATION_CHECKSUM_INPUT,
} from "#src/session/tasksDatabase/coordination-schema-v17.js";
import {
  applyCoordinationRoundtableDVerificationMigration,
  COORDINATION_ROUNDTABLE_D_VERIFICATION_CHECKSUM_INPUT,
} from "#src/session/tasksDatabase/coordination-schema-v18.js";

// 冻结的建表/触发器 SQL：迁移一旦发布就不能再变，写法与 TASK_GROUP_ADMISSIONS_SQL 一致。
// 逐条 prepare 执行（等价于整段 exec，但避免把多语句模板当成可拼接命令的形态）。
const TASK_PERMANENT_DELETION_STATEMENTS = [
  `
      CREATE TABLE task_purge (
        workspace_key TEXT NOT NULL, task_id TEXT NOT NULL,
        state TEXT NOT NULL CHECK(state IN ('pending','deleted')),
        PRIMARY KEY(workspace_key,task_id)
      );
    `,
  `
      CREATE TRIGGER task_purge_restore_guard BEFORE UPDATE OF archived ON tasks
      WHEN new.archived=0 AND EXISTS(SELECT 1 FROM task_purge WHERE workspace_key=new.workspace_key AND task_id=new.task_id)
      BEGIN SELECT RAISE(ABORT, 'task.permanent-deletion-pending'); END;
    `,
  `
      CREATE TRIGGER task_purge_insert_guard BEFORE INSERT ON tasks
      WHEN EXISTS(SELECT 1 FROM task_purge WHERE workspace_key=new.workspace_key AND task_id=new.task_id AND state='deleted')
      BEGIN SELECT RAISE(ABORT, 'task.permanently-deleted'); END;
    `,
];

// 冻结历史列声明，不能以实时 Repo/schema 代替，否则新版构建会改变已应用 checksum。
const columns = [
  ["tasks", "title_overridden", "INTEGER NOT NULL DEFAULT 0"],
  ["tasks", "last_unread_at", "INTEGER NOT NULL DEFAULT 0"],
  ["tasks", "searchable_text", "TEXT NOT NULL DEFAULT ''"],
  ["tasks", "cron_automation_id", "TEXT"],
  ["tasks", "off_peak_task_id", "TEXT"],
  ["automations", "target_task_id", "TEXT"],
  ["automations", "bot_delivery_target", "TEXT"],
  ["automations", "mode", "TEXT"],
  ["automations", "end_at", "INTEGER"],
  ["automations", "schedule_rule", "TEXT"],
  ["automations", "schedule_edited_by_user", "INTEGER NOT NULL DEFAULT 0"],
  ["automations", "thought_level", "TEXT"],
  ["automations", "model_selection", "TEXT"],
  ["automations", "scheduled_run_count", "INTEGER NOT NULL DEFAULT 0"],
  ["automation_runs", "model_selection", "TEXT"],
  ["off_peak_tasks", "thought_level", "TEXT"],
  ["off_peak_tasks", "model_selection", "TEXT"],
  ["off_peak_tasks", "history_deleted_at", "INTEGER"],
] as const;
const indexes = `
  CREATE INDEX IF NOT EXISTS idx_tasks_cron_automation ON tasks(cron_automation_id, updated_at DESC)
    WHERE cron_automation_id IS NOT NULL AND deleted=0;
  CREATE INDEX IF NOT EXISTS idx_tasks_off_peak_task ON tasks(off_peak_task_id, updated_at DESC)
    WHERE off_peak_task_id IS NOT NULL AND deleted=0;
  CREATE INDEX IF NOT EXISTS idx_automations_target_task ON automations(target_task_id) WHERE target_task_id IS NOT NULL;
`;
const terminalStatuses = "'completed','failed','cancelled'";
const activePredicate = `session_id IS NOT NULL AND status NOT IN (${terminalStatuses})`;
const boundIndex = `CREATE UNIQUE INDEX IF NOT EXISTS idx_off_peak_bound_active ON off_peak_tasks(workspace_key,session_id) WHERE ${activePredicate}`;
const executionColumns = [
  ["automations", "project_id"],
  ["automations", "host_id"],
  ["automations", "additional_directories"],
  ["off_peak_tasks", "project_id"],
  ["off_peak_tasks", "host_id"],
  ["off_peak_tasks", "additional_directories"],
] as const;

// 与 Agent 同样是库级串行事务，但不跨域依赖其具体 adapter。TS 转换使用冻结语义版本，
// 禁用 function.toString 哈希：Electron/SEA 打包会改变函数文本而非迁移语义。
const definitions = [
  {
    id: "0001_adopt_task_schema",
    touchedTables: [
      "tasks",
      "task_groups",
      "task_group_members",
      "task_group_view_node_orders",
      "task_group_workspace_bootstraps",
      "automations",
      "automation_runs",
      "off_peak_tasks",
    ],
    apply: adoptSchema,
    checksumInput: [
      TASK_INDEX_SCHEMA,
      AUTOMATION_SCHEMA,
      OFF_PEAK_SCHEMA,
      columns,
      indexes,
      boundIndex,
      "scheduled-count-backfill-v1",
    ],
  },
  {
    id: "0002_provider_selection",
    touchedTables: ["automations"],
    apply: importLegacyAutomationSelections,
    checksumInput: ["legacy-automation-selection-v1", "no-provider-for-legacy-off-peak-v1"],
  },
  {
    id: "0003_official_glm_selection",
    touchedTables: ["automations"],
    apply: (db: DatabaseSync) => db.exec(OFFICIAL_GLM_SELECTION_MIGRATION_SQL),
    checksumInput: [OFFICIAL_GLM_SELECTION_MIGRATION_SQL],
  },
  {
    id: "0004_project_execution_scopes",
    touchedTables: ["automations", "off_peak_tasks"],
    checksumInput: [executionColumns, "nullable-text-v1"],
    apply: (db: DatabaseSync) => {
      // 原因：调度器可独立打开 Repo，不能等待项目归属转换，也不能把新列写进上游冻结 schema。
      for (const [table, column] of executionColumns) {
        if (
          !db
            .prepare(`PRAGMA table_info(${table})`)
            .all()
            .some((entry) => entry.name === column)
        )
          db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} TEXT`);
      }
    },
  },
  {
    id: "0006_task_group_admissions",
    touchedTables: ["task_group_admissions"],
    checksumInput: [TASK_GROUP_ADMISSIONS_SQL],
    apply: (db: DatabaseSync) => db.exec(TASK_GROUP_ADMISSIONS_SQL),
  },
  {
    id: "0007_task_permanent_deletion",
    touchedTables: ["task_purge"],
    checksumInput: ["task-permanent-deletion-v1"],
    apply: (db: DatabaseSync) => {
      for (const statement of TASK_PERMANENT_DELETION_STATEMENTS) {
        db.prepare(statement).run();
      }
    },
  },
  {
    // fork 的 goal 任务列（objective / deadline_ms）。上游 0004 号段已被
    // 0004_project_execution_scopes 占用；v3.18.2 上游又新增了 0007_task_permanent_deletion，
    // 保留原 id 会与它在共享账本里撞主键，故再顺延到 0009。迁移本身按列存在性幂等，
    // 改号只会让老库重跑一次空操作。
    id: "0009_task_goal_merge",
    touchedTables: ["automations"],
    checksumInput: [TASK_GOAL_MERGE_MIGRATION_SQL],
    apply: applyTaskGoalMergeMigration,
  },
  {
    // fork 的任务级「错过也补跑」开关。AUTOMATION_SCHEMA 与 columns 参与 0001 的 checksum，
    // 只能冻结不改；新列沿用 0004 的幂等 ADD COLUMN 做法，新库同样在初始化后跑一次。
    id: "0010_automation_catch_up_missed",
    touchedTables: ["automations"],
    checksumInput: ["automations.catch_up_missed", "integer-not-null-default-0"],
    apply: (db: DatabaseSync) => {
      const exists = db
        .prepare("PRAGMA table_info(automations)")
        .all()
        .some((entry) => entry.name === "catch_up_missed");
      if (!exists) {
        db.prepare(
          "ALTER TABLE automations ADD COLUMN catch_up_missed INTEGER NOT NULL DEFAULT 0",
        ).run();
      }
    },
  },
  {
    // 认领租约（持有者 + 心跳）。AUTOMATION_SCHEMA 与 columns 参与 0001 的 checksum，
    // 只能冻结不改；新列沿用 0010 的幂等 ADD COLUMN 做法，老库首次打开即补齐。
    id: "0011_automation_claim_lease",
    touchedTables: ["automations"],
    checksumInput: [
      "automations.claim_owner",
      "automations.claim_heartbeat_at",
      "nullable-text-integer-v1",
    ],
    apply: (db: DatabaseSync) => {
      const existing = new Set(
        db
          .prepare("PRAGMA table_info(automations)")
          .all()
          .map((entry) => entry.name),
      );
      if (!existing.has("claim_owner")) {
        db.prepare("ALTER TABLE automations ADD COLUMN claim_owner TEXT").run();
      }
      if (!existing.has("claim_heartbeat_at")) {
        db.prepare("ALTER TABLE automations ADD COLUMN claim_heartbeat_at INTEGER").run();
      }
    },
  },
  {
    // 跨会话统筹域九张 coord_* 表与索引；一次追加迁移建完，后续变更另起编号。
    id: "0012_session_coordination",
    touchedTables: [
      "coord_groups",
      "coord_members",
      "coord_recipes",
      "coord_inbox",
      "coord_requests",
      "coord_resources",
      "coord_work_orders",
      "coord_work_order_runs",
      "coord_decisions",
    ],
    checksumInput: [COORDINATION_SCHEMA_SQL],
    apply: (db: DatabaseSync) => db.exec(COORDINATION_SCHEMA_SQL),
  },
  {
    // 圆桌工作台 A 阶段：组状态/模式/组长就绪度/目标/结束时间 + 操作幂等表。
    // 新列用 PRAGMA table_info 判存在后 ALTER，老库首次打开即补齐且重复执行无副作用。
    id: "0013_session_coordination_roundtable_a",
    touchedTables: ["coord_groups", "coord_operations"],
    checksumInput: COORDINATION_ROUNDTABLE_A_CHECKSUM_INPUT,
    apply: applyCoordinationRoundtableAMigration,
  },
  {
    // 圆桌工作台 B 阶段：授权版本/暂停态、成员预留与控制态、委派事实表。
    id: "0014_session_coordination_roundtable_b",
    touchedTables: ["coord_groups", "coord_members", "coord_delegations"],
    checksumInput: COORDINATION_ROUNDTABLE_B_CHECKSUM_INPUT,
    apply: applyCoordinationRoundtableBMigration,
  },
  {
    // 圆桌工作台 C 阶段：受管副本、已批准检查配置、工单/步骤执行字段。
    id: "0015_session_coordination_roundtable_c",
    touchedTables: [
      "coord_leader_workspaces",
      "coord_check_configs",
      "coord_work_orders",
      "coord_work_order_runs",
    ],
    checksumInput: COORDINATION_ROUNDTABLE_C_CHECKSUM_INPUT,
    apply: applyCoordinationRoundtableCMigration,
  },
  {
    // 圆桌工作台 D 阶段 D0：工单运行记录绑定隔离端口 runToken。
    id: "0016_session_coordination_roundtable_d",
    touchedTables: ["coord_work_order_runs"],
    checksumInput: COORDINATION_ROUNDTABLE_D_CHECKSUM_INPUT,
    apply: applyCoordinationRoundtableDMigration,
  },
  {
    // 圆桌工作台 D 阶段 D1：集成计划/输入/候选/落地表、工单绑定列与门禁批准来源列。
    id: "0017_session_coordination_roundtable_d_integration",
    touchedTables: [
      "coord_integration_plans",
      "coord_integration_inputs",
      "coord_candidates",
      "coord_landings",
      "coord_work_orders",
      "coord_check_configs",
    ],
    checksumInput: COORDINATION_ROUNDTABLE_D_INTEGRATION_CHECKSUM_INPUT,
    apply: applyCoordinationRoundtableDIntegrationMigration,
  },
  {
    // 圆桌工作台 D 阶段 D2：候选自动返修委派、次数与失败签名。
    id: "0018_session_coordination_roundtable_d_verification",
    touchedTables: ["coord_candidates"],
    checksumInput: COORDINATION_ROUNDTABLE_D_VERIFICATION_CHECKSUM_INPUT,
    apply: applyCoordinationRoundtableDVerificationMigration,
  },
] as const;
/**
 * 已发布迁移的冻结顺序表。账本判定「最后应用的迁移」用的是 `ORDER BY id DESC LIMIT 1`，
 * 因此顺序必须与 id 的字典序一致。测试从这里派生条数与末位 id，新增迁移时只需在本文件
 * 登记一次，不必再去改散落在断言里的字面量（过去每次加迁移都会漏改一处）。
 */
export const TASKS_DATABASE_MIGRATION_IDS: readonly string[] = definitions.map(
  (migration) => migration.id,
);

export type TasksDatabaseMigrationScope = "base" | "controller-remote" | "source-server";

interface TasksDatabaseMigrationOptions {
  scope?: TasksDatabaseMigrationScope;
  dbPath?: string;
  transactionOpen?: boolean;
  migration?: DatabaseMigrationFacts;
  onProgress?: (phase: "migrating" | "committing", migration: DatabaseMigrationFacts) => void;
}

function prepareMigrations(scope: TasksDatabaseMigrationScope) {
  // 两端专属表仍归同库账本协调，不会为另一端创建无关表。
  const migrations =
    scope === "base"
      ? definitions
      : scope === "controller-remote"
        ? [
            {
              id: "0004_controller_remote_identity",
              checksumInput: [CONTROLLER_REMOTE_SCHEMA_SQL],
              touchedTables: ["controller_remote_identity_migrations"],
              apply: (db: DatabaseSync) => db.exec(CONTROLLER_REMOTE_SCHEMA_SQL),
            },
          ]
        : [
            {
              id: "0005_source_server_workspace_schema",
              checksumInput: SOURCE_SERVER_SCHEMA_CHECKSUM_INPUT,
              touchedTables: [
                "workspace_alias",
                "workspace_migration_schema_version",
                "workspace_migration_ledger",
                "workspace_migration_conflicts",
                "workspace_migration_ledger_v2",
                "workspace_migration_conflicts_v2",
              ],
              apply: adoptSourceServerWorkspaceSchema,
            },
          ];
  return migrations.map((migration) => ({
    id: migration.id,
    appVersion: "3.12.0",
    sql: JSON.stringify(migration.checksumInput),
    touchedTables: migration.touchedTables,
    apply: migration.apply,
    checksum: createHash("sha256").update(JSON.stringify(migration.checksumInput)).digest("hex"),
  }));
}

export async function runTasksDatabaseMigrations(
  db: DatabaseSync,
  scopeOrOptions: string | TasksDatabaseMigrationOptions = "base",
) {
  const options: TasksDatabaseMigrationOptions =
    typeof scopeOrOptions === "string"
      ? ["base", "controller-remote", "source-server"].includes(scopeOrOptions)
        ? { scope: scopeOrOptions as TasksDatabaseMigrationScope }
        : { dbPath: scopeOrOptions }
      : scopeOrOptions;
  const scope = options.scope ?? "base";
  const migrations = prepareMigrations(scope);
  if (!options.transactionOpen && areTasksDatabaseMigrationsApplied(db, scope))
    return { applied: [], backupSkipped: false };
  const facts = options.migration ?? {
    kind: inspectTasksMigrationKind(db, scope),
    executedCount: 0,
    committedCount: 0,
  };
  const path =
    options.dbPath ??
    String(
      db
        .prepare("pragma database_list")
        .all()
        .find((row) => row.name === "main")?.file ?? ":memory:",
    );
  // 内存库没有数据根：`dirname(":memory:")` 是 "."，据此推导会把备份写进进程 cwd。
  const databaseFile = databaseFileLocation(db);
  const directory = dirname(path);
  const dataRoot = basename(directory) === "v2" ? dirname(directory) : directory;
  const backupDirectory =
    databaseFile === undefined ? IN_MEMORY_BACKUP_DIRECTORY : join(dataRoot, "backup");
  let currentMigrationId: string | undefined;
  try {
    const result = await sqliteMigrations.migrate(db, migrations, {
      database: "tasks_schema",
      journalTable: "tasks_schema_migration",
      backupDirectories: [backupDirectory],
      transactionOpen: options.transactionOpen,
      onBeforeApply: (id) => {
        currentMigrationId = id;
        if (facts.kind === "none") facts.kind = "upgrade";
        if (facts.lastAppliedMigrationId === undefined) {
          const baseline = db
            .prepare("SELECT id FROM tasks_schema_migration ORDER BY id DESC LIMIT 1")
            .get();
          facts.lastAppliedMigrationId = baseline
            ? databaseMigrationIdSchema.safeParse(baseline.id).data
            : null;
        }
        options.onProgress?.("migrating", { ...facts });
      },
      onApplied: () => {
        facts.executedCount++;
      },
      onCommitting: () => {
        if (facts.lastAppliedMigrationId === undefined) {
          const baseline = db
            .prepare("SELECT id FROM tasks_schema_migration ORDER BY id DESC LIMIT 1")
            .get();
          facts.lastAppliedMigrationId = baseline
            ? databaseMigrationIdSchema.safeParse(baseline.id).data
            : null;
        }
        options.onProgress?.("committing", { ...facts });
      },
    });
    facts.committedCount = facts.executedCount;
    return result;
  } catch (error) {
    if (error && typeof error === "object" && currentMigrationId)
      Object.assign(error, { migrationId: currentMigrationId });
    throw error;
  }
}

function isMigrationApplied(db: DatabaseSync, id: string, checksum: string): boolean {
  const applied = db.prepare("SELECT checksum FROM tasks_schema_migration WHERE id=?").get(id);
  if (!applied) return false;
  if (applied.checksum !== checksum)
    throw Object.assign(new Error(`Task database migration checksum mismatch: ${id}`), {
      kind: "checksum_mismatch",
      migrationId: id,
    });
  return true;
}

/** 交接只复用已完成初始化；每个新连接按冻结账本确认，替换/清空文件不能假 ready。 */
export function areTasksDatabaseMigrationsApplied(
  db: DatabaseSync,
  scope: TasksDatabaseMigrationScope = "base",
): boolean {
  if (
    !db
      .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='tasks_schema_migration'")
      .get()
  )
    return false;
  return prepareMigrations(scope).every(({ id, checksum }) => isMigrationApplied(db, id, checksum));
}

/** 只读账本的展示预检，不授权执行；runner 拿锁后仍复查每一项。 */
export function inspectTasksMigrationKind(
  db: DatabaseSync,
  scope: TasksDatabaseMigrationScope = "base",
): DatabaseMigrationFacts["kind"] {
  const hasLedger = db
    .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='tasks_schema_migration'")
    .get();
  let pending = false;
  for (const { id, checksum } of prepareMigrations(scope)) {
    if (!hasLedger || !isMigrationApplied(db, id, checksum)) pending = true;
  }
  if (!pending) return "none";
  return db
    .prepare(
      "SELECT 1 FROM sqlite_master WHERE type='table' AND name NOT IN ('tasks_schema_migration', 'sqlite_sequence') LIMIT 1",
    )
    .get()
    ? "upgrade"
    : "initialize";
}

function adoptSchema(db: DatabaseSync): void {
  db.exec(TASK_INDEX_SCHEMA + AUTOMATION_SCHEMA + OFF_PEAK_SCHEMA);
  for (const [table, column, definition] of columns) {
    const existing = db.prepare(`PRAGMA table_info(${table})`).all();
    if (existing.some((entry) => entry.name === column)) continue;
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
    if (table === "automations" && column === "scheduled_run_count") {
      db.exec("UPDATE automations SET scheduled_run_count=run_count");
    }
  }
  db.exec(indexes);
  // 沿用已裁决的旧重复绑定保留策略，但不再吞掉权限/语法/磁盘等真实 SQL 错误。
  const duplicate = db
    .prepare(`SELECT 1 FROM off_peak_tasks WHERE ${activePredicate}
    GROUP BY workspace_key, session_id HAVING count(*)>1 LIMIT 1`)
    .get();
  if (!duplicate) db.exec(boundIndex);
}
