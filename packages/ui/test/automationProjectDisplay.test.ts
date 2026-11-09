import { describe, expect, it } from "vitest";
import { buildRemoteHostWorkspaceIdentity } from "@zcode/shared";
import type { VirtualProject } from "@zcode/services";
import type { ProjectAvailability } from "@/project-sidebar/contract.js";
import { projectKey } from "@/project-sidebar/view.js";
import {
  resolveAutomationProjectDisplay,
  resolveAutomationProjectHostId,
} from "@/settings/automationProjectDisplay.js";

const REMOTE_HOST_ID = "remote:ssh:host-1.example:22:zcode";
const REMOTE_ROOT = "/srv/app";
const REMOTE_IDENTITY = buildRemoteHostWorkspaceIdentity(REMOTE_HOST_ID, REMOTE_ROOT);
const SOURCE_SERVER_ID = "cloud-1";

function project(id: string, name: string, hostId = "local"): VirtualProject {
  return {
    id,
    hostId,
    name,
    roots: [{ rootPath: REMOTE_ROOT, position: 0, isPrimary: true }],
    deleted: false,
    pinned: false,
    nameOverridden: true,
    position: 0,
    createdAt: 1,
    updatedAt: 1,
  };
}

function availabilityOf(entries: ReadonlyArray<[VirtualProject, boolean]>) {
  return new Map<string, ProjectAvailability>(
    entries.map(([candidate, online]) => [projectKey(candidate), { online }]),
  );
}

describe("automation project host ownership", () => {
  it("prefers the persisted hostId, then parses workspaceIdentity, then falls back to local", () => {
    expect(
      resolveAutomationProjectHostId({
        hostId: REMOTE_HOST_ID,
        workspaceIdentity: REMOTE_IDENTITY,
      }),
    ).toBe(REMOTE_HOST_ID);
    expect(
      resolveAutomationProjectHostId({ hostId: null, workspaceIdentity: REMOTE_IDENTITY }),
    ).toBe(REMOTE_HOST_ID);
    expect(resolveAutomationProjectHostId({ hostId: null, workspaceIdentity: null })).toBe("local");
  });
});

describe("automation project display", () => {
  it("resolves a remote row by (hostId, projectId)", () => {
    const remoteProject = project("remote-project", "云机仓库", REMOTE_HOST_ID);
    expect(
      resolveAutomationProjectDisplay({
        automation: {
          projectId: "remote-project",
          hostId: REMOTE_HOST_ID,
          workspacePath: REMOTE_ROOT,
          workspaceIdentity: REMOTE_IDENTITY,
        },
        projects: [remoteProject],
        availability: availabilityOf([[remoteProject, true]]),
      }),
    ).toEqual({
      label: "云机仓库",
      resolved: true,
      offline: false,
      tooltip: "云机仓库 · /srv/app",
    });
  });

  it("appends the device name for source-server remote projects", () => {
    const hostId = `remote:server:${SOURCE_SERVER_ID}`;
    const remoteProject = project("remote-project", "云机仓库", hostId);
    const display = resolveAutomationProjectDisplay({
      automation: {
        projectId: "remote-project",
        hostId,
        workspacePath: REMOTE_ROOT,
        workspaceIdentity: buildRemoteHostWorkspaceIdentity(hostId, REMOTE_ROOT),
      },
      projects: [remoteProject],
      availability: availabilityOf([[remoteProject, true]]),
      deviceNames: new Map([[SOURCE_SERVER_ID, "云机一号"]]),
    });
    expect(display.label).toBe("云机仓库");
    expect(display.deviceLabel).toBe("云机一号");
  });

  it("degrades to the workspace path when the project is gone, never the raw identity", () => {
    expect(
      resolveAutomationProjectDisplay({
        automation: {
          projectId: "removed-project",
          hostId: REMOTE_HOST_ID,
          workspacePath: REMOTE_ROOT,
          workspaceIdentity: REMOTE_IDENTITY,
        },
        projects: [],
      }),
    ).toEqual({ label: REMOTE_ROOT, resolved: false, offline: false, tooltip: REMOTE_ROOT });
  });

  it("falls back to the path for legacy rows without projectId", () => {
    expect(
      resolveAutomationProjectDisplay({
        automation: {
          hostId: null,
          workspacePath: REMOTE_ROOT,
          workspaceIdentity: REMOTE_IDENTITY,
        },
        projects: [project("remote-project", "云机仓库", REMOTE_HOST_ID)],
      }),
    ).toMatchObject({ label: REMOTE_ROOT, resolved: false });
  });

  it("derives a readable path from the identity when workspacePath is empty", () => {
    const display = resolveAutomationProjectDisplay({
      automation: {
        projectId: "remote-project",
        hostId: REMOTE_HOST_ID,
        workspacePath: "",
        workspaceIdentity: REMOTE_IDENTITY,
      },
      projects: [],
    });
    expect(display.label).toBe(REMOTE_ROOT);
    expect(display.label).not.toContain("remote:");
  });

  it("marks cached offline projects while keeping their name", () => {
    const remoteProject = project("remote-project", "云机仓库", REMOTE_HOST_ID);
    const display = resolveAutomationProjectDisplay({
      automation: {
        projectId: "remote-project",
        hostId: REMOTE_HOST_ID,
        workspacePath: REMOTE_ROOT,
        workspaceIdentity: REMOTE_IDENTITY,
      },
      projects: [remoteProject],
      availability: availabilityOf([[remoteProject, false]]),
    });
    expect(display).toMatchObject({ label: "云机仓库", resolved: true, offline: true });
  });

  it("rejects a project id from another host namespace", () => {
    const localProject = project("shared-id", "本机项目", "local");
    expect(
      resolveAutomationProjectDisplay({
        automation: {
          projectId: "shared-id",
          hostId: REMOTE_HOST_ID,
          workspacePath: REMOTE_ROOT,
          workspaceIdentity: REMOTE_IDENTITY,
        },
        projects: [localProject],
      }),
    ).toMatchObject({ label: REMOTE_ROOT, resolved: false });
  });
});
