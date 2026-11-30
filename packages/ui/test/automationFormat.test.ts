import { describe, expect, it } from "vitest";
import {
  canVisualizeCronInAutomationEditor,
  buildAutomationEditCronExpr,
  buildCronExpr,
  describeCron,
  describeCronBuilder,
  formatAutomationCardNextRun,
  formatGmtOffset,
  hasAutomationFailureState,
  hasAutomationRetryQueueState,
  nextOneShotDefault,
  parseCronToBuilder,
  resolveAutomationStatusKind,
  resolveOneShotDefaults,
} from "../src/settings/automationFormat.js";
import { describeAutomationCardSchedule } from "../src/settings/automationCardSchedule.js";

describe("automationFormat", () => {
  const scheduleIntl = {
    formatMessage: ({ id }: { id: string }, values?: Record<string, string>) =>
      id === "automations.schedule.customMinutes" ? `Every ${values?.["interval"]} minutes` : id,
  };

  it("分钟步进 cron 展示真实频率而不是默认时间", () => {
    expect(describeCron("*/20 * * * *", scheduleIntl)).toBe("Every 20 minutes");
    const builder = parseCronToBuilder("*/20 * * * *");
    expect(builder).toMatchObject({
      frequency: "custom",
      customInterval: 20,
      customUnit: "minute",
    });
    expect(buildCronExpr(builder)).toBe("*/20 * * * *");
    expect(describeCronBuilder(builder, scheduleIntl)).toBe("Every 20 minutes");
  });

  it("未知 cron 展示为自定义而不是原表达式", () => {
    expect(
      describeCron("1,15 2-8 * * *", {
        formatMessage: ({ id }) => (id === "automations.frequency.custom" ? "Custom" : id),
      }),
    ).toBe("Custom");
  });

  it("编辑器只接管能够无损回显的 cron", () => {
    expect(canVisualizeCronInAutomationEditor("0 9 * * *")).toBe(true);
    expect(canVisualizeCronInAutomationEditor("20 18 13 */1 *")).toBe(false);
    expect(canVisualizeCronInAutomationEditor("0 8 27 7 *")).toBe(false);
  });

  it("旧任务的每小时 cron 可以稳定回填编辑状态", () => {
    expect(parseCronToBuilder("40 * * * *")).toMatchObject({
      frequency: "hourly",
      minute: 40,
    });
  });

  it("编辑会话内创建的任务时原样保留 cron", () => {
    const builder = parseCronToBuilder("*/10 * * * *");

    expect(
      buildAutomationEditCronExpr(builder, {
        cronExpr: "*/10 * * * *",
        targetTaskId: "sess-from-chat",
      }),
    ).toBe("*/10 * * * *");
  });

  it("工作日频率与 1-5 cron 可以双向转换", () => {
    const cronExpr = buildCronExpr({
      frequency: "weekdays",
      hour: 9,
      minute: 30,
      weekdays: [1, 2, 3, 4, 5],
      dayOfMonth: 1,
      rawExpr: "",
      customInterval: 1,
      customUnit: "daily",
      customWeekdays: [1],
      customMonthDays: [1],
      customMonth: 1,
      customMonthlyMode: "date",
    });

    expect(cronExpr).toBe("30 9 * * 1-5");
    expect(parseCronToBuilder(cronExpr)).toMatchObject({
      frequency: "weekdays",
      hour: 9,
      minute: 30,
    });
  });

  it("自定义小时和天间隔可以双向转换", () => {
    const base = {
      frequency: "custom" as const,
      hour: 9,
      minute: 30,
      weekdays: [1],
      dayOfMonth: 1,
      rawExpr: "",
      customWeekdays: [1],
      customMonthDays: [1],
      customMonth: 1,
      customMonthlyMode: "date" as const,
    };
    expect(buildCronExpr({ ...base, customInterval: 3, customUnit: "hourly" })).toBe(
      "30 */3 * * *",
    );
    expect(parseCronToBuilder("30 */3 * * *")).toMatchObject({
      frequency: "custom",
      customInterval: 3,
      customUnit: "hourly",
    });
    expect(buildCronExpr({ ...base, customInterval: 2, customUnit: "daily" })).toBe("30 9 */2 * *");
  });

  it("每 31 小时使用合法的每小时候选 cron，真实间隔留给 scheduleRule", () => {
    expect(
      buildCronExpr({
        frequency: "custom",
        hour: 9,
        minute: 49,
        weekdays: [1],
        dayOfMonth: 1,
        rawExpr: "",
        customInterval: 31,
        customUnit: "hourly",
        customWeekdays: [1],
        customMonthDays: [1],
        customMonth: 1,
        customMonthlyMode: "date",
      }),
    ).toBe("49 * * * *");
  });

  it("每 61/200 分钟和 32/200 天使用合法兼容 cron，真实间隔留给 scheduleRule", () => {
    const base = {
      frequency: "custom" as const,
      hour: 9,
      minute: 30,
      weekdays: [1],
      dayOfMonth: 1,
      rawExpr: "",
      customWeekdays: [1],
      customMonthDays: [1],
      customMonth: 1,
      customMonthlyMode: "date" as const,
    };

    for (const interval of [61, 200]) {
      expect(buildCronExpr({ ...base, customInterval: interval, customUnit: "minute" })).toBe(
        "* * * * *",
      );
    }
    for (const interval of [32, 200]) {
      expect(buildCronExpr({ ...base, customInterval: interval, customUnit: "daily" })).toBe(
        "30 9 * * *",
      );
    }
  });

  it("按小时重复只展示分钟偏移，不展示无意义的默认 09:00", () => {
    const intl = {
      formatMessage: ({ id }: { id: string }, values?: Record<string, string>) =>
        id === "automations.schedule.customHourly"
          ? `每 ${values?.["interval"]} 小时的第 ${values?.["time"]} 分`
          : id,
    };

    const builder = parseCronToBuilder("0 */2 * * *");
    expect(describeCronBuilder(builder, intl)).toBe("每 2 小时的第 00 分");
    expect(describeCron("0 */2 * * *", intl)).toBe("每 2 小时的第 00 分");
    expect(describeCronBuilder(builder, intl)).not.toContain("09:00");
  });

  it("GMT 偏移兼容整点、半小时和 UTC", () => {
    expect(formatGmtOffset(480)).toBe("GMT+8");
    expect(formatGmtOffset(330)).toBe("GMT+5:30");
    expect(formatGmtOffset(-210)).toBe("GMT-3:30");
    expect(formatGmtOffset(0)).toBe("GMT");
  });

  it("月度自定义摘要保留用户选择的日期", () => {
    const text = describeCronBuilder(
      {
        frequency: "custom",
        hour: 10,
        minute: 52,
        weekdays: [1],
        dayOfMonth: 1,
        rawExpr: "",
        customInterval: 1,
        customUnit: "monthly",
        customWeekdays: [1],
        customMonthDays: [12, 20],
        customMonth: 1,
        customMonthlyMode: "date",
      },
      {
        formatMessage: ({ id }, values) =>
          id === "automations.schedule.customMonthlyDates"
            ? `每 ${values?.["interval"]} 个月的 ${values?.["days"]} 日，${values?.["time"]}`
            : id,
      },
    );

    expect(text).toBe("每 1 个月的 12, 20 日，10:52");
  });

  it("每 29 个月使用合法的每月候选 cron，真实间隔留给 scheduleRule", () => {
    const base = {
      frequency: "custom" as const,
      hour: 9,
      minute: 0,
      weekdays: [1],
      dayOfMonth: 1,
      rawExpr: "",
      customInterval: 29,
      customUnit: "monthly" as const,
      customWeekdays: [1],
      customMonthDays: [1, 15, 16],
      customMonth: 1,
    };

    expect(buildCronExpr({ ...base, customMonthlyMode: "date" as const })).toBe("0 9 1,15,16 * *");
    expect(buildCronExpr({ ...base, customMonthlyMode: "weekday" as const })).toBe("0 9 * * 1#1");
  });

  it("卡片优先按 scheduleRule 展示每 30 个月，不被兼容 cron 降级成每月", () => {
    const text = describeAutomationCardSchedule(
      {
        cronExpr: "0 9 1 * *",
        scheduleRule: {
          unit: "monthly",
          interval: 30,
          hour: 9,
          minute: 0,
          anchorAt: new Date(2026, 6, 27, 9).getTime(),
          monthDays: [1],
          monthlyMode: "date",
        },
      },
      {
        formatMessage: ({ id }, values) =>
          id === "automations.schedule.customMonthlyDates"
            ? `每 ${values?.["interval"]} 个月的 ${values?.["days"]} 日，${values?.["time"]}`
            : id,
      },
    );

    expect(text).toBe("每 30 个月的 1 日，09:00");
  });

  it("每年自定义组装为 `M H DOM MON *` 并可双向转换", () => {
    const cronExpr = buildCronExpr({
      frequency: "custom",
      hour: 9,
      minute: 30,
      weekdays: [1],
      dayOfMonth: 1,
      rawExpr: "",
      customInterval: 1,
      customUnit: "yearly",
      customWeekdays: [1],
      customMonthDays: [12],
      customMonth: 7,
      customMonthlyMode: "date",
    });

    expect(cronExpr).toBe("30 9 12 7 *");
    expect(parseCronToBuilder(cronExpr)).toMatchObject({
      frequency: "custom",
      hour: 9,
      minute: 30,
      customUnit: "yearly",
      customMonth: 7,
      customMonthDays: [12],
    });
  });

  it("每年自定义摘要包含用户选择的月份和日期", () => {
    const text = describeCronBuilder(
      {
        frequency: "custom",
        hour: 9,
        minute: 0,
        weekdays: [1],
        dayOfMonth: 1,
        rawExpr: "",
        customInterval: 1,
        customUnit: "yearly",
        customWeekdays: [1],
        customMonthDays: [12],
        customMonth: 7,
        customMonthlyMode: "date",
      },
      {
        formatMessage: ({ id }, values) =>
          id === "automations.schedule.customYearly"
            ? `每 ${values?.["interval"]} 年的 ${values?.["month"]} 月 ${values?.["day"]} 日，${values?.["time"]}`
            : id,
      },
    );

    expect(text).toBe("每 1 年的 7 月 12 日，09:00");
  });

  it("固定日期与无法稳定可视化的 cron 统一展示为自定义", () => {
    const intl = {
      formatMessage: ({ id }: { id: string }) =>
        id === "automations.frequency.custom" ? "自定义" : id,
    };

    expect(describeAutomationCardSchedule({ cronExpr: "0 8 27 7 *" }, intl)).toBe("自定义");

    expect(describeAutomationCardSchedule({ cronExpr: "20 18 13 */1 *" }, intl)).toBe("自定义");

    expect(describeAutomationCardSchedule({ cronExpr: "1,15 2-8 * * *" }, intl)).toBe("自定义");
  });

  it("相对时间一次性任务不显示为“每 N 分钟”重复，而是自定义", () => {
    const intl = {
      formatMessage: ({ id }: { id: string }, values?: Record<string, unknown>) =>
        id === "automations.frequency.custom"
          ? "自定义"
          : id === "automations.schedule.customMinutes"
            ? `每 ${values?.["interval"]} 分钟`
            : id,
    };

    // “4 分钟后提醒”被存成 minute scheduleRule 作兼容展示：一次性任务没有频率，
    // 展示成“每 4 分钟”会误导，改成展示它真正落在哪个时刻。
    expect(
      describeAutomationCardSchedule(
        {
          cronExpr: "47 14 28 7 *",
          scheduleRule: {
            unit: "minute",
            interval: 4,
            hour: 14,
            minute: 47,
            anchorAt: new Date(2026, 6, 28, 14, 43).getTime(),
          },
          recurring: false,
          maxRuns: 1,
        },
        intl,
      ),
    ).toBe("automations.schedule.onceAt");

    // 有限次（recurring=false + maxRuns>1）确实按频率重复，保留“每 N 分钟”。
    expect(
      describeAutomationCardSchedule(
        {
          cronExpr: "*/4 * * * *",
          scheduleRule: {
            unit: "minute",
            interval: 4,
            hour: 14,
            minute: 47,
            anchorAt: new Date(2026, 6, 28, 14, 43).getTime(),
          },
          recurring: false,
          maxRuns: 3,
        },
        intl,
      ),
    ).toBe("每 4 分钟");
  });

  it("定时任务状态展示终态优先于 enabled", () => {
    expect(
      resolveAutomationStatusKind({
        lifecycleStatus: "completed",
        enabled: false,
      }),
    ).toBe("completed");
    expect(
      resolveAutomationStatusKind({
        lifecycleStatus: "failed",
        enabled: false,
      }),
    ).toBe("failed");
    expect(
      resolveAutomationStatusKind({
        lifecycleStatus: "active",
        enabled: false,
      }),
    ).toBe("paused");
    expect(
      resolveAutomationStatusKind({
        lifecycleStatus: "active",
        enabled: true,
      }),
    ).toBe("active");
  });

  it("真实运行或派发错误会让任务卡片进入失败态", () => {
    expect(
      hasAutomationFailureState({
        lifecycleStatus: "active",
        lastError: "Provider request failed",
      }),
    ).toBe(true);
    expect(
      hasAutomationFailureState({
        lifecycleStatus: "active",
        dispatchStatus: "failed_to_dispatch",
      }),
    ).toBe(true);
    expect(hasAutomationFailureState({ lifecycleStatus: "active" })).toBe(false);
  });

  it("只有真实进入退避重试队列时才展示排队标签", () => {
    expect(
      hasAutomationRetryQueueState({
        lifecycleStatus: "active",
        dispatchStatus: "failed_to_dispatch",
        dispatchAttempts: 2,
        retryAt: Date.now() + 1_000,
      }),
    ).toBe(true);
    expect(
      hasAutomationRetryQueueState({
        lifecycleStatus: "failed",
        dispatchStatus: "failed_to_dispatch",
        dispatchAttempts: 3,
      }),
    ).toBe(false);
  });

  it("卡片下次运行一个月内展示相对时间，超过一个月展示绝对时间", () => {
    const now = new Date(2026, 6, 17, 8, 0, 0, 0).getTime();
    const timeIntl = {
      formatMessage: ({ id }: { id: string }, values?: Record<string, string>) => {
        if (id === "automations.time.days") return `${values?.["value"]}d`;
        if (id === "automations.time.in") return `in ${values?.["amount"]}`;
        return id;
      },
    };

    expect(formatAutomationCardNextRun(now + 29 * 24 * 60 * 60 * 1000, now, timeIntl)).toBe(
      "in 29d",
    );
    expect(formatAutomationCardNextRun(now + 31 * 24 * 60 * 60 * 1000, now, timeIntl)).toBe(
      "2026-08-17 08:00",
    );
    expect(formatAutomationCardNextRun(now, now, timeIntl)).toBeNull();
    expect(formatAutomationCardNextRun(now - 1, now, timeIntl)).toBeNull();
    expect(formatAutomationCardNextRun(undefined, now, timeIntl)).toBeNull();
  });

  describe("一次性任务（重复 = 不重复）", () => {
    // 把参数原样拼出来，方便断言「日期与时刻都来自用户选的值」而不是只看 id。
    const onceIntl = {
      formatMessage: ({ id }: { id: string }, values?: Record<string, string>) =>
        `${id}|${values?.["date"] ?? ""}|${values?.["time"] ?? ""}`,
    };
    const oneShotBuilder = {
      ...parseCronToBuilder("0 15 20 11 *"),
      frequency: "none" as const,
      hour: 15,
      minute: 0,
    };

    it("摘要显示具体日期与时刻，而不是「自定义」", () => {
      const text = describeCronBuilder({ ...oneShotBuilder, startDate: "2026-11-20" }, onceIntl);
      expect(text).toBe("automations.schedule.onceAt|2026/11/20|15:00");
    });

    it("兼容 cron 按所选年月日与时分组装", () => {
      expect(buildCronExpr({ ...oneShotBuilder, startDate: "2026-11-20" })).toBe("0 15 20 11 *");
    });

    it("卡片摘要对一次性任务同样给出时刻，不退回自定义", () => {
      const text = describeAutomationCardSchedule(
        {
          cronExpr: "0 15 20 11 *",
          recurring: false,
          maxRuns: 1,
          nextRunAt: new Date(2026, 10, 20, 15, 0, 0).getTime(),
        },
        onceIntl,
      );
      expect(text).toBe("automations.schedule.onceAt|2026/11/20|15:00");
    });

    it("卡片摘要优先用 scheduleRule.startAt 而不是兼容 cron", () => {
      const text = describeAutomationCardSchedule(
        {
          cronExpr: "* * * * *",
          recurring: false,
          maxRuns: 1,
          scheduleRule: {
            unit: "minute",
            interval: 4,
            hour: 9,
            minute: 30,
            anchorAt: new Date(2026, 10, 20, 9, 30, 0).getTime(),
            startAt: new Date(2026, 10, 20, 9, 30, 0).getTime(),
          },
        },
        onceIntl,
      );
      expect(text).toBe("automations.schedule.onceAt|2026/11/20|09:30");
    });
  });

  describe("一次性任务默认时刻", () => {
    it("下午新建时顺延到下一个整点，不会落到当天已过去的 09:00", () => {
      const now = new Date(2026, 11, 1, 15, 42, 0, 0).getTime();
      expect(nextOneShotDefault(now)).toEqual({ startDate: "2026-12-01", hour: 16, minute: 0 });
    });

    it("接近午夜时日期一起进位", () => {
      const now = new Date(2026, 11, 1, 23, 10, 0, 0).getTime();
      expect(nextOneShotDefault(now)).toEqual({ startDate: "2026-12-02", hour: 0, minute: 0 });
    });

    it("切到「一次性」时保留用户已选的未来时刻", () => {
      const now = new Date(2026, 11, 1, 8, 0, 0, 0).getTime();
      expect(
        resolveOneShotDefaults({ startDate: "2026-12-01", hour: 15, minute: 30 }, now),
      ).toEqual({
        startDate: "2026-12-01",
        hour: 15,
        minute: 30,
      });
    });

    it("已过期或没填日期时改用下一个整点", () => {
      const now = new Date(2026, 11, 1, 15, 42, 0, 0).getTime();
      expect(resolveOneShotDefaults({ startDate: "2026-12-01", hour: 9, minute: 0 }, now)).toEqual({
        startDate: "2026-12-01",
        hour: 16,
        minute: 0,
      });
      expect(resolveOneShotDefaults({ hour: 9, minute: 0 }, now)).toEqual({
        startDate: "2026-12-01",
        hour: 16,
        minute: 0,
      });
    });
  });
});
