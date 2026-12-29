import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type {
  CoordinationExecutionIsolationPort,
  CoordinationIsolationProbe,
  CoordinationIsolationReconcileResult,
  CoordinationIsolationRunInput,
  CoordinationIsolationRunResult,
  CoordinationResourceAdmissionPort,
} from "@zcode/shared";
import {
  computeCoordinationCapabilities,
  resolveCoordinationEnabled,
} from "../src/session-coordination/capabilities.js";
import { createLeaderCommandRunner } from "../src/session-coordination/leader-command.js";
import { createLocalResourceAdmissionPort } from "../src/session-coordination/resource-admission.js";
import { createCoordinationBridgeHandlers } from "../src/session-coordination/tool-service.js";
import { CoordinationWorkOrderEngine } from "../src/session-coordination/work-order-engine.js";
import { createWorkOrderRuntime } from "../src/session-coordination/work-order-runtime.js";
import type { CoordinationGroupRow } from "../src/session-coordination/repo.js";
import {
  createCoordinationFixture,
  FIXTURE_GROUP_ID,
  FIXTURE_LEADER,
  FIXTURE_NOW,
  type CoordinationTestFixture,
} from "./coordination-test-support.js";

interface D0Harness {
  fixture: CoordinationTestFixture;
  now: { value: number };
  tempDir: string;
  workspacePath: string;
  leaderWorkspaceRoot: string;
  logRoot: string;
  probe: CoordinationIsolationProbe;
  runCalls: CoordinationIsolationRunInput[];
  reconcileCalls: string[];
  isolation: CoordinationExecutionIsolationPort;
  admission: CoordinationResourceAdmissionPort;
  engine: CoordinationWorkOrderEngine;
  seedGroup(): Promise<CoordinationGroupRow>;
  freshGroup(): Promise<CoordinationGroupRow>;
  setRunHandler(
    handler: (input: CoordinationIsolationRunInput) => Promise<CoordinationIsolationRunResult>,
  ): void;
  setReconcileHandler(
    handler: (runToken: string) => Promise<CoordinationIsolationReconcileResult>,
  ): void;
  tick(group: CoordinationGroupRow): Promise<void>;
  dispose(): Promise<void>;
}

