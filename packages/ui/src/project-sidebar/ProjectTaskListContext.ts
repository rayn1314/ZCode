import { createContext } from "react";
import type { ProjectTask, TaskRevealTarget } from "@/project-sidebar/contract.js";
import type { RoundtableTaskContext } from "@/roundtable/index.js";

/** 列表展示配置只来自侧栏 owner；不承载 Host 行集合或会话运行态。 */
export const ProjectTaskListContext = createContext<{
  revealTask?: TaskRevealTarget | null;
  isWebRemoteControl?: boolean;
  activeWorkspaceKey?: string;
  mobileActiveTaskKey?: string | null;
  onOpenTaskFiles?: (task: ProjectTask, remoteSessionId?: string) => Promise<void>;
  onPin?: (task: ProjectTask, pinned: boolean, commit: () => Promise<unknown>) => Promise<void>;
  /** 切到自动化主视图；行右键「为此对话创建定时任务」先写 pending 目标再调它。 */
  onOpenAutomations?: () => void;
  /** 圆桌多选草稿与「回到圆桌」行菜单；仅本地 UI 状态。 */
  roundtable?: RoundtableTaskContext;
}>({});
