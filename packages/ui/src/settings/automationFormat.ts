// 定时任务展示层格式化：cron 表达式 → 人类可读的调度摘要 / 相对时间 / cron builder 组装。
// 说明：croner 只在 services 侧用于算下次触发时间；UI 这里仅做「已知常见模式」的可读化，
// 覆盖不到的表达式回退成原始 cron 文本，保证不误导。

export interface IntlLike {
  formatMessage: (descriptor: { id: string }, values?: Record<string, string>) => string;
}

export type AutomationStatusKind = "active" | "paused" | "completed" | "failed";

interface AutomationStatusLike {
  lifecycleStatus: AutomationStatusKind;
  enabled: boolean;
}

interface AutomationFailureLike {
  lifecycleStatus: AutomationStatusKind;
  dispatchStatus?: "idle" | "claimed" | "waiting_entitlement" | "dispatched" | "failed_to_dispatch";
  dispatchAttempts?: number;
  retryAt?: number;
  lastError?: string;
}

/** 最近一次真实运行/派发失败时展示失败态；循环任务本身仍保持 active 并继续调度。 */
export function hasAutomationFailureState(automation: AutomationFailureLike): boolean {
  return (
    automation.lifecycleStatus === "failed" ||
    automation.dispatchStatus === "failed_to_dispatch" ||
    Boolean(automation.lastError?.trim())
  );
}

/**
 * 等待套餐生效（spec automation-start-plan-window-dispatch.md D6）：一次性任务顺延到
 * Start Plan 生效时刻再派发。等待不是失败（last_error 保持 NULL），AutomationStatusKind
 * 仍是 active；数据只从 dispatch_status + next_run_at 派生，不新增列。
 */
export function isAutomationWaitingEntitlement(automation: AutomationFailureLike): boolean {
  return automation.dispatchStatus === "waiting_entitlement";
}

/** 等待态卡片文案：「待生效 · 将于 X 生效」；nextRunAt 缺失/已过（重检档瞬间）只展示状态。 */
export function describeAutomationWaitingEntitlement(
  automation: AutomationFailureLike & { nextRunAt?: number },
  now: number,
  intl: IntlLike,
): string | null {
  if (!isAutomationWaitingEntitlement(automation)) return null;
  const when = formatAutomationCardNextRun(automation.nextRunAt, now, intl);
  return when
    ? intl.formatMessage({ id: "automations.waiting.entitlement" }, { when })
    : intl.formatMessage({ id: "automations.waiting.pending" });
}

/** 派发失败进入退避队列时，失败态旁展示真实的重试排队信息。 */
export function hasAutomationRetryQueueState(automation: AutomationFailureLike): boolean {
  return (
    hasAutomationFailureState(automation) &&
    automation.dispatchStatus === "failed_to_dispatch" &&
    (automation.dispatchAttempts ?? 0) > 0 &&
    typeof automation.retryAt === "number"
  );
}

/**
 * 派发失败原因（automation.last_error，由 scheduler/host 写入）。
 * 归属类失败（目标远端未连接、没有可用窗口）是用户能自己处理的两类，映射成可读文案；
 * 其余错误原样展示，展示真实根因，不编造兜底话术。
 */
export function resolveAutomationFailureReason(
  automation: AutomationFailureLike,
  intl: IntlLike,
): string | null {
  const raw = automation.lastError?.trim();
  if (!raw) return null;
  if (/Remote Host 当前不可用|Remote Host 缺少 workspaceIdentity/.test(raw)) {
    return intl.formatMessage({ id: "automations.failure.remoteHostUnavailable" });
  }
  if (/no local host available/i.test(raw)) {
    return intl.formatMessage({ id: "automations.failure.noWindow" });
  }
  return raw;
}

/** 定时任务生命周期展示状态：终态优先，其次 paused/enabled，最后 active。 */
export function resolveAutomationStatusKind(
  automation: AutomationStatusLike,
): AutomationStatusKind {
  if (automation.lifecycleStatus === "failed") return "failed";
  if (automation.lifecycleStatus === "completed") return "completed";
  if (automation.lifecycleStatus === "paused" || !automation.enabled) return "paused";
  return "active";
}

/** cron builder 支持的频率类型（覆盖 Feishu 自定义重复里最常用的几种）。 */
export type CronFrequency =
  | "none"
  | "hourly"
  | "daily"
  | "weekdays"
  | "weekly"
  | "monthly"
  | "custom";
