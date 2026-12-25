import { describe, expect, it, vi } from "vitest";
import { createAppCoordinationBridge, coordinationForRuntime } from "../src/session-coordination/index.js";

function bridgeWith(handler: (method: string, params: unknown, result: unknown) => unknown) {
  const requestClient = vi.fn(async (method: string, params: unknown, result: unknown) =>
    handler(method, params, result),
  );
  const bridge = createAppCoordinationBridge({
    requestClient: requestClient as never,
    sessionId: "sess-root",
    workspacePath: "/tmp/ws",
  });
  return { bridge, requestClient };
}

function okResult(value: Record<string, unknown>) {
  return { ok: true, result: value };
}

describe("协调桥 resolve 并发与换班语义", () => {
  it("根会话过滤：子代理与 workflow_child 永不注入桥", () => {
    expect(coordinationForRuntime({ taskType: "interactive" })).toBe(true);
    expect(coordinationForRuntime({ taskType: "fork" })).toBe(true);
    expect(coordinationForRuntime({ taskType: undefined })).toBe(true);
    expect(coordinationForRuntime({ runtimeScope: "subagent" })).toBe(false);
    expect(coordinationForRuntime({ taskType: "subagent_child" })).toBe(false);
    expect(coordinationForRuntime({ taskType: "workflow_child" })).toBe(false);
  });

  it("forceRefresh 绕过缓存与旧 inFlight，旧响应晚到不覆盖新身份", async () => {
    let releaseFirst: ((value: unknown) => void) | undefined;
    const first = new Promise((resolve) => {
      releaseFirst = resolve;
    });
    let call = 0;
    const { bridge, requestClient } = bridgeWith(() => {
      call += 1;
      if (call === 1) return first;
      return okResult({
        enabled: true,
        isLeader: true,
        groupId: "g-1",
        allowedRoots: ["/tmp/ws"],
      });
    });

    // 先发起一次非强制查询占住 inFlight，不 await。
    const slow = bridge.bridge.resolve(false);
    // 换班后 UserPromptSubmit 强制刷新，必须发出独立第二次 RPC。
    const fresh = await bridge.bridge.resolve(true);
    expect(fresh.isLeader).toBe(true);
    expect(bridge.stateCache.isLeader).toBe(true);
    expect(bridge.bridge.leaderMemory.kind).toBe("leader");
    expect(requestClient).toHaveBeenCalledTimes(2);

    releaseFirst?.(okResult({ enabled: true, isLeader: false, allowedRoots: [] }));
    await slow;
    expect(bridge.stateCache.isLeader).toBe(true);
    expect(bridge.bridge.leaderMemory.kind).toBe("leader");
  });

  it("底层 RPC 同步 throw 时非强制 resolve 仍返回 rejected Promise，且 inFlight 自清", async () => {
    const { bridge } = bridgeWith(() => {
      throw new Error("sync boom");
    });
    await expect(bridge.bridge.resolve(false)).rejects.toThrow("sync boom");
    await expect(bridge.bridge.resolve(false)).rejects.toThrow("sync boom");
  });
});
