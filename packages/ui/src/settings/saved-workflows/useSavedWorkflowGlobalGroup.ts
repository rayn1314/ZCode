// 全局工作流组的状态与动作。抽成 hook 让组件文件守住 max-lines 400。
// 每个环境（host）一组：本机组保持纯 `{ scope: "global" }`（services 自选本机载体，零回归）；
// 远端环境组带代表项目的 workspace 坐标（CLI 对 `global` 固定读自己数据根，坐标只管路由）。
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ZCodeSavedWorkflowEntry, ZCodeSavedWorkflowRun } from "@zcode/shared";
import type { ZCodeAgentSavedWorkflowTarget } from "@zcode/services";
import { toast } from "@/components/ui/toast.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import { useConfirmDialog } from "@/hooks/useConfirmDialog.js";
import { logger } from "@/logger.js";
import type { AutomationWorkspaceOption } from "@/settings/automationWorkspaceOptions.js";
import { useWorkspaceServicesResolution } from "@/hooks/useWorkspaceServices.js";
import { useSavedWorkflowsDirectoryWatch } from "@/settings/saved-workflows/useSavedWorkflowsDirectoryWatch.js";
import {
  buildSavedWorkflowCreatePrompt,
  buildSavedWorkflowRevisePrompt,
} from "@/settings/saved-workflows/savedWorkflowLaunchPrompt.js";
import {
  useSavedWorkflowLauncher,
  type SavedWorkflowLaunchModels,
  type SavedWorkflowLaunchTarget,
} from "@/settings/saved-workflows/useSavedWorkflowLauncher.js";
import { lastRunByWorkflowName } from "@/settings/saved-workflows/savedWorkflowRunHistory.js";
import {
  GLOBAL_SAVED_WORKFLOW_TARGET,
  buildGlobalRunProjectResolver,
  findProjectByCwd,
  resolveGlobalActionTarget,
} from "@/settings/saved-workflows/globalWorkflowGroupHelpers.js";
import {
  LOCAL_HOST_ID,
  type SavedWorkflowEnvironment,
} from "@/settings/saved-workflows/savedWorkflowEnvironments.js";
import type { SavedWorkflowGroupMode } from "@/settings/saved-workflows/SavedWorkflowProjectGroup.js";
import { useSavedWorkflowRunOpeners } from "@/settings/saved-workflows/useSavedWorkflowRunOpeners.js";
import type {
  SavedWorkflowProjectTarget,
  SavedWorkflowsOpenArtifactParams,
  SavedWorkflowsOpenRunParams,
} from "@/settings/saved-workflows/savedWorkflowContract.js";
import { selectSavedWorkflowState, useSavedWorkflowStore } from "@/store/savedWorkflowStore.js";

interface UseSavedWorkflowGlobalGroupParams {
  env: SavedWorkflowEnvironment;
  /** 跨环境的全部项目候选：运行历史行按 `run.cwd` 反查项目用（全局档 run 跨项目）。 */
  allProjects: readonly AutomationWorkspaceOption[];
  refreshSeq: number;
  mode: SavedWorkflowGroupMode;
  onStateChange: (key: string, state: { loaded: boolean; empty: boolean; count: number }) => void;
  onOpenDetail: (name: string) => void;
  onBack: () => void;
  /** 「运行」= GUI 直接启动：accepted 后切到新会话。 */
  onNavigateToLaunchedRun?: (target: SavedWorkflowLaunchTarget, sessionId: string) => void;
  onCreateViaChat?: (prompt: string, target: SavedWorkflowProjectTarget) => void;
  onOpenWorkflowRun?: (params: SavedWorkflowsOpenRunParams) => void;
  /** 产物 chip → `workflow-artifact` tab。 */
  onOpenWorkflowArtifact?: (params: SavedWorkflowsOpenArtifactParams) => void;
  /** 活动 workspace 与本环境同 host 时的身份 key；作为「运行于 / 修订」的初始默认落点。 */
  activeProjectKey: string | null;
  /** 「复制到环境…」的候选（其它环境）；为空即不提供这个动作。 */
  copyTargets?: readonly SavedWorkflowEnvironment[];
  /** 本组文件集合被别人改动（移动 / 复制）后回调页刷新各组。 */
  onArchivesChanged: () => void;
}

