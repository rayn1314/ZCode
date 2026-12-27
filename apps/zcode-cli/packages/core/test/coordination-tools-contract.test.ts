import assert from "node:assert/strict";
import test from "node:test";
import { z } from "zod";
import { createSessionId, createTraceId, createTurnId } from "@zcode/contracts";
import type { CoordinationClientPort, CoordinationTrustedContext } from "@zcode/shared";
import {
  COORD_ADVISORY_FORBIDDEN_TOOL_NAMES,
  COORD_TOOL_NAMES,
  CoordinationToolError,
  coordinationTools,
  requireCoordination,
} from "../src/tool/coordination/index.js";
import type { ToolEntry, ToolExecutionContext } from "../src/tool/types.js";

const ACTION_BY_TOOL: Record<string, string> = {
  CoordGetOverview: "getOverview",
  CoordReadInbox: "readInbox",
  CoordReadMember: "readMember",
  CoordAckRequest: "ackRequest",
  CoordSendMember: "sendMember",
  CoordRetryMember: "retryMember",
  CoordUpdateMember: "updateMember",
  CoordEscalateHuman: "escalateHuman",
  CoordCreateMember: "createMember",
  CoordDelegate: "delegate",
  CoordStopMember: "stopMember",
  CoordRequestWorkOrder: "requestWorkOrder",
  CoordGetWorkOrder: "getWorkOrder",
  CoordGetIntegration: "getIntegration",
  CoordResolveIntegrationConflict: "resolveIntegrationConflict",
};

const READ_TOOLS = new Set([
  "CoordGetOverview",
  "CoordReadInbox",
  "CoordReadMember",
  "CoordGetWorkOrder",
  "CoordGetIntegration",
]);

const MINIMAL_VALID_INPUT: Record<string, Record<string, unknown>> = {
  CoordGetOverview: {},
  CoordReadInbox: {},
  CoordReadMember: { sessionId: "sess_member" },
  CoordAckRequest: {
    rationale: "看到处置请求，判断已闭环",
    items: [{ requestId: "req_1", outcome: "resolved", note: "已完成" }],
  },
  CoordSendMember: { rationale: "需要组员自查", sessionId: "sess_member", content: "请自查" },
  CoordRetryMember: { rationale: "需要安全恢复", sessionId: "sess_member" },
  CoordUpdateMember: { rationale: "调整显示标签", sessionId: "sess_member" },
  CoordEscalateHuman: {
    rationale: "需要人类拍板",
    title: "越权请求",
    summary: "需要放宽配额",
    recommendation: "请批准",
  },
  CoordCreateMember: { rationale: "目标需要独立调研", brief: "调研并发写入的落点与风险" },
  CoordDelegate: {
    rationale: "把调研结论交给评审",
    sessionId: "sess_member",
    task: "复核调研结论并列出遗漏",
  },
  CoordStopMember: { rationale: "任务已取消", sessionId: "sess_member" },
  CoordRequestWorkOrder: {
    rationale: "需要验证类型检查",
    kind: "command",
    title: "跑类型检查",
    argv: ["pnpm", "typecheck"],
  },
  CoordGetWorkOrder: {},
  CoordGetIntegration: {},
  CoordResolveIntegrationConflict: {
    rationale: "冲突已在副本内处理完",
    planId: "plan-1",
    resolution: "resolved",
  },
};

const OPTIONAL_FIELDS: Record<string, readonly string[]> = {
  CoordReadInbox: ["cursor", "limit"],
  CoordSendMember: ["delivery"],
  CoordRetryMember: ["instruction"],
  CoordUpdateMember: ["enabled", "batchLabel", "notifyOnComplete"],
  CoordEscalateHuman: ["urgent"],
  CoordCreateMember: ["title", "batchLabel", "modelSelection", "mode", "operationId"],
  CoordDelegate: ["kind", "dependsOn", "requirement", "batchLabel"],
  CoordStopMember: ["delegationId"],
  CoordRequestWorkOrder: ["argv", "cwd", "checkId", "timeoutMs", "idempotencyKey"],
  CoordGetWorkOrder: ["workOrderId"],
  CoordGetIntegration: ["planId"],
  CoordResolveIntegrationConflict: ["note"],
};

function jsonSchemaOf(entry: ToolEntry): Record<string, unknown> {
  return entry.inputSchema as Record<string, unknown>;
}

function runtimeInputSchemaOf(entry: ToolEntry): z.ZodType {
  assert.ok(entry.runtimeInputSchema && typeof entry.runtimeInputSchema === "object");
  return entry.runtimeInputSchema as z.ZodType;
}

