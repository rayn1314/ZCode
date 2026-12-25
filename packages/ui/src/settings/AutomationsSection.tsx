import { useCodingPlanEntryGate } from "@/settings/CodingPlanEntryButton.js";
/* eslint-disable max-lines -- 定时任务主视图集中维护列表、创建/编辑整页路由与启停/删除操作，集中更利于交互一致。 */
import {
  useCallback,
  useEffect,
  useMemo,
  useState,
  type ComponentType,
  type SVGProps,
} from "react";
import { CircleCheck, FolderOpen, Laptop, RotateCcw, Server, TriangleAlert } from "lucide-react";
import {
  AUTOMATION_CREATE_LIMIT,
  BUILTIN_MODEL_PROVIDER_IDS,
  resolveWorkspaceKey,
  type ZCodeAutomation,
  type ZCodeOffPeakTask,
  type ZCodeSessionGoalListEntry,
} from "@zcode/shared";
import {
  TID_AUTOMATION_ACTION_DELETE,
  TID_AUTOMATION_ACTION_TOGGLE,
  TID_AUTOMATION_CARD,
  TID_AUTOMATION_CARD_MENU,
  TID_AUTOMATIONS_LIST,
  TID_AUTOMATIONS_STATUS_FILTER,
  TID_OFFPEAK_CREATE_BUTTON,
  TID_OFFPEAK_TAB,
} from "@zcode/shared/test-ids";
import { Button } from "@/components/ui/button.js";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu.js";
import { Spinner } from "@/components/ui/spinner.js";
import { toast as showToast, type ToastOptions } from "@/components/ui/toast.js";
import { cn } from "@/components/lib/utils.js";
import { ControlHintTooltip } from "@/ControlHintTooltip.js";
import { AutomationScheduledTemplateIcon } from "@/settings/AutomationScheduledTemplateIcon.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import { useServices } from "@/hooks/useServices.js";
import { useBaseWorkspaceServices, useWorkspaceServices } from "@/hooks/useWorkspaceServices.js";
import { useConfirmDialog } from "@/hooks/useConfirmDialog.js";
import { usePlatform } from "@/hooks/usePlatform.js";
import {
  OFF_PEAK_CREATE_TOOLTIP_CLASSNAME,
  formatOffPeakRemainingWait,
  resolveOffPeakCreateBlockReason,
  type OffPeakCreateBlockReason,
} from "@/settings/offPeakUiPresentation.js";
import { useProviderSettingsView } from "@/hooks/useProviderSettingsView.js";
import { useOffPeakEligibility } from "@/hooks/useOffPeakEligibility.js";
import { useSettings } from "@/hooks/useSettingService.js";
import { logger } from "@/logger.js";
import {
  createIdleTimeCodingPlanFunnelContext,
  resolveCodingPlanEntryPlanStateFromProviderSettings,
} from "@/lib/codingPlanFunnelTelemetry.js";
import {
  countAutomationsByEnvironment,
  useAutomationManagementStore,
  type AutomationCreateTarget,
  type AutomationRunNowResult,
} from "@/store/automationManagementStore.js";
import {
  AUTOMATION_LOCAL_ENVIRONMENT_KEY,
  formatOfflineAutomationEnvironmentNames,
  isLegacyLocalAutomationRow,
  resolveAutomationEnvironmentForWorkspace,
  resolveAutomationEnvironmentKey,
  resolveOfflineAutomationEnvironments,
  shouldShowAutomationEnvironmentChip,
  useAutomationEnvironments,
} from "@/settings/automationEnvironments.js";
import {
  isCurrentOffPeakCodingPlanSupported,
  resolveOffPeakCreateErrorMessageId,
  useOffPeakTaskStore,
  type OffPeakCreateDraft,
} from "@/store/offPeakTaskStore.js";
import {
  createAndReportOffPeakTask,
  freezeOffPeakCreateTelemetrySnapshot,
  reportOffPeakCreateResult,
} from "@/lib/offPeakTelemetry.js";
import { OffPeakTaskList } from "@/settings/OffPeakTaskList.js";
import { OffPeakTemplateIcon } from "@/settings/OffPeakTemplateIcon.js";
import { OffPeakEditView, type OffPeakEditSubmit } from "@/settings/OffPeakEditView.js";
import {
  describeAutomationWaitingEntitlement,
  formatAutomationCardNextRun,
  hasAutomationFailureState,
  isAutomationWaitingEntitlement,
  resolveAutomationActionErrorToastId,
  resolveAutomationFailureReason,
  resolveAutomationStatusKind,
  type AutomationActionKind,
  type AutomationStatusKind,
} from "@/settings/automationFormat.js";
import { describeAutomationCardSchedule } from "@/settings/automationCardSchedule.js";
import { AutomationEditView, type AutomationEditSubmit } from "@/settings/AutomationEditView.js";
import {
  resolveAutomationProjectHostId,
  useAutomationProjectDisplayResolver,
  useLegacyGoalProjectDisplayResolver,
} from "@/settings/automationProjectDisplay.js";
import { AutomationScheduleBadge } from "@/settings/AutomationScheduleBadge.js";
import {
  AutomationClockIcon,
  AutomationContinueIcon,
  AutomationCreateDropdown,
  AutomationEditActionIcon,
  AutomationKeepAwakeNotice,
  AutomationMoreHorizontalIcon,
  AutomationPauseActionIcon,
  AutomationPausedIcon,
  AutomationRefreshIcon,
  AutomationRunNowIcon,
  AutomationTrashIcon,
} from "@/settings/AutomationDesignPrimitives.js";
import { useCodingPlanUpgradeDialog } from "@/settings/CodingPlanUpgradeDialogProvider.js";
import { SETTINGS_FRAME_CONTENT_CLASSNAME } from "@/settings/SettingsPageParts.js";
import { useTabStore } from "@/store/TabStoreProvider.js";
import { isWorkspaceTab } from "@/store/tabStore.js";
import {
  AUTOMATION_STATUS_FILTERS,
  DEFAULT_AUTOMATION_STATUS_FILTER,
  filterAutomationsByStatus,
  filterOffPeakTasksByStatus,
  resolveAutomationTabState,
  type AutomationStatusFilter,
  type AutomationTabState,
} from "@/settings/automationStatusFilter.js";
import {
  AUTOMATION_LIST_SCOPES,
  DEFAULT_AUTOMATION_LIST_SCOPE,
  filterAutomationsByWorkspaceScope,
  hasAutomationWorkspaceContext,
  resolveAutomationScopeEmptyState,
  resolveCurrentWorkspaceKey,
  resolveReferencedGoalSessionIds,
  type AutomationListScope,
} from "@/settings/automationWorkspaceScope.js";
import { SettingsSegmentedTabs } from "@/settings/SettingsSegmentedTabs.js";
import {
  AUTOMATION_SHAPE_FILTERS,
  applyAutomationShapeFilter,
  isGoalShapeAutomation,
  type AutomationShapeFilter,
} from "@/settings/taskShapeFilter.js";
import { useGoalManagementStore } from "@/store/goalManagementStore.js";
import { AutomationGoalBadge } from "@/settings/AutomationGoalBadge.js";
import { LegacyGoalRow } from "@/settings/LegacyGoalRow.js";
import { goalTitle } from "@/app-shell/goalDisplay.js";
import { isRemoteAutomationWorkspace } from "@/hooks/useAutomationProjectOptions.js";
import {
  reportAutomationActionClick,
  reportAutomationCreateResult,
  resolveAutomationSelectionTelemetry,
} from "@/lib/automationTelemetry.js";
import {
  materializeOffPeakTemplateDraft,
  materializeScheduledTemplateDraft,
  resolveOffPeakTemplateText,
  resolveAutomationTemplateText,
  type ScheduledAutomationTemplate,
} from "@/settings/automationTemplateCatalog.js";
import { useAutomationTemplates } from "@/settings/useAutomationTemplates.js";
import type { AutomationsNavigationTab } from "@/lib/taskNavigationHistory.js";
import {
  AutomationsPageTitle,
  type AutomationsPageTab,
} from "@/settings/saved-workflows/AutomationsPageTitleSwitch.js";
import { useDynamicWorkflowAvailability } from "@/hooks/useDynamicWorkflowAvailability.js";
import {
  readAutomationsPageTab,
  writeAutomationsPageTab,
} from "@/settings/saved-workflows/automationsPageTabMemory.js";
import {
  SavedWorkflowsSection,
  type SavedWorkflowLaunchTarget,
  type SavedWorkflowProjectTarget,
  type SavedWorkflowsOpenArtifactParams,
  type SavedWorkflowsOpenRunParams,
  type SavedWorkflowsOpenTarget,
} from "@/settings/saved-workflows/SavedWorkflowsSection.js";
import { AutomationTemplateSkeletonGrid } from "@/settings/AutomationTemplateSkeletonGrid.js";

interface AutomationsSectionProps {
  workspacePath?: string | null;
  workspaceIdentity?: string;
  /** 「Create via chat」:切到会话让 agent 用 CronCreate 创建;缺省则回退到手动创建整页。
   * target = 工作流所属项目；定时任务的「通过对话创建」不带 target，落到活动项目。 */
  onCreateViaChat?: (prompt: string, target?: SavedWorkflowProjectTarget) => void;
  /** 会话内创建卡片的详情导航目标；定位成功后由调用方清空。 */
  openAutomationId?: string | null;
  /** 推荐提示词携带的一次性 tab 导航目标；仅在目标 tab 可见时应用。"workflow" 落到顶级「工作流」标签。 */
  openAutomationTab?: AutomationsNavigationTab | null;
  onOpenAutomationConsumed?: () => void;
  /** 工作流「运行」= GUI 直接启动：accepted 后切到新会话。 */
  onNavigateToLaunchedRun?: (target: SavedWorkflowLaunchTarget, sessionId: string) => void;
  /** 工作流运行历史「查看实例」：切到发起它的会话并打开实例详情页。 */
  onOpenWorkflowRun?: (params: SavedWorkflowsOpenRunParams) => void;
  /** 产物 chip → `workflow-artifact` tab。 */
  onOpenWorkflowArtifact?: (params: SavedWorkflowsOpenArtifactParams) => void;
  /** 深链直接落到详情页；透传给 SavedWorkflowsSection，定位后由调用方清空。global 只需 name。 */
  openWorkflow?: SavedWorkflowsOpenTarget | null;
  onOpenWorkflowConsumed?: () => void;
  /** 打开某次运行关联的会话；管理页列出所有项目，必须携带 automation 所属 workspace。 */
  onOpenSession?: (params: {
    sessionId: string;
    workspacePath: string;
    workspaceIdentity?: string;
  }) => void;
  /** 遗留目标任务「打开详情」→ 跳 goals 主视图（GoalPanel 承载详情）。 */
  onOpenGoals?: () => void;
}

export const AUTOMATIONS_TOAST_ANCHOR_ID = "automations-main-toast-anchor";

function toast(message: string, options?: ToastOptions): number {
  return showToast(message, {
    ...options,
    anchorId: AUTOMATIONS_TOAST_ANCHOR_ID,
  });
}

function OffPeakCreateButton({
  greyReason,
  greyTooltip,
  onCreate,
}: {
  greyReason: OffPeakCreateBlockReason | null;
  greyTooltip?: string;
  onCreate: () => void;
}) {
  const { intl } = useZCodeIntl();
  // disabled 按钮 pointer-events-none，tooltip 必须挂在外层可指针元素上。
  const button = (
    <Button
      type="button"
      variant="default"
      size="default"
      data-testid={TID_OFFPEAK_CREATE_BUTTON}
      disabled={greyReason !== null}
      onClick={onCreate}
    >
      {intl.formatMessage({ id: "offPeak.createButton" })}
    </Button>
  );

  if (!greyTooltip) return button;
  return (
    <ControlHintTooltip
      title={greyTooltip}
      side="top"
      align="center"
      className={OFF_PEAK_CREATE_TOOLTIP_CLASSNAME}
    >
      <span className="inline-flex">{button}</span>
    </ControlHintTooltip>
  );
}

/** 创建表单的预填草稿(来自「More ideas」模板)。 */
export interface AutomationDraft {
  templateId?: string;
  title: string;
  cronExpr: string;
  prompt: string;
}

/** 主视图内部路由:列表 / 新建 / 编辑。 */
type AutomationsView =
  | { mode: "list" }
  | {
      mode: "create";
      draft: AutomationDraft | null;
      /** 会话右键菜单带来的目标：打开即预选该会话，不给调度再加默认值。 */
      target?: AutomationCreateTarget;
    }
  | { mode: "edit"; automation: ZCodeAutomation }
  | { mode: "offpeak-create"; draft?: OffPeakCreateDraft }
  | { mode: "offpeak-edit"; task: ZCodeOffPeakTask };

/** 主视图标签页：Scheduled 常驻，Idle-time 受灰度控制（D31）；不设 All 混排视图。 */
export type AutomationsTab = "scheduled" | "idle";

const SCHEDULED_ONLY_AUTOMATION_TABS: readonly AutomationsTab[] = ["scheduled"];
const SCHEDULED_AND_IDLE_AUTOMATION_TABS: readonly AutomationsTab[] = ["scheduled", "idle"];

export function resolveVisibleAutomationTabs({
  hasAnyTasks,
  offPeakVisible,
}: {
  hasAnyTasks: boolean;
  offPeakVisible: boolean;
}): readonly AutomationsTab[] {
  if (!hasAnyTasks) return [];
  return offPeakVisible ? SCHEDULED_AND_IDLE_AUTOMATION_TABS : SCHEDULED_ONLY_AUTOMATION_TABS;
}

export function resolveAutomationTabAfterOffPeakChange(
  tab: AutomationsTab,
  offPeakVisible: boolean,
): AutomationsTab {
  return tab === "idle" && !offPeakVisible ? "scheduled" : tab;
}

