import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { createProjectId, createSessionId, type SessionId } from "@zcode/contracts";
import { SqliteSessionStore } from "../src/storage/session-store/sqlite-session-store.js";
import {
  isPresenceRowLive,
  readPresenceIdentity,
} from "../src/storage/session-store/presence-liveness.js";

/**
 * 在线表判活与启动清扫（spec core/spec/crash-boundary-marker.md 的 presence 部分）。
 *
 * - 跨 boot_id / 同 boot 内 pid 复用（Linux）/ 死 pid 的行必须被清；
 * - 当前进程 / 同 boot 活进程的行不能被误删；
 * - 删除预检与启动清扫共用 `isPresenceRowLive`，不得出现第二套判据。
 */

const roots: string[] = [];
const linuxOnly = process.platform === "linux" ? it : it.skip;
const DEAD_PID = 2_147_483_000;

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function tempDbPath(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "presence-liveness-"));
  roots.push(root);
  return join(root, "session.sqlite");
}

async function createSession(store: SqliteSessionStore, id: string): Promise<SessionId> {
  const sessionId = createSessionId(id);
  await store.createSession({
    id: sessionId,
    projectID: createProjectId("presence"),
    slug: id,
    directory: "/work/example",
    title: id,
    version: "1",
  });
  return sessionId;
}

async function seedSession(dbPath: string, id: string): Promise<SessionId> {
  const store = await SqliteSessionStore.open({ dbPath });
  try {
    return await createSession(store, id);
  } finally {
    store.close();
  }
}

function insertPresence(
  dbPath: string,
  rows: Array<{
    sessionId: string;
    ownerId: string;
    processId: number;
    bootId?: string | null;
    pidStartTime?: string | null;
  }>,
): void {
  const db = new DatabaseSync(dbPath);
  try {
    const insert = db.prepare(
      "insert into session_runtime_presence(session_id,owner_id,process_id,boot_id,pid_start_time) values(?,?,?,?,?)",
    );
    for (const row of rows) {
      insert.run(
        row.sessionId,
        row.ownerId,
        row.processId,
        row.bootId ?? null,
        row.pidStartTime ?? null,
      );
    }
  } finally {
    db.close();
  }
}

function readPresence(dbPath: string) {
  const db = new DatabaseSync(dbPath);
  try {
    return db
      .prepare(
        "select session_id,owner_id,process_id,boot_id,pid_start_time from session_runtime_presence order by owner_id",
      )
      .all() as Array<{
      session_id: string;
      owner_id: string;
      process_id: number;
      boot_id: string | null;
      pid_start_time: string | null;
    }>;
  } finally {
    db.close();
  }
}

