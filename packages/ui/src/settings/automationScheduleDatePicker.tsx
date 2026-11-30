// 调度日期控件：日期输入值与本地日期戳的互转，以及带月历弹层的日期选择器。
// 从 AutomationEditView 抽出，供编辑页主行和「调度选项」弹窗共用（含 E2E 依赖的 testid 与样式语义）。

import { useEffect, useState } from "react";
import { CalendarDays, ChevronLeft, ChevronRight } from "lucide-react";
import { Button } from "@/components/ui/button.js";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover.js";
import { cn } from "@/components/lib/utils.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";

const pad2 = (value: number): string => String(value).padStart(2, "0");

/** 三个日历分量 → 本地日期输入值（YYYY-MM-DD）。避免用 Date 字符串解析，跨时区会偏一天。 */
function joinDateValue(year: number, month: number, day: number): string {
  return [String(year), pad2(month), pad2(day)].join("-");
}

export function toDateInputValue(timestamp: number | undefined): string {
  const date = timestamp ? new Date(timestamp) : new Date(Date.now() + 24 * 60 * 60 * 1_000);
  return joinDateValue(date.getFullYear(), date.getMonth() + 1, date.getDate());
}

/** 结束日期按本地日历当天 23:59:59.999 收盘，避免同日结束的任务只跑到凌晨。 */
export function localDateEndTimestamp(value: string): number | undefined {
  const parts = parseDateParts(value);
  if (!parts) return undefined;
  const date = new Date(parts[0], parts[1] - 1, parts[2], 23, 59, 59, 999);
  return Number.isNaN(date.getTime()) ? undefined : date.getTime();
}

export function parseDateInputValue(value: string): Date | null {
  const parts = parseDateParts(value);
  if (!parts) return null;
  const date = new Date(parts[0], parts[1] - 1, parts[2]);
  return Number.isNaN(date.getTime()) ? null : date;
}

function parseDateParts(value: string): [number, number, number] | null {
  const parts = value.split("-");
  if (parts.length !== 3) return null;
  const year = Number(parts[0]);
  const month = Number(parts[1]);
  const day = Number(parts[2]);
  if (!Number.isInteger(year) || !Number.isInteger(month) || !Number.isInteger(day)) return null;
  return [year, month, day];
}

