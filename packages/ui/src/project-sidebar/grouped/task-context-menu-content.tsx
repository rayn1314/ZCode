import { SidebarNativeTooltip } from "@/ControlHintTooltip.js";
import type { ProjectTask as ZCodeTaskMeta } from "@/project-sidebar/contract.js";

import {
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuSub,
  ContextMenuSubContent,
  ContextMenuSubTrigger,
} from "@/components/ui/context-menu.js";
import { TaskGroupColorDot } from "@/project-sidebar/grouped/colors.js";
import type { TaskGroupMenuItem } from "@/project-sidebar/grouped/types.js";

export function GroupedTaskContextMenuContent({
  task,
  currentGroupId,
  groups,
  intl,
  fileManagerLabel,
  providerConfigFile,
  onMoveTaskToGroup,
  onMoveTaskToTop,
  onStartRenameTask,
  onArchiveTask,
  onMarkTaskAsUnread,
  onConfigureSubagents,
  onCreateAutomation,
  onOpenTaskPathInFileManager,
  onViewTaskInfo,
  onOpenProviderConfig,
  onOpenTaskFeedback,
  disabledReason,
  archiveDisabledReason,
  roundtableGroup,
}: {
  task: ZCodeTaskMeta;
  currentGroupId?: string;
  groups: TaskGroupMenuItem[];
  intl: {
    formatMessage: (desc: { id: string }) => string;
  };
  fileManagerLabel: string;
  providerConfigFile: { loading: boolean; path: string | null };
  onMoveTaskToGroup: (task: ZCodeTaskMeta, groupId: string | null) => void;
  onMoveTaskToTop: (task: ZCodeTaskMeta) => void;
  onStartRenameTask: (task: ZCodeTaskMeta) => void;
  onArchiveTask: (task: ZCodeTaskMeta) => void;
  onMarkTaskAsUnread: (task: ZCodeTaskMeta) => void;
  /** 会话级「子智能体配置」弹窗；不跳转会话。 */
  onConfigureSubagents?: () => void;
  /** 切到自动化创建页，并把该会话预选为「目标会话」。 */
  onCreateAutomation?: () => void;
  onOpenTaskPathInFileManager: () => void;
  /** 打开「会话信息」弹窗：四条复制项合并后的唯一入口。 */
  onViewTaskInfo: () => void;
  onOpenProviderConfig: () => void;
  onOpenTaskFeedback: () => void;
  disabledReason?: string;
  /** 归档专属的禁用原因（运行中任务）；其余操作不受影响。 */
  archiveDisabledReason?: string;
  /** 成员会话回到所属圆桌。 */
  roundtableGroup?: { title: string; onReturn: () => void };
}) {
  return (
    <ContextMenuContent className="w-56">
      {roundtableGroup ? (
        <>
          <ContextMenuItem data-testid="task-roundtable-return" onSelect={roundtableGroup.onReturn}>
            {intl.formatMessage({ id: "roundtable.action.backToRoundtable" })}
          </ContextMenuItem>
          <ContextMenuSeparator />
        </>
      ) : null}
      <ContextMenuSub>
        <SidebarNativeTooltip>
          <ContextMenuSubTrigger
            data-testid="task-group-move-menu"
            disabled={Boolean(disabledReason)}
            title={disabledReason}
          >
            {intl.formatMessage({ id: "taskGroup.moveToGroup" })}
          </ContextMenuSubTrigger>
        </SidebarNativeTooltip>
        <ContextMenuSubContent className="w-52">
          <SidebarNativeTooltip>
            <ContextMenuItem
              data-testid="task-group-remove"
              disabled={Boolean(disabledReason) || !currentGroupId}
              title={disabledReason}
              onSelect={() => {
                if (!disabledReason) {
                  onMoveTaskToGroup(task, null);
                }
              }}
            >
              {intl.formatMessage({ id: "taskGroup.removeFromGroup" })}
            </ContextMenuItem>
          </SidebarNativeTooltip>
          <ContextMenuSeparator />
          {groups.map((group) => (
            <SidebarNativeTooltip key={group.id}>
              <ContextMenuItem
                data-task-group-target={group.id}
                disabled={Boolean(disabledReason) || group.id === currentGroupId}
                title={disabledReason}
                onSelect={() => {
                  if (!disabledReason) {
                    onMoveTaskToGroup(task, group.id);
                  }
                }}
              >
                <TaskGroupColorDot color={group.color} />
                <span className="truncate">{group.title}</span>
              </ContextMenuItem>
            </SidebarNativeTooltip>
          ))}
        </ContextMenuSubContent>
      </ContextMenuSub>
      <SidebarNativeTooltip>
        <ContextMenuItem
          disabled={Boolean(disabledReason)}
          title={disabledReason}
          onSelect={() => {
            if (!disabledReason) {
              onMoveTaskToTop(task);
            }
          }}
        >
          {intl.formatMessage({ id: "taskGroup.moveToTop" })}
        </ContextMenuItem>
      </SidebarNativeTooltip>
      <ContextMenuSeparator />
      <SidebarNativeTooltip>
        <ContextMenuItem
          disabled={Boolean(disabledReason)}
          title={disabledReason}
          onSelect={() => {
            if (!disabledReason) {
              onStartRenameTask(task);
            }
          }}
        >
          {intl.formatMessage({ id: "taskList.rename" })}
        </ContextMenuItem>
      </SidebarNativeTooltip>
      <SidebarNativeTooltip>
        <ContextMenuItem
          disabled={Boolean(disabledReason) || Boolean(archiveDisabledReason)}
          title={disabledReason ?? archiveDisabledReason}
          onSelect={() => {
            if (!disabledReason && !archiveDisabledReason) {
              onArchiveTask(task);
            }
          }}
        >
          {intl.formatMessage({ id: "taskList.archive" })}
        </ContextMenuItem>
      </SidebarNativeTooltip>
      <SidebarNativeTooltip>
        <ContextMenuItem
          disabled={Boolean(disabledReason)}
          title={disabledReason}
          onSelect={() => {
            if (!disabledReason) {
              onMarkTaskAsUnread(task);
            }
          }}
        >
          {intl.formatMessage({ id: "taskList.markAsUnread" })}
        </ContextMenuItem>
      </SidebarNativeTooltip>
      {onConfigureSubagents ? (
        <SidebarNativeTooltip>
          <ContextMenuItem
            data-testid="task-subagent-config"
            disabled={Boolean(disabledReason)}
            title={disabledReason}
            onSelect={() => {
              if (!disabledReason) onConfigureSubagents();
            }}
          >
            {intl.formatMessage({ id: "taskList.subagentConfig" })}
          </ContextMenuItem>
        </SidebarNativeTooltip>
      ) : null}
      {onCreateAutomation ? (
        <SidebarNativeTooltip>
          <ContextMenuItem
            data-testid="task-create-automation"
            disabled={Boolean(disabledReason)}
            title={disabledReason}
            onSelect={() => {
              if (!disabledReason) onCreateAutomation();
            }}
          >
            {intl.formatMessage({ id: "taskList.createAutomation" })}
          </ContextMenuItem>
        </SidebarNativeTooltip>
      ) : null}
      <ContextMenuSeparator />
      <SidebarNativeTooltip>
        <ContextMenuItem
          disabled={Boolean(disabledReason)}
          title={disabledReason}
          onSelect={() => {
            if (!disabledReason) {
              onOpenTaskPathInFileManager();
            }
          }}
        >
          {fileManagerLabel}
        </ContextMenuItem>
      </SidebarNativeTooltip>
      <SidebarNativeTooltip>
        <ContextMenuItem
          data-testid="task-view-info"
          disabled={Boolean(disabledReason)}
          title={disabledReason}
          onSelect={() => {
            if (!disabledReason) onViewTaskInfo();
          }}
        >
          {intl.formatMessage({ id: "taskList.viewTaskInfo" })}
        </ContextMenuItem>
      </SidebarNativeTooltip>
      <ContextMenuItem
        disabled={providerConfigFile.loading || !providerConfigFile.path}
        onSelect={onOpenProviderConfig}
      >
        <span className="truncate">
          {intl.formatMessage({ id: "appHeader.goToProviderConfig" })}
        </span>
      </ContextMenuItem>
      <ContextMenuSeparator />
      <ContextMenuItem onSelect={onOpenTaskFeedback}>
        {intl.formatMessage({ id: "taskList.feedback" })}
      </ContextMenuItem>
    </ContextMenuContent>
  );
}