export type CustomRepeatUnit = "minute" | "hourly" | "daily" | "weekly" | "monthly" | "yearly";
export type CustomMonthlyMode = "date" | "weekday";

export interface CronBuilderState {
  frequency: CronFrequency;
  /** daily/weekly/monthly 用：0-23 */
  hour: number;
  /** daily/weekly/monthly 用：0-59 */
  minute: number;
  /**
   * 「什么时候开始」：本地日期 YYYY-MM-DD。缺省 = 尽快（下一次匹配时刻），
   * 一次性任务必填。它是 scheduleRule.startAt 的 UI 载体，与重复频率解耦。
   */
  startDate?: string;
  /** weekly 用：0(周日)-6(周六) 的集合 */
  weekdays: number[];
  /** monthly 用：1-31 */
  dayOfMonth: number;
  /** custom 用：原始 5 段 cron */
  rawExpr: string;
  customInterval: number;
  customUnit: CustomRepeatUnit;
  customWeekdays: number[];
  customMonthDays: number[];
  /** yearly 用：1-12 人类月份（日期复用 customMonthDays[0]）。 */
  customMonth: number;
  customMonthlyMode: CustomMonthlyMode;
}

export const WEEKDAY_ORDER = [1, 2, 3, 4, 5, 6, 0] as const;

const pad2 = (value: number): string => String(value).padStart(2, "0");

/**
 * 「开始日期」输入值（YYYY-MM-DD）→ 本地日期。非法/缺省返回 null，调用方按「尽快」处理。
 * 用本地日历构造而不是 `new Date(字符串)`：后者按 UTC 解析，跨时区会偏一天。
 */
export function parseStartDateValue(value: string | undefined): Date | null {
  if (!value) return null;
  const parts = value.split("-");
  if (parts.length !== 3) return null;
  const year = Number(parts[0]);
  const month = Number(parts[1]);
  const day = Number(parts[2]);
  if (!Number.isInteger(year) || !Number.isInteger(month) || !Number.isInteger(day)) return null;
  const date = new Date(year, month - 1, day);
  return Number.isNaN(date.getTime()) ? null : date;
}
const AUTOMATION_CARD_RELATIVE_NEXT_RUN_THRESHOLD_MS = 30 * 24 * 60 * 60 * 1000;

export function isSessionCreatedAutomation(
  automation: { targetTaskId?: string } | null | undefined,
): boolean {
  return Boolean(automation?.targetTaskId?.trim());
}

export function buildAutomationEditCronExpr(
  state: CronBuilderState,
  automation: { cronExpr: string; targetTaskId?: string } | null | undefined,
): string {
  // Bugfix: 会话内创建的 cron 可能超出 UI builder 的表达能力，编辑其他字段时必须原样保留。
  return isSessionCreatedAutomation(automation) ? automation!.cronExpr : buildCronExpr(state);
}

