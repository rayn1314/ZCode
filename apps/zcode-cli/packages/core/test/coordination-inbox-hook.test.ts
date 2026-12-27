import assert from "node:assert/strict";
import test from "node:test";
import {
  HookEventName,
  type HookInput,
  type HookJSONOutput,
} from "@zcode/contracts";
import type {
  CoordBridgeInboxDrainOutput,
  CoordBridgeInboxRestoreOutput,
  CoordBridgeResolveOutput,
  CoordinationClientPort,
  CoordinationInboxCard,
} from "@zcode/shared";
import { createCoordinationLeaderInboxHooks } from "../src/hooks/session-coordination.js";
import { InMemoryHookRunner } from "../src/hooks/runner.js";

function makeInput(hookEventName: HookEventName, extra: Record<string, unknown> = {}): HookInput {
  return {
    hookEventName,
    cwd: "/tmp",
    mode: "build",
    prompt: "继续",
    sessionId: "sess_leader",
    timestamp: "2026-12-25T00:00:00.000Z",
    traceId: "trace_inbox",
    ...extra,
  } as HookInput;
}

function card(overrides: Partial<CoordinationInboxCard> = {}): CoordinationInboxCard {
  return {
    inboxId: "inbox_1",
    kind: "completion",
    severity: "info",
    title: "组员完成",
    body: "已修复并落盘",
    occurrenceCount: 1,
    status: "unread",
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  };
}

function makeInboxBridge(overrides: {
  resolve?: (forceRefresh?: boolean) => Promise<CoordBridgeResolveOutput>;
  drainInbox?: (limit?: number) => Promise<CoordBridgeInboxDrainOutput>;
  restoreInbox?: (groupId: string, inboxIds: string[]) => Promise<CoordBridgeInboxRestoreOutput>;
} = {}) {
  const resolveCalls: boolean[] = [];
  const drainCalls: (number | undefined)[] = [];
  const restoreCalls: { groupId: string; inboxIds: string[] }[] = [];
  const port: CoordinationClientPort = {
    control: {} as CoordinationClientPort["control"],
    context: () => {
      throw new Error("not used");
    },
    bridge: {
      leaderMemory: { kind: "leader", allowedRealRoots: [] },
      async resolve(forceRefresh = false) {
        resolveCalls.push(forceRefresh);
        return overrides.resolve
          ? overrides.resolve(forceRefresh)
          : { enabled: true, isLeader: true, groupId: "grp_1" };
      },
      async drainInbox(limit?: number) {
        drainCalls.push(limit);
        return overrides.drainInbox
          ? overrides.drainInbox(limit)
          : { groupId: "grp_1", cards: [], remainingUnread: 0 };
      },
      async restoreInbox(groupId: string, inboxIds: string[]) {
        restoreCalls.push({ groupId, inboxIds });
        return overrides.restoreInbox
          ? overrides.restoreInbox(groupId, inboxIds)
          : { restored: inboxIds.length };
      },
      async checkDelegation() {
        return { allowed: true };
      },
    },
    stateCache: { isLeader: true, allowedRoots: [], allowedRealRoots: [], updatedAt: 1 },
  };
  return { drainCalls, port, resolveCalls, restoreCalls };
}

function inboxRunner(port: CoordinationClientPort): InMemoryHookRunner {
  return new InMemoryHookRunner({ hooks: createCoordinationLeaderInboxHooks(port) });
}

async function withFakeNow<T>(
  start: number,
  fn: (advance: (ms: number) => void) => Promise<T>,
): Promise<T> {
  const realNow = Date.now;
  let now = start;
  Date.now = () => now;
  try {
    return await fn((ms) => {
      now += ms;
    });
  } finally {
    Date.now = realNow;
  }
}

test("C9-1 inbox 钩子注册项：事件白名单、timeoutMs 8000、failClosed/onError 省略", () => {
  const hooks = createCoordinationLeaderInboxHooks(makeInboxBridge().port);
  assert.deepEqual(
    hooks.map((hook) => hook.event),
    [HookEventName.UserPromptSubmit, HookEventName.PostToolUse, HookEventName.PostToolUseFailure],
  );
  for (const hook of hooks) {
    assert.equal(hook.source, "builtin.coordination.leaderInbox");
    assert.equal(hook.timeoutMs, 8_000);
    assert.equal(hook.failClosed, undefined);
    assert.equal(hook.onError, undefined);
    assert.equal(hook.descriptor && typeof hook.descriptor === "object" ? hook.descriptor.timeoutMs : undefined, 8_000);
    assert.equal(hook.descriptor && typeof hook.descriptor === "object" ? hook.descriptor.clientVisible : undefined, false);
  }
});

