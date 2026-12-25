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

  it("「当前项目」视图只报当前项目所在环境，无关离线设备不打扰用户", () => {
    const environments = [
      endpoint({ key: "local", kind: "local", label: "本机", online: true }),
      endpoint({ key: "remote:server:wsl", label: "rayn自建版", online: false }),
    ];

    expect(resolveOfflineAutomationEnvironments(environments, {}, { scope: "current" })).toEqual(
      [],
    );
    expect(
      resolveOfflineAutomationEnvironments(
        environments,
        {},
        {
          scope: "current",
          workspacePath: "E:\\ZCode",
        },
      ),
    ).toEqual([]);
  });

  it("「当前项目」视图站在离线远端项目上时，仍报它所在的环境", () => {
    const offline = resolveOfflineAutomationEnvironments(
      [
        endpoint({ key: "local", kind: "local", label: "本机", online: true }),
        endpoint({ key: "remote:server:wsl", label: "rayn自建版", online: false }),
        endpoint({ key: "remote:server:ecs", label: "火山引擎ECS", online: false }),
      ],
      {},
      {
        scope: "current",
        workspacePath: "/root/workspace",
        workspaceIdentity: "remote:server:ecs:/root/workspace",
      },
    );

    expect(offline).toEqual([{ key: "remote:server:ecs", label: "火山引擎ECS" }]);
  });

  it("「全部项目」视图保留所有离线环境", () => {
    const offline = resolveOfflineAutomationEnvironments(
      [
        endpoint({ key: "remote:server:wsl", label: "rayn自建版", online: false }),
        endpoint({ key: "remote:server:ecs", label: "火山引擎ECS", online: false }),
      ],
      {},
      { scope: "all" },
    );

    expect(offline.map((environment) => environment.key)).toEqual([
      "remote:server:wsl",
      "remote:server:ecs",
    ]);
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
