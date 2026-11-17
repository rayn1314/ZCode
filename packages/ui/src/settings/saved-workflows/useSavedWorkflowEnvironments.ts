// 全局工作流组的环境列表（React 侧）。纯派生在 savedWorkflowEnvironments.ts；
// 这里只接目录 Context 与 i18n。消费方：工作流中枢（SavedWorkflowsSection）。
import { useMemo } from "react";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import { useOptionalProjectDirectory } from "@/project-sidebar/ProjectDirectoryProvider.js";
import {
  buildSavedWorkflowEnvironments,
  type SavedWorkflowEnvironment,
} from "@/settings/saved-workflows/savedWorkflowEnvironments.js";

/**
 * 目录 → 全局组环境列表。列表随目录实时变化：远端 host 掉线时其项目 availability 翻 false，
 * 对应环境组在线态翻转（组保留、置灰），不消失。
 */
export function useSavedWorkflowEnvironments(): SavedWorkflowEnvironment[] {
  const directory = useOptionalProjectDirectory();
  const { intl } = useZCodeIntl();
  const localLabel = intl.formatMessage({ id: "workflows.hub.global.env.local" });
  return useMemo(
    () =>
      buildSavedWorkflowEnvironments({
        projects: directory?.projects ?? [],
        availability: directory?.availability,
        hosts: directory?.directory.hosts ?? [],
        deviceNames: directory?.deviceNames,
        localLabel,
      }),
    [
      directory?.projects,
      directory?.availability,
      directory?.directory,
      directory?.deviceNames,
      localLabel,
    ],
  );
}
