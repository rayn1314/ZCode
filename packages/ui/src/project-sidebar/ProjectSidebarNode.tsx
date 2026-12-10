import { memo } from "react";
import { shallow } from "zustand/shallow";
import { FolderGit2, Plug } from "lucide-react";
import type {
  IProjectService,
  IRemoteProjectService,
  ProjectRowAction,
  ProjectSidebarProps,
  VirtualProject,
} from "@/project-sidebar/contract.js";
import { buildRemoteHostWorkspaceIdentity } from "@/project-sidebar/contract.js";
import { ProjectNode } from "@/project-sidebar/ProjectNode.js";
import type { ProjectNodeProps } from "@/project-sidebar/ProjectNodeContent.js";
import { projectSourceServerId } from "@/project-sidebar/view.js";
import { useProjectWorkspaceActions } from "@/project-sidebar/useProjectWorkspaceActions.js";
import { ensureRemoteProjectHostConnected } from "@/project-sidebar/remote-project-connection.js";
import { useTabStoreApi } from "@/store/TabStoreProvider.js";
import { useConfirmDialog } from "@/hooks/useConfirmDialog.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import { setPendingSettingsSectionIntent } from "@/lib/settingsNavigation.js";
import { toast } from "@/components/ui/toast.js";
import { logger } from "@/logger.js";
import { useZCodeStoreWithDefault } from "@/store/StoreProvider.js";

export function runProjectAction(body: () => Promise<void>) {
  void body().catch((cause) => {
    logger.error("[project-sidebar] 操作失败", cause);
    toast(String(cause));
  });
}

type Props = Pick<
  ProjectNodeProps,
  | "project"
  | "remoteHost"
  | "deviceLabel"
  | "diagnostics"
  | "expanded"
  | "hasUnread"
  | "availability"
  | "tasks"
  | "onSelect"
  | "refresh"
> &
  Pick<
    ProjectSidebarProps,
    "isDesktop" | "isWebRemoteControl" | "onCreateTask" | "onReconnectRemoteWorkspace"
  > & {
    service?: IProjectService;
    remoteService?: IRemoteProjectService;
    onExpandedChange(project: VirtualProject, expanded: boolean): void;
    onEdit(value: { project: VirtualProject }): void;
    onViewFiles(project: VirtualProject, rootPath: string): Promise<void>;
    remoteActions(project: VirtualProject): ProjectRowAction[];
  };

