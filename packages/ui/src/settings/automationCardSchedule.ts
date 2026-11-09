import type { ZCodeAutomationScheduleRule } from "@zcode/shared";
import {
  describeCron,
  describeCronBuilder,
  parseCronToBuilder,
  type CronBuilderState,
  type IntlLike,
} from "@/settings/automationFormat.js";

function scheduleRuleToBuilder(rule: ZCodeAutomationScheduleRule): CronBuilderState {
  return {
    frequency: "custom",
    hour: rule.hour,
    minute: rule.minute,
    weekdays: rule.weekdays ?? [1],
    dayOfMonth: rule.monthDays?.[0] ?? 1,
    rawExpr: "",
    customInterval: rule.interval,
    customUnit: rule.unit,
    customWeekdays: rule.weekdays ?? [1],
    customMonthDays: rule.monthDays ?? [1],
    customMonth: rule.months?.[0] ?? new Date(rule.anchorAt).getMonth() + 1,
    customMonthlyMode: rule.monthlyMode ?? "date",
  };
}

/** 卡片优先展示权威 scheduleRule；旧数据缺少规则时才从兼容 cron 生成摘要。 */
export function describeAutomationCardSchedule(
  automation: {
    cronExpr: string;
    scheduleRule?: ZCodeAutomationScheduleRule;
    recurring?: boolean;
    maxRuns?: number;
    nextRunAt?: number;
  },
  intl: IntlLike,
): string {
  // 一次性任务没有「重复频率」，直接展示它落在哪个时刻。
  // 反例（改造前）：相对时间任务被存成 minute 规则，摘要会误显为“每 4 分钟”重复任务；
  // 统一退化成“自定义”又丢掉了用户真正关心的执行时刻。
  if (automation.recurring === false && (automation.maxRuns ?? 1) <= 1) {
    const startAt =
      automation.scheduleRule?.startAt ?? automation.scheduleRule?.anchorAt ?? automation.nextRunAt;
    const base = automation.scheduleRule
      ? scheduleRuleToBuilder(automation.scheduleRule)
      : parseCronToBuilder(automation.cronExpr);
    return describeCronBuilder(
      {
        ...base,
        frequency: "none",
        startDate: startAt === undefined ? undefined : dateInputValue(startAt),
      },
      intl,
    );
  }
  // 长月度间隔的兼容 cron 固定为每月候选；只解析 cron 会把“每 30 个月”误显为“每月”。
  if (automation.scheduleRule) {
    return describeCronBuilder(scheduleRuleToBuilder(automation.scheduleRule), intl);
  }
  return describeCron(automation.cronExpr, intl);
}

/** 时间戳 → 本地日期输入值（YYYY-MM-DD），与表单的开始日期同格式。 */
function dateInputValue(timestamp: number): string {
  const date = new Date(timestamp);
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${date.getFullYear()}-${month}-${day}`;
}