export function resolveAutomationTabNavigation({
  requestedTab,
  tabsReady,
  visibleTabs,
}: {
  requestedTab: AutomationsTab;
  tabsReady: boolean;
  visibleTabs: readonly AutomationsTab[];
}): { status: "pending" } | { status: "settled"; tab: AutomationsTab } {
  if (!tabsReady) return { status: "pending" };
  return {
    status: "settled",
    tab: visibleTabs.includes(requestedTab) ? requestedTab : "scheduled",
  };
}

export function resolveAutomationTemplateVisibility({
  hasAnyTasks,
  offPeakCreationEnabled,
  tab,
}: {
  hasAnyTasks: boolean;
  offPeakCreationEnabled: boolean;
  tab: AutomationsTab;
}): {
  showOffPeakTemplates: boolean;
  showScheduledTemplates: boolean;
} {
  // 移除 All tab 后空首页仍默认落在 Scheduled，导致闲时模板被 tab 条件误隐藏。
  // 无任务时恢复两类模板并列展示；有任务后继续由 Scheduled / Idle tab 分流。
  const showAllTemplates = !hasAnyTasks;
  return {
    showOffPeakTemplates: offPeakCreationEnabled && (showAllTemplates || tab === "idle"),
    showScheduledTemplates: showAllTemplates || tab === "scheduled",
  };
}

const STATUS_META: Record<
  AutomationStatusKind,
  { icon: ComponentType<SVGProps<SVGSVGElement>>; className: string }
> = {
  active: { icon: AutomationClockIcon, className: "text-success" },
  // 设计稿的暂停态是 stop-circle 描边图标，不能回退为圆圈内实心方块。
  paused: { icon: AutomationPausedIcon, className: "text-foreground-subtle" },
  completed: { icon: CircleCheck, className: "text-foreground-subtle" },
  failed: { icon: TriangleAlert, className: "text-destructive" },
};

function automationPromptSummary(prompt: string): string {
  const normalized = prompt.replace(/\s+/g, " ").trim();
  return normalized.length > 0 ? normalized : " ";
}

export function canRestartAutomation(
  automation: Pick<ZCodeAutomation, "lifecycleStatus">,
): boolean {
  return automation.lifecycleStatus === "failed";
}

export function canToggleAutomation(automation: Pick<ZCodeAutomation, "lifecycleStatus">): boolean {
  return automation.lifecycleStatus !== "completed" && automation.lifecycleStatus !== "failed";
}

export function getAutomationRunNowToastId(
  result: AutomationRunNowResult,
):
  | "automations.runNowQueued"
  | "automations.runNowAlreadyRunning"
  | "automations.runNowHostMismatch"
  | "automations.runNowEnvironmentOffline"
  | "automations.runNowFailed" {
  if (result === "queued") return "automations.runNowQueued";
  if (result === "duplicate") return "automations.runNowAlreadyRunning";
  if (result === "hostMismatch") return "automations.runNowHostMismatch";
  if (result === "environmentOffline") return "automations.runNowEnvironmentOffline";
  return "automations.runNowFailed";
}

export type AutomationActionError = AutomationActionKind;

/** 原始 Agent/RPC 错误留在 logger；界面只展示当前动作对应的可理解提示。 */
export function getAutomationActionErrorToastId(action: AutomationActionError): string {
  return resolveAutomationActionErrorToastId(action);
}

export function getAutomationCreateErrorToastId(error: unknown): string {
  return resolveAutomationActionErrorToastId("create", error);
}

export function resolveAutomationDetailTarget(
  automations: readonly ZCodeAutomation[],
  automationId?: string | null,
): ZCodeAutomation | null {
  const targetId = automationId?.trim();
  if (!targetId) return null;
  return automations.find((automation) => automation.automationId === targetId) ?? null;
}

export function resolveAutomationDetailNavigation(
  automations: readonly ZCodeAutomation[],
  automationId: string | null | undefined,
  listReady: boolean,
): { status: "pending" } | { status: "missing" } | { status: "found"; target: ZCodeAutomation } {
  if (!automationId?.trim() || !listReady) return { status: "pending" };
  const target = resolveAutomationDetailTarget(automations, automationId);
  return target ? { status: "found", target } : { status: "missing" };
}

/** D49：openAutomationId 里 `offpeak-` 前缀 id 的判别（生成点唯一：offPeakTaskService 的 offpeak-${uuid}）。 */
export function isOffPeakDetailNavigationId(automationId: string | null | undefined): boolean {
  return Boolean(automationId?.trim().startsWith("offpeak-"));
}

/** D49：闲时轮尾卡跳转的并行解析路径；与 cron 的 resolveAutomationDetailNavigation 对称。 */
export function resolveOffPeakDetailNavigation(
  tasks: readonly ZCodeOffPeakTask[],
  offPeakTaskId: string | null | undefined,
  listReady: boolean,
  listError: string | null = null,
):
  | { status: "pending" }
  | { status: "unavailable" }
  | { status: "missing" }
  | { status: "found"; target: ZCodeOffPeakTask } {
  const targetId = offPeakTaskId?.trim();
  if (!targetId || !listReady) return { status: "pending" };
  // review：store.refresh 吞错保留旧列表；列表不可信时不能做 found/missing 终审。
  if (listError) return { status: "unavailable" };
  const target = tasks.find((task) => task.offPeakTaskId === targetId) ?? null;
  return target ? { status: "found", target } : { status: "missing" };
}

interface AutomationActionsMenuProps {
  automation: ZCodeAutomation;
  busy: boolean;
  /** 行来源环境不可用时给出原因：按钮禁用并把原因放在 title 上，解释了为什么点不动。 */
  disabledReason?: string | null;
  canRestart: boolean;
  canToggle: boolean;
  onRunNow: (automation: ZCodeAutomation) => void;
  onEdit: (automation: ZCodeAutomation) => void;
  onToggle: (automation: ZCodeAutomation, enabled: boolean) => void;
  onRestart: (automation: ZCodeAutomation) => void;
  onDelete: (automation: ZCodeAutomation) => void;
}