test("C9-2 UserPromptSubmit 强制刷新 drain 并产出 additionalContext，正常返回不回滚", async () => {
  const bridge = makeInboxBridge({
    drainInbox: async () => ({
      groupId: "grp_1",
      cards: [card(), card({ inboxId: "inbox_2", title: "权限卡住", severity: "warn" })],
      remainingUnread: 3,
    }),
  });
  const result = await inboxRunner(bridge.port).run(
    makeInput(HookEventName.UserPromptSubmit, { prompt: "继续协调" }),
  );
  assert.deepEqual(bridge.resolveCalls, [true]);
  assert.deepEqual(bridge.drainCalls, [20]);
  assert.equal(bridge.restoreCalls.length, 0);
  assert.equal(result.permissionBehavior, undefined);
  assert.equal(result.blockRequested, undefined);
  assert.equal(result.additionalContexts.length, 1);
  assert.match(result.additionalContexts[0]!, /<coordination-inbox>/);
  assert.match(result.additionalContexts[0]!, /组员完成/);
  assert.match(result.additionalContexts[0]!, /权限卡住/);
  assert.match(result.additionalContexts[0]!, /另有 3 张未读知会/);
});

test("C9-3 多事件挂载下 hookSpecificOutput.hookEventName 跟随 input，且不写死 UserPromptSubmit", async () => {
  const bridge = makeInboxBridge({
    drainInbox: async () => ({ groupId: "grp_1", cards: [card()], remainingUnread: 0 }),
  });
  const hooks = createCoordinationLeaderInboxHooks(bridge.port);
  const postToolHook = hooks.find((hook) => hook.event === HookEventName.PostToolUse);
  assert.ok(postToolHook);
  const raw = await postToolHook.callback(
    makeInput(HookEventName.PostToolUse, { toolCallId: "call_1", toolName: "CoordGetOverview", toolInput: {}, toolResponse: {}, toolResultPreview: "{}" }),
    { hookIndex: 0 },
  );
  assert.deepEqual(bridge.resolveCalls, [false]);
  assert.ok(raw);
  const specific = (raw as HookJSONOutput).hookSpecificOutput;
  assert.equal(specific?.hookEventName, HookEventName.PostToolUse);
  assert.match(specific?.additionalContext ?? "", /<coordination-inbox>/);
  // 经真 runner 不会因为事件名不一致而抛 "Hook returned wrong event name"。
  const result = await inboxRunner(bridge.port).run(
    makeInput(HookEventName.PostToolUseFailure, {
      toolCallId: "call_2",
      toolName: "CoordReadMember",
      toolInput: {},
      error: { message: "boom", type: "Error" },
    }),
  );
  assert.equal(result.additionalContexts.length, 1);
});

test("C9-4 drain 后构造/回调抛异常时 restoreInbox 回滚且整体 fail-open", async () => {
  const brokenCard = card({ inboxId: "inbox_bad" });
  Object.defineProperty(brokenCard, "title", {
    get() {
      throw new Error("formatCoordinationInbox boom");
    },
  });
  const bridge = makeInboxBridge({
    drainInbox: async () => ({
      groupId: "grp_1",
      cards: [card({ inboxId: "inbox_1" }), brokenCard],
      remainingUnread: 2,
    }),
  });
  const result = await inboxRunner(bridge.port).run(
    makeInput(HookEventName.UserPromptSubmit, { prompt: "继续" }),
  );
  assert.deepEqual(bridge.restoreCalls, [
    { groupId: "grp_1", inboxIds: ["inbox_1", "inbox_bad"] },
  ]);
  assert.equal(result.additionalContexts.length, 0);
  assert.equal(result.permissionBehavior, undefined);
  assert.equal(result.blockRequested, undefined);
});

test("C9-5 resolve 或 drainInbox 失败时 fail-open 返回 undefined，不调 restoreInbox", async () => {
  const resolveFail = makeInboxBridge({
    resolve: async () => {
      throw new Error("bridgeResolve timeout");
    },
  });
  const resolveResult = await inboxRunner(resolveFail.port).run(
    makeInput(HookEventName.UserPromptSubmit, { prompt: "继续" }),
  );
  assert.equal(resolveResult.additionalContexts.length, 0);
  assert.equal(resolveFail.drainCalls.length, 0);
  assert.equal(resolveFail.restoreCalls.length, 0);

  const drainFail = makeInboxBridge({
    drainInbox: async () => {
      throw new Error("drain timeout");
    },
  });
  const drainResult = await inboxRunner(drainFail.port).run(
    makeInput(HookEventName.UserPromptSubmit, { prompt: "继续" }),
  );
  assert.equal(drainResult.additionalContexts.length, 0);
  assert.equal(drainFail.restoreCalls.length, 0);
});

test("C9-6 非 leader / 协调未启用不调 drainInbox", async () => {
  for (const state of [
    { enabled: true, isLeader: false, groupId: "grp_1" },
    { enabled: false, isLeader: true, groupId: "grp_1" },
    { enabled: true, isLeader: true, groupId: undefined },
  ]) {
    const bridge = makeInboxBridge({ resolve: async () => state });
    const result = await inboxRunner(bridge.port).run(
      makeInput(HookEventName.UserPromptSubmit, { prompt: "继续" }),
    );
    assert.equal(result.additionalContexts.length, 0);
    assert.equal(bridge.drainCalls.length, 0, JSON.stringify(state));
  }
});