const LEADER_SESSION_ID = createSessionId("leader");
const TURN_ID = createTurnId("turn_1");

function makeContext(overrides: Partial<ToolExecutionContext> = {}): ToolExecutionContext {
  return {
    sessionId: LEADER_SESSION_ID,
    traceId: createTraceId(),
    turnId: TURN_ID,
    toolCallId: "call_1",
    abortSignal: new AbortController().signal,
    workingDirectory: "/tmp",
    workspaceRoot: "/tmp",
    runtimeScope: "main",
    ...overrides,
  };
}

function makeCoordination(): CoordinationClientPort {
  const trusted: CoordinationTrustedContext = {
    callerId: "client",
    rootSession: { kind: "app", workspacePath: "/tmp", sessionId: LEADER_SESSION_ID },
    allowedScopes: [],
  };
  return {
    control: {} as CoordinationClientPort["control"],
    context: () => trusted,
    bridge: {
      leaderMemory: { kind: "leader", allowedRealRoots: [] },
      async resolve() {
        return { enabled: true, isLeader: true };
      },
      async drainInbox() {
        return { groupId: null, cards: [], remainingUnread: 0 };
      },
      async restoreInbox() {
        return { restored: 0 };
      },
      async checkDelegation() {
        return { allowed: true };
      },
    },
    stateCache: { isLeader: true, allowedRoots: [], allowedRealRoots: [], updatedAt: 1 },
  };
}

