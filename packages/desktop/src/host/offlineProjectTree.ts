import { isPathInside } from "@zcode/shared/managed-worktree";
import type {
  IProjectService,
  ProjectTask,
  ProjectTree,
  RemoteProjectEntry,
  VirtualProject,
} from "@zcode/services";
import type { TaskCatalogSourceSnapshot, TaskCatalogStore } from "@zcode/services/task-catalog";

/**
 * 远端 Host 离线时的只读项目树投影。
 *
 * 来源权威仍是远端 Host 的 tasks-index：这里只把 Hub 目录里最后一次成功快照按项目入口
 * 分组，补出侧栏需要的 projectId / hostId。任何写操作与非读取方法一律 fail-closed，
 * 消费方（侧栏）通过 sourceAvailability: "offline" 保持在离线展示与重连导航。
 */
export function createOfflineProjectService(options: {
  hostId: string;
  sourceServerId: string;
  entries: readonly RemoteProjectEntry[];
  catalog: Pick<TaskCatalogStore, "readServer">;
}): IProjectService {
  const unavailable = async (): Promise<never> => {
    throw new Error("project.host-offline");
  };

  function buildProjects(includeDeleted: boolean | undefined): VirtualProject[] {
    return options.entries
      .filter((entry) => includeDeleted || entry.deleted !== true)
      .map((entry, index) => ({
        id: entry.projectId ?? `legacy:${entry.id}`,
        hostId: options.hostId,
        name: entry.name,
        nameOverridden: false,
        roots: entry.roots,
        position: entry.initialPosition ?? index,
        pinned: false,
        deleted: entry.deleted === true,
        createdAt: 0,
        updatedAt: 0,
      }));
  }

  function buildTasks(snapshots: readonly TaskCatalogSourceSnapshot[]): ProjectTask[] {
    const entries = options.entries.filter((entry) => entry.deleted !== true);
    const tasks: ProjectTask[] = [];
    for (const snapshot of snapshots) {
      const entry = findEntryForWorkspace(entries, snapshot);
      if (!entry) {
        continue;
      }
      for (const task of snapshot.tasks) {
        tasks.push({
          ...task.meta,
          projectId: entry.projectId,
          hostId: options.hostId,
          pinned: task.membership.pinned,
          archived: task.membership.archived,
        });
      }
    }
    return tasks;
  }

  function findEntryForWorkspace(
    entries: readonly RemoteProjectEntry[],
    snapshot: TaskCatalogSourceSnapshot,
  ): RemoteProjectEntry | undefined {
    // 多 root 项目重叠时取最长的匹配 root，与主目录优先的在线归属口径一致。
    let best: { entry: RemoteProjectEntry; rootLength: number } | undefined;
    for (const entry of entries) {
      for (const root of entry.roots) {
        if (!isPathInside(root.rootPath, snapshot.workspacePath)) {
          continue;
        }
        if (!best || root.rootPath.length > best.rootLength) {
          best = { entry, rootLength: root.rootPath.length };
        }
      }
    }
    return best?.entry;
  }

  return {
    async readTree(params) {
      const snapshots = options.catalog.readServer(options.sourceServerId);
      const snapshotAt = snapshots.reduce((latest, item) => Math.max(latest, item.snapshotAt), 0);
      return {
        projects: buildProjects(params?.includeDeleted),
        tasks: buildTasks(snapshots),
        sourceAvailability: "offline" as const,
        ...(snapshotAt > 0 ? { snapshotAt } : {}),
      } satisfies ProjectTree;
    },
    async readProjects(params) {
      return buildProjects(params?.includeDeleted);
    },
    readDirectory: unavailable,
    saveProject: unavailable,
    deleteProject: unavailable,
    restoreProject: unavailable,
    moveTask: unavailable,
    reorderProjects: unavailable,
    prepareSession: unavailable,
    measureProjectData: unavailable,
    deleteProjectData: unavailable,
    resolveSessionDirectories: unavailable,
  };
}