/** 组装 cron builder 状态 → 5 段 cron 表达式（分 时 日 月 周）。 */
export function buildCronExpr(state: CronBuilderState): string {
  const { frequency, hour, minute, weekdays, dayOfMonth, rawExpr } = state;
  switch (frequency) {
    case "none": {
      // 一次性任务的 cron 只作兼容展示；权威触发时刻是 scheduleRule.startAt。
      const start = parseStartDateValue(state.startDate) ?? new Date();
      return `${minute} ${hour} ${start.getDate()} ${start.getMonth() + 1} *`;
    }
    case "hourly":
      // 每小时的第 <minute> 分钟。
      return `${minute} * * * *`;
    case "daily":
      return `${minute} ${hour} * * *`;
    case "weekdays":
      return `${minute} ${hour} * * 1-5`;
    case "weekly": {
      const days = weekdays.length > 0 ? [...weekdays].sort((a, b) => a - b).join(",") : "*";
      return `${minute} ${hour} * * ${days}`;
    }
    case "monthly":
      return `${minute} ${hour} ${dayOfMonth} * *`;
    case "custom": {
      const interval = Math.max(1, Math.floor(state.customInterval));
      if (state.customUnit === "minute") {
        // croner 的分钟步长最大为 59，把“每 61 分钟”写成 `*/61` 会在保存校验时失败。
        // 真实间隔由 scheduleRule 承载；超出 cron 表达能力时仅保留合法的每分钟候选。
        return interval <= 59 ? `*/${interval} * * * *` : "* * * * *";
      }
      if (state.customUnit === "hourly") {
        // croner 的小时步长最大为 24，把“每 31 小时”写成 `*/31` 会在保存校验时失败。
        // 真实间隔由 scheduleRule 承载；超出 cron 表达能力时仅保留合法的每小时候选。
        return interval <= 24 ? `${minute} */${interval} * * *` : `${minute} * * * *`;
      }
      if (state.customUnit === "daily") {
        // croner 的日期步长最大为 31，把“每 32 天”写成 `*/32` 会在保存校验时失败。
        // 真实间隔由 scheduleRule 承载；超出 cron 表达能力时仅保留合法的每日候选。
        return interval <= 31 ? `${minute} ${hour} */${interval} * *` : `${minute} ${hour} * * *`;
      }
      if (state.customUnit === "weekly") {
        const days = state.customWeekdays.length > 0 ? state.customWeekdays.join(",") : "1";
        return `${minute} ${hour} * * ${days}`;
      }
      if (state.customUnit === "monthly") {
        // 把 interval 直接写进月份字段会让“每 29 个月”生成 `*/29`，但 cron
        // 月份只允许 1-12。真实间隔由 scheduleRule 承载，兼容 cron 只保留合法的每月候选。
        if (state.customMonthlyMode === "weekday") {
          return `${minute} ${hour} * * ${state.customWeekdays[0] ?? 1}#1`;
        }
        const days = state.customMonthDays.length > 0 ? state.customMonthDays.join(",") : "1";
        return `${minute} ${hour} ${days} * *`;
      }
      // yearly：用用户选择的月份/日期组装 `M H DOM MON *`（不再固定为当前月份）。
      const yearMonth = Math.min(12, Math.max(1, Math.floor(state.customMonth)));
      const yearDay = state.customMonthDays[0] ?? new Date().getDate();
      return `${minute} ${hour} ${yearDay} ${yearMonth} *`;
    }
    default:
      return rawExpr.trim();
  }
}

/** 尽力把已有 cron 反解析回 builder 状态；不认识的落到 custom。 */
export function parseCronToBuilder(expr: string): CronBuilderState {
  const fallback: CronBuilderState = {
    frequency: "custom",
    hour: 9,
    minute: 0,
    weekdays: [1],
    dayOfMonth: 1,
    rawExpr: expr,
    customInterval: 1,
    customUnit: "daily",
    customWeekdays: [1],
    customMonthDays: [1],
    customMonth: new Date().getMonth() + 1,
    customMonthlyMode: "date",
  };
  const parts = expr.trim().split(/\s+/);
  if (parts.length !== 5) return fallback;
  const min = parts[0]!;
  const hr = parts[1]!;
  const dom = parts[2]!;
  const mon = parts[3]!;
  const dow = parts[4]!;
  const minNum = Number(min);
  const hrNum = Number(hr);
  const isNum = (v: string) => /^\d+$/.test(v);

  const minuteInterval = /^\*\/([1-9]\d*)$/.exec(min);
  if (minuteInterval && hr === "*" && dom === "*" && mon === "*" && dow === "*") {
    return {
      ...fallback,
      frequency: "custom",
      customInterval: Number(minuteInterval[1]),
      customUnit: "minute",
    };
  }

  const hourlyInterval = /^\*\/(\d+)$/.exec(hr);
  if (isNum(min) && hourlyInterval && dom === "*" && mon === "*" && dow === "*") {
    return {
      ...fallback,
      frequency: "custom",
      minute: minNum,
      customInterval: Math.max(1, Number(hourlyInterval[1])),
      customUnit: "hourly",
    };
  }
  const dailyInterval = /^\*\/(\d+)$/.exec(dom);
  if (isNum(min) && isNum(hr) && dailyInterval && mon === "*" && dow === "*") {
    return {
      ...fallback,
      frequency: "custom",
      hour: hrNum,
      minute: minNum,
      customInterval: Math.max(1, Number(dailyInterval[1])),
      customUnit: "daily",
    };
  }

  // 每小时：`M * * * *`
  if (isNum(min) && hr === "*" && dom === "*" && mon === "*" && dow === "*") {
    return { ...fallback, frequency: "hourly", minute: minNum };
  }
  // 每天：`M H * * *`
  if (isNum(min) && isNum(hr) && dom === "*" && mon === "*" && dow === "*") {
    return { ...fallback, frequency: "daily", hour: hrNum, minute: minNum };
  }
  // 工作日：`M H * * 1-5`
  if (isNum(min) && isNum(hr) && dom === "*" && mon === "*" && dow === "1-5") {
    return { ...fallback, frequency: "weekdays", hour: hrNum, minute: minNum };
  }
  // 每周：`M H * * D(,D...)`
  if (isNum(min) && isNum(hr) && dom === "*" && mon === "*" && dow !== "*") {
    const days = dow
      .split(",")
      .map((d) => Number(d))
      .filter((d) => Number.isInteger(d) && d >= 0 && d <= 6);
    if (days.length > 0) {
      return { ...fallback, frequency: "weekly", hour: hrNum, minute: minNum, weekdays: days };
    }
  }
  // 每年：`M H DOM MON *`（月份为 1-12 数字，与每月的 `MON === "*"` 区分）
  if (isNum(min) && isNum(hr) && isNum(dom) && isNum(mon) && dow === "*") {
    const monthNum = Number(mon);
    if (monthNum >= 1 && monthNum <= 12) {
      return {
        ...fallback,
        frequency: "custom",
        hour: hrNum,
        minute: minNum,
        customUnit: "yearly",
        customMonth: monthNum,
        customMonthDays: [Number(dom)],
      };
    }
  }
  // 每月：`M H DOM * *`
  if (isNum(min) && isNum(hr) && isNum(dom) && mon === "*" && dow === "*") {
    return {
      ...fallback,
      frequency: "monthly",
      hour: hrNum,
      minute: minNum,
      dayOfMonth: Number(dom),
    };
  }
  return fallback;
}

