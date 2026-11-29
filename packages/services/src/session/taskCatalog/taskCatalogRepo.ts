import { mkdirSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname } from "node:path";
import { zcodeTaskMetaSchema, type ZCodeTaskMeta } from "@zcode/shared";

const { DatabaseSync } = createRequire(import.meta.url)(
  "node:sqlite",
) as typeof import("node:sqlite");

const CATALOG_SCHEMA_VERSION = 1;

export interface TaskCatalogSourceRef {
  sourceServerId: string;
  workspaceIdentity: string;
}

export interface TaskCatalogMembership {
  pinned: boolean;
  archived: boolean;
  active: boolean;
}

export interface TaskCatalogTask {
  meta: ZCodeTaskMeta;
  membership: TaskCatalogMembership;
}

export interface TaskCatalogSourceSnapshot extends TaskCatalogSourceRef {
  workspacePath: string;
  /** 最后一次成功从来源读取快照的时刻，只用于展示与 TTL，不是任务 revision。 */
  snapshotAt: number;
  tasks: TaskCatalogTask[];
}

export interface TaskCatalogStore {
  hasSource(ref: TaskCatalogSourceRef): boolean;
  readSource(ref: TaskCatalogSourceRef): TaskCatalogSourceSnapshot | null;
  /** 读取一台 Source 下全部 workspace 分区，供按 host 反查的离线项目树使用。 */
  readServer(sourceServerId: string): TaskCatalogSourceSnapshot[];
  replaceSource(input: {
    ref: TaskCatalogSourceRef;
    workspacePath: string;
    tasks: TaskCatalogTask[];
    now: number;
  }): void;
  deleteSource(sourceServerId: string): void;
  /** 删除 last_seen_at 早于 cutoff 的行与空分区，返回删除的行数。 */
  pruneStale(cutoff: number): number;
  close(): void;
}

export interface OpenTaskCatalogOptions {
  dbPath: string;
  onCorruptRow?: (error: unknown) => void;
}

/**
 * Hub/Controller 侧的离线任务摘要缓存。它不是任务真相：只有来源在线快照能写入，
 * 读取只提供摘要与 membership，任何命令仍回到来源 Node。
 */
