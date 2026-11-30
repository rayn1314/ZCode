import { describe, expect, it } from "vitest";
import {
  formatOfflineAutomationEnvironmentNames,
  resolveOfflineAutomationEnvironments,
  type AutomationEnvironmentEndpoint,
} from "@/settings/automationEnvironments.js";

function endpoint(
  overrides: Partial<AutomationEnvironmentEndpoint> & Pick<AutomationEnvironmentEndpoint, "key">,
): AutomationEnvironmentEndpoint {
  return {
    kind: "remote",
    label: overrides.key,
    online: true,
    workspaceKeys: [],
    ...overrides,
  };
}

describe("resolveOfflineAutomationEnvironments", () => {
  it("只挑出远端离线环境，本机永不进入提示", () => {
    const offline = resolveOfflineAutomationEnvironments(
      [
        endpoint({ key: "local", kind: "local", label: "本机", online: false }),
        endpoint({ key: "remote:a", label: "云机-115", online: false }),
        endpoint({ key: "remote:b", label: "WSL", online: true }),
      ],
      {},
    );

    expect(offline).toEqual([{ key: "remote:a", label: "云机-115" }]);
  });

  it("端点本身在线但最近一次读取失败，同样算未连接", () => {
    const offline = resolveOfflineAutomationEnvironments(
      [endpoint({ key: "remote:a", label: "云机-115", online: true })],
      { "remote:a": { online: false } },
    );

    expect(offline.map((environment) => environment.label)).toEqual(["云机-115"]);
  });

  it("label 为空时退回 key，保证提示里一定有名可指", () => {
    const offline = resolveOfflineAutomationEnvironments(
      [endpoint({ key: "remote:a", label: "  ", online: false })],
      {},
    );

    expect(offline[0]?.label).toBe("remote:a");
  });
});

describe("formatOfflineAutomationEnvironmentNames", () => {
  it("同名设备只出现一次", () => {
    const names = formatOfflineAutomationEnvironmentNames(
      [
        { key: "remote:a", label: "云机-115" },
        { key: "remote:b", label: "云机-115" },
      ],
      "zh-CN",
    );

    expect(names).toBe("云机-115");
  });

  it("多台设备按当前语言连接，中文用顿号与「和」", () => {
    const names = formatOfflineAutomationEnvironmentNames(
      [
        { key: "remote:a", label: "云机-115" },
        { key: "remote:b", label: "WSL" },
      ],
      "zh-CN",
    );

    expect(names).toBe("云机-115和WSL");
  });
});
