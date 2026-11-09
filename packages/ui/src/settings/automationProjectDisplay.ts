import { useMemo } from "react";
import { parseRemoteWorkspaceIdentity, remoteHostIdFromWorkspaceIdentity } from "@zcode/shared";
import type { VirtualProject } from "@zcode/services";
import type { ProjectAvailability } from "@/project-sidebar/contract.js";
import { projectKey, projectSourceServerId } from "@/project-sidebar/view.js";
import { useOptionalProjectDirectory } from "@/project-sidebar/ProjectDirectoryProvider.js";
import { useSourceServerDisplayNames } from "@/hooks/useSourceServerDisplayNames.js";

/** automation 行上能定位项目的字段；老行可能缺 `projectId` / `hostId`。 */
export interface AutomationProjectIdentity {
  projectId?: string | null;
  hostId?: string | null;
  workspacePath: string;
  workspaceIdentity?: string | null;
}

/**
 * 行项目归属的 Host：`projectId` 只在它所属 Host 的项目表里有意义。
 * 优先用行上固化值，其次用统一解析工具从身份取，最后回落本机。
 */
export function resolveAutomationProjectHostId(
  automation: Pick<AutomationProjectIdentity, "hostId" | "workspaceIdentity">,
): string {
  const hostId = automation.hostId?.trim();
  if (hostId) return hostId;
  const workspaceIdentity = automation.workspaceIdentity?.trim();
  if (workspaceIdentity) {
    const parsedHostId = remoteHostIdFromWorkspaceIdentity(workspaceIdentity);
    if (parsedHostId) return parsedHostId;
  }
  return "local";
}

export interface AutomationProjectDisplay {
  /** 项目名；解析不到时是可读的 workspace 路径（绝不含 `remote:` 身份串）。 */
  label: string;
  /** 远端项目所属设备名（仅解析得到时）。 */
  deviceLabel?: string;
  /** 是否在项目目录里命中项目。 */
  resolved: boolean;
  /** 目录里有该项目、但当前标记为离线。 */
  offline: boolean;
  tooltip: string;
}

/**
 * 兜底展示值：先取 workspacePath，缺失时从身份里还原真实路径。
 * 身份串（`remote:ssh:host:port:user:path`）只作为解析输入，不能原文上屏。
 */
function resolveFallbackLabel(automation: AutomationProjectIdentity): string {
  const workspacePath = automation.workspacePath?.trim();
  if (workspacePath) return workspacePath;
  const workspaceIdentity = automation.workspaceIdentity?.trim();
  if (!workspaceIdentity) return "";
  return parseRemoteWorkspaceIdentity(workspaceIdentity)?.workspacePath ?? "";
}

/**
 * 按 `(hostId, projectId)` 解析行的所属项目。
 * 目录里没有该项目（已移除 / 老行无 projectId）时退化为 workspace 路径，
 * 不显示空、不显示项目 id、不显示原始身份串。
 */
export function resolveAutomationProjectDisplay(params: {
  automation: AutomationProjectIdentity;
  projects: readonly VirtualProject[];
  availability?: ReadonlyMap<string, ProjectAvailability>;
  deviceNames?: ReadonlyMap<string, string>;
}): AutomationProjectDisplay {
  const { automation, projects, availability, deviceNames } = params;
  const hostId = resolveAutomationProjectHostId(automation);
  const project = automation.projectId
    ? projects.find(
        (candidate) => candidate.id === automation.projectId && candidate.hostId === hostId,
      )
    : undefined;
  if (!project) {
    const label = resolveFallbackLabel(automation);
    return { label, resolved: false, offline: false, tooltip: label };
  }
  const deviceId = project.hostId === "local" ? undefined : projectSourceServerId(project);
  const deviceLabel = deviceId ? deviceNames?.get(deviceId) : undefined;
  const offline = availability?.get(projectKey(project))?.online === false;
  return {
    label: project.name,
    ...(deviceLabel ? { deviceLabel } : {}),
    resolved: true,
    offline,
    tooltip: [project.name, deviceLabel, automation.workspacePath].filter(Boolean).join(" · "),
  };
}

/** 列表/卡片共用的解析器：一次取目录，逐行解析。 */
export function useAutomationProjectDisplayResolver(): (
  automation: AutomationProjectIdentity,
) => AutomationProjectDisplay {
  const directory = useOptionalProjectDirectory();
  const deviceNames = useSourceServerDisplayNames();
  const projects = directory?.tree?.projects;
  const availability = directory?.availability;
  return useMemo(
    () => (automation: AutomationProjectIdentity) =>
      resolveAutomationProjectDisplay({
        automation,
        projects: projects ?? [],
        availability,
        deviceNames,
      }),
    [availability, deviceNames, projects],
  );
}
