import { createContext } from "react";
import type { ProjectTask, TaskRevealTarget } from "@/project-sidebar/contract.js";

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
}>({});
