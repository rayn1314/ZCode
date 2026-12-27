import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { coordinationProtocol } from "@zcode/shared";
import {
  createAppCoordinationBridge,
  coordinationForRuntime,
} from "../src/session-coordination/index.js";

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
        return okResult({
          allowed: false,
          reasonCode: "guard.coordinationRevoked",
          message: "已撤权",
        });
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

  it("C 阶段控制面：requestWorkOrder / getWorkOrder 映射 sessionCoord/* 反向 RPC", async () => {
    const calls: Array<{ method: string; params: Record<string, unknown> }> = [];
    const { bridge } = bridgeWith((method, params) => {
      calls.push({ method, params: params as Record<string, unknown> });
      if (method === coordinationProtocol.requestWorkOrder.method) {
        return okResult({
          workOrderId: "wo-c-1",
          status: "queued",
          kind: "check",
          steps: [{ index: 0, label: "typecheck", status: "pending" }],
        });
      }
      if (method === coordinationProtocol.getWorkOrder.method) {
        return okResult({ workOrders: [] });
      }
      throw new Error(`unexpected method: ${method}`);
    });
    const trusted = { ...bridge.context(), toolCallId: "call-c-1" };
    const requested = await bridge.control.requestWorkOrder(trusted, {
      rationale: "需要跑正式检查",
      kind: "check",
      title: "跑类型检查",
      checkId: "typecheck",
      idempotencyKey: "idem-c-1",
    });
    expect(requested).toEqual({
      workOrderId: "wo-c-1",
      status: "queued",
      kind: "check",
      steps: [{ index: 0, label: "typecheck", status: "pending" }],
    });
    const fetched = await bridge.control.getWorkOrder(trusted, { workOrderId: "wo-c-1" });
    expect(fetched).toEqual({ workOrders: [] });
    expect(calls.map((call) => call.method)).toEqual([
      "sessionCoord/requestWorkOrder",
      "sessionCoord/getWorkOrder",
    ]);
    expect(calls[0]?.params).toMatchObject({
      callerSessionId: "sess-root",
      callId: "call-c-1",
      input: {
        rationale: "需要跑正式检查",
        kind: "check",
        checkId: "typecheck",
        idempotencyKey: "idem-c-1",
      },
    });
    expect(calls[1]?.params).toMatchObject({
      callerSessionId: "sess-root",
      callId: "call-c-1",
      input: { workOrderId: "wo-c-1" },
    });
  });

  it("C 阶段 resolve 执行能力：realpath 落盘、缺字段/换班复位为不可用，memberExecution 透传", async () => {
    const copyDir = mkdtempSync(join(tmpdir(), "zcode-coord-bridge-copy-"));
    try {
      const realCopy = realpathSync(copyDir);
      let next: Record<string, unknown> = {
        enabled: true,
        isLeader: true,
        groupId: "g-1",
        allowedRoots: ["/tmp/ws"],
        execution: {
          available: true,
          isolationKind: "bwrap",
          leaderWorkspacePath: copyDir,
          checkConfigReady: true,
          workOrderAvailable: true,
          leaderCommandViaHost: true,
        },
        memberExecution: "read_only",
      };
      const { bridge } = bridgeWith(() => okResult(next));
      // fail-closed：首次 resolve 之前成员边界就按只读处理，不因字段未定义而放行。
      expect(bridge.stateCache.memberExecution).toBe("read_only");

      await bridge.bridge.resolve(true);
      expect(bridge.stateCache.executionAvailable).toBe(true);
      expect(bridge.stateCache.isolationKind).toBe("bwrap");
      expect(bridge.stateCache.leaderWorkspacePath).toBe(copyDir);
      expect(bridge.stateCache.leaderWorkspaceRealPath).toBe(realCopy);
      expect(bridge.stateCache.checkConfigReady).toBe(true);
      expect(bridge.stateCache.workOrderAvailable).toBe(true);
      expect(bridge.stateCache.leaderCommandViaHost).toBe(true);
      expect(bridge.stateCache.memberExecution).toBe("read_only");
      expect(bridge.bridge.leaderMemory.leaderWorkspaceRealPath).toBe(realCopy);

      // 非组长响应即使带 execution 也必须复位，不能残留执行能力或副本路径。
      next = {
        enabled: true,
        isLeader: false,
        execution: {
          available: true,
          leaderWorkspacePath: copyDir,
          checkConfigReady: true,
          workOrderAvailable: true,
        },
        memberExecution: "isolated",
      };
      await bridge.bridge.resolve(true);
      expect(bridge.stateCache.executionAvailable).toBe(false);
      expect(bridge.stateCache.isolationKind).toBeUndefined();
      expect(bridge.stateCache.leaderWorkspacePath).toBeUndefined();
      expect(bridge.stateCache.leaderWorkspaceRealPath).toBeUndefined();
      expect(bridge.stateCache.checkConfigReady).toBe(false);
      expect(bridge.stateCache.workOrderAvailable).toBe(false);
      expect(bridge.stateCache.leaderCommandViaHost).toBe(false);
      expect(bridge.stateCache.memberExecution).toBe("isolated");
      expect(bridge.bridge.leaderMemory.leaderWorkspaceRealPath).toBeUndefined();

      // 旧 Host 缺 execution / memberExecution：执行能力复位为不可用，成员边界 fail-closed 回退 read_only。
      next = { enabled: true, isLeader: true, groupId: "g-1", allowedRoots: ["/tmp/ws"] };
      await bridge.bridge.resolve(true);
      expect(bridge.stateCache.executionAvailable).toBe(false);
      expect(bridge.stateCache.isolationKind).toBeUndefined();
      expect(bridge.stateCache.leaderWorkspacePath).toBeUndefined();
      expect(bridge.stateCache.leaderWorkspaceRealPath).toBeUndefined();
      expect(bridge.stateCache.checkConfigReady).toBe(false);
      expect(bridge.stateCache.workOrderAvailable).toBe(false);
      expect(bridge.stateCache.leaderCommandViaHost).toBe(false);
      expect(bridge.stateCache.memberExecution).toBe("read_only");
    } finally {
      rmSync(copyDir, { recursive: true, force: true });
    }
  });

  it("C 阶段成员边界 fail-closed：快照过期或 resolve 失败回落 read_only，下一次成功解析恢复 isolated", async () => {
    let now = Date.now();
    const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => now);
    let unreachable = false;
    const { bridge } = bridgeWith(() => {
      if (unreachable) throw new Error("host unreachable");
      return okResult({
        enabled: true,
        isLeader: false,
        groupId: "g-1",
        execution: { available: true },
        memberExecution: "isolated",
      });
    });
    try {
      await bridge.bridge.resolve(true);
      expect(bridge.stateCache.memberExecution).toBe("isolated");

      // 本轮 resolve 失败：立即按非 isolated fail-closed，且旧快照被丢弃；
      // H5 同时让执行能力与握手回落不可用。
      unreachable = true;
      await expect(bridge.bridge.resolve(true)).rejects.toThrow("host unreachable");
      expect(bridge.stateCache.memberExecution).toBe("read_only");
      expect(bridge.stateCache.executionAvailable).toBe(false);
      expect(bridge.stateCache.leaderCommandViaHost).toBe(false);
      expect(bridge.stateCache.leaderWorkspacePath).toBeUndefined();
      expect(bridge.stateCache.leaderWorkspaceRealPath).toBeUndefined();
      await expect(bridge.bridge.resolve(false)).rejects.toThrow("host unreachable");
      expect(bridge.stateCache.memberExecution).toBe("read_only");

      // 下一次成功解析恢复 isolated，并重新进入 2s 缓存窗口。
      unreachable = false;
      await bridge.bridge.resolve(false);
      expect(bridge.stateCache.memberExecution).toBe("isolated");

      // 快照过期后 resolve 失败：不能沿用旧 isolated。
      now += 5_000;
      unreachable = true;
      await expect(bridge.bridge.resolve(false)).rejects.toThrow("host unreachable");
      expect(bridge.stateCache.memberExecution).toBe("read_only");

      // 成功解析后再次恢复。
      unreachable = false;
      await bridge.bridge.resolve(false);
      expect(bridge.stateCache.memberExecution).toBe("isolated");
    } finally {
      nowSpy.mockRestore();
    }
  });

  it("D 阶段组长命令桥：走 bridgeRunLeaderCommand、超时加 30s 余量并透传中止信号，错误码带前缀抛出", async () => {
    const calls: Array<{
      method: string;
      params: Record<string, unknown>;
      options: Record<string, unknown> | undefined;
    }> = [];
    let response: unknown = okResult({
      status: "exited",
      exitCode: 0,
      stdout: "ok",
      stderr: "",
      processTreeExited: true,
      startedAt: 1000,
      finishedAt: 1010,
    });
    const requestClient = vi.fn(
      async (
        method: string,
        params: unknown,
        _result: unknown,
        options?: Record<string, unknown>,
      ) => {
        calls.push({ method, params: params as Record<string, unknown>, options });
        return response;
      },
    );
    const bridge = createAppCoordinationBridge({
      requestClient: requestClient as never,
      sessionId: "sess-root",
      workspacePath: "/tmp/ws",
    });
    const controller = new AbortController();
    const result = await bridge.bridge.runLeaderCommand(
      { argv: ["bash", "-c", "pwd"], cwd: ".", timeoutMs: 2_000 },
      { signal: controller.signal },
    );
    expect(result.stdout).toBe("ok");
    expect(calls[0]?.method).toBe(coordinationProtocol.bridgeRunLeaderCommand.method);
    expect(calls[0]?.params).toMatchObject({
      callerSessionId: "sess-root",
      input: { argv: ["bash", "-c", "pwd"], cwd: ".", timeoutMs: 2_000 },
    });
    expect(String(calls[0]?.params.callId)).toMatch(/^bridge:/);
    expect(calls[0]?.options).toMatchObject({
      timeoutMs: 32_000,
      signal: controller.signal,
    });

    response = { ok: false, error: { code: "conflict", message: "设备资源池忙碌" } };
    await expect(
      bridge.bridge.runLeaderCommand({
        argv: ["bash", "-c", "pwd"],
        cwd: ".",
        timeoutMs: 2_000,
      }),
    ).rejects.toThrow("conflict: 设备资源池忙碌");
  });
});
