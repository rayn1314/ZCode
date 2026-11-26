import { Plus } from "lucide-react";
import {
  TID_WORKFLOWS_CREATE_VIA_CHAT,
  TID_WORKFLOWS_LIST,
  TID_WORKFLOW_GLOBAL_ENV_CONNECT,
  TID_WORKFLOW_GLOBAL_GROUP,
} from "@zcode/shared";
import { testId } from "@zcode/shared/test-ids";
import { Button } from "@/components/ui/button.js";
import { ControlHintTooltip } from "@/ControlHintTooltip.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import type { SavedWorkflowProjectTarget } from "@/settings/saved-workflows/savedWorkflowContract.js";
import { SavedWorkflowCard } from "@/settings/saved-workflows/SavedWorkflowCard.js";
import { SavedWorkflowCopyDialog } from "@/settings/saved-workflows/SavedWorkflowCopyDialog.js";
import { SavedWorkflowDetailView } from "@/settings/saved-workflows/SavedWorkflowDetailView.js";
import { SavedWorkflowLaunchDialog } from "@/settings/saved-workflows/SavedWorkflowLaunchDialog.js";
import { SavedWorkflowMoveDialog } from "@/settings/saved-workflows/SavedWorkflowMoveDialog.js";
import { useSavedWorkflowGlobalGroup } from "@/settings/saved-workflows/useSavedWorkflowGlobalGroup.js";
import {
  useSavedWorkflowEnvReconnect,
  type SavedWorkflowEnvReconnect,
} from "@/settings/saved-workflows/useSavedWorkflowEnvReconnect.js";
import {
  LOCAL_HOST_ID,
  type SavedWorkflowEnvironment,
} from "@/settings/saved-workflows/savedWorkflowEnvironments.js";
import type { AutomationWorkspaceOption } from "@/settings/automationWorkspaceOptions.js";
import type { SavedWorkflowLaunchTarget } from "@/settings/saved-workflows/useSavedWorkflowLauncher.js";
import type {
  SavedWorkflowGroupMode,
  SavedWorkflowGroupState,
} from "@/settings/saved-workflows/SavedWorkflowProjectGroup.js";
import type {
  SavedWorkflowsOpenArtifactParams,
  SavedWorkflowsOpenRunParams,
} from "@/settings/saved-workflows/savedWorkflowContract.js";

interface SavedWorkflowGlobalGroupProps {
  /** 本组的环境（host 全局档案 + 该 host 的项目候选）。 */
  env: SavedWorkflowEnvironment;
  /** 跨环境的全部项目候选：运行历史行按 cwd 反查项目（全局档 run 跨项目）。 */
  allProjects: readonly AutomationWorkspaceOption[];
  /** 页级刷新计数器；变化（非首挂）时绕过缓存重拉。 */
  refreshSeq: number;
  mode: SavedWorkflowGroupMode;
  onStateChange: (key: string, state: SavedWorkflowGroupState) => void;
  onOpenDetail: (name: string) => void;
  onBack: () => void;
  /** 「运行」= GUI 直接启动：accepted 后切到新会话。 */
  onNavigateToLaunchedRun?: (target: SavedWorkflowLaunchTarget, sessionId: string) => void;
  onCreateViaChat?: (prompt: string, target: SavedWorkflowProjectTarget) => void;
  onOpenWorkflowRun?: (params: SavedWorkflowsOpenRunParams) => void;
  /** 产物 chip → `workflow-artifact` tab。 */
  onOpenWorkflowArtifact?: (params: SavedWorkflowsOpenArtifactParams) => void;
  /** 活动 workspace 与本环境同 host 时的身份 key：实参窗默认「运行于」、修订 / 创建默认落点。 */
  activeProjectKey: string | null;
  /** 当前活动 workspace 坐标：仅目标身份一致时允许权限模式继承；缺省时不继承。 */
  activeWorkspacePath?: string | null;
  activeWorkspaceIdentity?: string;
  /** 「复制到环境…」的候选（其它环境）；为空即不出现这个动作。 */
  copyTargets?: readonly SavedWorkflowEnvironment[];
  /** 本组文件集合被改动（移动 / 复制）后回调页刷新各组。 */
  onArchivesChanged: () => void;
}

/**
 * 一个环境的工作流全局组。设计见 packages/ui/spec/saved-workflow-global-environments.md：
 * 「全局」= 每环境一份档案（CLI 对 `global` 只碰自己数据根），组标题带设备名；运行落点 =
 * 本环境的项目；离线环境整组置灰不消失。状态与动作全在 `useSavedWorkflowGlobalGroup`。
 */