function weekdayLabel(day: number, intl: IntlLike): string {
  return intl.formatMessage({ id: `automations.weekday.${day}` });
}

/** builder → 可读调度摘要；编辑态直接使用，避免自定义规则经过 cron 反解析后丢失 UI 语义。 */
export function describeCronBuilder(state: CronBuilderState, intl: IntlLike): string {
  const time = `${pad2(state.hour)}:${pad2(state.minute)}`;
  switch (state.frequency) {
    case "none": {
      // 展示统一用斜杠日期，和主行的日期控件保持同一种分隔符。
      const start = parseStartDateValue(state.startDate) ?? new Date();
      const dateLabel = `${start.getFullYear()}/${pad2(start.getMonth() + 1)}/${pad2(start.getDate())}`;
      return intl.formatMessage({ id: "automations.schedule.onceAt" }, { date: dateLabel, time });
    }
    case "hourly":
      return intl.formatMessage(
        { id: "automations.schedule.hourly" },
        { minute: pad2(state.minute) },
      );
    case "daily":
      return intl.formatMessage({ id: "automations.schedule.daily" }, { time });
    case "weekdays":
      return intl.formatMessage({ id: "automations.schedule.weekdays" }, { time });
    case "weekly": {
      const days = [...state.weekdays]
        .sort((a, b) => WEEKDAY_ORDER.indexOf(a as never) - WEEKDAY_ORDER.indexOf(b as never))
        .map((d) => weekdayLabel(d, intl))
        .join("、");
      return intl.formatMessage({ id: "automations.schedule.weekly" }, { days, time });
    }
    case "monthly":
      return intl.formatMessage(
        { id: "automations.schedule.monthly" },
        { day: String(state.dayOfMonth), time },
      );
    case "custom": {
      if (state.customUnit === "minute") {
        return intl.formatMessage(
          { id: "automations.schedule.customMinutes" },
          { interval: String(state.customInterval) },
        );
      }
      if (state.customUnit === "hourly") {
        // 小时周期没有固定 hour，复用通用时间模板会把 builder
        // 为其它频率保留的默认 hour=9 误展示成 09:00。
        return intl.formatMessage(
          { id: "automations.schedule.customHourly" },
          {
            interval: String(state.customInterval),
            time: pad2(state.minute),
          },
        );
      }
      if (state.customUnit === "weekly") {
        const days = state.customWeekdays
          .map((day) => weekdayLabel(day, intl))
          .join(intl.formatMessage({ id: "automations.weekday.separator" }));
        return intl.formatMessage(
          { id: "automations.schedule.customWeekly" },
          { interval: String(state.customInterval), days, time },
        );
      }
      if (state.customUnit === "monthly") {
        if (state.customMonthlyMode === "weekday") {
          return intl.formatMessage(
            { id: "automations.schedule.customMonthlyWeekday" },
            {
              interval: String(state.customInterval),
              day: weekdayLabel(state.customWeekdays[0] ?? 1, intl),
              time,
            },
          );
        }
        return intl.formatMessage(
          { id: "automations.schedule.customMonthlyDates" },
          {
            interval: String(state.customInterval),
            days: state.customMonthDays.join(", "),
            time,
          },
        );
      }
      if (state.customUnit === "yearly") {
        return intl.formatMessage(
          { id: "automations.schedule.customYearly" },
          {
            interval: String(state.customInterval),
            month: String(state.customMonth),
            day: String(state.customMonthDays[0] ?? 1),
            time,
          },
        );
      }
      // 走到这里只剩 daily（hourly/weekly/monthly/yearly 已在上面各自处理）。
      // interval=1 与「每天」是同一语义，收敛成 daily 模板，避免出现「每 1 天」这种不通顺文案。
      const interval = Math.max(1, Math.floor(state.customInterval));
      if (interval === 1) {
        return intl.formatMessage({ id: "automations.schedule.daily" }, { time });
      }
      return intl.formatMessage(
        { id: "automations.schedule.customDaily" },
        { interval: String(interval), time },
      );
    }
    default:
      return state.rawExpr;
  }
}

