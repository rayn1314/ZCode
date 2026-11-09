import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { resolveAutomationFailureReason } from "@/settings/automationFormat.js";

/** 只回显 message id 的 intl 替身：断言映射到了哪条文案，而不校验译文。 */
const intl = { formatMessage: ({ id }: { id: string }) => id };

describe("automation dispatch failure visibility", () => {
  it("maps the two user-actionable dispatch failures to readable copy", () => {
    // 取值来自 packages/desktop/src/host/index.ts resolveAutomationTargetServices 与
    // scheduler 的 no-local-host 回执。
    expect(
      resolveAutomationFailureReason(
        { lifecycleStatus: "failed", lastError: "Automation 目标 Remote Host 当前不可用" },
        intl,
      ),
    ).toBe("automations.failure.remoteHostUnavailable");
    expect(
      resolveAutomationFailureReason(
        { lifecycleStatus: "failed", lastError: "no local host available" },
        intl,
      ),
    ).toBe("automations.failure.noWindow");
  });

  it("keeps unknown reasons verbatim instead of inventing fallback copy", () => {
    expect(
      resolveAutomationFailureReason(
        { lifecycleStatus: "failed", lastError: "model.selection-unavailable" },
        intl,
      ),
    ).toBe("model.selection-unavailable");
  });

  it("returns null when there is no recorded dispatch error", () => {
    expect(resolveAutomationFailureReason({ lifecycleStatus: "active" }, intl)).toBeNull();
    expect(
      resolveAutomationFailureReason({ lifecycleStatus: "failed", lastError: "   " }, intl),
    ).toBeNull();
  });

  it("renders the reason on the automation card instead of leaving the row silent", () => {
    const source = readFileSync(
      new URL("../src/settings/AutomationsSection.tsx", import.meta.url),
      "utf8",
    ).replaceAll("\r\n", "\n");
    expect(source).toContain("resolveAutomationFailureReason(automation, intl)");
    expect(source).toContain('data-testid="automation-failure-reason"');
  });
});