export function SavedWorkflowGlobalGroup(props: SavedWorkflowGlobalGroupProps) {
  const { intl } = useZCodeIntl();
  const { env, mode, onBack, onOpenWorkflowRun, onOpenWorkflowArtifact, copyTargets } = props;
  const copyTargetList = copyTargets ?? [];
  const reconnect = useSavedWorkflowEnvReconnect();
  const group = useSavedWorkflowGlobalGroup(props);
  const {
    agentService,
    target,
    ready,
    envTargets,
    state,
    now,
    busyName,
    launchEntry,
    launchPending,
    launchError,
    moveEntry,
    copyEntry,
    actionTarget,
    resolveRunProject,
    lastRuns,
    refresh,
    setLaunchEntry,
    setMoveEntry,
    setCopyEntry,
    launch,
    handleRun,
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
  } = group;

  const launchDialog = (
    <SavedWorkflowLaunchDialog
      entry={launchEntry}
      scope="global"
      projectLabel={env.label}
      targets={envTargets}
      defaultTargetKey={props.activeProjectKey}
      workspacePath={props.activeWorkspacePath}
      workspaceIdentity={props.activeWorkspaceIdentity}
      pending={launchPending}
      error={launchError}
      onOpenChange={(open) => (open ? undefined : setLaunchEntry(null))}
      onSubmit={(entry, args, target, models) => void launch(entry, args, target, models)}
    />
  );
  const copyDialog = (
    <SavedWorkflowCopyDialog
      open={copyEntry !== null && copyTargetList.length > 0}
      entryName={copyEntry?.name ?? null}
      source={target ? { agentService, target } : null}
      environments={copyTargetList}
      onOpenChange={(open) => (open ? undefined : setCopyEntry(null))}
      onCopied={handleCopied}
    />
  );
  const moveDialog = (
    <SavedWorkflowMoveDialog
      open={moveEntry !== null}
      entryName={moveEntry?.name ?? null}
      targets={envTargets}
      defaultTargetKey={props.activeProjectKey}
      busy={busyName !== null}
      onOpenChange={(open) => (open ? undefined : setMoveEntry(null))}
      onSubmit={(target) => void handleMoveSubmit(target)}
    />
  );

  if (mode.kind === "detail") {
    // 环境未就绪（离线 / 远端等待连接）时详情不可达：卡片入口已隐藏，深链兜底也拦在这里。
    if (!target || !ready) {
      return (
        <div data-testid={testId(TID_WORKFLOW_GLOBAL_GROUP, env.hostId)}>
          <SavedWorkflowEnvOfflineNotice env={env} reconnect={reconnect} />
          {launchDialog}
        </div>
      );
    }
    const entry = state.entries.find((candidate) => candidate.name === mode.name);
    return (
      <>
        <SavedWorkflowDetailView
          target={target}
          agentService={agentService}
          name={mode.name}
          projectLabel={env.label}
          entry={entry}
          runs={state.runs.filter((run) => run.name === mode.name)}
          now={now}
          busy={busyName === mode.name}
          canOpenRun={Boolean(onOpenWorkflowRun)}
          resolveRunProject={resolveRunProject}
          onBack={onBack}
          onRun={() => (entry ? handleRun(entry) : undefined)}
          onRevise={() => (entry ? handleRevise(entry) : undefined)}
          onCopyPath={() => (entry ? handleCopyPath(entry) : undefined)}
          onMove={() => (entry ? setMoveEntry(entry) : undefined)}
          {...(copyTargetList.length === 0
            ? {}
            : { onCopy: () => (entry ? handleCardCopy(entry) : undefined) })}
          onDelete={() => (entry ? void handleDelete(entry) : undefined)}
          onOpenRun={(run) => handleOpenRun(run, mode.name)}
          {...(onOpenWorkflowArtifact === undefined ? {} : { onOpenArtifact: handleOpenArtifact })}
          onMetaSaved={() => void refresh({ bypassCache: true })}
          launchDialog={launchDialog}
        />
        {moveDialog}
        {copyDialog}
      </>
    );
  }

  const noActionTarget = !ready || actionTarget === null;
  const createButton = (
    <Button
      type="button"
      size="lg"
      data-icon="inline-start"
      data-testid={testId(TID_WORKFLOWS_CREATE_VIA_CHAT, env.hostId)}
      disabled={noActionTarget}
      onClick={handleCreateViaChat}
    >
      <Plus className="size-4" aria-hidden="true" />
      {intl.formatMessage({ id: "workflows.hub.createViaChat" })}
    </Button>
  );

  return (
    <div data-testid={testId(TID_WORKFLOW_GLOBAL_GROUP, env.hostId)} className="mt-8 first:mt-0">
      <div className="flex items-center justify-between gap-3">
        <h3 className="flex items-center gap-2 text-ui-base font-medium leading-5 text-foreground">
          <span className="truncate">
            {intl.formatMessage({ id: "workflows.hub.global.title" })}
          </span>
          <span className="shrink-0 rounded-sm border border-border px-1.5 py-0.5 text-ui-xs leading-none text-foreground-subtlest">
            {env.label}
          </span>
          {!env.online ? (
            <span className="shrink-0 text-ui-xs font-normal text-foreground-subtlest">
              {intl.formatMessage({ id: "workflows.hub.global.env.offline" })}
            </span>
          ) : null}
          {state.entries.length > 0 ? (
            <span className="font-normal text-foreground-subtlest">{state.entries.length}</span>
          ) : null}
        </h3>
        {noActionTarget ? (
          <ControlHintTooltip
            title={intl.formatMessage({ id: "workflows.hub.launch.noAvailableProject" })}
          >
            <span className="inline-flex">{createButton}</span>
          </ControlHintTooltip>
        ) : (
          createButton
        )}
      </div>

      {!ready ? (
        <SavedWorkflowEnvOfflineNotice env={env} reconnect={reconnect} />
      ) : state.entries.length > 0 ? (
        <div
          data-testid={testId(TID_WORKFLOWS_LIST, env.hostId)}
          className="mt-5 grid grid-cols-1 auto-rows-[132px] gap-x-4 gap-y-4 lg:grid-cols-2"
        >
          {state.entries.map((entry) => (
            <SavedWorkflowCard
              key={entry.path}
              entry={entry}
              lastRun={lastRuns.get(entry.name)}
              now={now}
              busy={busyName === entry.name}
              onOpen={handleOpen}
              onRun={handleRun}
              onRevise={handleRevise}
              onCopyPath={handleCopyPath}
              onMove={handleCardMove}
              {...(copyTargetList.length === 0 ? {} : { onCopy: handleCardCopy })}
              onDelete={handleCardDelete}
            />
          ))}
        </div>
      ) : state.errorCode === -32602 ? (
        <p className="mt-5 text-ui-base text-foreground-subtlest">
          {intl.formatMessage({ id: "workflows.hub.global.unsupported" })}
        </p>
      ) : state.error ? (
        <p className="mt-5 text-ui-sm text-destructive">
          {intl.formatMessage({ id: "workflows.hub.global.noLocalRuntime" })} {state.error}
        </p>
      ) : (
        <p className="mt-5 text-ui-base text-foreground-subtlest">
          {intl.formatMessage({ id: "workflows.hub.global.empty" })}
        </p>
      )}

      {ready && state.invalid.length > 0 ? (
        <div
          data-workflows-invalid="true"
          className="mt-4 space-y-0.5 rounded-lg border border-warning/40 px-2.5 py-2"
        >
          <p className="text-ui-sm text-warning">
            {intl.formatMessage(
              {
                id:
                  state.invalid.length === 1 ? "workflows.hub.invalidOne" : "workflows.hub.invalid",
              },
              { count: String(state.invalid.length) },
            )}
          </p>
          {state.invalid.map((entry) => (
            <p
              key={entry.path}
              className="min-w-0 truncate font-mono text-ui-xs text-foreground-subtlest"
              title={entry.reason}
            >
              {entry.path} — {entry.reason}
            </p>
          ))}
        </div>
      ) : null}

      {launchDialog}
      {moveDialog}
      {copyDialog}
    </div>
  );
}