export function useSavedWorkflowGlobalGroup({
  env,
  allProjects,
  refreshSeq,
  mode,
  onStateChange,
  onOpenDetail,
  onBack,
  onNavigateToLaunchedRun,
  onCreateViaChat,
  onOpenWorkflowRun,
  onOpenWorkflowArtifact,
  activeProjectKey,
  copyTargets = [],
  onArchivesChanged,
}: UseSavedWorkflowGlobalGroupParams) {
  const { intl, locale } = useZCodeIntl();
  const requestConfirmation = useConfirmDialog();

  // 环境服务解析：本机 → base services（与旧 base 载体等价）；远端 → 该 host 会话的 workspace
  // 级 services（endpoint 由 service 决定，remoteSessionId 只影响连接注册表键）。代表项目为
  // null（本机无项目）时解析同样安全：isRemoteTarget=false，回落 base services。
  const resolution = useWorkspaceServicesResolution(
    env.representative?.workspacePath ?? null,
    env.representative?.remoteSessionId ?? null,
    env.representative?.workspaceIdentity ?? null,
    env.representative?.remoteTarget,
  );
  const agentService = resolution.services.zcodeAgentService;
  const fileWatcherService = resolution.services.fileWatcherService;

  // RPC target：本机 = 纯全局档（固定分片键 "global"）；远端 = global + 代表项目坐标
  // （store 分片键 `global <workspaceKey>`，绝不与项目档混片）。离线环境不产出请求。
  const target = useMemo<ZCodeAgentSavedWorkflowTarget | null>(() => {
    if (env.hostId === LOCAL_HOST_ID) return GLOBAL_SAVED_WORKFLOW_TARGET;
    const representative = env.representative;
    if (!representative) return null;
    return {
      scope: "global",
      workspacePath: representative.workspacePath,
      ...(representative.workspaceIdentity
        ? { workspaceIdentity: representative.workspaceIdentity }
        : {}),
      ...(resolution.remoteSessionId ? { remoteSessionId: resolution.remoteSessionId } : {}),
    };
  }, [env.hostId, env.representative, resolution.remoteSessionId]);

  const ready = env.online && resolution.rpcReady && target !== null;

  const state = useSavedWorkflowStore((store) => selectSavedWorkflowState(store, target));
  const load = useSavedWorkflowStore((store) => store.load);
  const [launchEntry, setLaunchEntry] = useState<ZCodeSavedWorkflowEntry | null>(null);
  const [moveEntry, setMoveEntry] = useState<ZCodeSavedWorkflowEntry | null>(null);
  const [copyEntry, setCopyEntry] = useState<ZCodeSavedWorkflowEntry | null>(null);
  const [busyName, setBusyName] = useState<string | null>(null);
  const [now, setNow] = useState(() => Date.now());

  const refresh = useCallback(
    async (options: { bypassCache?: boolean } = {}) => {
      if (!ready || !target) return;
      await load(target, agentService, options);
      setNow(Date.now());
    },
    [agentService, load, ready, target],
  );

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const lastRefreshSeq = useRef(refreshSeq);
  useEffect(() => {
    if (lastRefreshSeq.current === refreshSeq) return;
    lastRefreshSeq.current = refreshSeq;
    void refresh({ bypassCache: true });
  }, [refresh, refreshSeq]);

  // 目录监听：list 回的绝对目录（carrier 数据根下的 `workflows/`）。远端路径由该 host 的
  // workspace 级 fileWatcherService 承接；监听失败（目录不存在 / 不支持）静默跳过，靠手动刷新。
  useSavedWorkflowsDirectoryWatch({
    fileWatcherService,
    directory: state.dir,
    enabled: ready,
    refresh,
  });

  // 离线环境没有可展示的条目，但仍回报 loaded：不让首屏 spinner 因它一直转。
  const empty = state.loaded && state.entries.length === 0 && state.invalid.length === 0;
  const count = state.loaded ? state.entries.length : 0;
  useEffect(() => {
    onStateChange(
      env.hostId,
      ready ? { loaded: state.loaded, empty, count } : { loaded: true, empty: true, count: 0 },
    );
  }, [count, empty, env.hostId, onStateChange, ready, state.loaded]);

  const lastRuns = useMemo(() => lastRunByWorkflowName(state.runs), [state.runs]);
  const resolveRunProject = useMemo(
    () => buildGlobalRunProjectResolver(allProjects),
    [allProjects],
  );
  const actionTarget = useMemo(
    () => resolveGlobalActionTarget(env.projects, activeProjectKey),
    [activeProjectKey, env.projects],
  );

  // GUI 直接启动器：全局档目标 = 「运行于」选中的项目；载体 = 本环境的解析 service。
  const launcher = useSavedWorkflowLauncher({
    agentService,
    onNavigate: onNavigateToLaunchedRun,
  });

  // 本环境的项目候选（含离线标记，选择器置灰展示）；远端环境补上 host 连接的 remoteSessionId，
  // 让启动租约与导航落在正确 endpoint。移到项目与「运行于」共用同一张表。
  const envTargets = useMemo<AutomationWorkspaceOption[]>(
    () =>
      env.projects.map((option) => ({
        ...option,
        ...(env.hostId !== LOCAL_HOST_ID && resolution.remoteSessionId
          ? { remoteSessionId: resolution.remoteSessionId }
          : {}),
      })),
    [env.hostId, env.projects, resolution.remoteSessionId],
  );

  // 全局档一律弹窗——即使无实参，也需要「运行于」选择器。
  const handleRun = useCallback(
    (entry: ZCodeSavedWorkflowEntry) => {
      launcher.clearError();
      setLaunchEntry(entry);
    },
    [launcher],
  );
  const launch = useCallback(
    async (
      entry: ZCodeSavedWorkflowEntry,
      args: Record<string, unknown>,
      targetOption?: AutomationWorkspaceOption,
      models?: SavedWorkflowLaunchModels,
    ) => {
      if (!targetOption) return;
      const result = await launcher.launch(
        {
          // Bug 原因：launch target 丢了 projectId，远端 host 的 createSession 预订
          // （reserveCreatedTask）拿不到项目归属，按远端策略在目录副作用前直接拒
          // `project.remote-project-required`（本机 owner=local 才放行无项目创建，
          // 所以只有远端环境启动失败）。远端项目的 id 与目标 host 的项目库同库同名
          // （目录树按 hostId 路由到远端读取），必须随命令下发。
          ...(targetOption.projectId ? { projectId: targetOption.projectId } : {}),
          workspacePath: targetOption.workspacePath,
          ...(targetOption.workspaceIdentity
            ? { workspaceIdentity: targetOption.workspaceIdentity }
            : {}),
          ...(targetOption.remoteSessionId
            ? { remoteSessionId: targetOption.remoteSessionId }
            : {}),
        },
        {
          name: entry.name,
          scope: "global",
          args,
          ...(models?.sessionModel === undefined ? {} : { sessionModel: models.sessionModel }),
          ...(models?.permissionMode === undefined
            ? {}
            : { permissionMode: models.permissionMode }),
          ...(models?.subagentModel === undefined ? {} : { subagentModel: models.subagentModel }),
        },
      );
      // 成功：launcher 已切到新会话，关掉实参窗；失败留窗 + 行内错误（launcher.error）。
      if (result.ok) setLaunchEntry(null);
    },
    [launcher],
  );
  const handleRevise = useCallback(
    (entry: ZCodeSavedWorkflowEntry) => {
      if (!actionTarget) return;
      onCreateViaChat?.(
        buildSavedWorkflowRevisePrompt({
          name: entry.name,
          path: entry.path,
          locale,
          scope: "global",
        }),
        actionTarget,
      );
    },
    [actionTarget, locale, onCreateViaChat],
  );
  const handleCreateViaChat = useCallback(() => {
    if (!actionTarget) return;
    onCreateViaChat?.(buildSavedWorkflowCreatePrompt(locale, "global"), actionTarget);
  }, [actionTarget, locale, onCreateViaChat]);
  const handleCopyPath = useCallback(
    (entry: ZCodeSavedWorkflowEntry) => {
      void navigator.clipboard
        ?.writeText(entry.path)
        .then(() => toast(intl.formatMessage({ id: "workflows.hub.copied" })))
        .catch((error: unknown) => {
          logger.warn("[SavedWorkflows] 复制路径失败", {
            error: error instanceof Error ? error.message : String(error),
          });
        });
    },
    [intl],
  );
  const handleDelete = useCallback(
    async (entry: ZCodeSavedWorkflowEntry) => {
      if (!target) return;
      const confirmed = await requestConfirmation({
        title: intl.formatMessage({ id: "workflows.hub.delete.title" }, { name: entry.name }),
        description: intl.formatMessage(
          { id: "workflows.hub.delete.description" },
          { path: entry.path },
        ),
        confirmLabel: intl.formatMessage({ id: "workflows.hub.delete.confirm" }),
        confirmVariant: "destructive",
      });
      if (!confirmed) return;
      setBusyName(entry.name);
      try {
        const result = await agentService.deleteSavedWorkflow({ ...target, name: entry.name });
        if (!result.ok) {
          toast(
            intl.formatMessage(
              { id: "workflows.hub.deleteFailed" },
              { reason: intl.formatMessage({ id: `workflows.hub.reason.${result.reason}` }) },
            ),
          );
          return;
        }
        toast(intl.formatMessage({ id: "workflows.hub.deleted" }, { name: entry.name }));
        if (mode.kind === "detail" && mode.name === entry.name) onBack();
      } catch (error) {
        toast(
          intl.formatMessage(
            { id: "workflows.hub.deleteFailed" },
            { reason: error instanceof Error ? error.message : String(error) },
          ),
        );
      } finally {
        setBusyName(null);
        void refresh({ bypassCache: true });
      }
    },
    [agentService, intl, mode, onBack, refresh, requestConfirmation, target],
  );
  const handleCardDelete = useCallback(
    (entry: ZCodeSavedWorkflowEntry) => void handleDelete(entry),
    [handleDelete],
  );
  const handleCardMove = useCallback((entry: ZCodeSavedWorkflowEntry) => setMoveEntry(entry), []);
  // 复制到别的环境：本组文件不动，改的是目标环境的档案，所以两组都要重拉。
  const handleCardCopy = useCallback((entry: ZCodeSavedWorkflowEntry) => setCopyEntry(entry), []);
  const handleCopied = useCallback(
    (envLabel: string) => {
      toast(intl.formatMessage({ id: "workflows.hub.copy.done" }, { env: envLabel }));
      setCopyEntry(null);
      onArchivesChanged();
    },
    [intl, onArchivesChanged],
  );
  const handleOpen = useCallback(
    (entry: ZCodeSavedWorkflowEntry) => onOpenDetail(entry.name),
    [onOpenDetail],
  );
  // 全局档的目标项目按 `run.cwd` 反查已打开项目（跨环境全量候选）；没打开就两个入口都关掉
  // （实例必须开在发起它的项目）。门与实参构造与项目档共用（产物不需要 toolCallId）。
  const resolveRunTarget = useCallback(
    (run: ZCodeSavedWorkflowRun) => findProjectByCwd(allProjects, run.cwd) ?? null,
    [allProjects],
  );
  const { handleOpenArtifact, handleOpenRun } = useSavedWorkflowRunOpeners({
    resolveTarget: resolveRunTarget,
    ...(onOpenWorkflowRun === undefined ? {} : { onOpenWorkflowRun }),
    ...(onOpenWorkflowArtifact === undefined ? {} : { onOpenWorkflowArtifact }),
  });

  const handleMoveSubmit = useCallback(
    async (targetOption: AutomationWorkspaceOption) => {
      const entry = moveEntry;
      if (!entry) return;
      setBusyName(entry.name);
      try {
        const result = await agentService.moveSavedWorkflow({
          workspacePath: targetOption.workspacePath,
          ...(targetOption.workspaceIdentity
            ? { workspaceIdentity: targetOption.workspaceIdentity }
            : {}),
          ...(targetOption.remoteSessionId
            ? { remoteSessionId: targetOption.remoteSessionId }
            : {}),
          name: entry.name,
        });
        if (result.ok) {
          toast(
            intl.formatMessage(
              { id: "workflows.hub.move.toast.project" },
              { project: targetOption.label },
            ),
          );
          setMoveEntry(null);
          if (mode.kind === "detail" && mode.name === entry.name) onBack();
          onArchivesChanged();
          return;
        }
        toast(
          intl.formatMessage(
            {
              id:
                result.reason === "target_exists"
                  ? "workflows.hub.move.targetExists"
                  : "workflows.hub.move.failed",
            },
            { reason: result.reason },
          ),
        );
      } catch (error) {
        toast(
          intl.formatMessage(
            { id: "workflows.hub.move.failed" },
            { reason: error instanceof Error ? error.message : String(error) },
          ),
        );
      } finally {
        setBusyName(null);
      }
    },
    [agentService, intl, mode, moveEntry, onArchivesChanged, onBack],
  );

  return {
    agentService,
    target,
    ready,
    envTargets,
    state,
    now,
    busyName,
    launchEntry,
    launchPending: launcher.pending,
    launchError: launcher.error,
    moveEntry,
    copyEntry,
    actionTarget,
    lastRuns,
    resolveRunProject,
    refresh,
    setLaunchEntry,
    setMoveEntry,
    setCopyEntry,
    handleRun,
    launch,
    handleRevise,
    handleCreateViaChat,
    handleCopyPath,
    handleDelete,
    handleCardDelete,
    handleCardMove,
    handleCardCopy,
    handleCopied,
    handleOpen,
    handleOpenRun,
    handleOpenArtifact,
    handleMoveSubmit,
  };
}
