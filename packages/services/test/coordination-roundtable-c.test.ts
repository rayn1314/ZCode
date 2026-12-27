import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  CoordinationExecutionIsolationPort,
  CoordinationIsolationRunInput,
  CoordinationIsolationRunResult,
  CoordinationIsolationProbe,
  CoordinationResourceAdmissionPort,
} from "@zcode/shared";
import { CoordinationDelegationEngine } from "../src/session-coordination/delegation-engine.js";
import { CoordinationDeliveryEngine } from "../src/session-coordination/delivery.js";
import { HumanEscalationNotifier } from "../src/session-coordination/escalation.js";
import {
  buildBwrapArgs,
  buildSandboxExecProfile,
  createPlatformIsolationPort,
  evaluateProcessGroupOwnership,
  finalizeExitedProcessTree,
} from "../src/session-coordination/execution-isolation.js";
import { WORK_ORDER_WAITING_REASONS } from "../src/session-coordination/execution-contracts.js";
import { createHumanCoordinationService } from "../src/session-coordination/human-service.js";
import {
  DEFAULT_COORDINATION_POLICY,
  resolveCoordinationPolicy,
  validateCoordinationPolicy,
} from "../src/session-coordination/policy.js";
import { createLocalResourceAdmissionPort } from "../src/session-coordination/resource-admission.js";
import { createSessionCoordinationRuntime } from "../src/session-coordination/runtime.js";
import {
  CoordinationToolService,
  createCoordinationBridgeHandlers,
} from "../src/session-coordination/tool-service.js";
import { CoordinationWorkOrderEngine } from "../src/session-coordination/work-order-engine.js";
import type { CoordinationGroupRow } from "../src/session-coordination/repo.js";
import {
  createCoordinationFixture,
  FIXTURE_GROUP_ID,
  FIXTURE_LEADER,
  FIXTURE_NOW,
  type CoordinationTestFixture,
} from "./coordination-test-support.js";

interface CHarness {
  fixture: CoordinationTestFixture;
  now: { value: number };
  tempDir: string;
  workspacePath: string;
  logRoot: string;
  probe: CoordinationIsolationProbe;
  runCalls: CoordinationIsolationRunInput[];
  isolation: CoordinationExecutionIsolationPort;
  admission: CoordinationResourceAdmissionPort;
  engine: CoordinationWorkOrderEngine;
  tool: CoordinationToolService;
  human: ReturnType<typeof createHumanCoordinationService>;
  bridge: ReturnType<typeof createCoordinationBridgeHandlers>;
  activeSessions: Set<string>;
  seedGroup(
    policy?: Record<string, unknown>,
    workspaceOverride?: string,
  ): Promise<CoordinationGroupRow>;
  freshGroup(): Promise<CoordinationGroupRow>;
  setRunHandler(
    handler: (input: CoordinationIsolationRunInput) => Promise<CoordinationIsolationRunResult>,
  ): void;
  writeCheckConfig(config: unknown | string): void;
  ctx(callId: string): Promise<{
    group: CoordinationGroupRow;
    callerSessionId: string;
    callId: string;
  }>;
  tick(): Promise<void>;
  dispose(): Promise<void>;
}

function initGitRepo(dir: string): void {
  mkdirSync(dir, { recursive: true });
  const run = (args: string[]) =>
    execFileSync("git", args, { cwd: dir, stdio: "pipe", windowsHide: true });
  run(["init", "-q"]);
  run(["config", "user.email", "roundtable-c@example.com"]);
  run(["config", "user.name", "Roundtable C"]);
  writeFileSync(path.join(dir, "README.md"), "roundtable c fixture\n", "utf8");
  run(["add", "."]);
  run(["commit", "-q", "-m", "init"]);
}