/**
 * 离线环境的内联提示 + 「连接」。动作只有一次握手：交给目录服务的设备连接原语，
 * 在线态由目录广播推回来，组自己恢复（本组件不缓存连接结果）。
 */
function SavedWorkflowEnvOfflineNotice({
  env,
  reconnect,
}: {
  env: SavedWorkflowEnvironment;
  reconnect: SavedWorkflowEnvReconnect;
}) {
  const { intl } = useZCodeIntl();
  const connecting = reconnect.connectingHostId === env.hostId;
  // 本机不会「离线」：本机未就绪是 RPC 未就绪，给连接按钮只会误导。
  const canConnect = reconnect.available && !env.online && env.hostId !== LOCAL_HOST_ID;
  return (
    <div className="mt-5 flex flex-wrap items-center gap-3">
      <p className="text-ui-base text-foreground-subtlest">
        {intl.formatMessage({ id: "workflows.hub.global.env.offlineHint" })}
      </p>
      {canConnect ? (
        <Button
          type="button"
          size="sm"
          variant="outline"
          data-testid={testId(TID_WORKFLOW_GLOBAL_ENV_CONNECT, env.hostId)}
          disabled={connecting}
          onClick={() => void reconnect.connect(env.hostId)}
        >
          {intl.formatMessage({
            id: connecting
              ? "workflows.hub.global.env.connecting"
              : "workflows.hub.global.env.connect",
          })}
        </Button>
      ) : null}
    </div>
  );
}
