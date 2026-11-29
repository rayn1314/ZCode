import { expect, it, vi } from "vitest";
import type { ZCodeTaskMeta } from "@zcode/shared";
import type { IZCodeTaskService } from "@zcode/services";
import type { TaskCatalogSourceRef, TaskCatalogSourceSnapshot } from "@zcode/services/task-catalog";
import {
  createWindowHostControllerRuntime,
  type ResolvedWindowHostControllerSource,
  type WindowHostTaskCatalogPort,
} from "../src/host/windowHostControllerService.js";

const IDENTITY = "remote:server:source:/repo";

function meta(taskId: string, overrides: Partial<ZCodeTaskMeta> = {}): ZCodeTaskMeta {
  return {
    taskId,
    traceId: `trace-${taskId}`,
    title: `Task ${taskId}`,
    workspacePath: "/repo",
    workspaceIdentity: IDENTITY,
    mode: "default",
    createdAt: 1,
    updatedAt: 2,
    status: "completed",
    ...overrides,
  };
}

function createFakeCatalog(initial: TaskCatalogSourceSnapshot[] = []) {
  const snapshots = new Map<string, TaskCatalogSourceSnapshot>();
  const keyOf = (ref: TaskCatalogSourceRef) => `${ref.sourceServerId}\0${ref.workspaceIdentity}`;
  for (const snapshot of initial) snapshots.set(keyOf(snapshot), snapshot);
  let failWrites = false;
  const replaceSource = vi.fn<WindowHostTaskCatalogPort["replaceSource"]>((input) => {
    if (failWrites) throw new Error("catalog disk full");
    snapshots.set(keyOf(input.ref), {
      ...input.ref,
      workspacePath: input.workspacePath,
      snapshotAt: input.now,
      tasks: input.tasks.map((task) => ({
        meta: { ...task.meta, workspacePath: input.workspacePath },
        membership: task.membership,
      })),
    });
  });
  return {
    port: {
      hasSource: (ref: TaskCatalogSourceRef) => snapshots.has(keyOf(ref)),
      readSource: (ref: TaskCatalogSourceRef) => snapshots.get(keyOf(ref)) ?? null,
      replaceSource,
    } satisfies WindowHostTaskCatalogPort,
    failWrites(value: boolean) {
      failWrites = value;
    },
    replaceSource,
  };
}

function createTaskService(tasks: ZCodeTaskMeta[]) {
  return {
    listTasks: async () => tasks.filter((task) => task.status !== undefined),
    listPinnedTasks: async () => [],
    listArchivedTasks: async () => [],
  } as unknown as IZCodeTaskService;
}

const scope = {
  kind: "remote" as const,
  sourceServerId: "source",
  workspacePath: "/repo",
  workspaceIdentity: IDENTITY,
};

const query = {
  kind: "all" as const,
  workspaceScopes: [scope],
  sortBy: "updated" as const,
};

function createRuntime(
  catalog: WindowHostTaskCatalogPort,
  resolveSource: () => ResolvedWindowHostControllerSource,
) {
  const onTaskCatalogError = vi.fn();
  const runtime = createWindowHostControllerRuntime({
    createId: () => crypto.randomUUID(),
    readHostTaskList: vi.fn(),
    resolveSource,
    taskCatalog: catalog,
    onTaskCatalogError,
  });
  return { runtime, onTaskCatalogError };
}

it("冷启动时离线 source 从目录水合 stale 摘要，且不触发在线读取", async () => {
  const catalog = createFakeCatalog([
    {
      sourceServerId: "source",
      workspaceIdentity: IDENTITY,
      workspacePath: "/repo",
      snapshotAt: 1000,
      tasks: [
        { meta: meta("t1"), membership: { pinned: false, archived: false, active: true } },
        { meta: meta("t2"), membership: { pinned: true, archived: false, active: true } },
      ],
    },
  ]);
  const { runtime } = createRuntime(catalog.port, () => ({
    scope,
    sourceAvailability: "offline",
  }));
  try {
    const result = await runtime.service.listTaskList(query);
    expect(result.items.map((item) => item.taskId).sort()).toEqual(["t1", "t2"]);
    expect(result.items.every((item) => item.sourceAvailability === "offline")).toBe(true);
    expect(catalog.replaceSource).not.toHaveBeenCalled();
  } finally {
    runtime.dispose();
  }
});

