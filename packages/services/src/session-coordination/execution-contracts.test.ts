import { describe, expect, it } from "vitest";
import {
  coordinationExecutionStatusSchema,
  coordinationProtocol,
  coordinationWorkOrderPublicSchema,
} from "@zcode/shared";

describe("C 阶段共享契约：工单、门禁与执行状态", () => {
  const parseWorkOrderRequest = (input: Record<string, unknown>) =>
    coordinationProtocol.requestWorkOrder.params.safeParse({
      callerSessionId: "sess-leader",
      callId: "call-1",
      input: { rationale: "需要跑一下检查", title: "类型检查", ...input },
    }).success;

  it("requestWorkOrder 按 kind 约束载荷：command 必填 argv、check 只认 checkId", () => {
    expect(parseWorkOrderRequest({ kind: "command", argv: ["pnpm", "typecheck"] })).toBe(true);
    expect(parseWorkOrderRequest({ kind: "command" })).toBe(false);
    expect(parseWorkOrderRequest({ kind: "command", argv: [], checkId: "typecheck" })).toBe(false);
    expect(parseWorkOrderRequest({ kind: "command", argv: ["pnpm"], checkId: "typecheck" })).toBe(
      false,
    );
    expect(parseWorkOrderRequest({ kind: "check", checkId: "typecheck" })).toBe(true);
    expect(parseWorkOrderRequest({ kind: "check" })).toBe(false);
    expect(parseWorkOrderRequest({ kind: "check", checkId: "typecheck", argv: ["pnpm"] })).toBe(
      false,
    );
    expect(parseWorkOrderRequest({ kind: "command", argv: ["pnpm"], cwd: "packages/shared" })).toBe(
      true,
    );
    expect(parseWorkOrderRequest({ kind: "command", argv: ["pnpm"], cwd: "../outside" })).toBe(
      false,
    );
    expect(parseWorkOrderRequest({ kind: "command", argv: ["pnpm"], cwd: "C:\\outside" })).toBe(
      false,
    );
    expect(parseWorkOrderRequest({ kind: "command", argv: ["pnpm"], cwd: "/abs" })).toBe(false);
    expect(parseWorkOrderRequest({ kind: "command", argv: ["bad\0arg"] })).toBe(false);
    expect(parseWorkOrderRequest({ kind: "command", argv: ["pnpm"], timeoutMs: 999 })).toBe(false);
    expect(parseWorkOrderRequest({ kind: "check", checkId: "../evil" })).toBe(false);
    expect(parseWorkOrderRequest({ kind: "command", argv: ["pnpm"], extraField: true })).toBe(
      false,
    );
  });

  it("getWorkOrder 支持空查询与按 workOrderId 查询", () => {
    const envelope = (input: Record<string, unknown>) =>
      coordinationProtocol.getWorkOrder.params.safeParse({
        callerSessionId: "sess-leader",
        callId: "call-1",
        input,
      }).success;
    expect(envelope({})).toBe(true);
    expect(envelope({ workOrderId: "wo-1" })).toBe(true);
    expect(envelope({ workOrderId: "" })).toBe(false);
    expect(envelope({ workOrderId: "wo-1", extra: 1 })).toBe(false);
  });

  it("bridgeResolve 支持 C 阶段 execution 与 memberExecution 可选字段", () => {
    const base = { enabled: true, isLeader: true, groupId: "g-1" };
    expect(
      coordinationProtocol.bridgeResolve.result.safeParse({
        ok: true,
        result: {
          ...base,
          execution: {
            available: true,
            isolationKind: "bwrap",
            leaderWorkspacePath: "/tmp/leader",
            checkConfigReady: true,
            workOrderAvailable: true,
          },
          memberExecution: "isolated",
        },
      }).success,
    ).toBe(true);
    expect(
      coordinationProtocol.bridgeResolve.result.safeParse({
        ok: true,
        result: { ...base, memberExecution: "writable" },
      }).success,
    ).toBe(false);
    expect(
      coordinationProtocol.bridgeResolve.result.safeParse({
        ok: true,
        result: { ...base, execution: { available: true, extra: 1 } },
      }).success,
    ).toBe(false);
  });

  it("工单公开投影与执行状态严格校验：缺字段、错枚举、多余字段均拒绝", () => {
    const step = {
      runId: "run-1",
      stepIndex: 0,
      label: "类型检查",
      status: "needs_review",
      exitCode: 78,
      resultCode: "exit_78_unknown",
      logPath: "/tmp/work-orders/wo-1/0.log",
      startedAt: 1,
      finishedAt: 2,
      summary: "退出码 78 无明确原因，不重试",
    };
    const workOrder = {
      workOrderId: "wo-1",
      groupId: "g-1",
      kind: "check",
      title: "类型检查",
      status: "needs_review",
      recipeId: "check:typecheck",
      requestedBySessionId: "sess-leader",
      resourcePool: "heavy",
      waitingReason: "exit_78_unknown",
      attemptCount: 1,
      resultCode: "exit_78_unknown",
      evidenceKind: "diagnostic",
      createdAt: 1,
      startedAt: 2,
      finishedAt: 3,
      steps: [step],
    };
    expect(coordinationWorkOrderPublicSchema.safeParse(workOrder).success).toBe(true);
    expect(
      coordinationWorkOrderPublicSchema.safeParse({ ...workOrder, evidenceKind: "verified" })
        .success,
    ).toBe(false);
    expect(
      coordinationWorkOrderPublicSchema.safeParse({
        ...workOrder,
        steps: [{ ...step, status: "passed" }],
      }).success,
    ).toBe(false);
    expect(
      coordinationWorkOrderPublicSchema.safeParse({ ...workOrder, unknownField: 1 }).success,
    ).toBe(false);
    expect(
      coordinationWorkOrderPublicSchema.safeParse({ ...workOrder, attemptCount: -1 }).success,
    ).toBe(false);

    const execution = {
      available: false,
      degradationReasons: ["isolation_unavailable", "check_config_missing"],
      leaderWorkspaceAvailable: false,
      checkConfig: {
        configured: false,
        valid: false,
        approved: false,
        pendingApproval: false,
      },
    };
    expect(coordinationExecutionStatusSchema.safeParse(execution).success).toBe(true);
    expect(
      coordinationExecutionStatusSchema.safeParse({
        ...execution,
        degradationReasons: ["unknown_reason"],
      }).success,
    ).toBe(false);
    expect(
      coordinationExecutionStatusSchema.safeParse({
        ...execution,
        checkConfig: { configured: false, valid: false, approved: false },
      }).success,
    ).toBe(false);
  });
});
