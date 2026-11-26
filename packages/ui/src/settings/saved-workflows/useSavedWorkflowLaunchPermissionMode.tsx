// 启动窗的权限模式来源与确认：显示值可以和提交值不同——跨目标只显示安全缺省 build，
// 不把本机 yolo 或用户尚未确认的显示值写进 createSession。
import { useCallback, useEffect, useMemo, useState } from "react";
import {
  TID_WORKFLOW_LAUNCH_PERMISSION_MODE,
  ZCODE_AGENT_PROVIDER,
  getZCodeAgentAvailableModes,
  getZCodeAgentModeSelectOptions,
  type ZCodeConfigOption,
  type ZCodeSavedWorkflowEntry,
} from "@zcode/shared";
import { ConfigSelect } from "@/chat-input-toolbar/display.js";
import { useYoloModeConfirmation } from "@/hooks/useConfirmDialog.js";
import { useComposerClientNamespace } from "@/hooks/useServices.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import { getCurrentModeIdFromConfigOptions } from "@/lib/planModeTool.js";
import type { AutomationWorkspaceOption } from "@/settings/automationWorkspaceOptions.js";
import { resolveWorkspaceStateKey, useZCodeSessionStore } from "@/store/zcodeSessionStore.js";
import {
  V4_DRAFT_SCOPE_ROOT,
  readV4ComposerDraft,
  resolveComposerScope,
} from "@/v4/composer/composerDraftStore.js";

const SAFE_FALLBACK_MODE = "build";
const HISTORICAL_MODE_NAMES: Readonly<Record<string, string>> = { edit: "Edit" };

export interface SavedWorkflowLaunchPermissionModeScope {
  entry: ZCodeSavedWorkflowEntry | null;
  scope: "project" | "global";
  selectedTarget: AutomationWorkspaceOption | undefined;
  modelCatalogTarget: AutomationWorkspaceOption | null | undefined;
  /** 指定会话模式来源；缺省时沿用启动窗的活动会话 / 新对话草稿规则。 */
  sourceSessionId?: string | null;
  workspacePath?: string | null;
  workspaceIdentity?: string;
}

export interface SavedWorkflowLaunchPermissionModeState {
  /** 选择器显示值；跨目标或来源不可确认时是安全缺省 build。 */
  mode: string;
  /** createSession.config.mode；undefined 表示不发送，让目标环境保留自己的缺省。 */
  requestedMode: string | undefined;
  modeOption: ZCodeConfigOption;
  modeOptions: NonNullable<ZCodeConfigOption["options"]>;
  loading: boolean;
  setMode: (mode: string) => void;
}

function normalizeInheritedMode(value: string | null | undefined): string | null {
  const mode = value?.trim();
  if (!mode) return null;
  // 与 Composer 的模式目录对齐；历史 edit 仍可回显，未知值不跨越目标继承。
  return getZCodeAgentAvailableModes().some((candidate) => candidate.id === mode) || mode === "edit"
    ? mode
    : null;
}

function permissionModeTarget({
  scope,
  selectedTarget,
  modelCatalogTarget,
}: Pick<SavedWorkflowLaunchPermissionModeScope, "scope" | "selectedTarget" | "modelCatalogTarget">):
  | AutomationWorkspaceOption
  | null
  | undefined {
  return scope === "global" ? selectedTarget : (modelCatalogTarget ?? null);
}

/**
 * 权限模式只读本机当前 workspace 桶；目标身份不同则不读、不继承。当前会话取 task
 * configOptions（冷恢复时回落到 workspace 快照），无活动会话才取同 identity / client
 * namespace 的新对话草稿。每次打开或切换目标重置用户选择，避免把 yolo 带到另一个项目。
 */
