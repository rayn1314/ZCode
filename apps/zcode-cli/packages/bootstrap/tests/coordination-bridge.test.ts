import { describe, expect, it, vi } from "vitest";
import { coordinationProtocol } from "@zcode/shared";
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

  it("advisoryOnly 写入 stateCache；换回 delegated、换班或关组后复位，不残留旧模式", async () => {
    let next: Record<string, unknown> = {
      enabled: true,
      isLeader: true,
      groupId: "g-1",
      allowedRoots: ["/tmp/ws"],
      advisoryOnly: true,
    };
    const { bridge } = bridgeWith(() => okResult(next));

    await bridge.bridge.resolve(true);
    expect(bridge.stateCache.advisoryOnly).toBe(true);
    expect(bridge.stateCache.isLeader).toBe(true);

    // 切回 delegated：显式 false 覆盖。
    next = {
      enabled: true,
      isLeader: true,
      groupId: "g-1",
      allowedRoots: ["/tmp/ws"],
      advisoryOnly: false,
    };
    await bridge.bridge.resolve(true);
    expect(bridge.stateCache.advisoryOnly).toBe(false);

    // 再次进入 advisory 后换走组长：即使响应异常带 advisoryOnly:true 也必须复位。
    next = {
      enabled: true,
      isLeader: true,
      groupId: "g-1",
      allowedRoots: ["/tmp/ws"],
      advisoryOnly: true,
    };
    await bridge.bridge.resolve(true);
    expect(bridge.stateCache.advisoryOnly).toBe(true);
    next = { enabled: true, isLeader: false, advisoryOnly: true };
    await bridge.bridge.resolve(true);
    expect(bridge.stateCache.isLeader).toBe(false);
    expect(bridge.stateCache.advisoryOnly).toBe(false);

    // 关组：同样复位。
    next = { enabled: true, isLeader: true, groupId: "g-1", advisoryOnly: true };
    await bridge.bridge.resolve(true);
    next = { enabled: false, isLeader: true, advisoryOnly: true };
    await bridge.bridge.resolve(true);
    expect(bridge.stateCache.isLeader).toBe(false);
    expect(bridge.stateCache.advisoryOnly).toBe(false);
  });

  it("B 阶段控制面：createMember / delegate / stopMember 映射 sessionCoord/* 反向 RPC", async () => {
    const calls: Array<{ method: string; params: Record<string, unknown> }> = [];
    const { bridge } = bridgeWith((method, params) => {
      calls.push({ method, params: params as Record<string, unknown> });
      if (method === coordinationProtocol.createMember.method) {
        return okResult({
          sessionId: "sess-new-member",
          state: "reserved",
          delegationId: "del-create-1",
          commandId: "coord-member-1",
        });
      }
      if (method === coordinationProtocol.delegate.method) {
        return okResult({
          delegationId: "del-assign-1",
          status: "sent",
          attempt: 1,
          commandId: "coord-deleg-1",
        });
      }
      if (method === coordinationProtocol.stopMember.method) {
        return okResult({ results: [{ delegationId: "del-assign-1", status: "stopped" }] });
      }
      throw new Error(`unexpected method: ${method}`);
    });
    const trusted = { ...bridge.context(), toolCallId: "call-b-1" };
    const created = await bridge.control.createMember(trusted, {
      rationale: "目标需要独立调研",
      brief: "调研并发写入落点",
    });
    expect(created.sessionId).toBe("sess-new-member");
    const delegated = await bridge.control.delegate(trusted, {
      rationale: "把调研交给评审",
      sessionId: "sess-new-member",
      task: "复核结论",
    });
    expect(delegated).toMatchObject({ delegationId: "del-assign-1", status: "sent", attempt: 1 });
    const stopped = await bridge.control.stopMember(trusted, {
      rationale: "任务取消",
      sessionId: "sess-new-member",
    });
    expect(stopped.results).toEqual([{ delegationId: "del-assign-1", status: "stopped" }]);
    expect(calls.map((call) => call.method)).toEqual([
      "sessionCoord/createMember",
      "sessionCoord/delegate",
      "sessionCoord/stopMember",
    ]);
    expect(calls[0]?.params).toMatchObject({
      callerSessionId: "sess-root",
      callId: "call-b-1",
      input: { brief: "调研并发写入落点", rationale: "目标需要独立调研" },
    });
  });

  it("bridgeDelegationCheck 透传 callerSessionId 与内部 callId，resolve 同步 delegationGuard/paused", async () => {
    const calls: Array<{ method: string; params: Record<string, unknown> }> = [];
    let resolveResult: Record<string, unknown> = {
      enabled: true,
      isLeader: true,
      groupId: "g-1",
      allowedRoots: ["/tmp/ws"],
      delegationGuard: true,
      paused: true,
    };
    const { bridge } = bridgeWith((method, params) => {
      calls.push({ method, params: params as Record<string, unknown> });
      if (method === coordinationProtocol.bridgeResolve.method) return okResult(resolveResult);
      if (method === coordinationProtocol.bridgeDelegationCheck.method) {
        return okResult({ allowed: false, reasonCode: "guard.coordinationRevoked", message: "已撤权" });
      }
      throw new Error(`unexpected method: ${method}`);
    });

    await bridge.bridge.resolve(true);
    expect(bridge.stateCache.delegationGuard).toBe(true);
    expect(bridge.stateCache.paused).toBe(true);

    const checked = await bridge.bridge.checkDelegation({
      sessionId: "sess-member",
      commandId: "coord-deleg-1",
    });
    expect(checked).toEqual({
      allowed: false,
      reasonCode: "guard.coordinationRevoked",
      message: "已撤权",
    });
    const checkCall = calls.find(
      (call) => call.method === coordinationProtocol.bridgeDelegationCheck.method,
    );
    expect(checkCall?.params.callerSessionId).toBe("sess-root");
    expect(String(checkCall?.params.callId)).toMatch(/^bridge:/);
    expect(checkCall?.params.input).toEqual({
      sessionId: "sess-member",
      commandId: "coord-deleg-1",
    });

    // 旧 Host 不返回 delegationGuard/paused：整体复位为 false，避免残留能力位。
    resolveResult = { enabled: true, isLeader: false };
    await bridge.bridge.resolve(true);
    expect(bridge.stateCache.delegationGuard).toBe(false);
    expect(bridge.stateCache.paused).toBe(false);
  });
});
