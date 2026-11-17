// 全局工作流按环境分列（packages/ui/spec/saved-workflow-global-environments.md）：
// 这里只钉纯派生——环境聚合、在线态、代表项目、host 身份解析与复制候选。
import { describe, expect, it } from "vitest";
import { buildRemoteHostWorkspaceIdentity } from "@zcode/shared";
import type { VirtualProject } from "@zcode/services";
import type { ProjectAvailability, RemoteProjectHost } from "@/project-sidebar/contract.js";

import { projectKey } from "@/project-sidebar/view.js";
import {
  LOCAL_HOST_ID,
  buildSavedWorkflowEnvironments,
  resolveHostIdFromWorkspace,
  savedWorkflowEnvRouteProject,
  selectSavedWorkflowCopyTargets,
  toSavedWorkflowProjectOption,
} from "@/settings/saved-workflows/savedWorkflowEnvironments.js";

const SSH_HOST = "remote:ssh:box.example:22:zcode";
const WSL_HOST = "remote:wsl:ubuntu:dev";

function project(params: {
  id: string;
  name: string;
  hostId?: string;
  root?: string;
  deleted?: boolean;
}): VirtualProject {
  return {
    id: params.id,
    hostId: params.hostId ?? LOCAL_HOST_ID,
    name: params.name,
    roots: [{ rootPath: params.root ?? `/repos/${params.id}`, position: 0, isPrimary: true }],
    deleted: params.deleted ?? false,
    pinned: false,
    nameOverridden: true,
    position: 0,
    createdAt: 1,
    updatedAt: 1,
  };
}

function host(id: string, target: RemoteProjectHost["target"]): RemoteProjectHost {
  return {
    id,
    membershipId: `membership-${id}`,
    kind: target?.kind ?? "ssh",
    target,
    position: 0,
  };
}

function availabilityOf(entries: ReadonlyArray<[VirtualProject, boolean]>) {
  return new Map<string, ProjectAvailability>(
    entries.map(([candidate, online]) => [projectKey(candidate), { online }]),
  );
}

describe("buildSavedWorkflowEnvironments", () => {
  it("本机环境恒在，即便一个项目都没有", () => {
    const environments = buildSavedWorkflowEnvironments({
      projects: [],
      hosts: [],
      localLabel: "本机",
    });
    expect(environments).toHaveLength(1);
    expect(environments[0]?.hostId).toBe(LOCAL_HOST_ID);
    expect(environments[0]?.label).toBe("本机");
    expect(environments[0]?.online).toBe(true);
    expect(environments[0]?.projects).toEqual([]);
    // 本机全局根不靠项目路由，代表项目可以为空。
    expect(environments[0]?.representative).toBeNull();
  });

  it("远端按 host 分组，本机在首、远端按显示名排序", () => {
    const environments = buildSavedWorkflowEnvironments({
      projects: [
        project({ id: "wsl-a", name: "云端仓库", hostId: WSL_HOST }),
        project({ id: "local-a", name: "本地仓库" }),
        project({ id: "ssh-a", name: "A 仓库", hostId: SSH_HOST }),
      ],
      hosts: [
        host(SSH_HOST, { kind: "ssh", host: "box.example", username: "zcode" }),
        host(WSL_HOST, { kind: "wsl", distro: "Ubuntu" }),
      ],
      localLabel: "本机",
    });
    // 显示名排序：Ubuntu < zcode@box.example。
    expect(environments.map((env) => env.hostId)).toEqual([LOCAL_HOST_ID, WSL_HOST, SSH_HOST]);
    expect(environments[0]?.label).toBe("本机");
    expect(environments[1]?.label).toBe("Ubuntu");
    expect(environments[2]?.label).toBe("zcode@box.example");
  });

  it("远端环境的在线态与代表项目来自项目 availability", () => {
    const online = project({ id: "ssh-a", name: "A 仓库", hostId: SSH_HOST });
    const offline = project({ id: "wsl-a", name: "W 仓库", hostId: WSL_HOST });
    const environments = buildSavedWorkflowEnvironments({
      projects: [online, offline],
      availability: availabilityOf([
        [online, true],
        [offline, false],
      ]),
      hosts: [],
      localLabel: "本机",
    });
    const ssh = environments.find((env) => env.hostId === SSH_HOST);
    const wsl = environments.find((env) => env.hostId === WSL_HOST);
    expect(ssh?.online).toBe(true);
    expect(ssh?.representative?.projectId).toBe("ssh-a");
    expect(wsl?.online).toBe(false);
    // 离线项目仍留在候选里（置灰展示），不当成不存在。
    expect(wsl?.projects).toHaveLength(1);
    expect(wsl?.projects[0]?.online).toBe(false);
  });

  it("已删除的项目不参与环境聚合", () => {
    const deleted = project({ id: "gone", name: "已删", hostId: SSH_HOST, deleted: true });
    const environments = buildSavedWorkflowEnvironments({
      projects: [deleted],
      hosts: [],
      localLabel: "本机",
    });
    expect(environments.map((env) => env.hostId)).toEqual([LOCAL_HOST_ID]);
  });
});