test("D 阶段 15 个 Coord* entry 契约：io:input 投影、严格 schema、权限与只读/写 flags", () => {
  assert.equal(coordinationTools.length, 15);
  assert.deepEqual([...COORD_TOOL_NAMES].sort(), Object.keys(ACTION_BY_TOOL).sort());
  // advisory 禁用集合：派发/改成员类写工具 + B 阶段建员/委派/停止 + C 阶段受控工单请求 + D 阶段冲突处理。
  assert.deepEqual([...COORD_ADVISORY_FORBIDDEN_TOOL_NAMES].sort(), [
    "CoordCreateMember",
    "CoordDelegate",
    "CoordRequestWorkOrder",
    "CoordResolveIntegrationConflict",
    "CoordRetryMember",
    "CoordSendMember",
    "CoordStopMember",
    "CoordUpdateMember",
  ]);
  for (const name of COORD_ADVISORY_FORBIDDEN_TOOL_NAMES) {
    assert.equal(COORD_TOOL_NAMES.has(name), true, `${name} 必须属于 Coord* 工具集合`);
  }

  for (const entry of coordinationTools) {
    const name = entry.metadata.name;
    const action = ACTION_BY_TOOL[name];
    assert.ok(action, `未知 Coord* 工具 ${name}`);
    const readOnly = READ_TOOLS.has(name);
    const expectedSideEffect = readOnly ? "none" : "system";
    const expectedRisk = readOnly ? "low" : "medium";

    // io:"input" 投影：与 z.toJSONSchema(runtimeInputSchema, { io: "input" }) 严格同源，
    // 带默认值的参数不得误入 required；strictObject 投影必须带 additionalProperties:false。
    assert.deepEqual(
      entry.inputSchema,
      z.toJSONSchema(runtimeInputSchemaOf(entry), { io: "input" }),
    );
    const schema = jsonSchemaOf(entry);
    assert.equal(schema.type, "object");
    assert.equal(schema.additionalProperties, false, `${name} 必须拒绝模型多传绑定字段`);
    const properties = schema.properties as Record<string, unknown>;
    assert.equal("callerSessionId" in properties, false);
    assert.equal("groupId" in properties, false);
    const required = (schema.required as string[] | undefined) ?? [];
    for (const optional of OPTIONAL_FIELDS[name] ?? []) {
      assert.equal(required.includes(optional), false, `${name}.${optional} 不应在 required`);
    }
    if (!readOnly) {
      assert.equal(required.includes("rationale"), true, `${name}.rationale 必填`);
    }

    // 模型参数 strictObject 拒绝多传受信绑定字段。
    const runtimeSchema = runtimeInputSchemaOf(entry);
    const valid = MINIMAL_VALID_INPUT[name];
    assert.equal(runtimeSchema.safeParse(valid).success, true, `${name} 基准入参应合法`);
    for (const forbiddenField of ["callerSessionId", "groupId"]) {
      assert.equal(
        runtimeSchema.safeParse({ ...valid, [forbiddenField]: "sess_foreign" }).success,
        false,
        `${name} 多传 ${forbiddenField} 必须被拒`,
      );
    }

    assert.equal(entry.metadata.shouldDefer, false);
    assert.equal(entry.metadata.needsApproval, false);
    assert.equal(entry.permission.needsApproval, false);
    assert.equal(entry.permission.permission, `session_coordination.${action}`);
    assert.equal(entry.permission.denyPriority, "beforeAsk");
    assert.equal(entry.permission.patternSources.includes("toolName"), true);

    assert.equal(entry.metadata.readOnly, readOnly);
    assert.equal(entry.metadata.concurrentSafe, readOnly);
    assert.equal(entry.metadata.sideEffectScope, expectedSideEffect);
    assert.equal(entry.metadata.riskLevel, expectedRisk);
    assert.equal(entry.permission.sideEffectScope, expectedSideEffect);
    assert.equal(entry.permission.riskLevel, expectedRisk);
  }

  // CoordUpdateMember 硬边界：只有 enabled / batchLabel / notifyOnComplete，
  // 决定合并目标与定责的 branchName / worktreePath / ownedPaths 只能由人类管理 RPC 写。
  const update = coordinationTools.find((entry) => entry.metadata.name === "CoordUpdateMember");
  assert.ok(update);
  const updateSchema = runtimeInputSchemaOf(update);
  const updateProperties = (jsonSchemaOf(update).properties ?? {}) as Record<string, unknown>;
  for (const forbiddenField of ["branchName", "worktreePath", "ownedPaths"]) {
    assert.equal(forbiddenField in updateProperties, false);
    assert.equal(
      updateSchema.safeParse({
        ...MINIMAL_VALID_INPUT.CoordUpdateMember,
        [forbiddenField]: "feature/x",
      }).success,
      false,
      `CoordUpdateMember 传 ${forbiddenField} 必须被拒`,
    );
  }

  // C 阶段：受控工单两个工具的 schema 与共享协议同源，command/check 的互斥约束必须生效。
  const requestWorkOrder = coordinationTools.find(
    (entry) => entry.metadata.name === "CoordRequestWorkOrder",
  );
  assert.ok(requestWorkOrder);
  const workOrderSchema = runtimeInputSchemaOf(requestWorkOrder);
  assert.equal(
    workOrderSchema.safeParse({
      rationale: "跑正式检查",
      kind: "check",
      title: "跑检查",
      checkId: "typecheck",
    }).success,
    true,
  );
  assert.equal(
    workOrderSchema.safeParse({
      rationale: "缺少 argv",
      kind: "command",
      title: "跑类型检查",
    }).success,
    false,
  );
  assert.equal(
    workOrderSchema.safeParse({
      rationale: "check 不接受 argv",
      kind: "check",
      title: "跑检查",
      checkId: "typecheck",
      argv: ["pnpm", "typecheck"],
    }).success,
    false,
  );
  assert.equal(
    workOrderSchema.safeParse({
      rationale: "cwd 越级",
      kind: "command",
      title: "跑类型检查",
      argv: ["pnpm", "typecheck"],
      cwd: "../outside",
    }).success,
    false,
  );
});

test("B8 requireCoordination：子代理或无协调桥上下文抛稳定 forbidden，根会话正常返回", () => {
  const coordination = makeCoordination();
  const assertForbidden = (context: ToolExecutionContext) => {
    assert.throws(
      () => requireCoordination(context),
      (error: unknown) => error instanceof CoordinationToolError && error.code === "forbidden",
    );
  };

  assertForbidden(makeContext());
  assertForbidden(makeContext({ coordination, runtimeScope: "subagent" }));
  assertForbidden(
    makeContext({
      coordination: {
        ...coordination,
        context: () => ({
          ...coordination.context(),
          rootSession: { kind: "app", workspacePath: "/tmp", sessionId: "sess_other" },
        }),
      },
    }),
  );

  const abortController = new AbortController();
  const traceId = createTraceId();
  const { control, trusted } = requireCoordination(
    makeContext({
      coordination,
      abortSignal: abortController.signal,
      traceId,
    }),
  );
  assert.equal(control, coordination.control);
  assert.equal(trusted.rootSession.sessionId, LEADER_SESSION_ID);
  assert.equal(trusted.toolCallId, "call_1");
  assert.equal(trusted.traceId, traceId);
  assert.equal(trusted.turnId, TURN_ID);
  assert.equal(trusted.signal, abortController.signal);
});