it("在线快照回写目录，并与水合行在同一键上原位替换", async () => {
  const catalog = createFakeCatalog([
    {
      sourceServerId: "source",
      workspaceIdentity: IDENTITY,
      workspacePath: "/repo",
      snapshotAt: 1000,
      tasks: [{ meta: meta("t1"), membership: { pinned: false, archived: false, active: true } }],
    },
  ]);
  let current: ResolvedWindowHostControllerSource = {
    scope,
    sourceAvailability: "offline",
  };
  const { runtime } = createRuntime(catalog.port, () => current);
  try {
    const stale = await runtime.service.listTaskList(query);
    expect(stale.items.map((item) => item.taskId)).toEqual(["t1"]);

    current = {
      scope: { ...scope, remoteSessionId: "session-2" },
      taskService: createTaskService([meta("t1", { updatedAt: 9, title: "Renamed" }), meta("t2")]),
      sourceAvailability: "online",
    };
    // resolveSource 返回的 scope 换成带 remoteSessionId 的新一代，sourceKey 仍按 sourceServerId 命中。
    const online = await runtime.service.listTaskList(query);
    expect(online.items.map((item) => item.taskId).sort()).toEqual(["t1", "t2"]);
    expect(online.items.every((item) => item.sourceAvailability === "online")).toBe(true);
    expect(online.items.find((item) => item.taskId === "t1")?.title).toBe("Renamed");

    expect(catalog.replaceSource).toHaveBeenCalledTimes(1);
    const written = catalog.port.readSource({
      sourceServerId: "source",
      workspaceIdentity: IDENTITY,
    });
    expect(written?.tasks.map((task) => task.meta.taskId).sort()).toEqual(["t1", "t2"]);
  } finally {
    runtime.dispose();
  }
});

it("目录写入失败不影响在线列表，只上报目录错误", async () => {
  const catalog = createFakeCatalog();
  catalog.failWrites(true);
  const { runtime, onTaskCatalogError } = createRuntime(catalog.port, () => ({
    scope,
    taskService: createTaskService([meta("t1")]),
    sourceAvailability: "online",
  }));
  try {
    const result = await runtime.service.listTaskList(query);
    expect(result.items.map((item) => item.taskId)).toEqual(["t1"]);
    expect(result.items[0]?.sourceAvailability).toBe("online");
    expect(onTaskCatalogError).toHaveBeenCalledWith(scope, "write", expect.any(Error));
  } finally {
    runtime.dispose();
  }
});

it("运行中断连保留内存行，不会再用目录覆盖较新的在线快照", async () => {
  const catalog = createFakeCatalog([
    {
      sourceServerId: "source",
      workspaceIdentity: IDENTITY,
      workspacePath: "/repo",
      snapshotAt: 1000,
      tasks: [
        { meta: meta("stale"), membership: { pinned: false, archived: false, active: true } },
      ],
    },
  ]);
  let current: ResolvedWindowHostControllerSource = {
    scope,
    taskService: createTaskService([meta("live")]),
    sourceAvailability: "online",
  };
  const { runtime } = createRuntime(catalog.port, () => current);
  try {
    await runtime.service.listTaskList(query);
    expect(catalog.replaceSource).toHaveBeenCalledTimes(1);

    current = { scope, sourceAvailability: "offline" };
    runtime.disconnectSource(scope);
    const afterDisconnect = await runtime.service.listTaskList(query);
    expect(afterDisconnect.items.map((item) => item.taskId)).toEqual(["live"]);
    expect(afterDisconnect.items[0]?.sourceAvailability).toBe("offline");
    // 断连不重新水合目录，也不会把旧的 stale 行塞回来。
    expect(catalog.replaceSource).toHaveBeenCalledTimes(1);
  } finally {
    runtime.dispose();
  }
});