test("C9-7 15s 节流：同回合 PostToolUse 限频，UserPromptSubmit 强制绕过", async () => {
  const bridge = makeInboxBridge({
    drainInbox: async () => ({ groupId: "grp_1", cards: [card()], remainingUnread: 0 }),
  });
  const runner = inboxRunner(bridge.port);
  await withFakeNow(1_000_000, async (advance) => {
    const postInput = makeInput(HookEventName.PostToolUse, {
      toolCallId: "call_1",
      toolName: "CoordGetOverview",
      toolInput: {},
      toolResponse: {},
      toolResultPreview: "{}",
    });
    assert.equal((await runner.run(postInput)).additionalContexts.length, 1);
    assert.equal(bridge.drainCalls.length, 1);
    // 同回合立刻再次 PostToolUse → 命中 15s 节流。
    assert.equal((await runner.run(postInput)).additionalContexts.length, 0);
    assert.equal(bridge.drainCalls.length, 1);
    // UserPromptSubmit 是 force，绕过节流。
    assert.equal(
      (await runner.run(makeInput(HookEventName.UserPromptSubmit, { prompt: "继续" })))
        .additionalContexts.length,
      1,
    );
    assert.equal(bridge.drainCalls.length, 2);
    // 不足 15s 的 PostToolUse 仍被节流；超过 15s 后放行。
    assert.equal((await runner.run(postInput)).additionalContexts.length, 0);
    advance(15_000);
    assert.equal((await runner.run(postInput)).additionalContexts.length, 1);
    assert.equal(bridge.drainCalls.length, 3);
  });
});

test("C9-8 advisory 模式：注入一次中文模式提示，不重复堆叠，退出后再进入可重新提示", async () => {
  let advisory = true;
  const bridge = makeInboxBridge({
    resolve: async () => ({
      enabled: true,
      isLeader: true,
      groupId: "grp_1",
      advisoryOnly: advisory,
    }),
  });
  const runner = inboxRunner(bridge.port);
  const first = await runner.run(makeInput(HookEventName.UserPromptSubmit, { prompt: "继续" }));
  assert.equal(first.additionalContexts.length, 1);
  assert.match(first.additionalContexts[0]!, /仅提供建议/);
  assert.match(first.additionalContexts[0]!, /不能向成员派发/);
  assert.match(first.additionalContexts[0]!, /CoordAckRequest/);
  assert.match(first.additionalContexts[0]!, /CoordEscalateHuman/);

  // 同一组再次自然活动：不重复注入模式提示（无新卡时不产出上下文）。
  const second = await runner.run(makeInput(HookEventName.UserPromptSubmit, { prompt: "继续" }));
  assert.equal(second.additionalContexts.length, 0);

  // 切回 delegated 后再进入 advisory：模式提示重新注入。
  advisory = false;
  await runner.run(makeInput(HookEventName.UserPromptSubmit, { prompt: "继续" }));
  advisory = true;
  const again = await runner.run(makeInput(HookEventName.UserPromptSubmit, { prompt: "继续" }));
  assert.equal(again.additionalContexts.length, 1);
  assert.match(again.additionalContexts[0]!, /仅提供建议/);
});

test("C9-9 advisory 模式与知会卡同轮合并：首次同时带模式提示与知会，后续只带知会", async () => {
  let cardSeq = 0;
  const bridge = makeInboxBridge({
    resolve: async () => ({ enabled: true, isLeader: true, groupId: "grp_1", advisoryOnly: true }),
    drainInbox: async () => {
      cardSeq += 1;
      return {
        groupId: "grp_1",
        cards: [card({ inboxId: `inbox_${cardSeq}`, title: `组员完成 ${cardSeq}` })],
        remainingUnread: 0,
      };
    },
  });
  const runner = inboxRunner(bridge.port);
  const first = await runner.run(makeInput(HookEventName.UserPromptSubmit, { prompt: "继续" }));
  assert.equal(first.additionalContexts.length, 1);
  assert.match(first.additionalContexts[0]!, /仅提供建议/);
  assert.match(first.additionalContexts[0]!, /<coordination-inbox>/);
  assert.match(first.additionalContexts[0]!, /组员完成 1/);

  const second = await runner.run(makeInput(HookEventName.UserPromptSubmit, { prompt: "继续" }));
  assert.equal(second.additionalContexts.length, 1);
  assert.doesNotMatch(second.additionalContexts[0]!, /仅提供建议/);
  assert.match(second.additionalContexts[0]!, /组员完成 2/);
});

test("C9-10 非 leader / 未启用 / 无 groupId 即使 advisoryOnly=true 也不注入提示、不 drain", async () => {
  for (const state of [
    { enabled: true, isLeader: false, groupId: "grp_1", advisoryOnly: true },
    { enabled: false, isLeader: true, groupId: "grp_1", advisoryOnly: true },
    { enabled: true, isLeader: true, groupId: undefined, advisoryOnly: true },
  ]) {
    const bridge = makeInboxBridge({ resolve: async () => state });
    const result = await inboxRunner(bridge.port).run(
      makeInput(HookEventName.UserPromptSubmit, { prompt: "继续" }),
    );
    assert.equal(result.additionalContexts.length, 0, JSON.stringify(state));
    assert.equal(bridge.drainCalls.length, 0, JSON.stringify(state));
  }
});
