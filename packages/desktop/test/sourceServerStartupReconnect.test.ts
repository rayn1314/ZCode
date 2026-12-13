import { runStartupReconnectBatch } from "../src/host/sourceServerStartupReconnect.js";
import { describe, expect, it, vi } from "vitest";

function harness(
  settings: Record<string, unknown>,
  candidates: Array<{ id: string }> = [{ id: "device-a" }, { id: "device-b" }],
) {
  const listCandidates = vi.fn(async () => candidates);
  const reconnect = vi.fn(async (items: Array<{ id: string }>) => items);
  const run = () =>
    runStartupReconnectBatch({
      // 旧全局开关即使为 false 也不得参与判定。
      getSettings: async () =>
        ({
          remoteStartupAutoReconnectEnabled: false,
          ...settings,
        }) as never,
      listCandidates,
      deviceIdForCandidate: (candidate) => candidate.id,
      reconnect,
    });
  return { run, listCandidates, reconnect };
}

describe("启动静默重连的逐设备手动开关", () => {
  it("没有逐设备设置时沿用既有行为，全部候选参与", async () => {
    const { run, reconnect } = harness({});
    expect(await run()).toEqual([{ id: "device-a" }, { id: "device-b" }]);
    expect(reconnect).toHaveBeenCalledWith([{ id: "device-a" }, { id: "device-b" }]);
  });

  it("旧全局开关不再参与判定，显式 false 的设备被跳过", async () => {
    const { run, reconnect } = harness({
      remoteStartupAutoReconnectBySourceServerId: { "device-a": false },
    });
    expect(await run()).toEqual([{ id: "device-b" }]);
    expect(reconnect).toHaveBeenCalledWith([{ id: "device-b" }]);
  });

  it("只跳过显式关闭的设备，显式 true 与未列出的设备照常参与", async () => {
    const { run, reconnect } = harness({
      remoteStartupAutoReconnectBySourceServerId: { "device-a": true, "device-b": false },
    });
    expect(await run()).toEqual([{ id: "device-a" }]);
    expect(reconnect).toHaveBeenCalledWith([{ id: "device-a" }]);
  });

  it("关闭列表里不存在的设备不会制造候选", async () => {
    const { run, reconnect } = harness({
      remoteStartupAutoReconnectBySourceServerId: { ghost: false },
    });
    expect(await run()).toEqual([{ id: "device-a" }, { id: "device-b" }]);
    expect(reconnect).toHaveBeenCalledWith([{ id: "device-a" }, { id: "device-b" }]);
  });
});