export function openTaskCatalogStore(options: OpenTaskCatalogOptions): TaskCatalogStore {
  mkdirSync(dirname(options.dbPath), { recursive: true });
  const database = new DatabaseSync(options.dbPath);
  database.exec("PRAGMA busy_timeout = 5000");
  database.exec("PRAGMA journal_mode = WAL");
  database.exec("PRAGMA synchronous = NORMAL");
  migrate(database);

  const selectSource = database.prepare(
    "SELECT workspace_path, snapshot_at FROM task_catalog_source WHERE source_server_id = ? AND workspace_identity = ?",
  );
  const selectSourcesByServer = database.prepare(
    "SELECT workspace_identity, workspace_path, snapshot_at FROM task_catalog_source WHERE source_server_id = ? ORDER BY workspace_identity",
  );
  const selectRows = database.prepare(
    "SELECT workspace_path, task_id, meta_json, membership_json, last_seen_at FROM task_catalog_row WHERE source_server_id = ? AND workspace_identity = ? ORDER BY task_id",
  );
  const hasSourceStatement = database.prepare(
    "SELECT 1 AS present FROM task_catalog_source WHERE source_server_id = ? AND workspace_identity = ? LIMIT 1",
  );
  const deleteRowsForSource = database.prepare(
    "DELETE FROM task_catalog_row WHERE source_server_id = ? AND workspace_identity = ?",
  );
  const deleteSourceForRef = database.prepare(
    "DELETE FROM task_catalog_source WHERE source_server_id = ? AND workspace_identity = ?",
  );
  const deleteSourcesByServer = database.prepare(
    "DELETE FROM task_catalog_source WHERE source_server_id = ?",
  );
  const deleteRowsByServer = database.prepare(
    "DELETE FROM task_catalog_row WHERE source_server_id = ?",
  );
  const deleteStaleRows = database.prepare("DELETE FROM task_catalog_row WHERE last_seen_at < ?");
  const deleteStaleSources = database.prepare(
    "DELETE FROM task_catalog_source WHERE snapshot_at < ?",
  );
  const insertRow = database.prepare(
    "INSERT INTO task_catalog_row (source_server_id, workspace_identity, workspace_path, task_id, meta_json, membership_json, last_seen_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
  );
  const upsertSource = database.prepare(
    "INSERT INTO task_catalog_source (source_server_id, workspace_identity, workspace_path, snapshot_at) VALUES (?, ?, ?, ?) ON CONFLICT(source_server_id, workspace_identity) DO UPDATE SET workspace_path = excluded.workspace_path, snapshot_at = excluded.snapshot_at",
  );

  function readTasksForSource(
    sourceServerId: string,
    workspaceIdentity: string,
  ): TaskCatalogTask[] {
    const ref: TaskCatalogSourceRef = { sourceServerId, workspaceIdentity };
    const rows = selectRows.all(sourceServerId, workspaceIdentity) as Array<{
      workspace_path: string;
      task_id: string;
      meta_json: string;
      membership_json: string;
    }>;
    const tasks: TaskCatalogTask[] = [];
    for (const row of rows) {
      const parsed = parseTaskRow(row, ref, options.onCorruptRow);
      if (parsed) {
        tasks.push(parsed);
      }
    }
    return tasks;
  }

  function readSnapshot(ref: TaskCatalogSourceRef): TaskCatalogSourceSnapshot | null {
    const source = selectSource.get(ref.sourceServerId, ref.workspaceIdentity) as
      | { workspace_path: string; snapshot_at: number }
      | undefined;
    if (!source) {
      return null;
    }
    return {
      ...ref,
      workspacePath: source.workspace_path,
      snapshotAt: Number(source.snapshot_at),
      tasks: readTasksForSource(ref.sourceServerId, ref.workspaceIdentity),
    };
  }

  return {
    hasSource(ref) {
      return hasSourceStatement.get(ref.sourceServerId, ref.workspaceIdentity) != null;
    },

    readSource(ref) {
      return readSnapshot(ref);
    },

    readServer(sourceServerId) {
      const sources = selectSourcesByServer.all(sourceServerId) as Array<{
        workspace_identity: string;
        workspace_path: string;
        snapshot_at: number;
      }>;
      return sources.map((source) => ({
        sourceServerId,
        workspaceIdentity: source.workspace_identity,
        workspacePath: source.workspace_path,
        snapshotAt: Number(source.snapshot_at),
        tasks: readTasksForSource(sourceServerId, source.workspace_identity),
      }));
    },

    replaceSource(input) {
      runInTransaction(database, () => {
        deleteRowsForSource.run(input.ref.sourceServerId, input.ref.workspaceIdentity);
        deleteSourceForRef.run(input.ref.sourceServerId, input.ref.workspaceIdentity);
        for (const task of input.tasks) {
          insertRow.run(
            input.ref.sourceServerId,
            input.ref.workspaceIdentity,
            input.workspacePath,
            task.meta.taskId,
            JSON.stringify(task.meta),
            JSON.stringify({
              pinned: task.membership.pinned === true,
              archived: task.membership.archived === true,
              active: task.membership.active === true,
            }),
            input.now,
          );
        }
        upsertSource.run(
          input.ref.sourceServerId,
          input.ref.workspaceIdentity,
          input.workspacePath,
          input.now,
        );
      });
    },

    deleteSource(sourceServerId) {
      runInTransaction(database, () => {
        deleteRowsByServer.run(sourceServerId);
        deleteSourcesByServer.run(sourceServerId);
      });
    },

    pruneStale(cutoff) {
      return runInTransaction(database, () => {
        const removed = deleteStaleRows.run(cutoff).changes;
        deleteStaleSources.run(cutoff);
        return Number(removed);
      });
    },

    close() {
      database.close();
    },
  };
}