function createDeferred<T>(): {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (error: unknown) => void;
} {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function exitedResult(
  overrides: Partial<CoordinationIsolationRunResult> = {},
): CoordinationIsolationRunResult {
  return {
    status: "exited",
    exitCode: 0,
    signal: null,
    stdout: "ok",
    stderr: "",
    processTreeExited: true,
    startedAt: FIXTURE_NOW,
    finishedAt: FIXTURE_NOW,
    ...overrides,
  };
}

async function waitFor(check: () => Promise<boolean> | boolean, timeoutMs = 2_000): Promise<void> {
  const start = Date.now();
  for (;;) {
    if (await check()) return;
    if (Date.now() - start > timeoutMs) throw new Error("waitFor timeout");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

function createCHarness(): CHarness {
  const fixture = createCoordinationFixture();
  const now = { value: FIXTURE_NOW };
  const tempDir = mkdtempSync(path.join(os.tmpdir(), "zcode-coord-c-"));
  const workspacePath = path.join(tempDir, "project");
  initGitRepo(workspacePath);
  const leaderWorkspaceRoot = path.join(tempDir, "leader-workspaces");
  const logRoot = path.join(tempDir, "work-orders");
  const runCalls: CoordinationIsolationRunInput[] = [];
  const probe: CoordinationIsolationProbe = { available: true, kind: "bwrap" };
  let runHandler: (
    input: CoordinationIsolationRunInput,
  ) => Promise<CoordinationIsolationRunResult> = async () => exitedResult();
  const isolation: CoordinationExecutionIsolationPort = {
    probe: async () => probe,
    run: async (input) => {
      runCalls.push(input);
      return runHandler(input);
    },
  };
  const admission = createLocalResourceAdmissionPort({
    repo: fixture.repo,
    now: () => now.value,
  });
  const engine = new CoordinationWorkOrderEngine({
    repo: fixture.repo,
    coordinationEnabled: () => true,
    executionIsolation: isolation,
    leaderWorkspaceRoot,
    workOrderLogRoot: logRoot,
    probeCacheMs: 0,
    now: () => now.value,
  });

  const activeSessions = new Set<string>();
  const summaries = new Map<string, Record<string, unknown>>();
  const agent = {
    sendConversationCommandV4: vi.fn(async () => ({ status: "accepted" })),
  };
  const tasks = { resumeTask: vi.fn(async () => undefined) };
  const humanNotifier = new HumanEscalationNotifier({ repo: fixture.repo, now: () => now.value });
  const watcher = {
    watchWorkspace: vi.fn(),
    getSummary: (_target: unknown, sessionId: string) => summaries.get(sessionId),
    readSessionEvents: vi.fn(async () => []),
    dispose: vi.fn(),
  };
  const delivery = new CoordinationDeliveryEngine({
    repo: fixture.repo,
    agent: agent as never,
    tasks: tasks as never,
    human: humanNotifier,
    now: () => now.value,
    isSessionRunning: (_group, sessionId) => {
      const summary = summaries.get(sessionId);
      return summary ? summary.phase === "running" : undefined;
    },
  });
  const ownership = {
    taskIndexRepo: {
      listTaskMetas: vi.fn(async () => [...activeSessions].map((taskId) => ({ taskId }))),
    } as never,
    zcodeTaskService: { listDeletedTaskIds: vi.fn(async () => [] as string[]) } as never,
    findActiveOccupancy: (sessionId: string) => fixture.repo.findActiveOccupancy(sessionId),
  };
  const isSessionIndexed = async (_group: unknown, sessionId: string) =>
    activeSessions.has(sessionId);
  const delegationEngine = new CoordinationDelegationEngine({
    repo: fixture.repo,
    delivery,
    agent: agent as never,
    readSnapshot: async () => null,
    isSessionIndexed,
    isExecutionAvailable: (group) => engine.isExecutionAvailable(group),
    now: () => now.value,
  });
  const tool = new CoordinationToolService({
    repo: fixture.repo,
    delivery,
    human: humanNotifier,
    delegationEngine,
    workOrderEngine: engine,
    coordinationEnabled: () => true,
    now: () => now.value,
  });
  const human = createHumanCoordinationService({
    repo: fixture.repo,
    ownership: ownership as never,
    delivery,
    delegationEngine,
    workOrderEngine: engine,
    readSessionSnapshot: async () => null,
    isSessionIndexed,
    coordinationEnabled: () => true,
    runtimeAvailable: () => true,
    agent: agent as never,
    now: () => now.value,
  });
  const bridge = createCoordinationBridgeHandlers({
    repo: fixture.repo,
    coordinationEnabled: () => true,
    workOrderEngine: engine,
    now: () => now.value,
  });
  const runtime = createSessionCoordinationRuntime({
    repo: fixture.repo,
    watcher: watcher as never,
    delivery,
    human: humanNotifier,
    coordinationEnabled: () => true,
    autoTimers: false,
    now: () => now.value,
    ownerToken: "owner-c-1",
    workOrder: {
      engine,
      executionIsolation: isolation,
      resourceAdmission: admission,
      leaseTtlMs: 60_000,
      heartbeatIntervalMs: 60_000,
      tempRoot: tempDir,
    },
  });
  void runtime.renewOnce();

  return {
    fixture,
    now,
    tempDir,
    workspacePath,
    logRoot,
    probe,
    runCalls,
    isolation,
    admission,
    engine,
    tool,
    human,
    bridge,
    activeSessions,
    async seedGroup(policy, workspaceOverride) {
      await fixture.repo.createGroup({
        groupId: FIXTURE_GROUP_ID,
        title: "圆桌C",
        workspaceKey: "ws-c",
        workspacePath: workspaceOverride ?? workspacePath,
        leaderSessionId: FIXTURE_LEADER,
        goal: "完成隔离执行",
        ...(policy ? { policy } : {}),
        mode: "delegated",
        now: FIXTURE_NOW,
      });
      return (await fixture.repo.getGroup(FIXTURE_GROUP_ID))!;
    },
    async freshGroup() {
      return (await fixture.repo.getGroup(FIXTURE_GROUP_ID))!;
    },
    setRunHandler(handler) {
      runHandler = handler;
    },
    writeCheckConfig(config) {
      const dir = path.join(workspacePath, ".zcode");
      mkdirSync(dir, { recursive: true });
      writeFileSync(
        path.join(dir, "roundtable-checks.json"),
        typeof config === "string" ? config : JSON.stringify(config, null, 2),
        "utf8",
      );
    },
    async ctx(callId) {
      return { group: await this.freshGroup(), callerSessionId: FIXTURE_LEADER, callId };
    },
    async tick() {
      await runtime.renewOnce();
      await runtime.tickOnce();
    },
    async dispose() {
      await runtime.dispose();
      fixture.close();
      try {
        rmSync(tempDir, { recursive: true, force: true });
      } catch {
        // Windows 下 git 子进程偶发占用残留目录，不影响测试断言。
      }
    },
  };
}

let harness: CHarness | undefined;

afterEach(async () => {
  if (harness) await harness.dispose();
  harness = undefined;
});

const VALID_CHECK_CONFIG = {
  version: 1,
  checks: [
    {
      id: "typecheck",
      title: "类型检查",
      argv: ["node", "-e", "console.log('typecheck-ok')"],
      cwd: ".",
      timeoutMs: 60_000,
    },
  ],
};

function resourceLeaseCount(h: CHarness): number {
  const row = h.fixture.db.prepare(`SELECT COUNT(*) AS count FROM coord_resources`).get() as {
    count: number;
  };
  return Number(row.count);
}

describe("圆桌工作台 C 阶段（Host/services 侧）", () => {
  it("迁移 0015、策略收紧、隔离构建器与默认端口降级", async () => {
    harness = createCHarness();
    const h = harness;
    const workOrderColumns = new Set(
      (
        h.fixture.db.prepare(`PRAGMA table_info(coord_work_orders)`).all() as Array<
          Record<string, unknown>
        >
      ).map((row) => String(row.name)),
    );
    for (const column of [
      "requested_by_session_id",
      "resource_pool",
      "waiting_reason",
      "attempt_count",
      "log_root",
    ]) {
      expect(workOrderColumns.has(column)).toBe(true);
    }
    const runColumns = new Set(
      (
        h.fixture.db.prepare(`PRAGMA table_info(coord_work_order_runs)`).all() as Array<
          Record<string, unknown>
        >
      ).map((row) => String(row.name)),
    );
    for (const column of ["pool_slot", "fencing_token", "log_bytes", "result_code"]) {
      expect(runColumns.has(column)).toBe(true);
    }
    const tables = new Set(
      (
        h.fixture.db.prepare(`SELECT name FROM sqlite_master WHERE type='table'`).all() as Array<
          Record<string, unknown>
        >
      ).map((row) => String(row.name)),
    );
    expect(tables.has("coord_leader_workspaces")).toBe(true);
    expect(tables.has("coord_check_configs")).toBe(true);

    expect(DEFAULT_COORDINATION_POLICY.resourcePools).toEqual({ heavy: 1 });
    expect(DEFAULT_COORDINATION_POLICY.maxWorkOrderSteps).toBe(20);
    expect(DEFAULT_COORDINATION_POLICY.workOrderStepTimeoutMs).toBe(1_800_000);
    expect(() => validateCoordinationPolicy({ maxWorkOrderSteps: 21 })).toThrow();
    expect(() => validateCoordinationPolicy({ workOrderStepTimeoutMs: 7_200_001 })).toThrow();
    expect(() => validateCoordinationPolicy({ resourcePools: { heavy: 5 } })).toThrow();
    const resolved = resolveCoordinationPolicy(
      JSON.stringify({ resourcePools: { heavy: 2 }, workOrderStepTimeoutMs: 60_000 }),
    );
    expect(resolved.resourcePools.heavy).toBe(2);
    expect(resolved.workOrderStepTimeoutMs).toBe(60_000);
    expect(resolved.maxWorkOrderSteps).toBe(20);

    const bwrapArgs = buildBwrapArgs({
      argv: ["echo", "hi"],
      cwd: "/workspace/repo",
      allowedRoots: ["/workspace/repo", "/tmp"],
      denyNetwork: true,
      timeoutMs: 1_000,
    });
    expect(bwrapArgs).toEqual([
      "--ro-bind",
      "/",
      "/",
      "--bind",
      "/workspace/repo",
      "/workspace/repo",
      "--bind",
      "/tmp",
      "/tmp",
      "--unshare-net",
      "--unshare-pid",
      "--die-with-parent",
      "--chdir",
      "/workspace/repo",
      "--",
      "echo",
      "hi",
    ]);
    const profile = buildSandboxExecProfile({
      argv: ["echo"],
      cwd: "/workspace/repo",
      allowedRoots: ["/workspace/repo", "/tmp"],
      denyNetwork: true,
      timeoutMs: 1_000,
    });
    expect(profile).toContain("(deny network*)");
    expect(profile).toContain(`(allow file-write* (subpath "/workspace/repo"))`);
    expect(profile).toContain(`(allow file-write* (subpath "/tmp"))`);

    const winPort = createPlatformIsolationPort({ platform: "win32" });
    expect(await winPort.probe()).toEqual({
      available: false,
      reason: "no_platform_isolation",
    });
    const winRun = await winPort.run({
      argv: ["echo"],
      cwd: h.workspacePath,
      allowedRoots: [h.workspacePath],
      denyNetwork: true,
      timeoutMs: 1_000,
    });
    expect(winRun.status).toBe("spawn_failed");
    expect(winRun.processTreeExited).toBe(true);
  });

  it("检查配置严格校验、人类复核批准与配置变化后的拒绝/旧工单快照", async () => {
    harness = createCHarness();
    const h = harness;
    await h.seedGroup();
    const groupId = FIXTURE_GROUP_ID;

    let status = (await h.human.getCheckConfigStatus({ groupId })).status;
    expect(status).toMatchObject({
      configured: false,
      valid: false,
      approved: false,
      pendingApproval: false,
      checks: [],
    });
    await expect(
      h.tool.requestWorkOrder(await h.ctx("call-check-missing"), {
        rationale: "跑正式检查",
        kind: "check",
        title: "类型检查",
        checkId: "typecheck",
      }),
    ).rejects.toMatchObject({ code: "conflict", message: "缺少验收规则" });

    h.writeCheckConfig({ version: 1, checks: [{ id: "typecheck" }], extra: true });
    status = (await h.human.getCheckConfigStatus({ groupId })).status;
    expect(status).toMatchObject({
      configured: true,
      valid: false,
      approved: false,
      pendingApproval: false,
    });
    await expect(
      h.tool.requestWorkOrder(await h.ctx("call-check-invalid"), {
        rationale: "跑正式检查",
        kind: "check",
        title: "类型检查",
        checkId: "typecheck",
      }),
    ).rejects.toMatchObject({ code: "conflict", message: "检查配置无效" });

    h.writeCheckConfig(VALID_CHECK_CONFIG);
    status = (await h.human.getCheckConfigStatus({ groupId })).status;
    expect(status.configured).toBe(true);
    expect(status.valid).toBe(true);
    expect(status.approved).toBe(false);
    expect(status.pendingApproval).toBe(true);
    expect(status.checks).toEqual([{ id: "typecheck", title: "类型检查" }]);
    expect(status.currentVersion).toBeTruthy();
    await expect(
      h.tool.requestWorkOrder(await h.ctx("call-check-pending"), {
        rationale: "跑正式检查",
        kind: "check",
        title: "类型检查",
        checkId: "typecheck",
      }),
    ).rejects.toMatchObject({ code: "conflict", message: "门禁配置待复核" });

    await expect(
      h.human.approveCheckConfig({ groupId, version: "stale-version" }),
    ).rejects.toMatchObject({ code: "conflict" });
    const approved = await h.human.approveCheckConfig({
      groupId,
      version: status.currentVersion!,
      rationale: "复核通过",
    });
    expect(approved.status.approved).toBe(true);
    expect(approved.status.pendingApproval).toBe(false);
    expect(approved.status.approvedVersion).toBe(status.currentVersion);

    // check 工单不接受模型自带 argv。
    await expect(
      h.tool.requestWorkOrder(await h.ctx("call-check-argv"), {
        rationale: "绕过配置",
        kind: "check",
        title: "类型检查",
        checkId: "typecheck",
        argv: ["rm", "-rf", "."],
      }),
    ).rejects.toMatchObject({ code: expect.stringMatching(/conflict|invalid_input/) });

    const queued = await h.tool.requestWorkOrder(await h.ctx("call-check-1"), {
      rationale: "跑正式检查",
      kind: "check",
      title: "类型检查",
      checkId: "typecheck",
    });
    expect(queued.status).toBe("queued");
    expect(queued.kind).toBe("check");
    expect(queued.steps).toEqual([{ index: 0, label: "类型检查", status: "pending" }]);

    // 配置变更后旧批准失效，新检查被拒；已入队工单仍按旧已批准快照执行。
    h.writeCheckConfig({
      ...VALID_CHECK_CONFIG,
      checks: [
        {
          ...VALID_CHECK_CONFIG.checks[0],
          title: "类型检查 v2",
          argv: ["node", "-e", "console.log('typecheck-v2')"],
        },
      ],
    });
    status = (await h.human.getCheckConfigStatus({ groupId })).status;
    expect(status.approved).toBe(false);
    expect(status.pendingApproval).toBe(true);
    await expect(
      h.tool.requestWorkOrder(await h.ctx("call-check-2"), {
        rationale: "跑新检查",
        kind: "check",
        title: "类型检查",
        checkId: "typecheck",
      }),
    ).rejects.toMatchObject({ code: "conflict", message: "门禁配置待复核" });

    await h.tick();
    await waitFor(async () => {
      const list = (await h.tool.getWorkOrder(await h.ctx("get-check-1"), {})).workOrders;
      return list[0]?.status === "succeeded";
    });
    expect(h.runCalls).toHaveLength(1);
    expect(h.runCalls[0]!.argv).toEqual(VALID_CHECK_CONFIG.checks[0]!.argv);
    const done = (await h.tool.getWorkOrder(await h.ctx("get-check-1"), {})).workOrders[0]!;
    expect(done.kind).toBe("check");
    expect(done.status).toBe("succeeded");
    expect(done.evidenceKind).toBe("check_passed");
    expect(done.resultCode).toBeUndefined();

    await h.human.approveCheckConfig({ groupId, version: status.currentVersion! });
    const next = await h.tool.requestWorkOrder(await h.ctx("call-check-3"), {
      rationale: "跑新检查",
      kind: "check",
      title: "类型检查",
      checkId: "typecheck",
    });
    expect(next.status).toBe("queued");
    await h.tick();
    await waitFor(async () => {
      const list = (await h.tool.getWorkOrder(await h.ctx("get-check-3"), {})).workOrders;
      return list.find((item) => item.workOrderId === next.workOrderId)?.status === "succeeded";
    });
    expect(h.runCalls[h.runCalls.length - 1]!.argv).toEqual([
      "node",
      "-e",
      "console.log('typecheck-v2')",
    ]);
  });

  it("command 工单：受管副本、幂等重放、隔离执行、日志证据与失败分类", async () => {
    harness = createCHarness();
    const h = harness;
    await h.seedGroup();

    const leaderResolve = await h.bridge.resolve(FIXTURE_LEADER);
    expect(leaderResolve.execution).toMatchObject({
      available: true,
      isolationKind: "bwrap",
      workOrderAvailable: true,
      checkConfigReady: false,
    });
    const leaderWorkspacePath = leaderResolve.execution?.leaderWorkspacePath;
    expect(leaderWorkspacePath).toBeTruthy();
    expect(leaderWorkspacePath!.endsWith(path.join("repo"))).toBe(true);
    expect(existsSync(leaderWorkspacePath!)).toBe(true);
    const sourceHead = execFileSync("git", ["rev-parse", "HEAD"], {
      cwd: h.workspacePath,
      encoding: "utf8",
      windowsHide: true,
    }).trim();
    const cloneHead = execFileSync("git", ["rev-parse", "HEAD"], {
      cwd: leaderWorkspacePath!,
      encoding: "utf8",
      windowsHide: true,
    }).trim();
    expect(cloneHead).toBe(sourceHead);
    const secondResolve = await h.bridge.resolve(FIXTURE_LEADER);
    expect(secondResolve.execution?.leaderWorkspacePath).toBe(leaderWorkspacePath);

    const requested = await h.tool.requestWorkOrder(await h.ctx("call-cmd-1"), {
      rationale: "执行自检命令",
      kind: "command",
      title: "自检",
      argv: ["echo", "hello-c"],
    });
    expect(requested.status).toBe("queued");
    expect(requested.kind).toBe("command");
    expect(requested.steps).toEqual([{ index: 0, label: "自检", status: "pending" }]);

    const replay = await h.tool.requestWorkOrder(await h.ctx("call-cmd-1"), {
      rationale: "执行自检命令",
      kind: "command",
      title: "自检",
      argv: ["echo", "hello-c"],
    });
    expect(replay.workOrderId).toBe(requested.workOrderId);
    await expect(
      h.tool.requestWorkOrder(await h.ctx("call-cmd-1"), {
        rationale: "同键不同载荷",
        kind: "command",
        title: "自检",
        argv: ["echo", "other"],
      }),
    ).rejects.toMatchObject({ code: "conflict" });
    await expect(
      h.tool.requestWorkOrder(await h.ctx("call-escape"), {
        rationale: "越界 cwd",
        kind: "command",
        title: "越界",
        argv: ["echo"],
        cwd: "../outside",
      }),
    ).rejects.toMatchObject({ code: "invalid_input" });

    await h.tick();
    const runningOrDone = await h.tool.getWorkOrder(await h.ctx("get-cmd-1"), {
      workOrderId: requested.workOrderId,
    });
    expect(runningOrDone.workOrders[0]).toMatchObject({
      workOrderId: requested.workOrderId,
      kind: "command",
      resourcePool: "heavy",
      requestedBySessionId: FIXTURE_LEADER,
    });
    await waitFor(async () => {
      const got = await h.tool.getWorkOrder(await h.ctx("get-cmd-1"), {
        workOrderId: requested.workOrderId,
      });
      return got.workOrders[0]?.status === "succeeded";
    });
    const done = (
      await h.tool.getWorkOrder(await h.ctx("get-cmd-1"), {
        workOrderId: requested.workOrderId,
      })
    ).workOrders[0]!;
    expect(done.evidenceKind).toBe("diagnostic");
    expect(done.attemptCount).toBe(1);
    expect(done.resultCode).toBeUndefined();
    expect(done.steps[0]).toMatchObject({ status: "succeeded", exitCode: 0 });
    expect(done.steps[0]!.logPath).toBeTruthy();
    expect(existsSync(done.steps[0]!.logPath!)).toBe(true);
    expect(readFileSync(done.steps[0]!.logPath!, "utf8")).toContain("ok");
    expect(h.runCalls).toHaveLength(1);
    const runInput = h.runCalls[0]!;
    expect(runInput).toMatchObject({
      argv: ["echo", "hello-c"],
      cwd: leaderWorkspacePath,
      denyNetwork: true,
    });
    // D0 H2：只把受管副本与本次运行的独立临时目录加入可写面，不再开放整个系统临时目录。
    expect(runInput.allowedRoots).toHaveLength(2);
    expect(runInput.allowedRoots).toContain(leaderWorkspacePath);
    const runTempDir = runInput.allowedRoots.find((root) => root !== leaderWorkspacePath)!;
    expect(runTempDir).not.toBe(h.tempDir);
    expect(runTempDir.startsWith(path.join(h.tempDir, "coordination", "work-orders"))).toBe(true);
    expect(resourceLeaseCount(h)).toBe(0);

    // 失败分类：非零退出、spawn 失败、超时、exit 78 无原因、解析器不支持。
    h.setRunHandler(async () => exitedResult({ exitCode: 2, stdout: "bad", stderr: "boom" }));
    const nonzero = await h.tool.requestWorkOrder(await h.ctx("call-cmd-2"), {
      rationale: "非零退出",
      kind: "command",
      title: "非零",
      argv: ["echo"],
    });
    await h.tick();
    await waitFor(async () => {
      const got = await h.tool.getWorkOrder(await h.ctx("get-cmd-2"), {
        workOrderId: nonzero.workOrderId,
      });
      return got.workOrders[0]?.status === "failed";
    });
    const nonzeroDone = (
      await h.tool.getWorkOrder(await h.ctx("get-cmd-2"), {
        workOrderId: nonzero.workOrderId,
      })
    ).workOrders[0]!;
    expect(nonzeroDone.resultCode).toBe("exit_nonzero");
    expect(nonzeroDone.steps[0]).toMatchObject({
      status: "failed",
      exitCode: 2,
      resultCode: "exit_nonzero",
    });

    h.setRunHandler(async () =>
      exitedResult({ status: "spawn_failed", exitCode: null, stdout: "", stderr: "ENOENT" }),
    );
    const spawnFailed = await h.tool.requestWorkOrder(await h.ctx("call-cmd-3"), {
      rationale: "启动失败",
      kind: "command",
      title: "启动失败",
      argv: ["missing"],
    });
    await h.tick();
    await waitFor(async () => {
      const got = await h.tool.getWorkOrder(await h.ctx("get-cmd-3"), {
        workOrderId: spawnFailed.workOrderId,
      });
      return got.workOrders[0]?.status === "failed";
    });
    expect(
      (
        await h.tool.getWorkOrder(await h.ctx("get-cmd-3"), {
          workOrderId: spawnFailed.workOrderId,
        })
      ).workOrders[0]!.resultCode,
    ).toBe("spawn_failed");

    h.setRunHandler(async () => exitedResult({ status: "timed_out", exitCode: null }));
    const timedOut = await h.tool.requestWorkOrder(await h.ctx("call-cmd-4"), {
      rationale: "超时",
      kind: "command",
      title: "超时",
      argv: ["sleep"],
    });
    await h.tick();
    await waitFor(async () => {
      const got = await h.tool.getWorkOrder(await h.ctx("get-cmd-4"), {
        workOrderId: timedOut.workOrderId,
      });
      return got.workOrders[0]?.status === "needs_review";
    });
    const timedOutDone = (
      await h.tool.getWorkOrder(await h.ctx("get-cmd-4"), {
        workOrderId: timedOut.workOrderId,
      })
    ).workOrders[0]!;
    expect(timedOutDone).toMatchObject({
      status: "needs_review",
      waitingReason: "timed_out",
      resultCode: "timed_out",
    });

    h.setRunHandler(async () => exitedResult({ exitCode: 78, stdout: "unknown gate" }));
    const exit78 = await h.tool.requestWorkOrder(await h.ctx("call-cmd-5"), {
      rationale: "exit78 无原因",
      kind: "command",
      title: "exit78",
      argv: ["gate"],
    });
    await h.tick();
    await waitFor(async () => {
      const got = await h.tool.getWorkOrder(await h.ctx("get-cmd-5"), {
        workOrderId: exit78.workOrderId,
      });
      return got.workOrders[0]?.status === "needs_review";
    });
    expect(
      (
        await h.tool.getWorkOrder(await h.ctx("get-cmd-5"), {
          workOrderId: exit78.workOrderId,
        })
      ).workOrders[0],
    ).toMatchObject({
      status: "needs_review",
      waitingReason: "exit_78_unknown",
      resultCode: "exit_78_unknown",
    });

    h.setRunHandler(async () => exitedResult());
    h.writeCheckConfig({
      version: 1,
      checks: [
        {
          id: "gate",
          title: "旧解析器",
          argv: ["gate"],
          timeoutMs: 60_000,
          resultParser: "lusheng-gate-runs",
        },
      ],
    });
    const gateStatus = (await h.human.getCheckConfigStatus({ groupId: FIXTURE_GROUP_ID })).status;
    await h.human.approveCheckConfig({
      groupId: FIXTURE_GROUP_ID,
      version: gateStatus.currentVersion!,
    });
    const parserOrder = await h.tool.requestWorkOrder(await h.ctx("call-check-parser"), {
      rationale: "旧解析器",
      kind: "check",
      title: "旧解析器",
      checkId: "gate",
    });
    await h.tick();
    await waitFor(async () => {
      const got = await h.tool.getWorkOrder(await h.ctx("get-check-parser"), {
        workOrderId: parserOrder.workOrderId,
      });
      return got.workOrders[0]?.status === "needs_review";
    });
    expect(
      (
        await h.tool.getWorkOrder(await h.ctx("get-check-parser"), {
          workOrderId: parserOrder.workOrderId,
        })
      ).workOrders[0],
    ).toMatchObject({
      status: "needs_review",
      resultCode: "parser_unsupported",
    });
  });

  it("资源池容量 1 排队按序推进；exit78 明确拒绝释放租约且重试不重跑已成功步骤", async () => {
    harness = createCHarness();
    const h = harness;
    const group = await h.seedGroup();
    const workspace = await h.engine.ensureLeaderWorkspace(group);

    // 两步骤工单：步骤 0 成功、步骤 1 第一次 exit 78 带明确 resource_rejected，第二次成功。
    const step0Started = h.now.value;
    await h.fixture.repo.enqueueWorkOrder({
      workOrderId: "wo-multi",
      groupId: group.groupId,
      kind: "command",
      title: "多步骤",
      recipeId: "builtin:command",
      idempotencyKey: "idem-multi",
      paramsJson: JSON.stringify({ argv: ["step"], cwd: "." }),
      rationale: "测试步骤重试",
      requestedBySessionId: FIXTURE_LEADER,
      resourcePool: "heavy",
      logRoot: h.logRoot,
      createdAt: h.now.value,
      steps: [
        {
          runId: "run-0",
          stepIndex: 0,
          label: "step0",
          argvJson: JSON.stringify(["step0"]),
          cwd: workspace.leaderWorkspacePath,
        },
        {
          runId: "run-1",
          stepIndex: 1,
          label: "step1",
          argvJson: JSON.stringify(["step1"]),
          cwd: workspace.leaderWorkspacePath,
        },
      ],
    });
    let multiCall = 0;
    h.setRunHandler(async () => {
      multiCall += 1;
      if (multiCall === 2) {
        return exitedResult({ exitCode: 78, stdout: "resource_rejected: lane busy" });
      }
      return exitedResult();
    });
    h.now.value = step0Started;
    await h.tick();
    await waitFor(async () => {
      const got = await h.tool.getWorkOrder(await h.ctx("get-multi"), {
        workOrderId: "wo-multi",
      });
      return (
        got.workOrders[0]?.status === "waiting_resource" ||
        got.workOrders[0]?.status === "succeeded"
      );
    });
    let multi = (await h.tool.getWorkOrder(await h.ctx("get-multi"), { workOrderId: "wo-multi" }))
      .workOrders[0]!;
    expect(multi.status).toBe("waiting_resource");
    expect(multi).toMatchObject({
      waitingReason: "resource_rejected",
      resultCode: "resource_rejected",
      attemptCount: 1,
    });
    expect(multi.steps[0]).toMatchObject({ status: "succeeded", exitCode: 0 });
    const step0FinishedAt = multi.steps[0]!.finishedAt;
    expect(multi.steps[1]).toMatchObject({
      status: "waiting_resource",
      exitCode: 78,
      resultCode: "resource_rejected",
    });
    expect(resourceLeaseCount(h)).toBe(0);
    expect(h.runCalls.map((call) => call.argv)).toEqual([["step0"], ["step1"]]);

    h.now.value += 1_000;
    await h.tick();
    await waitFor(async () => {
      const got = await h.tool.getWorkOrder(await h.ctx("get-multi"), { workOrderId: "wo-multi" });
      return got.workOrders[0]?.status === "succeeded";
    });
    multi = (await h.tool.getWorkOrder(await h.ctx("get-multi"), { workOrderId: "wo-multi" }))
      .workOrders[0]!;
    expect(multi.status).toBe("succeeded");
    expect(multi.evidenceKind).toBe("diagnostic");
    expect(multi.attemptCount).toBe(2);
    expect(multi.steps[0]!.finishedAt).toBe(step0FinishedAt);
    expect(multi.steps.map((step) => step.status)).toEqual(["succeeded", "succeeded"]);
    // 只重跑了步骤 1，没有重跑已成功的步骤 0。
    expect(h.runCalls.map((call) => call.argv)).toEqual([["step0"], ["step1"], ["step1"]]);
    expect(resourceLeaseCount(h)).toBe(0);

    // 资源池容量 1：第一个工单占租约运行中，第二个工单进入 waiting_resource（不写步骤失败）。
    const deferred = createDeferred<CoordinationIsolationRunResult>();
    let queueCall = 0;
    h.setRunHandler(async () => {
      queueCall += 1;
      if (queueCall === 1) return deferred.promise;
      return exitedResult();
    });
    const first = await h.tool.requestWorkOrder(await h.ctx("call-q1"), {
      rationale: "排队 1",
      kind: "command",
      title: "排队1",
      argv: ["q1"],
    });
    const second = await h.tool.requestWorkOrder(await h.ctx("call-q2"), {
      rationale: "排队 2",
      kind: "command",
      title: "排队2",
      argv: ["q2"],
    });
    await h.tick();
    await waitFor(async () => {
      const got = await h.tool.getWorkOrder(await h.ctx("get-q1"), {
        workOrderId: first.workOrderId,
      });
      return got.workOrders[0]?.status === "running";
    });
    const waitingSecond = (
      await h.tool.getWorkOrder(await h.ctx("get-q2"), { workOrderId: second.workOrderId })
    ).workOrders[0]!;
    expect(waitingSecond.status).toBe("waiting_resource");
    expect(waitingSecond).toMatchObject({
      waitingReason: "budget_exhausted",
      resultCode: "budget_exhausted",
    });
    expect(waitingSecond.steps[0]!.status).toBe("pending");
    expect(resourceLeaseCount(h)).toBe(1);

    deferred.resolve(exitedResult());
    await waitFor(async () => {
      const got = await h.tool.getWorkOrder(await h.ctx("get-q1"), {
        workOrderId: first.workOrderId,
      });
      return got.workOrders[0]?.status === "succeeded";
    });
    await h.tick();
    await waitFor(async () => {
      const got = await h.tool.getWorkOrder(await h.ctx("get-q2"), {
        workOrderId: second.workOrderId,
      });
      return got.workOrders[0]?.status === "succeeded";
    });
    expect(h.runCalls.slice(-2).map((call) => call.argv)).toEqual([["q1"], ["q2"]]);
    expect(resourceLeaseCount(h)).toBe(0);
  });

  it("取消、进程树未确认保持租约、过期回收与重启恢复不自动重跑", async () => {
    harness = createCHarness();
    const h = harness;
    const group = await h.seedGroup();
    const workspace = await h.engine.ensureLeaderWorkspace(group);

    // running 工单取消：abort signal 触发端口返回 cancelled。
    h.setRunHandler(
      (input) =>
        new Promise<CoordinationIsolationRunResult>((resolve) => {
          input.signal?.addEventListener(
            "abort",
            () => resolve(exitedResult({ status: "cancelled", exitCode: null })),
            { once: true },
          );
        }),
    );
    const runningOrder = await h.tool.requestWorkOrder(await h.ctx("call-cancel"), {
      rationale: "等取消",
      kind: "command",
      title: "取消",
      argv: ["sleep", "10"],
    });
    await h.tick();
    await waitFor(async () => {
      const got = await h.tool.getWorkOrder(await h.ctx("get-cancel"), {
        workOrderId: runningOrder.workOrderId,
      });
      return got.workOrders[0]?.status === "running";
    });
    const cancelResult = await h.human.cancelWorkOrder({
      groupId: FIXTURE_GROUP_ID,
      workOrderId: runningOrder.workOrderId,
      rationale: "人类取消",
    });
    expect(cancelResult.workOrder.status).toBe("running");
    await waitFor(async () => {
      const got = await h.tool.getWorkOrder(await h.ctx("get-cancel"), {
        workOrderId: runningOrder.workOrderId,
      });
      return got.workOrders[0]?.status === "cancelled";
    });
    const cancelled = (
      await h.tool.getWorkOrder(await h.ctx("get-cancel"), {
        workOrderId: runningOrder.workOrderId,
      })
    ).workOrders[0]!;
    expect(cancelled.resultCode).toBe("cancelled");
    expect(cancelled.steps[0]).toMatchObject({ status: "cancelled", resultCode: "cancelled" });
    expect(resourceLeaseCount(h)).toBe(0);

    // 端口返回 processTreeExited=false：不释放租约、保持 running；tick 续心跳。
    h.setRunHandler(async () => exitedResult({ processTreeExited: false }));
    const unconfirmed = await h.tool.requestWorkOrder(await h.ctx("call-unconfirmed"), {
      rationale: "未确认退出",
      kind: "command",
      title: "未确认",
      argv: ["leak"],
    });
    await h.tick();
    await waitFor(async () => {
      const got = await h.tool.getWorkOrder(await h.ctx("get-unconfirmed"), {
        workOrderId: unconfirmed.workOrderId,
      });
      return got.workOrders[0]?.status === "running";
    });
    const leaseBefore = h.fixture.db
      .prepare(`SELECT heartbeat_at FROM coord_resources LIMIT 1`)
      .get() as { heartbeat_at: number };
    expect(leaseBefore).toBeTruthy();
    h.now.value += 15_000;
    await h.tick();
    const leaseAfter = h.fixture.db
      .prepare(`SELECT heartbeat_at FROM coord_resources LIMIT 1`)
      .get() as { heartbeat_at: number };
    expect(Number(leaseAfter.heartbeat_at)).toBeGreaterThan(Number(leaseBefore.heartbeat_at));
    expect(
      (
        await h.tool.getWorkOrder(await h.ctx("get-unconfirmed"), {
          workOrderId: unconfirmed.workOrderId,
        })
      ).workOrders[0]!.steps[0]!.status,
    ).toBe("running");

    await h.human.cancelWorkOrder({
      groupId: FIXTURE_GROUP_ID,
      workOrderId: unconfirmed.workOrderId,
    });
    await waitFor(async () => {
      const got = await h.tool.getWorkOrder(await h.ctx("get-unconfirmed"), {
        workOrderId: unconfirmed.workOrderId,
      });
      return got.workOrders[0]?.status === "needs_review";
    });
    expect(resourceLeaseCount(h)).toBe(1);
    h.now.value += 61_000;
    await h.tick();
    expect(resourceLeaseCount(h)).toBe(0);
    expect(
      (
        await h.tool.getWorkOrder(await h.ctx("get-unconfirmed"), {
          workOrderId: unconfirmed.workOrderId,
        })
      ).workOrders[0]!.waitingReason,
    ).toBe("process_tree_not_exited");

    // 重启恢复：DB 中 running 步骤无活跃执行器时标 needs_review，不自动重跑。
    const callsBeforeRecovery = h.runCalls.length;
    await h.fixture.repo.enqueueWorkOrder({
      workOrderId: "wo-orphan",
      groupId: group.groupId,
      kind: "command",
      title: "孤儿",
      recipeId: "builtin:command",
      idempotencyKey: "idem-orphan",
      paramsJson: JSON.stringify({ argv: ["orphan"], cwd: "." }),
      rationale: "模拟重启",
      requestedBySessionId: FIXTURE_LEADER,
      resourcePool: "heavy",
      logRoot: h.logRoot,
      createdAt: h.now.value,
      steps: [
        {
          runId: "run-orphan",
          stepIndex: 0,
          label: "orphan",
          argvJson: JSON.stringify(["orphan"]),
          cwd: workspace.leaderWorkspacePath,
        },
      ],
    });
    const lease = await h.fixture.repo.acquireResourceLease({
      pool: "heavy",
      capacity: 1,
      ownerToken: "dead-runtime",
      workOrderId: "wo-orphan",
      groupId: group.groupId,
      ttlMs: 60_000,
      now: h.now.value,
      fencingTokenHint: 100,
    });
    expect(lease.granted).toBe(true);
    if (!lease.granted) throw new Error("lease should be granted");
    await h.fixture.repo.startWorkOrderStep({
      workOrderId: "wo-orphan",
      runId: "run-orphan",
      lease: { slot: lease.slot, fencingToken: lease.fencingToken },
      at: h.now.value,
    });
    await h.tick();
    const orphan = (
      await h.tool.getWorkOrder(await h.ctx("get-orphan"), { workOrderId: "wo-orphan" })
    ).workOrders[0]!;
    expect(orphan.status).toBe("needs_review");
    expect(orphan.waitingReason).toBe("orphaned_run");
    expect(h.runCalls.length).toBe(callsBeforeRecovery);
  });

  it("能力探测器降级、bridgeResolve 成员边界、code 委派拒绝与快照投影", async () => {
    harness = createCHarness();
    const h = harness;
    await h.seedGroup();
    await h.fixture.repo.upsertMember(
      FIXTURE_GROUP_ID,
      { sessionId: "sess-m1", worktreePath: h.workspacePath, state: "active" },
      FIXTURE_NOW,
    );
    h.activeSessions.add("sess-m1");

    // 隔离不可用：能力降级、成员只读、code 委派 unavailable。
    h.probe.available = false;
    h.probe.reason = "bwrap_unavailable";
    delete h.probe.kind;
    const caps = await h.human.getCapabilities({});
    expect(caps).toMatchObject({
      advisoryOnly: false,
      delegationAvailable: true,
      executionAvailable: false,
      workOrdersAvailable: false,
      checkConfigAvailable: true,
      leaderWorkspaceAvailable: false,
    });
    const leaderDown = await h.bridge.resolve(FIXTURE_LEADER);
    expect(leaderDown.execution).toMatchObject({ available: false, workOrderAvailable: false });
    expect(leaderDown.execution?.leaderWorkspacePath).toBeUndefined();
    const memberDown = await h.bridge.resolve("sess-m1");
    expect(memberDown).toMatchObject({
      enabled: true,
      isLeader: false,
      memberExecution: "read_only",
    });
    await expect(
      h.tool.delegate(await h.ctx("call-code-down"), {
        sessionId: "sess-m1",
        task: "改代码",
        rationale: "代码写入",
        requirement: { kind: "code" },
      }),
    ).rejects.toMatchObject({
      code: "unavailable",
      message: "当前环境不能隔离写入，不能派发代码写入委派",
    });
    await expect(
      h.tool.requestWorkOrder(await h.ctx("call-down-order"), {
        rationale: "隔离不可用",
        kind: "command",
        title: "不可执行",
        argv: ["echo"],
      }),
    ).rejects.toMatchObject({ code: "unavailable" });

    // 隔离恢复：能力与 bridgeResolve 回到可用；检查未批准时 checkConfigReady=false。
    h.probe.available = true;
    h.probe.kind = "bwrap";
    delete h.probe.reason;
    const capsUp = await h.human.getCapabilities({});
    expect(capsUp).toMatchObject({
      executionAvailable: true,
      workOrdersAvailable: true,
      checkConfigAvailable: true,
      leaderWorkspaceAvailable: true,
    });
    const leaderUp = await h.bridge.resolve(FIXTURE_LEADER);
    expect(leaderUp.execution).toMatchObject({
      available: true,
      isolationKind: "bwrap",
      checkConfigReady: false,
      workOrderAvailable: true,
    });
    expect(leaderUp.execution?.leaderWorkspacePath).toBeTruthy();
    const memberUp = await h.bridge.resolve("sess-m1");
    expect(memberUp.memberExecution).toBe("isolated");
    expect(memberUp.execution?.leaderWorkspacePath).toBeUndefined();

    h.writeCheckConfig(VALID_CHECK_CONFIG);
    const approved = (
      await h.human.approveCheckConfig({
        groupId: FIXTURE_GROUP_ID,
        version: (
          await h.human.getCheckConfigStatus({ groupId: FIXTURE_GROUP_ID })
        ).status.currentVersion!,
      })
    ).status;
    expect(approved.approved).toBe(true);
    expect((await h.bridge.resolve(FIXTURE_LEADER)).execution?.checkConfigReady).toBe(true);

    const requested = await h.tool.requestWorkOrder(await h.ctx("call-snapshot"), {
      rationale: "快照投影",
      kind: "command",
      title: "快照",
      argv: ["echo"],
    });
    await h.tick();
    await waitFor(async () => {
      const got = await h.tool.getWorkOrder(await h.ctx("get-snapshot"), {
        workOrderId: requested.workOrderId,
      });
      return got.workOrders[0]?.status === "succeeded";
    });
    const snapshot = await h.human.getRoundtableSnapshot({ groupId: FIXTURE_GROUP_ID });
    expect(snapshot.execution).toMatchObject({
      available: true,
      isolationKind: "bwrap",
      leaderWorkspaceAvailable: true,
    });
    expect(snapshot.execution.degradationReasons).toEqual([]);
    expect(snapshot.execution.checkConfig).toMatchObject({
      configured: true,
      valid: true,
      approved: true,
      pendingApproval: false,
    });
    expect(snapshot.workOrders).toHaveLength(1);
    expect(snapshot.workOrders[0]).toMatchObject({
      workOrderId: requested.workOrderId,
      status: "succeeded",
      evidenceKind: "diagnostic",
    });
    expect(snapshot.workOrders[0]!.steps[0]).toMatchObject({ status: "succeeded", exitCode: 0 });
  });

  it("人类取消排队工单与结束组撤回排队/运行中工单；非 Git 工作区返回 unavailable", async () => {
    harness = createCHarness();
    const h = harness;
    await h.seedGroup();

    const queued = await h.tool.requestWorkOrder(await h.ctx("call-queued"), {
      rationale: "排队待取消",
      kind: "command",
      title: "待取消",
      argv: ["echo"],
    });
    const cancelled = await h.human.cancelWorkOrder({
      groupId: FIXTURE_GROUP_ID,
      workOrderId: queued.workOrderId,
      rationale: "不跑了",
    });
    expect(cancelled.workOrder).toMatchObject({
      status: "cancelled",
      resultCode: "cancelled",
    });
    expect(cancelled.workOrder.steps[0]).toMatchObject({
      status: "cancelled",
      resultCode: "cancelled",
    });
    const listed = await h.human.listWorkOrders({ groupId: FIXTURE_GROUP_ID, limit: 5 });
    expect(listed.workOrders).toHaveLength(1);

    // 组结束：未开始工单取消、运行中步骤 abort 后按 cancelled 收口。
    h.setRunHandler(
      (input) =>
        new Promise<CoordinationIsolationRunResult>((resolve) => {
          input.signal?.addEventListener(
            "abort",
            () => resolve(exitedResult({ status: "cancelled", exitCode: null })),
            { once: true },
          );
        }),
    );
    const running = await h.tool.requestWorkOrder(await h.ctx("call-end-run"), {
      rationale: "组结束前运行",
      kind: "command",
      title: "运行中",
      argv: ["sleep"],
    });
    const waiting = await h.tool.requestWorkOrder(await h.ctx("call-end-queue"), {
      rationale: "组结束后取消",
      kind: "command",
      title: "排队",
      argv: ["sleep"],
    });
    await h.tick();
    await waitFor(async () => {
      const got = await h.tool.getWorkOrder(await h.ctx("get-end-run"), {
        workOrderId: running.workOrderId,
      });
      return got.workOrders[0]?.status === "running";
    });
    await h.human.endGroup({ groupId: FIXTURE_GROUP_ID, rationale: "收工" });
    await waitFor(async () => {
      const got = await h.tool.getWorkOrder(await h.ctx("get-end-run"), {
        workOrderId: running.workOrderId,
      });
      return got.workOrders[0]?.status === "cancelled";
    });
    const waitingAfter = (
      await h.tool.getWorkOrder(await h.ctx("get-end-queue"), {
        workOrderId: waiting.workOrderId,
      })
    ).workOrders[0]!;
    expect(waitingAfter.status === "cancelled" || waitingAfter.status === "waiting_resource").toBe(
      true,
    );
    expect(resourceLeaseCount(h)).toBe(0);

    // 非 Git 工作区：受管副本创建失败按 unavailable 返回，不留下半成品记录。
    const nonGitDir = path.join(h.tempDir, "plain-dir");
    mkdirSync(nonGitDir, { recursive: true });
    await h.fixture.repo.createGroup({
      groupId: "g-nongit",
      title: "非Git",
      workspaceKey: "ws-nongit",
      workspacePath: nonGitDir,
      leaderSessionId: "sess-nongit-leader",
      goal: "验证失败",
      mode: "delegated",
      now: FIXTURE_NOW,
    });
    const nonGitGroup = (await h.fixture.repo.getGroup("g-nongit"))!;
    await expect(
      h.tool.requestWorkOrder(
        {
          group: nonGitGroup,
          callerSessionId: "sess-nongit-leader",
          callId: "call-nongit",
        },
        {
          rationale: "非 Git",
          kind: "command",
          title: "失败",
          argv: ["echo"],
        },
      ),
    ).rejects.toMatchObject({ code: "unavailable" });
    expect(await h.fixture.repo.getLeaderWorkspace("g-nongit")).toBeNull();
  });

  it("步骤结算以 fencing token 与状态为条件：回收后旧执行器回写丢弃，旧 token 释放不生效", async () => {
    harness = createCHarness();
    const h = harness;
    await h.seedGroup();
    const deferred = createDeferred<CoordinationIsolationRunResult>();
    h.setRunHandler(async () => deferred.promise);
    const requested = await h.tool.requestWorkOrder(await h.ctx("call-stale-settle"), {
      rationale: "验证迟到结算",
      kind: "command",
      title: "迟到结算",
      argv: ["sleep", "5"],
    });
    await h.tick();
    await waitFor(async () => {
      const got = await h.tool.getWorkOrder(await h.ctx("get-stale-settle"), {
        workOrderId: requested.workOrderId,
      });
      return got.workOrders[0]?.status === "running";
    });

    const runBefore = (await h.fixture.repo.listWorkOrderRuns(requested.workOrderId))[0]!;
    const leaseRow = h.fixture.db
      .prepare(`SELECT resource_key, fencing_token FROM coord_resources LIMIT 1`)
      .get() as { resource_key: string; fencing_token: number };
    const currentToken = Number(leaseRow.fencing_token);
    expect(runBefore).toMatchObject({ status: "running", fencingToken: currentToken });

    // T1：旧/错误 fencing token 的释放与心跳都不能影响当前租约行。
    await h.fixture.repo.releaseResourceLease({
      slot: leaseRow.resource_key,
      fencingToken: currentToken - 1,
    });
    await h.fixture.repo.heartbeatResourceLease(
      { slot: leaseRow.resource_key, fencingToken: currentToken - 1 },
      h.now.value + 1_000,
    );
    expect(resourceLeaseCount(h)).toBe(1);

    // I2：fencing token 失配的结算整次丢弃，工单与步骤保持 running。
    const wrongToken = await h.fixture.repo.completeWorkOrderStep({
      workOrderId: requested.workOrderId,
      runId: runBefore.runId,
      status: "failed",
      at: h.now.value,
      exitCode: 1,
      resultCode: "exit_nonzero",
      logPath: null,
      logBytes: null,
      summaryJson: null,
      fencingToken: currentToken + 999,
      workOrder: {
        status: "failed",
        waitingReason: null,
        resultJson: JSON.stringify({ resultCode: "exit_nonzero" }),
        finishedAt: h.now.value,
      },
    });
    expect(wrongToken.applied).toBe(false);
    expect(wrongToken.workOrder?.status).toBe("running");
    expect((await h.fixture.repo.listWorkOrderRuns(requested.workOrderId))[0]?.status).toBe(
      "running",
    );
    // 带错误 fencing 的 needs_review 收口同样不得误标当前 running 步骤与工单。
    await h.fixture.repo.markWorkOrderNeedsReview({
      workOrderId: requested.workOrderId,
      at: h.now.value,
      waitingReason: "process_tree_not_exited",
      lease: { slot: leaseRow.resource_key, fencingToken: currentToken + 999 },
    });
    expect(await h.fixture.repo.getWorkOrder(requested.workOrderId)).toMatchObject({
      status: "running",
    });
    expect((await h.fixture.repo.listWorkOrderRuns(requested.workOrderId))[0]?.status).toBe(
      "running",
    );

    // 租约过期被回收：工单与步骤标 needs_review（lease_expired），旧执行器带旧 token 结算不得覆盖。
    await h.fixture.repo.reclaimExpiredResourceLeases({ now: h.now.value + 61_000, ttlMs: 60_000 });
    expect(await h.fixture.repo.getWorkOrder(requested.workOrderId)).toMatchObject({
      status: "needs_review",
      waitingReason: "lease_expired",
    });
    expect((await h.fixture.repo.listWorkOrderRuns(requested.workOrderId))[0]?.status).toBe(
      "needs_review",
    );
    expect(resourceLeaseCount(h)).toBe(0);

    const stale = await h.fixture.repo.completeWorkOrderStep({
      workOrderId: requested.workOrderId,
      runId: runBefore.runId,
      status: "succeeded",
      at: h.now.value,
      exitCode: 0,
      resultCode: null,
      logPath: null,
      logBytes: null,
      summaryJson: null,
      fencingToken: currentToken,
      workOrder: {
        status: "succeeded",
        waitingReason: null,
        resultJson: null,
        finishedAt: h.now.value,
      },
    });
    expect(stale.applied).toBe(false);
    expect(stale.workOrder).toMatchObject({
      status: "needs_review",
      waitingReason: "lease_expired",
    });
    expect((await h.fixture.repo.listWorkOrderRuns(requested.workOrderId))[0]?.status).toBe(
      "needs_review",
    );

    // 真实旧执行器迟到返回：端口 resolve 后运行时尝试结算，状态仍保持 needs_review。
    deferred.resolve(exitedResult());
    const logPath = path.join(h.logRoot, requested.workOrderId, "0.log");
    await waitFor(() => existsSync(logPath));
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(await h.fixture.repo.getWorkOrder(requested.workOrderId)).toMatchObject({
      status: "needs_review",
      waitingReason: "lease_expired",
    });
    expect((await h.fixture.repo.listWorkOrderRuns(requested.workOrderId))[0]?.status).toBe(
      "needs_review",
    );
  });

  it("结算被丢弃时 runtime 不推进下一步；租约回收按 fencing 精确匹配不误标新步骤", async () => {
    harness = createCHarness();
    const h = harness;
    const group = await h.seedGroup();
    const workspace = await h.engine.ensureLeaderWorkspace(group);
    await h.fixture.repo.enqueueWorkOrder({
      workOrderId: "wo-discard-advance",
      groupId: group.groupId,
      kind: "command",
      title: "丢弃不推进",
      recipeId: "builtin:command",
      idempotencyKey: "idem-discard-advance",
      paramsJson: JSON.stringify({ argv: ["step0"], cwd: "." }),
      rationale: "验证迟到结算不推进",
      requestedBySessionId: FIXTURE_LEADER,
      resourcePool: "heavy",
      logRoot: h.logRoot,
      createdAt: h.now.value,
      steps: [
        {
          runId: "run-0",
          stepIndex: 0,
          label: "step0",
          argvJson: JSON.stringify(["step0"]),
          cwd: workspace.leaderWorkspacePath,
        },
        {
          runId: "run-1",
          stepIndex: 1,
          label: "step1",
          argvJson: JSON.stringify(["step1"]),
          cwd: workspace.leaderWorkspacePath,
        },
      ],
    });
    const deferred = createDeferred<CoordinationIsolationRunResult>();
    h.setRunHandler(async () => deferred.promise);
    await h.tick();
    await waitFor(async () => {
      const got = await h.tool.getWorkOrder(await h.ctx("get-discard-advance"), {
        workOrderId: "wo-discard-advance",
      });
      return got.workOrders[0]?.status === "running";
    });
    expect(h.runCalls).toHaveLength(1);

    // 租约过期回收把当前步骤与工单标 needs_review（lease_expired）。
    await h.fixture.repo.reclaimExpiredResourceLeases({
      now: h.now.value + 61_000,
      ttlMs: 60_000,
    });
    // 旧执行器迟到成功：结算被 fencing/终态丢弃，不得继续推进 step1。
    deferred.resolve(exitedResult());
    const logPath = path.join(h.logRoot, "wo-discard-advance", "0.log");
    await waitFor(() => existsSync(logPath));
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(h.runCalls).toHaveLength(1);
    const runs = await h.fixture.repo.listWorkOrderRuns("wo-discard-advance");
    expect(runs[0]).toMatchObject({ status: "needs_review" });
    expect(runs[1]).toMatchObject({ status: "pending" });
    expect(await h.fixture.repo.getWorkOrder("wo-discard-advance")).toMatchObject({
      status: "needs_review",
      waitingReason: "lease_expired",
    });
  });

  it("租约过期回收按 pool_slot + fencing_token 精确标记，不误标已换新租约的后续步骤", async () => {
    harness = createCHarness();
    const h = harness;
    await h.seedGroup();
    const deferred = createDeferred<CoordinationIsolationRunResult>();
    h.setRunHandler(async () => deferred.promise);
    const requested = await h.tool.requestWorkOrder(await h.ctx("call-reclaim-fencing"), {
      rationale: "验证回收 fencing",
      kind: "command",
      title: "回收 fencing",
      argv: ["sleep", "5"],
    });
    await h.tick();
    await waitFor(async () => {
      const got = await h.tool.getWorkOrder(await h.ctx("get-reclaim-fencing"), {
        workOrderId: requested.workOrderId,
      });
      return got.workOrders[0]?.status === "running";
    });
    const runBefore = (await h.fixture.repo.listWorkOrderRuns(requested.workOrderId))[0]!;
    const leaseRow = h.fixture.db
      .prepare(`SELECT resource_key, fencing_token FROM coord_resources LIMIT 1`)
      .get() as { resource_key: string; fencing_token: number };
    const currentToken = Number(leaseRow.fencing_token);
    // 模拟步骤已推进到新租约：run 持有新 token，而 coord_resources 里残留的是旧 token 行。
    h.fixture.db
      .prepare(
        `UPDATE coord_work_order_runs SET fencing_token = ? WHERE work_order_id = ? AND run_id = ?`,
      )
      .run(currentToken + 100, requested.workOrderId, runBefore.runId);

    await h.fixture.repo.reclaimExpiredResourceLeases({
      now: h.now.value + 61_000,
      ttlMs: 60_000,
    });
    expect(resourceLeaseCount(h)).toBe(0);
    expect(await h.fixture.repo.getWorkOrder(requested.workOrderId)).toMatchObject({
      status: "running",
    });
    const runsAfter = await h.fixture.repo.listWorkOrderRuns(requested.workOrderId);
    expect(runsAfter[0]).toMatchObject({ status: "running", fencingToken: currentToken + 100 });

    deferred.resolve(exitedResult());
    const logPath = path.join(h.logRoot, requested.workOrderId, "0.log");
    await waitFor(() => existsSync(logPath));
  });

  it("环境不可用不改写已成功步骤：全部成功直接补写成功终态，无 fencing 结算不覆盖 succeeded", async () => {
    harness = createCHarness();
    const h = harness;
    const group = await h.seedGroup();
    const workspace = await h.engine.ensureLeaderWorkspace(group);
    const enqueueTwoStep = async (suffix: string) => {
      const workOrderId = `wo-env-${suffix}`;
      await h.fixture.repo.enqueueWorkOrder({
        workOrderId,
        groupId: group.groupId,
        kind: "command",
        title: "环境失败收口",
        recipeId: "builtin:command",
        idempotencyKey: `idem-env-${suffix}`,
        paramsJson: JSON.stringify({ argv: ["step"], cwd: "." }),
        rationale: "验证环境失败收口",
        requestedBySessionId: FIXTURE_LEADER,
        resourcePool: "heavy",
        logRoot: h.logRoot,
        createdAt: h.now.value,
        steps: [
          {
            runId: `${workOrderId}-run-0`,
            stepIndex: 0,
            label: "step0",
            argvJson: JSON.stringify(["step0"]),
            cwd: workspace.leaderWorkspacePath,
          },
          {
            runId: `${workOrderId}-run-1`,
            stepIndex: 1,
            label: "step1",
            argvJson: JSON.stringify(["step1"]),
            cwd: workspace.leaderWorkspacePath,
          },
        ],
      });
      return workOrderId;
    };
    const seedSucceededSteps = async (workOrderId: string, count: number) => {
      for (let index = 0; index < count; index += 1) {
        const runId = `${workOrderId}-run-${index}`;
        const lease = await h.fixture.repo.acquireResourceLease({
          pool: "heavy",
          capacity: 1,
          ownerToken: "seed-runtime",
          workOrderId,
          groupId: group.groupId,
          ttlMs: 60_000,
          now: h.now.value,
          fencingTokenHint: 1,
        });
        if (!lease.granted) throw new Error("lease should be granted");
        await h.fixture.repo.startWorkOrderStep({
          workOrderId,
          runId,
          lease: { slot: lease.slot, fencingToken: lease.fencingToken },
          at: h.now.value,
        });
        const completed = await h.fixture.repo.completeWorkOrderStep({
          workOrderId,
          runId,
          status: "succeeded",
          at: h.now.value,
          exitCode: 0,
          resultCode: null,
          logPath: null,
          logBytes: null,
          summaryJson: null,
          fencingToken: lease.fencingToken,
        });
        expect(completed.applied).toBe(true);
        await h.fixture.repo.releaseResourceLease({
          slot: lease.slot,
          fencingToken: lease.fencingToken,
        });
      }
    };

    // 场景 1：step0 已成功、step1 待执行，环境变为不可用 → 只收口第一个非 succeeded 步骤。
    const partial = await enqueueTwoStep("partial");
    await seedSucceededSteps(partial, 1);
    // 场景 2：全部步骤已成功但工单尚未补写终态，环境不可用也要直接补写成功终态。
    const allDone = await enqueueTwoStep("all-done");
    await seedSucceededSteps(allDone, 2);
    h.probe.available = false;
    await h.tick();

    const partialRuns = await h.fixture.repo.listWorkOrderRuns(partial);
    expect(partialRuns[0]).toMatchObject({ status: "succeeded" });
    expect(partialRuns[1]).toMatchObject({
      status: "needs_review",
      resultCode: "isolation_unavailable",
    });
    expect(await h.fixture.repo.getWorkOrder(partial)).toMatchObject({
      status: "needs_review",
      waitingReason: "isolation_unavailable",
    });

    const allDoneRuns = await h.fixture.repo.listWorkOrderRuns(allDone);
    expect(allDoneRuns.map((run) => run.status)).toEqual(["succeeded", "succeeded"]);
    const allDoneRow = await h.fixture.repo.getWorkOrder(allDone);
    expect(allDoneRow).toMatchObject({ status: "succeeded", waitingReason: null });
    expect(JSON.parse(allDoneRow!.resultJson ?? "{}")).toMatchObject({
      evidenceKind: "diagnostic",
    });
    expect(h.runCalls).toHaveLength(0);

    // 场景 3：无 fencing 的结算只允许改 pending/waiting_resource，不能覆盖 succeeded 步骤。
    const unfencedTarget = await enqueueTwoStep("unfenced");
    await seedSucceededSteps(unfencedTarget, 1);
    const unfenced = await h.fixture.repo.completeWorkOrderStep({
      workOrderId: unfencedTarget,
      runId: `${unfencedTarget}-run-0`,
      status: "needs_review",
      at: h.now.value,
      exitCode: null,
      resultCode: "isolation_unavailable",
      logPath: null,
      logBytes: null,
      summaryJson: null,
    });
    expect(unfenced.applied).toBe(false);
    expect((await h.fixture.repo.listWorkOrderRuns(unfencedTarget))[0]).toMatchObject({
      status: "succeeded",
    });
  });

  it("隔离端口正常退出后探测进程组：按创建时间防 PID 复用，仍存活先终止并复查，残留未清则返回 false", async () => {
    // 非 Windows 正常退出不能直接报成功：macOS sandbox-exec 无 PID namespace。
    const deadGroup = await finalizeExitedProcessTree(
      { platform: "darwin", child: { pid: 4242 } as never },
      {
        isGroupAlive: () => false,
        terminateTree: async () => {
          throw new Error("进程组已不存在时不应触发终止");
        },
      },
    );
    expect(deadGroup).toBe(true);

    const probes: number[] = [];
    const terminateOptions: unknown[] = [];
    const cleaned = await finalizeExitedProcessTree(
      { platform: "darwin", child: { pid: 4242 } as never, exitedAtMs: 1_000 },
      {
        // 第一次探测仍存活，终止后复查为空。
        isGroupAlive: (pgid) => {
          probes.push(pgid);
          return probes.length === 1;
        },
        resolveGroupOwnership: () => "owned",
        terminateTree: async (_child, options) => {
          terminateOptions.push(options);
          return { remainingPids: [] };
        },
      },
    );
    expect(cleaned).toBe(true);
    expect(probes).toEqual([4242, 4242]);
    expect(terminateOptions[0]).toMatchObject({ ownedProcessGroupId: 4242, forceAfterMs: 1_000 });

    const stuck = await finalizeExitedProcessTree(
      { platform: "darwin", child: { pid: 4242 } as never, exitedAtMs: 1_000 },
      {
        isGroupAlive: () => true,
        resolveGroupOwnership: () => "owned",
        terminateTree: async () => ({ remainingPids: [9999] }),
      },
    );
    expect(stuck).toBe(false);

    // PID 复用：组成员创建时间晚于子进程退出 → 视为复用后的无关进程组，不触发终止且按原组已退出返回 true。
    const reusedTerminate = vi.fn();
    const reused = await finalizeExitedProcessTree(
      { platform: "darwin", child: { pid: 4242 } as never, exitedAtMs: 1_000 },
      {
        isGroupAlive: () => true,
        resolveGroupOwnership: () => "reused",
        terminateTree: reusedTerminate as never,
      },
    );
    expect(reused).toBe(true);
    expect(reusedTerminate).not.toHaveBeenCalled();

    // 创建时间不可判定：保守不终止，也不报成功。
    const unknownTerminate = vi.fn();
    const unknown = await finalizeExitedProcessTree(
      { platform: "darwin", child: { pid: 4242 } as never, exitedAtMs: 1_000 },
      {
        isGroupAlive: () => true,
        resolveGroupOwnership: () => "unknown",
        terminateTree: unknownTerminate as never,
      },
    );
    expect(unknown).toBe(false);
    expect(unknownTerminate).not.toHaveBeenCalled();

    // 创建时间判定规则：任一成员明确早于退出（窗口右端 <= 退出时间）即 owned（即使混入新进程）；
    // 只有全部成员明确晚于退出（扣容差）且无可读/跨窗成员才 reused；其余 unknown。
    expect(
      evaluateProcessGroupOwnership(
        [
          { pid: 1, createdAtMs: 999_000, precisionMs: 10 },
          { pid: 2, createdAtMs: 1_001_000, precisionMs: 10 },
        ],
        1_000_000,
      ),
    ).toBe("owned");
    expect(
      evaluateProcessGroupOwnership(
        [
          { pid: 1, createdAtMs: 1_001_000, precisionMs: 10 },
          { pid: 2, createdAtMs: 1_002_000, precisionMs: 10 },
        ],
        1_000_000,
      ),
    ).toBe("reused");
    expect(
      evaluateProcessGroupOwnership(
        [
          { pid: 1, createdAtMs: 999_000, precisionMs: 10 },
          { pid: 2, createdAtMs: 999_990, precisionMs: 10 },
        ],
        1_000_000,
      ),
    ).toBe("owned");
    // 唯一成员窗口跨过退出时间且没有明确早于退出的成员 → unknown。
    expect(
      evaluateProcessGroupOwnership([{ pid: 1, createdAtMs: 999_995, precisionMs: 10 }], 1_000_000),
    ).toBe("unknown");
    // 退出后紧邻容差内创建：扣容差后不能确认晚于退出 → unknown，不放过 reused。
    expect(
      evaluateProcessGroupOwnership(
        [{ pid: 1, createdAtMs: 1_000_005, precisionMs: 10 }],
        1_000_000,
      ),
    ).toBe("unknown");
    // 存在不可读成员时不能确认全部明确晚于退出 → unknown。
    expect(
      evaluateProcessGroupOwnership(
        [
          { pid: 1, createdAtMs: 1_001_000, precisionMs: 10 },
          { pid: 2, createdAtMs: undefined },
        ],
        1_000_000,
      ),
    ).toBe("unknown");
    expect(evaluateProcessGroupOwnership([{ pid: 1, createdAtMs: undefined }], 1_000_000)).toBe(
      "unknown",
    );

    // 归属 unknown 时复测进程组存活：成员枚举为空/枚举期间已退出按组已消失处理。
    let aliveCalls = 0;
    const vanishedTerminate = vi.fn();
    const vanished = await finalizeExitedProcessTree(
      { platform: "darwin", child: { pid: 4242 } as never, exitedAtMs: 1_000 },
      {
        isGroupAlive: () => {
          aliveCalls += 1;
          return aliveCalls === 1;
        },
        resolveGroupOwnership: () => "unknown",
        terminateTree: vanishedTerminate as never,
      },
    );
    expect(vanished).toBe(true);
    expect(aliveCalls).toBe(2);
    expect(vanishedTerminate).not.toHaveBeenCalled();

    const windows = await finalizeExitedProcessTree(
      { platform: "win32", child: { pid: 4242 } as never },
      {
        isGroupAlive: () => {
          throw new Error("Windows 不使用进程组探测");
        },
      },
    );
    expect(windows).toBe(true);
  });

  it("仅缺受管副本时快照按 no_leader_workspace 降级，UI 提示在真实 Host 输出下可达", async () => {
    harness = createCHarness();
    const h = harness;
    await h.seedGroup();
    await h.engine.ensureLeaderWorkspace(await h.freshGroup());
    await h.fixture.repo.setLeaderWorkspaceStatus(FIXTURE_GROUP_ID, "missing", h.now.value);

    const snapshot = await h.human.getRoundtableSnapshot({ groupId: FIXTURE_GROUP_ID });
    expect(snapshot.execution).toMatchObject({
      available: false,
      leaderWorkspaceAvailable: false,
    });
    expect(snapshot.execution.degradationReasons).toContain("no_leader_workspace");
    expect(snapshot.execution.degradationReasons).not.toContain("isolation_unavailable");
    // 能力探测本身不把副本记录缺失当作隔离不可用，下次需要时仍会重建副本。
    expect(await h.human.getCapabilities({})).toMatchObject({
      executionAvailable: true,
      workOrdersAvailable: true,
    });
  });

  it("waiting_reason 契约取值包含租约回收/执行器失联/进程未退出/撤权", () => {
    for (const reason of ["lease_expired", "orphaned_run", "process_tree_not_exited", "revoked"]) {
      expect(WORK_ORDER_WAITING_REASONS).toContain(reason);
    }
  });
});
