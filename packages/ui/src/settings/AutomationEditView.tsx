/* eslint-disable max-lines -- 定时任务编辑整页集中维护 Settings/History 两个 tab、cron builder、项目/模型选择器与运行历史，集中更利于交互一致。 */
import { useStartPlanRecommendation } from "@/hooks/useStartPlanRecommendation.js";
import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import {
  ArrowLeft,
  ArrowRight,
  Check,
  ChevronDown,
  ChevronRight,
  ChevronUp,
  FolderOpen,
  MessageCircle,
  Undo2,
  X,
} from "lucide-react";
import {
  AUTOMATION_CREATE_LIMIT,
  ZCODE_AGENT_PROVIDER,
  type ZCodeAutomation,
  type ZCodeAutomationRun,
  type ZCodeAutomationScheduleRule,
  type ZCodeSessionInfo,
} from "@zcode/shared";
import {
  testId,
  TID_AUTOMATION_CUSTOM_CONFIRM,
  TID_AUTOMATION_CUSTOM_INTERVAL_DECREMENT,
  TID_AUTOMATION_CUSTOM_INTERVAL_INCREMENT,
  TID_AUTOMATION_CUSTOM_INTERVAL_SELECT,
  TID_AUTOMATION_CUSTOM_REPEAT_EDIT,
  TID_AUTOMATION_CUSTOM_UNIT_OPTION,
  TID_AUTOMATION_CUSTOM_UNIT_SELECT,
  TID_AUTOMATION_FORM_PROMPT,
  TID_AUTOMATION_FORM_SUBMIT,
  TID_AUTOMATION_FORM_TITLE,
  TID_AUTOMATION_FREQUENCY_OPTION,
  TID_AUTOMATION_FREQUENCY_SELECT,
  TID_AUTOMATION_RUN_NOW,
  TID_AUTOMATION_SCHEDULE_ADD,
  TID_AUTOMATION_SCHEDULE_DELETE,
  TID_AUTOMATION_SCHEDULE_OPTIONS_OPEN,
  TID_AUTOMATION_SCHEDULE_PREVIEW,
  TID_AUTOMATION_SCHEDULE_UNDO,
  TID_AUTOMATION_YEAR_DAY_OPTION,
  TID_AUTOMATION_YEAR_MONTH_OPTION,
  TID_AUTOMATION_YEAR_MONTHDAY,
} from "@zcode/shared/test-ids";
import {
  AutomationAddScheduleIcon,
  AutomationChevronDownIcon,
  AutomationContinueIcon,
  AutomationExternalLinkIcon,
  AUTOMATION_FORM_FIELD_CLASSNAME,
  AutomationHistoryEmptyState,
  AutomationMoreHorizontalIcon,
  AutomationPauseActionIcon,
  AutomationRunNowIcon,
  AutomationSettingsHistoryTabs,
  AutomationTrashIcon,
  type AutomationSettingsHistoryTab,
} from "@/settings/AutomationDesignPrimitives.js";
import {
  AUTOMATION_FORM_INPUT_TYPOGRAPHY_CLASSNAME,
  AUTOMATION_INSTRUCTIONS_TOOLBAR_TRIGGER_CLASSNAME,
  AutomationInstructionsComposer,
  AutomationInstructionsTextarea,
  AutomationInstructionsToolbar,
} from "@/settings/AutomationInstructionsComposer.js";
import { SettingsBreadcrumbReporter } from "@/settings/SettingsHeaderBreadcrumb.js";
import { Button } from "@/components/ui/button.js";
import { toast } from "@/components/ui/toast.js";
import { Input } from "@/components/ui/input.js";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select.js";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu.js";
import { Spinner } from "@/components/ui/spinner.js";
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from "@/components/ui/tooltip.js";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover.js";
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog.js";
import { ScrollArea } from "@/components/ui/scroll-area.js";
import { cn } from "@/components/lib/utils.js";
import { SETTINGS_FRAME_CONTENT_CLASSNAME } from "@/settings/SettingsPageParts.js";
import {
  resolveAutomationCreateInitialTitle,
  resolveLocalizedAutomationCreateTitle,
} from "@/settings/automationEditLocalizedTitle.js";
import { ModelConfigSelect } from "@/ModelConfigSelect.js";
import { ThoughtLevelCycleControl } from "@/chat-input-toolbar/ThoughtLevelCycleControl.js";
import { ConfigSelect } from "@/chat-input-toolbar/display.js";
import {
  AUTOMATION_DEFAULT_MODE,
  buildAutomationModelSelectGroups,
  buildAutomationModeOption,
  buildAutomationThoughtLevelOption,
  completeAutomationModelSelection,
  resolveAutomationModelItem,
  resolveAutomationModelTriggerLabel,
  resolveAutomationPreferredModelValue,
} from "@/settings/automationAgentConfigOptions.js";
import {
  readAutomationRecentChoice,
  rememberAutomationRecentChoice,
} from "@/settings/automationComposerRecent.js";
import {
  resolveChangedAutomationEditFields,
  type AutomationEditDirtyField,
  type AutomationEditFieldSignatures,
} from "@/settings/automationEditDirtyState.js";
import {
  clearAutomationEditRequiredFieldError,
  resolveAutomationEditRequiredFieldErrors,
  type AutomationEditRequiredField,
} from "@/settings/automationEditValidation.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import { useConfirmDialog, useYoloModeConfirmation } from "@/hooks/useConfirmDialog.js";
import { useAutomationProjectOptions } from "@/hooks/useAutomationProjectOptions.js";
import { useComposerClientNamespace } from "@/hooks/useServices.js";
import { useWorkspaceServicesResolution } from "@/hooks/useWorkspaceServices.js";
import {
  AUTOMATION_LOCAL_ENVIRONMENT_KEY,
  resolveAutomationEnvironmentForWorkspace,
  resolveAutomationEnvironmentKey,
  useAutomationEnvironments,
} from "@/settings/automationEnvironments.js";
import { useModelSelectionServiceView } from "@/hooks/useModelSelectionView.js";
import { resolveModelThoughtOption } from "@/lib/modelThoughtOption.js";
import { decodeCustomModelValue, encodeCustomModelValue } from "@/lib/zcodeCustomModelValue.js";
import { parseModelPickerValue } from "@/lib/zcodeSessionProjection.js";
import { resolveComposerScope, type ComposerScope } from "@/v4/composer/composerDraftStore.js";
import { startUserAction } from "@/lib/userActionTelemetry.js";
import { logger } from "@/logger.js";
import {
  findAutomationWorkspaceOptionByKey,
  findAutomationWorkspaceOptionForWorkspace,
  reconcileAutomationWorkspaceSelectionKey,
  resolveAutomationWorkspaceSelectionKey,
  type AutomationWorkspaceOption,
} from "@/settings/automationWorkspaceOptions.js";
import { useAutomationProjectDisplayResolver } from "@/settings/automationProjectDisplay.js";
import {
  buildCronExpr,
  canVisualizeCronInAutomationEditor,
  describeAutomationScheduleSummary,
  formatDateTime,
  formatDuration,
  formatGmtOffset,
  isSessionCreatedAutomation as resolveIsSessionCreatedAutomation,
  parseCronToBuilder,
  parseStartDateValue,
  resolveAutomationStatusKind,
  resolveAutomationSubmitDisabledReason,
  resolveOneShotDefaults,
  WEEKDAY_ORDER,
  type AutomationStatusKind,
  type CronBuilderState,
  type CronFrequency,
  type CustomRepeatUnit,
} from "@/settings/automationFormat.js";
import {
  EndDatePicker,
  localDateEndTimestamp,
  toDateInputValue,
} from "@/settings/automationScheduleDatePicker.js";
import { AutomationScheduleOptionsDialog } from "@/settings/AutomationScheduleOptionsDialog.js";
import type {
  AutomationRunsEntry,
  CreateAutomationInput,
  UpdateAutomationInput,
} from "@/store/automationManagementStore.js";

const MODEL_ITEM_NEVER_LOCKED = () => false;
const FREQUENCIES: CronFrequency[] = [
  "none",
  "hourly",
  "daily",
  "weekdays",
  "weekly",
  "monthly",
  "custom",
];
const isCronFrequency = (value: string): value is CronFrequency =>
  FREQUENCIES.includes(value as CronFrequency);
/** 运行历史每页条数。 */
const RUNS_PAGE_SIZE = 8;
/** 自定义重复频率输入允许输入的视觉范围。 */
const CUSTOM_REPEAT_INTERVAL_INPUT_MIN = 0;
/** 「执行会话」Select 中「自动新建会话」的占位值（空串语义映射回 undefined）。 */
const AUTO_NEW_SESSION_VALUE = "__automation_auto_new_session__";
/** cron 的步长必须为正整数，0 不能形成有效调度。 */
const CUSTOM_REPEAT_INTERVAL_SCHEDULABLE_MIN = 1;
const CUSTOM_REPEAT_INTERVAL_MAX = 200;

/**
 * 生成分页控件的页码序列：首尾各保留 3 页、当前页左右各 1 页，其余用省略号折叠。
 * 例：current=1,total=10 → [1,2,3,"ellipsis",8,9,10]。
 */
function buildRunsPageItems(current: number, total: number): Array<number | "ellipsis"> {
  if (total <= 7) {
    return Array.from({ length: total }, (_, index) => index + 1);
  }
  const pages = new Set<number>([
    1,
    2,
    3,
    total - 2,
    total - 1,
    total,
    current - 1,
    current,
    current + 1,
  ]);
  const sorted = [...pages].filter((page) => page >= 1 && page <= total).sort((a, b) => a - b);
  const items: Array<number | "ellipsis"> = [];
  let previous = 0;
  for (const page of sorted) {
    if (previous && page - previous > 1) {
      items.push("ellipsis");
    }
    items.push(page);
    previous = page;
  }
  return items;
}

function workspaceLabelFromPath(path: string): string {
  return path.replace(/\\/g, "/").split("/").filter(Boolean).pop() ?? path;
}

function pad2(value: number): string {
  return String(value).padStart(2, "0");
}

const CUSTOM_REPEAT_SELECT_CONTENT_CLASS =
  "w-[var(--radix-select-trigger-width)] px-0 py-1.5 [&_[data-position=popper]]:px-1 [&_[data-slot=select-scroll-up-button]]:hidden [&_[data-slot=select-scroll-down-button]]:hidden";
const CUSTOM_REPEAT_SELECT_ITEM_CLASS =
  "min-h-8 rounded-[8px] px-2 py-1.5 pr-8 text-ui-base leading-5 text-foreground-subtle data-[highlighted]:bg-menu-hover data-[highlighted]:text-foreground data-[state=checked]:bg-menu-hover data-[state=checked]:text-foreground";

function CustomRepeatSelectIndicator() {
  return (
    <span className="flex size-5 shrink-0 items-center justify-center" aria-hidden="true">
      <ChevronDown className="size-4" strokeWidth={2} />
    </span>
  );
}

/**
 * 时间选择的单列滚动列表（小时或分钟），选中项打开时自动滚动到可见位置。
 * 时间选项属于常用交互控件，不应沿用仅用于徽标和紧凑标签的最小字号 token。
 * 已选时间属于菜单选中态，不是主操作按钮；使用菜单 hover 语义避免 Light 主题下出现突兀黑块。
 */
function TimeUnitColumn({
  count,
  selected,
  onSelect,
}: {
  count: number;
  selected: number;
  onSelect: (value: number) => void;
}) {
  const selectedRef = useRef<HTMLButtonElement | null>(null);
  useEffect(() => {
    selectedRef.current?.scrollIntoView({ block: "center" });
  }, []);
  return (
    <ScrollArea className="h-52 w-14 shrink-0">
      <div className="flex flex-col gap-0.5 p-1">
        {Array.from({ length: count }, (_, value) => value).map((value) => (
          <button
            key={value}
            ref={value === selected ? selectedRef : undefined}
            type="button"
            onClick={() => onSelect(value)}
            className={cn(
              "rounded-md px-2 py-1 text-center text-ui-base tabular-nums transition-colors",
              value === selected
                ? "bg-menu-hover text-foreground"
                : "text-foreground-subtle hover:bg-menu-hover hover:text-foreground",
            )}
          >
            {pad2(value)}
          </button>
        ))}
      </div>
    </ScrollArea>
  );
}

/**
 * HH:MM 时间选择器：一个 pill 触发器 + 弹层内小时/分钟两列滚动选择。
 * 时间选择触发器属于常用交互控件，应使用正文基准字号 text-ui-base。
 */
function TimeOfDayPicker({
  hour,
  minute,
  onChange,
  ariaLabel,
  title,
}: {
  hour: number;
  minute: number;
  onChange: (hour: number, minute: number) => void;
  ariaLabel?: string;
  /** 悬停提示（时区口径）。常驻文字会挤压主行，改为按需出现。 */
  title?: string;
}) {
  const [open, setOpen] = useState(false);
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <button
          type="button"
          aria-label={ariaLabel}
          title={title}
          className="inline-flex h-auto items-center gap-1 rounded-full bg-hover py-px pl-2 pr-1.5 text-ui-base leading-5 tabular-nums text-foreground transition-colors hover:bg-selected focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-input-border-focused"
        >
          {pad2(hour)}:{pad2(minute)}
          <span className="shrink-0 text-foreground-subtle">
            <AutomationChevronDownIcon />
          </span>
        </button>
      </PopoverTrigger>
      <PopoverContent
        align="start"
        side="bottom"
        sideOffset={4}
        className="w-29 flex-row gap-0 p-0"
      >
        <TimeUnitColumn count={24} selected={hour} onSelect={(value) => onChange(value, minute)} />
        <div className="w-px shrink-0 bg-border" />
        <TimeUnitColumn count={60} selected={minute} onSelect={(value) => onChange(hour, value)} />
      </PopoverContent>
    </Popover>
  );
}

/** 月/日单列滚动列表（1-based 值），样式对齐 TimeUnitColumn。 */
function ScrollNumberColumn({
  values,
  selected,
  onSelect,
  buttonTestIdPrefix,
}: {
  values: number[];
  selected: number;
  onSelect: (value: number) => void;
  /** 提供时每个数字按钮带 `${prefix}-${value}` 的 data-testid（e2e 用）。 */
  buttonTestIdPrefix?: string;
}) {
  const selectedRef = useRef<HTMLButtonElement | null>(null);
  useEffect(() => {
    selectedRef.current?.scrollIntoView({ block: "center" });
  }, []);
  return (
    <ScrollArea className="h-52 w-14 shrink-0">
      <div className="flex flex-col gap-0.5 p-1">
        {values.map((value) => (
          <button
            key={value}
            ref={value === selected ? selectedRef : undefined}
            type="button"
            data-testid={buttonTestIdPrefix ? testId(buttonTestIdPrefix, String(value)) : undefined}
            onClick={() => onSelect(value)}
            className={cn(
              "rounded-md px-2 py-1 text-center text-ui-sm tabular-nums transition-colors",
              value === selected
                ? "bg-primary text-primary-foreground"
                : "text-foreground-subtle hover:bg-surface-hover",
            )}
          >
            {pad2(value)}
          </button>
        ))}
      </div>
    </ScrollArea>
  );
}

/** 某月天数（用闰年 2024 作参照，使 2 月可选到 29）；month 为 1-12。 */
function daysInMonth(month: number): number {
  return new Date(2024, month, 0).getDate();
}

/**
 * 月/日选择器（custom → yearly 用）：一个 pill 触发器 + 弹层内月/日两列滚动选择，
 * 样式与 TimeOfDayPicker 对齐。切月后当前日超过该月最大天数时自动收敛。
 */
function MonthDayPicker({
  month,
  day,
  intl,
  onChange,
}: {
  month: number;
  day: number;
  intl: ReturnType<typeof useZCodeIntl>["intl"];
  onChange: (month: number, day: number) => void;
}) {
  const [open, setOpen] = useState(false);
  const months = Array.from({ length: 12 }, (_, index) => index + 1);
  const days = Array.from({ length: daysInMonth(month) }, (_, index) => index + 1);
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <button
          type="button"
          data-testid={TID_AUTOMATION_YEAR_MONTHDAY}
          aria-label={intl.formatMessage({
            id: "automations.form.schedule.yearDateLabel",
          })}
          className="inline-flex h-auto items-center gap-1 rounded-full bg-hover py-px pl-2 pr-1.5 text-ui-base leading-5 tabular-nums text-foreground transition-colors hover:bg-selected focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-input-border-focused"
        >
          {intl.formatMessage(
            { id: "automations.form.schedule.monthDayValue" },
            { month: String(month), day: String(day) },
          )}
          <span className="shrink-0 text-foreground-subtle">
            <AutomationChevronDownIcon />
          </span>
        </button>
      </PopoverTrigger>
      {/* 与 TimeOfDayPicker 一致：flex-row 覆盖 PopoverContent 默认的 flex-col，月/日两列并排。 */}
      <PopoverContent
        align="start"
        side="bottom"
        sideOffset={4}
        className="w-29 flex-row gap-0 p-0"
      >
        <ScrollNumberColumn
          values={months}
          selected={month}
          buttonTestIdPrefix={TID_AUTOMATION_YEAR_MONTH_OPTION}
          onSelect={(value) => onChange(value, Math.min(day, daysInMonth(value)))}
        />
        <div className="w-px shrink-0 bg-border" />
        <ScrollNumberColumn
          values={days}
          selected={day}
          buttonTestIdPrefix={TID_AUTOMATION_YEAR_DAY_OPTION}
          onSelect={(value) => onChange(month, value)}
        />
      </PopoverContent>
    </Popover>
  );
}

