// 「调度选项」弹窗：只编辑开始 / 结束 / 错过三组正交设置，不改频率与时间。
// 单一所有者仍是 AutomationEditView 的调度草稿；确定只回写一次，不落库。

import { useEffect, useMemo, useState } from "react";
import { X } from "lucide-react";
import {
  TID_AUTOMATION_SCHEDULE_OPTIONS_CONFIRM,
  TID_AUTOMATION_START_DATE_PICK,
} from "@zcode/shared/test-ids";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog.js";
import { cn } from "@/components/lib/utils.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import {
  formatGmtOffset,
  resolveAutomationScheduleOptionsErrors,
  type CronBuilderState,
} from "@/settings/automationFormat.js";
import {
  EndDatePicker,
  localDateEndTimestamp,
  toDateInputValue,
} from "@/settings/automationScheduleDatePicker.js";

interface AutomationScheduleOptionsConfirmValue {
  startDate: string | undefined;
  endAt: number | undefined;
  maxRunsInput: string;
  catchUpMissed: boolean;
}

type StartMode = "asap" | "date";
type RunsMode = "unlimited" | "limit";
type EndMode = "none" | "date";

const RADIO_CLASSNAME = "mt-0.5 size-3.5 shrink-0 accent-primary";
const OPTION_ROW_CLASSNAME = "flex cursor-pointer items-start gap-2 text-ui-base leading-5";