/** 本地日期戳 → YYYY/MM/DD（摘要里只展示日期，不展示时分）。 */
function formatLocalDateValue(timestamp: number): string {
  const date = new Date(timestamp);
  return `${date.getFullYear()}/${pad2(date.getMonth() + 1)}/${pad2(date.getDate())}`;
}

/**
 * 调度草稿 → 一句话摘要：规则部分复用 describeCronBuilder，只在后面追加非默认设置。
 * 纯函数，视图不再在 JSX 里拼文案；未识别的频率由 describeCronBuilder 回退成原始 cron。
 */
export function describeAutomationScheduleSummary(
  builder: CronBuilderState,
  endAt: number | undefined,
  maxRuns: string | number | undefined,
  catchUpMissed: boolean,
  intl: IntlLike,
): string {
  const parts = [describeCronBuilder(builder, intl)];
  // 一次性任务的开始日期与结束条件都无意义：它的日期/时刻已经写进规则本身。
  const recurring = builder.frequency !== "none";
  if (recurring) {
    const startDate = builder.startDate?.trim();
    if (startDate) {
      // 状态里存 YYYY-MM-DD，展示统一成 YYYY/MM/DD，避免同一屏出现两种分隔符。
      const start = parseStartDateValue(startDate);
      const displayDate = start
        ? `${start.getFullYear()}/${pad2(start.getMonth() + 1)}/${pad2(start.getDate())}`
        : startDate;
      parts.push(
        intl.formatMessage({ id: "automations.schedule.summary.startFrom" }, { date: displayDate }),
      );
    }

    const maxRunsText = typeof maxRuns === "number" ? String(maxRuns) : (maxRuns ?? "").trim();
    const maxRunsCount = /^\d+$/.test(maxRunsText) ? Number(maxRunsText) : undefined;
    const hasMaxRuns = maxRunsCount !== undefined && maxRunsCount >= 1;
    const hasEndDate = endAt !== undefined;
    if (hasMaxRuns) {
      parts.push(
        intl.formatMessage(
          { id: "automations.schedule.summary.maxRuns" },
          { count: String(maxRunsCount) },
        ),
      );
    }
    if (hasEndDate) {
      // 「先到者生效」紧跟结束日期，让人一眼看出两个结束条件会互相收窄。
      const suffix = hasMaxRuns
        ? intl.formatMessage({ id: "automations.schedule.summary.earliestWins" })
        : "";
      parts.push(
        intl.formatMessage(
          { id: "automations.schedule.summary.endAt" },
          { date: formatLocalDateValue(endAt) },
        ) + suffix,
      );
    }
  }
  if (catchUpMissed) {
    parts.push(intl.formatMessage({ id: "automations.schedule.summary.catchUp" }));
  }
  return parts.join(intl.formatMessage({ id: "automations.schedule.summary.separator" }));
}

/**
 * 「一次性」的默认触发时刻：下一个整点。
 * 用户下午新建时若沿用固定的 09:00，默认值本身就已经过期，表单会直接不可提交。
 */
