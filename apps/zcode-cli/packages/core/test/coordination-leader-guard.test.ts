import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, symlinkSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { HookEventName, type HookInput } from "@zcode/contracts";
import type { CoordinationClientPort, LeaderMemory, LeaderStateCache } from "@zcode/shared";
import {
  createCoordinationLeaderGuardHooks,
  formatCoordinationInbox,
} from "../src/hooks/session-coordination.js";
import { InMemoryHookRunner } from "../src/hooks/runner.js";
import { evaluateLeaderToolPolicy } from "../src/tool/coordination/leader-policy.js";

function makeInput(
  hookEventName: HookEventName,
  extra: Record<string, unknown> = {},
): HookInput {
  return {
    hookEventName,
    cwd: "/tmp",
    mode: "build",
    sessionId: "sess_leader",
    timestamp: "2026-12-25T00:00:00.000Z",
    traceId: "trace_1",
    ...extra,
  } as HookInput;
}

function createBridgeStub(input: {
  kind: LeaderMemory["kind"];
  allowedRealRoots?: string[];
  resolve?: () => Promise<unknown>;
}): CoordinationClientPort {
  const leaderMemory: LeaderMemory = {
    kind: input.kind,
    allowedRealRoots: input.allowedRealRoots ?? [],
  };
  const stateCache: LeaderStateCache = {
    isLeader: input.kind === "leader",
    allowedRoots: input.allowedRealRoots ?? [],
    allowedRealRoots: input.allowedRealRoots ?? [],
    updatedAt: 1,
  };
  return {
    control: {} as CoordinationClientPort["control"],
    context: () => {
      throw new Error("not used");
    },
    stateCache,
    leaderMemory,
    bridge: {
      leaderMemory,
      resolve: input.resolve ?? (async () => ({ enabled: true, isLeader: input.kind === "leader" })),
      drainInbox: async () => ({ groupId: "", cards: [], remainingUnread: 0 }),
      restoreInbox: async () => 0,
    },
  };
}

test("组长护栏策略：Coord* 放行，Bash/非白名单/越界路径/敏感文件一律拒", () => {
  const root = mkdtempSync(join(tmpdir(), "zcode-coord-guard-"));
  try {
    const workspace = join(root, "workspace");
    const outside = join(root, "outside");
    mkdirSync(workspace);
    mkdirSync(outside);
    const secret = join(workspace, ".env");
    writeFileSync(secret, "TOKEN=1");
    writeFileSync(join(workspace, "ok.txt"), "hi");
    const link = join(workspace, "escape-link");
    symlinkSync(outside, link);

    const roots = [workspace];
    assert.equal(evaluateLeaderToolPolicy("CoordSendMember", {}, roots, workspace).decision, "allow");
    assert.equal(evaluateLeaderToolPolicy("Bash", { command: "git status" }, roots, workspace).decision, "deny");
    assert.equal(evaluateLeaderToolPolicy("Edit", { file_path: join(workspace, "ok.txt") }, roots, workspace).decision, "deny");
    assert.equal(
      evaluateLeaderToolPolicy("Read", { file_path: join(workspace, "ok.txt") }, roots, workspace).decision,
      "allow",
    );
    assert.equal(
      evaluateLeaderToolPolicy("Read", { file_path: join(outside, "ok.txt") }, roots, workspace).decision,
      "deny",
    );
    assert.equal(
      evaluateLeaderToolPolicy("Read", { file_path: join(link, "ok.txt") }, roots, workspace).decision,
      "deny",
    );
    assert.equal(evaluateLeaderToolPolicy("Read", { file_path: secret }, roots, workspace).decision, "deny");
    assert.equal(evaluateLeaderToolPolicy("Grep", {}, roots, workspace).decision, "allow");
    assert.equal(
      evaluateLeaderToolPolicy("Glob", { path: 123 }, roots, workspace).decision,
      "deny",
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("PreToolUse 护栏三态：nonLeader 放行，leader 拒 Bash，unknown fail-closed 拒", async () => {
  const root = mkdtempSync(join(tmpdir(), "zcode-coord-guard3-"));
  try {
    const bashInput = makeInput(HookEventName.PreToolUse, {
      toolName: "Bash",
      toolInput: { command: "git status" },
      cwd: root,
    });
    const allowInput = makeInput(HookEventName.PreToolUse, {
      toolName: "CoordReadInbox",
      toolInput: {},
      cwd: root,
    });

    const nonLeader = new InMemoryHookRunner({
      hooks: createCoordinationLeaderGuardHooks(createBridgeStub({ kind: "nonLeader" })),
    });
    assert.equal((await nonLeader.run(bashInput)).permissionBehavior, undefined);

    const leader = new InMemoryHookRunner({
      hooks: createCoordinationLeaderGuardHooks(
        createBridgeStub({ kind: "leader", allowedRealRoots: [root] }),
      ),
    });
    assert.equal((await leader.run(bashInput)).permissionBehavior, "deny");
    assert.equal((await leader.run(allowInput)).permissionBehavior, undefined);

    const unknown = new InMemoryHookRunner({
      hooks: createCoordinationLeaderGuardHooks(
        createBridgeStub({
          kind: "unknown",
          resolve: async () => {
            throw new Error("host unreachable");
          },
        }),
      ),
    });
    assert.equal((await unknown.run(allowInput)).permissionBehavior, "deny");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("formatCoordinationInbox 输出结构化知会并提示剩余未读", () => {
  const text = formatCoordinationInbox(
    [{ title: "组员完成", severity: "info", body: "done", occurrenceCount: 1, sessionId: "sess-m" }],
    3,
  );
  assert.match(text, /<coordination-inbox>/);
  assert.match(text, /组员完成/);
  assert.match(text, /CoordReadInbox/);
});
