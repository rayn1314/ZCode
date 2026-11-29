import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "vitest";
import type { ZCodeTaskMeta } from "@zcode/shared";
import {
  openTaskCatalogStore,
  type TaskCatalogSourceRef,
  type TaskCatalogTask,
} from "../src/session/taskCatalog/index.js";

// 契约：catalog 是来源快照的只读物化视图，不是任务真相。
// 全量替换即收敛删除；分区键只含 (sourceServerId, workspaceIdentity, taskId)；
// 损坏行只跳过自己，不拖垮同分区其他行。

const { DatabaseSync } = createRequire(import.meta.url)(
  "node:sqlite",
) as typeof import("node:sqlite");

const SOURCE_A: TaskCatalogSourceRef = {
  sourceServerId: "server-a",
  workspaceIdentity: "/work/app",
};
const SOURCE_B: TaskCatalogSourceRef = {
  sourceServerId: "server-b",
  workspaceIdentity: "/work/app",
};

async function tempDb(): Promise<{ dir: string; dbPath: string }> {
  const dir = await mkdtemp(join(tmpdir(), "task-catalog-"));
  return { dir, dbPath: join(dir, "hub-task-catalog.sqlite") };
}

function meta(taskId: string, workspaceIdentity: string, updatedAt = 1): ZCodeTaskMeta {
  return {
    taskId,
    traceId: `trace-${taskId}`,
    title: `Task ${taskId}`,
    workspacePath: `/work/${workspaceIdentity.replace(/^\/work\//, "")}`,
    workspaceIdentity,
    createdAt: 1,
    updatedAt,
    mode: "default",
  };
}

function task(taskId: string, workspaceIdentity: string, updatedAt = 1): TaskCatalogTask {
  return {
    meta: meta(taskId, workspaceIdentity, updatedAt),
    membership: { pinned: false, archived: false, active: true },
  };
}