export function nextOneShotDefault(now = Date.now()): {
  startDate: string;
  hour: number;
  minute: number;
} {
  const next = new Date(now);
  next.setMinutes(0, 0, 0);
  next.setHours(next.getHours() + 1);
  return {
    startDate: `${next.getFullYear()}-${pad2(next.getMonth() + 1)}-${pad2(next.getDate())}`,
    hour: next.getHours(),
    minute: 0,
  };
}

/**
 * 切到「一次性」时的时刻：保留用户已选的未来时刻，已过期或没填就顺延到下一个整点。
 * 只在切换频率时调用；编辑已有任务时真实值来自 scheduleRule，不经过这里。
 */
export function resolveOneShotDefaults(
  current: Pick<CronBuilderState, "startDate" | "hour" | "minute">,
  now = Date.now(),
): { startDate: string; hour: number; minute: number } {
  const date = parseStartDateValue(current.startDate);
  if (date) {
    const at = new Date(
      date.getFullYear(),
      date.getMonth(),
      date.getDate(),
      current.hour,
      current.minute,
    ).getTime();
    if (at > now) {
      return {
        startDate: current.startDate ?? "",
        hour: current.hour,
        minute: current.minute,
      };
    }
  }
  return nextOneShotDefault(now);
}

export type AutomationScheduleOptionsError =
  | "startDateRequired"
  | "startDateNotFuture"
  | "maxRunsInvalid"
  | "endDatePast";

/**
 * 「调度选项」弹窗的就地校验：返回值只包含错误码，文案由视图映射，保持纯函数可单测。
 * - 最多次数必须是 ≥1 的整数；
 * - 结束日期不得早于今天（同日 23:59 结束仍有效）；
 * - 一次性任务的开始必须有日期且是未来时刻（重复任务的开始日期由日期选择器的 min 兜住）。
 */
export function resolveAutomationScheduleOptionsErrors(input: {
  frequency: CronFrequency;
  startDate?: string;
  hour: number;
  minute: number;
  maxRunsInput: string;
  endAt?: number;
  now?: number;
}): ReadonlySet<AutomationScheduleOptionsError> {
  const errors = new Set<AutomationScheduleOptionsError>();
  const now = input.now ?? Date.now();
  const todayStart = new Date(now);
  todayStart.setHours(0, 0, 0, 0);

  if (input.frequency === "none") {
    // 一次性任务用 startDate + hour/minute 组成唯一的触发时刻，必须严格晚于当前时间。
    const startDate = parseStartDateValue(input.startDate);
    if (!startDate) {
      errors.add("startDateRequired");
    } else {
      const startAt = new Date(
        startDate.getFullYear(),
        startDate.getMonth(),
        startDate.getDate(),
        input.hour,
        input.minute,
        0,
        0,
      ).getTime();
      if (startAt <= now) errors.add("startDateNotFuture");
    }
  }

  if (input.frequency !== "none") {
    const maxRunsText = input.maxRunsInput.trim();
    if (maxRunsText && (!/^\d+$/.test(maxRunsText) || Number(maxRunsText) < 1)) {
      errors.add("maxRunsInvalid");
    }
  }

  if (input.frequency !== "none" && input.endAt !== undefined) {
    const endDate = new Date(input.endAt);
    const endDayStart = new Date(endDate.getFullYear(), endDate.getMonth(), endDate.getDate());
    if (Number.isNaN(endDayStart.getTime()) || endDayStart.getTime() < todayStart.getTime()) {
      errors.add("endDatePast");
    }
  }

  return errors;
}

export type AutomationActionKind = "create" | "update" | "toggle" | "restart" | "delete";

function automationErrorMessage(error: unknown): string {
  if (typeof error === "string") return error;
  if (error instanceof Error) return error.message;
  return "";
}

/**
 * 领域错误码 → 可行动文案。原始 message 只留在日志里，界面只展示映射后的提示。
 * create / update 共用同一张表；toggle / restart / delete 没有领域码，回退到动作级兜底文案。
 * `project.bound-task` 只可能来自未升级的 Host（新服务端已允许项目 + 会话共存），保留映射兼容旧端。
 */
