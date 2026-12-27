import { afterEach, describe, expect, it, vi } from "vitest";
import { coordinationProtocol } from "@zcode/shared";
import { createCoordinationReverseRpc } from "../src/session-coordination/reverseRpc.js";
import {
  createCoordinationFixture,
  FIXTURE_GROUP_ID,
  FIXTURE_LEADER,
  FIXTURE_NOW,
  FIXTURE_WORKSPACE,
  type CoordinationTestFixture,
} from "./coordination-test-support.js";

let fixture: CoordinationTestFixture | undefined;

const TOOL_ACTIONS = [
  "getOverview",
  "readInbox",
  "readMember",
  "ackRequest",
  "sendMember",
  "retryMember",
  "updateMember",
  "escalateHuman",
  "requestWorkOrder",
  "getWorkOrder",
] as const;

const VALID_INPUTS: Record<(typeof TOOL_ACTIONS)[number], Record<string, unknown>> = {
  getOverview: {},
  readInbox: {},
  readMember: { sessionId: "sess-member" },
  ackRequest: {
    rationale: "处理错误",
    items: [{ requestId: "r1", outcome: "resolved", note: "已处理" }],
  },
  sendMember: {
    rationale: "派回原会话",
    sessionId: "sess-member",
    content: "请修复",
    delivery: "queue",
  },
  retryMember: { rationale: "自查现场", sessionId: "sess-member" },
  updateMember: { rationale: "调整通知", sessionId: "sess-member", notifyOnComplete: false },
  escalateHuman: {
    rationale: "需要人拍板",
    title: "卡权限",
    summary: "等待批准",
    recommendation: "请批准",
  },
  requestWorkOrder: {
    rationale: "执行自检",
    kind: "command",
    title: "自检",
    argv: ["echo", "ok"],
  },
  getWorkOrder: {},
};

const VALID_RESULTS: Record<(typeof TOOL_ACTIONS)[number], Record<string, unknown>> = {
  getOverview: {
    group: {
      groupId: FIXTURE_GROUP_ID,
      title: "协调组",
      leaderSessionId: FIXTURE_LEADER,
      enabled: true,
      workspacePath: FIXTURE_WORKSPACE,
      charterSummary: "",
      authorizationSummary: "",
    },
    recipes: [],
    members: [],
    unreadInboxCount: 0,
    openRequestCount: 0,
    deferredRequestCount: 0,
    openHumanRequestCount: 0,
    resourceLocks: {},
    recentWorkOrders: [],
  },
  readInbox: { cards: [] },
  readMember: {
    member: {
      sessionId: "sess-member",
      enabled: true,
      notifyOnComplete: true,
      activeWorkOrderCount: 0,
    },
    activeWorkOrders: [],
    probeSkipped: false,
    logPointers: [],
  },
  ackRequest: { results: [], escalations: 0 },
  sendMember: { status: "sent", commandId: "coord-send-test" },
  retryMember: { status: "sent", commandId: "coord-send-retry" },
  updateMember: { sessionId: "sess-member", enabled: true, notifyOnComplete: false },
  escalateHuman: { requestId: "r-human", merged: false },
  requestWorkOrder: {
    workOrderId: "wo-test",
    status: "queued",
    kind: "command",
    steps: [{ index: 0, label: "自检", status: "pending" }],
  },
  getWorkOrder: { workOrders: [] },
};

function setup(coordinationEnabled: boolean) {
  fixture = createCoordinationFixture();
  const responses: Array<{ id: unknown; result: unknown }> = [];
  const errors: Array<{ id: unknown; error: unknown }> = [];
  const client = {
    respond: vi.fn(async (id: unknown, result: unknown) => {
      responses.push({ id, result });
    }),
    respondError: vi.fn(async (id: unknown, error: unknown) => {
      errors.push({ id, error });
    }),
  };
  const toolService = Object.fromEntries(
    TOOL_ACTIONS.map((action) => [action, vi.fn(async () => VALID_RESULTS[action])]),
  );
  const bridgeHandlers = {
    resolve: vi.fn(async () => ({ enabled: coordinationEnabled, isLeader: coordinationEnabled })),
    drainInbox: vi.fn(async () => ({ groupId: FIXTURE_GROUP_ID, cards: [], remainingUnread: 0 })),
    restoreInbox: vi.fn(async () => ({ restored: 0 })),
  };
  const rpc = createCoordinationReverseRpc({
    client,
    service: () => ({
      repo: fixture!.repo,
      toolService: toolService as never,
      bridgeHandlers,
      coordinationEnabled: () => coordinationEnabled,
    }),
    bind: async () => ({
      workspacePath: FIXTURE_WORKSPACE,
      assertCurrent: () => undefined,
    }),
    onResponseError: () => undefined,
  });
  return { rpc, responses, errors, client, toolService, bridgeHandlers };
}

