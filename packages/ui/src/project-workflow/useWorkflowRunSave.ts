// 完成卡与 run 侧板共用的「保存 / 再次运行」控制器（docs/dynamic-workflow/transcript-and-notifications.md
// 「Saving the run, and running it again」）。
//
// 一个 hook 而不是两份接线：同一个 run 在卡上与侧板上必须说同一句话、走同一条命令。它负责
//   1. 这次 run 对应哪个已保存工作流（推导，缓存在 workflowRunSavedStore）；
//   2. 「直接保存」= `workflows/save`（按 runId 取脚本，无模型回合）；
//   3. 「再次运行」= 中枢那台启动器（`useSavedWorkflowLauncher`），实参取这次 run 跑过的那份。
// 「让 ZCode 帮我提炼保存」不在这里：它只是把一条用户消息交回宿主发出去（卡在会话里、侧板在父
// 会话里），宿主各有各的发送路径。
import { useCallback, useEffect, useMemo, useState } from "react";
import {
  resolveWorkspaceKey,
  type ZCodeSavedWorkflowEntry,
  type ZCodeSavedWorkflowScope,
} from "@zcode/shared";
import { useWorkspaceServicesResolution } from "@/hooks/useWorkspaceServices.js";
import { resolveWorkspaceStateKey } from "@/store/zcodeSessionStoreSelectors.js";
import {
  selectWorkflowRunSavedState,
  useWorkflowRunSavedStore,
  workflowRunSavedKey,
} from "@/store/workflowRunSavedStore.js";
import { useSavedWorkflowLauncher } from "@/settings/saved-workflows/useSavedWorkflowLauncher.js";
import {
  useSavedWorkflowLaunchPermissionMode,
  type SavedWorkflowLaunchModels,
} from "@/settings/saved-workflow-launch/contract.js";
import type { AutomationWorkspaceOption } from "@/settings/automationWorkspaceOptions.js";
import { useZCodeSessionStore } from "@/store/zcodeSessionStore.js";

import type {
  WorkflowRunSaveHost,
  WorkflowRunSaveController,
  WorkflowRunSaveSubmit,
  WorkflowRunSaveTarget,
} from "@/project-workflow/contract.js";
export type {
  WorkflowRunSaveHost,
  WorkflowRunSaveController,
  WorkflowRunSaveSubmit,
  WorkflowRunSaveTarget,
} from "@/project-workflow/contract.js";