export function resolveAutomationActionErrorToastId(
  action: AutomationActionKind,
  error?: unknown,
): string {
  const message = automationErrorMessage(error);
  if (message.includes("AUTOMATION_CREATE_LIMIT_REACHED")) {
    return "automations.error.createLimit";
  }
  if (message.includes("project.not-found")) return "automations.error.projectNotFound";
  if (message.includes("project.host-offline")) return "automations.error.projectHostOffline";
  if (
    message.includes("project.primaryRootMissing") ||
    message.includes("project.directory-required")
  ) {
    return "automations.error.projectRootMissing";
  }
  if (message.includes("project.creation-unavailable")) {
    return "automations.error.projectUnavailable";
  }
  if (message.includes("project.bound-task")) return "automations.error.projectBoundTask";
  if (message.includes("Automation 不存在")) return "automations.error.automationMissing";
  // 多源列表后，行/目标的写通道可能是某个远端环境；断连时按可恢复文案提示，不落到动作兜底。
  if (message.includes("automation.environment-offline")) {
    return "automations.error.environmentOffline";
  }
  if (message.includes("automation.environment-unknown")) {
    return "automations.error.environmentUnknown";
  }
  return `automations.error.${action}`;
}

export type AutomationSubmitDisabledReason =
  | "remoteWaiting"
  | "modelLoading"
  | "modelUnavailable"
  | "selectionInvalid"
  | "modelNotInCatalog"
  | "reasoningRequired";

export interface AutomationSubmitDisabledReasonInput {
  /** 有项目候选但用户还没选目标：页面已有项目字段提示，不重复输出。 */
  workspaceTargetRequired: boolean;
  /** Boolean(editing) || Boolean(selectedWorkspace)。 */
  hasWorkspace: boolean;
  /** 目标项目所属环境当前不可用；离线时禁止提交并说明原因。 */
  environmentOffline: boolean;
  /** 目标环境（按库计数）已达到 20 条创建上限。 */
  createLimitReached: boolean;
  modelStatus: "loading" | "ready" | "unavailable" | "error";
  unavailableReason?: "remote-waiting" | "missing-target";
  /** 已保存的选择在目录里失效（selectionIssue）。 */
  selectionInvalid: boolean;
  /** 目录里找不到当前生效的模型候选。 */
  modelMissing: boolean;
  reasoningLevel: string;
}

/**
 * 提交按钮禁用原因：按「用户能先修哪一项」排序，只返回第一条命中的原因。
 * 全部就绪时返回 null；项目缺失不返回原因，由页面既有的项目字段提示承担。
 */
export function resolveAutomationSubmitDisabledReason(
  input: AutomationSubmitDisabledReasonInput,
): { id: string } | null {
  if (input.workspaceTargetRequired || !input.hasWorkspace) return null;
  // 环境/上限是提交的硬阻断：即使模型目录已就绪也要先告诉用户，而不是等提交失败。
  if (input.environmentOffline) return { id: "automations.form.submit.environmentOffline" };
  if (input.createLimitReached) return { id: "automations.form.submit.createLimit" };
  if (input.modelStatus === "unavailable" && input.unavailableReason === "remote-waiting") {
    return { id: "automations.form.submit.remoteWaiting" };
  }
  if (input.modelStatus === "loading") return { id: "automations.form.submit.modelLoading" };
  if (input.modelStatus === "error" || input.modelStatus === "unavailable") {
    return { id: "automations.form.submit.modelUnavailable" };
  }
  if (input.selectionInvalid) return { id: "automations.form.submit.selectionInvalid" };
  if (input.modelMissing) return { id: "automations.form.submit.modelNotInCatalog" };
  if (!input.reasoningLevel.trim()) return { id: "automations.form.submit.reasoningRequired" };
  return null;
}

