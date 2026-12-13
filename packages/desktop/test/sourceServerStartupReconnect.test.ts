import { runStartupReconnectBatch } from "../src/host/sourceServerStartupReconnect.js";
import { describe, expect, it, vi } from "vitest";

function harness(settings: Record<string, unknown> = {}) {
  const candidates = [{ id: "device-a" }, { id: "device-b" }];
  const listCandidates = vi.fn(async () => candidates);
  const reconnect = vi.fn(async (items: Array<{ id: string }>) => items);
  const run = () =>
    runStartupReconnectBatch({
      getSettings: async () => settings as never,
      listCandidates,
      deviceIdForCandidate: (candidate) => candidate.id,
      reconnect,
    });
  return { run, listCandidates, reconnect };
}

describe("启动静默重连的逐设备手动开关", () => {
  it("没有逐设备设置时沿用既有行为，全部候选参与", async () => {
    const { run, reconnect } = harness();
    expect(await run()).toEqual([{ id: "device-a" }, { id: "device-b" }]);
    expect(reconnect).toHaveBeenCalledWith([{ id: "device-a" }, { id: "device-b" }]);
  });

  it("显式为 false 的设备被跳过，显式 true 与未设置的设备照常参与", async () => {
    const { run, reconnect } = harness({
      remoteStartupAutoReconnectBySourceServerId: { "device-a": false, "device-b": true },
    });
    expect(await run()).toEqual([{ id: "device-b" }]);
    expect(reconnect).toHaveBeenCalledWith([{ id: "device-b" }]);
  });

  it("旧全局开关显式关闭时继承为逐设备默认关闭", async () => {
    const { run, reconnect } = harness({ remoteStartupAutoReconnectEnabled: false });
    expect(await run()).toEqual([]);
    expect(reconnect).toHaveBeenCalledWith([]);
  });

  it("逐设备显式值优先于旧全局开关，可单独打开一台", async () => {
    const { run, reconnect } = harness({
      remoteStartupAutoReconnectEnabled: false,
      remoteStartupAutoReconnectBySourceServerId: { "device-b": true },
    });
    expect(await run()).toEqual([{ id: "device-b" }]);
    expect(reconnect).toHaveBeenCalledWith([{ id: "device-b" }]);
  });

  it("关闭列表里不存在的设备不会制造候选", async () => {
    const { run, reconnect } = harness({
      remoteStartupAutoReconnectBySourceServerId: { ghost: false },
    });
    expect(await run()).toEqual([{ id: "device-a" }, { id: "device-b" }]);
    expect(reconnect).toHaveBeenCalledWith([{ id: "device-a" }, { id: "device-b" }]);
  });
});
