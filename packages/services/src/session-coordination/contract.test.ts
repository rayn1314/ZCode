import { describe, expect, it } from "vitest";
import { coordinationProtocol } from "@zcode/shared";
import {
  closeHumanRequestInputSchema,
  coordinationUpsertRecipeInputSchema,
  createGroupInputSchema,
  listInboxInputSchema,
  upsertMemberInputSchema,
  validateCoordinationRecipeParams,
} from "./contract.js";

const PROTOCOL_METHODS = {
  getOverview: "sessionCoord/getOverview",
  readInbox: "sessionCoord/readInbox",
  readMember: "sessionCoord/readMember",
  ackRequest: "sessionCoord/ackRequest",
  sendMember: "sessionCoord/sendMember",
  retryMember: "sessionCoord/retryMember",
  updateMember: "sessionCoord/updateMember",
  escalateHuman: "sessionCoord/escalateHuman",
  createMember: "sessionCoord/createMember",
  delegate: "sessionCoord/delegate",
  stopMember: "sessionCoord/stopMember",
  requestWorkOrder: "sessionCoord/requestWorkOrder",
  getWorkOrder: "sessionCoord/getWorkOrder",
  getIntegration: "sessionCoord/getIntegration",
  resolveIntegrationConflict: "sessionCoord/resolveIntegrationConflict",
  bridgeResolve: "sessionCoord/bridgeResolve",
  bridgeInboxDrain: "sessionCoord/bridgeInboxDrain",
  bridgeInboxRestore: "sessionCoord/bridgeInboxRestore",
  bridgeDelegationCheck: "sessionCoord/bridgeDelegationCheck",
  bridgeRunLeaderCommand: "sessionCoord/bridgeRunLeaderCommand",
} as const;

function validRecipeInput() {
  return {
    recipeId: "ls-gate-closure",
    kind: "gate_batch" as const,
    workspaceKey: "ws-key",
    displayName: "洛笙 closure",
    argvTemplate: ["bash", "scripts/dev/lane.sh", "--", "node", "scripts/gates/run.mjs"],
    cwdTemplate: "{repoRoot}",
  };
}

describe("session-coordination 反向协议契约", () => {
  it("20 条入口固定为 15 个工具 action + 5 个桥 action，method 名一一对应", () => {
    expect(Object.keys(coordinationProtocol).sort()).toEqual(Object.keys(PROTOCOL_METHODS).sort());
    for (const [action, methodName] of Object.entries(PROTOCOL_METHODS)) {
      expect(coordinationProtocol[action as keyof typeof coordinationProtocol].method).toBe(
        methodName,
      );
    }
  });

  it("所有入口的 params/result 信封均为 strictObject，result 按 ok 判别", () => {
    for (const entry of Object.values(coordinationProtocol)) {
      // 授信绑定字段由 CLI bootstrap 注入，模型参数永远不能自报。
      expect(entry.params.safeParse({}).success).toBe(false);
      // params 信封必须有 input 字段；getOverview 的 input 为空对象，可直接验证信封本身。
      expect(
        coordinationProtocol.getOverview.params.safeParse({
          callerSessionId: "sess-leader",
          callId: "call-1",
        }).success,
      ).toBe(false);
      expect(
        coordinationProtocol.getOverview.params.safeParse({
          callerSessionId: "sess-leader",
          callId: "call-1",
          input: {},
        }).success,
      ).toBe(true);
      expect(
        entry.params.safeParse({
          callerSessionId: "sess-leader",
          callId: "call-1",
          input: {},
          extra: true,
        }).success,
      ).toBe(false);

      expect(
        entry.result.safeParse({ ok: false, error: { code: "disabled", message: "关闭" } }).success,
      ).toBe(true);
      expect(entry.result.safeParse({ ok: "yes" }).success).toBe(false);
      expect(
        entry.result.safeParse({
          ok: false,
          error: { code: "disabled", message: "关闭" },
          extra: true,
        }).success,
      ).toBe(false);
    }
    expect(
      coordinationProtocol.escalateHuman.result.safeParse({
        ok: true,
        result: { requestId: "req-1", merged: false },
      }).success,
    ).toBe(true);
    expect(
      coordinationProtocol.escalateHuman.result.safeParse({
        ok: true,
        result: { requestId: "req-1", merged: false },
        extra: true,
      }).success,
    ).toBe(false);
  });

  it("模型工具输入拒绝额外字段与越界参数", () => {
    expect(
      coordinationProtocol.updateMember.params.safeParse({
        callerSessionId: "sess-leader",
        callId: "call-1",
        input: {
          rationale: "调整",
          sessionId: "sess-member",
          branchName: "feature/evil",
        },
      }).success,
    ).toBe(false);
    expect(
      coordinationProtocol.readInbox.params.safeParse({
        callerSessionId: "sess-leader",
        callId: "call-1",
        input: { limit: 999 },
      }).success,
    ).toBe(false);
  });
});