describe("toSavedWorkflowProjectOption", () => {
  it("远端项目带 workspaceIdentity，本机项目不带", () => {
    const root = "/srv/app";
    const local = project({ id: "local-a", name: "本地" });
    const remote = project({ id: "ssh-a", name: "远端", hostId: SSH_HOST, root });
    expect(toSavedWorkflowProjectOption(local)?.workspaceIdentity).toBeUndefined();
    expect(toSavedWorkflowProjectOption(remote)?.workspaceIdentity).toBe(
      buildRemoteHostWorkspaceIdentity(SSH_HOST, root),
    );
  });

  it("没有主根路径的项目不进候选", () => {
    const noRoot: VirtualProject = { ...project({ id: "x", name: "x" }), roots: [] };
    expect(toSavedWorkflowProjectOption(noRoot)).toBeNull();
  });
});

describe("resolveHostIdFromWorkspace", () => {
  it("无 identity 即本机；有 identity 取 host 身份", () => {
    expect(resolveHostIdFromWorkspace({})).toBe(LOCAL_HOST_ID);
    expect(resolveHostIdFromWorkspace({ workspaceIdentity: "   " })).toBe(LOCAL_HOST_ID);
    expect(
      resolveHostIdFromWorkspace({
        workspaceIdentity: buildRemoteHostWorkspaceIdentity(SSH_HOST, "/srv/app"),
      }),
    ).toBe(SSH_HOST);
  });
});

describe("copy targets", () => {
  const localProject = project({ id: "local-a", name: "本地" });
  const remoteProject = project({ id: "ssh-a", name: "远端", hostId: SSH_HOST });
  const offlineRemoteProject = project({ id: "wsl-a", name: "离线", hostId: WSL_HOST });

  const environments = buildSavedWorkflowEnvironments({
    projects: [localProject, remoteProject, offlineRemoteProject],
    availability: availabilityOf([
      [localProject, true],
      [remoteProject, true],
      [offlineRemoteProject, false],
    ]),
    hosts: [],
    localLabel: "本机",
  });

  it("排除源环境、离线环境；本机靠首个项目承载路由", () => {
    const fromRemote = selectSavedWorkflowCopyTargets(environments, SSH_HOST);
    expect(fromRemote.map((env) => env.hostId)).toEqual([LOCAL_HOST_ID]);
    const local = fromRemote[0];
    expect(local && savedWorkflowEnvRouteProject(local)?.workspacePath).toBe("/repos/local-a");
  });

  it("远端目标必须有代表项目；离线的 WSL 环境不进候选", () => {
    const fromLocal = selectSavedWorkflowCopyTargets(environments, LOCAL_HOST_ID);
    expect(fromLocal.map((env) => env.hostId)).toEqual([SSH_HOST]);
  });

  it("本机没有项目时不能作为复制目标", () => {
    const noLocalProject = buildSavedWorkflowEnvironments({
      projects: [remoteProject],
      hosts: [],
      localLabel: "本机",
    });
    const targets = selectSavedWorkflowCopyTargets(noLocalProject, SSH_HOST);
    expect(targets).toEqual([]);
    expect(savedWorkflowEnvRouteProject(noLocalProject[0]!)).toBeNull();
  });
});