/** cron → 可读调度摘要（如 “每天 09:00”“每周一、三 18:30”）；无法识别回退原始表达式。 */
export function describeCron(expr: string, intl: IntlLike): string {
  const normalizedExpr = expr.trim().replace(/\s+/g, " ");
  const minuteInterval = /^\*\/([1-9]\d*) \* \* \* \*$/.exec(normalizedExpr);
  if (minuteInterval) {
    return intl.formatMessage(
      { id: "automations.schedule.customMinutes" },
      { interval: minuteInterval[1]! },
    );
  }

  // 五段 cron 不携带年份，`M H DOM MON *` 无法区分单次固定日期与年度重复。
  // 卡片不能猜测产品语义，也不能把底层表达式直接暴露给用户，因此统一标记为自定义。
  if (/^\d+ \d+ \d+ \d+ \*$/.test(normalizedExpr)) {
    return intl.formatMessage({ id: "automations.frequency.custom" });
  }
  // `M H DOM */N *` 目前无法在普通调度编辑器中稳定还原，卡片同样只标记为自定义。
  if (/^\d+ \d+ \d+ \*\/\d+ \*$/.test(normalizedExpr)) {
    return intl.formatMessage({ id: "automations.frequency.custom" });
  }

  const builder = parseCronToBuilder(normalizedExpr);
  // 未识别 cron 会落到带 09:00 默认值的 custom 状态，不能把默认值误当成真实调度展示。
  if (builder.frequency === "custom" && buildCronExpr(builder) !== normalizedExpr) {
    return intl.formatMessage({ id: "automations.frequency.custom" });
  }
  return describeCronBuilder(builder, intl);
}

/** UI 调度 builder 是否能无损回显 cron；固定月日和未知表达式必须走“自定义”替换流程。 */
export function canVisualizeCronInAutomationEditor(expr: string): boolean {
  const normalizedExpr = expr.trim().replace(/\s+/g, " ");
  if (/^\d+ \d+ \d+ \d+ \*$/.test(normalizedExpr)) return false;
  if (/^\d+ \d+ \d+ \*\/\d+ \*$/.test(normalizedExpr)) return false;
  const builder = parseCronToBuilder(normalizedExpr);
  return buildCronExpr(builder) === normalizedExpr;
}

/** 本地时区偏移 → GMT 文案；支持 GMT+8 与 GMT+5:30 这类半小时时区。 */
export function formatGmtOffset(offsetMinutes = -new Date().getTimezoneOffset()): string {
  if (offsetMinutes === 0) return "GMT";
  const sign = offsetMinutes > 0 ? "+" : "-";
  const absoluteMinutes = Math.abs(offsetMinutes);
  const hours = Math.floor(absoluteMinutes / 60);
  const minutes = absoluteMinutes % 60;
  return `GMT${sign}${hours}${minutes > 0 ? `:${pad2(minutes)}` : ""}`;
}

/** 毫秒时间戳 → 本地日期时间（YYYY-MM-DD HH:MM）。 */
export function formatDateTime(ts: number | undefined): string {
  if (!ts) return "-";
  const d = new Date(ts);
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

/** 相对时间（如 “in 2h”“3d ago”），用于“下次运行 / 上次运行”。 */
export function formatRelativeToNow(ts: number | undefined, now: number, intl: IntlLike): string {
  if (!ts) return "-";
  const diff = ts - now;
  const abs = Math.abs(diff);
  const future = diff >= 0;
  const minute = 60_000;
  const hour = 60 * minute;
  const day = 24 * hour;

  let value: number;
  let unitId: string;
  if (abs < minute) {
    return intl.formatMessage({
      id: future ? "automations.time.soon" : "automations.time.justNow",
    });
  }
  if (abs < hour) {
    value = Math.round(abs / minute);
    unitId = "automations.time.minutes";
  } else if (abs < day) {
    value = Math.round(abs / hour);
    unitId = "automations.time.hours";
  } else {
    value = Math.round(abs / day);
    unitId = "automations.time.days";
  }
  const amount = intl.formatMessage({ id: unitId }, { value: String(value) });
  return intl.formatMessage(
    { id: future ? "automations.time.in" : "automations.time.ago" },
    { amount },
  );
}

/** 定时任务卡片下次运行时间：过期不展示；一个月内相对时间，更远的未来绝对时间。 */
export function formatAutomationCardNextRun(
  ts: number | undefined,
  now: number,
  intl: IntlLike,
): string | null {
  if (!ts || ts <= now) return null;
  return ts - now <= AUTOMATION_CARD_RELATIVE_NEXT_RUN_THRESHOLD_MS
    ? formatRelativeToNow(ts, now, intl)
    : formatDateTime(ts);
}

/** 运行时长（毫秒）→ 可读文本（如 “1m 20s”“3s”）。 */
export function formatDuration(startTs: number | undefined, endTs: number | undefined): string {
  if (!startTs || !endTs || endTs < startTs) return "-";
  const totalSec = Math.round((endTs - startTs) / 1000);
  const min = Math.floor(totalSec / 60);
  const sec = totalSec % 60;
  if (min <= 0) return `${sec}s`;
  return `${min}m ${sec}s`;
}