function migrate(database: import("node:sqlite").DatabaseSync): void {
  const row = database.prepare("PRAGMA user_version").get() as { user_version: number } | undefined;
  const version = Number(row?.user_version ?? 0);
  if (version > CATALOG_SCHEMA_VERSION) {
    throw new Error(
      `hub task catalog schema ${version} is newer than supported ${CATALOG_SCHEMA_VERSION}`,
    );
  }
  if (version === CATALOG_SCHEMA_VERSION) {
    return;
  }
  runInTransaction(database, () => {
    database.exec(`
      CREATE TABLE IF NOT EXISTS task_catalog_source (
        source_server_id   TEXT NOT NULL,
        workspace_identity TEXT NOT NULL,
        workspace_path     TEXT NOT NULL,
        snapshot_at        INTEGER NOT NULL,
        PRIMARY KEY (source_server_id, workspace_identity)
      );
      CREATE TABLE IF NOT EXISTS task_catalog_row (
        source_server_id   TEXT NOT NULL,
        workspace_identity TEXT NOT NULL,
        workspace_path     TEXT NOT NULL,
        task_id            TEXT NOT NULL,
        meta_json          TEXT NOT NULL,
        membership_json    TEXT NOT NULL,
        last_seen_at       INTEGER NOT NULL,
        PRIMARY KEY (source_server_id, workspace_identity, task_id)
      );
      CREATE INDEX IF NOT EXISTS task_catalog_row_last_seen
        ON task_catalog_row (last_seen_at);
    `);
    database.exec(`PRAGMA user_version = ${CATALOG_SCHEMA_VERSION}`);
  });
}

function runInTransaction<T>(database: import("node:sqlite").DatabaseSync, work: () => T): T {
  database.exec("BEGIN IMMEDIATE");
  try {
    const result = work();
    database.exec("COMMIT");
    return result;
  } catch (error) {
    try {
      database.exec("ROLLBACK");
    } catch {
      // 事务可能已因 IO 错误自动回滚；保留原始错误。
    }
    throw error;
  }
}

function parseTaskRow(
  row: {
    workspace_path: string;
    task_id: string;
    meta_json: string;
    membership_json: string;
  },
  ref: TaskCatalogSourceRef,
  onCorruptRow: ((error: unknown) => void) | undefined,
): TaskCatalogTask | null {
  try {
    const metaValue: unknown = JSON.parse(row.meta_json);
    const parsedMeta = zcodeTaskMetaSchema.safeParse(metaValue);
    if (!parsedMeta.success) {
      onCorruptRow?.(parsedMeta.error);
      return null;
    }
    const meta = parsedMeta.data;
    if (meta.taskId !== row.task_id || meta.workspaceIdentity !== ref.workspaceIdentity) {
      onCorruptRow?.(new Error(`catalog row identity mismatch: ${row.task_id}`));
      return null;
    }
    const membershipValue: unknown = JSON.parse(row.membership_json);
    if (
      typeof membershipValue !== "object" ||
      membershipValue === null ||
      typeof (membershipValue as { pinned?: unknown }).pinned !== "boolean" ||
      typeof (membershipValue as { archived?: unknown }).archived !== "boolean" ||
      typeof (membershipValue as { active?: unknown }).active !== "boolean"
    ) {
      onCorruptRow?.(new Error(`catalog membership invalid: ${row.task_id}`));
      return null;
    }
    const membership = membershipValue as TaskCatalogMembership;
    return {
      meta: {
        ...meta,
        // 路径只用于展示与 IO，身份是 workspaceIdentity；来源路径变化时按当前 scope 归一。
        workspacePath: row.workspace_path,
      },
      membership: {
        pinned: membership.pinned,
        archived: membership.archived,
        active: membership.active,
      },
    };
  } catch (error) {
    onCorruptRow?.(error);
    return null;
  }
}