test("replaceSource 全量替换：缺失行被删除，membership 与 snapshotAt 更新", async () => {
  const { dir, dbPath } = await tempDb();
  try {
    const store = openTaskCatalogStore({ dbPath });
    try {
      assert.equal(store.hasSource(SOURCE_A), false);
      assert.equal(store.readSource(SOURCE_A), null);

      store.replaceSource({
        ref: SOURCE_A,
        workspacePath: "/work/app",
        now: 1000,
        tasks: [task("t1", SOURCE_A.workspaceIdentity), task("t2", SOURCE_A.workspaceIdentity)],
      });
      assert.equal(store.hasSource(SOURCE_A), true);

      const first = store.readSource(SOURCE_A);
      assert.ok(first);
      assert.equal(first.snapshotAt, 1000);
      assert.deepEqual(
        first.tasks.map((entry) => entry.meta.taskId),
        ["t1", "t2"],
      );

      store.replaceSource({
        ref: SOURCE_A,
        workspacePath: "/work/app",
        now: 2000,
        tasks: [
          {
            meta: meta("t2", SOURCE_A.workspaceIdentity, 7),
            membership: { pinned: true, archived: false, active: true },
          },
          task("t3", SOURCE_A.workspaceIdentity),
        ],
      });

      const second = store.readSource(SOURCE_A);
      assert.ok(second);
      assert.equal(second.snapshotAt, 2000);
      assert.deepEqual(
        second.tasks.map((entry) => entry.meta.taskId),
        ["t2", "t3"],
        "t1 不在新快照里，应被视为删除",
      );
      const t2 = second.tasks.find((entry) => entry.meta.taskId === "t2");
      assert.deepEqual(t2?.membership, { pinned: true, archived: false, active: true });
      assert.equal(t2?.meta.updatedAt, 7);
    } finally {
      store.close();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("同一 taskId 在不同 Source 下互不覆盖", async () => {
  const { dir, dbPath } = await tempDb();
  try {
    const store = openTaskCatalogStore({ dbPath });
    try {
      store.replaceSource({
        ref: SOURCE_A,
        workspacePath: "/work/app",
        now: 1000,
        tasks: [task("shared", SOURCE_A.workspaceIdentity)],
      });
      store.replaceSource({
        ref: SOURCE_B,
        workspacePath: "/work/app",
        now: 2000,
        tasks: [task("shared", SOURCE_B.workspaceIdentity)],
      });

      assert.equal(store.readSource(SOURCE_A)?.tasks.length, 1);
      assert.equal(store.readSource(SOURCE_B)?.tasks.length, 1);

      store.deleteSource("server-a");
      assert.equal(store.hasSource(SOURCE_A), false);
      assert.equal(store.hasSource(SOURCE_B), true);
    } finally {
      store.close();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("来源路径变化时按 workspaceIdentity 归一到新路径", async () => {
  const { dir, dbPath } = await tempDb();
  try {
    const store = openTaskCatalogStore({ dbPath });
    try {
      store.replaceSource({
        ref: SOURCE_A,
        workspacePath: "/home/old/app",
        now: 1000,
        tasks: [task("t1", SOURCE_A.workspaceIdentity)],
      });
      store.replaceSource({
        ref: SOURCE_A,
        workspacePath: "/srv/new/app",
        now: 2000,
        tasks: [task("t1", SOURCE_A.workspaceIdentity)],
      });

      const snapshot = store.readSource(SOURCE_A);
      assert.ok(snapshot);
      assert.equal(snapshot.workspacePath, "/srv/new/app");
      assert.equal(snapshot.tasks[0]?.meta.workspacePath, "/srv/new/app");
    } finally {
      store.close();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("损坏 meta_json 只跳过该行，同分区其他行正常读取", async () => {
  const { dir, dbPath } = await tempDb();
  try {
    const store = openTaskCatalogStore({ dbPath });
    store.replaceSource({
      ref: SOURCE_A,
      workspacePath: "/work/app",
      now: 1000,
      tasks: [task("good", SOURCE_A.workspaceIdentity), task("bad", SOURCE_A.workspaceIdentity)],
    });
    store.close();

    const raw = new DatabaseSync(dbPath);
    raw
      .prepare("UPDATE task_catalog_row SET meta_json = ? WHERE task_id = ?")
      .run("{not-json", "bad");
    raw.close();

    const corruptRows: unknown[] = [];
    const reopened = openTaskCatalogStore({
      dbPath,
      onCorruptRow: (error) => corruptRows.push(error),
    });
    try {
      const snapshot = reopened.readSource(SOURCE_A);
      assert.ok(snapshot);
      assert.deepEqual(
        snapshot.tasks.map((entry) => entry.meta.taskId),
        ["good"],
      );
      assert.equal(corruptRows.length, 1);
    } finally {
      reopened.close();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("meta 与分区身份不匹配的行被拒绝", async () => {
  const { dir, dbPath } = await tempDb();
  try {
    const store = openTaskCatalogStore({ dbPath });
    store.replaceSource({
      ref: SOURCE_A,
      workspacePath: "/work/app",
      now: 1000,
      tasks: [task("t1", SOURCE_A.workspaceIdentity)],
    });
    store.close();

    const raw = new DatabaseSync(dbPath);
    raw
      .prepare("UPDATE task_catalog_row SET meta_json = ? WHERE task_id = ?")
      .run(JSON.stringify(meta("t1", "/work/other")), "t1");
    raw.close();

    const corruptRows: unknown[] = [];
    const reopened = openTaskCatalogStore({
      dbPath,
      onCorruptRow: (error) => corruptRows.push(error),
    });
    try {
      assert.deepEqual(reopened.readSource(SOURCE_A)?.tasks, []);
      assert.equal(corruptRows.length, 1);
    } finally {
      reopened.close();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("pruneStale 删除过期行与空分区，保留仍被见到的分区", async () => {
  const { dir, dbPath } = await tempDb();
  try {
    const store = openTaskCatalogStore({ dbPath });
    try {
      store.replaceSource({
        ref: SOURCE_A,
        workspacePath: "/work/app",
        now: 1000,
        tasks: [task("old", SOURCE_A.workspaceIdentity)],
      });
      store.replaceSource({
        ref: SOURCE_B,
        workspacePath: "/work/app",
        now: 9000,
        tasks: [task("fresh", SOURCE_B.workspaceIdentity)],
      });

      assert.equal(store.pruneStale(5000), 1);
      assert.equal(store.hasSource(SOURCE_A), false);
      assert.equal(store.hasSource(SOURCE_B), true);
      assert.equal(store.readSource(SOURCE_B)?.tasks.length, 1);
    } finally {
      store.close();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("readServer 按 host 枚举全部分区，别台 Source 的同路径分区不混入", async () => {
  const { dir, dbPath } = await tempDb();
  try {
    const store = openTaskCatalogStore({ dbPath });
    try {
      store.replaceSource({
        ref: SOURCE_A,
        workspacePath: "/work/app",
        now: 1000,
        tasks: [task("t1", SOURCE_A.workspaceIdentity, 3)],
      });
      store.replaceSource({
        ref: { sourceServerId: "server-a", workspaceIdentity: "/work/other" },
        workspacePath: "/work/other",
        now: 2000,
        tasks: [
          task("t2", "/work/other"),
          {
            meta: meta("t3", "/work/other"),
            membership: { pinned: true, archived: false, active: true },
          },
        ],
      });
      store.replaceSource({
        ref: SOURCE_B,
        workspacePath: "/work/app",
        now: 3000,
        tasks: [task("t4", SOURCE_B.workspaceIdentity)],
      });

      const partitions = store.readServer("server-a");
      assert.deepEqual(
        partitions.map((entry) => [entry.workspaceIdentity, entry.workspacePath, entry.snapshotAt]),
        [
          ["/work/app", "/work/app", 1000],
          ["/work/other", "/work/other", 2000],
        ],
      );
      assert.deepEqual(
        partitions[1]?.tasks.map((entry) => [entry.meta.taskId, entry.membership.pinned]),
        [
          ["t2", false],
          ["t3", true],
        ],
      );
      assert.deepEqual(store.readServer("missing"), []);
    } finally {
      store.close();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("两个连接共用一个文件：写入可见，短事务不互相阻塞", async () => {
  const { dir, dbPath } = await tempDb();
  try {
    const writer = openTaskCatalogStore({ dbPath });
    const reader = openTaskCatalogStore({ dbPath });
    try {
      writer.replaceSource({
        ref: SOURCE_A,
        workspacePath: "/work/app",
        now: 1000,
        tasks: [task("t1", SOURCE_A.workspaceIdentity)],
      });
      assert.equal(reader.readSource(SOURCE_A)?.tasks.length, 1);

      writer.replaceSource({
        ref: SOURCE_B,
        workspacePath: "/work/app",
        now: 2000,
        tasks: [task("t1", SOURCE_B.workspaceIdentity)],
      });
      assert.equal(reader.hasSource(SOURCE_B), true);
    } finally {
      reader.close();
      writer.close();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
