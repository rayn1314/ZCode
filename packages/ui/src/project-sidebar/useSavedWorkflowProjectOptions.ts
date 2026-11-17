import { useMemo } from "react";
import { useOptionalProjectDirectory } from "@/project-sidebar/ProjectDirectoryProvider.js";
import type { AutomationWorkspaceOption } from "@/settings/automationWorkspaceOptions.js";
import { toSavedWorkflowProjectOption } from "@/settings/saved-workflows/savedWorkflowEnvironments.js";

/**
 * 「运行于 / 移到项目」类选择器的项目候选：全部已登记项目（本机 + 远端），丢弃离线项。
 * 映射口径由 `toSavedWorkflowProjectOption` 统一；离线保留 + 置灰的环境视图走
 * `useSavedWorkflowEnvironments`（全局工作流组用）。
 */
export function useSavedWorkflowProjectOptions(): AutomationWorkspaceOption[] {
  const directory = useOptionalProjectDirectory();
  return useMemo(
    () =>
      (directory?.projects ?? []).flatMap((project) => {
        const option = toSavedWorkflowProjectOption(project, directory?.availability);
        // 缺席 availability 视为可用；明确 online:false 才剔除。
        return option && option.online ? [option] : [];
      }),
    [directory?.projects, directory?.availability],
  );
}
