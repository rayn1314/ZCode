import { useEffect, useMemo, useState } from "react";
import { buildRemoteHostWorkspaceIdentity } from "@zcode/shared";
import type { VirtualProject } from "@zcode/services";
import type { WorkspaceTabState } from "@/store/tabStore.js";
import type { ProjectAvailability } from "@/project-sidebar/contract.js";
import { projectKey } from "@/project-sidebar/view.js";
import { useOptionalProjectDirectory } from "@/project-sidebar/ProjectDirectoryProvider.js";
import { useBaseWorkspaceServices } from "@/hooks/useWorkspaceServices.js";
import { logger } from "@/logger.js";

export interface AutomationProjectOption {
  projectId: string;
  hostId: string;
  workspacePath: string;
  label: string;
  /** 远端目标身份；本机项目不带（不允许给本机编造 identity）。 */
  workspaceIdentity?: string;
}

export function isRemoteAutomationWorkspace(tab: WorkspaceTabState | undefined): boolean {
  return Boolean(tab?.remoteSessionId || tab?.remoteTarget || tab?.workspaceIdentity);
}

export interface AutomationProjectOptionsScope {
  /**
   * true = 候选并入「在线远端项目」。automation 行跟着目标环境走：选中远端项目就写远端库、
   * 由该环境的循环点火；离线远端项目不进候选，避免提交到必然写作失败的环境。
   * off-peak 只在本机调度与执行，必须保持默认的仅本机候选。
   */
  includeRemote?: boolean;
}

export function resolveAutomationProjectOptions(
  projects: readonly VirtualProject[],
  availability?: ReadonlyMap<string, ProjectAvailability>,
  scope: AutomationProjectOptionsScope = {},
): AutomationProjectOption[] {
  return projects.flatMap((project) => {
    if (project.deleted) return [];
    const workspacePath = project.roots.find((root) => root.isPrimary)?.rootPath ?? "";
    if (project.hostId === "local") {
      // 空项目是合法候选：目录在提交时才初始化，不能因为还没建根目录就藏掉入口。
      return [
        { projectId: project.id, hostId: project.hostId, workspacePath, label: project.name },
      ];
    }
    if (!scope.includeRemote) return [];
    // 远端目标必须是可派发的完整目标：没有根目录就无从生成身份；离线项目下发后只会
    // 变成一条注定派发失败的行（派发期不回落本地），因此不进入候选。
    if (!workspacePath) return [];
    if (availability?.get(projectKey(project))?.online === false) return [];
    return [
      {
        projectId: project.id,
        hostId: project.hostId,
        workspacePath,
        label: project.name,
        workspaceIdentity: buildRemoteHostWorkspaceIdentity(project.hostId, workspacePath),
      },
    ];
  });
}

/** 定义选择 Host 的虚拟项目；空项目在提交时初始化目录，不随打开的 tab 增减。 */
export function useAutomationProjectOptions(
  scope: AutomationProjectOptionsScope = {},
): AutomationProjectOption[] {
  const { includeRemote = false } = scope;
  const services = useBaseWorkspaceServices();
  // 项目候选必须覆盖「本机 + 已登记的远端项目」：目录 owner 的项目树是唯一来源
  // （它同时给出远端在线状态）。只读基础 Host 的 readProjects() 拿不到远端项目。
  const directory = useOptionalProjectDirectory();
  const availability = directory?.availability;
  const directoryProjects = directory?.tree?.projects;
  // 没有目录 owner（嵌入 pane / 测试）时才退回基础 Host 的本机项目读取，避免维护第二份目录。
  const [serviceProjects, setServiceProjects] = useState<VirtualProject[]>([]);
  useEffect(() => {
    if (directoryProjects) return;
    let generation = 0;
    const refresh = async () => {
      const request = ++generation;
      try {
        if (!services.projectService) throw new Error("project.service-unavailable");
        const projects = await services.projectService.readProjects();
        if (request === generation) setServiceProjects(projects);
      } catch (error) {
        if (request !== generation) return;
        setServiceProjects([]);
        logger.error("[automation-projects] 读取项目选项失败", error);
      }
    };
    void refresh();
    const subscription = services.broadcastService.onMessage((event) => {
      if (event.channel === "state:projects") void refresh();
    });
    return () => {
      generation++;
      subscription.dispose();
    };
  }, [directoryProjects, services]);
  const projects = directoryProjects ?? serviceProjects;
  return useMemo(
    () => resolveAutomationProjectOptions(projects, availability, { includeRemote }),
    [availability, includeRemote, projects],
  );
}