export function useWorkflowRunSave(host: WorkflowRunSaveHost): WorkflowRunSaveController {
  const { candidates, runId, onNavigateToRun } = host;
  const resolution = useWorkspaceServicesResolution(
    host.workspacePath,
    host.remoteSessionId ?? null,
    host.workspaceIdentity,
  );
  const { rpcReady, services } = resolution;
  const agentService = services.zcodeAgentService;
  const isRemote = resolution.isRemoteTarget;

  const target = useMemo<WorkflowRunSaveTarget>(
    () => ({
      workspacePath: host.workspacePath,
      ...(host.workspaceIdentity ? { workspaceIdentity: host.workspaceIdentity } : {}),
      ...(resolution.remoteSessionId ? { remoteSessionId: resolution.remoteSessionId } : {}),
    }),
    [host.workspacePath, host.workspaceIdentity, resolution.remoteSessionId],
  );
  const workspaceKey = useMemo(
    () =>
      resolveWorkspaceKey({
        workspacePath: host.workspacePath,
        ...(host.workspaceIdentity ? { workspaceIdentity: host.workspaceIdentity } : {}),
      }),
    [host.workspacePath, host.workspaceIdentity],
  );
  const key = useMemo(
    () => workflowRunSavedKey(workspaceKey, runId, candidates),
    [candidates, runId, workspaceKey],
  );

  const generation = useWorkflowRunSavedStore((state) => state.generation);
  const load = useWorkflowRunSavedStore((state) => state.load);
  const applySaved = useWorkflowRunSavedStore((state) => state.applySaved);
  const saved = useWorkflowRunSavedStore((state) => selectWorkflowRunSavedState(state, key));

  useEffect(() => {
    if (!rpcReady) return;
    // `generation` 在依赖里：一次作废让所有在场的卡片重查（保存、删除、中枢刷新都会作废）。
    void generation;
    void load(key, () =>
      agentService.findSavedWorkflowForRun({
        ...target,
        runId,
        ...(candidates === undefined || candidates.length === 0 ? {} : { candidates }),
      }),
    );
  }, [agentService, candidates, generation, key, load, rpcReady, runId, target]);

  const [saving, setSaving] = useState(false);
  const save = useCallback(
    async (input: WorkflowRunSaveSubmit) => {
      setSaving(true);
      try {
        const result = await agentService.saveSavedWorkflowFromRun({
          ...target,
          runId,
          name: input.name,
          meta: input.meta,
          scope: input.scope,
          ...(input.overwrite === undefined ? {} : { overwrite: input.overwrite }),
        });
        if (result.ok) {
          // 刚写成的那一份立刻摆上去（卡片翻成「已保存 / 再次运行」），同时作废别的卡的答案。
          applySaved(key, {
            name: result.name,
            description: input.meta.description,
            ...(input.meta.whenToUse === undefined ? {} : { whenToUse: input.meta.whenToUse }),
            ...(input.meta.args === undefined ? {} : { args: input.meta.args }),
            scope: result.scope,
            path: result.path,
          });
        }
        return result;
      } finally {
        setSaving(false);
      }
    },
    [agentService, applySaved, key, runId, target],
  );

  const checkNameTaken = useCallback(
    async (name: string, scope: ZCodeSavedWorkflowScope) => {
      try {
        const result = await agentService.getSavedWorkflow({ ...target, name, scope });
        return result.ok;
      } catch {
        // 探测失败不该挡住保存：agent 仍会用 `target_exists` 给出最终答案。
        return false;
      }
    },
    [agentService, target],
  );

  const launcher = useSavedWorkflowLauncher({
    agentService,
    ...(onNavigateToRun === undefined ? {} : { onNavigate: onNavigateToRun }),
  });
  const runWorkspaceTarget = useMemo<AutomationWorkspaceOption>(
    () => ({
      workspacePath: host.workspacePath,
      label: host.workspacePath,
      ...(host.workspaceIdentity ? { workspaceIdentity: host.workspaceIdentity } : {}),
    }),
    [host.workspacePath, host.workspaceIdentity],
  );
  const permission = useSavedWorkflowLaunchPermissionMode({
    entry: saved?.entry ?? null,
    scope: saved?.entry?.scope ?? "project",
    selectedTarget: undefined,
    modelCatalogTarget: runWorkspaceTarget,
    sourceSessionId: host.sessionId ?? null,
    workspacePath: host.workspacePath,
    workspaceIdentity: host.workspaceIdentity,
  });
  const sessionOwnerKey = useZCodeSessionStore((state) => {
    const sessionId = host.sessionId?.trim();
    if (!sessionId) return undefined;
    for (const [key, workspace] of Object.entries(state.workspaces)) {
      if (workspace.taskConfigOptionsByTaskId[sessionId] !== undefined) return key;
    }
    return undefined;
  });
  const launch = useCallback(
    async (
      entry: ZCodeSavedWorkflowEntry,
      args: Record<string, unknown>,
      launchTarget?: WorkflowRunSaveTarget,
      models?: SavedWorkflowLaunchModels,
    ) => {
      let destination = launchTarget ?? target;
      if (!launchTarget && host.sessionId) {
        if (!services.projectService) throw new Error("project.service-unavailable");
        const binding = await services.projectService.resolveSessionDirectories({
          ...target,
          taskId: host.sessionId,
        });
        destination = { ...target, projectId: binding.projectId };
      }
      const result = await launcher.launch(
        {
          // Bug 原因：与全局组启动同病——destination 解析出的 projectId 在这里被丢掉，
          // 远端 host 的 createSession 预订拿不到项目归属即拒 `project.remote-project-required`。
          ...(destination.projectId ? { projectId: destination.projectId } : {}),
          workspacePath: destination.workspacePath,
          ...(destination.workspaceIdentity
            ? { workspaceIdentity: destination.workspaceIdentity }
            : {}),
          ...(destination.remoteSessionId ? { remoteSessionId: destination.remoteSessionId } : {}),
        },
        {
          name: entry.name,
          scope: entry.scope,
          args,
          ...(models?.sessionModel === undefined ? {} : { sessionModel: models.sessionModel }),
          ...(models?.permissionMode === undefined
            ? {}
            : { permissionMode: models.permissionMode }),
          ...(models?.subagentModel === undefined ? {} : { subagentModel: models.subagentModel }),
        },
      );
      return result.ok ? { ok: true as const } : { ok: false as const, error: result.error };
    },
    [launcher, target, services.projectService, host.sessionId],
  );

  const launchInCurrentSessionMode = useCallback(
    async (
      entry: ZCodeSavedWorkflowEntry,
      args: Record<string, unknown>,
      launchTarget?: WorkflowRunSaveTarget,
      models?: SavedWorkflowLaunchModels,
    ) => {
      const destination = launchTarget ?? target;
      const destinationKey = resolveWorkspaceStateKey(
        destination.workspacePath,
        destination.workspaceIdentity,
      );
      const sourceKey = resolveWorkspaceStateKey(host.workspacePath, host.workspaceIdentity);
      const canInheritSessionMode =
        destinationKey === sourceKey && Boolean(sessionOwnerKey) && sessionOwnerKey === sourceKey;
      const permissionMode =
        models?.permissionMode ?? (canInheritSessionMode ? permission.requestedMode : undefined);
      return launch(entry, args, launchTarget, {
        ...models,
        ...(permissionMode === undefined ? {} : { permissionMode }),
      });
    },
    [
      host.workspaceIdentity,
      host.workspacePath,
      launch,
      permission.requestedMode,
      sessionOwnerKey,
      target,
    ],
  );

  return {
    saved,
    entry: saved?.entry,
    runArgs: saved?.runArgs,
    directSaveUnsupported: saved?.status === "unsupported",
    scopeLocked: isRemote,
    saving,
    save,
    checkNameTaken,
    launching: launcher.pending,
    launchError: launcher.error,
    clearLaunchError: launcher.clearError,
    launch: launchInCurrentSessionMode,
    permissionMode: permission.requestedMode,
  };
}