export function useSavedWorkflowLaunchPermissionMode({
  entry,
  scope,
  selectedTarget,
  modelCatalogTarget,
  sourceSessionId,
  workspacePath,
  workspaceIdentity,
}: SavedWorkflowLaunchPermissionModeScope): SavedWorkflowLaunchPermissionModeState {
  const target = permissionModeTarget({ scope, selectedTarget, modelCatalogTarget });
  const targetKey = target
    ? resolveWorkspaceStateKey(target.workspacePath, target.workspaceIdentity)
    : null;
  const activeWorkspaceKey = workspacePath
    ? resolveWorkspaceStateKey(workspacePath, workspaceIdentity)
    : null;
  const sameActiveWorkspace =
    target !== null &&
    target !== undefined &&
    targetKey !== null &&
    targetKey === activeWorkspaceKey;
  const clientNamespace = useComposerClientNamespace();
  const [selection, setSelection] = useState<{
    entry: ZCodeSavedWorkflowEntry | null;
    targetKey: string | null;
    mode: string;
  } | null>(null);

  // 读 task 快照而不是仅读 workspace 级 configOptions；后者在草稿/会话切换时可能还是
  // 另一个模式。冷恢复尚未回填 task 快照时沿用 workspace 当前模式，不伪造 build。
  const workspaceState = useZCodeSessionStore((state) =>
    sameActiveWorkspace && workspacePath ? state.workspaces[targetKey] : undefined,
  );
  const explicitTaskId = sourceSessionId?.trim() || null;
  const activeTaskId = explicitTaskId ?? workspaceState?.activeTaskId ?? null;
  const hasExplicitSessionSource = Boolean(explicitTaskId);
  const activeTaskConfigOptions = activeTaskId
    ? (workspaceState?.taskConfigOptionsByTaskId[activeTaskId] ?? null)
    : null;
  // 显式 sessionId 只认该 task 快照；没有 sessionId 的启动窗才允许活动会话冷恢复回落。
  // 但再次运行没提供 sessionId 时也不能借用活动会话，它并非这次 run 的会话。
  const workspaceConfigOptions =
    explicitTaskId || sourceSessionId === null ? null : (workspaceState?.configOptions ?? null);
  const activeMode = useMemo(
    () => getCurrentModeIdFromConfigOptions(activeTaskConfigOptions ?? []),
    [activeTaskConfigOptions],
  );
  const fallbackMode = useMemo(
    () => getCurrentModeIdFromConfigOptions(workspaceConfigOptions ?? []),
    [workspaceConfigOptions],
  );
  const draftProjectId = workspaceState?.draftProjectId;
  const draftMode = useMemo(() => {
    if (!sameActiveWorkspace || sourceSessionId !== undefined || !workspacePath || !target) {
      return null;
    }
    const composerScope = resolveComposerScope(
      draftProjectId,
      target.workspaceIdentity,
      clientNamespace,
    );
    return readV4ComposerDraft(
      workspacePath,
      target.workspaceIdentity,
      V4_DRAFT_SCOPE_ROOT,
      composerScope,
    )?.mode;
  }, [
    clientNamespace,
    draftProjectId,
    sameActiveWorkspace,
    sourceSessionId,
    target,
    workspacePath,
  ]);
  const inheritedMode = useMemo(() => {
    if (sourceSessionId !== undefined && !hasExplicitSessionSource) return null;
    return normalizeInheritedMode(activeMode ?? (activeTaskId ? fallbackMode : draftMode));
  }, [
    activeMode,
    activeTaskId,
    draftMode,
    fallbackMode,
    hasExplicitSessionSource,
    sourceSessionId,
  ]);

  const selectedForCurrentTarget =
    selection?.entry === entry && selection.targetKey === targetKey ? selection.mode : null;
  const mode =
    selectedForCurrentTarget ?? (sameActiveWorkspace ? inheritedMode : null) ?? SAFE_FALLBACK_MODE;
  const requestedMode =
    selectedForCurrentTarget ?? (sameActiveWorkspace ? (inheritedMode ?? undefined) : undefined);

  useEffect(() => {
    setSelection(null);
  }, [entry, targetKey]);

  const confirmScope = JSON.stringify([entry?.path ?? null, targetKey]);
  const confirmMode = useYoloModeConfirmation(confirmScope, mode);
  const setMode = useCallback(
    (nextMode: string) => {
      confirmMode(nextMode, () => {
        if (!getZCodeAgentAvailableModes().some((candidate) => candidate.id === nextMode)) return;
        setSelection({ entry, targetKey, mode: nextMode });
      });
    },
    [confirmMode, entry, targetKey],
  );

  const modeOptions = useMemo(() => {
    const options = getZCodeAgentModeSelectOptions();
    if (mode !== "edit" || options.some((option) => option.value === mode)) return options;
    // 隐藏旧模式候选不等于删除历史值：只在回显 edit 时临时补一项，不扩大可选择目录。
    return [...options, { value: mode, name: HISTORICAL_MODE_NAMES[mode] ?? mode }];
  }, [mode]);
  const modeOption = useMemo<ZCodeConfigOption>(
    () => ({
      id: "mode",
      name: "Mode",
      category: "mode",
      type: "select",
      currentValue: mode,
      options: modeOptions,
    }),
    [mode, modeOptions],
  );

  return {
    mode,
    requestedMode,
    modeOption,
    modeOptions,
    loading: false,
    setMode,
  };
}

/** 权限字段独立于模型清单：模型目录断开时仍可显示、选择和提交权限模式。 */
export function SavedWorkflowLaunchPermissionField({
  permission,
  pending,
}: {
  permission: SavedWorkflowLaunchPermissionModeState;
  pending: boolean;
}) {
  const { intl } = useZCodeIntl();
  return (
    <div className="flex flex-col gap-1.5" data-testid={TID_WORKFLOW_LAUNCH_PERMISSION_MODE}>
      <span className="text-ui-base font-medium text-foreground">
        {intl.formatMessage({ id: "workflows.hub.launch.permissionMode" })}
      </span>
      <ConfigSelect
        option={permission.modeOption}
        onValueChange={permission.setMode}
        disabled={pending}
        tooltipTitle={intl.formatMessage({ id: "workflows.hub.launch.permissionMode" })}
        triggerVariant="outline"
        triggerSize="default"
        triggerClassName="h-9 w-full min-w-0 justify-between rounded-md border border-input-border bg-input px-2 text-foreground hover:border-input-border-hover hover:bg-input focus-visible:border-input-border-focused focus-visible:bg-input-focused"
        labelVisibilityClassName="inline-flex min-w-0 flex-1 truncate text-left"
        provider={ZCODE_AGENT_PROVIDER}
        restoreFocusSelector={null}
      />
    </div>
  );
}