function AutomationActionsMenu({
  automation,
  busy,
  disabledReason,
  canRestart,
  canToggle,
  onRunNow,
  onEdit,
  onToggle,
  onRestart,
  onDelete,
}: AutomationActionsMenuProps) {
  const { intl } = useZCodeIntl();
  const disabled = busy || Boolean(disabledReason);
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button
          type="button"
          className="flex size-6 items-center justify-center rounded-md opacity-100 transition-colors hover:bg-hover md:opacity-0 md:group-hover:opacity-100 data-[state=open]:bg-hover data-[state=open]:opacity-100"
          data-testid={TID_AUTOMATION_CARD_MENU}
          aria-label={intl.formatMessage({ id: "automations.moreActions" })}
          title={disabledReason ?? undefined}
          disabled={disabled}
          // 卡片可点进编辑;菜单点击不冒泡到卡片。
          onClick={(event) => event.stopPropagation()}
        >
          <AutomationMoreHorizontalIcon
            className="size-4 text-foreground-subtle"
            aria-hidden="true"
          />
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent
        align="end"
        sideOffset={4}
        className="w-[190px]"
        onClick={(event) => event.stopPropagation()}
      >
        {/* 立即运行：当前 RPC 期间用 busy 防重，返回后恢复入口；活动 run 由 host single-flight 判重。 */}
        <DropdownMenuItem
          className="gap-1"
          disabled={disabled}
          onSelect={() => void onRunNow(automation)}
        >
          <span className="flex size-5 items-center justify-center">
            <AutomationRunNowIcon className="size-4" aria-hidden="true" />
          </span>
          {intl.formatMessage({ id: "automations.runNow" })}
        </DropdownMenuItem>
        {canRestart ? (
          <DropdownMenuItem
            className="gap-1"
            disabled={disabled}
            onSelect={() => void onRestart(automation)}
          >
            <span className="flex size-5 items-center justify-center">
              <RotateCcw className="size-4" strokeWidth={1.33} aria-hidden="true" />
            </span>
            {intl.formatMessage({ id: "automations.restart" })}
          </DropdownMenuItem>
        ) : null}
        {/* 终态任务不展示 pause/resume：failed 可 Restart，completed 彻底收口只保留查看/删除。 */}
        {canToggle ? (
          <DropdownMenuItem
            data-testid={TID_AUTOMATION_ACTION_TOGGLE}
            className="gap-1"
            disabled={disabled}
            onSelect={() => void onToggle(automation, !automation.enabled)}
          >
            {automation.enabled ? (
              <span className="flex size-5 items-center justify-center">
                <AutomationPauseActionIcon className="size-4" aria-hidden="true" />
              </span>
            ) : (
              <span className="flex size-5 items-center justify-center">
                <AutomationContinueIcon className="size-4" aria-hidden="true" />
              </span>
            )}
            {intl.formatMessage({
              id: automation.enabled ? "automations.pause" : "automations.resume",
            })}
          </DropdownMenuItem>
        ) : null}
        <DropdownMenuItem
          className="gap-1"
          disabled={disabled}
          onSelect={() => void onEdit(automation)}
        >
          <span className="flex size-5 items-center justify-center">
            <AutomationEditActionIcon className="size-4" aria-hidden="true" />
          </span>
          {intl.formatMessage({ id: "automations.form.editTitle" })}
        </DropdownMenuItem>
        <DropdownMenuSeparator />
        <DropdownMenuItem
          data-testid={TID_AUTOMATION_ACTION_DELETE}
          className="gap-1 !text-destructive data-[highlighted]:!bg-menu-hover data-[highlighted]:!text-destructive focus:!text-destructive [&_svg]:!text-destructive"
          disabled={disabled}
          onSelect={() => void onDelete(automation)}
        >
          <AutomationTrashIcon />
          {intl.formatMessage({ id: "automations.delete" })}
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/** 状态筛选命中 0 条时的占位；复用闲时空态卡的描边样式，文案与「还没有任务」区分开。 */
function AutomationStatusFilterEmpty() {
  const { intl } = useZCodeIntl();
  return (
    <div className="rounded-[10px] border border-card-border px-3 py-3 text-ui-base text-foreground-subtle">
      {intl.formatMessage({ id: "automations.statusFilter.empty" })}
    </div>
  );
}

export function AutomationsSection({
  workspacePath,
  workspaceIdentity,
  onCreateViaChat,
  openAutomationId,
  openAutomationTab,
  onOpenAutomationConsumed,
  onNavigateToLaunchedRun,
  onOpenWorkflowRun,
  onOpenWorkflowArtifact,
  openWorkflow,
  onOpenWorkflowConsumed,
  onOpenSession,
  onOpenGoals,
}: AutomationsSectionProps) {
  const { intl, locale } = useZCodeIntl();
  const platform = usePlatform();
  const { clientScenesService, offPeakTaskService } = useServices();
  // 列表 = 本机库 ∪ 各在线远端库；每行的写通道按「行所在环境」路由（see 环境端点 hook）。
  // 这里显式传入当前 tab，只是让目录尚未收录的远端目标也能被识别为已知环境，
  // 不是「只看当前 tab」：环境清单的主来源仍是项目目录。
  const environments = useAutomationEnvironments({ workspacePath, workspaceIdentity });
  // keep-awake 与 provider 家庭域都是这台机器的偏好，始终读本机。
  const baseServices = useBaseWorkspaceServices();
  // goal 与 automation 相反，是执行期事实：跟随当前 tab 的目标环境。
  const goalAgentService = useWorkspaceServices(
    workspacePath,
    undefined,
    workspaceIdentity,
  ).zcodeAgentService;
  const confirmDialog = useConfirmDialog();
  const { openCodingPlanUpgrade } = useCodingPlanUpgradeDialog();
  const providerSettingsRead = useProviderSettingsView();
  const providerSettingsView =
    providerSettingsRead.state.status === "ready" ? providerSettingsRead.state.view : null;
  const { status: entryStatus, label: entryLabel, retry: retryEntry } = useCodingPlanEntryGate();
  // keep-awake 与 provider 家庭域都是这台机器的偏好，与 automation 同源（本机权威）。
  const { settings: sharedSettings, update: updateSharedSettings } = useSettings({
    services: baseServices,
  });
  useOffPeakEligibility(sharedSettings, providerSettingsView?.revision);

  const automations = useAutomationManagementStore((state) => state.automations);
  const originByAutomationId = useAutomationManagementStore((state) => state.originByAutomationId);
  const environmentStatus = useAutomationManagementStore((state) => state.environmentStatus);
  // 列表作用域：默认跟随当前 workspace（本机是遥控器，进哪个环境就看哪个环境的任务），
  // 顶部开关可切到「全部项目」保住全局总览。开关是列表视图偏好，只存组件本地状态，不落盘。
  const hasWorkspaceContext = hasAutomationWorkspaceContext({ workspacePath, workspaceIdentity });
  const [listScope, setListScope] = useState<AutomationListScope>(DEFAULT_AUTOMATION_LIST_SCOPE);
  // 无 workspace 上下文（未打开项目的全局设置页）没有「当前项目」可跟随：只看全部，且不渲染开关。
  const effectiveListScope: AutomationListScope = hasWorkspaceContext ? listScope : "all";
  // 「全部项目」视图混排了多个项目，卡片必须能看出各行属于哪个项目（本机与远端同一口径）。
  // 当前项目视图里所有行同属一个项目，不重复显示标签。
  const resolveProjectDisplay = useAutomationProjectDisplayResolver();
  const resolveLegacyGoalProjectDisplay = useLegacyGoalProjectDisplayResolver();
  const showProjectBadge = effectiveListScope === "all";
  // 环境 key → 端点；行来源与目标项目都按它解析展示名与可用性。
  const environmentByKey = useMemo(
    () => new Map(environments.map((environment) => [environment.key, environment])),
    [environments],
  );
  // 创建上限按库（来源）计数：合并后的总数不能用来卡某一个环境。
  const automationCountsByEnvironment = useMemo(
    () => countAutomationsByEnvironment(automations, originByAutomationId),
    [automations, originByAutomationId],
  );
  // 离线环境：端点已判定不可用，或最近一次读取把它标成失败。只给一行提示，不弹框、不伪造空列表。
  // 提示里点名到设备——只报数量的话，用户没法判断是哪个环境，也没法去处理它。
  // 作用域必须跟列表一致：站在本机项目里提示「别的设备未连接」会被读成当前项目掉线。
  const offlineEnvironments = useMemo(
    () =>
      resolveOfflineAutomationEnvironments(environments, environmentStatus, {
        scope: effectiveListScope,
        workspacePath,
        workspaceIdentity,
      }),
    [effectiveListScope, environmentStatus, environments, workspaceIdentity, workspacePath],
  );
  const offlineEnvironmentNames = useMemo(
    () => formatOfflineAutomationEnvironmentNames(offlineEnvironments, locale),
    [offlineEnvironments, locale],
  );
  const loading = useAutomationManagementStore((state) => state.loading);
  const operationId = useAutomationManagementStore((state) => state.operationId);
  const runsCache = useAutomationManagementStore((state) => state.runsCache);
  const initialize = useAutomationManagementStore((state) => state.initialize);
  const createAutomation = useAutomationManagementStore((state) => state.createAutomation);
  const updateAutomation = useAutomationManagementStore((state) => state.updateAutomation);
  const deleteAutomation = useAutomationManagementStore((state) => state.deleteAutomation);
  const setEnabled = useAutomationManagementStore((state) => state.setEnabled);
  const restartAutomation = useAutomationManagementStore((state) => state.restartAutomation);
  const runAutomationNow = useAutomationManagementStore((state) => state.runAutomationNow);
  const loadRuns = useAutomationManagementStore((state) => state.loadRuns);
  const deleteRun = useAutomationManagementStore((state) => state.deleteRun);
  const refresh = useAutomationManagementStore((state) => state.refresh);

  // 目标数据：统一面板需要把「目标形态」automation 与会话内遗留目标并置展示。
  // 初始化/刷新走 goalManagementStore（与 GoalsPanel 同一条数据源），只读投影 + 清除命令。
  const goals = useGoalManagementStore((state) => state.goals);
  const goalOperationId = useGoalManagementStore((state) => state.operationId);
  const initializeGoals = useGoalManagementStore((state) => state.initialize);
  const refreshGoals = useGoalManagementStore((state) => state.refresh);
  const clearGoal = useGoalManagementStore((state) => state.clearGoal);

  const automationTemplates = useAutomationTemplates(clientScenesService);
  const offPeakTasks = useOffPeakTaskStore((state) => state.tasks);
  const offPeakStoreLoading = useOffPeakTaskStore((state) => state.loading);
  const offPeakGrayConfig = useOffPeakTaskStore((state) => state.grayConfig);
  const offPeakCodingPlanSupport = useOffPeakTaskStore((state) => state.codingPlanSupport);
  const offPeakTakeNumberAvailability = useOffPeakTaskStore(
    (state) => state.takeNumberAvailability,
  );
  const offPeakTakeNumberAvailabilityStatus = useOffPeakTaskStore(
    (state) => state.takeNumberAvailabilityStatus,
  );
  const offPeakOperationId = useOffPeakTaskStore((state) => state.operationId);
  const offPeakRefresh = useOffPeakTaskStore((state) => state.refresh);
  const offPeakRefreshCodingPlanSupport = useOffPeakTaskStore(
    (state) => state.refreshCodingPlanSupport,
  );
  const offPeakRefreshTakeNumberAvailability = useOffPeakTaskStore(
    (state) => state.refreshTakeNumberAvailability,
  );
  const offPeakCreate = useOffPeakTaskStore((state) => state.createTask);
  const offPeakUpdate = useOffPeakTaskStore((state) => state.updateTask);
  const offPeakPause = useOffPeakTaskStore((state) => state.pauseTask);
  const offPeakContinue = useOffPeakTaskStore((state) => state.continueTask);
  const offPeakCancel = useOffPeakTaskStore((state) => state.cancelTask);
  const offPeakDelete = useOffPeakTaskStore((state) => state.deleteTask);
  const offPeakDeleteHistory = useOffPeakTaskStore((state) => state.deleteHistory);
  const consumePendingCreateDraft = useOffPeakTaskStore((state) => state.consumePendingCreateDraft);

  const [refreshing, setRefreshing] = useState(false);
  const [view, setView] = useState<AutomationsView>({ mode: "list" });
  // tab 与状态筛选同居一个状态：所有 setTab 调用都经 resolveAutomationTabState 归约，
  // tab 一变筛选即回到全部，切走再切回也不会恢复旧筛选。
  const [tabState, setTabState] = useState<AutomationTabState<AutomationsTab>>({
    tab: "scheduled",
    filter: DEFAULT_AUTOMATION_STATUS_FILTER,
  });
  const { tab, filter: statusFilter } = tabState;
  const setTab = useCallback(
    (next: AutomationsTab | ((current: AutomationsTab) => AutomationsTab)) =>
      setTabState((previous) =>
        resolveAutomationTabState(previous, typeof next === "function" ? next(previous.tab) : next),
      ),
    [],
  );
  const setStatusFilter = useCallback(
    (filter: AutomationStatusFilter) => setTabState((previous) => ({ ...previous, filter })),
    [],
  );
  // 形态筛选（定时/目标/模板）独立于状态筛选：两者叠加生效，互相切换不重建对方。
  const [shapeFilter, setShapeFilter] = useState<AutomationShapeFilter>("all");
  // 动态工作流灰度：未命中就没有「工作流」标签，
  // 页面退回单一的「自动化」。快照未就绪时 enabled 为 false，宁可标题晚半拍长出切换，也不先闪
  // 一个标签再收起——中枢很少是用户进 app 后第一眼看的东西。
  const { enabled: dynamicWorkflowEnabled } = useDynamicWorkflowAvailability();
  // 顶级标签「自动化 / 工作流」：页标题即切换。中枢已是跨项目视图，记忆不再按项目分桶，用 app 级单 key。
  const [storedPageTab, setPageTabState] = useState<AutomationsPageTab>(() =>
    readAutomationsPageTab(),
  );
  // 灰度关时忽略 sessionStorage 里记住的「工作流」：只收窄读出来的值，记忆本身不清，
  // 灰度再开时用户仍然回到上次那一页。中枢只在 `pageTab === "workflow"` 分支挂载，
  // 收窄 pageTab 等于 SavedWorkflowsSection 永不挂载，不会有一帧的误挂载去发查询。
  const pageTab: AutomationsPageTab = dynamicWorkflowEnabled ? storedPageTab : "automation";
  const setPageTab = useCallback((next: AutomationsPageTab) => {
    setPageTabState(next);
    writeAutomationsPageTab(next);
  }, []);
  const activeWorkspaceTab = useTabStore((state) => {
    const activeTab = state.tabs.find((candidate) => candidate.id === state.activeTabId);
    return activeTab && isWorkspaceTab(activeTab) ? activeTab : undefined;
  });
  const currentWorkspaceIsRemote = isRemoteAutomationWorkspace(activeWorkspaceTab);
  // 灰度中途翻转：只藏创建入口；有非终态存量仍展示并跑到终态。
  const offPeakGrayEnabled = offPeakGrayConfig?.enabled === true;
  const offPeakCreationEnabled = offPeakGrayEnabled && !currentWorkspaceIsRemote;
  // 扫描全部 provider 会把未选中的 Coding Plan 当成当前执行凭证。
  // mock 演示字段仍可覆盖；真实路径只接受与当前 family/selectedKey 一致的脱敏 resolver 快照。
  const offPeakNoPlan =
    offPeakGrayConfig?.codingPlanActive === false ||
    (offPeakGrayConfig?.codingPlanActive === undefined &&
      !offPeakStoreLoading &&
      !isCurrentOffPeakCodingPlanSupported(offPeakCodingPlanSupport, sharedSettings));
  const offPeakVisible =
    !currentWorkspaceIsRemote && (offPeakGrayEnabled || offPeakTasks.length > 0);
  // 全量行在前端按身份 key 过滤：数据源与写入通道都不变，远端行按 workspaceIdentity 对齐当前 tab。
  const scopedAutomations = useMemo(
    () =>
      filterAutomationsByWorkspaceScope(automations, {
        scope: effectiveListScope,
        workspacePath,
        workspaceIdentity,
      }),
    [automations, effectiveListScope, workspacePath, workspaceIdentity],
  );
  const hasAnyTasks = scopedAutomations.length > 0 || offPeakTasks.length > 0;
  // 当前环境 key：行来源徽标只在「它比当前 tab 更有信息量」时出现（见卡片头部注释）。
  const currentEnvironmentKey = useMemo(
    () => resolveAutomationEnvironmentKey({ workspacePath, workspaceIdentity }),
    [workspacePath, workspaceIdentity],
  );
  const visibleTabs = resolveVisibleAutomationTabs({
    hasAnyTasks,
    offPeakVisible,
  });
  const hasVisibleTaskCards =
    tab === "scheduled" ? scopedAutomations.length > 0 : offPeakTasks.length > 0;
  // 状态筛选与形态筛选独立叠加：先按生命周期状态归组，再按定时/目标/模板形态归组。
  const visibleAutomations = applyAutomationShapeFilter(
    filterAutomationsByStatus(scopedAutomations, statusFilter),
    shapeFilter,
  );
  // 空态三分：有行→列表；当前项目为空但库里还有其它项目→提示可切到全部项目；
  // 全部项目也为空→现有空态卡。避免过滤后列表凭空消失看起来像数据丢了。
  const taskListState = resolveAutomationScopeEmptyState({
    scope: effectiveListScope,
    hasWorkspaceContext,
    totalCount: automations.length,
    scopedCount: scopedAutomations.length,
  });
  // 目标关联：目标形态 automation 通过 targetTaskId 引用承载会话，这里建立 sessionId 索引。
  const goalBySessionId = useMemo(
    () => new Map(goals.map((entry) => [entry.sessionId, entry])),
    [goals],
  );
  const goalShapeAutomations = useMemo(
    () => scopedAutomations.filter((automation) => isGoalShapeAutomation(automation)),
    [scopedAutomations],
  );
  // 被引用判定必须基于全量行：别的项目/环境里被目标形态 automation 引用的目标，
  // 在当前视图的 scopedAutomations 里不存在，若用它判定会把这些活跃目标误列为遗留目标。
  const referencedGoalSessionIds = useMemo(
    () => resolveReferencedGoalSessionIds(automations),
    [automations],
  );
  // 遗留目标 = 未被任何目标形态 automation 引用的 session_target。
  // 与目标数据源同为跨项目全量，展示时按列表 scope 过滤，和定时任务卡保持同一口径。
  const legacyGoalsInScope = useMemo(
    () =>
      filterAutomationsByWorkspaceScope(goals, {
        scope: effectiveListScope,
        workspacePath,
        workspaceIdentity,
      }),
    [goals, effectiveListScope, workspacePath, workspaceIdentity],
  );
  const legacyGoals = useMemo(
    () => legacyGoalsInScope.filter((entry) => !referencedGoalSessionIds.has(entry.sessionId)),
    [legacyGoalsInScope, referencedGoalSessionIds],
  );
  const visibleGoalShapeAutomations =
    shapeFilter === "all" || shapeFilter === "goal"
      ? goalShapeAutomations.length
      : applyAutomationShapeFilter(goalShapeAutomations, shapeFilter).length;
  const showLegacyGoalsSection =
    hasWorkspaceContext &&
    tab === "scheduled" &&
    (shapeFilter === "all" || shapeFilter === "goal") &&
    legacyGoals.length > 0;
  const showNoGoalDataHint =
    tab === "scheduled" &&
    shapeFilter === "goal" &&
    visibleGoalShapeAutomations === 0 &&
    legacyGoals.length === 0;
  const visibleOffPeakTasks = filterOffPeakTasksByStatus(offPeakTasks, statusFilter);
  const templateVisibility = resolveAutomationTemplateVisibility({
    hasAnyTasks,
    offPeakCreationEnabled,
    tab,
  });
  // 模板卡点击进入创建整页，需要一个目标项目：无 workspace 上下文的全局总览收起模板区。
  const showOffPeakTemplates = templateVisibility.showOffPeakTemplates && hasWorkspaceContext;
  const showScheduledTemplates = templateVisibility.showScheduledTemplates && hasWorkspaceContext;
  const hasVisibleTemplates = showOffPeakTemplates || showScheduledTemplates;
  const showTaskTemplateSeparator = hasVisibleTaskCards && hasVisibleTemplates;
  const [loadedWorkspaceKey, setLoadedWorkspaceKey] = useState<string | null>(null);
  // 相对时间基准;刷新列表时更新,避免频繁 setInterval。
  const [now, setNow] = useState(() => Date.now());

  // 创建准入 fail-closed。只有服务端成功返回 canTakeNumber=true 才放行；资格不符、
  // loading/idle/error 与额度 false 都禁入，避免依赖异常被吞掉后直到真实创建才报错。
  const offPeakCreateGrey = useMemo(() => {
    const reason = resolveOffPeakCreateBlockReason({
      availabilityStatus: offPeakTakeNumberAvailabilityStatus,
      canTakeNumber: offPeakTakeNumberAvailability?.canTakeNumber,
      grayEnabled: offPeakGrayEnabled,
      noPlan: offPeakNoPlan,
    });
    const tooltip =
      reason === "plan"
        ? intl.formatMessage({ id: "offPeak.create.codingPlanOnly" })
        : reason === "unavailable"
          ? intl.formatMessage({ id: "offPeak.create.availabilityUnavailable" })
          : reason === "quota" && offPeakTakeNumberAvailability?.nextTakeAt !== undefined
            ? intl.formatMessage(
                { id: "offPeak.create.limitReachedAt" },
                {
                  time: formatOffPeakRemainingWait(
                    offPeakTakeNumberAvailability.nextTakeAt,
                    now,
                    intl,
                  ),
                },
              )
            : undefined;
    return { reason, tooltip };
  }, [
    intl,
    now,
    offPeakGrayEnabled,
    offPeakNoPlan,
    offPeakTakeNumberAvailability,
    offPeakTakeNumberAvailabilityStatus,
  ]);

  // 列表按项目加载(主视图由 WorkspaceShellLayout 传入当前 workspace)。
  // 数据源是全量 listAllAutomations()，所以无 workspace 上下文（全局设置页）也要加载：
  // 用空作用域键初始化，项目过滤在前端按身份 key 完成（见 scopedAutomations）。
  const listScopeWorkspacePath = workspacePath?.trim() ?? "";
  useEffect(() => {
    const workspaceKey = resolveCurrentWorkspaceKey({ workspacePath, workspaceIdentity });
    let disposed = false;
    setLoadedWorkspaceKey(null);
    setNow(Date.now());
    void initialize({
      workspacePath: listScopeWorkspacePath,
      workspaceIdentity,
      environments,
    }).then(() => {
      if (!disposed) setLoadedWorkspaceKey(workspaceKey);
    });
    return () => {
      disposed = true;
    };
  }, [listScopeWorkspacePath, workspaceIdentity, environments, initialize]);

  // 会话右键菜单「为此对话创建定时任务」：订阅待消费目标而不是只读挂载时快照，
  // 因为用户可能已经停在自动化页，导航动作不会让本组件重新挂载。
  const pendingCreateTarget = useAutomationManagementStore((state) => state.pendingCreateTarget);
  const consumePendingCreateTarget = useAutomationManagementStore(
    (state) => state.consumePendingCreateTarget,
  );
  useEffect(() => {
    if (!pendingCreateTarget) return;
    consumePendingCreateTarget();
    // 目标会话可能属于另一个项目：切到「全部项目」视图，创建/保存后能看到这条新任务，
    // 而不是在当前项目列表里「什么都没发生」。
    if (hasWorkspaceContext) {
      const targetWorkspaceKey = resolveCurrentWorkspaceKey({
        workspacePath: pendingCreateTarget.workspacePath,
        workspaceIdentity: pendingCreateTarget.workspaceIdentity,
      });
      if (targetWorkspaceKey !== resolveCurrentWorkspaceKey({ workspacePath, workspaceIdentity })) {
        setListScope("all");
      }
    }
    setTab("scheduled");
    setPageTab("automation");
    // 调度仍从空白开始（scheduleRemoved 保持 true）；预选「目标会话」，并把会话标题
    // 带进创建页做默认标题（target.title，无标题时为空，创建页回落未命名默认值）。
    setView({ mode: "create", draft: null, target: pendingCreateTarget });
  }, [
    consumePendingCreateTarget,
    hasWorkspaceContext,
    pendingCreateTarget,
    setPageTab,
    setTab,
    workspaceIdentity,
    workspacePath,
  ]);

  // 目标列表与 automation 列表共用 workspace 生命周期：切换/进入时初始化一次，
  // 刷新跟随列表手动刷新；与 GoalsPanel 一样只读投影，不做乐观更新。
  useEffect(() => {
    if (!workspacePath) return;
    void initializeGoals({
      workspacePath,
      workspaceIdentity,
      // goal 跟随目标环境：当前 tab 是远端就是远端 host。
      agentService: goalAgentService,
    });
  }, [workspacePath, workspaceIdentity, initializeGoals, goalAgentService]);

  useEffect(() => {
    const nextTab = resolveAutomationTabAfterOffPeakChange(tab, offPeakVisible);
    if (nextTab === tab) return;
    // 后台关闭闲时灰度后，Idle tab 会被隐藏；旧状态若继续停在 idle，
    // 定时任务列表也会被 tab === "idle" 一并隐藏。回到 Scheduled，确保定时任务始终可访问。
    setTab(nextTab);
  }, [offPeakVisible, tab]);

  useEffect(() => {
    if (!openAutomationTab) return;
    // 灰度关：请求的「工作流」标签不存在，
    // 落到「自动化」并把深链消费掉——不消费会让请求一直挂着，反复把页面拉回来。
    if (openAutomationTab === "workflow" && !dynamicWorkflowEnabled) {
      setPageTab("automation");
      onOpenAutomationConsumed?.();
      return;
    }
    if (openAutomationTab === "workflow") {
      setPageTab("workflow");
      onOpenAutomationConsumed?.();
      return;
    }
    // 闲时详情导航由下方 offpeak 分支统一 setTab("idle") + 消费；这里若先按
    // 当前（可能尚未加载的）可见 tab 回退到 scheduled 并消费，会把 pending 的详情导航一并清掉。
    if (isOffPeakDetailNavigationId(openAutomationId)) return;
    const currentWorkspaceKey = workspacePath
      ? resolveWorkspaceKey({ workspacePath, workspaceIdentity })
      : null;
    const result = resolveAutomationTabNavigation({
      requestedTab: openAutomationTab,
      tabsReady:
        currentWorkspaceKey !== null &&
        loadedWorkspaceKey === currentWorkspaceKey &&
        !offPeakStoreLoading,
      visibleTabs,
    });
    if (result.status === "pending") return;
    setPageTab("automation");
    if (result.tab !== tab) setTab(result.tab);
    onOpenAutomationConsumed?.();
  }, [
    dynamicWorkflowEnabled,
    loadedWorkspaceKey,
    offPeakStoreLoading,
    onOpenAutomationConsumed,
    openAutomationId,
    openAutomationTab,
    setPageTab,
    tab,
    visibleTabs,
    workspaceIdentity,
    workspacePath,
  ]);

  // 服务端给出准确恢复时间；到点后重查。刷新期间及失败后继续禁入，直到成功返回 true。
  useEffect(() => {
    const nextTakeAt = offPeakTakeNumberAvailability?.nextTakeAt;
    if (offPeakTakeNumberAvailability?.canTakeNumber !== false || nextTakeAt === undefined) return;
    const delay = Math.max(0, nextTakeAt - Date.now()) + 100;
    const timer = setTimeout(() => {
      setNow(Date.now());
      void offPeakRefreshTakeNumberAvailability(offPeakTaskService);
    }, delay);
    return () => clearTimeout(timer);
  }, [offPeakRefreshTakeNumberAvailability, offPeakTaskService, offPeakTakeNumberAvailability]);

  // 额度 Tooltip 曾改成不会递减的绝对日期；按远端实现推进分钟边界，保持剩余时长准确。
  useEffect(() => {
    const nextTakeAt = offPeakTakeNumberAvailability?.nextTakeAt;
    if (offPeakTakeNumberAvailability?.canTakeNumber !== false || nextTakeAt === undefined) return;
    const remainingMs = nextTakeAt - Date.now();
    if (remainingMs <= 0) return;
    const minuteMs = 60_000;
    const remainderMs = remainingMs % minuteMs;
    const delay = (remainderMs === 0 ? minuteMs : remainderMs) + 50;
    const timer = setTimeout(() => setNow(Date.now()), delay);
    return () => clearTimeout(timer);
  }, [now, offPeakTakeNumberAvailability]);

  // 位次/状态轮询刷新（host offPeakTaskSync 写库，renderer 每 10s 读快照；无任务不轮）。
  useEffect(() => {
    if (view.mode !== "list" || offPeakTasks.length === 0) return;
    const timer = setInterval(() => {
      void offPeakRefresh(offPeakTaskService);
    }, 10_000);
    return () => clearInterval(timer);
  }, [view.mode, offPeakTasks.length, offPeakRefresh, offPeakTaskService]);

  const handleRefresh = useCallback(async () => {
    setRefreshing(true);
    try {
      await Promise.all([
        refresh(),
        refreshGoals(goalAgentService),
        offPeakRefresh(offPeakTaskService),
        ...(offPeakGrayEnabled ? [offPeakRefreshCodingPlanSupport(offPeakTaskService)] : []),
      ]);
      setNow(Date.now());
    } finally {
      setRefreshing(false);
    }
  }, [
    offPeakGrayEnabled,
    offPeakRefresh,
    offPeakRefreshCodingPlanSupport,
    offPeakTaskService,
    refresh,
    refreshGoals,
    goalAgentService,
  ]);

  // New task 页模板卡跳转过来：消费预填草稿 → 切 idle tab + 打开创建表单预填。
  useEffect(() => {
    const draft = consumePendingCreateDraft();
    if (!draft) return;
    if (currentWorkspaceIsRemote) return;
    setTab("idle");
    setView({ mode: "offpeak-create", draft });
  }, [consumePendingCreateDraft, currentWorkspaceIsRemote]);

  useEffect(() => {
    if (!currentWorkspaceIsRemote) return;
    setTab((current) => (current === "idle" ? "scheduled" : current));
    setView((current) =>
      current.mode === "offpeak-create" || current.mode === "offpeak-edit"
        ? { mode: "list" }
        : current,
    );
  }, [currentWorkspaceIsRemote]);

  const handleOpenCodingPlanUpgrade = useCallback(() => {
    const providerId =
      sharedSettings?.providerFamilyDomain === "bigmodel"
        ? BUILTIN_MODEL_PROVIDER_IDS.bigmodelIndividualCodingPlan
        : BUILTIN_MODEL_PROVIDER_IDS.zaiIndividualCodingPlan;
    const eventText = intl.formatMessage({
      id: "settings.modelProvider.codingPlan.upgrade",
    });
    // 埋点缺失原因：Automations 的闲时入口此前绕过了购买漏斗 context，只打开弹窗。
    // 这里在用户点击时冻结入口套餐状态，后续 OAuth 只刷新鉴权，不重建 funnel。
    openCodingPlanUpgrade({
      providerId,
      initialAudience: "personal",
      funnelContext: createIdleTimeCodingPlanFunnelContext({
        providerId,
        eventText,
        entryPlanState: resolveCodingPlanEntryPlanStateFromProviderSettings(providerSettingsView),
      }),
    });
  }, [intl, openCodingPlanUpgrade, providerSettingsView, sharedSettings?.providerFamilyDomain]);

  const showCodingPlanRequiredToast = useCallback(() => {
    toast(entryLabel ?? intl.formatMessage({ id: "offPeak.create.codingPlanToast" }), {
      durationMs: 8000,
      position: "top-center",
      variant: "info",
      actionLabel:
        entryStatus === "loading"
          ? undefined
          : (entryLabel ??
            intl.formatMessage({
              id: "settings.modelProvider.codingPlan.upgrade",
            })),
      onAction: entryStatus === "error" ? retryEntry : handleOpenCodingPlanUpgrade,
      dismissible: true,
      dismissLabel: intl.formatMessage({ id: "common.close" }),
    });
  }, [handleOpenCodingPlanUpgrade, intl, entryStatus, entryLabel, retryEntry]);

  // 会话内 OffPeakCreate 由 agent 直接落库，不经过 UI store；store 的 loading 初值也
  // 是 false（"未加载"与"已加载"不可分）。因此每次 offpeak 导航都强制刷新列表，并以
  // 「本次导航 id 的刷新已完成」作为唯一就绪信号，避免拿陈旧/空列表误判 targetNotFound。
  const [offPeakNavRefreshed, setOffPeakNavRefreshed] = useState<{
    id: string | null;
    error: string | null;
  }>({ id: null, error: null });
  useEffect(() => {
    if (!isOffPeakDetailNavigationId(openAutomationId)) return;
    let disposed = false;
    void offPeakRefresh(offPeakTaskService).finally(() => {
      if (disposed) return;
      // review：refresh 不 reject，失败只写 store.error；把它随就绪信号一起带出。
      setOffPeakNavRefreshed({
        id: openAutomationId ?? null,
        error: useOffPeakTaskStore.getState().error ?? null,
      });
    });
    return () => {
      disposed = true;
    };
  }, [openAutomationId, offPeakRefresh, offPeakTaskService]);

  useEffect(() => {
    // 闲时轮尾卡携带 offpeak- 前缀 id，从并行路径解析进 offpeak-edit 视图；
    // 不能落进 cron 解析（必然 missing 并误报 targetNotFound）。
    if (isOffPeakDetailNavigationId(openAutomationId)) {
      const result = resolveOffPeakDetailNavigation(
        offPeakTasks,
        openAutomationId,
        offPeakNavRefreshed.id === openAutomationId,
        offPeakNavRefreshed.error,
      );
      if (result.status === "pending") return;
      if (result.status === "found") {
        setTab("idle");
        setView({ mode: "offpeak-edit", task: result.target });
      } else if (result.status === "unavailable") {
        // 列表刷新失败：落到闲时 tab 并提示加载失败，不误报"任务不存在"。
        setTab("idle");
        toast(intl.formatMessage({ id: "offPeak.nav.listUnavailable" }));
      } else {
        toast(intl.formatMessage({ id: "automations.error.targetNotFound" }));
      }
      onOpenAutomationConsumed?.();
      return;
    }
    const currentWorkspaceKey = workspacePath
      ? resolveWorkspaceKey({ workspacePath, workspaceIdentity })
      : null;
    const result = resolveAutomationDetailNavigation(
      automations,
      openAutomationId,
      currentWorkspaceKey !== null && loadedWorkspaceKey === currentWorkspaceKey,
    );
    if (result.status === "pending") return;
    if (result.status === "found") {
      setView({ mode: "edit", automation: result.target });
    } else {
      // 目标任务可能已删除；失效的一次性导航必须提示并消费，不能影响后续进入页面。
      toast(intl.formatMessage({ id: "automations.error.targetNotFound" }));
    }
    onOpenAutomationConsumed?.();
  }, [
    automations,
    intl,
    loadedWorkspaceKey,
    offPeakNavRefreshed,
    offPeakTasks,
    onOpenAutomationConsumed,
    openAutomationId,
    workspaceIdentity,
    workspacePath,
  ]);

  const handleCreateManually = useCallback(() => {
    // 创建上限按库校验：欢迎页还不知道目标环境，交给表单按选中项目所属环境判断并禁用提交。
    setView({ mode: "create", draft: null });
  }, []);

  // 「Create via chat」:交给 parent 切到会话视图;未提供则回退到手动创建整页。
  const handleCreateViaChat = useCallback(() => {
    if (currentWorkspaceIsRemote) {
      // 远端当前会话可以是数据目标，但「通过对话创建」会把当前会话隐式当成目标；
      // 收敛到带项目选择器的表单，让用户显式选本机或已登记的远端项目。
      setView({ mode: "create", draft: null });
      return;
    }
    if (onCreateViaChat) {
      onCreateViaChat(intl.formatMessage({ id: "automations.createViaChat.prompt" }));
    } else setView({ mode: "create", draft: null });
  }, [currentWorkspaceIsRemote, intl, onCreateViaChat]);

  const handleUseTemplate = useCallback(
    (template: ScheduledAutomationTemplate) => {
      const draft = materializeScheduledTemplateDraft(template, locale);
      setView({
        mode: "create",
        draft,
      });
    },
    [locale],
  );

  // 创建/编辑整页提交:创建可指定目标项目;编辑锁定原项目。
  const handleEditSubmit = useCallback(
    async ({
      input,
      workspacePath: targetPath,
      workspaceIdentity: targetIdentity,
    }: AutomationEditSubmit) => {
      if (view.mode === "edit") {
        const previousLifecycleStatus = view.automation.lifecycleStatus;
        // 写通道由 store 按「行的来源环境」选择；这里只提交变更，不绑定某条固定通道。
        const ok = await updateAutomation(view.automation.automationId, input);
        if (!ok) {
          toast(
            intl.formatMessage({
              id: resolveAutomationActionErrorToastId(
                "update",
                useAutomationManagementStore.getState().error,
              ),
            }),
          );
        } else {
          // 保存后服务端可能因「结束时间早于首次运行」直接把任务置为 completed；
          // 以列表刷新后的生命周期为唯一事实，只提示一次，不自动改动用户设置。
          if (previousLifecycleStatus !== "completed") {
            const updated = useAutomationManagementStore
              .getState()
              .automations.find((item) => item.automationId === view.automation.automationId);
            if (
              updated?.lifecycleStatus === "completed" &&
              updated.cronExpr.trim() &&
              updated.endAt !== undefined
            ) {
              toast(intl.formatMessage({ id: "automations.warning.completedOnSave" }), {
                variant: "warning",
                position: "bottom-center",
              });
            }
          }
          setNow(Date.now());
        }
        return ok;
      }
      // 目标环境由「选中项目所属环境」决定（表单已给出 path + identity），不看当前 tab。
      const created = await createAutomation(
        {
          ...(input as Parameters<typeof createAutomation>[0]),
          workspacePath: targetPath,
          workspaceIdentity: targetIdentity,
        },
        resolveAutomationEnvironmentKey({
          workspacePath: targetPath,
          workspaceIdentity: targetIdentity,
        }),
      );
      void reportAutomationCreateResult(platform, {
        automationId: created?.automationId,
        cronExpr: input.cronExpr ?? "",
        templateId: view.mode === "create" ? view.draft?.templateId : undefined,
        error: useAutomationManagementStore.getState().error,
        modelFields: resolveAutomationSelectionTelemetry(
          input.modelSelection,
          providerSettingsView,
        ),
      });
      if (!created) {
        const createError = useAutomationManagementStore.getState().error;
        toast(
          intl.formatMessage(
            { id: resolveAutomationActionErrorToastId("create", createError) },
            { limit: String(AUTOMATION_CREATE_LIMIT) },
          ),
        );
        return false;
      }
      // 创建即 completed：结束时间早于首次运行，任务已落库但不会再触发。
      if (created.lifecycleStatus === "completed" && (input.cronExpr ?? "").trim()) {
        toast(intl.formatMessage({ id: "automations.warning.completedOnSave" }), {
          variant: "warning",
          position: "bottom-center",
        });
      }
      setNow(Date.now());
      return true;
    },
    [createAutomation, intl, platform, providerSettingsView, updateAutomation, view],
  );

  const handleToggle = useCallback(
    async (automation: ZCodeAutomation, enabled: boolean) => {
      await setEnabled(automation.automationId, enabled);
      const message = useAutomationManagementStore.getState().error;
      if (message) toast(intl.formatMessage({ id: getAutomationActionErrorToastId("toggle") }));
      else {
        // 编辑页 view 持有进入页面时的 automation 对象；列表刷新不会自动替换
        // 这个局部对象，导致菜单点击 Pause/Resume 后文案仍停在旧状态。
        setView((prev) =>
          prev.mode === "edit" && prev.automation.automationId === automation.automationId
            ? {
                mode: "edit",
                automation: {
                  ...prev.automation,
                  enabled,
                  lifecycleStatus: enabled ? "active" : "paused",
                },
              }
            : prev,
        );
        setNow(Date.now());
      }
    },
    [intl, setEnabled],
  );

  const handleRestart = useCallback(
    async (automation: ZCodeAutomation) => {
      await restartAutomation(automation.automationId);
      const message = useAutomationManagementStore.getState().error;
      if (message)
        toast(
          intl.formatMessage({
            id: getAutomationActionErrorToastId("restart"),
          }),
        );
      else setNow(Date.now());
    },
    [intl, restartAutomation],
  );

  const handleRunNow = useCallback(
    async (automation: ZCodeAutomation, source: "list" | "editor" = "list") => {
      logger.debug("[automations] 立即运行交互开始", {
        automationId: automation.automationId,
        source,
      });
      void reportAutomationActionClick(platform, {
        action: "run_now",
        source,
        automation,
        providerSettingsView,
      });
      const result = await runAutomationNow(automation.automationId);
      logger.debug("[automations] 立即运行交互结束", {
        automationId: automation.automationId,
        source,
        result,
      });
      if (result === "queued") {
        await loadRuns(automation.automationId, true);
        const latestSessionId = useAutomationManagementStore
          .getState()
          .runsCache[automation.automationId]?.runs?.find(
            (run) => run.trigger === "manual" && Boolean(run.sessionId),
          )?.sessionId;
        toast(
          intl.formatMessage({ id: "scheduledPreview.toast.running" }, { title: automation.title }),
          {
            durationMs: 4000,
            position: "top-center",
            variant: "info",
            ...(latestSessionId && onOpenSession
              ? {
                  actionLabel: intl.formatMessage({
                    id: "scheduledPreview.toast.view",
                  }),
                  onAction: () =>
                    onOpenSession({
                      sessionId: latestSessionId,
                      workspacePath: automation.workspacePath,
                      workspaceIdentity: automation.workspaceIdentity,
                    }),
                }
              : {}),
            dismissible: true,
            dismissLabel: intl.formatMessage({ id: "common.close" }),
          },
        );
        setNow(Date.now());
      } else if (result === "effectiveLater") {
        // 立即运行命中尚未生效的 Start Plan（spec D5）：后端错误自带「[错误码] 该套餐将于
        // X 生效…」可读文案，剥掉错误码前缀直接展示；不改调度状态，无需刷新列表。
        const readable = useAutomationManagementStore
          .getState()
          .error?.replace(/^\[[A-Z_]+\]\s*/, "")
          .trim();
        toast(readable || intl.formatMessage({ id: "automations.runNowFailed" }), {
          position: "top-center",
          variant: "info",
        });
      } else {
        // duplicate：连续点击或上一条 manual run 仍在执行时，store/host 会返回 duplicate，
        // 这里必须给出可见反馈，否则用户会以为按钮没响应。
        // environmentOffline / hostMismatch / failed：失败原因不同，提示文案按结果分开。
        toast(intl.formatMessage({ id: getAutomationRunNowToastId(result) }));
      }
    },
    [intl, loadRuns, onOpenSession, platform, providerSettingsView, runAutomationNow],
  );

  const handleDelete = useCallback(
    async (automation: ZCodeAutomation, source: "list" | "editor" = "list") => {
      const confirmed = await confirmDialog({
        presentation: "automation-confirmation",
        title: intl.formatMessage({ id: "automations.delete.title" }),
        description: intl.formatMessage(
          { id: "automations.delete.description" },
          { title: automation.title },
        ),
        confirmLabel: intl.formatMessage({ id: "common.delete" }),
        confirmVariant: "destructive",
        // 共享确认弹窗默认在按钮右侧渲染 esc / ⏎，在删除场景会被视为额外图标。
        // 定时任务删除按钮只保留动作文字，且不改变其他确认弹窗的键盘提示策略。
        showKeyboardHints: false,
      });
      if (!confirmed) return;
      void reportAutomationActionClick(platform, {
        action: "delete",
        source,
        automation,
        providerSettingsView,
      });
      await deleteAutomation(automation.automationId);
      const message = useAutomationManagementStore.getState().error;
      if (message) toast(intl.formatMessage({ id: getAutomationActionErrorToastId("delete") }));
      // 若在编辑该任务的整页,删除后回列表。
      setView((prev) =>
        prev.mode === "edit" && prev.automation.automationId === automation.automationId
          ? { mode: "list" }
          : prev,
      );
    },
    [confirmDialog, deleteAutomation, intl, platform, providerSettingsView],
  );

  const handleOffPeakOpenSession = useCallback(
    (task: ZCodeOffPeakTask) => {
      if (!task.sessionId || !onOpenSession) return;
      onOpenSession({
        sessionId: task.sessionId,
        workspacePath: task.workspacePath,
        ...(task.workspaceIdentity ? { workspaceIdentity: task.workspaceIdentity } : {}),
      });
    },
    [onOpenSession],
  );

  // 遗留目标「打开会话」复用统一面板的会话导航通道（与 offpeak 行同一入口）。
  const handleOpenLegacyGoalSession = useCallback(
    (entry: ZCodeSessionGoalListEntry) => {
      if (!onOpenSession) return;
      onOpenSession({
        sessionId: entry.sessionId,
        workspacePath: entry.workspacePath,
        ...(entry.workspaceIdentity ? { workspaceIdentity: entry.workspaceIdentity } : {}),
      });
    },
    [onOpenSession],
  );

  // 遗留目标「清除」与 GoalsPanel 同口径：确认后清 session_target，不清会话内容。
  const handleClearLegacyGoal = useCallback(
    async (entry: ZCodeSessionGoalListEntry) => {
      const confirmed = await confirmDialog({
        title: intl.formatMessage({ id: "goals.clearConfirm.title" }),
        description: intl.formatMessage(
          { id: "goals.clearConfirm.description" },
          { title: goalTitle(entry.goal) },
        ),
        confirmLabel: intl.formatMessage({ id: "goals.clearConfirm.confirm" }),
        confirmVariant: "destructive",
        showKeyboardHints: false,
      });
      if (!confirmed) return;
      const ok = await clearGoal(entry.sessionId, goalAgentService);
      if (!ok) toast(intl.formatMessage({ id: "goals.error.save" }));
    },
    [clearGoal, confirmDialog, goalAgentService],
  );

  const handleOffPeakOpen = useCallback((task: ZCodeOffPeakTask) => {
    // 有 session 的卡片主点击不能直接跳会话：会使 Settings/History
    // 无法稳定到达。卡片主路径始终进入任务详情，会话只保留为显式次级动作。
    setView({ mode: "offpeak-edit", task });
  }, []);

  const handleOffPeakCancel = useCallback(
    async (task: ZCodeOffPeakTask) => {
      const confirmed = await confirmDialog({
        title: intl.formatMessage({ id: "offPeak.cancel.title" }),
        description: intl.formatMessage(
          { id: "offPeak.cancel.description" },
          { title: task.title || task.prompt },
        ),
        confirmLabel: intl.formatMessage({ id: "offPeak.action.cancel" }),
      });
      if (!confirmed) return;
      await offPeakCancel(task.offPeakTaskId, offPeakTaskService);
      const message = useOffPeakTaskStore.getState().error;
      if (message) toast(message);
    },
    [confirmDialog, intl, offPeakCancel, offPeakTaskService],
  );

  const handleOffPeakDelete = useCallback(
    async (task: ZCodeOffPeakTask) => {
      const confirmed = await confirmDialog({
        confirmVariant: "destructive",
        title: intl.formatMessage({ id: "offPeak.delete.title" }),
        description: intl.formatMessage({ id: "offPeak.delete.description" }),
        confirmLabel: intl.formatMessage({ id: "offPeak.delete.confirm" }),
      });
      if (!confirmed) return;
      await offPeakDelete(task.offPeakTaskId, offPeakTaskService);
      const message = useOffPeakTaskStore.getState().error;
      if (message) toast(message);
      setView((prev) =>
        prev.mode === "offpeak-edit" && prev.task.offPeakTaskId === task.offPeakTaskId
          ? { mode: "list" }
          : prev,
      );
    },
    [confirmDialog, intl, offPeakDelete, offPeakTaskService],
  );

  const handleOffPeakDeleteHistory = useCallback(
    async (task: ZCodeOffPeakTask) => {
      await offPeakDeleteHistory(task.offPeakTaskId, offPeakTaskService);
      const message = useOffPeakTaskStore.getState().error;
      if (message) toast(message);
    },
    [offPeakDeleteHistory, offPeakTaskService],
  );

  const handleOffPeakSubmit = useCallback(
    async (input: OffPeakEditSubmit) => {
      const current = view;
      const telemetrySnapshot =
        current.mode === "offpeak-create"
          ? freezeOffPeakCreateTelemetrySnapshot({
              source: current.draft?.telemetrySource,
              model: input.modelSelection.modelId,
              providerId: input.modelSelection.providerId,
            })
          : null;
      if (current.mode !== "offpeak-edit" && offPeakCreateGrey.reason !== null) {
        if (offPeakCreateGrey.reason === "plan") {
          showCodingPlanRequiredToast();
        } else if (offPeakCreateGrey.reason === "unavailable") {
          toast(intl.formatMessage({ id: "offPeak.error.unavailable" }));
        } else {
          toast(offPeakCreateGrey.tooltip ?? intl.formatMessage({ id: "offPeak.error.quota" }));
        }
        if (telemetrySnapshot) {
          void reportOffPeakCreateResult(platform, telemetrySnapshot, {
            ok: false,
            failureStage: "client_validation",
            errorCategory: "client_validation",
            errorCode: "",
            providerName: "",
          });
        }
        return false;
      }
      if (current.mode === "offpeak-edit") {
        const updated = await offPeakUpdate(
          current.task.offPeakTaskId,
          {
            title: input.title,
            prompt: input.prompt,
            permissionMode: input.permissionMode,
            modelSelection: input.modelSelection,
          },
          offPeakTaskService,
        );
        if (!updated) {
          toast(intl.formatMessage({ id: "offPeak.error.generic" }));
        }
        return updated;
      }

      const result =
        telemetrySnapshot !== null
          ? await createAndReportOffPeakTask(platform, telemetrySnapshot, () =>
              offPeakCreate(input, offPeakTaskService),
            )
          : await offPeakCreate(input, offPeakTaskService);
      if (!result.ok) {
        toast(
          intl.formatMessage({
            id: resolveOffPeakCreateErrorMessageId(result),
          }),
        );
      }
      return result.ok;
    },
    [
      intl,
      offPeakCreate,
      offPeakCreateGrey,
      offPeakTaskService,
      offPeakUpdate,
      platform,
      showCodingPlanRequiredToast,
      view,
    ],
  );

  if (!workspacePath) {
    // 无 workspace 上下文的全局挂载：列表仍按全量展示（见下方 pageTab / 列表分支），
    // 但创建/编辑整页需要一个目标项目，写入口已收起，这里只做收窄。
    if (view.mode !== "list") return null;
  }
  // 整页编辑器总是带着当前项目打开；无上下文时上面的分支已提前返回，这里只保证类型。
  const editorWorkspacePath = workspacePath ?? "";

  // 闲时任务创建/编辑整页（表单范式）。
  if (view.mode === "offpeak-create" || view.mode === "offpeak-edit") {
    const editingTask =
      view.mode === "offpeak-edit"
        ? (offPeakTasks.find((task) => task.offPeakTaskId === view.task.offPeakTaskId) ?? view.task)
        : null;
    return (
      <>
        <OffPeakEditView
          editing={editingTask}
          initialDraft={view.mode === "offpeak-create" ? (view.draft ?? null) : null}
          modelSelectionView={
            offPeakGrayConfig?.modelSelectionView ?? { revision: 0, providers: [] }
          }
          defaultWorkspacePath={editorWorkspacePath}
          defaultWorkspaceIdentity={workspaceIdentity}
          saving={
            offPeakOperationId?.startsWith("offpeak:create") ||
            offPeakOperationId?.startsWith("offpeak:update") ||
            false
          }
          createBlocked={view.mode === "offpeak-create" && offPeakCreateGrey.reason !== null}
          createBlockedTooltip={offPeakCreateGrey.tooltip}
          onBack={() => setView({ mode: "list" })}
          onSubmit={handleOffPeakSubmit}
          onOpenSession={onOpenSession}
          onDelete={(task) => void handleOffPeakDelete(task)}
          onDeleteHistory={(task) => void handleOffPeakDeleteHistory(task)}
          onPause={(task) => void offPeakPause(task.offPeakTaskId, offPeakTaskService)}
          onContinue={(task) => void offPeakContinue(task.offPeakTaskId, offPeakTaskService)}
          showToast={toast}
        />
      </>
    );
  }

  // 创建/编辑整页(带 Settings/History tab)。
  if (view.mode !== "list") {
    // 来自会话右键菜单时，默认目标项目是该会话所属项目，而不是当前列表所在项目。
    const createTargetWorkspacePath =
      view.mode === "create"
        ? (view.target?.workspacePath ?? editorWorkspacePath)
        : editorWorkspacePath;
    const createTargetWorkspaceIdentity =
      view.mode === "create"
        ? (view.target?.workspaceIdentity ?? workspaceIdentity)
        : workspaceIdentity;
    return (
      <>
        <AutomationEditView
          editing={view.mode === "edit" ? view.automation : null}
          initialDraft={view.mode === "create" ? view.draft : null}
          initialTitle={view.mode === "create" ? view.target?.title : undefined}
          initialTargetTaskId={view.mode === "create" ? view.target?.taskId : undefined}
          defaultWorkspacePath={createTargetWorkspacePath}
          defaultWorkspaceIdentity={createTargetWorkspaceIdentity}
          editingOriginKey={
            view.mode === "edit" ? originByAutomationId[view.automation.automationId] : undefined
          }
          automationCountsByEnvironment={automationCountsByEnvironment}
          saving={
            operationId?.startsWith("automation:create") ||
            operationId?.startsWith("automation:update") ||
            false
          }
          onBack={() => setView({ mode: "list" })}
          onSubmit={handleEditSubmit}
          onRunNow={(automation) => handleRunNow(automation, "editor")}
          onToggle={handleToggle}
          onDelete={(automation) => handleDelete(automation, "editor")}
          runsEntry={view.mode === "edit" ? runsCache[view.automation.automationId] : undefined}
          onLoadRuns={() => {
            if (view.mode === "edit") void loadRuns(view.automation.automationId, true);
          }}
          onDeleteRun={(runId) => {
            if (view.mode === "edit") {
              void deleteRun(view.automation.automationId, runId);
            }
          }}
          onOpenSession={
            view.mode === "edit" && onOpenSession
              ? (sessionId) => {
                  // 运行历史的跳转入口之前没有从父层接入导航回调，导致即使 run.sessionId
                  // 已经写入 automation_runs，菜单里也会把“跳到会话”隐藏掉。
                  onOpenSession({
                    sessionId,
                    workspacePath: view.automation.workspacePath,
                    workspaceIdentity: view.automation.workspaceIdentity,
                  });
                }
              : undefined
          }
        />
      </>
    );
  }

  // 页标题即顶级切换：「自动化 / 工作流」两个标题词
  // 并排，30/34 沿用 h1 的页面标题层级；副标题随标签换。
  const pageHeader = (
    <div className="flex flex-col gap-3">
      <AutomationsPageTitle
        workflowTabEnabled={dynamicWorkflowEnabled}
        value={pageTab}
        onValueChange={setPageTab}
      />
      <p className="text-ui-base leading-5 text-foreground-subtlest">
        {intl.formatMessage({
          id:
            pageTab === "workflow"
              ? "workflows.hub.description"
              : hasAnyTasks
                ? "automations.description.populated"
                : "automations.description",
        })}
      </p>
    </div>
  );

  if (pageTab === "workflow") {
    return (
      <SavedWorkflowsSection
        header={pageHeader}
        workspacePath={workspacePath}
        workspaceIdentity={workspaceIdentity}
        onNavigateToLaunchedRun={onNavigateToLaunchedRun}
        onCreateViaChat={onCreateViaChat}
        onOpenWorkflowRun={onOpenWorkflowRun}
        onOpenWorkflowArtifact={onOpenWorkflowArtifact}
        openWorkflow={openWorkflow}
        onOpenWorkflowConsumed={onOpenWorkflowConsumed}
      />
    );
  }

  return (
    <div data-automations-content className={cn(SETTINGS_FRAME_CONTENT_CLASSNAME, "flex flex-col")}>
      {pageHeader}

      {/* 列表作用域开关：默认跟随当前 workspace；「全部项目」保住全局总览。
          无 workspace 上下文（未打开项目的全局设置页）不渲染——没有可跟随的项目，
          开关切不动，也不该给用户一个永远不生效的控件。 */}
      {hasWorkspaceContext ? (
        <div
          className="mt-5"
          data-automations-workspace-scope
          role="group"
          aria-label={intl.formatMessage({ id: "automations.workspaceScope.label" })}
        >
          <SettingsSegmentedTabs
            items={AUTOMATION_LIST_SCOPES.map((scope) => ({
              value: scope,
              label: intl.formatMessage({ id: `automations.workspaceScope.${scope}` }),
            }))}
            value={listScope}
            onValueChange={setListScope}
          />
        </div>
      ) : null}

      {/* 离线环境只给一行紧凑提示：行本来就不可见，不伪造空列表、不弹错误框。 */}
      {offlineEnvironments.length > 0 ? (
        <p
          data-testid="automation-environments-offline"
          className="mt-3 flex items-center gap-1.5 text-ui-sm leading-4 text-foreground-subtle"
        >
          <TriangleAlert className="size-3.5 shrink-0" aria-hidden="true" />
          <span>
            {intl.formatMessage(
              { id: "automations.environment.offlineHint" },
              { names: offlineEnvironmentNames },
            )}
          </span>
        </p>
      ) : null}

      {/* Tab：Scheduled 常驻；Idle 仅在灰度命中或有闲时存量时出现（D31），不再提供 All 混排视图。
         有任务时右上对齐创建（4866-1735）；空态创建入口在大卡内（4889-2013），不重复顶栏按钮。 */}
      {visibleTabs.length > 0 ? (
        <div className="mt-8 flex items-center justify-between">
          {/* 修复原因：tab 曾与右侧操作组共用 12px 间距，未体现最新设计要求的 8px 紧凑节奏。 */}
          <div className="flex items-center gap-2" data-testid={TID_OFFPEAK_TAB}>
            {/* 修复原因：未选中态旧实现强制显示 surface 背景，无法与 hover、选中态形成层级。 */}
            {visibleTabs.map((key) => (
              <button
                key={key}
                type="button"
                className={cn(
                  "rounded-full px-3 py-1 text-ui-base font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-input-border-focused",
                  tab === key
                    ? "bg-selected text-foreground"
                    : "text-foreground-subtle hover:bg-hover hover:text-foreground",
                )}
                onClick={() => setTab(key)}
              >
                {intl.formatMessage({ id: `offPeak.tabs.${key}` })}
              </button>
            ))}
          </div>
          <div className="flex items-center gap-3">
            {/* 刷新与创建都需要目标项目（写通道 + 列表作用域），无上下文的总览只保留浏览。 */}
            {hasWorkspaceContext ? (
              <ControlHintTooltip
                title={intl.formatMessage({
                  id: refreshing ? "automations.refreshing" : "automations.refresh",
                })}
              >
                <Button
                  type="button"
                  variant="outline"
                  size="icon"
                  aria-label={intl.formatMessage({ id: "automations.refresh" })}
                  onClick={() => void handleRefresh()}
                  disabled={refreshing}
                >
                  <AutomationRefreshIcon
                    className={cn("size-3.5", refreshing && "animate-spin")}
                    aria-hidden="true"
                  />
                </Button>
              </ControlHintTooltip>
            ) : null}
            {hasWorkspaceContext && tab !== "idle" ? (
              <AutomationCreateDropdown
                onViaChat={handleCreateViaChat}
                onManually={handleCreateManually}
              />
            ) : null}
            {showOffPeakTemplates ? (
              <OffPeakCreateButton
                greyReason={offPeakCreateGrey.reason}
                greyTooltip={offPeakCreateGrey.tooltip}
                onCreate={() => setView({ mode: "offpeak-create" })}
              />
            ) : null}
          </div>
        </div>
      ) : null}

      {/* 状态筛选：定时 / 闲时共用一组（全部 / 进行中 / 已完成 / 失败），只在当前 tab 有任务时出现。
         样式沿用顶栏 tab 的胶囊，但字号与内边距更小以体现层级。
         形态筛选（定时 / 目标 / 模板）紧随其后，只作用于定时任务列表，与状态筛选独立叠加。 */}
      {visibleTabs.length > 0 && hasVisibleTaskCards ? (
        <div
          className="mt-3 flex flex-wrap items-center gap-1.5"
          data-testid={TID_AUTOMATIONS_STATUS_FILTER}
        >
          {AUTOMATION_STATUS_FILTERS.map((key) => (
            <button
              key={key}
              type="button"
              aria-pressed={statusFilter === key}
              className={cn(
                "rounded-full px-2.5 py-0.5 text-ui-sm font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-input-border-focused",
                statusFilter === key
                  ? "bg-selected text-foreground"
                  : "text-foreground-subtle hover:bg-hover hover:text-foreground",
              )}
              onClick={() => setStatusFilter(key)}
            >
              {intl.formatMessage({ id: `automations.statusFilter.${key}` })}
            </button>
          ))}
          {tab === "scheduled" ? (
            <>
              <span className="mx-1 h-4 w-px bg-border" aria-hidden="true" />
              {AUTOMATION_SHAPE_FILTERS.map((key) => (
                <button
                  key={key}
                  type="button"
                  aria-pressed={shapeFilter === key}
                  className={cn(
                    "rounded-full px-2.5 py-0.5 text-ui-sm font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-input-border-focused",
                    shapeFilter === key
                      ? "bg-selected text-foreground"
                      : "text-foreground-subtle hover:bg-hover hover:text-foreground",
                  )}
                  onClick={() => setShapeFilter(key)}
                >
                  {intl.formatMessage({ id: `automations.shapeFilter.${key}` })}
                </button>
              ))}
            </>
          ) : null}
        </div>
      ) : null}

      {loading && automations.length === 0 && offPeakTasks.length === 0 ? (
        <div className="mt-8 flex h-40 items-center justify-center">
          <Spinner className="size-5" />
        </div>
      ) : (
        <div
          className={cn(
            "flex flex-col gap-8",
            // 列表态提示栏与 action row 旧间距为 16px，小于设计稿要求的 20px。
            hasAnyTasks ? "mt-5" : "mt-8",
          )}
        >
          <div className="flex w-full flex-col gap-4">
            {/* keep-awake 是全局开关（与设置页「常规」镜像），定时任务运行会话同样受益，
               在定时/闲时两个 tab 都展示。列表态放在任务卡之前，空态保持大空卡在前。 */}
            {hasAnyTasks ? (
              <AutomationKeepAwakeNotice
                checked={sharedSettings?.keepAwakeWhileRunning ?? false}
                onChange={(value) =>
                  void updateSharedSettings({
                    keepAwakeWhileRunning: value,
                  })
                }
              />
            ) : null}

            {/* 去掉 All 混排视图后两类任务不再共用统一 grid；保留该锚点标记任务区起点。 */}
            <div data-automations-task-grid className="contents">
              {offPeakVisible && tab !== "scheduled" && offPeakTasks.length > 0 ? (
                <section className="flex w-full flex-col gap-4">
                  {visibleOffPeakTasks.length === 0 ? (
                    <AutomationStatusFilterEmpty />
                  ) : (
                    <OffPeakTaskList
                      tasks={visibleOffPeakTasks}
                      busyOperationId={offPeakOperationId}
                      onOpen={handleOffPeakOpen}
                      onPause={(task) => void offPeakPause(task.offPeakTaskId, offPeakTaskService)}
                      onContinue={(task) =>
                        void offPeakContinue(task.offPeakTaskId, offPeakTaskService)
                      }
                      onCancel={(task) => void handleOffPeakCancel(task)}
                      onDelete={(task) => void handleOffPeakDelete(task)}
                      onOpenSession={handleOffPeakOpenSession}
                    />
                  )}
                </section>
              ) : null}

              {/* Task created：当前作用域内的真实定时任务。点整张卡片进编辑。
                 闲时任务 tab 下整个定时任务区（卡片/空状态/通过对话创建）都不渲染。 */}
              {tab === "idle" ? null : taskListState === "list" ? (
                <section className="flex w-full flex-col gap-4">
                  <div className="flex items-center justify-between">
                    <h2 className="text-ui-base font-medium leading-5 text-foreground-subtle">
                      {intl.formatMessage({ id: "automations.createdLabel" })}
                    </h2>
                    {/* 无 tab 行时创建入口落在本区标题右侧；有 tab 行时入口已在顶栏，避免重复。 */}
                    {visibleTabs.length === 0 && hasWorkspaceContext ? (
                      <AutomationCreateDropdown
                        onViaChat={handleCreateViaChat}
                        onManually={handleCreateManually}
                      />
                    ) : null}
                  </div>
                  {visibleAutomations.length === 0 ? (
                    showNoGoalDataHint ? (
                      <div className="rounded-[10px] border border-card-border px-3 py-3 text-ui-base text-foreground-subtle">
                        {intl.formatMessage({ id: "automations.shapeFilter.goalEmpty" })}
                      </div>
                    ) : (
                      <AutomationStatusFilterEmpty />
                    )
                  ) : (
                    <div
                      data-testid={TID_AUTOMATIONS_LIST}
                      className={cn(
                        "grid grid-cols-1 auto-rows-[132px] gap-x-4 gap-y-4 lg:grid-cols-2",
                        // 设计规范最多露出 8 张卡片；grid 自身负责滚动。阈值按筛选后的数量算，
                        // 否则筛出少量卡片时仍锁高度会留下大块空白。
                        visibleAutomations.length > 8 &&
                          "max-h-[1198px] overflow-y-auto overscroll-contain lg:max-h-[606px]",
                      )}
                    >
                      {visibleAutomations.map((automation) => {
                        const status = resolveAutomationStatusKind(automation);
                        const hasFailure = hasAutomationFailureState(automation);
                        // 等待套餐生效（spec D6）：状态仍是 active、不算失败，徽标单独展示
                        // 「待生效 · 将于 X 生效」，时刻来自 next_run_at（生效点或重检档）。
                        const waitingEntitlement = isAutomationWaitingEntitlement(automation);
                        const waitingText = waitingEntitlement
                          ? describeAutomationWaitingEntitlement(automation, now, intl)
                          : null;
                        // 失败原因来自 automation.last_error（scheduler/host 落库的派发失败）。
                        // 远端未连接、无可用窗口这两类只需要用户点一下就能处理，必须可见。
                        const failureReason = hasFailure
                          ? resolveAutomationFailureReason(automation, intl)
                          : null;
                        const statusMeta = STATUS_META[status];
                        const StatusIcon = statusMeta.icon;
                        const scheduleText = describeAutomationCardSchedule(automation, intl);
                        // 目标形态卡片：目标描述优先于触发指令作为副行（持续目标比单次指令更承载任务语义）。
                        const goalEntry = automation.targetTaskId
                          ? goalBySessionId.get(automation.targetTaskId)
                          : undefined;
                        const cardSubtitle = automation.objective?.trim()
                          ? automation.objective.trim()
                          : automationPromptSummary(automation.prompt);
                        const formattedNextRun = formatAutomationCardNextRun(
                          automation.nextRunAt,
                          now,
                          intl,
                        );
                        // completed/paused/失败态的调度不再推进，但有限次任务跑完后
                        // nextRunAt 仍可能指向未来时刻，曾被拼进卡片误显“下次运行”。只有活跃
                        // 且未失败、非等待的卡片才追加下次运行时间，其余一律只展示频率摘要
                        // （等待态的“下次运行”就是生效时刻，由等待徽标单独表达）。
                        const scheduleCardText =
                          status === "active" &&
                          !hasFailure &&
                          !waitingEntitlement &&
                          formattedNextRun
                            ? `${scheduleText} · ${intl.formatMessage(
                                { id: "automations.nextRun" },
                                { when: formattedNextRun },
                              )}`
                            : scheduleText;
                        // Card 展示的是定时 + 手动派发的累计次数；maxRuns 只约束定时计划，
                        // 若作为分母会让用户误以为“立即运行”也消耗有限任务额度。
                        const runCountText = intl.formatMessage(
                          { id: "automations.runCount" },
                          { count: String(automation.runCount) },
                        );
                        const busy = operationId?.endsWith(`:${automation.automationId}`) ?? false;
                        // completed 表示有限次任务已经自然结束，不能再通过 Restart 复活；
                        // failed 才是可恢复终态，允许用户手动重排下一次运行。
                        const canRestart = canRestartAutomation(automation);
                        const canToggle = canToggleAutomation(automation);
                        // 所属项目：按 (hostId, projectId) 在目录里解析；解析不到时退化为 workspace 路径。
                        // 「全部项目」必须标；「当前项目」里本机行同属一个项目、标了没有信息量，
                        // 但远端行要标——同一台设备上的几个项目在「当前」视图下看起来一模一样。
                        const projectDisplay =
                          showProjectBadge || resolveAutomationProjectHostId(automation) !== "local"
                            ? resolveProjectDisplay(automation)
                            : null;
                        // 执行环境 = 行所在的库/点火者；行操作一律按它路由，不按当前 tab。
                        const originKey =
                          originByAutomationId[automation.automationId] ??
                          AUTOMATION_LOCAL_ENVIRONMENT_KEY;
                        const originEnvironment = environmentByKey.get(originKey);
                        const environmentOnline =
                          Boolean(originEnvironment?.agentService) &&
                          originEnvironment?.online !== false &&
                          environmentStatus[originKey]?.online !== false;
                        const environmentLabel =
                          originEnvironment?.kind === "local"
                            ? intl.formatMessage({ id: "automations.environment.local" })
                            : (originEnvironment?.label ?? originKey);
                        const legacyLocalRow = isLegacyLocalAutomationRow(originKey, automation);
                        // 只在本行来源与当前 tab 环境不同（或全局总览）时才露环境徽标：
                        // 同一环境下每张卡都重复设备名既挤占标题宽度，又是零信息量。
                        const showEnvironmentChip = shouldShowAutomationEnvironmentChip({
                          scope: effectiveListScope,
                          originKey,
                          currentEnvironmentKey,
                          legacyLocalRow,
                        });
                        const migrationTarget = legacyLocalRow
                          ? resolveAutomationEnvironmentForWorkspace(environments, automation)
                          : undefined;
                        const legacyMigrationLabel =
                          migrationTarget?.kind === "local"
                            ? intl.formatMessage({ id: "automations.environment.local" })
                            : (migrationTarget?.label ?? automation.workspacePath);
                        const offlineActionsTitle = environmentOnline
                          ? null
                          : intl.formatMessage(
                              { id: "automations.environment.offlineActions" },
                              { name: environmentLabel },
                            );
                        return (
                          <div
                            key={automation.automationId}
                            data-testid={TID_AUTOMATION_CARD}
                            // 无 workspace 上下文的总览只做浏览：整卡进编辑页需要一个目标项目，
                            // 这里不挂点击/键盘交互，避免点开才发现存不了。
                            role={hasWorkspaceContext ? "button" : undefined}
                            tabIndex={hasWorkspaceContext ? 0 : undefined}
                            onClick={
                              hasWorkspaceContext
                                ? () => setView({ mode: "edit", automation })
                                : undefined
                            }
                            onKeyDown={
                              hasWorkspaceContext
                                ? (event) => {
                                    if (event.key === "Enter" || event.key === " ") {
                                      event.preventDefault();
                                      setView({ mode: "edit", automation });
                                    }
                                  }
                                : undefined
                            }
                            className={cn(
                              // 任务卡与模板卡曾分别使用 surface/border，跨主题下描边深浅不一致。
                              "group relative flex h-full min-h-0 gap-3 overflow-hidden rounded-xl border border-card-border bg-background p-3 text-left transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-input-border-focused",
                              hasWorkspaceContext && "cursor-pointer",
                              // 已完成任务保持静态弱化，不在 hover 时恢复透明度或改变背景。
                              status === "completed" ? "opacity-60" : "hover:bg-hover",
                            )}
                          >
                            <div className="flex h-full min-w-0 flex-1 flex-col gap-3">
                              <div className="flex h-5 min-w-0 items-center gap-2 pr-12">
                                <span className="min-w-0 flex-1 truncate text-ui-base font-medium leading-5 text-foreground">
                                  {automation.title}
                                </span>
                                {/* 执行环境徽标：一眼看出这行由本机还是某台远端设备点火。 */}
                                {showEnvironmentChip ? (
                                  <span
                                    data-testid="automation-environment-chip"
                                    title={intl.formatMessage(
                                      { id: "automations.environment.chipTitle" },
                                      { name: environmentLabel },
                                    )}
                                    className={cn(
                                      "inline-flex min-w-0 max-w-[28%] shrink-0 items-center gap-1 rounded-md bg-surface px-1.5 py-0.5 text-ui-base font-normal text-foreground-subtle",
                                      !environmentOnline && "opacity-60",
                                    )}
                                  >
                                    {originEnvironment?.kind === "remote" ? (
                                      <Server className="size-3 shrink-0" aria-hidden="true" />
                                    ) : (
                                      <Laptop className="size-3 shrink-0" aria-hidden="true" />
                                    )}
                                    <span className="truncate">{environmentLabel}</span>
                                  </span>
                                ) : null}
                                {projectDisplay?.label ? (
                                  <span
                                    data-testid="automation-project-chip"
                                    data-project-resolved={projectDisplay.resolved}
                                    title={projectDisplay.tooltip}
                                    className="inline-flex min-w-0 max-w-[28%] shrink-0 items-center gap-1 overflow-hidden rounded-md bg-surface px-1.5 py-0.5 text-ui-base font-normal text-foreground-subtle"
                                  >
                                    <FolderOpen className="size-3 shrink-0" aria-hidden="true" />
                                    <span className="min-w-0 truncate">{projectDisplay.label}</span>
                                    {/* 设备名/离线后缀必须可压缩：胶囊被 max-w 限宽时，
                                        shrink-0 的子项会把文字挤出胶囊背景外（项目名被压成
                                        0 宽、设备名溢出白框）。次要信息先让位给项目名。 */}
                                    {projectDisplay.deviceLabel ? (
                                      <span className="min-w-0 shrink-[2] truncate text-foreground-subtlest">
                                        · {projectDisplay.deviceLabel}
                                      </span>
                                    ) : null}
                                    {projectDisplay.offline ? (
                                      <span className="min-w-0 shrink-[2] truncate text-foreground-subtlest">
                                        ·{" "}
                                        {intl.formatMessage({ id: "automations.project.offline" })}
                                      </span>
                                    ) : null}
                                  </span>
                                ) : null}
                              </div>
                              <p
                                className="text-wrap-phrase line-clamp-2 h-10 text-ui-base font-normal leading-5 text-foreground-subtle"
                                title={automation.objective?.trim() || undefined}
                              >
                                {cardSubtitle}
                              </p>
                              <div className="mt-auto flex h-6 min-w-0 items-center gap-2 text-ui-base leading-5">
                                <div className="flex min-w-0 flex-1 items-center gap-2">
                                  {/* 旧行来自本机库、目标却是远端：仍由本机点火，保存后迁到目标设备。 */}
                                  {legacyLocalRow ? (
                                    <span
                                      data-testid="automation-legacy-row"
                                      title={intl.formatMessage(
                                        { id: "automations.environment.legacyMigrationHint" },
                                        { device: legacyMigrationLabel },
                                      )}
                                      className="inline-flex min-w-0 max-w-[45%] shrink-0 items-center gap-1 truncate font-normal text-foreground-subtle"
                                    >
                                      <span className="truncate">
                                        {intl.formatMessage({
                                          id: "automations.environment.legacyRow",
                                        })}
                                      </span>
                                    </span>
                                  ) : null}
                                  {goalEntry ? (
                                    /* 目标形态卡片：展示承载会话的当前执行状态徽标。 */
                                    <AutomationGoalBadge goal={goalEntry.goal} now={now} />
                                  ) : null}
                                  {hasFailure ? (
                                    <>
                                      <span className="inline-flex shrink-0 items-center py-0.5 pl-1 pr-2 font-normal text-destructive">
                                        <span className="flex size-5 shrink-0 items-center justify-center">
                                          <TriangleAlert
                                            className="size-4"
                                            strokeWidth={1.33}
                                            aria-hidden="true"
                                          />
                                        </span>
                                        <span className="pl-1">
                                          {intl.formatMessage({
                                            id: "automations.lifecycle.failed",
                                          })}
                                        </span>
                                      </span>
                                      {/* 失败态也只展示 cron 摘要，禁止把已过期 nextRunAt 误写成“下次运行”。
                                          有派发失败原因时优先展示原因：让用户看到「远端未连接 / 无可用窗口」，
                                          而不是任务在列表里静默躺着。 */}
                                      {failureReason ? (
                                        <span
                                          data-testid="automation-failure-reason"
                                          className="inline-flex min-w-0 items-center py-0.5 pl-1 pr-2 font-normal text-destructive/80"
                                          title={failureReason}
                                        >
                                          <span className="truncate">{failureReason}</span>
                                        </span>
                                      ) : (
                                        <span className="inline-flex min-w-0 items-center rounded-md bg-success/10 py-0.5 pl-1 pr-2 font-normal text-success opacity-40">
                                          <span className="flex size-5 shrink-0 items-center justify-center">
                                            <AutomationClockIcon
                                              className="size-4"
                                              aria-hidden="true"
                                            />
                                          </span>
                                          <span className="truncate pl-1">{scheduleCardText}</span>
                                        </span>
                                      )}
                                    </>
                                  ) : waitingEntitlement ? (
                                    /* 等待套餐生效：active 语义不失败，用同形徽标表达「待生效」，
                                       时刻即生效点（或宽限重检档），不混排失败色。 */
                                    <AutomationScheduleBadge
                                      text={
                                        waitingText ??
                                        intl.formatMessage({ id: "automations.waiting.pending" })
                                      }
                                      icon={
                                        <AutomationClockIcon
                                          className="size-4 shrink-0"
                                          aria-hidden="true"
                                        />
                                      }
                                    />
                                  ) : status === "active" ? (
                                    <AutomationScheduleBadge
                                      text={scheduleCardText}
                                      icon={
                                        <StatusIcon
                                          className="size-4 shrink-0"
                                          strokeWidth={1.33}
                                          aria-hidden="true"
                                        />
                                      }
                                    />
                                  ) : (
                                    <>
                                      <span
                                        className={cn(
                                          "inline-flex shrink-0 items-center gap-1 font-normal",
                                          statusMeta.className,
                                        )}
                                      >
                                        <span className="flex size-5 shrink-0 items-center justify-center">
                                          <StatusIcon
                                            className="size-4 shrink-0"
                                            strokeWidth={1.33}
                                            aria-hidden="true"
                                          />
                                        </span>
                                        {intl.formatMessage({
                                          id: `automations.lifecycle.${status}`,
                                        })}
                                      </span>
                                      {status === "paused" || status === "completed" ? (
                                        /* 暂停/完成后调度不再推进，只展示 cron 摘要，不展示 nextRunAt。 */
                                        <AutomationScheduleBadge
                                          dimmed
                                          text={scheduleCardText}
                                          icon={
                                            <AutomationClockIcon
                                              className="size-4"
                                              aria-hidden="true"
                                            />
                                          }
                                        />
                                      ) : null}
                                    </>
                                  )}
                                </div>
                                <span
                                  className={cn(
                                    "inline-flex shrink-0 items-center whitespace-nowrap rounded-md bg-surface px-1.5 py-0.5 text-ui-base font-normal text-foreground-subtle",
                                    (hasFailure || status === "paused") && "opacity-40",
                                  )}
                                >
                                  {runCountText}
                                </span>
                              </div>
                            </div>

                            <div className="absolute right-3 top-3 flex items-center gap-1">
                              {busy ? <Spinner className="size-3.5" /> : null}
                              {hasWorkspaceContext ? (
                                <AutomationActionsMenu
                                  automation={automation}
                                  busy={busy}
                                  disabledReason={offlineActionsTitle}
                                  canRestart={canRestart}
                                  canToggle={canToggle}
                                  onRunNow={handleRunNow}
                                  onEdit={(target) => setView({ mode: "edit", automation: target })}
                                  onToggle={handleToggle}
                                  onRestart={handleRestart}
                                  onDelete={handleDelete}
                                />
                              ) : null}
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  )}
                </section>
              ) : taskListState === "currentProjectEmpty" ? (
                /* 当前项目没有任务、但本机库里还有其它项目的行：把「为什么这里为空」说清楚，
                   并给出一键切到「全部项目」的入口，不能把列表变成空白让用户以为数据丢了。 */
                <div
                  data-automations-workspace-scope-empty
                  className="flex w-full flex-col items-center gap-3 rounded-[10px] border border-card-border px-4 py-6 text-center"
                >
                  <p className="text-ui-base font-medium leading-5 text-foreground-subtle">
                    {intl.formatMessage({ id: "automations.workspaceScope.empty.title" })}
                  </p>
                  <p className="text-ui-base leading-5 text-foreground-subtlest">
                    {intl.formatMessage({ id: "automations.workspaceScope.empty.hint" })}
                  </p>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={() => setListScope("all")}
                  >
                    {intl.formatMessage({ id: "automations.workspaceScope.empty.action" })}
                  </Button>
                </div>
              ) : (
                /* 空状态卡先于 Keep-awake，按钮组整体较卡片中心下移 8px。 */
                <div
                  data-automations-empty-state
                  className="flex h-[226px] w-full items-center justify-center rounded-2xl border border-card-border bg-background px-4"
                >
                  <div className="flex translate-y-2 flex-col items-center gap-5">
                    <p className="text-ui-base font-medium leading-5 text-foreground-subtlest">
                      {intl.formatMessage({ id: "automations.empty.title" })}
                    </p>
                    {/* 无 workspace 上下文的全局总览没有创建目标，收起空态卡里的创建入口。 */}
                    {hasWorkspaceContext ? (
                      <div className="flex flex-wrap items-center justify-center gap-3">
                        <AutomationCreateDropdown
                          onViaChat={handleCreateViaChat}
                          onManually={handleCreateManually}
                        />
                        {/* 有闲时任务时右上已有创建入口，空卡不再重复（4866-1735 vs 4889-2013）。 */}
                        {offPeakCreationEnabled && offPeakTasks.length === 0 ? (
                          <OffPeakCreateButton
                            greyReason={offPeakCreateGrey.reason}
                            greyTooltip={offPeakCreateGrey.tooltip}
                            onCreate={() => setView({ mode: "offpeak-create" })}
                          />
                        ) : null}
                      </div>
                    ) : null}
                  </div>
                </div>
              )}

              {/* 遗留目标小节：未被目标形态 automation 引用的会话目标；只在「全部 / 目标」形态下列出。 */}
              {showLegacyGoalsSection ? (
                <section data-automations-legacy-goals className="flex w-full flex-col gap-4">
                  <h2 className="text-ui-base font-medium leading-5 text-foreground-subtle">
                    {intl.formatMessage({ id: "automations.legacyGoalsTitle" })}
                  </h2>
                  <div className="grid grid-cols-1 gap-x-4 gap-y-4 lg:grid-cols-2">
                    {legacyGoals.map((entry) => (
                      <LegacyGoalRow
                        key={entry.sessionId}
                        entry={entry}
                        now={now}
                        busy={
                          goalOperationId === `goal:clear:${entry.sessionId}` ||
                          goalOperationId === `goal:pause:${entry.sessionId}` ||
                          goalOperationId === `goal:resume:${entry.sessionId}`
                        }
                        projectDisplay={
                          showProjectBadge ? resolveLegacyGoalProjectDisplay(entry) : null
                        }
                        onOpenGoals={() => onOpenGoals?.()}
                        onOpenSession={() => handleOpenLegacyGoalSession(entry)}
                        onClear={() => void handleClearLegacyGoal(entry)}
                      />
                    ))}
                  </div>
                </section>
              ) : null}
            </div>

            {/* Figma 4798:2443：空态保持唤醒提示条位于大空卡之后。 */}
            {!hasAnyTasks ? (
              <AutomationKeepAwakeNotice
                checked={sharedSettings?.keepAwakeWhileRunning ?? false}
                onChange={(value) =>
                  void updateSharedSettings({
                    keepAwakeWhileRunning: value,
                  })
                }
              />
            ) : null}
          </div>

          {/* 修复原因：真实任务卡与模板此前只靠空白分区，遗漏了 Figma 4835:5515 的分割线；
             分割线使用 surface 在 Light 下过淡，因此与 Card 统一使用 card-border。
             外层 gap-8 加本容器 py-2，使卡片到线、线到模板标题均保持 40px。 */}
          {showTaskTemplateSeparator ? (
            <div
              data-automations-task-template-separator
              className="flex w-full flex-col py-2"
              aria-hidden="true"
            >
              <div className="h-px w-full bg-card-border" />
            </div>
          ) : null}

          {/* Idle-time task template（灰度命中；Figma 4889-2013；与 New task 页同源文案 D30-4）。 */}
          {showOffPeakTemplates ? (
            <section
              data-automations-idle-templates
              aria-busy={automationTemplates.loading}
              className="flex w-full flex-col gap-4"
            >
              <h2 className="text-ui-base font-medium leading-5 text-foreground-subtle">
                {intl.formatMessage({ id: "offPeak.templates.sectionTitle" })}
              </h2>
              {automationTemplates.loading ? (
                <AutomationTemplateSkeletonGrid
                  label={intl.formatMessage({ id: "common.loading" })}
                />
              ) : automationTemplates.offPeak.length === 0 ? (
                <div
                  data-automation-template-empty-state
                  className="flex min-h-[114px] w-full items-center justify-center rounded-xl border border-card-border bg-background p-3 text-center text-ui-base font-normal text-foreground-subtlest"
                >
                  {intl.formatMessage({ id: "automations.templates.unavailable" })}
                </div>
              ) : (
                <div className="grid grid-cols-1 gap-x-4 gap-y-4 sm:grid-cols-2">
                  {automationTemplates.offPeak.map((template) => {
                    const planLocked = offPeakCreateGrey.reason === "plan";
                    const card = (
                      <button
                        type="button"
                        onClick={() => {
                          if (planLocked) {
                            showCodingPlanRequiredToast();
                            return;
                          }
                          const materializedDraft = materializeOffPeakTemplateDraft(
                            template,
                            locale,
                          );
                          setView({
                            mode: "offpeak-create",
                            draft: template.customize
                              ? {
                                  telemetrySource: {
                                    eventRegion: "app.automations",
                                    templateId: template.id,
                                  },
                                }
                              : {
                                  title: materializedDraft.title,
                                  prompt: materializedDraft.prompt,
                                  telemetrySource: {
                                    eventRegion: "app.automations",
                                    templateId: template.id,
                                  },
                                },
                          });
                        }}
                        // Grid wrapper 虽已拉伸到行高，卡片本体仍需 h-full 才能继承同一行的最大高度；只设 min-height 时短文案卡会矮一截。
                        className="flex h-full min-h-[114px] w-full flex-col gap-2 overflow-hidden rounded-xl border border-card-border bg-background p-3 text-left transition-colors hover:bg-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-input-border-focused"
                      >
                        <div className="flex items-center gap-0.5 text-foreground">
                          <OffPeakTemplateIcon
                            className="size-4 shrink-0"
                            iconName={template.iconName}
                            name={template.icon}
                          />
                          <span className="truncate px-1 text-ui-base font-medium leading-5 text-foreground">
                            {resolveOffPeakTemplateText(
                              template,
                              "title",
                              locale,
                              intl.formatMessage,
                            )}
                          </span>
                        </div>
                        <p className="text-wrap-phrase line-clamp-2 flex-1 text-ui-base font-normal leading-5 text-foreground-subtle">
                          {resolveOffPeakTemplateText(
                            template,
                            "description",
                            locale,
                            intl.formatMessage,
                          )}
                        </p>
                        <div className="text-ui-base font-normal leading-5 text-foreground-subtle">
                          {intl.formatMessage({
                            id: "offPeak.form.soonestAvailable",
                          })}
                        </div>
                      </button>
                    );
                    return (
                      <div key={template.id} className="h-full">
                        {card}
                      </div>
                    );
                  })}
                </div>
              )}
            </section>
          ) : null}

          {/* Scheduled task template：Client Scenes 候选目录；点击只预填新建整页。闲时任务 tab 不显示。 */}
          {showScheduledTemplates ? (
            <section
              data-automations-scheduled-templates
              aria-busy={automationTemplates.loading}
              className="flex w-full flex-col gap-4"
            >
              <h2 className="text-ui-base font-medium leading-5 text-foreground-subtle">
                {intl.formatMessage({ id: "automations.moreIdeas" })}
              </h2>
              {automationTemplates.loading ? (
                <AutomationTemplateSkeletonGrid
                  label={intl.formatMessage({ id: "common.loading" })}
                />
              ) : automationTemplates.scheduled.length === 0 ? (
                <div
                  data-automation-template-empty-state
                  className="flex min-h-[114px] w-full items-center justify-center rounded-xl border border-card-border bg-background p-3 text-center text-ui-base font-normal text-foreground-subtlest"
                >
                  {intl.formatMessage({ id: "automations.templates.unavailable" })}
                </div>
              ) : (
                <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                  {automationTemplates.scheduled.map((template) => {
                    return (
                      <button
                        key={template.id}
                        type="button"
                        onClick={() => handleUseTemplate(template)}
                        className="group flex min-h-[114px] flex-col gap-2 overflow-hidden rounded-xl border border-card-border bg-background p-3 text-left transition-colors hover:bg-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-input-border-focused"
                      >
                        <div className="flex min-w-0 items-center gap-1 text-foreground">
                          <span className="flex size-5 shrink-0 items-center justify-center">
                            <AutomationScheduledTemplateIcon
                              iconName={template.iconName}
                              name={template.icon}
                            />
                          </span>
                          <span className="truncate text-ui-base font-medium leading-5 text-foreground">
                            {resolveAutomationTemplateText(template.title, locale)}
                          </span>
                        </div>
                        {/* Bug 原因：定时模板首次实现时把周期时间拼进标题行，和闲时模板的底部时间层级不一致。 */}
                        <p className="line-clamp-2 flex-1 text-ui-base font-normal leading-5 text-foreground-subtle">
                          {resolveAutomationTemplateText(template.description, locale)}
                        </p>
                        <div className="text-ui-base font-normal leading-5 text-foreground-subtle">
                          {describeAutomationCardSchedule({ cronExpr: template.cronExpr }, intl)}
                        </div>
                      </button>
                    );
                  })}
                </div>
              )}
            </section>
          ) : null}
        </div>
      )}
    </div>
  );
}