export function EndDatePicker({
  ariaLabel,
  disabled,
  intl,
  min,
  onChange,
  value,
  variant = "field",
}: {
  ariaLabel?: string;
  disabled: boolean;
  intl: ReturnType<typeof useZCodeIntl>["intl"];
  min: string;
  onChange: (value: string) => void;
  value: string;
  /** field：弹窗里与单选项同排的带框输入；pill：调度主行内与频率/时间一致的胶囊。 */
  variant?: "field" | "pill";
}) {
  const [open, setOpen] = useState(false);
  const selectedDate = parseDateInputValue(value);
  const minDate = parseDateInputValue(min);
  const [visibleMonth, setVisibleMonth] = useState(() => selectedDate ?? minDate ?? new Date());
  const selectedTime = selectedDate?.getTime();

  // 打开弹层时回到当前选中月份；依赖只保留原始时间戳，避免每次渲染都因 Date 对象重建而重置视图。
  useEffect(() => {
    if (open && selectedTime !== undefined) setVisibleMonth(new Date(selectedTime));
  }, [open, selectedTime]);

  const year = visibleMonth.getFullYear();
  const month = visibleMonth.getMonth();
  const firstWeekday = new Date(year, month, 1).getDay();
  const daysInMonth = new Date(year, month + 1, 0).getDate();
  const todayValue = toDateInputValue(Date.now());
  const monthLabel = intl.formatMessage(
    { id: "automations.customRepeat.monthLabel" },
    { year: String(year), month: String(month + 1) },
  );

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <button
          type="button"
          aria-label={ariaLabel}
          disabled={disabled}
          className={cn(
            "inline-flex shrink-0 items-center justify-center gap-1.5 tabular-nums text-foreground transition-colors disabled:cursor-not-allowed disabled:opacity-40",
            variant === "pill"
              ? // 主行是 36px 高的输入框，内容区只有 26px：胶囊高度必须与频率/时间胶囊一致，
                // 用 h-auto + py-px（而不是固定 h-6），避免比相邻胶囊高出一截。
                "h-auto rounded-full bg-hover py-px pl-2 pr-1.5 text-ui-base leading-5 hover:bg-selected aria-expanded:bg-selected focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-input-border-focused"
              : "h-9 w-[135px] gap-1.5 rounded-lg border border-input-border bg-input pl-3 pr-3.5 text-ui-base font-normal leading-5 tracking-[-0.18px] hover:border-input-border-hover hover:bg-input/80 data-[state=open]:border-input-border-hover data-[state=open]:bg-input/80 disabled:hover:border-input-border disabled:hover:bg-input",
          )}
        >
          <CalendarDays
            className={cn(
              "shrink-0 text-foreground-subtle",
              variant === "pill" ? "size-4" : "size-5",
            )}
            strokeWidth={2}
          />
          <span>
            {selectedDate
              ? [
                  String(selectedDate.getFullYear()),
                  pad2(selectedDate.getMonth() + 1),
                  pad2(selectedDate.getDate()),
                ].join("/")
              : value}
          </span>
        </button>
      </PopoverTrigger>
      <PopoverContent align="start" sideOffset={6} className="w-72 p-3">
        <div className="mb-3 flex h-8 items-center justify-between">
          <span className="text-ui-sm font-medium text-foreground">{monthLabel}</span>
          <div className="flex items-center gap-1">
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              onClick={() => setVisibleMonth(new Date(year, month - 1, 1))}
              aria-label={intl.formatMessage({
                id: "automations.customRepeat.previousMonth",
              })}
            >
              <ChevronLeft className="size-4" />
            </Button>
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              onClick={() => setVisibleMonth(new Date(year, month + 1, 1))}
              aria-label={intl.formatMessage({
                id: "automations.customRepeat.nextMonth",
              })}
            >
              <ChevronRight className="size-4" />
            </Button>
          </div>
        </div>
        <div className="grid grid-cols-7 gap-1">
          {[0, 1, 2, 3, 4, 5, 6].map((weekday) => (
            <span
              key={weekday}
              className="flex size-8 items-center justify-center text-ui-sm text-foreground-subtlest"
            >
              {intl.formatMessage({ id: `automations.weekday.${weekday}` })}
            </span>
          ))}
          {Array.from({ length: firstWeekday }, (_, index) => (
            <span key={`blank-${index}`} className="size-8" />
          ))}
          {Array.from({ length: daysInMonth }, (_, index) => index + 1).map((day) => {
            const dateValue = joinDateValue(year, month + 1, day);
            const selected = dateValue === value;
            const isToday = dateValue === todayValue;
            const unavailable = dateValue < min;
            return (
              <button
                key={day}
                type="button"
                disabled={unavailable}
                onClick={() => {
                  onChange(dateValue);
                  setOpen(false);
                }}
                className={cn(
                  "flex size-8 items-center justify-center rounded-[8px] text-ui-base tabular-nums transition-colors",
                  selected
                    ? "bg-primary text-primary-foreground"
                    : "text-foreground hover:bg-menu-hover",
                  isToday && !selected && "ring-1 ring-inset ring-border-hover",
                  unavailable && "cursor-not-allowed text-foreground-subtlest opacity-35",
                )}
              >
                {day}
              </button>
            );
          })}
          {Array.from({ length: 42 - firstWeekday - daysInMonth }, (_, index) => (
            <span key={`trailing-blank-${index}`} className="size-8" />
          ))}
        </div>
      </PopoverContent>
    </Popover>
  );
}
