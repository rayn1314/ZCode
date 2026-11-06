import { describe, expect, it, vi } from "vitest";
import { buildRemoteHostWorkspaceIdentity } from "@zcode/shared";
import { ensureRemoteProjectHostConnected } from "@/project-sidebar/remote-project-connection.js";

const HOST_ID = "remote:server:0dd064e1-31d9-4f22-81a1-058dc18503db";
const WORKSPACE_KEY = buildRemoteHostWorkspaceIdentity(HOST_ID, "/home/u/proj");

function service(hosts: Array<{ id: string; connectionStatus?: string }>) {
  return {
    readDirectory: vi.fn(async () => ({ hosts })),
    connectHost: vi.fn(async () => ({})),
  };
}

describe("ensureRemoteProjectHostConnected", () => {
  it("设备离线时先走 Source 连接状态机", async () => {
    const fake = service([{ id: HOST_ID, connectionStatus: "offline" }]);
    await ensureRemoteProjectHostConnected({ workspaceKey: WORKSPACE_KEY, service: fake });
    expect(fake.connectHost).toHaveBeenCalledWith(HOST_ID);
  });

  it("在线与正在连接都不重复拨号", async () => {
    for (const connectionStatus of ["online", "connecting"]) {
      const fake = service([{ id: HOST_ID, connectionStatus }]);
      await ensureRemoteProjectHostConnected({ workspaceKey: WORKSPACE_KEY, service: fake });
      expect(fake.connectHost).not.toHaveBeenCalled();
    }
  });

  it("本地路径与非成员 host 不触发设备连接", async () => {
    const fake = service([{ id: "remote:server:other", connectionStatus: "offline" }]);
    await ensureRemoteProjectHostConnected({ workspaceKey: "/home/u/proj", service: fake });
    await ensureRemoteProjectHostConnected({ workspaceKey: WORKSPACE_KEY, service: fake });
    expect(fake.readDirectory).toHaveBeenCalledTimes(1);
    expect(fake.connectHost).not.toHaveBeenCalled();
  });

  it("目录读取失败只上报，不阻断连接流程", async () => {
    const onDirectoryReadError = vi.fn();
    const fake = {
      readDirectory: vi.fn(async () => {
        throw new Error("db-unavailable");
      }),
      connectHost: vi.fn(async () => ({})),
    };
    await ensureRemoteProjectHostConnected({
      workspaceKey: WORKSPACE_KEY,
      service: fake,
      onDirectoryReadError,
    });
    expect(onDirectoryReadError).toHaveBeenCalledOnce();
    expect(fake.connectHost).not.toHaveBeenCalled();
  });

  it("没有远端项目服务时不做事（手机远控等无设备管理能力）", async () => {
    await expect(ensureRemoteProjectHostConnected({ workspaceKey: WORKSPACE_KEY })).resolves.toBe(
      false,
    );
  });
});