describe("session-coordination 人类管理 RPC 契约", () => {
  it("upsertMember 与 closeHumanRequest 保留关键字段并 strict 拒绝多余字段", () => {
    expect(
      upsertMemberInputSchema.parse({
        groupId: "g-1",
        sessionId: "sess-member",
        branchName: null,
        worktreePath: null,
        ownedPaths: null,
        rationale: "登记组员",
      }),
    ).toMatchObject({ groupId: "g-1", sessionId: "sess-member", branchName: null });
    expect(() =>
      upsertMemberInputSchema.parse({ groupId: "g-1", sessionId: "sess-member", phase: "running" }),
    ).toThrow();
    expect(() =>
      upsertMemberInputSchema.parse({
        groupId: "g-1",
        sessionId: "sess-member",
        rationale: "x".repeat(501),
      }),
    ).toThrow();

    expect(closeHumanRequestInputSchema.parse({ requestId: "req-1" })).toEqual({
      requestId: "req-1",
    });
    expect(() =>
      closeHumanRequestInputSchema.parse({ requestId: "req-1", groupId: "g-1" }),
    ).toThrow();
    expect(() => closeHumanRequestInputSchema.parse({ requestId: "" })).toThrow();
  });

  it("createGroup 与 listInbox 守住上限与严格字段", () => {
    expect(() =>
      createGroupInputSchema.parse({
        title: "组",
        workspaceKey: "ws",
        workspacePath: "/tmp/ws",
        unknownField: 1,
      }),
    ).toThrow();
    expect(() => listInboxInputSchema.parse({ groupId: "g-1", limit: 51 })).toThrow();
  });
});

describe("recipe 入参契约与参数校验器注册表", () => {
  it("minimal 入参补齐默认值，strict 拒绝多余字段与非法枚举/数组", () => {
    expect(coordinationUpsertRecipeInputSchema.parse(validRecipeInput())).toMatchObject({
      paramSchema: {},
      timeoutMs: 7_200_000,
      resultParser: "exit_code",
      enabled: true,
      createdBy: "human",
    });
    expect(() =>
      coordinationUpsertRecipeInputSchema.parse({ ...validRecipeInput(), argvTemplate: [] }),
    ).toThrow();
    expect(() =>
      coordinationUpsertRecipeInputSchema.parse({
        ...validRecipeInput(),
        argvTemplate: ["node", 1],
      }),
    ).toThrow();
    expect(() =>
      coordinationUpsertRecipeInputSchema.parse({ ...validRecipeInput(), kind: "unknown" }),
    ).toThrow();
    expect(() =>
      coordinationUpsertRecipeInputSchema.parse({ ...validRecipeInput(), resultParser: "custom" }),
    ).toThrow();
    expect(() =>
      coordinationUpsertRecipeInputSchema.parse({ ...validRecipeInput(), timeoutMs: 0 }),
    ).toThrow();
    expect(() =>
      coordinationUpsertRecipeInputSchema.parse({
        ...validRecipeInput(),
        createdByOverride: "bot",
      }),
    ).toThrow();
  });

  it("按预定义校验器名校验参数：合法通过、未知校验器/额外参数/不合法值拒绝", () => {
    const paramSchema = { baseCommitSha: "baseCommitSha", "artifactChecks?": "artifactChecks?" };
    expect(
      validateCoordinationRecipeParams(paramSchema, { baseCommitSha: "a".repeat(40) }),
    ).toEqual({ ok: true, params: { baseCommitSha: "a".repeat(40) } });
    expect(
      validateCoordinationRecipeParams(paramSchema, {
        baseCommitSha: "a".repeat(40),
        artifactChecks: false,
      }).ok,
    ).toBe(true);
    expect(
      validateCoordinationRecipeParams(paramSchema, { baseCommitSha: "not-a-sha" }),
    ).toMatchObject({ ok: false, reason: "invalid_params" });
    expect(
      validateCoordinationRecipeParams(paramSchema, {
        baseCommitSha: "a".repeat(40),
        extra: 1,
      }),
    ).toMatchObject({ ok: false, reason: "invalid_params" });
    expect(
      validateCoordinationRecipeParams({ baseCommitSha: "eval" }, { baseCommitSha: "x" }),
    ).toMatchObject({ ok: false, reason: "invalid_param_schema" });
    expect(validateCoordinationRecipeParams([], {})).toMatchObject({
      ok: false,
      reason: "invalid_param_schema",
    });
  });
});