describe("session_runtime_presence liveness", () => {
  it("跨 boot_id 的行即使 pid 还活着也判陈旧", () => {
    const identity = { bootId: "boot-b", pidStartTime: undefined };
    expect(
      isPresenceRowLive(
        { owner_id: "x", process_id: process.pid, boot_id: "boot-a", pid_start_time: null },
        identity,
      ),
    ).toBe(false);
  });

  it("死 pid 的行判陈旧（跨平台的降级判据）", () => {
    expect(
      isPresenceRowLive(
        { owner_id: "x", process_id: DEAD_PID, boot_id: null, pid_start_time: null },
        readPresenceIdentity(),
      ),
    ).toBe(false);
  });

  it("当前进程的行判存活", () => {
    const identity = readPresenceIdentity();
    expect(
      isPresenceRowLive(
        {
          owner_id: "x",
          process_id: process.pid,
          boot_id: identity.bootId ?? null,
          pid_start_time: identity.pidStartTime ?? null,
        },
        identity,
      ),
    ).toBe(true);
  });

  linuxOnly("同一 boot 内 pid_start_time 不匹配判陈旧（pid 复用）", () => {
    const identity = readPresenceIdentity();
    const wrongStartTime = identity.pidStartTime === "1" ? "2" : "1";
    expect(
      isPresenceRowLive(
        {
          owner_id: "x",
          process_id: process.pid,
          boot_id: identity.bootId ?? null,
          pid_start_time: wrongStartTime,
        },
        identity,
      ),
    ).toBe(false);
  });

  it("启动清扫删除死 pid 行，保留当前进程与活进程行", async () => {
    const dbPath = await tempDbPath();
    const sessionId = await seedSession(dbPath, "s1");
    const identity = readPresenceIdentity();
    insertPresence(dbPath, [
      { sessionId, ownerId: "dead-owner", processId: DEAD_PID },
      {
        sessionId,
        ownerId: "live-owner",
        processId: process.pid,
        bootId: identity.bootId,
        pidStartTime: identity.pidStartTime,
      },
    ]);

    const reopened = await SqliteSessionStore.open({ dbPath });
    try {
      const rows = readPresence(dbPath);
      expect(rows.map((row) => row.owner_id)).toEqual(["live-owner"]);
    } finally {
      reopened.close();
    }
  });

  linuxOnly("启动清扫删除跨 boot_id 的行（pid 被复用的典型场景）", async () => {
    const dbPath = await tempDbPath();
    const sessionId = await seedSession(dbPath, "s1");
    const identity = readPresenceIdentity();
    insertPresence(dbPath, [
      {
        sessionId,
        ownerId: "previous-boot",
        processId: process.pid,
        bootId: "previous-boot-id",
        pidStartTime: identity.pidStartTime,
      },
    ]);

    const reopened = await SqliteSessionStore.open({ dbPath });
    try {
      expect(readPresence(dbPath)).toEqual([]);
    } finally {
      reopened.close();
    }
  });

  linuxOnly("启动清扫删除同 boot 但 pid_start_time 不匹配的行", async () => {
    const dbPath = await tempDbPath();
    const sessionId = await seedSession(dbPath, "s1");
    const identity = readPresenceIdentity();
    const wrongStartTime = identity.pidStartTime === "1" ? "2" : "1";
    insertPresence(dbPath, [
      {
        sessionId,
        ownerId: "reused-pid",
        processId: process.pid,
        bootId: identity.bootId,
        pidStartTime: wrongStartTime,
      },
    ]);

    const reopened = await SqliteSessionStore.open({ dbPath });
    try {
      expect(readPresence(dbPath)).toEqual([]);
    } finally {
      reopened.close();
    }
  });

  it("注册的行带当前 boot 身份，且不会被自己的清扫删掉", async () => {
    const dbPath = await tempDbPath();
    const store = await SqliteSessionStore.open({ dbPath });
    try {
      const sessionId = await createSession(store, "s1");
      await store.registerSessionRuntime(sessionId);
      const rows = readPresence(dbPath);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        session_id: sessionId,
        process_id: process.pid,
        boot_id: readPresenceIdentity().bootId ?? null,
      });
    } finally {
      store.close();
    }
  });

  it("删除预检与启动清扫同判据：死 pid 行被删且不阻塞，活行仍视为 foreignRuntime", async () => {
    const dbPath = await tempDbPath();
    const store = await SqliteSessionStore.open({ dbPath });
    try {
      const sessionId = await createSession(store, "s1");
      const identity = readPresenceIdentity();
      insertPresence(dbPath, [
        { sessionId, ownerId: "dead-owner", processId: DEAD_PID },
        {
          sessionId,
          ownerId: "live-owner",
          processId: process.pid,
          bootId: identity.bootId,
          pidStartTime: identity.pidStartTime,
        },
      ]);

      const snapshot = await store.inspectSessionDeletion(sessionId);
      expect(snapshot.foreignRuntime).toBe(true);
      // 死 pid 行被同一判据清掉，活行保留。
      expect(readPresence(dbPath).map((row) => row.owner_id)).toEqual(["live-owner"]);
    } finally {
      store.close();
    }
  });
});
