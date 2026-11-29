import { expect, it } from "vitest";
import type { RemoteProjectEntry } from "@zcode/services";
import type { TaskCatalogSourceSnapshot } from "@zcode/services/task-catalog";
import { createOfflineProjectService } from "../src/host/offlineProjectTree.js";

const HOST = "remote:server:source";

function entry(
  id: string,
  roots: string[],
  extra: Partial<RemoteProjectEntry> = {},
): RemoteProjectEntry {
  return {
    id,
    hostId: HOST,
    projectId: `project-${id}`,
    name: `Project ${id}`,
    roots: roots.map((rootPath, position) => ({
      rootPath,
      position,
      isPrimary: position === 0,
    })),
    legacyWorkspace: null,
    lastSyncedAt: 100,
    ...extra,
  };
}

function snapshot(
  workspacePath: string,
  snapshotAt: number,
  taskIds: string[],
): TaskCatalogSourceSnapshot {
  return {
    sourceServerId: "source",
    workspaceIdentity: `remote:server:source:${workspacePath}`,
    workspacePath,
    snapshotAt,
    tasks: taskIds.map((taskId) => ({
      meta: {
        taskId,
        traceId: `trace-${taskId}`,
        title: taskId,
        workspacePath,
        workspaceIdentity: `remote:server:source:${workspacePath}`,
        mode: "default",
        createdAt: 1,
        updatedAt: 2,
      },
      membership: { pinned: false, archived: false, active: true },
    })),
  };
}

it("离线项目树按最长 root 归属任务，并标记 sourceAvailability/快照时刻", async () => {
  const service = createOfflineProjectService({
    hostId: HOST,
    sourceServerId: "source",
    entries: [entry("a", ["/repo"]), entry("b", ["/repo/sub"])],
    catalog: {
      readServer: () => [snapshot("/repo", 1000, ["t1"]), snapshot("/repo/sub", 2000, ["t2"])],
    },
  });

  const tree = await service.readTree();
  expect(tree.sourceAvailability).toBe("offline");
  expect(tree.snapshotAt).toBe(2000);
  expect(tree.projects.map((project) => project.id).sort()).toEqual(["project-a", "project-b"]);
  expect(tree.tasks.map((task) => [task.taskId, task.projectId])).toEqual([
    ["t1", "project-a"],
    ["t2", "project-b"],
  ]);
});

it("离线项目树不接受任何写操作，统一报 project.host-offline", async () => {
  const service = createOfflineProjectService({
    hostId: HOST,
    sourceServerId: "source",
    entries: [entry("a", ["/repo"])],
    catalog: { readServer: () => [] },
  });
  await expect(service.saveProject({} as never)).rejects.toThrow("project.host-offline");
  await expect(service.readDirectory()).rejects.toThrow("project.host-offline");
  await expect(service.prepareSession()).rejects.toThrow("project.host-offline");
});
