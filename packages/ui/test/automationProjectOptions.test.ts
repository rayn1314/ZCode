// @vitest-environment jsdom
import { cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildRemoteHostWorkspaceIdentity } from "@zcode/shared";
import type { VirtualProject } from "@zcode/services";
import type { ProjectAvailability } from "@/project-sidebar/contract.js";
import { projectKey } from "@/project-sidebar/view.js";
import type { WorkspaceTabState } from "@/store/tabStore.js";
import {
  isRemoteAutomationWorkspace,
  resolveAutomationProjectOptions,
  useAutomationProjectOptions,
} from "@/hooks/useAutomationProjectOptions.js";
const service = vi.hoisted(() => ({
  readProjects: vi.fn(),
  readTree: vi.fn(async () => {
    throw new Error("task query forbidden");
  }),
  onMessage: () => ({ dispose() {} }),
}));
vi.mock("@/hooks/useWorkspaceServices.js", () => ({
  useBaseWorkspaceServices: () => services,
}));
// 项目目录是候选的唯一来源（本机 + 已登记远端）；没有 provider 时才退回 readProjects。
const directory = vi.hoisted(() => ({
  current: null as {
    availability: ReadonlyMap<string, ProjectAvailability>;
    tree?: { projects: VirtualProject[]; tasks: [] };
  } | null,
}));
vi.mock("@/project-sidebar/ProjectDirectoryProvider.js", () => ({
  useOptionalProjectDirectory: () => directory.current,
}));
const services = { projectService: service, broadcastService: { onMessage: service.onMessage } };
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  directory.current = null;
});
const project = (
  id: string,
  roots: string[] = [],
  extra: Partial<VirtualProject> = {},
): VirtualProject => ({
  id,
  hostId: "local",
  name: id,
  roots: roots.map((rootPath, position) => ({ rootPath, position, isPrimary: position === 0 })),
  deleted: false,
  pinned: false,
  nameOverridden: true,
  position: 0,
  createdAt: 1,
  updatedAt: 1,
  ...extra,
});

const REMOTE_HOST_ID = "remote:ssh:host-1.example:22:zcode";

function availabilityOf(
  entries: ReadonlyArray<[VirtualProject, boolean]>,
): ReadonlyMap<string, ProjectAvailability> {
  return new Map(
    entries.map(([candidate, online]) => [
      projectKey(candidate),
      { online } as ProjectAvailability,
    ]),
  );
}

function workspaceTab(
  overrides: Partial<WorkspaceTabState> & Pick<WorkspaceTabState, "id" | "workspacePath">,
): WorkspaceTabState {
  return {
    kind: "workspace",
    label: "",
    ...overrides,
  };
}

describe("automation virtual project options", () => {
  it("opening the project selector reads directories without querying tasks or auto-archiving", async () => {
    service.readProjects.mockResolvedValue([project("p", ["/unopened"])]);
    const { result } = renderHook(useAutomationProjectOptions);
    await waitFor(() => expect(result.current.map((option) => option.projectId)).toEqual(["p"]));
    expect(service.readProjects).toHaveBeenCalledOnce();
    expect(service.readTree).not.toHaveBeenCalled();
  });
  it("keeps empty projects and overlapping roots as distinct choices without open tabs", () => {
    expect(
      resolveAutomationProjectOptions([
        project("empty"),
        project("a", ["/same", "/extra"]),
        project("b", ["/same"]),
      ]),
    ).toEqual([
      { projectId: "empty", hostId: "local", workspacePath: "", label: "empty" },
      { projectId: "a", hostId: "local", workspacePath: "/same", label: "a" },
      { projectId: "b", hostId: "local", workspacePath: "/same", label: "b" },
    ]);
  });
  it("excludes deleted projects and remote entries from local scheduling", () => {
    expect(
      resolveAutomationProjectOptions([
        project("deleted", [], { deleted: true }),
        project("remote", [], { hostId: "remote:server:s" }),
      ]),
    ).toEqual([]);
    expect(
      isRemoteAutomationWorkspace(
        workspaceTab({
          id: "ssh",
          workspacePath: "/repo",
          remoteSessionId: "remote-session",
        }),
      ),
    ).toBe(true);
    expect(
      isRemoteAutomationWorkspace(
        workspaceTab({
          id: "identity",
          workspacePath: "/repo",
          workspaceIdentity: "ssh://host/repo",
        }),
      ),
    ).toBe(true);
    expect(
      isRemoteAutomationWorkspace(workspaceTab({ id: "local", workspacePath: "/repo/local" })),
    ).toBe(false);
  });

  it("adds online remote projects with identity and drops offline or rootless ones", () => {
    const local = project("local", ["E:/local"]);
    const online = project("online", ["/srv/app"], { hostId: REMOTE_HOST_ID });
    const offline = project("offline", ["/srv/off"], { hostId: REMOTE_HOST_ID });
    const rootless = project("rootless", [], { hostId: REMOTE_HOST_ID });
    const availability = availabilityOf([
      [local, true],
      [online, true],
      [offline, false],
      [rootless, true],
    ]);

    expect(
      resolveAutomationProjectOptions([local, online, offline, rootless], availability, {
        includeRemote: true,
      }),
    ).toEqual([
      { projectId: "local", hostId: "local", workspacePath: "E:/local", label: "local" },
      {
        projectId: "online",
        hostId: REMOTE_HOST_ID,
        workspacePath: "/srv/app",
        label: "online",
        workspaceIdentity: buildRemoteHostWorkspaceIdentity(REMOTE_HOST_ID, "/srv/app"),
      },
    ]);
  });

  it("keeps off-peak forms local-only: default scope never lists remote projects", () => {
    const local = project("local", ["E:/local"]);
    const online = project("online", ["/srv/app"], { hostId: REMOTE_HOST_ID });
    const availability = availabilityOf([
      [local, true],
      [online, true],
    ]);

    expect(resolveAutomationProjectOptions([local, online], availability)).toEqual([
      { projectId: "local", hostId: "local", workspacePath: "E:/local", label: "local" },
    ]);
  });

  it("reads availability from the project directory for the remote branch", async () => {
    const local = project("local", ["E:/local"]);
    const online = project("online", ["/srv/app"], { hostId: REMOTE_HOST_ID });
    service.readProjects.mockResolvedValue([local, online]);
    directory.current = { availability: availabilityOf([[online, true]]) };

    const { result } = renderHook(() => useAutomationProjectOptions({ includeRemote: true }));

    await waitFor(() =>
      expect(result.current.map((option) => option.projectId)).toEqual(["local", "online"]),
    );
    expect(result.current[1]?.workspaceIdentity).toBe(
      buildRemoteHostWorkspaceIdentity(REMOTE_HOST_ID, "/srv/app"),
    );
  });

  it("uses the merged project directory as the candidate source, including remote projects", async () => {
    // 本机 Host 的 readProjects() 只返回本机项目；远端候选只能来自目录 owner 的树。
    const local = project("local", ["E:/local"]);
    const remote = project("remote", ["/srv/app"], { hostId: REMOTE_HOST_ID });
    directory.current = {
      availability: availabilityOf([
        [local, true],
        [remote, true],
      ]),
      tree: { projects: [local, remote], tasks: [] },
    };

    const { result } = renderHook(() => useAutomationProjectOptions({ includeRemote: true }));

    await waitFor(() =>
      expect(result.current.map((option) => option.projectId)).toEqual(["local", "remote"]),
    );
    expect(service.readProjects).not.toHaveBeenCalled();
  });
});
