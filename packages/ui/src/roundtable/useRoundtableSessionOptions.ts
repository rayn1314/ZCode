import { useEffect, useMemo, useState } from "react";
import { useZCodeSessionStore } from "@/store/zcodeSessionStore.js";
import type { RoundtableServiceAccessor, RoundtableSessionOption } from "./contract.js";

/**
 * 当前工作区的会话选项：优先用会话 store 的 taskListCache（侧栏已加载），
 * 缺失时按需调用 taskService.listTasks 补一次，保证成员名称与加人弹窗可用。
 */
export function useRoundtableSessionOptions(params: {
  services?: RoundtableServiceAccessor | null;
  workspaceKey: string;
  workspacePath: string;
  workspaceIdentity?: string;
}): RoundtableSessionOption[] {
  const { services, workspaceKey, workspacePath, workspaceIdentity } = params;
  const cachedTasks = useZCodeSessionStore(
    (state) => state.workspaces[workspaceKey]?.taskListCache ?? null,
  );
  const [fetchedTasks, setFetchedTasks] = useState<RoundtableSessionOption[] | null>(null);

  useEffect(() => {
    if (cachedTasks && cachedTasks.length > 0) {
      setFetchedTasks(null);
      return;
    }
    const taskService = services?.zcodeTaskService;
    if (!taskService || typeof taskService.listTasks !== "function") return;
    let cancelled = false;
    void taskService
      .listTasks({
        workspacePath,
        ...(workspaceIdentity?.trim() ? { workspaceIdentity: workspaceIdentity.trim() } : {}),
      })
      .then((tasks) => {
        if (cancelled) return;
        setFetchedTasks(
          tasks.map((task) => ({
            taskId: task.taskId,
            title: task.title,
            workspacePath: task.workspacePath,
            ...(task.workspaceIdentity ? { workspaceIdentity: task.workspaceIdentity } : {}),
          })),
        );
      })
      .catch(() => {
        if (!cancelled) setFetchedTasks(null);
      });
    return () => {
      cancelled = true;
    };
  }, [cachedTasks, services, workspaceIdentity, workspacePath]);

  return useMemo(() => {
    const source = cachedTasks && cachedTasks.length > 0 ? cachedTasks : (fetchedTasks ?? []);
    return source.map((task) => ({
      taskId: task.taskId,
      title: task.title,
      workspacePath: task.workspacePath,
      ...("workspaceIdentity" in task && task.workspaceIdentity
        ? { workspaceIdentity: task.workspaceIdentity }
        : {}),
    }));
  }, [cachedTasks, fetchedTasks]);
}
