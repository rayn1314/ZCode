import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  describeAutomationWaitingEntitlement,
  hasAutomationFailureState,
  isAutomationWaitingEntitlement,
} from "@/settings/automationFormat.js";
import { resolveAutomationStatusFilterKind } from "@/settings/automationStatusFilter.js";

/** 只回显 message id（含 when 值）的 intl 替身：断言映射到哪条文案，不校验译文。 */
const intl = {
  formatMessage: ({ id }: { id: string }, values?: Record<string, string>) =>
    values?.when ? `${id}:${values.when}` : id,
};

const NOW = 1_700_000_000_000;

/** P2 等待态行：deferDispatchUntil 落库后的形状——waiting_entitlement、last_error 保持 NULL。 */
const WAITING_ROW = {
  lifecycleStatus: "active",
  enabled: true,
  dispatchStatus: "waiting_entitlement",
  dispatchAttempts: 0,
} as const;

describe("automation 等待套餐生效的展示口径", () => {
  it("等待不是失败：不计入失败徽章，列表归入进行中", () => {
    expect(isAutomationWaitingEntitlement(WAITING_ROW)).toBe(true);
    expect(hasAutomationFailureState(WAITING_ROW)).toBe(false);
    expect(resolveAutomationStatusFilterKind(WAITING_ROW)).toBe("inProgress");
  });

  it("非等待状态不误报", () => {
    expect(
      isAutomationWaitingEntitlement({
        lifecycleStatus: "active",
        enabled: true,
        dispatchStatus: "dispatched",
      }),
    ).toBe(false);
  });

  it("waiting_entitlement 且带未来生效时刻：展示「待生效 · 将于 X」", () => {
    // 相对阈值内（1 小时后）：when 取自 formatAutomationCardNextRun 的相对时间。
    const text = describeAutomationWaitingEntitlement(
      { ...WAITING_ROW, nextRunAt: NOW + 3_600_000 },
      NOW,
      intl,
    );
    expect(text?.startsWith("automations.waiting.entitlement:")).toBe(true);
  });

  it("nextRunAt 缺失或已过（重检档瞬间）：只展示等待状态不编造时刻", () => {
    expect(
      describeAutomationWaitingEntitlement({ ...WAITING_ROW, nextRunAt: NOW - 1_000 }, NOW, intl),
    ).toBe("automations.waiting.pending");
    expect(describeAutomationWaitingEntitlement(WAITING_ROW, NOW, intl)).toBe(
      "automations.waiting.pending",
    );
  });

  it("非等待行返回 null，卡片保持原调度文案路径", () => {
    expect(
      describeAutomationWaitingEntitlement(
        { lifecycleStatus: "active", enabled: true, dispatchStatus: "dispatched" },
        NOW,
        intl,
      ),
    ).toBeNull();
  });

  it("卡片在失败分支之外接入等待徽章（ AutomationsSection 接线契约）", () => {
    const source = readFileSync(
      new URL("../src/settings/AutomationsSection.tsx", import.meta.url),
      "utf8",
    ).replaceAll("\r\n", "\n");
    expect(source).toContain("waitingEntitlement");
    expect(source).toContain("describeAutomationWaitingEntitlement");
    expect(source).toContain("automations.waiting.pending");
  });
});