function git(dir: string, args: string[]): string {
  return execFileSync("git", args, {
    cwd: dir,
    encoding: "utf8",
    windowsHide: true,
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

function initGitRepo(dir: string): string {
  mkdirSync(dir, { recursive: true });
  git(dir, ["init", "-q"]);
  git(dir, ["config", "user.email", "roundtable-d0@example.com"]);
  git(dir, ["config", "user.name", "Roundtable D0"]);
  writeFileSync(path.join(dir, "README.md"), "roundtable d0 fixture\n", "utf8");
  git(dir, ["add", "."]);
  git(dir, ["commit", "-q", "-m", "init"]);
  return git(dir, ["rev-parse", "HEAD"]);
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

function resourceLeaseCount(h: D0Harness): number {
  const row = h.fixture.db.prepare(`SELECT COUNT(*) AS count FROM coord_resources`).get() as {
    count: number;
  };
  return Number(row.count);
}

function createD0Harness(): D0Harness {
  const fixture = createCoordinationFixture();
  const now = { value: FIXTURE_NOW };
  const tempDir = mkdtempSync(path.join(os.tmpdir(), "zcode-coord-d0-"));
  const workspacePath = path.join(tempDir, "project");
  initGitRepo(workspacePath);
  const leaderWorkspaceRoot = path.join(tempDir, "leader-workspaces");
  const logRoot = path.join(tempDir, "work-orders");
  const probe: CoordinationIsolationProbe = { available: true, kind: "bwrap" };
  const runCalls: CoordinationIsolationRunInput[] = [];
  const reconcileCalls: string[] = [];
  let runHandler: (
    input: CoordinationIsolationRunInput,
  ) => Promise<CoordinationIsolationRunResult> = async () => exitedResult();
  let reconcileHandler: (
    runToken: string,
  ) => Promise<CoordinationIsolationReconcileResult> = async () => "unknown";
  const isolation: CoordinationExecutionIsolationPort = {
    probe: async () => probe,
    run: async (input) => {
      runCalls.push(input);
      return runHandler(input);
    },
    reconcile: async (input) => {
      reconcileCalls.push(input.runToken);
      return reconcileHandler(input.runToken);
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
  const runtime = createWorkOrderRuntime({
    repo: fixture.repo,
    engine,
    executionIsolation: isolation,
    resourceAdmission: admission,
    leaseTtlMs: 60_000,
    heartbeatIntervalMs: 60_000,
    tempRoot: tempDir,
    now: () => now.value,
  });
  return {
    fixture,
    now,
    tempDir,
    workspacePath,
    leaderWorkspaceRoot,
    logRoot,
    probe,
    runCalls,
    reconcileCalls,
    isolation,
    admission,
    engine,
    async seedGroup() {
      await fixture.repo.createGroup({
        groupId: FIXTURE_GROUP_ID,
        title: "圆桌D0",
        workspaceKey: "ws-d0",
        workspacePath,
        leaderSessionId: FIXTURE_LEADER,
        goal: "验证 D0 机制",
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
    setReconcileHandler(handler) {
      reconcileHandler = handler;
    },
    tick(group) {
      return runtime.tickGroup(group, now.value);
    },
    async dispose() {
      runtime.dispose();
      fixture.close();
      rmSync(tempDir, { recursive: true, force: true });
    },
  };
}

async function enqueueSteps(
  h: D0Harness,
  group: CoordinationGroupRow,
  workOrderId: string,
  steps: string[][],
): Promise<void> {
  const workspace = await h.engine.ensureLeaderWorkspace(group);
  await h.fixture.repo.enqueueWorkOrder({
    workOrderId,
    groupId: group.groupId,
    kind: "command",
    title: workOrderId,
    recipeId: "builtin:command",
    idempotencyKey: `idem-${workOrderId}`,
    paramsJson: JSON.stringify({ argv: steps[0] ?? ["step"], cwd: "." }),
    rationale: "D0 测试",
    requestedBySessionId: FIXTURE_LEADER,
    resourcePool: "heavy",
    logRoot: h.logRoot,
    createdAt: h.now.value,
    steps: steps.map((argv, index) => ({
      runId: `${workOrderId}-run-${index}`,
      stepIndex: index,
      label: `step-${index}`,
      argvJson: JSON.stringify(argv),
      cwd: workspace.leaderWorkspacePath,
    })),
  });
}

let harness: D0Harness | undefined;

afterEach(async () => {
  if (harness) await harness.dispose();
  harness = undefined;
});

describe("圆桌工作台 D0 阶段（Host/services 侧）", () => {
  it("总开关缺省开启，仅显式 false 或 0/false 环境变量关闭", () => {
    expect(resolveCoordinationEnabled(undefined, {})).toBe(true);
    expect(resolveCoordinationEnabled(undefined, { ZCODE_COORDINATION_ENABLED: "1" })).toBe(true);
    expect(resolveCoordinationEnabled(undefined, { ZCODE_COORDINATION_ENABLED: " false " })).toBe(
      false,
    );
    expect(resolveCoordinationEnabled(undefined, { ZCODE_COORDINATION_ENABLED: "0" })).toBe(false);
    expect(resolveCoordinationEnabled(true, { ZCODE_COORDINATION_ENABLED: "0" })).toBe(true);
    expect(resolveCoordinationEnabled(false, { ZCODE_COORDINATION_ENABLED: "1" })).toBe(false);
  });

  it("能力口径统一与握手：leader 下发 leaderCommandViaHost，member 不下发且不建副本", async () => {
    harness = createD0Harness();
    const h = harness;
    const group = await h.seedGroup();
    const base = { coordinationEnabled: true, probe: { available: true } };
    expect(computeCoordinationCapabilities({ ...base, group: null })).toEqual({
      baseExecutionAvailable: true,
      groupExecutionAvailable: true,
      snapshotExecutionAvailable: true,
      integrationAvailable: true,
    });
    expect(
      computeCoordinationCapabilities({
        ...base,
        group: { mode: "advisory" } as Pick<CoordinationGroupRow, "mode">,
      }),
    ).toEqual({
      baseExecutionAvailable: true,
      groupExecutionAvailable: false,
      snapshotExecutionAvailable: false,
      integrationAvailable: false,
    });
    expect(
      computeCoordinationCapabilities({
        ...base,
        group,
        workspaceMissing: true,
      }),
    ).toMatchObject({
      groupExecutionAvailable: true,
      snapshotExecutionAvailable: false,
      integrationAvailable: true,
    });
    expect(
      computeCoordinationCapabilities({
        coordinationEnabled: true,
        probe: { available: false },
        group,
      }),
    ).toEqual({
      baseExecutionAvailable: false,
      groupExecutionAvailable: false,
      snapshotExecutionAvailable: false,
      integrationAvailable: false,
    });

    const leader = await h.engine.getBridgeExecution(group, "leader");
    expect(leader).toMatchObject({
      available: true,
      checkConfigReady: false,
      workOrderAvailable: true,
      leaderCommandViaHost: true,
    });
    expect(leader.leaderWorkspacePath).toBeTruthy();
    expect(existsSync(path.join(leader.leaderWorkspacePath!, "README.md"))).toBe(true);

    const member = await h.engine.getBridgeExecution(group, "member");
    expect(member).toMatchObject({
      available: true,
      workOrderAvailable: true,
      leaderCommandViaHost: false,
    });
    expect(member.leaderWorkspacePath).toBeUndefined();

    h.probe.available = false;
    expect(await h.engine.getBridgeExecution(group, "leader")).toMatchObject({
      available: false,
      workOrderAvailable: false,
      leaderCommandViaHost: false,
    });
  });

  it("组长命令经隔离端口：前台参数、副本与本次临时目录、申请/释放 heavy 租约，暂停/忙/非组长拒绝", async () => {
    harness = createD0Harness();
    const h = harness;
    const group = await h.seedGroup();
    const workspace = await h.engine.ensureLeaderWorkspace(group);

    const acquireInputs: unknown[] = [];
    const releaseInputs: unknown[] = [];
    let granted = true;
    const admission = {
      probe: async () => ({ available: true, pools: { heavy: 1 } }),
      acquire: async (input: unknown) => {
        acquireInputs.push(input);
        return granted
          ? { granted: true as const, slot: "heavy:0", fencingToken: 11 }
          : { granted: false as const, reason: "budget_exhausted" as const, retryable: true };
      },
      release: async (input: unknown) => {
        releaseInputs.push(input);
      },
      heartbeat: async () => undefined,
    } as CoordinationResourceAdmissionPort;
    const runner = createLeaderCommandRunner({
      repo: h.fixture.repo,
      coordinationEnabled: () => true,
      engine: h.engine,
      executionIsolation: h.isolation,
      resourceAdmission: admission,
      tempRoot: h.tempDir,
      heartbeatIntervalMs: 60_000,
      now: () => h.now.value,
    });

    const success = await runner.run(
      FIXTURE_LEADER,
      { argv: ["bash", "-c", "pwd"], cwd: ".", timeoutMs: 5_000 },
      { callId: "call/leader?1" },
    );
    expect(success).toMatchObject({
      status: "exited",
      exitCode: 0,
      stdout: "ok",
      stderr: "",
      processTreeExited: true,
    });
    expect(h.runCalls).toHaveLength(1);
    const runInput = h.runCalls[0]!;
    expect(runInput.argv).toEqual(["bash", "-c", "pwd"]);
    expect(runInput.cwd).toBe(workspace.leaderWorkspacePath);
    expect(runInput.denyNetwork).toBe(true);
    expect(runInput.timeoutMs).toBe(5_000);
    expect(runInput.allowedRoots).toHaveLength(2);
    expect(runInput.allowedRoots[0]).toBe(workspace.leaderWorkspacePath);
    const commandTempDir = runInput.allowedRoots[1]!;
    expect(commandTempDir.startsWith(path.join(h.tempDir, "coordination", "leader-commands"))).toBe(
      true,
    );
    expect(path.basename(commandTempDir)).toBe("call_leader_1");
    expect(existsSync(commandTempDir)).toBe(false);
    expect(acquireInputs[0]).toMatchObject({
      pool: "heavy",
      groupId: group.groupId,
      workOrderId: "leader-command:call/leader?1",
    });
    expect(releaseInputs).toEqual([{ slot: "heavy:0", fencingToken: 11 }]);

    // 非组长拒绝。
    await expect(
      runner.run("sess-other", { argv: ["pwd"], cwd: ".", timeoutMs: 1_000 }, { callId: "c-x" }),
    ).rejects.toMatchObject({ code: "forbidden" });

    // 暂停中拒绝执行命令。
    await h.fixture.repo.setGroupPaused(group.groupId, true, "manual", h.now.value);
    await expect(
      runner.run(
        FIXTURE_LEADER,
        { argv: ["pwd"], cwd: ".", timeoutMs: 1_000 },
        { callId: "call-paused" },
      ),
    ).rejects.toMatchObject({ code: "conflict", message: "圆桌已暂停调度，不能执行命令" });
    await h.fixture.repo.setGroupPaused(group.groupId, false, null, h.now.value);

    // 资源池忙碌拒绝并清理本次临时目录。
    granted = false;
    await expect(
      runner.run(
        FIXTURE_LEADER,
        { argv: ["pwd"], cwd: ".", timeoutMs: 1_000 },
        { callId: "call-busy" },
      ),
    ).rejects.toMatchObject({ code: "conflict", message: "设备资源池忙碌，请稍后重试" });
    expect(existsSync(path.join(h.tempDir, "coordination", "leader-commands", "call-busy"))).toBe(
      false,
    );
    expect(releaseInputs).toHaveLength(1);

    // 进程树未确认退出时不释放租约，由 TTL 回收。
    granted = true;
    h.setRunHandler(async () =>
      exitedResult({ processTreeExited: false, runToken: "tok-leader-cmd" }),
    );
    const unconfirmed = await runner.run(
      FIXTURE_LEADER,
      { argv: ["pwd"], cwd: ".", timeoutMs: 1_000 },
      { callId: "call-unconfirmed" },
    );
    expect(unconfirmed.processTreeExited).toBe(false);
    expect(releaseInputs).toHaveLength(1);

    // 桥 action 走同一 runner；缺 runner 时返回 unavailable。
    h.setRunHandler(async () => exitedResult());
    const bridge = createCoordinationBridgeHandlers({
      repo: h.fixture.repo,
      coordinationEnabled: () => true,
      workOrderEngine: h.engine,
      leaderCommandRunner: runner,
      now: () => h.now.value,
    });
    const viaBridge = await bridge.runLeaderCommand(
      FIXTURE_LEADER,
      { argv: ["bash", "-c", "pwd"], cwd: ".", timeoutMs: 2_000 },
      { callId: "call-bridge" },
    );
    expect(viaBridge.status).toBe("exited");
    const bridgeWithoutRunner = createCoordinationBridgeHandlers({
      repo: h.fixture.repo,
      coordinationEnabled: () => true,
      workOrderEngine: h.engine,
      now: () => h.now.value,
    });
    await expect(
      bridgeWithoutRunner.runLeaderCommand(
        FIXTURE_LEADER,
        { argv: ["pwd"], cwd: ".", timeoutMs: 1_000 },
        { callId: "call-no-runner" },
      ),
    ).rejects.toMatchObject({ code: "unavailable", message: "当前环境未开启隔离执行，只能协调" });
  });

  it("受管副本刷新：按 expectedBaseCommit 重建并记录旧基线，失败时保持旧记录可用", async () => {
    harness = createD0Harness();
    const h = harness;
    const group = await h.seedGroup();
    const initial = await h.engine.ensureLeaderWorkspace(group);
    const initialSha = git(h.workspacePath, ["rev-parse", "HEAD"]);
    expect(initial.baseCommit).toBe(initialSha);

    writeFileSync(path.join(h.workspacePath, "new.txt"), "new", "utf8");
    git(h.workspacePath, ["add", "new.txt"]);
    git(h.workspacePath, ["commit", "-q", "-m", "second"]);
    const secondSha = git(h.workspacePath, ["rev-parse", "HEAD"]);
    expect(secondSha).not.toBe(initialSha);

    // 无效基线：失败且旧记录与旧副本保持原样。
    await expect(
      h.engine.refreshLeaderWorkspace(group, { expectedBaseCommit: "deadbeefdeadbeef" }),
    ).rejects.toMatchObject({ code: "unavailable" });
    const afterFailure = await h.fixture.repo.getLeaderWorkspace(group.groupId);
    expect(afterFailure).toMatchObject({
      status: "ready",
      baseCommit: initialSha,
      leaderWorkspacePath: initial.leaderWorkspacePath,
    });
    expect(existsSync(path.join(initial.leaderWorkspacePath, "README.md"))).toBe(true);
    expect(existsSync(path.join(initial.leaderWorkspacePath, "new.txt"))).toBe(false);

    const refreshed = await h.engine.refreshLeaderWorkspace(group, {
      expectedBaseCommit: secondSha,
    });
    expect(refreshed.previousBaseCommit).toBe(initialSha);
    expect(refreshed.workspace).toMatchObject({
      status: "ready",
      baseCommit: secondSha,
      leaderWorkspacePath: initial.leaderWorkspacePath,
    });
    expect(existsSync(path.join(refreshed.workspace.leaderWorkspacePath, "new.txt"))).toBe(true);
  });

  it("延迟退出复查：still_running 保持租约与 running，exited 后带 fencing 结算并释放租约", async () => {
    harness = createD0Harness();
    const h = harness;
    const group = await h.seedGroup();
    await enqueueSteps(h, group, "wo-delayed", [["step0"]]);
    h.setRunHandler(async () =>
      exitedResult({
        stdout: "delayed-ok",
        processTreeExited: false,
        runToken: "tok-delayed",
      }),
    );

    await h.tick(group);
    expect(h.runCalls).toHaveLength(1);
    expect((await h.fixture.repo.listWorkOrderRuns("wo-delayed"))[0]).toMatchObject({
      status: "running",
      runToken: "tok-delayed",
    });
    expect(resourceLeaseCount(h)).toBe(1);

    h.setReconcileHandler(async () => "still_running");
    await h.tick(group);
    expect(h.reconcileCalls).toEqual(["tok-delayed"]);
    expect(await h.fixture.repo.getWorkOrder("wo-delayed")).toMatchObject({ status: "running" });
    expect((await h.fixture.repo.listWorkOrderRuns("wo-delayed"))[0]).toMatchObject({
      status: "running",
    });
    expect(resourceLeaseCount(h)).toBe(1);

    h.setReconcileHandler(async () => "exited");
    await h.tick(group);
    const delayedDone = await h.fixture.repo.getWorkOrder("wo-delayed");
    expect(delayedDone).toMatchObject({ status: "succeeded" });
    expect(delayedDone?.resultCode ?? null).toBeNull();
    expect((await h.fixture.repo.listWorkOrderRuns("wo-delayed"))[0]).toMatchObject({
      status: "succeeded",
      exitCode: 0,
    });
    expect(resourceLeaseCount(h)).toBe(0);
  });

  it("延迟退出复查确认后继续后续步骤，最终收口整张工单", async () => {
    harness = createD0Harness();
    const h = harness;
    const group = await h.seedGroup();
    await enqueueSteps(h, group, "wo-two-step", [["step0"], ["step1"]]);
    let call = 0;
    h.setRunHandler(async () => {
      call += 1;
      return call === 1
        ? exitedResult({ processTreeExited: false, runToken: "tok-step0" })
        : exitedResult({ stdout: "step1-ok" });
    });

    await h.tick(group);
    expect(h.runCalls).toHaveLength(1);
    expect(resourceLeaseCount(h)).toBe(1);

    h.setReconcileHandler(async () => "exited");
    await h.tick(group);
    await waitFor(
      async () => (await h.fixture.repo.getWorkOrder("wo-two-step"))?.status === "succeeded",
    );
    expect(h.runCalls).toHaveLength(2);
    expect(h.runCalls[1]?.argv).toEqual(["step1"]);
    const runs = await h.fixture.repo.listWorkOrderRuns("wo-two-step");
    expect(runs.map((run) => run.status)).toEqual(["succeeded", "succeeded"]);
    expect(resourceLeaseCount(h)).toBe(0);
  });

  it("取消未确认工单先复查：确认退出按 cancelled 收口释放租约，未确认则保持租约转 needs_review", async () => {
    harness = createD0Harness();
    const h = harness;
    const group = await h.seedGroup();
    await enqueueSteps(h, group, "wo-cancel-exited", [["step0"]]);
    h.setRunHandler(async () =>
      exitedResult({ processTreeExited: false, runToken: "tok-cancel-exited" }),
    );
    await h.tick(group);
    expect(resourceLeaseCount(h)).toBe(1);

    h.setReconcileHandler(async () => "exited");
    await h.engine.cancelWorkOrder({ groupId: group.groupId, workOrderId: "wo-cancel-exited" });
    await waitFor(
      async () => (await h.fixture.repo.getWorkOrder("wo-cancel-exited"))?.status === "cancelled",
    );
    expect((await h.fixture.repo.listWorkOrderRuns("wo-cancel-exited"))[0]).toMatchObject({
      status: "cancelled",
    });
    expect(resourceLeaseCount(h)).toBe(0);
    expect(h.reconcileCalls).toContain("tok-cancel-exited");

    await enqueueSteps(h, group, "wo-cancel-pending", [["step0"]]);
    h.setRunHandler(async () =>
      exitedResult({ processTreeExited: false, runToken: "tok-cancel-pending" }),
    );
    await h.tick(group);
    expect(resourceLeaseCount(h)).toBe(1);
    h.setReconcileHandler(async () => "still_running");
    await h.engine.cancelWorkOrder({ groupId: group.groupId, workOrderId: "wo-cancel-pending" });
    await waitFor(
      async () =>
        (await h.fixture.repo.getWorkOrder("wo-cancel-pending"))?.status === "needs_review",
    );
    expect(await h.fixture.repo.getWorkOrder("wo-cancel-pending")).toMatchObject({
      status: "needs_review",
      waitingReason: "process_tree_not_exited",
    });
    expect(resourceLeaseCount(h)).toBe(1);
  });

  it("暂停只阻止新步骤与新工单：在途步骤允许收尾，恢复后继续后续步骤与排队工单", async () => {
    harness = createD0Harness();
    const h = harness;
    const group = await h.seedGroup();
    await enqueueSteps(h, group, "wo-pause", [["step0"], ["step1"]]);
    await enqueueSteps(h, group, "wo-queued", [["queued-step"]]);

    let release: ((value: CoordinationIsolationRunResult) => void) | undefined;
    h.setRunHandler(async (input) =>
      input.argv[0] === "step0" && release === undefined
        ? await new Promise<CoordinationIsolationRunResult>((resolve) => {
            release = resolve;
          })
        : exitedResult(),
    );

    await h.tick(group);
    expect(h.runCalls.map((input) => input.argv[0])).toEqual(["step0"]);
    expect(resourceLeaseCount(h)).toBe(1);

    await h.fixture.repo.setGroupPaused(group.groupId, true, "manual", h.now.value);
    // 在途步骤结束：本步成功收尾，但暂停中不启动 step1。
    release?.(exitedResult());
    await waitFor(async () => {
      const runs = await h.fixture.repo.listWorkOrderRuns("wo-pause");
      return runs[0]?.status === "succeeded";
    });
    await h.tick(await h.freshGroup());
    expect(h.runCalls.map((input) => input.argv[0])).toEqual(["step0"]);
    expect(resourceLeaseCount(h)).toBe(0);
    expect(["queued", "waiting_resource"]).toContain(
      (await h.fixture.repo.getWorkOrder("wo-queued"))?.status,
    );

    // 恢复后继续 step1 与排队工单。
    await h.fixture.repo.setGroupPaused(group.groupId, false, null, h.now.value);
    await h.tick(await h.freshGroup());
    await waitFor(async () => {
      const first = await h.fixture.repo.getWorkOrder("wo-pause");
      const second = await h.fixture.repo.getWorkOrder("wo-queued");
      return first?.status === "succeeded" && second?.status === "succeeded";
    });
    expect(h.runCalls.map((input) => input.argv[0])).toEqual(["step0", "step1", "queued-step"]);
    expect(resourceLeaseCount(h)).toBe(0);
  });
});