/** 每周日期选择：保持语句式 trigger，并禁止清空最后一个日期。 */
function WeekdayPicker({
  weekdays,
  intl,
  onChange,
}: {
  weekdays: number[];
  intl: ReturnType<typeof useZCodeIntl>["intl"];
  onChange: (weekdays: number[]) => void;
}) {
  const label = WEEKDAY_ORDER.filter((day) => weekdays.includes(day))
    .map((day) => intl.formatMessage({ id: `automations.weekday.${day}` }))
    .join(intl.formatMessage({ id: "automations.weekday.separator" }));

  return (
    <Popover>
      <PopoverTrigger asChild>
        <button
          type="button"
          aria-label={intl.formatMessage({
            id: "automations.form.schedule.weekdaysLabel",
          })}
          // 星期多选 trigger 与同层频率、时间 tag 使用相同高亮，避免亮度不一致。
          className="inline-flex h-auto max-w-full items-center gap-0.5 rounded-full bg-hover py-px pl-2 pr-0.5 text-ui-base leading-5 text-foreground transition-colors hover:bg-selected data-[state=open]:bg-selected focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-input-border-focused"
        >
          <span className="truncate">{label}</span>
          <AutomationChevronDownIcon />
        </button>
      </PopoverTrigger>
      <PopoverContent align="start" sideOffset={4} className="w-40 p-1">
        {WEEKDAY_ORDER.map((day) => {
          const active = weekdays.includes(day);
          return (
            <button
              key={day}
              type="button"
              onClick={() => {
                if (active && weekdays.length === 1) return;
                onChange(
                  active ? weekdays.filter((candidate) => candidate !== day) : [...weekdays, day],
                );
              }}
              className="flex h-7 w-full items-center gap-2 rounded-md px-2 text-left text-ui-base text-foreground transition-colors hover:bg-menu-hover"
            >
              {/* Bug 原因：勾选位放在行首会让星期菜单偏离标准的尾部状态布局。 */}
              <span className="min-w-0 flex-1 truncate">
                {intl.formatMessage({ id: `automations.weekday.${day}` })}
              </span>
              <span className="flex size-4 shrink-0 items-center justify-center">
                {active ? <Check className="size-3.5" aria-hidden="true" /> : null}
              </span>
            </button>
          );
        })}
      </PopoverContent>
    </Popover>
  );
}