export function AutomationScheduleOptionsDialog({
  builder,
  catchUpMissed,
  endAt,
  maxRunsInput,
  onConfirm,
  onOpenChange,
  open,
}: {
  builder: CronBuilderState;
  catchUpMissed: boolean;
  endAt: number | undefined;
  maxRunsInput: string;
  onConfirm: (value: AutomationScheduleOptionsConfirmValue) => void;
  onOpenChange: (open: boolean) => void;
  open: boolean;
}) {
  const { intl } = useZCodeIntl();
  // 不重复任务只跑一次：没有「结束」语义，开始也只能是具体时刻。
  const recurring = builder.frequency !== "none";

  const [startMode, setStartMode] = useState<StartMode>(() =>
    recurring && !builder.startDate ? "asap" : "date",
  );
  const [startDate, setStartDate] = useState(
    () => builder.startDate ?? toDateInputValue(Date.now()),
  );
  const [runsMode, setRunsMode] = useState<RunsMode>(() =>
    maxRunsInput.trim() ? "limit" : "unlimited",
  );
  const [runsInput, setRunsInput] = useState(maxRunsInput);
  const [endMode, setEndMode] = useState<EndMode>(() => (endAt !== undefined ? "date" : "none"));
  const [endDate, setEndDate] = useState(() =>
    toDateInputValue(endAt ?? Date.now() + 7 * 24 * 60 * 60 * 1_000),
  );
  const [catchUp, setCatchUp] = useState(catchUpMissed);

  // 与 CustomRepeatDialog 同样在每次打开时从 props 重置，避免上一次未确认的编辑残留。
  useEffect(() => {
    if (!open) return;
    setStartMode(recurring && !builder.startDate ? "asap" : "date");
    setStartDate(builder.startDate ?? toDateInputValue(Date.now()));
    setRunsMode(maxRunsInput.trim() ? "limit" : "unlimited");
    setRunsInput(maxRunsInput);
    setEndMode(endAt !== undefined ? "date" : "none");
    setEndDate(toDateInputValue(endAt ?? Date.now() + 7 * 24 * 60 * 60 * 1_000));
    setCatchUp(catchUpMissed);
  }, [builder.startDate, catchUpMissed, endAt, maxRunsInput, open, recurring]);

  // 视图只负责把本地选择映射成校验输入；规则本身留在纯函数里，便于单测与复用。
  const errors = useMemo(
    () =>
      resolveAutomationScheduleOptionsErrors({
        frequency: builder.frequency,
        startDate: startMode === "date" ? startDate : undefined,
        hour: builder.hour,
        minute: builder.minute,
        maxRunsInput: recurring && runsMode === "limit" ? runsInput : "",
        endAt: recurring && endMode === "date" ? localDateEndTimestamp(endDate) : undefined,
      }),
    [
      builder.frequency,
      builder.hour,
      builder.minute,
      endDate,
      endMode,
      recurring,
      runsInput,
      runsMode,
      startDate,
      startMode,
    ],
  );

  const hasErrors = errors.size > 0;

  const handleConfirm = () => {
    if (hasErrors) return;
    onConfirm({
      startDate: recurring && startMode === "asap" ? undefined : startDate,
      endAt: recurring && endMode === "date" ? localDateEndTimestamp(endDate) : undefined,
      maxRunsInput: recurring && runsMode === "limit" ? runsInput.trim() : "",
      catchUpMissed: catchUp,
    });
    onOpenChange(false);
  };

  const todayInput = toDateInputValue(Date.now());

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        className="max-h-[calc(100vh-2rem)] w-[460px] gap-0 overflow-y-auto border-border bg-card p-0 shadow-[0_20px_25px_-5px_rgba(0,0,0,0.1),0_8px_10px_-6px_rgba(0,0,0,0.1)]"
        aria-describedby={undefined}
        showCloseButton={false}
      >
        <DialogHeader className="px-5 pb-2 pt-5">
          <DialogTitle className="text-ui-xl font-medium leading-[26px] tracking-[-0.12px]">
            {intl.formatMessage({ id: "automations.schedule.options.title" })}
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

        <p className="px-5 pb-4 text-ui-base leading-5 text-foreground-subtle">
          {intl.formatMessage(
            { id: "automations.schedule.timezone.hint" },
            { offset: formatGmtOffset() },
          )}
        </p>

        <div className="space-y-5 px-5 pb-5">
          <section className="flex flex-col gap-2">
            <h3 className="text-ui-base font-medium leading-5 text-foreground">
              {intl.formatMessage({ id: "automations.schedule.options.start.label" })}
            </h3>
            {recurring ? (
              <label className={OPTION_ROW_CLASSNAME}>
                <input
                  type="radio"
                  name="automation-schedule-start"
                  className={RADIO_CLASSNAME}
                  checked={startMode === "asap"}
                  onChange={() => setStartMode("asap")}
                />
                <span>
                  <span className="block text-foreground">
                    {intl.formatMessage({ id: "automations.schedule.options.start.asap" })}
                  </span>
                  <span className="block text-foreground-subtle">
                    {intl.formatMessage({ id: "automations.schedule.options.start.asapHint" })}
                  </span>
                </span>
              </label>
            ) : null}
            <label className={OPTION_ROW_CLASSNAME}>
              <input
                type="radio"
                name="automation-schedule-start"
                data-testid={TID_AUTOMATION_START_DATE_PICK}
                className={RADIO_CLASSNAME}
                checked={startMode === "date"}
                onChange={() => setStartMode("date")}
              />
              <span className="flex min-w-0 flex-wrap items-center gap-2">
                <span className="text-foreground">
                  {intl.formatMessage({ id: "automations.schedule.options.start.date" })}
                </span>
                {startMode === "date" ? (
                  <EndDatePicker
                    value={startDate}
                    min={todayInput}
                    disabled={false}
                    intl={intl}
                    onChange={setStartDate}
                  />
                ) : null}
              </span>
            </label>
            {errors.has("startDateRequired") || errors.has("startDateNotFuture") ? (
              <p className="text-ui-base leading-5 text-destructive">
                {intl.formatMessage({
                  id: errors.has("startDateNotFuture")
                    ? "automations.schedule.options.start.futureRequired"
                    : "automations.schedule.options.start.dateRequired",
                })}
              </p>
            ) : null}
          </section>

          {recurring ? (
            <section className="flex flex-col gap-2">
              <h3 className="text-ui-base font-medium leading-5 text-foreground">
                {intl.formatMessage({ id: "automations.schedule.options.end.label" })}
              </h3>

              <div className="flex flex-col gap-1.5">
                <span className="text-ui-base leading-5 text-foreground-subtle">
                  {intl.formatMessage({ id: "automations.schedule.options.end.runs" })}
                </span>
                <label className={OPTION_ROW_CLASSNAME}>
                  <input
                    type="radio"
                    name="automation-schedule-runs"
                    className={RADIO_CLASSNAME}
                    checked={runsMode === "unlimited"}
                    onChange={() => setRunsMode("unlimited")}
                  />
                  <span className="text-foreground">
                    {intl.formatMessage({ id: "automations.schedule.options.end.runsUnlimited" })}
                  </span>
                </label>
                <label className={cn(OPTION_ROW_CLASSNAME, "items-center")}>
                  <input
                    type="radio"
                    name="automation-schedule-runs"
                    className={cn(RADIO_CLASSNAME, "mt-0")}
                    checked={runsMode === "limit"}
                    onChange={() => {
                      setRunsMode("limit");
                      // 从「不限」切到「最多」时给一个合法初值，避免立刻显示空值错误。
                      if (!runsInput.trim()) setRunsInput("1");
                    }}
                  />
                  <span className="flex items-center gap-1.5 text-foreground">
                    {intl.formatMessage({ id: "automations.schedule.options.end.runsAtMost" })}
                    {runsMode === "limit" ? (
                      <Input
                        value={runsInput}
                        inputMode="numeric"
                        aria-invalid={errors.has("maxRunsInvalid")}
                        className="h-8 w-16 rounded-lg border-input-border bg-input px-2 text-center tabular-nums text-foreground"
                        onChange={(event) => {
                          // 只接受纯数字文本，避免把 "1e3"/"-2" 写进 maxRuns。
                          const next = event.target.value.replace(/\D/g, "");
                          setRunsInput(next);
                        }}
                      />
                    ) : null}
                    {intl.formatMessage({ id: "automations.schedule.options.end.runsSuffix" })}
                  </span>
                </label>
                {errors.has("maxRunsInvalid") ? (
                  <p className="text-ui-base leading-5 text-destructive">
                    {intl.formatMessage({ id: "automations.schedule.options.end.runsInvalid" })}
                  </p>
                ) : null}
              </div>

              <div className="flex flex-col gap-1.5">
                <span className="text-ui-base leading-5 text-foreground-subtle">
                  {intl.formatMessage({ id: "automations.schedule.options.end.date" })}
                </span>
                <label className={OPTION_ROW_CLASSNAME}>
                  <input
                    type="radio"
                    name="automation-schedule-end-date"
                    className={RADIO_CLASSNAME}
                    checked={endMode === "none"}
                    onChange={() => setEndMode("none")}
                  />
                  <span className="text-foreground">
                    {intl.formatMessage({ id: "automations.schedule.options.end.noDate" })}
                  </span>
                </label>
                <label className={cn(OPTION_ROW_CLASSNAME, "items-center")}>
                  <input
                    type="radio"
                    name="automation-schedule-end-date"
                    className={cn(RADIO_CLASSNAME, "mt-0")}
                    checked={endMode === "date"}
                    onChange={() => setEndMode("date")}
                  />
                  <span className="flex min-w-0 flex-wrap items-center gap-2 text-foreground">
                    {intl.formatMessage({ id: "automations.schedule.options.end.onDate" })}
                    {endMode === "date" ? (
                      <EndDatePicker
                        value={endDate}
                        min={todayInput}
                        disabled={false}
                        intl={intl}
                        onChange={setEndDate}
                      />
                    ) : null}
                  </span>
                </label>
                {errors.has("endDatePast") ? (
                  <p className="text-ui-base leading-5 text-destructive">
                    {intl.formatMessage({ id: "automations.schedule.options.end.dateInvalid" })}
                  </p>
                ) : null}
              </div>

              <p className="text-ui-base leading-5 text-foreground-subtle">
                {intl.formatMessage({ id: "automations.schedule.options.end.bothHint" })}
              </p>
            </section>
          ) : null}

          <section className="flex flex-col gap-1.5">
            <h3 className="text-ui-base font-medium leading-5 text-foreground">
              {intl.formatMessage({ id: "automations.schedule.options.catchUp.title" })}
            </h3>
            <label className="flex cursor-pointer items-start gap-2 text-ui-base leading-5">
              <input
                type="checkbox"
                className="mt-0.5 size-3.5 shrink-0 accent-primary"
                checked={catchUp}
                onChange={(event) => setCatchUp(event.target.checked)}
              />
              <span>
                <span className="block text-foreground">
                  {intl.formatMessage({ id: "automations.schedule.options.catchUp.label" })}
                </span>
                <span className="block text-foreground-subtle">
                  {intl.formatMessage({ id: "automations.schedule.options.catchUp.hint" })}
                </span>
              </span>
            </label>
          </section>
        </div>

        <div className="flex items-center justify-end gap-2 border-t border-border px-5 py-3">
          <DialogClose asChild>
            <Button type="button" variant="ghost">
              {intl.formatMessage({ id: "common.cancel" })}
            </Button>
          </DialogClose>
          <Button
            type="button"
            data-testid={TID_AUTOMATION_SCHEDULE_OPTIONS_CONFIRM}
            disabled={hasErrors}
            onClick={handleConfirm}
          >
            {intl.formatMessage({ id: "common.confirm" })}
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}
