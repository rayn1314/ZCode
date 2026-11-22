import { describe, expect, it } from "vitest";
import {
  describeAutomationScheduleSummary,
  type CronBuilderState,
} from "../src/settings/automationFormat.js";
import zhCN from "../src/i18n/locales/zh-CN.js";

// 用真实中文文案做断言，能覆盖「每 1 天」这类只有实际模板才会暴露的文案问题。
const intl = {
  formatMessage: ({ id }: { id: string }, values: Record<string, string> = {}) => {
    const template = zhCN[id] ?? id;
    return template.replace(/\{(\w+)\}/g, (_match, key: string) => values[key] ?? "");
  },
};

const baseBuilder: CronBuilderState = {
  frequency: "daily",
  hour: 3,
  minute: 0,
  weekdays: [1],
  dayOfMonth: 15,
  rawExpr: "",
  customInterval: 1,
  customUnit: "daily",
  customWeekdays: [1],
  customMonthDays: [1],
  customMonth: 1,
  customMonthlyMode: "date",
};

const endAt = new Date(2026, 11, 1, 23, 59, 59, 999).getTime();

describe("describeAutomationScheduleSummary", () => {
  it("默认只输出规则本身，不出现「不限」", () => {
    const text = describeAutomationScheduleSummary(baseBuilder, undefined, "", false, intl);

    expect(text).toBe("每天 03:00");
    expect(text).not.toContain("不限");
  });

  it("自定义 daily 的 interval=1 收敛为「每天」，大于 1 保留数字", () => {
    const customBuilder = {
      ...baseBuilder,
      frequency: "custom" as const,
      customUnit: "daily" as const,
    };

    expect(
      describeAutomationScheduleSummary(
        { ...customBuilder, customInterval: 1, minute: 30 },
        undefined,
        "",
        false,
        intl,
      ),
    ).toBe("每天 03:30");
    const everyTwoDays = describeAutomationScheduleSummary(
      { ...customBuilder, customInterval: 2, minute: 30 },
      undefined,
      "",
      false,
      intl,
    );
    expect(everyTwoDays).toBe("每 2 天，03:30");
    expect(everyTwoDays).not.toContain("每 1 天");
  });

  it("只追加非默认的开始日期 / 最多次数 / 结束日期 / 补跑", () => {
    expect(
      describeAutomationScheduleSummary(
        { ...baseBuilder, startDate: "2026-11-23" },
        undefined,
        "",
        false,
        intl,
      ),
    ).toBe("每天 03:00，从 2026-11-23 开始");
    expect(describeAutomationScheduleSummary(baseBuilder, undefined, "10", false, intl)).toBe(
      "每天 03:00，最多 10 次",
    );
    expect(describeAutomationScheduleSummary(baseBuilder, endAt, "", false, intl)).toBe(
      "每天 03:00，到 2026-12-01 结束",
    );
    expect(describeAutomationScheduleSummary(baseBuilder, undefined, "", true, intl)).toBe(
      "每天 03:00，错过也补跑",
    );
  });

  it("次数与结束日期同时存在时标注「先到者生效」", () => {
    const text = describeAutomationScheduleSummary(baseBuilder, endAt, "10", true, intl);

    expect(text).toBe("每天 03:00，最多 10 次，到 2026-12-01 结束（先到者生效），错过也补跑");
  });

  it("一次性任务不再追加开始/结束条件，时间与日期都在规则里", () => {
    const text = describeAutomationScheduleSummary(
      { ...baseBuilder, frequency: "none", startDate: "2026-11-23", hour: 15, minute: 0 },
      endAt,
      "10",
      false,
      intl,
    );

    expect(text).toBe("一次性 · 2026-11-23 15:00");
  });

  it("自定义大间隔仍保留间隔数字与时间（桌面 E2E 依赖）", () => {
    const text = describeAutomationScheduleSummary(
      {
        ...baseBuilder,
        frequency: "custom",
        customUnit: "monthly",
        customInterval: 29,
        customMonthDays: [15],
        hour: 10,
        minute: 30,
      },
      undefined,
      "",
      false,
      intl,
    );

    expect(text).toContain("29");
    expect(text).toContain("10:30");
  });
});