afterEach(() => {
  fixture?.close();
  fixture = undefined;
});

function request(action: keyof typeof coordinationProtocol, input: unknown = {}) {
  return {
    id: `req-${action}`,
    method: coordinationProtocol[action].method,
    params: {
      callerSessionId: FIXTURE_LEADER,
      callId: `call-${action}`,
      input,
    },
  } as never;
}

async function settle() {
  await new Promise((resolve) => setTimeout(resolve, 20));
}

describe("协调反向 RPC：13 条入口与组长鉴权", () => {
  it("总开关关闭时工具入口返回 disabled，桥入口仍可查询身份", async () => {
    const ctx = setup(false);
    await fixture!.repo.createGroup({
      groupId: FIXTURE_GROUP_ID,
      title: "协调组",
      workspaceKey: "ws-key",
      workspacePath: FIXTURE_WORKSPACE,
      leaderSessionId: FIXTURE_LEADER,
      now: FIXTURE_NOW,
    });
    expect(ctx.rpc.handle(request("getOverview"))).toBe(true);
    await settle();
    expect(ctx.responses[0]?.result).toMatchObject({ ok: false, error: { code: "disabled" } });

    expect(ctx.rpc.handle(request("bridgeResolve"))).toBe(true);
    await settle();
    expect(ctx.responses[1]?.result).toMatchObject({ ok: true, result: { isLeader: false } });
  });

  it("非组长调工具入口返回 forbidden；组长启用后 10 个工具 action 与 3 个桥 action 全覆盖", async () => {
    const ctx = setup(true);
    await fixture!.repo.createGroup({
      groupId: FIXTURE_GROUP_ID,
      title: "协调组",
      workspaceKey: "ws-key",
      workspacePath: FIXTURE_WORKSPACE,
      leaderSessionId: FIXTURE_LEADER,
      now: FIXTURE_NOW,
    });

    const forbiddenRequest = request("readInbox");
    (forbiddenRequest as { params: { callerSessionId: string } }).params.callerSessionId =
      "sess-not-leader";
    expect(ctx.rpc.handle(forbiddenRequest)).toBe(true);
    await settle();
    expect(ctx.responses[0]?.result).toMatchObject({ ok: false, error: { code: "forbidden" } });

    for (const action of TOOL_ACTIONS) {
      expect(ctx.rpc.handle(request(action, VALID_INPUTS[action]))).toBe(true);
    }
    expect(ctx.rpc.handle(request("bridgeResolve"))).toBe(true);
    expect(ctx.rpc.handle(request("bridgeInboxDrain", { limit: 5 }))).toBe(true);
    expect(
      ctx.rpc.handle(request("bridgeInboxRestore", { groupId: FIXTURE_GROUP_ID, inboxIds: [] })),
    ).toBe(true);
    await settle();
    expect(ctx.responses).toHaveLength(1 + TOOL_ACTIONS.length + 3);
    expect(ctx.responses.slice(1).filter((r) => !(r.result as { ok?: boolean }).ok)).toEqual([]);
    expect(ctx.errors).toHaveLength(0);
  });

  it("非法参数返回 JSON-RPC -32602；未知方法不被认领", () => {
    const ctx = setup(true);
    const bad = request("readInbox", { limit: 999 });
    expect(ctx.rpc.handle(bad)).toBe(true);
    expect(ctx.client.respondError).toHaveBeenCalledWith("req-readInbox", {
      code: -32602,
      message: "Invalid coordination parameters",
    });
    expect(
      ctx.rpc.handle({ id: "other", method: "sessionControl/getOverview", params: {} } as never),
    ).toBe(false);
  });
});
