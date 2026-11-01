import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import type { VirtualProject } from "#src/project-storage/contract.js";
import type { IProjectService } from "#src/project/contract.js";
import { createProjectService } from "#src/project/index.js";

it("routes every foreign project operation to its existing owner and never falls back to the local repository", async () => {
  const repository = vi.fn(async () => {
    throw new Error("must not read local storage");
  });
  const remote = {
    readDirectory: vi.fn(async () => ({ path: "/remote-home", entries: [] })),
    readProjects: vi.fn(async () => [] as VirtualProject[]),
    readTree: vi.fn(async () => ({ projects: [], tasks: [] })),
    saveProject: vi.fn(async () => ({ id: "remote-p" }) as VirtualProject),
    deleteProject: vi.fn(async () => {}),
    restoreProject: vi.fn(async () => ({ id: "remote-p" }) as VirtualProject),
    measureProjectData: vi.fn(async () => ({ projects: [] })),
    deleteProjectData: vi.fn(async () => ({
      freedBytes: 0,
      deletedSessions: 0,
      runningSessions: 0,
      referencedSessions: 0,
      failed: 0,
    })),
    moveTask: vi.fn(async () => {}),
    reorderProjects: vi.fn(async () => {}),
    prepareSession: vi.fn(async () => ({
      projectId: "remote-p",
      workspacePath: "/remote",
      additionalDirectories: ["/extra"],
    })),
    resolveSessionDirectories: vi.fn(async () => ({
      projectId: "remote-p",
      workspacePath: "/remote",
      additionalDirectories: ["/extra"],
    })),
  } satisfies IProjectService;
  const resolveHost = vi.fn(async (hostId: string) => {
    if (hostId === "offline") throw new Error("project.host-offline");
    return remote;
  });
  const service = createProjectService({ repository, workspaceDirectory: tmpdir(), resolveHost });
  await service.readTree({ hostId: "source" });
  await service.readProjects({ hostId: "source" });
  await service.readDirectory({ hostId: "source", path: "/remote" });
  await service.saveProject({ hostId: "source", roots: ["/missing-local-path"] });
  await service.deleteProject("remote-p", "source");
  await service.restoreProject("remote-p", "source");
  await service.measureProjectData(["remote-p"], "source");
  await service.deleteProjectData("remote-p", "source");
  await service.moveTask({
    hostId: "source",
    projectId: "remote-p",
    task: { workspacePath: "/remote", taskId: "s" },
    addMissingRoot: true,
  });
  await service.reorderProjects(["remote-p"], "source");
  expect(await service.prepareSession({ hostId: "source", projectId: "remote-p" })).toMatchObject({
    workspacePath: "/remote",
  });
  await service.resolveSessionDirectories({ workspacePath: "/remote", taskId: "s" }, "source");
  for (const method of Object.values(remote)) expect(method).toHaveBeenCalledTimes(1);
  expect(repository).not.toHaveBeenCalled();
  await expect(service.readTree({ hostId: "offline" })).rejects.toThrow("project.host-offline");
  expect(repository).not.toHaveBeenCalled();
});
