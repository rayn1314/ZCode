// 全局工作流组的环境派生。设计见 packages/ui/spec/saved-workflow-global-environments.md：
// 「全局」= 每环境（host 身份数据根）一份档案，GUI 按 host 分列全局组；本文件只做无 React 的
// 纯派生（便于单测），hook 包装目录 Context。
import { buildRemoteHostWorkspaceIdentity, remoteHostIdFromWorkspaceIdentity } from "@zcode/shared";
import type { VirtualProject } from "@zcode/services";
import type { ProjectAvailability, RemoteProjectHost } from "@/project-sidebar/contract.js";
import { projectKey, projectSourceServerId } from "@/project-sidebar/view.js";
import { remoteHostLabel } from "@/project-sidebar/RemoteHostSection.js";
import type { AutomationWorkspaceOption } from "@/settings/automationWorkspaceOptions.js";

export const LOCAL_HOST_ID = "local";

/**
 * 一个环境里可指认的项目。带 `online` 标记：离线项目保留在候选里供选择器置灰展示，
 * 不再静默剔除（Krug：可见但不可选）。
 */
export type SavedWorkflowProjectOption = AutomationWorkspaceOption & { online: boolean };

/** 一个环境 = 一台 host 上的全局档案 + 该 host 的项目集合。 */
export interface SavedWorkflowEnvironment {
  /** `"local"` 或远端 host 身份（`remote:ssh:host:port:user` 等），与项目行 `hostId` 同口径。 */
  hostId: string;
  /** 组标题用显示名：本机 / 设备名 / host 兜底。 */
  label: string;
  /** 本机恒在线；远端按目录 availability 推导（任一项目可解析即在线）。 */
  online: boolean;
  /** 该 host 的全部可用项目（含离线，带 online 标记），目录排序保持不变。 */
  projects: SavedWorkflowProjectOption[];
  /** 代表项目：RPC 路由与 workspace service 解析的载体坐标；本机无项目时为 null（走 base 载体）。 */
  representative: SavedWorkflowProjectOption | null;
}

/**
 * 目录项目 → 工作流候选的统一映射。`useSavedWorkflowProjectOptions`（丢弃离线）与本环境的
 * 候选表（保留并标记离线）共用这一份映射，避免两条口径漂移。
 */
export function toSavedWorkflowProjectOption(
  project: VirtualProject,
  availability?: ReadonlyMap<string, ProjectAvailability>,
): SavedWorkflowProjectOption | null {
  const root = project.roots.find((candidate) => candidate.isPrimary)?.rootPath;
  if (!root) return null;
  const online = availability?.get(projectKey(project))?.online !== false;
  return {
    projectId: project.id,
    hostId: project.hostId,
    workspacePath: root,
    online,
    label: project.name,
    ...(project.hostId === LOCAL_HOST_ID
      ? {}
      : { workspaceIdentity: buildRemoteHostWorkspaceIdentity(project.hostId, root) }),
  };
}

/** 行/会话坐标 → host 身份：identity 裁剪路径段（统一模块唯一口径），无 identity 即本机。 */
export function resolveHostIdFromWorkspace(workspace: {
  workspaceIdentity?: string | null;
}): string {
  const workspaceIdentity = workspace.workspaceIdentity?.trim();
  if (!workspaceIdentity) return LOCAL_HOST_ID;
  return remoteHostIdFromWorkspaceIdentity(workspaceIdentity) ?? LOCAL_HOST_ID;
}

/** host 显示名：设备名注册表优先，远端 host target 兜底，最后回原 hostId（不期望出现）。 */
function resolveHostLabel(
  hostId: string,
  projects: readonly VirtualProject[],
  hosts: readonly RemoteProjectHost[],
  deviceNames: ReadonlyMap<string, string> | undefined,
): string {
  const project = projects.find((candidate) => candidate.hostId === hostId);
  const sourceServerId = project ? projectSourceServerId(project) : undefined;
  const deviceLabel = sourceServerId ? deviceNames?.get(sourceServerId) : undefined;
  if (deviceLabel) return deviceLabel;
  const host = hosts.find((candidate) => candidate.id === hostId);
  return host ? remoteHostLabel(host) : hostId;
}

/**
 * 按环境（host）聚合项目目录。本机环境恒在（哪怕没有项目——纯全局载体不依赖项目）；
 * 远端环境只列已登记 ≥1 个项目的 host。排序：本机在首，远端按显示名。
 */
export function buildSavedWorkflowEnvironments(params: {
  projects: readonly VirtualProject[];
  availability?: ReadonlyMap<string, ProjectAvailability>;
  hosts: readonly RemoteProjectHost[];
  deviceNames?: ReadonlyMap<string, string>;
  /** 本机环境显示名（i18n）。 */
  localLabel: string;
}): SavedWorkflowEnvironment[] {
  const { projects, availability, hosts, deviceNames, localLabel } = params;
  const byHost = new Map<string, VirtualProject[]>();
  for (const project of projects) {
    if (project.deleted) continue;
    const bucket = byHost.get(project.hostId);
    if (bucket) bucket.push(project);
    else byHost.set(project.hostId, [project]);
  }

  const environments: SavedWorkflowEnvironment[] = [];
  const localProjects = byHost.get(LOCAL_HOST_ID) ?? [];
  environments.push({
    hostId: LOCAL_HOST_ID,
    label: localLabel,
    online: true,
    projects: localProjects.flatMap((project) => {
      const option = toSavedWorkflowProjectOption(project, availability);
      return option ? [option] : [];
    }),
    representative: null,
  });

  const remoteEnvironments = [...byHost.entries()]
    .filter(([hostId]) => hostId !== LOCAL_HOST_ID)
    .map(([hostId, hostProjects]) => {
      const hostLabel = resolveHostLabel(hostId, projects, hosts, deviceNames);
      const hostProjectsOptions = hostProjects.flatMap((project) => {
        const option = toSavedWorkflowProjectOption(project, availability);
        return option ? [option] : [];
      });
      const online = hostProjectsOptions.some((option) => option.online);
      return {
        hostId,
        label: hostLabel,
        online,
        projects: hostProjectsOptions,
        representative: hostProjectsOptions[0] ?? null,
      } satisfies SavedWorkflowEnvironment;
    })
    .sort((a, b) => a.label.localeCompare(b.label));

  return [...environments, ...remoteEnvironments];
}

/**
 * 环境里承载 RPC 路由的项目：远端取代表项目；本机全局组不靠项目也能列表（纯 `{scope:"global"}`），
 * 但复制写入需要一个 workspace 坐标，所以回落到本机首个项目。
 */
export function savedWorkflowEnvRouteProject(
  env: SavedWorkflowEnvironment,
): SavedWorkflowProjectOption | null {
  return env.representative ?? env.projects[0] ?? null;
}

/**
 * 「复制到环境…」的候选：排除源环境、离线环境与没有可路由项目的环境。
 * 复制是显式的跨环境动作，目标必须真的写得进去——候选里不留写不进去的项。
 */
export function selectSavedWorkflowCopyTargets(
  environments: readonly SavedWorkflowEnvironment[],
  sourceHostId: string,
): SavedWorkflowEnvironment[] {
  return environments.filter(
    (env) =>
      env.hostId !== sourceHostId && env.online && savedWorkflowEnvRouteProject(env) !== null,
  );
}
