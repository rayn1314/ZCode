import { describe, expect, it } from "vitest";
import { resolveAutomationScheduleOptionsErrors } from "../src/settings/automationFormat.js";

const now = new Date(2026, 10, 22, 10, 0, 0).getTime();

describe("resolveAutomationScheduleOptionsErrors", () => {
  it("最多次数必须是 ≥1 的整数，留空代表不限", () => {
    const base = { frequency: "daily" as const, hour: 9, minute: 0, now };

    expect(resolveAutomationScheduleOptionsErrors({ ...base, maxRunsInput: "" }).size).toBe(0);
    expect(resolveAutomationScheduleOptionsErrors({ ...base, maxRunsInput: "10" }).size).toBe(0);
    expect(
      resolveAutomationScheduleOptionsErrors({ ...base, maxRunsInput: "0" }).has("maxRunsInvalid"),
    ).toBe(true);
    expect(
      resolveAutomationScheduleOptionsErrors({ ...base, maxRunsInput: "1e3" }).has(
        "maxRunsInvalid",
      ),
    ).toBe(true);
  });

  it("结束日期不得早于今天，同日结束仍有效", () => {
    const base = { frequency: "weekly" as const, hour: 9, minute: 0, maxRunsInput: "", now };
    const yesterday = new Date(2026, 10, 21, 23, 59, 59, 999).getTime();
    const today = new Date(2026, 10, 22, 23, 59, 59, 999).getTime();

    expect(
      resolveAutomationScheduleOptionsErrors({ ...base, endAt: yesterday }).has("endDatePast"),
    ).toBe(true);
    expect(resolveAutomationScheduleOptionsErrors({ ...base, endAt: today }).size).toBe(0);
  });

  it("一次性任务的开始必须有日期且晚于当前时间", () => {
    const oneShot = {
      frequency: "none" as const,
      hour: 9,
      minute: 0,
      maxRunsInput: "",
      now,
    };
    expect(resolveAutomationScheduleOptionsErrors(oneShot).has("startDateRequired")).toBe(true);
    expect(
      resolveAutomationScheduleOptionsErrors({ ...oneShot, startDate: "2026-11-22" }).has(
        "startDateNotFuture",
      ),
    ).toBe(true);
    expect(
      resolveAutomationScheduleOptionsErrors({ ...oneShot, startDate: "2026-11-23" }).size,
    ).toBe(0);
  });
});