function CustomRepeatDialog({
  builder,
  endAt,
  intl,
  onConfirm,
  onOpenChange,
  open,
}: {
  builder: CronBuilderState;
  endAt: number | undefined;
  intl: ReturnType<typeof useZCodeIntl>["intl"];
  onConfirm: (value: {
    interval: number;
    unit: CustomRepeatUnit;
    weekdays: number[];
    monthDays: number[];
    monthlyMode: CronBuilderState["customMonthlyMode"];
    endAt?: number;
  }) => void;
  onOpenChange: (open: boolean) => void;
  open: boolean;
}) {
  const [intervalInput, setIntervalInput] = useState(String(builder.customInterval));
  const [unit, setUnit] = useState<CustomRepeatUnit>(builder.customUnit);
  const [weekdays, setWeekdays] = useState(builder.customWeekdays);
  const [monthDays, setMonthDays] = useState(builder.customMonthDays);
  const [monthlyMode, setMonthlyMode] = useState(builder.customMonthlyMode);
  const [ends, setEnds] = useState(endAt !== undefined);
  const [endDate, setEndDate] = useState(toDateInputValue(endAt));

  useEffect(() => {
    if (!open) return;
    setIntervalInput(String(builder.customInterval));
    setUnit(builder.customUnit);
    setWeekdays(builder.customWeekdays);
    setMonthDays(builder.customMonthDays);
    setMonthlyMode(builder.customMonthlyMode);
    setEnds(endAt !== undefined);
    setEndDate(toDateInputValue(endAt));
  }, [builder, endAt, open]);

  const interval = Number(intervalInput);
  const isIntervalValid =
    /^\d+$/.test(intervalInput) &&
    Number.isInteger(interval) &&
    interval >= CUSTOM_REPEAT_INTERVAL_SCHEDULABLE_MIN &&
    interval <= CUSTOM_REPEAT_INTERVAL_MAX;
  const canIncrementInterval = intervalInput === "" || interval < CUSTOM_REPEAT_INTERVAL_MAX;
  const canDecrementInterval = intervalInput !== "" && interval > CUSTOM_REPEAT_INTERVAL_INPUT_MIN;
  const stepInterval = (delta: 1 | -1) => {
    const currentInterval = /^\d+$/.test(intervalInput)
      ? interval
      : CUSTOM_REPEAT_INTERVAL_INPUT_MIN;
    const nextInterval = Math.min(
      CUSTOM_REPEAT_INTERVAL_MAX,
      Math.max(CUSTOM_REPEAT_INTERVAL_INPUT_MIN, currentInterval + delta),
    );
    setIntervalInput(String(nextInterval));
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        className="max-h-[calc(100vh-2rem)] w-[400px] gap-0 overflow-y-auto border-border bg-card p-0 shadow-[0_20px_25px_-5px_rgba(0,0,0,0.1),0_8px_10px_-6px_rgba(0,0,0,0.1)]"
        aria-describedby={undefined}
        showCloseButton={false}
      >
        <DialogHeader className="px-5 pb-5 pt-5">
          <DialogTitle className="text-ui-xl font-medium leading-[26px] tracking-[-0.12px]">
            {intl.formatMessage({ id: "automations.customRepeat.title" })}
          </DialogTitle>
          <DialogClose asChild>
            <button
              type="button"
              aria-label={intl.formatMessage({ id: "common.close" })}
              className="absolute right-5 top-5 flex size-6 items-center justify-center rounded-[6px] opacity-80 transition-colors hover:bg-surface-hover hover:opacity-100"
            >
              <X className="size-4" strokeWidth={2} aria-hidden="true" />
            </button>
          </DialogClose>
        </DialogHeader>

        <div className="space-y-5 px-5">
          <div className="flex flex-col gap-1.5">
            <label
              htmlFor="automation-custom-interval"
              className="text-ui-base leading-5 tracking-[-0.18px] text-foreground"
            >
              {intl.formatMessage({ id: "automations.customRepeat.frequency" })}
            </label>
            <div className="grid grid-cols-2 gap-4">
              <div className="relative">
                <Input
                  id="automation-custom-interval"
                  type="number"
                  min={CUSTOM_REPEAT_INTERVAL_INPUT_MIN}
                  max={CUSTOM_REPEAT_INTERVAL_MAX}
                  step={1}
                  inputMode="numeric"
                  value={intervalInput}
                  aria-invalid={!isIntervalValid}
                  className="h-9 rounded-lg px-3 pr-10 text-mobile-input-safe leading-6 tracking-[-0.18px] [appearance:textfield] md:text-ui-base md:leading-5 [&::-webkit-inner-spin-button]:appearance-none [&::-webkit-outer-spin-button]:appearance-none"
                  data-testid={TID_AUTOMATION_CUSTOM_INTERVAL_SELECT}
                  onChange={(event) => {
                    const value = event.target.value;
                    // number 输入允许空值和科学计数法；保留空值便于编辑，
                    // 但只接收非负整数文本，避免将无效值写进 cron / scheduleRule。
                    if (value === "" || /^\d+$/.test(value)) setIntervalInput(value);
                  }}
                />
                {/* 原生 number spinner 在系统浏览器与 WebView 的尺寸、主题反馈不一致；
                    使用受控步进按钮，统一桌面与手机 Web 的点击样式。 */}
                <div className="absolute inset-y-px right-px flex w-8 flex-col overflow-hidden rounded-r-[7px] border-l border-input-border bg-input">
                  <button
                    type="button"
                    aria-label="+1"
                    title="+1"
                    data-testid={TID_AUTOMATION_CUSTOM_INTERVAL_INCREMENT}
                    disabled={!canIncrementInterval}
                    onClick={() => stepInterval(1)}
                    className="flex flex-1 items-center justify-center border-b border-input-border text-foreground-subtle transition-colors hover:bg-input-focused hover:text-foreground focus-visible:z-10 focus-visible:bg-input-focused focus-visible:outline-none disabled:pointer-events-none disabled:opacity-40"
                  >
                    <ChevronUp className="size-3" strokeWidth={2} aria-hidden="true" />
                  </button>
                  <button
                    type="button"
                    aria-label="-1"
                    title="-1"
                    data-testid={TID_AUTOMATION_CUSTOM_INTERVAL_DECREMENT}
                    disabled={!canDecrementInterval}
                    onClick={() => stepInterval(-1)}
                    className="flex flex-1 items-center justify-center text-foreground-subtle transition-colors hover:bg-input-focused hover:text-foreground focus-visible:z-10 focus-visible:bg-input-focused focus-visible:outline-none disabled:pointer-events-none disabled:opacity-40"
                  >
                    <ChevronDown className="size-3" strokeWidth={2} aria-hidden="true" />
                  </button>
                </div>
              </div>
              <Select
                value={unit}
                onValueChange={(value) => {
                  const nextUnit = value as CustomRepeatUnit;
                  setUnit(nextUnit);
                  if (nextUnit === "yearly") setMonthDays([new Date().getDate()]);
                }}
              >
                <SelectTrigger
                  className="h-9 w-full rounded-[8px] px-3 text-ui-base leading-5 tracking-[-0.18px] hover:bg-input/80 data-[state=open]:border-input-border-hover data-[state=open]:bg-input/80"
                  data-testid={TID_AUTOMATION_CUSTOM_UNIT_SELECT}
                  indicator={<CustomRepeatSelectIndicator />}
                >
                  <SelectValue />
                </SelectTrigger>
                <SelectContent
                  position="popper"
                  align="start"
                  side="bottom"
                  sideOffset={4}
                  collisionPadding={8}
                  className={CUSTOM_REPEAT_SELECT_CONTENT_CLASS}
                >
                  <SelectItem
                    value="minute"
                    className={CUSTOM_REPEAT_SELECT_ITEM_CLASS}
                    data-testid={testId(TID_AUTOMATION_CUSTOM_UNIT_OPTION, "minute")}
                  >
                    {intl.formatMessage({
                      id: "automations.customRepeat.unit.minute",
                    })}
                  </SelectItem>
                  <SelectItem
                    value="hourly"
                    className={CUSTOM_REPEAT_SELECT_ITEM_CLASS}
                    data-testid={testId(TID_AUTOMATION_CUSTOM_UNIT_OPTION, "hourly")}
                  >
                    {intl.formatMessage({
                      id: "automations.customRepeat.unit.hour",
                    })}
                  </SelectItem>
                  <SelectItem
                    value="daily"
                    data-testid={testId(TID_AUTOMATION_CUSTOM_UNIT_OPTION, "daily")}
                  >
                    {intl.formatMessage({
                      id: "automations.customRepeat.unit.day",
                    })}
                  </SelectItem>
                  <SelectItem
                    value="weekly"
                    data-testid={testId(TID_AUTOMATION_CUSTOM_UNIT_OPTION, "weekly")}
                  >
                    {intl.formatMessage({
                      id: "automations.customRepeat.unit.week",
                    })}
                  </SelectItem>
                  <SelectItem
                    value="monthly"
                    data-testid={testId(TID_AUTOMATION_CUSTOM_UNIT_OPTION, "monthly")}
                  >
                    {intl.formatMessage({
                      id: "automations.customRepeat.unit.month",
                    })}
                  </SelectItem>
                  <SelectItem
                    value="yearly"
                    data-testid={testId(TID_AUTOMATION_CUSTOM_UNIT_OPTION, "yearly")}
                  >
                    {intl.formatMessage({
                      id: "automations.customRepeat.unit.year",
                    })}
                  </SelectItem>
                </SelectContent>
              </Select>
            </div>
          </div>

          {unit === "weekly" ? (
            <div className="grid grid-cols-7 gap-2">
              {WEEKDAY_ORDER.map((day) => {
                const active = weekdays.includes(day);
                return (
                  <button
                    key={day}
                    type="button"
                    onClick={() => {
                      if (active && weekdays.length === 1) return;
                      setWeekdays(
                        active
                          ? weekdays.filter((candidate) => candidate !== day)
                          : [...weekdays, day],
                      );
                    }}
                    className={cn(
                      "flex h-9 items-center justify-center rounded-md border text-ui-base",
                      active
                        ? "border-primary bg-primary text-primary-foreground"
                        : "border-border hover:bg-surface-hover",
                    )}
                  >
                    {intl.formatMessage({ id: `automations.weekday.${day}` })}
                  </button>
                );
              })}
            </div>
          ) : null}

          {unit === "monthly" ? (
            <div className="space-y-3">
              <div className="flex items-center justify-between gap-3">
                <span className="text-ui-base text-foreground">
                  {intl.formatMessage({ id: "automations.customRepeat.rule" })}
                </span>
                <Select
                  value={monthlyMode}
                  onValueChange={(value) =>
                    setMonthlyMode(value as CronBuilderState["customMonthlyMode"])
                  }
                >
                  <SelectTrigger
                    className="h-9 w-32 rounded-[8px] px-3 text-ui-base hover:bg-input/80 data-[state=open]:border-input-border-hover data-[state=open]:bg-input/80"
                    indicator={<CustomRepeatSelectIndicator />}
                  >
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent
                    position="popper"
                    align="start"
                    side="bottom"
                    sideOffset={4}
                    collisionPadding={8}
                    className={CUSTOM_REPEAT_SELECT_CONTENT_CLASS}
                  >
                    <SelectItem value="date" className={CUSTOM_REPEAT_SELECT_ITEM_CLASS}>
                      {intl.formatMessage({
                        id: "automations.customRepeat.byDate",
                      })}
                    </SelectItem>
                    <SelectItem value="weekday" className={CUSTOM_REPEAT_SELECT_ITEM_CLASS}>
                      {intl.formatMessage({
                        id: "automations.customRepeat.byWeekday",
                      })}
                    </SelectItem>
                  </SelectContent>
                </Select>
              </div>
              {monthlyMode === "date" ? (
                <div className="grid grid-cols-10 gap-2.5">
                  {Array.from({ length: 31 }, (_, index) => index + 1).map((day) => {
                    const active = monthDays.includes(day);
                    return (
                      <button
                        key={day}
                        type="button"
                        onClick={() => {
                          if (active && monthDays.length === 1) return;
                          setMonthDays(
                            active
                              ? monthDays.filter((candidate) => candidate !== day)
                              : [...monthDays, day],
                          );
                        }}
                        className={cn(
                          "flex h-7 w-full items-center justify-center rounded-[8px] border text-ui-sm",
                          active
                            ? "border-primary bg-primary text-primary-foreground"
                            : "border-border hover:bg-surface-hover",
                        )}
                      >
                        {day}
                      </button>
                    );
                  })}
                </div>
              ) : (
                <div className="grid grid-cols-7 gap-2">
                  {WEEKDAY_ORDER.map((day) => {
                    const active = weekdays.includes(day);
                    return (
                      <button
                        key={day}
                        type="button"
                        onClick={() => setWeekdays([day])}
                        className={cn(
                          "flex h-9 items-center justify-center rounded-md border text-ui-base",
                          active
                            ? "border-primary bg-primary text-primary-foreground"
                            : "border-border hover:bg-surface-hover",
                        )}
                      >
                        {intl.formatMessage({
                          id: `automations.weekday.${day}`,
                        })}
                      </button>
                    );
                  })}
                </div>
              )}
            </div>
          ) : null}

          <div className="flex flex-col gap-1.5">
            <span className="text-ui-base leading-5 tracking-[-0.18px] text-foreground">
              {intl.formatMessage({ id: "automations.customRepeat.ends" })}
            </span>
            <div className="flex flex-wrap items-center gap-4">
              <button
                type="button"
                onClick={() => setEnds(false)}
                className="flex h-9 items-center gap-2 rounded-[8px] px-2 text-ui-base leading-5 tracking-[-0.18px] transition-colors hover:bg-surface-hover"
              >
                <span className="flex size-5 items-center justify-center">
                  <span
                    className={cn(
                      "flex size-4 items-center justify-center rounded-full border-[1.33px]",
                      !ends ? "border-[#4099FF] bg-[#4099FF]" : "border-border",
                    )}
                  >
                    {!ends ? <span className="size-1.5 rounded-full bg-white" /> : null}
                  </span>
                </span>
                {intl.formatMessage({
                  id: "automations.customRepeat.neverEnds",
                })}
              </button>
              <button
                type="button"
                onClick={() => setEnds(true)}
                className="flex h-9 items-center gap-2 rounded-[8px] px-2 text-ui-base leading-5 tracking-[-0.18px] transition-colors hover:bg-surface-hover"
              >
                <span className="flex size-5 items-center justify-center">
                  <span
                    className={cn(
                      "flex size-4 items-center justify-center rounded-full border-[1.33px]",
                      ends ? "border-[#4099FF] bg-[#4099FF]" : "border-border",
                    )}
                  >
                    {ends ? <span className="size-1.5 rounded-full bg-white" /> : null}
                  </span>
                </span>
                {intl.formatMessage({
                  id: "automations.customRepeat.endsOption",
                })}
              </button>
            </div>
            {/* 修复原因：原生 date input 会在暗色主题中弹出不可控的系统白色月历。 */}
            <EndDatePicker
              value={endDate}
              min={toDateInputValue(Date.now())}
              disabled={!ends}
              intl={intl}
              onChange={setEndDate}
            />
          </div>
        </div>

        <DialogFooter className="gap-3 px-5 pb-5 pt-5">
          <DialogClose asChild>
            <Button
              type="button"
              variant="outline"
              className="h-9 rounded-[8px] px-4 text-ui-base font-medium leading-5 tracking-[-0.18px] hover:border-border-hover hover:bg-input/50"
            >
              {intl.formatMessage({ id: "common.cancel" })}
            </Button>
          </DialogClose>
          <Button
            type="button"
            className="h-9 rounded-[8px] px-4 text-ui-base font-medium leading-5 tracking-[-0.18px] hover:bg-primary/80"
            data-testid={TID_AUTOMATION_CUSTOM_CONFIRM}
            disabled={!isIntervalValid || (ends && !localDateEndTimestamp(endDate))}
            onClick={() => {
              onConfirm({
                interval,
                unit,
                weekdays,
                monthDays,
                monthlyMode,
                ...(ends ? { endAt: localDateEndTimestamp(endDate) } : {}),
              });
              onOpenChange(false);
            }}
          >
            {intl.formatMessage({ id: "common.confirm" })}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

export interface AutomationEditSubmit {
  input: CreateAutomationInput | UpdateAutomationInput;
  /** 目标项目(创建时可能不同于当前列表项目)。 */
  workspacePath: string;
  workspaceIdentity?: string;
}

export interface AutomationEditViewProps {
  /** null = 新建；否则编辑。 */
  editing: ZCodeAutomation | null;
  /** 新建预填(来自 More ideas 模板)。 */
  initialDraft?: { title: string; cronExpr: string; prompt: string } | null;
  /** 会话右键菜单带来的默认标题：会话标题；空则回落新建默认值。 */
  initialTitle?: string;
  /** 会话右键菜单带来的承载会话：只预选「目标会话」，调度仍按空白新建。 */
  initialTargetTaskId?: string;
  /** 当前列表所在项目,作为新建的默认目标项目。 */
  defaultWorkspacePath: string;
  defaultWorkspaceIdentity?: string;
  /** 编辑态行的来源环境 key；local 且目标为远端 = 旧版行（保存后迁移）。 */
  editingOriginKey?: string | null;
  /** 各环境当前行数（按库计数）：新建上限按目标环境判断，不用合并总数。 */
  automationCountsByEnvironment?: Readonly<Record<string, number>>;
  onManageModels?: () => void;
  saving: boolean;
  onSubmit: (params: AutomationEditSubmit) => Promise<boolean>;
  onBack: () => void;
  /** 编辑态:立即运行 / 启停 / 删除。 */
  onRunNow?: (automation: ZCodeAutomation) => Promise<void> | void;
  onToggle?: (automation: ZCodeAutomation, enabled: boolean) => void;
  onDelete?: (automation: ZCodeAutomation) => void;
  /** History tab 运行历史。 */
  runsEntry?: AutomationRunsEntry;
  onLoadRuns?: () => void;
  onDeleteRun?: (runId: string) => void;
  onOpenSession?: (sessionId: string) => void;
}

export async function saveAndRunAutomation(
  save: () => Promise<boolean>,
  run: () => Promise<void> | void,
): Promise<boolean> {
  if (!(await save())) return false;
  await run();
  return true;
}

function defaultBuilder(): CronBuilderState {
  return {
    frequency: "daily",
    hour: 9,
    minute: 0,
    weekdays: [1],
    dayOfMonth: 1,
    rawExpr: "0 9 * * *",
    customInterval: 1,
    customUnit: "daily",
    customWeekdays: [1],
    customMonthDays: [1],
    customMonth: new Date().getMonth() + 1,
    customMonthlyMode: "date",
  };
}

function initialBuilder(
  editing: ZCodeAutomation | null,
  initialDraft?: { title: string; cronExpr: string; prompt: string } | null,
): CronBuilderState {
  if (!editing) {
    return initialDraft ? parseCronToBuilder(initialDraft.cronExpr) : defaultBuilder();
  }

  const parsedBuilder = parseCronToBuilder(editing.cronExpr);
  if (!editing.scheduleRule) return parsedBuilder;

  // 一次性任务（recurring=false 且上限 1）在表单里是「重复=不重复」+ 具体开始时刻，
  // 不能回显成「自定义」再让用户重选一遍频率。
  const isOneShot = editing.recurring === false && (editing.maxRuns ?? 1) <= 1;
  const ruleStartAt = editing.scheduleRule.startAt ?? editing.scheduleRule.anchorAt;
  if (isOneShot) {
    return {
      ...parsedBuilder,
      frequency: "none",
      hour: editing.scheduleRule.hour,
      minute: editing.scheduleRule.minute,
      startDate: toDateInputValue(ruleStartAt),
    };
  }

  return {
    ...parsedBuilder,
    frequency: "custom",
    hour: editing.scheduleRule.hour,
    minute: editing.scheduleRule.minute,
    startDate: editing.scheduleRule.startAt
      ? toDateInputValue(editing.scheduleRule.startAt)
      : parsedBuilder.startDate,
    customInterval: editing.scheduleRule.interval,
    customUnit: editing.scheduleRule.unit,
    customWeekdays: editing.scheduleRule.weekdays ?? [1],
    customMonthDays: editing.scheduleRule.monthDays ?? [1],
    customMonth:
      editing.scheduleRule.months?.[0] ?? new Date(editing.scheduleRule.anchorAt).getMonth() + 1,
    customMonthlyMode: editing.scheduleRule.monthlyMode ?? "date",
  };
}

// ---- 运行历史状态映射(与 AutomationRunsDialog 保持一致) ----
type RunStatusKind = "running" | "succeeded" | "failed" | "stopped" | "skipped";
function resolveRunStatus(run: ZCodeAutomationRun): RunStatusKind {
  if (run.dispatchStatus === "skipped") return "skipped";
  if (run.dispatchStatus === "failed_to_dispatch") return "failed";
  switch (run.outcome) {
    case "succeeded":
      return "succeeded";
    case "failed":
      return "failed";
    case "stopped":
      return "stopped";
    default:
      return "running";
  }
}
// 运行状态用「圆点 + 彩色文字」呈现（Scheduled 历史表密度规格）。
const RUN_STATUS_DOT_CLASS: Record<RunStatusKind, string> = {
  running: "bg-primary",
  succeeded: "bg-success",
  failed: "bg-destructive",
  stopped: "bg-foreground-subtlest",
  skipped: "bg-warning",
};
const RUN_STATUS_TEXT_CLASS: Record<RunStatusKind, string> = {
  running: "text-primary",
  succeeded: "text-success",
  failed: "text-destructive",
  stopped: "text-foreground-subtle",
  skipped: "text-warning",
};

const AUTOMATION_STATUS_DOT_CLASS: Record<AutomationStatusKind, string> = {
  active: "bg-success",
  paused: "bg-warning",
  failed: "bg-destructive",
  completed: "bg-foreground-subtlest",
};

function normalizeAutomationScheduleRule(
  rule: ZCodeAutomationScheduleRule | null | undefined,
): Record<string, unknown> | null {
  if (!rule) return null;
  return {
    unit: rule.unit,
    interval: rule.interval,
    hour: rule.hour,
    minute: rule.minute,
    anchorAt: rule.anchorAt,
    weekdays: rule.weekdays ?? [],
    monthDays: rule.monthDays ?? [],
    months: rule.months ?? [],
    monthlyMode: rule.monthlyMode ?? "date",
  };
}

export function AutomationEditView({
  editing,
  initialDraft,
  initialTitle,
  initialTargetTaskId,
  defaultWorkspacePath,
  defaultWorkspaceIdentity,
  editingOriginKey,
  automationCountsByEnvironment,
  onManageModels,
  saving,
  onSubmit,
  onBack,
  onRunNow,
  onToggle,
  onDelete,
  runsEntry,
  onLoadRuns,
  onDeleteRun,
  onOpenSession,
}: AutomationEditViewProps) {
  const { intl } = useZCodeIntl();
  const clientNamespace = useComposerClientNamespace();
  const confirmDialog = useConfirmDialog();
  // 已知环境端点复用面板同一来源（含当前 tab 的补充端点）：目标环境离线时禁止提交，
  // 旧版行给出迁移说明。
  const environments = useAutomationEnvironments({
    workspacePath: defaultWorkspacePath,
    workspaceIdentity: defaultWorkspaceIdentity,
  });
  const [tab, setTab] = useState<AutomationSettingsHistoryTab>("settings");
  const [runsPage, setRunsPage] = useState(1);
  const onLoadRunsRef = useRef(onLoadRuns);
  const saveAndRunPendingRef = useRef(false);
  const [saveAndRunPending, setSaveAndRunPending] = useState(false);
  const localizedDefaultCreateTitle = intl.formatMessage({
    id: "automations.edit.titlePlaceholder",
  });
  const previousLocalizedDefaultTitleRef = useRef(localizedDefaultCreateTitle);
  const titleTouchedRef = useRef(false);
  const [title, setTitle] = useState("");
  const [prompt, setPrompt] = useState("");
  const [model, setModel] = useState<string>("");
  const modelSelection = useRef("");
  const [mode, setMode] = useState<string>(AUTOMATION_DEFAULT_MODE);
  const modeRef = useRef(AUTOMATION_DEFAULT_MODE);
  const modeManuallyChangedRef = useRef(false);
  const [thoughtLevel, setThoughtLevel] = useState<string>("");
  const thoughtLevelRef = useRef("");
  const modelManuallyChangedRef = useRef(false);
  const thoughtManuallyChangedRef = useRef(false);
  const thoughtTriggerRef = useRef<HTMLSpanElement | null>(null);
  // 不能首帧先渲染默认的“每天 09:00”、再由 effect 回填持久化调度。
  // 子级调度控件会先注册 value 回调，从而把默认值误记成 dirty baseline；编辑态必须首帧即使用真实值。
  const [builder, setBuilder] = useState<CronBuilderState>(() =>
    initialBuilder(editing, initialDraft),
  );
  // 新建任务默认不带日程，通过「Add schedule」显式添加；移除后未补齐标红提示。
  const [scheduleRemoved, setScheduleRemoved] = useState(!editing && !initialDraft);
  const [validationErrors, setValidationErrors] = useState<
    ReadonlySet<AutomationEditRequiredField>
  >(() => new Set());
  // 执行截止单独告警：必填字段走 validationErrors，截止是「可空但必须未来」的字段类。
  const [deadlineError, setDeadlineError] = useState(false);
  const [customRepeatOpen, setCustomRepeatOpen] = useState(false);
  // 「调度选项」弹窗只编辑开始/结束/补跑；频率与时间仍在主行，避免两处都能改同一份事实。
  const [scheduleOptionsOpen, setScheduleOptionsOpen] = useState(false);
  // 删除调度前的完整草稿快照：撤销是纯内存恢复，不写库、不触发确认框。
  const removedScheduleSnapshotRef = useRef<{
    builder: CronBuilderState;
    endAt: number | undefined;
    maxRunsInput: string;
    catchUpMissed: boolean;
  } | null>(null);
  const [touchedFields, setTouchedFields] = useState<ReadonlySet<AutomationEditDirtyField>>(
    () => new Set(),
  );
  const currentEditSignaturesRef = useRef<AutomationEditFieldSignatures | null>(null);
  const touchedFieldBaselinesRef = useRef<Partial<AutomationEditFieldSignatures>>({});
  const [endAt, setEndAt] = useState<number | undefined>(() => editing?.endAt);
  // 结束条件之「最多运行 N 次」：空 = 不限（无限重复）。一次性任务固定 1 次，不显示该输入。
  const [maxRunsInput, setMaxRunsInput] = useState(() =>
    editing?.maxRuns !== undefined ? String(editing.maxRuns) : "",
  );
  // 任务级「错过也补跑」：到点时电脑关着/App 没开，开机后是否补跑一次。
  const [catchUpMissed, setCatchUpMissed] = useState(() => editing?.catchUpMissed === true);
  // 「设为会话目标」段：执行截止（墙钟 ms，未来）、目标描述、承载会话（可选，不选=触发时新建会话）。
  const [deadlineMs, setDeadlineMs] = useState<number | undefined>(() => editing?.deadlineMs);
  const [objective, setObjective] = useState(() => editing?.objective ?? "");
  const [targetTaskId, setTargetTaskId] = useState<string | undefined>(
    () => editing?.targetTaskId ?? initialTargetTaskId,
  );
  // 目标项目 key(仅新建时可改;编辑锁定为 automation 所属项目)。
  const [workspaceKey, setWorkspaceKey] = useState<string | null>(null);

  // 目标候选 = 本机项目 + 在线远端项目（带 workspaceIdentity）。行跟着目标环境走：
  // 选中远端项目就会写远端库；离线远端项目不进候选，避免提交到必然写作失败的环境。
  const selectableWorkspaceOptions = useAutomationProjectOptions({ includeRemote: true });
  const resolveProjectDisplay = useAutomationProjectDisplayResolver();
  const editingWorkspaceOption = editing
    ? (findAutomationWorkspaceOptionByKey(
        selectableWorkspaceOptions,
        resolveAutomationWorkspaceSelectionKey(editing),
      ) ??
      // 历史行没有 projectId/hostId，选择键只有 workspace key，与带 projectId 的候选对不上；
      // 按 path + identity 找回同一候选，编辑页才能回填正确项目名（而不是退回路径猜测）。
      findAutomationWorkspaceOptionForWorkspace(selectableWorkspaceOptions, editing))
    : undefined;
  // 编辑态项目标签：候选命中用候选名；候选未加载/项目离线时按行上的 (hostId, projectId)
  // 从目录缓存取项目名，最后才退回路径名。禁止把远端身份串当项目名。
  const editingWorkspaceLabel = editing
    ? (editingWorkspaceOption?.label ??
      (resolveProjectDisplay(editing).label || workspaceLabelFromPath(editing.workspacePath)))
    : "";
  const workspaceOptions = useMemo<AutomationWorkspaceOption[]>(
    () =>
      editing
        ? [
            {
              workspacePath: editing.workspacePath,
              workspaceIdentity: editing.workspaceIdentity,
              projectId: editing.projectId,
              hostId: editing.hostId,
              label: editingWorkspaceLabel,
            },
          ]
        : selectableWorkspaceOptions,
    [editing, editingWorkspaceLabel, selectableWorkspaceOptions],
  );
  const workspaceOptionsRef = useRef(workspaceOptions);
  workspaceOptionsRef.current = workspaceOptions;

  // 打开/切换编辑对象时重置表单。
  useEffect(() => {
    setTab("settings");
    setRunsPage(1);
    // 切换编辑对象时关闭「调度选项」弹窗，避免弹窗里残留上一个任务的开始/结束设置。
    setScheduleOptionsOpen(false);
    setTouchedFields(new Set());
    setValidationErrors(new Set());
    touchedFieldBaselinesRef.current = {};
    // 切换编辑对象时清空撤销快照，避免「新建任务」误用上一个任务删除前的调度。
    removedScheduleSnapshotRef.current = null;
    if (editing) {
      setScheduleRemoved(false);
      titleTouchedRef.current = false;
      modeManuallyChangedRef.current = false;
      modelManuallyChangedRef.current = false;
      thoughtManuallyChangedRef.current = false;
      setTitle(editing.title);
      setPrompt(editing.prompt);
      const editingModel = editing.modelSelection
        ? encodeCustomModelValue(editing.modelSelection.providerId, editing.modelSelection.modelId)
        : "";
      const editingThoughtLevel = editing.modelSelection?.options?.reasoningLevel?.trim() ?? "";
      modelSelection.current = editingModel;
      thoughtLevelRef.current = editingThoughtLevel;
      setModel(editingModel);
      const editingMode = editing.mode?.trim() || AUTOMATION_DEFAULT_MODE;
      modeRef.current = editingMode;
      setMode(editingMode);
      setThoughtLevel(editingThoughtLevel);
      setBuilder(initialBuilder(editing, initialDraft));
      setEndAt(editing.endAt);
      setDeadlineMs(editing.deadlineMs);
      setObjective(editing.objective ?? "");
      setTargetTaskId(editing.targetTaskId);
      setWorkspaceKey(resolveAutomationWorkspaceSelectionKey(editing));
    } else {
      setScheduleRemoved(!initialDraft);
      // 新建页的默认标题可随 locale 更新；模板标题、会话预填标题仍属于用户明确上下文的内容。
      titleTouchedRef.current = false;
      modeManuallyChangedRef.current = false;
      modelManuallyChangedRef.current = false;
      thoughtManuallyChangedRef.current = false;
      setTitle(
        resolveAutomationCreateInitialTitle({
          draftTitle: initialDraft?.title,
          initialTitle,
          defaultTitle: localizedDefaultCreateTitle,
        }),
      );
      setPrompt(initialDraft?.prompt ?? "");
      modelSelection.current = "";
      setModel("");
      modeRef.current = AUTOMATION_DEFAULT_MODE;
      thoughtLevelRef.current = "";
      setMode(AUTOMATION_DEFAULT_MODE);
      setThoughtLevel("");
      setBuilder(initialBuilder(editing, initialDraft));
      setEndAt(undefined);
      setDeadlineMs(undefined);
      setObjective("");
      setTargetTaskId(initialTargetTaskId);
      setWorkspaceKey(
        reconcileAutomationWorkspaceSelectionKey(
          workspaceOptionsRef.current,
          null,
          {
            workspacePath: defaultWorkspacePath,
            workspaceIdentity: defaultWorkspaceIdentity,
          },
          "none",
        ),
      );
    }
  }, [
    editing,
    initialDraft,
    initialTitle,
    initialTargetTaskId,
    defaultWorkspacePath,
    defaultWorkspaceIdentity,
  ]);

  useEffect(() => {
    const nextTitle = resolveLocalizedAutomationCreateTitle({
      currentTitle: title,
      // 会话预填标题与模板草稿同属业务数据，切换语言时同样不能被覆盖。
      hasInitialDraft: Boolean(initialDraft) || Boolean(initialTitle),
      isEditing: Boolean(editing),
      nextDefaultTitle: localizedDefaultCreateTitle,
      previousDefaultTitle: previousLocalizedDefaultTitleRef.current,
      titleTouched: titleTouchedRef.current,
    });
    previousLocalizedDefaultTitleRef.current = localizedDefaultCreateTitle;
    if (nextTitle !== title) {
      setTitle(nextTitle);
    }
  }, [editing, initialDraft, initialTitle, localizedDefaultCreateTitle, title]);

  useEffect(() => {
    if (editing) return;
    // 新建态的选择只能落在当前有效候选里：首选仍然有效就保留，否则明确置空（fallback "none"）。
    // 曾静默回落到 options[0]，让远端 tab 的新建任务被改写成第一个本地项目 —— 数据落错地方。
    setWorkspaceKey((currentWorkspaceKey) =>
      reconcileAutomationWorkspaceSelectionKey(
        workspaceOptions,
        currentWorkspaceKey,
        {
          workspacePath: defaultWorkspacePath,
          workspaceIdentity: defaultWorkspaceIdentity,
        },
        "none",
      ),
    );
  }, [defaultWorkspaceIdentity, defaultWorkspacePath, editing, workspaceOptions]);

  // 执行截止的日期/时刻分解：未设截止时给出「下一小时」作为初始候选，避免选中今天后误判过期。
  const deadlineFallbackTime = deadlineMs ? null : new Date(Date.now() + 60 * 60 * 1_000);
  const deadlineHour = deadlineMs
    ? new Date(deadlineMs).getHours()
    : (deadlineFallbackTime?.getHours() ?? 0);
  const deadlineMinute = deadlineMs
    ? new Date(deadlineMs).getMinutes()
    : (deadlineFallbackTime?.getMinutes() ?? 0);
  const setDeadlineFromParts = useCallback((dateValue: string, hour: number, minute: number) => {
    // dateValue 形如 YYYY-MM-DD（EndDatePicker 输出），按 "-" 拆分组装本地时间戳。
    const dateParts = dateValue.split("-");
    if (dateParts.length !== 3) return;
    const timestamp = new Date(
      Number(dateParts[0]),
      Number(dateParts[1]) - 1,
      Number(dateParts[2]),
      hour,
      minute,
      0,
      0,
    ).getTime();
    if (Number.isNaN(timestamp)) return;
    setDeadlineMs(timestamp);
    setDeadlineError(false);
  }, []);

  const markFieldTouched = useCallback((field: AutomationEditDirtyField) => {
    if (touchedFieldBaselinesRef.current[field] === undefined) {
      touchedFieldBaselinesRef.current[field] = currentEditSignaturesRef.current?.[field];
    }
    setTouchedFields((previous) => {
      if (previous.has(field)) return previous;
      const next = new Set(previous);
      next.add(field);
      return next;
    });
  }, []);

  const clearRequiredFieldValidation = useCallback((field: AutomationEditRequiredField) => {
    setValidationErrors((current) => clearAutomationEditRequiredFieldError(current, field));
  }, []);

  const handleRemoveSchedule = useCallback(() => {
    removedScheduleSnapshotRef.current = { builder, endAt, maxRunsInput, catchUpMissed };
    markFieldTouched("schedule");
    setScheduleRemoved(true);
    // 删除计划后 cronExpr 为空即纯模板形态，属合法任务定义，不再需要清字段校验。
    logger.debug("[AutomationEditView] 删除计划草稿", {
      automationId: editing?.automationId ?? null,
      validationVisible: false,
    });
  }, [builder, catchUpMissed, editing?.automationId, endAt, markFieldTouched, maxRunsInput]);

  // 撤销移除：恢复删除前的调度草稿并重新标记已修改，保存前仍只停留在表单层。
  const handleUndoScheduleRemoval = useCallback(() => {
    const snapshot = removedScheduleSnapshotRef.current;
    if (snapshot) {
      markFieldTouched("schedule");
      setBuilder(snapshot.builder);
      setEndAt(snapshot.endAt);
      setMaxRunsInput(snapshot.maxRunsInput);
      setCatchUpMissed(snapshot.catchUpMissed);
    }
    setScheduleRemoved(false);
  }, [markFieldTouched]);

  useEffect(() => {
    onLoadRunsRef.current = onLoadRuns;
  }, [onLoadRuns]);

  // 切到 History tab(编辑态)时加载运行历史，并在停留期间轻量刷新。
  // cron run/outcome 由 scheduler/host 异步写入；只加载一次会让用户看到会话已结束但历史仍为空。
  // onLoadRuns 由父组件 inline 传入，不能作为依赖，否则每次 runsCache 更新都会重启 effect 形成请求循环。
  useEffect(() => {
    if (tab !== "history" || !editing) {
      return;
    }
    onLoadRunsRef.current?.();
    const timer = window.setInterval(() => {
      onLoadRunsRef.current?.();
    }, 5_000);
    return () => window.clearInterval(timer);
  }, [tab, editing?.automationId]);

  const isSessionCreatedAutomation = resolveIsSessionCreatedAutomation(editing);
  // 会话来源但无法由 UI 安全回显的旧 cron 保持只读；用户显式重设后以持久化标记退出该路径。
  const preserveSessionCreatedSchedule =
    isSessionCreatedAutomation &&
    !editing?.scheduleEditedByUser &&
    Boolean(editing && !canVisualizeCronInAutomationEditor(editing.cronExpr)) &&
    !touchedFields.has("schedule");
  const cronExpr = useMemo(
    () =>
      scheduleRemoved
        ? ""
        : preserveSessionCreatedSchedule
          ? (editing?.cronExpr ?? "")
          : buildCronExpr(builder),
    [builder, editing?.cronExpr, preserveSessionCreatedSchedule, scheduleRemoved],
  );
  // 第二行摘要：只描述非默认设置（开始日期/最多次数/结束日期/补跑），规则部分复用 cron builder 文案。
  const scheduleSummary = useMemo(
    () => describeAutomationScheduleSummary(builder, endAt, maxRunsInput, catchUpMissed, intl),
    [builder, catchUpMissed, endAt, intl, maxRunsInput],
  );
  // 时区口径不再常驻主行（挤压横向空间且对一次性任务无意义），改为时间控件的悬停提示。
  const scheduleTimezoneLabel = useMemo(
    () =>
      intl.formatMessage(
        { id: "automations.schedule.timezone.local" },
        { offset: formatGmtOffset() },
      ),
    [intl],
  );
  const selectedWorkspace: AutomationWorkspaceOption | null =
    findAutomationWorkspaceOptionByKey(workspaceOptions, workspaceKey) ??
    (editing
      ? {
          workspacePath: editing.workspacePath,
          workspaceIdentity: editing.workspaceIdentity,
          projectId: editing.projectId,
          hostId: editing.hostId,
          label: editingWorkspaceLabel,
        }
      : null);
  // 新建态无有效项目时保留空目标，避免模型配置读取悄悄回退到 conversation/default workspace。
  const selectedWorkspacePath = selectedWorkspace?.workspacePath ?? "";
  const selectedWorkspaceIdentity = selectedWorkspace?.workspaceIdentity;
  // 与新建对话同一 scope 口径：同一个项目、同一环境里的偏好才互相带出。
  const composerScope = useMemo<ComposerScope>(
    () =>
      resolveComposerScope(
        selectedWorkspace?.projectId,
        selectedWorkspaceIdentity,
        clientNamespace,
      ),
    [clientNamespace, selectedWorkspace?.projectId, selectedWorkspaceIdentity],
  );

  // 目标项目所属环境：离线时禁止提交并说明原因（D7）。环境 key 由 identity 的 host 段决定。
  const selectedEnvironmentKey = selectedWorkspace
    ? resolveAutomationEnvironmentKey({
        workspacePath: selectedWorkspacePath,
        workspaceIdentity: selectedWorkspaceIdentity,
      })
    : null;
  const selectedEnvironment = selectedWorkspace
    ? resolveAutomationEnvironmentForWorkspace(environments, {
        workspacePath: selectedWorkspacePath,
        workspaceIdentity: selectedWorkspaceIdentity,
      })
    : undefined;
  const selectedEnvironmentLabel = selectedEnvironment
    ? selectedEnvironment.kind === "local"
      ? intl.formatMessage({ id: "automations.environment.local" })
      : selectedEnvironment.label
    : (selectedWorkspaceIdentity ?? selectedWorkspacePath);
  // 远端目标没有对应端点（项目已从目录移除/尚未收录）同样视为不可用，不伪造在线。
  const targetEnvironmentOffline =
    Boolean(selectedWorkspace) &&
    (selectedWorkspaceIdentity ? !selectedEnvironment || !selectedEnvironment.online : false);
  const targetEnvironmentCount = selectedEnvironmentKey
    ? (automationCountsByEnvironment?.[selectedEnvironmentKey] ?? 0)
    : 0;
  const targetCreateLimitReached =
    !editing && Boolean(selectedWorkspace) && targetEnvironmentCount >= AUTOMATION_CREATE_LIMIT;
  // 旧版行：行在本机库、目标已是远端环境；保存时由 store 先写目标环境、成功后再删本机旧行。
  const editingTargetEnvironmentKey = editing
    ? resolveAutomationEnvironmentKey(editing)
    : AUTOMATION_LOCAL_ENVIRONMENT_KEY;
  const legacyMigrationTarget =
    Boolean(editing) &&
    editingOriginKey === AUTOMATION_LOCAL_ENVIRONMENT_KEY &&
    editingTargetEnvironmentKey !== AUTOMATION_LOCAL_ENVIRONMENT_KEY;
  const legacyMigrationEnvironment = legacyMigrationTarget
    ? environments.find((environment) => environment.key === editingTargetEnvironmentKey)
    : undefined;
  const legacyMigrationDeviceLabel =
    legacyMigrationEnvironment?.kind === "local"
      ? intl.formatMessage({ id: "automations.environment.local" })
      : (legacyMigrationEnvironment?.label ?? editing?.workspacePath ?? "");

  // 模型目录、会话候选属于「目标项目所在 Host」的执行事实：先定 target，再按 target 取通道。
  // 禁止「当前 tab 的 services + 参数里塞别的 workspacePath」——远端 tab 里选本机项目时，
  // 那会把本机路径发给云机 host（ADR 0005 第 2 条）。
  const selectionOwner = useWorkspaceServicesResolution(
    selectedWorkspacePath || null,
    selectedWorkspace?.remoteSessionId,
    selectedWorkspaceIdentity,
    selectedWorkspace?.remoteTarget,
  );
  const targetAgentService = selectionOwner.services.zcodeAgentService;

  // 「执行会话」候选：随目标项目读取既有会话（只读查询，不拉起 runtime）。
  // 表单测试会 mock 掉 listSessions，这里用 promise 链把同步缺失转成可捕获的拒绝。
  const [sessionOptions, setSessionOptions] = useState<ZCodeSessionInfo[] | null>(null);
  const [sessionsLoading, setSessionsLoading] = useState(false);
  useEffect(() => {
    if (!selectedWorkspacePath) return;
    let cancelled = false;
    setSessionsLoading(true);
    Promise.resolve()
      .then(() =>
        targetAgentService.listSessions({
          workspacePath: selectedWorkspacePath,
          ...(selectedWorkspaceIdentity ? { workspaceIdentity: selectedWorkspaceIdentity } : {}),
        }),
      )
      .then((result) => {
        if (cancelled) return;
        setSessionOptions(result);
      })
      .catch((error: unknown) => {
        if (cancelled) return;
        logger.warn("[automations] list sessions failed", {
          error: error instanceof Error ? error.message : String(error),
        });
        setSessionOptions([]);
      })
      .finally(() => {
        if (!cancelled) setSessionsLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [selectedWorkspaceIdentity, selectedWorkspacePath, targetAgentService]);
  const originalSelection = useMemo(() => {
    if (!model) return null;
    const identity = parseModelPickerValue(model);
    return identity
      ? { ...identity, ...(thoughtLevel ? { options: { reasoningLevel: thoughtLevel } } : {}) }
      : null;
  }, [model, thoughtLevel]);
  // 模型候选属于当前表单目标 Host。项目切换时立即切换订阅；远程目标未连接时
  // 等待远端时保持 unavailable；本地空项目直接读取同 Host 模型目录，不创建假 cwd。
  const modelSelectionRead = useModelSelectionServiceView(
    selectionOwner.services.modelSelectionService,
    Boolean(selectedWorkspace) && selectionOwner.connectionKind !== "remote-waiting",
    selectedWorkspace ? "remote-waiting" : "missing-target",
    { selection: originalSelection },
  );
  const modelSelectionView =
    modelSelectionRead.state.status === "ready" ? modelSelectionRead.state.view : null;
  const automationRecent = useMemo(
    () =>
      editing
        ? null
        : readAutomationRecentChoice({
            workspacePath: selectedWorkspacePath,
            workspaceIdentity: selectedWorkspaceIdentity,
            scope: composerScope,
            view: modelSelectionView,
          }),
    [composerScope, editing, modelSelectionView, selectedWorkspaceIdentity, selectedWorkspacePath],
  );
  useEffect(() => {
    if (editing || modeManuallyChangedRef.current) return;
    const nextMode = automationRecent?.mode;
    if (!nextMode || nextMode === modeRef.current) return;
    modeRef.current = nextMode;
    setMode(nextMode);
  }, [automationRecent?.mode, editing]);
  const effectiveSelection = modelSelectionView?.effectiveSelection;
  // Start Plan 预约：View 解析不出可执行选择（effectiveSelection 为 null），但「待生效」不是
  // 失效——草稿展示与保存都回落到原始选择，不能因当前不可用而清空。
  const draftSelection = useMemo(
    () =>
      effectiveSelection ??
      (modelSelectionView?.selectionIssue === "start-plan-effective-later"
        ? originalSelection
        : null),
    [effectiveSelection, modelSelectionView, originalSelection],
  );
  const effectiveModelValue = draftSelection
    ? encodeCustomModelValue(draftSelection.providerId, draftSelection.modelId)
    : "";
  const effectiveReasoningLevel = draftSelection?.options?.reasoningLevel ?? "";
  const modelSelectGroups = useMemo(() => {
    if (!modelSelectionView) return [];
    return buildAutomationModelSelectGroups({
      selectedProvider: ZCODE_AGENT_PROVIDER,
      labels: {
        apiKeyLabel: intl.formatMessage({ id: "settings.modelProvider.apiKey" }),
        apiKeyBadgeLabel: intl.formatMessage({
          id: "settings.modelProvider.connectionMode.apiKeyBadge",
        }),
        codingPlanLabel: intl.formatMessage({
          id: "settings.modelProvider.connectionMode.codingPlan",
        }),
        codingPlanBadgeLabel: intl.formatMessage({
          id: "settings.modelProvider.connectionMode.codingPlanBadge",
        }),
        startPlanLabel: intl.formatMessage({
          id: "settings.modelProvider.connectionMode.startPlan",
        }),
        startPlanBadgeLabel: intl.formatMessage({
          id: "settings.modelProvider.connectionMode.startPlanBadge",
        }),
        teamPlanBadgeLabel: intl.formatMessage({
          id: "settings.modelProvider.connectionMode.teamPlanBadge",
        }),
        teamPlanFallbackLabel: intl.formatMessage({
          id: "settings.modelProvider.connectionMode.teamPlan",
        }),
        startPlanEffectiveLaterBadge: ({ effectiveAt }) =>
          intl.formatMessage(
            { id: "automations.model.effectiveLaterBadge" },
            { time: formatDateTime(effectiveAt * 1000) },
          ),
      },
      registrySelectionView: modelSelectionView,
    });
  }, [intl, modelSelectionView]);
  const isSelectedConversationWorkspace =
    selectedWorkspace?.projectId === null || selectedWorkspace?.workspacePurpose === "conversation";
  // Bug 原因：automation 数据只持久化 workspaceKey/path，编辑态曾直接把 conversation
  // backing path 当项目展示成 default。匹配当前 canonical 候选恢复 purpose 后，
  // 继续复用会话侧文案；无法匹配的历史目标仍回退到路径名称。
  const selectedWorkspaceDisplayLabel = isSelectedConversationWorkspace
    ? intl.formatMessage({ id: "chat.empty.workOutsideProject" })
    : (selectedWorkspace?.label ?? workspaceLabelFromPath(defaultWorkspacePath));
  const handleSelectProject = (key: string) => {
    if (!findAutomationWorkspaceOptionByKey(workspaceOptions, key)) return;
    modeManuallyChangedRef.current = false;
    modelManuallyChangedRef.current = false;
    thoughtManuallyChangedRef.current = false;
    modelSelection.current = "";
    setModel("");
    setWorkspaceKey(key);
  };
  const modelTriggerLabel = resolveAutomationModelTriggerLabel({
    modelGroups: modelSelectGroups,
    modelSelectionView,
    modelValue: effectiveModelValue,
    fallbackLabel: intl.formatMessage({ id: "chat.toolbar.model.label" }),
  });
  // 主动选模型才初始化最高档；历史恢复和 View 刷新仍保留缺失档位。
  // 补全走自动化专用函数：预约期 Start Plan 的思考档来自静态 optionSpecs，不在 Registry。
  const handleModelValueChange = useCallback(
    (value: string) => {
      modelManuallyChangedRef.current = true;
      thoughtManuallyChangedRef.current = false;
      modelSelection.current = value;
      setModel(value);
      const selection =
        value && modelSelectionView
          ? completeAutomationModelSelection(modelSelectionView, parseModelPickerValue(value))
          : undefined;
      const level = selection?.options?.reasoningLevel ?? "";
      thoughtLevelRef.current = level;
      setThoughtLevel(level);
      markFieldTouched("model");
    },
    [markFieldTouched, modelSelectionView],
  );
  // 定时任务编辑页只维护表单草稿，不能为了读取选项调用 workspace 默认配置接口；
  // 否则用户仅打开后取消，也会改掉当前项目或 draft session 的模型、模式和思考强度。
  const confirmMode = useYoloModeConfirmation(
    JSON.stringify([editing?.automationId, workspaceKey, saving, tab]),
    mode,
  );
  const modeOption = useMemo(() => buildAutomationModeOption(mode), [mode]);
  const selectedModelItem = useMemo(
    () => resolveAutomationModelItem(modelSelectGroups, effectiveModelValue),
    [effectiveModelValue, modelSelectGroups],
  );
  const preferredModelValue = useMemo(
    () => (modelSelectionView ? resolveAutomationPreferredModelValue(modelSelectionView) : null),
    [modelSelectionView],
  );
  // 失效闸门只对真正的失效码为真；「待生效」是可预约状态，不算失效。
  const selectionInvalid = Boolean(
    modelSelectionView?.selectionIssue &&
    modelSelectionView.selectionIssue !== "start-plan-effective-later",
  );
  const selectionPendingEffectiveLater =
    modelSelectionView?.selectionIssue === "start-plan-effective-later";
  const persistedSelectionInvalid = Boolean(
    originalSelection && modelSelectionView && selectionInvalid,
  );
  const invalidSelectionNoticeKeyRef = useRef<string | null>(null);
  useEffect(() => {
    if (!persistedSelectionInvalid || !editing || !modelSelectionView) return;
    const noticeKey = `${editing.automationId}:${modelSelectionView.revision}`;
    if (invalidSelectionNoticeKeyRef.current === noticeKey) return;
    invalidSelectionNoticeKeyRef.current = noticeKey;
    toast(intl.formatMessage({ id: "modelSelection.invalidated.reselect" }), {
      variant: "warning",
      position: "bottom-center",
      dedupeKey: `automation-model-selection-invalidated:${editing.automationId}`,
    });
  }, [editing, intl, modelSelectionView, persistedSelectionInvalid]);
  // 编辑已保存的待生效预约：告警改 info，说明「将于 X 生效」而不是「已失效」。
  const effectiveLaterNoticeKeyRef = useRef<string | null>(null);
  useEffect(() => {
    if (!selectionPendingEffectiveLater || !editing || !originalSelection || !modelSelectionView)
      return;
    const noticeKey = `${editing.automationId}:${modelSelectionView.revision}`;
    if (effectiveLaterNoticeKeyRef.current === noticeKey) return;
    effectiveLaterNoticeKeyRef.current = noticeKey;
    const effectiveAt = modelSelectionView.effectiveAt;
    toast(
      intl.formatMessage(
        { id: "modelSelection.effectiveLater.notice" },
        { time: effectiveAt !== undefined ? formatDateTime(effectiveAt * 1000) : "-" },
      ),
      {
        variant: "info",
        position: "bottom-center",
        dedupeKey: `automation-model-selection-effective-later:${editing.automationId}`,
      },
    );
  }, [editing, intl, modelSelectionView, originalSelection, selectionPendingEffectiveLater]);
  useEffect(() => {
    if (
      editing ||
      !modelSelectionView ||
      modelManuallyChangedRef.current ||
      persistedSelectionInvalid
    )
      return;
    if (model) return;
    // 上次对话/定时任务的选择优先；没有记忆时仍固化 Host 首选模型，避免创建按钮永远禁用。
    const rememberedModel = automationRecent?.modelValue;
    const nextModel = rememberedModel ?? preferredModelValue;
    if (!nextModel) return;
    modelSelection.current = nextModel;
    setModel(nextModel);
    thoughtManuallyChangedRef.current = false;
    const nextReasoning = rememberedModel
      ? (automationRecent?.reasoningLevel ?? "")
      : (modelSelectionView.preferredSelection?.options?.reasoningLevel ?? "");
    thoughtLevelRef.current = nextReasoning;
    setThoughtLevel(nextReasoning);
  }, [
    automationRecent?.modelValue,
    automationRecent?.reasoningLevel,
    editing,
    model,
    modelSelectionView,
    persistedSelectionInvalid,
    preferredModelValue,
  ]);
  const selectedModelMetadataThoughtOption = useMemo(() => {
    if (!selectedModelItem) return null;
    const decodedModel = decodeCustomModelValue(selectedModelItem.value);
    if (!decodedModel?.modelName) return null;
    // 与会话 composer 复用同一模型静态事实，避免 workspace runtime catalog 暂未投影
    // thought_level 时，定时任务把支持推理的模型误显示成无思考档位。
    return modelSelectionView
      ? resolveModelThoughtOption({
          modelSelectionView,
          providerId: decodedModel.providerId,
          modelId: decodedModel.modelName,
        })
      : null;
  }, [modelSelectionView, selectedModelItem]);
  // 所选模型的 Option Specs 只来自目标 Host View；不能为预览再创建 deferred Session。
  const activeThoughtOption = selectedModelMetadataThoughtOption ?? undefined;
  const thoughtLevelOption = useMemo(
    () => buildAutomationThoughtLevelOption(activeThoughtOption, effectiveReasoningLevel),
    [activeThoughtOption, effectiveReasoningLevel],
  );

  // 「开始日期」→ 首轮绝对时刻（本地日历）；缺省 undefined = 尽快（下一次匹配时刻）。
  const scheduleStartAt = useMemo(() => {
    const startDate = parseStartDateValue(builder.startDate);
    if (!startDate) return undefined;
    return new Date(
      startDate.getFullYear(),
      startDate.getMonth(),
      startDate.getDate(),
      builder.hour,
      builder.minute,
      0,
      0,
    ).getTime();
  }, [builder.startDate, builder.hour, builder.minute]);

  const requiredFieldErrors = useMemo(
    () =>
      resolveAutomationEditRequiredFieldErrors({
        title,
        prompt,
      }),
    [prompt, title],
  );
  // 执行截止校验：新建时或编辑时用户改过值，都必须指向未来（A6：编辑态值未变放行）。
  const deadlineUnchanged = editing ? editing.deadlineMs === deadlineMs : false;
  const deadlineInvalid =
    deadlineMs !== undefined && !deadlineUnchanged && deadlineMs <= Date.now();
  // 一次性任务必须有明确的未来开始时刻：「尽快」对一次性没有意义（不知道该落在哪天）。
  const oneShotScheduleInvalid =
    builder.frequency === "none" &&
    (scheduleStartAt === undefined || scheduleStartAt <= Date.now());
  const hasValidWorkspace = Boolean(editing || selectedWorkspace);
  // 有候选却没选中任何目标：新建时必须明确提示并禁用提交，而不是悄悄落到某个项目上。
  const workspaceTargetRequired = !editing && workspaceOptions.length > 0 && !selectedWorkspace;
  // 目标环境离线 / 该库已满 20 条：硬阻断，先于模型就绪判定。
  const submissionEnvironmentBlocked = targetEnvironmentOffline || targetCreateLimitReached;
  const submissionContextReady =
    hasValidWorkspace &&
    (Boolean(editing) || selectedWorkspace !== null) &&
    modelSelectionRead.state.status === "ready" &&
    selectedModelItem !== null &&
    Boolean(effectiveReasoningLevel) &&
    // 「待生效」的预约项也要能通过：不算 selectionIssue 失效。
    !selectionInvalid;
  const canSubmit =
    submissionContextReady &&
    !submissionEnvironmentBlocked &&
    requiredFieldErrors.length === 0 &&
    !deadlineInvalid &&
    !oneShotScheduleInvalid;
  // 按钮置灰时在左侧说明原因；判定逻辑放在纯函数里，视图只传原始事实。
  const submitDisabledReason = useMemo(() => {
    if (saving) return null;
    const modelState = modelSelectionRead.state;
    return resolveAutomationSubmitDisabledReason({
      workspaceTargetRequired,
      hasWorkspace: hasValidWorkspace,
      environmentOffline: targetEnvironmentOffline,
      createLimitReached: targetCreateLimitReached,
      modelStatus: modelState.status,
      unavailableReason: modelState.status === "unavailable" ? modelState.reason : undefined,
      selectionInvalid,
      modelMissing: selectedModelItem === null,
      reasoningLevel: effectiveReasoningLevel,
    });
  }, [
    effectiveReasoningLevel,
    hasValidWorkspace,
    modelSelectionRead.state,
    saving,
    selectedModelItem,
    selectionInvalid,
    targetCreateLimitReached,
    targetEnvironmentOffline,
    workspaceTargetRequired,
  ]);

  const requestRequiredFieldValidation = useCallback(
    (source: "save" | "run-now") => {
      setValidationErrors(new Set(requiredFieldErrors));
      setDeadlineError(deadlineInvalid);
      logger.debug("[AutomationEditView] 提交前校验必填字段", {
        automationId: editing?.automationId ?? null,
        source,
        invalidFields: requiredFieldErrors,
        deadlineInvalid,
        oneShotScheduleInvalid,
      });
      return requiredFieldErrors.length === 0 && !deadlineInvalid && !oneShotScheduleInvalid;
    },
    [deadlineInvalid, editing?.automationId, oneShotScheduleInvalid, requiredFieldErrors],
  );

  const currentScheduleRule = useMemo<ZCodeAutomationScheduleRule | undefined>(() => {
    if (builder.frequency === "none") {
      // 一次性：startAt 是权威触发时刻；unit/interval 只是中性载体，不参与推进。
      const start = scheduleStartAt ?? Date.now();
      return {
        unit: "daily",
        interval: 1,
        hour: builder.hour,
        minute: builder.minute,
        anchorAt: start,
        startAt: start,
      };
    }
    if (builder.frequency === "custom") {
      return {
        unit: builder.customUnit,
        interval: builder.customInterval,
        hour: builder.hour,
        minute: builder.minute,
        anchorAt: editing?.scheduleRule?.anchorAt ?? scheduleStartAt ?? Date.now(),
        startAt: scheduleStartAt,
        weekdays: builder.customWeekdays,
        monthDays: builder.customMonthDays,
        // months 仅对 yearly 有意义；其它单位置空，JSON.stringify 会丢弃 undefined。
        months: builder.customUnit === "yearly" ? [builder.customMonth] : undefined,
        monthlyMode: builder.customMonthlyMode,
      };
    }
    // 只有用户显式选了开始日期时才落规则；否则继续走纯 cron 语义（开始 = 下一次匹配）。
    if (scheduleStartAt === undefined) return undefined;
    const base = {
      hour: builder.hour,
      minute: builder.minute,
      anchorAt: scheduleStartAt,
      startAt: scheduleStartAt,
      interval: 1,
    };
    switch (builder.frequency) {
      case "hourly":
        return { ...base, unit: "hourly", hour: 0 };
      case "daily":
        return { ...base, unit: "daily" };
      case "weekdays":
        return { ...base, unit: "weekly", weekdays: [1, 2, 3, 4, 5] };
      case "weekly":
        return { ...base, unit: "weekly", weekdays: builder.weekdays };
      case "monthly":
        return { ...base, unit: "monthly", monthDays: [builder.dayOfMonth] };
      default:
        return undefined;
    }
  }, [builder, editing?.scheduleRule?.anchorAt, scheduleStartAt]);

  const buildSubmitInput = useCallback(
    ({ modeValue }: { modeValue: string }): CreateAutomationInput | UpdateAutomationInput => {
      // 保存原始 modelSelection（providerId/modelId/reasoningLevel）：待生效的预约不能因
      // 当前不可用（effectiveSelection 为 null）被清空或拒绝保存。
      if (!draftSelection || !effectiveReasoningLevel) {
        throw new Error("Automation model selection is required");
      }
      // 「重复 = 不重复」就是一次性任务：recurring=false 且上限 1。
      // 「重复 = 某频率」时由「最多运行 N 次」决定有限还是无限：填了次数 = 有限次，留空 = 无限重复。
      const oneShot = builder.frequency === "none";
      const parsedMaxRuns = /^\d+$/.test(maxRunsInput.trim())
        ? Math.max(1, Number(maxRunsInput.trim()))
        : undefined;
      const recurring = oneShot ? false : parsedMaxRuns === undefined;
      return {
        title: title.trim(),
        cronExpr,
        prompt: prompt.trim(),
        recurring,
        ...(oneShot
          ? { maxRuns: 1 }
          : parsedMaxRuns !== undefined
            ? { maxRuns: parsedMaxRuns }
            : editing && recurring
              ? { maxRuns: null }
              : {}),
        catchUpMissed,
        ...(editing ? { endAt: endAt ?? null } : endAt ? { endAt } : {}),
        // 「设为会话目标」三字段：编辑态用 null 显式清除；新建态缺省不携带。
        ...(editing
          ? { deadlineMs: deadlineMs ?? null }
          : deadlineMs !== undefined
            ? { deadlineMs }
            : {}),
        ...(editing
          ? { objective: objective.trim() || null }
          : objective.trim()
            ? { objective: objective.trim() }
            : {}),
        ...(editing
          ? { targetTaskId: targetTaskId ?? null }
          : targetTaskId
            ? { targetTaskId }
            : {}),
        ...(editing
          ? preserveSessionCreatedSchedule
            ? {}
            : { scheduleRule: currentScheduleRule ?? null }
          : currentScheduleRule
            ? { scheduleRule: currentScheduleRule }
            : {}),
        ...(editing && touchedFields.has("schedule") ? { scheduleEditedByUser: true } : {}),
        mode: modeValue,
        modelSelection: draftSelection,
      };
    },
    [
      builder.frequency,
      catchUpMissed,
      cronExpr,
      currentScheduleRule,
      deadlineMs,
      draftSelection,
      editing,
      endAt,
      maxRunsInput,
      objective,
      preserveSessionCreatedSchedule,
      prompt,
      effectiveReasoningLevel,
      targetTaskId,
      title,
      touchedFields,
    ],
  );

  const currentEditSignatures = useMemo<AutomationEditFieldSignatures | null>(() => {
    if (!editing) return null;
    return {
      title: title.trim(),
      prompt: prompt.trim(),
      schedule: JSON.stringify({
        cronExpr,
        endAt: endAt ?? null,
        // 结束条件与错过补跑同属调度语义，必须参与脏检查，否则改了不会出现在待保存状态里。
        maxRuns: maxRunsInput.trim() || null,
        catchUpMissed,
        scheduleRule: preserveSessionCreatedSchedule
          ? null
          : normalizeAutomationScheduleRule(currentScheduleRule ?? null),
      }),
      mode,
      thoughtLevel,
      model,
    };
  }, [
    catchUpMissed,
    cronExpr,
    currentScheduleRule,
    editing,
    endAt,
    maxRunsInput,
    preserveSessionCreatedSchedule,
    mode,
    model,
    prompt,
    thoughtLevel,
    title,
  ]);
  currentEditSignaturesRef.current = currentEditSignatures;

  const changedFields = useMemo(
    () =>
      currentEditSignatures
        ? resolveChangedAutomationEditFields({
            touchedFields,
            current: currentEditSignatures,
            baseline: touchedFieldBaselinesRef.current,
          })
        : [],
    [currentEditSignatures, touchedFields],
  );
  // 模型元数据和 cron builder 会在打开页面后异步归一化；只有用户实际操作过的
  // 字段才能触发未保存提示，否则仅打开已有任务再返回也会被误判为修改。
  // 「设为会话目标」三字段直比 editing 基线（不经 touched 记录），防止只改截止/目标/挂会话时漏提示。
  const goalFieldsChanged = Boolean(
    editing &&
    (editing.deadlineMs !== deadlineMs ||
      (editing.objective ?? "") !== objective.trim() ||
      editing.targetTaskId !== targetTaskId),
  );
  const hasUnsavedChanges = Boolean(editing) && (changedFields.length > 0 || goalFieldsChanged);

  const recommendStartPlan = useStartPlanRecommendation(modelSelectionView);
  const submitAutomation = useCallback(
    async (options: { validationSource: "save" | "run-now"; returnToList?: boolean }) => {
      if (saving) return false;
      if (!requestRequiredFieldValidation(options.validationSource)) {
        return false;
      }
      if (!canSubmit) return false;
      // 防止刚改选择尚未取得对应 View 时，快速保存采用上一个输入的有效结果。
      if (modelSelection.current !== model || thoughtLevelRef.current !== thoughtLevel)
        return false;
      // 归属判据：行跟着目标环境走（spec D5）。表单只负责先定 target，再由父层按 target
      // 所属环境取写通道；不能拿当前 tab 的 services 去写别的 workspace。
      // projectId 属于「目标 Host 的项目表」：本机目标在本机表解析，远端目标由 Host 按
      // workspaceIdentity 路由到目标 Host 解析（见 packages/ui/spec/automation-target-project-binding.md）。
      // 因此远端目标也要写 projectId，否则列表与编辑页无法按项目归组/回填。
      // 编辑态锁定原项目（update 不改 projectId），只有新建需要选目标项目。
      const targetProjectId =
        !editing && selectedWorkspace?.projectId ? { projectId: selectedWorkspace.projectId } : {};
      const input: CreateAutomationInput | UpdateAutomationInput = {
        ...targetProjectId,
        // Bugfix: 权限下拉和保存按钮是两个独立控件，快速选择 Plan 后立即保存时，
        // React state 可能还没刷新到 submit 闭包；用 ref 保留最后一次选择，避免落库成默认 build。
        ...buildSubmitInput({
          modeValue: modeRef.current,
        }),
      };
      // target 同时决定「数据落在哪个环境」；父层据此解析该环境的通道，不按当前 tab。
      const target = editing
        ? {
            workspacePath: editing.workspacePath,
            workspaceIdentity: editing.workspaceIdentity,
          }
        : selectedWorkspace
          ? {
              workspacePath: selectedWorkspace.workspacePath,
              workspaceIdentity: selectedWorkspace.workspaceIdentity,
            }
          : null;
      // 只禁用按钮无法覆盖快捷键或异步回调；提交边界也必须拒绝无有效项目的新建。
      if (!target) return false;
      if (input.modelSelection && (!editing || changedFields.includes("model"))) {
        const chosen = await recommendStartPlan(input.modelSelection);
        if (!chosen) return false;
        input.modelSelection = chosen;
      }
      const trace = startUserAction({
        featureId: "automation.lifecycle",
        action: editing ? "update" : "create",
        trigger: "button",
        workspaceKind: editing?.workspaceIdentity?.trim() ? "remote" : "local",
        automationKind: "scheduled",
      });
      try {
        const ok = await onSubmit({ input, ...target });
        if (ok) {
          if (!editing) {
            // 创建成功后写回同一份 composerRecent，下次新建对话/定时任务都能带出。
            rememberAutomationRecentChoice({
              scope: resolveComposerScope(
                selectedWorkspace?.projectId ?? null,
                target.workspaceIdentity,
                clientNamespace,
              ),
              mode: input.mode ?? undefined,
              modelSelection: input.modelSelection,
            });
          }
          trace.complete({ resultSource: "platform_result" });
          if (options?.returnToList !== false) onBack();
        } else {
          trace.reject({ resultSource: "platform_result" });
        }
        return ok;
      } catch (error) {
        trace.fail({ failureStage: "automation_save" });
        throw error;
      }
    },
    [
      buildSubmitInput,
      changedFields,
      clientNamespace,
      recommendStartPlan,
      canSubmit,
      editing,
      onBack,
      onSubmit,
      requestRequiredFieldValidation,
      saving,
      model,
      thoughtLevel,
      selectedWorkspace?.workspaceIdentity,
      selectedWorkspace?.workspacePath,
      selectedWorkspace?.projectId,
    ],
  );

  const handleSubmit = async (event: FormEvent) => {
    event.preventDefault();
    await submitAutomation({ validationSource: "save" });
  };

  const handleSaveAndRun = useCallback(async () => {
    if (!editing || !onRunNow || saveAndRunPendingRef.current) return;
    saveAndRunPendingRef.current = true;
    setSaveAndRunPending(true);
    logger.debug("[AutomationEditView] 保存并立即运行开始", {
      automationId: editing.automationId,
      changedFields,
    });
    try {
      const completed = await saveAndRunAutomation(
        () =>
          submitAutomation({
            returnToList: false,
            validationSource: "run-now",
          }),
        () => onRunNow(editing),
      );
      logger.debug("[AutomationEditView] 保存并立即运行结束", {
        automationId: editing.automationId,
        completed,
      });
    } finally {
      saveAndRunPendingRef.current = false;
      setSaveAndRunPending(false);
    }
  }, [changedFields, editing, onRunNow, submitAutomation]);

  const handleBackClick = useCallback(async () => {
    logger.debug("[AutomationEditView] 返回前检查未保存更改", {
      automationId: editing?.automationId ?? null,
      touchedFields: [...touchedFields],
      changedFields,
    });
    if (!hasUnsavedChanges) {
      onBack();
      return;
    }

    // 定时任务曾单独维护“保存 / 放弃修改”弹窗，与闲时任务的确认弹窗
    // 尺寸和动作持续漂移；统一复用远程 Automation presentation，仅保留“取消 / 丢弃”语义。
    const confirmed = await confirmDialog({
      title: intl.formatMessage({ id: "automations.unsaved.title" }),
      description: intl.formatMessage({
        id: "automations.unsaved.description",
      }),
      confirmLabel: intl.formatMessage({
        id: "automations.unsaved.discard",
      }),
      confirmVariant: "destructive",
      showCloseButton: true,
      showKeyboardHints: false,
      presentation: "automation-confirmation",
    });
    logger.debug("[AutomationEditView] 未保存更改确认结果", {
      automationId: editing?.automationId ?? null,
      discarded: confirmed,
    });
    if (confirmed) onBack();
  }, [
    changedFields,
    confirmDialog,
    editing?.automationId,
    hasUnsavedChanges,
    intl,
    onBack,
    touchedFields,
  ]);

  const handleTabChange = useCallback(
    (nextTab: AutomationSettingsHistoryTab) => {
      // 新建定时任务曾直接禁用 History trigger，和闲时任务可查看空历史的交互不一致。
      logger.debug("[AutomationEditView] 切换设置页签", {
        automationId: editing?.automationId ?? null,
        nextTab,
        willLoadRuns: nextTab === "history" && Boolean(editing),
      });
      setTab(nextTab);
    },
    [editing],
  );

  const runs = runsEntry?.runs ?? [];
  const runsLoading = runsEntry?.status === "loading";
  // 运行历史客户端分页：数据已整份加载，这里按页切片展示。删除后条数变化时把页码收敛到有效范围。
  const runsTotalPages = Math.max(1, Math.ceil(runs.length / RUNS_PAGE_SIZE));
  const runsCurrentPage = Math.min(runsPage, runsTotalPages);
  const pagedRuns = runs.slice(
    (runsCurrentPage - 1) * RUNS_PAGE_SIZE,
    runsCurrentPage * RUNS_PAGE_SIZE,
  );
  const runsPageItems = buildRunsPageItems(runsCurrentPage, runsTotalPages);
  const editStatus = editing ? resolveAutomationStatusKind(editing) : null;
  const showEditingSettingsActions = Boolean(editing && tab === "settings");
  const showCreateSettingsAction = !editing && tab === "settings";
  // 禁用原因跟随提交按钮出现（历史 tab 没有提交按钮，不单独显示原因）。
  const showSubmitAction = showEditingSettingsActions || showCreateSettingsAction;

  return (
    <>
      <div className={cn(SETTINGS_FRAME_CONTENT_CLASSNAME, "flex flex-col gap-6")}>
        <SettingsBreadcrumbReporter
          items={[
            {
              label: editing?.title ?? intl.formatMessage({ id: "automations.edit.newTask" }),
            },
          ]}
          onSectionSelect={() => void handleBackClick()}
        />

        <div className="space-y-1.5">
          <h1
            data-testid="automation-edit-title"
            className="text-ui-xl font-semibold text-foreground"
          >
            {intl.formatMessage({
              id: editing ? "automations.form.editTitle" : "automations.form.createTitle",
            })}
          </h1>
          <p data-testid="automation-edit-subtitle" className="text-ui-base text-foreground-subtle">
            {intl.formatMessage({
              id: editing ? "automations.edit.editSubtitle" : "automations.edit.createSubtitle",
            })}
          </p>
          {/* 旧版行只说明「保存会发生什么」，不把迁移做成额外确认：用户已经点过保存。 */}
          {legacyMigrationTarget ? (
            <p
              data-testid="automation-legacy-migration-hint"
              className="text-ui-sm leading-4 text-foreground-subtle"
            >
              {intl.formatMessage(
                { id: "automations.environment.legacyMigrationHint" },
                { device: legacyMigrationDeviceLabel },
              )}
            </p>
          ) : null}
          {targetEnvironmentOffline ? (
            <p
              data-testid="automation-target-environment-offline"
              className="text-ui-sm leading-4 text-foreground-subtle"
            >
              {intl.formatMessage(
                { id: "automations.environment.targetOfflineHint" },
                { name: selectedEnvironmentLabel },
              )}
            </p>
          ) : null}
        </div>

        {/* tab + 右侧操作 */}
        <div className="flex flex-wrap items-center justify-between gap-3">
          <AutomationSettingsHistoryTabs
            value={tab}
            settingsLabel={intl.formatMessage({
              id: "automations.edit.tab.settings",
            })}
            historyLabel={intl.formatMessage({
              id: "automations.edit.tab.history",
            })}
            onValueChange={handleTabChange}
          />

          <div className="flex items-center gap-1.5">
            {showSubmitAction && submitDisabledReason ? (
              <span className="max-w-64 text-right text-ui-sm leading-4 text-foreground-subtle">
                {intl.formatMessage({ id: submitDisabledReason.id })}
              </span>
            ) : null}
            {editing ? (
              <>
                {showEditingSettingsActions ? (
                  <button
                    type="submit"
                    form="automation-edit-form"
                    data-testid={TID_AUTOMATION_FORM_SUBMIT}
                    className="inline-flex h-8 items-center rounded-lg border-0 bg-white px-3 text-ui-base font-medium text-black shadow-none outline-none transition-colors hover:bg-white/90 focus-visible:ring-0 disabled:pointer-events-none disabled:opacity-40"
                    disabled={!submissionContextReady || submissionEnvironmentBlocked || saving}
                  >
                    {intl.formatMessage({
                      id: saving ? "automations.form.saving" : "automations.form.save",
                    })}
                  </button>
                ) : null}
                {showEditingSettingsActions && onRunNow ? (
                  <button
                    type="button"
                    data-testid={TID_AUTOMATION_RUN_NOW}
                    className="inline-flex h-8 items-center gap-1.5 rounded-lg border-0 bg-white/[0.06] px-3 text-ui-base font-medium text-foreground shadow-none outline-none transition-colors hover:bg-white/10 focus-visible:ring-0 disabled:pointer-events-none disabled:cursor-not-allowed disabled:text-foreground-subtlest disabled:opacity-40"
                    disabled={
                      !submissionContextReady ||
                      submissionEnvironmentBlocked ||
                      saving ||
                      saveAndRunPending
                    }
                    onClick={() => void handleSaveAndRun()}
                  >
                    <AutomationRunNowIcon className="size-4" aria-hidden="true" />
                    {intl.formatMessage({ id: "automations.runNow" })}
                  </button>
                ) : null}
                <DropdownMenu>
                  <DropdownMenuTrigger asChild>
                    <button
                      type="button"
                      aria-label={intl.formatMessage({
                        id: "automations.moreActions",
                      })}
                      className="flex size-8 items-center justify-center rounded-lg border-0 bg-white/[0.06] text-foreground-subtle shadow-none outline-none transition-colors hover:bg-white/10 hover:text-foreground data-[state=open]:bg-white/10 data-[state=open]:text-foreground focus-visible:ring-0"
                    >
                      <AutomationMoreHorizontalIcon className="size-4" aria-hidden="true" />
                    </button>
                  </DropdownMenuTrigger>
                  <DropdownMenuContent align="end" sideOffset={4} className="min-w-[180px]">
                    {/* 终态任务(completed/failed)不展示 pause/resume：Resume 对终态无意义，改存即复活。 */}
                    {onToggle &&
                    editing.lifecycleStatus !== "completed" &&
                    editing.lifecycleStatus !== "failed" ? (
                      <DropdownMenuItem
                        className="gap-1"
                        onSelect={() => onToggle(editing, !editing.enabled)}
                      >
                        <span className="flex size-5 items-center justify-center">
                          {editing.enabled ? (
                            <AutomationPauseActionIcon className="size-4" aria-hidden="true" />
                          ) : (
                            <AutomationContinueIcon className="size-4" aria-hidden="true" />
                          )}
                        </span>
                        {intl.formatMessage({
                          id: editing.enabled ? "automations.pause" : "automations.resume",
                        })}
                      </DropdownMenuItem>
                    ) : null}
                    {onDelete ? (
                      <>
                        <DropdownMenuSeparator />
                        <DropdownMenuItem
                          className="gap-1 !text-destructive data-[highlighted]:!bg-menu-hover data-[highlighted]:!text-destructive focus:!text-destructive [&_svg]:!text-destructive"
                          onSelect={() => onDelete(editing)}
                        >
                          <AutomationTrashIcon />
                          {intl.formatMessage({ id: "automations.delete" })}
                        </DropdownMenuItem>
                      </>
                    ) : null}
                  </DropdownMenuContent>
                </DropdownMenu>
              </>
            ) : showCreateSettingsAction ? (
              <Button
                type="submit"
                form="automation-edit-form"
                variant="default"
                size="lg"
                data-testid={TID_AUTOMATION_FORM_SUBMIT}
                disabled={!canSubmit || saving}
              >
                {intl.formatMessage({
                  id: saving ? "automations.form.saving" : "automations.edit.createButton",
                })}
              </Button>
            ) : null}
          </div>
        </div>

        {tab === "settings" ? (
          <form
            id="automation-edit-form"
            className="space-y-4"
            onSubmit={(e) => void handleSubmit(e)}
          >
            {editStatus ? (
              <div className={AUTOMATION_FORM_FIELD_CLASSNAME}>
                <div className="text-ui-base font-normal leading-5 text-foreground-subtle">
                  {intl.formatMessage({ id: "automations.form.status.label" })}
                </div>
                <div className="flex min-h-8 flex-wrap items-center gap-2">
                  {/* Bug 原因：状态圆点与胶囊沿用了偏大的 8px / 36px 尺寸，未遵循 6px glyph + 20px frame 的规格。 */}
                  <span className="inline-flex h-8 max-w-full items-center gap-1 rounded-lg bg-card pl-2 pr-4 text-ui-base leading-5 text-foreground">
                    <span className="flex size-5 shrink-0 items-center justify-center">
                      <span
                        className={cn(
                          "size-1.5 shrink-0 rounded-full",
                          AUTOMATION_STATUS_DOT_CLASS[editStatus],
                        )}
                        aria-hidden="true"
                      />
                    </span>
                    <span className="min-w-0 truncate">
                      {intl.formatMessage({
                        id: `automations.lifecycle.${editStatus}`,
                      })}
                    </span>
                  </span>
                </div>
              </div>
            ) : null}

            {/* Task title */}
            <div className={AUTOMATION_FORM_FIELD_CLASSNAME}>
              <label
                className="text-ui-base font-normal leading-5 text-foreground-subtle"
                htmlFor="automation-title"
              >
                {intl.formatMessage({ id: "automations.form.title.label" })}
              </label>
              {/* 修复原因：Task title 是标准 Input，不能局部移除全局描边语义。 */}
              <Input
                id="automation-title"
                size="lg"
                data-testid={TID_AUTOMATION_FORM_TITLE}
                value={title}
                onChange={(e) => {
                  titleTouchedRef.current = true;
                  markFieldTouched("title");
                  clearRequiredFieldValidation("title");
                  setTitle(e.target.value);
                }}
                placeholder={intl.formatMessage({
                  id: "automations.edit.titlePlaceholder",
                })}
                aria-invalid={validationErrors.has("title") && !title.trim()}
                maxLength={200}
                className={cn(
                  "h-9 rounded-xl bg-input px-3 text-foreground",
                  AUTOMATION_FORM_INPUT_TYPOGRAPHY_CLASSNAME,
                )}
              />
            </div>

            {/* 会话来源的旧 cron 无法可靠回显；删除后切换到标准 UI 调度编辑流程。 */}
            {preserveSessionCreatedSchedule ? (
              <div className={AUTOMATION_FORM_FIELD_CLASSNAME}>
                <label className="inline-flex items-center gap-1.5 text-ui-base font-normal leading-5 text-foreground-subtle">
                  {intl.formatMessage({
                    id: "automations.form.schedule.label",
                  })}
                </label>
                <div
                  data-testid={TID_AUTOMATION_SCHEDULE_PREVIEW}
                  className="relative flex h-9 items-center overflow-hidden rounded-xl border border-input-border bg-input px-2 pr-9 text-ui-base leading-5 text-foreground-subtle transition-colors hover:border-input-border-hover focus-within:border-input-border-focused focus-within:bg-input-focused"
                >
                  <span className="min-w-0 truncate">
                    {intl.formatMessage({ id: "automations.frequency.custom" })}
                  </span>
                  <button
                    type="button"
                    data-testid={TID_AUTOMATION_SCHEDULE_DELETE}
                    onClick={handleRemoveSchedule}
                    className="absolute right-1 top-1 flex size-7 items-center justify-center rounded-full text-foreground-subtle transition-colors hover:bg-destructive-surface hover:text-destructive-surface-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-destructive/40"
                    aria-label={intl.formatMessage({ id: "automations.schedule.remove" })}
                  >
                    <AutomationTrashIcon />
                  </button>
                </div>
              </div>
            ) : (
              <div className={AUTOMATION_FORM_FIELD_CLASSNAME}>
                <label className="inline-flex items-center gap-1.5 text-ui-base font-normal leading-5 text-foreground-subtle">
                  {intl.formatMessage({
                    id: "automations.form.schedule.label",
                  })}
                </label>
                {scheduleRemoved ? (
                  <DropdownMenu>
                    <DropdownMenuTrigger asChild>
                      <button
                        type="button"
                        data-testid={TID_AUTOMATION_SCHEDULE_ADD}
                        className={cn(
                          "flex h-9 w-full items-center gap-1 rounded-xl border bg-input px-2 text-ui-base font-normal leading-5 text-foreground-subtle transition-colors hover:border-input-border-hover hover:text-foreground focus-visible:border-input-border-focused focus-visible:bg-input-focused data-[state=open]:border-input-border-focused data-[state=open]:bg-input-focused data-[state=open]:text-foreground",
                          "border-input-border",
                        )}
                      >
                        <span className="flex size-5 shrink-0 items-center justify-center">
                          <AutomationAddScheduleIcon aria-hidden="true" />
                        </span>
                        {intl.formatMessage({
                          id: "scheduledPreview.addSchedule",
                        })}
                      </button>
                    </DropdownMenuTrigger>
                    <DropdownMenuContent align="start" sideOffset={4} className="w-[148px] p-1.5">
                      {FREQUENCIES.map((frequency) => (
                        <DropdownMenuItem
                          key={frequency}
                          data-testid={testId(TID_AUTOMATION_FREQUENCY_OPTION, frequency)}
                          // raw 白色 5% 只在深色菜单可见，Light 下高亮状态近似透明。
                          className="min-h-8 px-2 py-2 text-ui-base text-foreground-subtle data-[highlighted]:bg-menu-hover data-[highlighted]:text-foreground"
                          onSelect={() => {
                            markFieldTouched("schedule");
                            if (frequency === "custom") {
                              setCustomRepeatOpen(true);
                              return;
                            }
                            setBuilder((previous) => ({
                              ...previous,
                              frequency,
                              ...(frequency === "weekdays" ? { weekdays: [1, 2, 3, 4, 5] } : {}),
                              // 一次性必须有未来时刻：已选值过期就顺延到下一个整点，不能留住上午 09:00。
                              ...(frequency === "none" ? resolveOneShotDefaults(previous) : {}),
                            }));
                            setScheduleRemoved(false);
                          }}
                        >
                          {intl.formatMessage({
                            id: `automations.frequency.${frequency}`,
                          })}
                        </DropdownMenuItem>
                      ))}
                    </DropdownMenuContent>
                  </DropdownMenu>
                ) : (
                  <>
                    {/* Bugfix：调度栏原先使用 min-height、换行布局和全行摘要，新增 tag 后会被第二行撑高。
                        恢复全局 Input 的 1px 描边后，用 7px 左内边距抵消边框占位，保持首个 tag
                        距外边缘仍为 8px；tag 增加上下各 1px padding 后仍在 36px input 内垂直居中。 */}
                    <div className="relative flex h-9 flex-nowrap items-center gap-1 overflow-hidden rounded-xl border border-input-border bg-input py-1 pl-[7px] pr-9 text-ui-base leading-5 text-foreground transition-colors hover:border-input-border-hover focus-within:border-input-border-focused focus-within:bg-input-focused">
                      <Select
                        value={builder.frequency}
                        onValueChange={(value) => {
                          // Radix Select 在编辑旧 cron 的控件注册阶段可能发出空值，不能覆盖已解析频率。
                          if (!isCronFrequency(value)) {
                            logger.warn("[AutomationEditView] 忽略非法的频率选择值", {
                              automationId: editing?.automationId,
                              cronExpr: editing?.cronExpr,
                              value,
                            });
                            return;
                          }
                          markFieldTouched("schedule");
                          if (value === "custom") {
                            setCustomRepeatOpen(true);
                            return;
                          }
                          setBuilder((prev) => ({
                            ...prev,
                            frequency: value,
                            ...(value === "weekdays" ? { weekdays: [1, 2, 3, 4, 5] } : {}),
                            // 一次性必须有未来时刻：保留用户已选的未来值，否则顺延到下一个整点。
                            ...(value === "none" ? resolveOneShotDefaults(prev) : {}),
                          }));
                          // 从「一次性」切回某个频率时清掉遗留下来的 1 次上限，否则新频率会变成只跑一次。
                          if (builder.frequency === "none" && value !== "none") {
                            setMaxRunsInput("");
                          }
                        }}
                      >
                        {/* 修复原因：频率触发器曾写死深色值，导致浅色主题下对比失真；
                            改用 hover/selected 语义 token，并在 20px 行高外增加上下各 1px padding。 */}
                        <SelectTrigger
                          variant="ghost"
                          data-testid={TID_AUTOMATION_FREQUENCY_SELECT}
                          className="h-auto min-w-24 rounded-full border-0 bg-hover py-px pl-2 text-ui-base leading-5 text-foreground hover:bg-selected aria-expanded:bg-selected"
                          indicator={<AutomationChevronDownIcon />}
                        >
                          <SelectValue>
                            {intl.formatMessage({
                              id: `automations.frequency.${builder.frequency}`,
                            })}
                          </SelectValue>
                        </SelectTrigger>
                        <SelectContent>
                          {FREQUENCIES.map((freq) => (
                            <SelectItem
                              key={freq}
                              value={freq}
                              data-testid={testId(TID_AUTOMATION_FREQUENCY_OPTION, freq)}
                            >
                              {intl.formatMessage({
                                id: `automations.frequency.${freq}`,
                              })}
                            </SelectItem>
                          ))}
                        </SelectContent>
                      </Select>

                      {builder.frequency === "monthly" ? (
                        <Select
                          value={String(builder.dayOfMonth)}
                          onValueChange={(value) => {
                            markFieldTouched("schedule");
                            setBuilder((prev) => ({
                              ...prev,
                              dayOfMonth: Number(value),
                            }));
                          }}
                        >
                          <SelectTrigger
                            variant="ghost"
                            className="h-auto w-auto rounded-full border-0 bg-hover py-px pl-2 pr-0.5 text-ui-base leading-5 text-foreground hover:bg-selected aria-expanded:bg-selected"
                            indicator={<AutomationChevronDownIcon />}
                          >
                            <SelectValue />
                          </SelectTrigger>
                          <SelectContent className="max-h-60">
                            {Array.from({ length: 31 }, (_, i) => i + 1).map((day) => (
                              <SelectItem key={day} value={String(day)}>
                                {intl.formatMessage(
                                  { id: "automations.form.dayOfMonth" },
                                  { day: String(day) },
                                )}
                              </SelectItem>
                            ))}
                          </SelectContent>
                        </Select>
                      ) : null}

                      {builder.frequency === "weekly" ? (
                        <WeekdayPicker
                          weekdays={builder.weekdays}
                          intl={intl}
                          onChange={(weekdays) => {
                            markFieldTouched("schedule");
                            setBuilder((prev) => ({ ...prev, weekdays }));
                          }}
                        />
                      ) : null}

                      {/* Bugfix：重复周期曾写死 #F8F8F8 且三段 tag 圆角不一致；统一语义文字色与 pill 圆角。 */}
                      {builder.frequency === "custom" ? (
                        <button
                          type="button"
                          // 视觉重构误删了 E2E 稳定选择器，导致保存后无法重新打开 Custom Repeat 验证复原值。
                          data-testid={TID_AUTOMATION_CUSTOM_REPEAT_EDIT}
                          onClick={() => setCustomRepeatOpen(true)}
                          className="inline-flex h-auto items-center gap-0.5 rounded-full bg-hover py-px pl-2 pr-0.5 text-ui-base leading-5 text-foreground hover:bg-selected"
                        >
                          <span>
                            {intl.formatMessage(
                              {
                                id: "automations.customRepeat.compactFrequency",
                              },
                              {
                                interval: String(builder.customInterval),
                                unit: intl.formatMessage({
                                  id: `automations.customRepeat.unit.${
                                    builder.customUnit === "minute"
                                      ? "minute"
                                      : builder.customUnit === "daily"
                                        ? "day"
                                        : builder.customUnit === "weekly"
                                          ? "week"
                                          : builder.customUnit === "monthly"
                                            ? "month"
                                            : builder.customUnit === "yearly"
                                              ? "year"
                                              : "hour"
                                  }`,
                                }),
                              },
                            )}
                          </span>
                          <AutomationChevronDownIcon />
                        </button>
                      ) : null}

                      {/* 一次性任务的「开始」就是它的执行日期，直接放在时间前面。 */}
                      {builder.frequency === "none" ? (
                        <EndDatePicker
                          variant="pill"
                          ariaLabel={intl.formatMessage({
                            id: "automations.form.schedule.date",
                          })}
                          value={builder.startDate ?? toDateInputValue(Date.now())}
                          min={toDateInputValue(Date.now())}
                          disabled={false}
                          intl={intl}
                          onChange={(value) => {
                            markFieldTouched("schedule");
                            setBuilder((prev) => ({ ...prev, startDate: value }));
                          }}
                        />
                      ) : null}

                      {builder.frequency !== "custom" && builder.frequency !== "hourly" ? (
                        <>
                          {/* 修复原因：连接词曾单独使用二级色，和相邻 tag 主文字形成错误的高亮断层。 */}
                          <span className="text-foreground">
                            {intl.formatMessage({
                              id: "automations.form.schedule.at",
                            })}
                          </span>
                          <TimeOfDayPicker
                            hour={builder.hour}
                            minute={builder.minute}
                            title={scheduleTimezoneLabel}
                            ariaLabel={intl.formatMessage({
                              id: "automations.form.schedule.time",
                            })}
                            onChange={(hour, minute) => {
                              markFieldTouched("schedule");
                              setBuilder((prev) => ({ ...prev, hour, minute }));
                            }}
                          />
                        </>
                      ) : null}

                      {builder.frequency === "hourly" ? (
                        <div className="flex items-center gap-1 text-ui-base leading-5 text-foreground">
                          <span>
                            {intl.formatMessage({
                              id: "automations.form.schedule.minutePrefix",
                            })}
                          </span>
                          <Select
                            value={String(builder.minute)}
                            onValueChange={(value) => {
                              markFieldTouched("schedule");
                              setBuilder((prev) => ({
                                ...prev,
                                minute: Number(value),
                              }));
                            }}
                          >
                            <SelectTrigger
                              variant="ghost"
                              className="h-auto w-14 rounded-full border-0 bg-hover py-px pl-2 text-ui-base leading-5 tabular-nums hover:bg-selected"
                            >
                              <SelectValue>{pad2(builder.minute)}</SelectValue>
                            </SelectTrigger>
                            <SelectContent className="max-h-60">
                              {Array.from({ length: 60 }, (_, value) => (
                                <SelectItem key={value} value={String(value)}>
                                  {pad2(value)}
                                </SelectItem>
                              ))}
                            </SelectContent>
                          </Select>
                          <span>
                            {intl.formatMessage({
                              id: "automations.form.schedule.minuteSuffix",
                            })}
                          </span>
                        </div>
                      ) : null}

                      {builder.frequency === "custom" && builder.customUnit === "hourly" ? (
                        <div className="flex items-center gap-1 text-ui-base leading-5 text-foreground">
                          <span>
                            {intl.formatMessage({
                              id: "automations.form.schedule.at",
                            })}
                          </span>
                          <Select
                            value={String(builder.minute)}
                            onValueChange={(value) => {
                              markFieldTouched("schedule");
                              setBuilder((prev) => ({
                                ...prev,
                                minute: Number(value),
                              }));
                            }}
                          >
                            <SelectTrigger
                              variant="ghost"
                              className="h-auto w-16 rounded-full border-0 bg-hover py-px pl-2 text-ui-base leading-5 tabular-nums hover:bg-selected"
                            >
                              <SelectValue>{pad2(builder.minute)}</SelectValue>
                            </SelectTrigger>
                            <SelectContent className="max-h-60">
                              {Array.from({ length: 60 }, (_, value) => (
                                <SelectItem key={value} value={String(value)}>
                                  {pad2(value)}
                                </SelectItem>
                              ))}
                            </SelectContent>
                          </Select>
                          <span>
                            {intl.formatMessage({
                              id: "automations.customRepeat.minutes",
                            })}
                          </span>
                        </div>
                      ) : null}

                      {builder.frequency === "custom" && builder.customUnit === "yearly" ? (
                        <MonthDayPicker
                          month={builder.customMonth}
                          day={builder.customMonthDays[0] ?? 1}
                          intl={intl}
                          onChange={(month, day) => {
                            markFieldTouched("schedule");
                            setBuilder((prev) => ({
                              ...prev,
                              customMonth: month,
                              customMonthDays: [day],
                            }));
                          }}
                        />
                      ) : null}

                      {builder.frequency === "custom" &&
                      builder.customUnit !== "hourly" &&
                      builder.customUnit !== "minute" ? (
                        <>
                          <span className="text-foreground">
                            {intl.formatMessage({
                              id: "automations.form.schedule.at",
                            })}
                          </span>
                          <TimeOfDayPicker
                            hour={builder.hour}
                            minute={builder.minute}
                            title={scheduleTimezoneLabel}
                            ariaLabel={intl.formatMessage({
                              id: "automations.form.schedule.time",
                            })}
                            onChange={(hour, minute) => {
                              markFieldTouched("schedule");
                              setBuilder((prev) => ({ ...prev, hour, minute }));
                            }}
                          />
                        </>
                      ) : null}

                      <button
                        type="button"
                        data-testid={TID_AUTOMATION_SCHEDULE_DELETE}
                        onClick={handleRemoveSchedule}
                        className="absolute right-1 top-1 flex size-7 items-center justify-center rounded-full text-foreground-subtle transition-colors hover:bg-destructive-surface hover:text-destructive-surface-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-destructive/40"
                        aria-label={intl.formatMessage({ id: "automations.schedule.remove" })}
                      >
                        <AutomationTrashIcon />
                      </button>
                    </div>

                    {/* 第二行只对重复任务有意义：一次性任务的日期与时刻已经全部在主行，
                        再复述一遍既占高度又让「调度选项」这个入口看着像还有更多设置。 */}
                    {builder.frequency !== "none" ? (
                      <button
                        type="button"
                        data-testid={TID_AUTOMATION_SCHEDULE_OPTIONS_OPEN}
                        aria-label={intl.formatMessage({
                          id: "automations.schedule.summary.edit",
                        })}
                        onClick={() => setScheduleOptionsOpen(true)}
                        className="flex min-w-0 items-center gap-1 rounded-full pl-1 pt-1 text-left text-ui-base leading-5 text-foreground-subtle transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-input-border-focused"
                      >
                        <span
                          data-testid={TID_AUTOMATION_SCHEDULE_PREVIEW}
                          className="min-w-0 truncate"
                        >
                          {scheduleSummary}
                        </span>
                        {/* 这个入口打开的是弹窗，不是就地展开：用右向箭头表达跳转，避免误导。 */}
                        <ChevronRight
                          className="size-3.5 shrink-0 text-foreground-subtle"
                          strokeWidth={2}
                          aria-hidden="true"
                        />
                      </button>
                    ) : null}

                    {oneShotScheduleInvalid ? (
                      <p className="pl-1 pt-1 text-ui-base leading-5 text-destructive">
                        {intl.formatMessage({ id: "automations.form.schedule.invalidStart" })}
                      </p>
                    ) : null}
                  </>
                )}

                {scheduleRemoved && removedScheduleSnapshotRef.current ? (
                  <button
                    type="button"
                    data-testid={TID_AUTOMATION_SCHEDULE_UNDO}
                    onClick={handleUndoScheduleRemoval}
                    className="inline-flex items-center gap-1 self-start rounded-full bg-hover px-2 py-px text-ui-base leading-5 text-foreground-subtle transition-colors hover:bg-selected hover:text-foreground"
                  >
                    <Undo2 className="size-3.5" strokeWidth={2} aria-hidden="true" />
                    {intl.formatMessage({ id: "automations.schedule.undoRemove" })}
                  </button>
                ) : null}

                <AutomationScheduleOptionsDialog
                  builder={builder}
                  catchUpMissed={catchUpMissed}
                  endAt={endAt}
                  maxRunsInput={maxRunsInput}
                  open={scheduleOptionsOpen}
                  onOpenChange={setScheduleOptionsOpen}
                  onConfirm={({
                    startDate,
                    endAt: nextEndAt,
                    maxRunsInput: nextMaxRunsInput,
                    catchUpMissed: nextCatchUpMissed,
                  }) => {
                    // 弹窗只回写父表单草稿，保存仍由页面底部按钮统一提交。
                    markFieldTouched("schedule");
                    setBuilder((prev) => ({ ...prev, startDate }));
                    setEndAt(nextEndAt);
                    setMaxRunsInput(nextMaxRunsInput);
                    setCatchUpMissed(nextCatchUpMissed);
                  }}
                />

                <CustomRepeatDialog
                  builder={builder}
                  endAt={endAt}
                  intl={intl}
                  open={customRepeatOpen}
                  onOpenChange={setCustomRepeatOpen}
                  onConfirm={({
                    interval,
                    unit,
                    weekdays,
                    monthDays,
                    monthlyMode,
                    endAt: nextEndAt,
                  }) => {
                    markFieldTouched("schedule");
                    setScheduleRemoved(false);
                    setBuilder((prev) => ({
                      ...prev,
                      frequency: "custom",
                      customInterval: interval,
                      customUnit: unit,
                      customWeekdays: weekdays,
                      customMonthDays: monthDays,
                      customMonthlyMode: monthlyMode,
                    }));
                    setEndAt(nextEndAt);
                  }}
                />
              </div>
            )}

            {/* Instructions + 底部项目/模型选择器 */}
            <div className={AUTOMATION_FORM_FIELD_CLASSNAME}>
              <label
                className="text-ui-base font-normal leading-5 text-foreground-subtle"
                htmlFor="automation-prompt"
              >
                {intl.formatMessage({ id: "automations.form.prompt.label" })}
              </label>
              <AutomationInstructionsComposer
                invalid={validationErrors.has("prompt") && !prompt.trim()}
              >
                <AutomationInstructionsTextarea
                  id="automation-prompt"
                  data-testid={TID_AUTOMATION_FORM_PROMPT}
                  value={prompt}
                  onChange={(event) => {
                    markFieldTouched("prompt");
                    clearRequiredFieldValidation("prompt");
                    setPrompt(event.target.value);
                  }}
                  placeholder={intl.formatMessage({
                    id: "automations.edit.promptPlaceholder",
                  })}
                  aria-invalid={validationErrors.has("prompt") && !prompt.trim()}
                />
                <AutomationInstructionsToolbar>
                  <div className="flex min-w-0 flex-wrap items-center gap-0 text-foreground-subtle">
                    {/* 项目选择器:新建复用输入框空态的项目菜单;编辑锁定为 automation 所属项目 */}
                    {editing ? (
                      <Button
                        type="button"
                        variant="ghost"
                        size="xs"
                        disabled
                        className="h-auto min-h-7 gap-1 rounded-full px-2 py-1 text-ui-base font-normal leading-normal"
                      >
                        {isSelectedConversationWorkspace ? (
                          <MessageCircle className="size-3.5" aria-hidden="true" />
                        ) : (
                          <FolderOpen className="size-3.5" aria-hidden="true" />
                        )}
                        <span className="max-w-40 truncate">{selectedWorkspaceDisplayLabel}</span>
                      </Button>
                    ) : workspaceOptions.length > 0 ? (
                      <Select value={workspaceKey ?? ""} onValueChange={handleSelectProject}>
                        <SelectTrigger
                          data-testid="automation-project-select"
                          variant="ghost"
                          aria-invalid={workspaceTargetRequired}
                          className={AUTOMATION_INSTRUCTIONS_TOOLBAR_TRIGGER_CLASSNAME}
                        >
                          <FolderOpen className="size-4" aria-hidden="true" />
                          <SelectValue
                            placeholder={intl.formatMessage({
                              id: "automations.form.project.selectionPlaceholder",
                            })}
                          />
                        </SelectTrigger>
                        <SelectContent>
                          {workspaceOptions.map((option) => (
                            <SelectItem
                              key={resolveAutomationWorkspaceSelectionKey(option)}
                              value={resolveAutomationWorkspaceSelectionKey(option)}
                              data-project-id={option.projectId}
                              data-project-name={option.label}
                            >
                              {option.label}
                            </SelectItem>
                          ))}
                        </SelectContent>
                      </Select>
                    ) : (
                      <Button
                        type="button"
                        variant="ghost"
                        size="xs"
                        disabled
                        className="h-auto min-h-7 gap-1 rounded-full px-2 py-1 text-ui-base font-normal leading-normal text-foreground-subtlest"
                      >
                        <FolderOpen className="size-3.5" aria-hidden="true" />
                        {intl.formatMessage({
                          id: "automations.form.project.localRequired",
                        })}
                      </Button>
                    )}

                    {/* Bugfix：自动化曾复制首页权限菜单，导致图标、字号和选中态逐渐分叉。
                        直接复用首页 ConfigSelect，只覆盖紧凑 trigger 布局。 */}
                    <ConfigSelect
                      option={modeOption}
                      onValueChange={(value) =>
                        confirmMode(value, () => {
                          markFieldTouched("mode");
                          modeManuallyChangedRef.current = true;
                          modeRef.current = value;
                          setMode(value);
                        })
                      }
                      tooltipTitle={intl.formatMessage({
                        id: "chat.toolbar.mode.label",
                      })}
                      triggerVariant="ghost"
                      triggerSize="default"
                      triggerClassName={cn(
                        AUTOMATION_INSTRUCTIONS_TOOLBAR_TRIGGER_CLASSNAME,
                        "w-fit max-w-56 min-w-0 shrink justify-start gap-1 px-2",
                      )}
                      labelVisibilityClassName="inline-flex min-w-0 truncate text-left"
                      provider={ZCODE_AGENT_PROVIDER}
                      restoreFocusSelector={null}
                    />
                  </div>

                  {/* 模型 / 推理强度在右侧成组，和左侧 workspace / 权限形成清晰分区。 */}
                  <div className="flex min-w-0 flex-wrap items-center justify-end gap-0 text-foreground-subtle">
                    <ModelConfigSelect
                      modelGroups={modelSelectGroups}
                      normalizedValue={selectedModelItem?.value ?? ""}
                      triggerLabel={modelTriggerLabel}
                      showManageModelsAction={Boolean(onManageModels)}
                      lockReasonMessage=""
                      isItemLocked={MODEL_ITEM_NEVER_LOCKED}
                      onValueChange={handleModelValueChange}
                      tooltipTitle={intl.formatMessage({
                        id: "chat.toolbar.model.label",
                      })}
                      manageModelsLabel={intl.formatMessage({
                        id: "chat.toolbar.model.manageModels",
                      })}
                      onManageModels={onManageModels}
                      contentSide="top"
                      focusSelectorOnClose={null}
                      labelVisibilityClassName="hidden @sm/composer:inline-flex"
                      indicatorClassName="hidden @sm/composer:block"
                      triggerClassName={cn(
                        AUTOMATION_INSTRUCTIONS_TOOLBAR_TRIGGER_CLASSNAME,
                        "w-fit max-w-72 min-w-0 shrink @max-sm/composer:size-7 @max-sm/composer:justify-center @max-sm/composer:gap-0 @max-sm/composer:p-0",
                      )}
                      triggerIconClassName="inline-flex @sm/composer:hidden"
                      disabled={modelSelectionRead.state.status !== "ready"}
                    />
                    {modelSelectionRead.state.status === "error" ? (
                      <Button
                        type="button"
                        variant="ghost"
                        size="xs"
                        onClick={modelSelectionRead.reload}
                      >
                        {intl.formatMessage({ id: "common.retry" })}
                      </Button>
                    ) : null}
                    {thoughtLevelOption ? (
                      <ThoughtLevelCycleControl
                        intl={intl}
                        option={thoughtLevelOption}
                        provider={ZCODE_AGENT_PROVIDER}
                        triggerRef={thoughtTriggerRef}
                        indicatorClassName="hidden @xl/composer:block"
                        triggerClassName={cn(
                          AUTOMATION_INSTRUCTIONS_TOOLBAR_TRIGGER_CLASSNAME,
                          "@max-sm/composer:size-7 @max-sm/composer:justify-center @max-sm/composer:p-0",
                        )}
                        restoreFocusSelector={null}
                        labelVisibilityClassName="hidden @xl/composer:inline-flex"
                        onValueChange={(value) => {
                          // 待生效预约的草稿身份也来自 draftSelection（effectiveSelection 为 null）。
                          if (!draftSelection) return;
                          markFieldTouched("thoughtLevel");
                          // 用户改档位时以正在显示的模型身份形成新意图；只读刷新不改表单。
                          modelSelection.current = effectiveModelValue;
                          setModel(effectiveModelValue);
                          thoughtManuallyChangedRef.current = true;
                          thoughtLevelRef.current = value;
                          setThoughtLevel(value);
                        }}
                      />
                    ) : null}
                  </div>
                </AutomationInstructionsToolbar>
              </AutomationInstructionsComposer>
              {/* 目标落点决定数据写进哪个项目/环境，缺目标时给可见提示（提交按钮同时被禁用）。 */}
              {workspaceTargetRequired ? (
                <p
                  data-testid="automation-project-required"
                  className="pl-1 text-ui-base leading-5 text-danger"
                >
                  {intl.formatMessage({ id: "automations.form.project.selectionRequired" })}
                </p>
              ) : null}
            </div>

            {/* 「设为会话目标」段：会话持续目标 + 执行截止 + 承载会话。
                模型/项目/权限选择都在上面的 Instructions 工具栏内，因此本段紧随其后。 */}
            <div className={AUTOMATION_FORM_FIELD_CLASSNAME}>
              <label className="text-ui-base font-normal leading-5 text-foreground-subtle">
                {intl.formatMessage({ id: "automations.form.goalSection" })}
              </label>
              <div className="flex w-full flex-col gap-3">
                <div className="flex w-full flex-col gap-1.5">
                  <label
                    className="text-ui-base font-normal leading-5 text-foreground-subtle"
                    htmlFor="automation-goal-objective"
                  >
                    {intl.formatMessage({ id: "automations.form.objective" })}
                  </label>
                  <textarea
                    id="automation-goal-objective"
                    value={objective}
                    onChange={(event) => {
                      setObjective(event.target.value);
                    }}
                    rows={3}
                    maxLength={2000}
                    placeholder={intl.formatMessage({
                      id: "automations.form.objectivePlaceholder",
                    })}
                    className={cn(
                      "w-full resize-none rounded-xl border border-input-border bg-input px-3 py-2 text-foreground placeholder:text-foreground-subtlest",
                      AUTOMATION_FORM_INPUT_TYPOGRAPHY_CLASSNAME,
                      "outline-none transition-colors focus:border-input-border-hover",
                    )}
                  />
                </div>
                <div className="flex w-full flex-col gap-1.5">
                  <label className="text-ui-base font-normal leading-5 text-foreground-subtle">
                    {intl.formatMessage({ id: "automations.form.deadline" })}
                  </label>
                  <div
                    className={cn(
                      "flex flex-wrap items-center gap-2 rounded-lg",
                      deadlineError && "outline outline-1 outline-destructive/40",
                    )}
                  >
                    <EndDatePicker
                      disabled={false}
                      intl={intl}
                      min={toDateInputValue(Date.now())}
                      value={
                        deadlineMs
                          ? toDateInputValue(deadlineMs)
                          : intl.formatMessage({ id: "automations.form.deadlinePlaceholder" })
                      }
                      onChange={(dateValue) =>
                        setDeadlineFromParts(dateValue, deadlineHour, deadlineMinute)
                      }
                    />
                    <TimeOfDayPicker
                      hour={deadlineHour}
                      minute={deadlineMinute}
                      onChange={(hour, minute) =>
                        setDeadlineFromParts(
                          toDateInputValue(deadlineMs ?? Date.now()),
                          hour,
                          minute,
                        )
                      }
                    />
                    {deadlineMs !== undefined ? (
                      <button
                        type="button"
                        className="text-ui-sm font-medium text-foreground-subtle underline-offset-4 transition-colors hover:text-destructive hover:underline"
                        onClick={() => {
                          setDeadlineMs(undefined);
                          setDeadlineError(false);
                        }}
                      >
                        {intl.formatMessage({ id: "automations.form.deadlineClear" })}
                      </button>
                    ) : null}
                  </div>
                  <span
                    className={cn(
                      "text-ui-sm leading-4",
                      deadlineError ? "text-destructive" : "text-foreground-subtle",
                    )}
                  >
                    {deadlineError
                      ? intl.formatMessage({ id: "automations.form.deadlineInvalid" })
                      : intl.formatMessage({ id: "automations.form.deadlineHint" })}
                  </span>
                </div>
                <div className="flex w-full flex-col gap-1.5">
                  <label className="text-ui-base font-normal leading-5 text-foreground-subtle">
                    {intl.formatMessage({ id: "automations.form.targetSession" })}
                  </label>
                  <Select
                    value={targetTaskId ?? AUTO_NEW_SESSION_VALUE}
                    onValueChange={(value) => {
                      // 丢弃受控值注册竞争产生的空串回调（与计划下拉同口径），避免仅打开编辑就清掉挂会话。
                      if (!value) return;
                      setTargetTaskId(value === AUTO_NEW_SESSION_VALUE ? undefined : value);
                    }}
                  >
                    <SelectTrigger className="h-9 w-full rounded-xl border border-input-border bg-input px-3 text-foreground data-[placeholder]:text-foreground-subtlest">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value={AUTO_NEW_SESSION_VALUE}>
                        {intl.formatMessage({ id: "automations.form.targetSessionAutoNew" })}
                      </SelectItem>
                      {sessionsLoading && sessionOptions === null ? (
                        <div className="px-3 py-2 text-ui-sm text-foreground-subtle">
                          {intl.formatMessage({ id: "automations.form.targetSessionLoading" })}
                        </div>
                      ) : null}
                      {(sessionOptions ?? []).map((session) => (
                        <SelectItem key={session.sessionId} value={session.sessionId}>
                          <span title={session.sessionId} className="block truncate">
                            {session.title?.trim() ||
                              intl.formatMessage({ id: "chat.sessionTitleFallback" })}
                          </span>
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                  <span className="text-ui-sm leading-4 text-foreground-subtle">
                    {intl.formatMessage({ id: "automations.form.targetSessionHint" })}
                  </span>
                </div>
              </div>
            </div>
          </form>
        ) : (
          // History tab：运行历史内联表
          <div>
            {/* 修复原因：运行条件已在设置入口说明，历史页重复提示会挤占表格上方空间。 */}
            {runsLoading && runs.length === 0 ? (
              <div className="flex h-32 items-center justify-center">
                <Spinner className="size-5" />
              </div>
            ) : runsEntry?.status === "error" ? (
              <div className="rounded-lg border border-destructive/30 bg-destructive/10 px-3 py-2 text-ui-sm text-destructive">
                {runsEntry.error}
              </div>
            ) : runs.length === 0 ? (
              // 定时任务曾仅渲染透明的 py-10 文本块，缺少与闲时任务一致的空态背景、边框和高度。
              <AutomationHistoryEmptyState>
                {intl.formatMessage({ id: "automations.runs.empty" })}
              </AutomationHistoryEmptyState>
            ) : (
              <div className="overflow-x-auto rounded-[8px]">
                {/* 修复原因：运行历史使用可缩放字号，不能继续绑定固定 18px 行高。 */}
                <table className="w-full text-left text-ui-base font-normal leading-normal tracking-[-0.08px]">
                  <thead className="bg-surface text-foreground-subtle">
                    <tr className="h-[30px] border-b border-border">
                      <th className="px-4 font-normal">
                        {intl.formatMessage({
                          id: "automations.runs.col.triggered",
                        })}
                      </th>
                      <th className="px-4 font-normal">
                        {intl.formatMessage({
                          id: "automations.runs.col.trigger",
                        })}
                      </th>
                      <th className="px-4 font-normal">
                        {intl.formatMessage({
                          id: "automations.runs.col.status",
                        })}
                      </th>
                      <th className="px-4 font-normal">
                        {intl.formatMessage({
                          id: "automations.runs.col.duration",
                        })}
                      </th>
                      <th className="px-4 font-normal" />
                    </tr>
                  </thead>
                  <tbody>
                    {pagedRuns.map((run) => {
                      const status = resolveRunStatus(run);
                      const statusLabel = intl.formatMessage({
                        id: `automations.runs.status.${status}`,
                      });
                      const statusBadge = (
                        <span className="flex items-center text-ui-base leading-5 tracking-[-0.18px]">
                          <span className="flex size-5 shrink-0 items-center justify-center">
                            <span
                              className={cn(
                                "inline-block size-1.5 rounded-full",
                                RUN_STATUS_DOT_CLASS[status],
                              )}
                            />
                          </span>
                          <span className={RUN_STATUS_TEXT_CLASS[status]}>{statusLabel}</span>
                        </span>
                      );
                      const canOpenSession = Boolean(run.sessionId && onOpenSession);
                      const hasActions = canOpenSession || Boolean(onDeleteRun);
                      return (
                        <tr
                          key={run.runId}
                          className="h-[46px] border-b border-border transition-colors last:border-b-0 hover:bg-surface-hover"
                        >
                          <td className="whitespace-nowrap px-4 text-foreground-subtle">
                            {formatDateTime(run.scheduledAt ?? run.createdAt)}
                          </td>
                          <td className="whitespace-nowrap px-4 text-foreground-subtle">
                            {intl.formatMessage({
                              id: `automations.trigger.${run.trigger}`,
                            })}
                          </td>
                          <td className="px-4">
                            {status === "failed" ? (
                              <TooltipProvider>
                                <Tooltip>
                                  <TooltipTrigger asChild>{statusBadge}</TooltipTrigger>
                                  <TooltipContent
                                    side="top"
                                    align="start"
                                    sideOffset={6}
                                    className="max-w-96 whitespace-normal break-words"
                                  >
                                    {run.error?.trim() ||
                                      intl.formatMessage({
                                        id: "automations.runs.errorUnavailable",
                                      })}
                                  </TooltipContent>
                                </Tooltip>
                              </TooltipProvider>
                            ) : (
                              statusBadge
                            )}
                          </td>
                          <td className="whitespace-nowrap px-4 text-foreground-subtle">
                            {formatDuration(run.createdAt, run.updatedAt)}
                          </td>
                          <td className="px-4">
                            <div className="flex items-center justify-end">
                              {hasActions ? (
                                <DropdownMenu>
                                  <DropdownMenuTrigger asChild>
                                    <button
                                      type="button"
                                      aria-label={intl.formatMessage({
                                        id: "automations.moreActions",
                                      })}
                                      className="flex size-6 items-center justify-center rounded-[6px] text-foreground-subtle transition-colors hover:bg-white/10 hover:text-foreground data-[state=open]:bg-white/10 data-[state=open]:text-foreground"
                                    >
                                      <AutomationMoreHorizontalIcon
                                        className="size-4"
                                        aria-hidden="true"
                                      />
                                    </button>
                                  </DropdownMenuTrigger>
                                  <DropdownMenuContent
                                    align="end"
                                    sideOffset={4}
                                    className="min-w-[160px]"
                                  >
                                    {canOpenSession ? (
                                      <DropdownMenuItem
                                        onSelect={() => onOpenSession?.(run.sessionId!)}
                                      >
                                        <AutomationExternalLinkIcon
                                          className="size-3.5"
                                          aria-hidden="true"
                                        />
                                        {intl.formatMessage({
                                          id: "automations.runs.openSession",
                                        })}
                                      </DropdownMenuItem>
                                    ) : null}
                                    {onDeleteRun ? (
                                      <>
                                        {canOpenSession ? <DropdownMenuSeparator /> : null}
                                        <DropdownMenuItem
                                          variant="destructive"
                                          onSelect={() => onDeleteRun(run.runId)}
                                        >
                                          <AutomationTrashIcon />
                                          {intl.formatMessage({
                                            id: "automations.runs.delete",
                                          })}
                                        </DropdownMenuItem>
                                      </>
                                    ) : null}
                                  </DropdownMenuContent>
                                </DropdownMenu>
                              ) : null}
                            </div>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
            {runs.length > 0 && runsTotalPages > 1 ? (
              <nav className="mt-4 flex items-center justify-between text-ui-base">
                <button
                  type="button"
                  disabled={runsCurrentPage <= 1}
                  onClick={() => setRunsPage(Math.max(1, runsCurrentPage - 1))}
                  className="inline-flex items-center gap-1.5 rounded-md px-2 py-1 text-foreground-subtle transition-colors hover:text-foreground disabled:pointer-events-none disabled:opacity-40"
                >
                  <ArrowLeft className="size-3.5" aria-hidden="true" />
                  {intl.formatMessage({ id: "automations.runs.prevPage" })}
                </button>
                <div className="flex items-center gap-1">
                  {runsPageItems.map((item, index) =>
                    item === "ellipsis" ? (
                      <span
                        key={`ellipsis-${index}`}
                        className="flex size-7 items-center justify-center text-foreground-subtlest"
                        aria-hidden="true"
                      >
                        …
                      </span>
                    ) : (
                      <button
                        key={item}
                        type="button"
                        aria-current={item === runsCurrentPage ? "page" : undefined}
                        onClick={() => setRunsPage(item)}
                        className={cn(
                          "inline-flex size-7 items-center justify-center rounded-[6px] transition-colors",
                          item === runsCurrentPage
                            ? "bg-surface text-foreground"
                            : "text-foreground-subtle hover:bg-surface-hover hover:text-foreground",
                        )}
                      >
                        {item}
                      </button>
                    ),
                  )}
                </div>
                <button
                  type="button"
                  disabled={runsCurrentPage >= runsTotalPages}
                  onClick={() => setRunsPage(Math.min(runsTotalPages, runsCurrentPage + 1))}
                  className="inline-flex items-center gap-1.5 rounded-md px-2 py-1 text-foreground-subtle transition-colors hover:text-foreground disabled:pointer-events-none disabled:opacity-40"
                >
                  {intl.formatMessage({ id: "automations.runs.nextPage" })}
                  <ArrowRight className="size-3.5" aria-hidden="true" />
                </button>
              </nav>
            ) : null}
          </div>
        )}
      </div>
    </>
  );
}