// Bug 根因：任务活动每秒更新目录，父组件随之重建所有项目的菜单与回调，穿透内容层 memo。
// 按项目隔离装配；数组只比较元素与顺序，其余属性完整比较，真实状态和回调变化仍需更新。
export const ProjectSidebarNode = memo(
  function ProjectSidebarNode({
    project,
    remoteHost,
    service,
    remoteService,
    isDesktop,
    isWebRemoteControl,
    onCreateTask,
    onReconnectRemoteWorkspace,
    onExpandedChange,
    onEdit,
    onViewFiles,
    remoteActions,
    ...display
  }: Props) {
    const { intl } = useZCodeIntl();
    const confirm = useConfirmDialog();
    const tabStore = useTabStoreApi();
    const msg = (id: string) => intl.formatMessage({ id: `project.${id}` });
    const sourceServerId = projectSourceServerId(project);
    // 本机偏好只控制桌面行内标签，手机与完整身份详情仍保留设备名。
    const hideDeviceName = useZCodeStoreWithDefault(
      (state) => Boolean(isDesktop) && state.hideProjectDeviceNames,
      false,
    );
    const { refresh, availability } = display;
    // 本 fork 的两个项目级操作（复制路径 / 全部标为已读）挂在同一个菜单里，与上游的
    // additionalActions 扩展点合并，不另起一套行操作渲染。
    const workspaceActions = useProjectWorkspaceActions(
      project,
      display.tasks,
      display.hasUnread ?? false,
      // 本地项目没有 availability 记录，本就是在线；远端项目只有在可用性判定为 online 时才允许批量清未读。
      availability ? availability.online : !remoteHost,
      refresh,
    );
    // 新建任务与"创建 worktree 中"行共用：远程项目先连接设备，再在项目 workspace 中打开草稿。
    const openProjectDraft = (onComplete?: () => void) =>
      runProjectAction(async () => {
        onCreateTask({
          projectId: project.id,
          taskGroupId: null,
          ...(isWebRemoteControl || remoteHost ? { hostId: project.hostId } : {}),
          ...(onComplete ? { onComplete } : {}),
        });
      });
    return (
      <ProjectNode
        {...display}
        project={project}
        remoteHost={remoteHost}
        hideDeviceName={hideDeviceName}
        onOpenDeviceSettings={
          isDesktop && sourceServerId
            ? () => {
                setPendingSettingsSectionIntent("remoteDevices", { sourceServerId });
                tabStore.getState().openSettingsTab();
              }
            : undefined
        }
        onManageProjects={
          isDesktop
            ? () => {
                setPendingSettingsSectionIntent("projects");
                tabStore.getState().openSettingsTab();
              }
            : undefined
        }
        additionalActions={[
          ...remoteActions(project),
          ...workspaceActions,
          // 设置 › Worktrees 按设备管理，并预选项目所在设备与该项目（docs/git/worktree.md §3.10）。
          // 只在桌面显示；远程项目需要能定位到设备（Source Server 项目）。
          ...(isDesktop && !isWebRemoteControl && (project.hostId === "local" || sourceServerId)
            ? [
                {
                  id: "worktrees",
                  label: msg("worktrees"),
                  icon: FolderGit2,
                  run: () => {
                    setPendingSettingsSectionIntent("worktrees", {
                      worktreesTarget: {
                        projectId: project.id,
                        projectName: project.name,
                        workspacePath:
                          project.roots.find((root) => root.isPrimary)?.rootPath ??
                          project.roots[0]?.rootPath ??
                          "",
                        ...(project.hostId !== "local" && sourceServerId ? { sourceServerId } : {}),
                      },
                    });
                    tabStore.getState().openSettingsTab();
                  },
                },
              ]
            : []),
          // 与顶部断线提示、设置页设备卡同一入口：设备离线或项目未就绪都可直接发起连接，
          // 最终都走「设备状态机 + 工作区恢复」，不再因入口不同得到不同终态。
          ...(remoteHost && (remoteHost.connectionStatus !== "online" || !availability?.online)
            ? [
                {
                  id: "connect",
                  label: msg("connect"),
                  icon: Plug,
                  run: () =>
                    runProjectAction(async () => {
                      // 远端连接仍经现有意图分派，保留缺凭据、安装和升级流程。
                      const workspaceKey = project.roots[0]
                        ? buildRemoteHostWorkspaceIdentity(
                            project.hostId,
                            project.roots[0].rootPath,
                          )
                        : undefined;
                      if (isDesktop && workspaceKey) {
                        // 设备段与设置页同一条通道（凭据 / 安装 / 升级 / 身份变更），
                        // 工作区段再走顶部断线提示同一条完整恢复；两段都复用既有能力。
                        await ensureRemoteProjectHostConnected({
                          workspaceKey,
                          service: remoteService,
                          onDirectoryReadError: (error, hostId) =>
                            logger.warn(
                              "[project-sidebar] 读取远端项目目录失败，跳过前置设备连接",
                              { hostId },
                              error,
                            ),
                        });
                        await onReconnectRemoteWorkspace(workspaceKey);
                      } else {
                        await remoteService!.connectHost(project.hostId);
                      }
                      await refresh();
                    }),
                },
              ]
            : []),
        ]}
        onExpandedChange={(expanded) => onExpandedChange(project, expanded)}
        onRemoveEntry={() =>
          runProjectAction(async () => {
            const entryId = availability?.entryId;
            if (!entryId || !remoteService) throw new Error("remote-project.entry-not-found");
            await remoteService.removeEntry(entryId);
            await refresh();
          })
        }
        onCreate={() => openProjectDraft()}
        onOpenProjectDraft={openProjectDraft}
        onEdit={() => onEdit({ project })}
        onViewFiles={(rootPath) => runProjectAction(() => onViewFiles(project, rootPath))}
        onDelete={() =>
          runProjectAction(async () => {
            await service!.deleteProject(project.id, project.hostId);
            await refresh();
          })
        }
        onPin={() =>
          runProjectAction(async () => {
            await service!.saveProject({
              id: project.id,
              hostId: project.hostId,
              pinned: !project.pinned,
            });
            await refresh();
          })
        }
        onMove={(task) =>
          runProjectAction(async () => {
            if (!service) return;
            try {
              await service.moveTask({ task, projectId: project.id, hostId: project.hostId });
            } catch (cause) {
              if (
                project.hostId !== "local" ||
                !String(cause).includes("project.root-confirmation-required")
              )
                throw cause;
              if (!(await confirm({ title: msg("addFolder"), description: task.workspacePath })))
                return;
              await service.moveTask({
                task,
                projectId: project.id,
                hostId: project.hostId,
                addMissingRoot: true,
              });
            }
            await refresh();
          })
        }
      />
    );
  },
  (previous, next) => {
    const { tasks: previousTasks, ...previousProps } = previous;
    const { tasks: nextTasks, ...nextProps } = next;
    return shallow(previousProps, nextProps) && shallow(previousTasks, nextTasks);
  },
);
