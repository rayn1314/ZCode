import { describe, expect, it, vi } from "vitest";
import type { ZCodeAutomation, ZCodeAutomationRun, ZCodeOffPeakTask } from "@zcode/shared";
import {
  AUTOMATION_SCHEDULER_MISFIRE_GRACE_MS,
  OFF_PEAK_DISPATCH_RETRY_BASE_MS,
  createAutomationSchedulerLoop,
  type AutomationDispatchRequest,
  type AutomationDispatchResult,
  type AutomationSchedulerLoopDeps,
  type OffPeakDispatchRequest,
  type OffPeakDispatchResult,
} from "../src/session/automationSchedulerLoop.js";
import type { ClaimedManualAutomationRun } from "../src/session/automationRepo.js";

const NOW = 1_700_000_000_000;
const WORKSPACE_PATH = "/work/demo";

function buildAutomation(overrides: Partial<ZCodeAutomation> = {}): ZCodeAutomation {
  return {
    automationId: "automation-1",
    title: "构建巡检",
    cronExpr: "0 9 * * *",
    prompt: "检查构建结果",
    workspaceKey: WORKSPACE_PATH,
    workspacePath: WORKSPACE_PATH,
    locationKind: "local",
    recurring: true,
    runCount: 0,
    enabled: true,
    lifecycleStatus: "active",
    dispatchStatus: "claimed",
    dispatchAttempts: 0,
    nextRunAt: NOW,
    createdAt: NOW,
    updatedAt: NOW,
    ...overrides,
  };
}

function buildOffPeakTask(overrides: Partial<ZCodeOffPeakTask> = {}): ZCodeOffPeakTask {
  return {
    offPeakTaskId: "offpeak-1",
    title: "夜间重构",
    prompt: "整理测试",
    permissionMode: "default",
    modelSelection: { modelId: "model-a" } as ZCodeOffPeakTask["modelSelection"],
    workspaceKey: WORKSPACE_PATH,
    workspacePath: WORKSPACE_PATH,
    status: "queued",
    queuedAt: NOW,
    createdAt: NOW,
    updatedAt: NOW,
    ...overrides,
  };
}

/**
 * 假仓储 + 假执行器 + 假时钟。这里断言的是「循环决定了什么」——认领后派发谁、用什么 runId、
 * 结果回来写哪个状态机方法；真实 SQL 迁移由 automationRepo / offPeakTaskRepo 自己的测试覆盖。
 */
function createHarness() {
  const automationRepo = {
    ensureReady: vi.fn(async () => {}),
    claimDue: vi.fn(async (_now: number) => [] as ZCodeAutomation[]),
    claimManualRuns: vi.fn(async (_now: number) => [] as ClaimedManualAutomationRun[]),
    upsertRunClaimed: vi.fn(async (_params: unknown) => {}),
    getRun: vi.fn(async (_runId: string) => null as ZCodeAutomationRun | null),
    skipAndReschedule: vi.fn(async (_params: unknown) => {}),
    get: vi.fn(async (_automationId: string) => null as ZCodeAutomation | null),
    markRunDispatch: vi.fn(async (_params: unknown) => {}),
    markDispatched: vi.fn(async (_automationId: string, _options: unknown) => {}),
    markDispatchFailed: vi.fn(async (_automationId: string, _options: unknown) => {}),
    markManualRunDispatched: vi.fn(async (_params: unknown) => true),
    releaseClaim: vi.fn(async (_automationId: string) => {}),
    releaseManualClaim: vi.fn(async (_automationId: string, _workspaceKey: string) => {}),
  };
  const offPeakRepo = {
    claimDue: vi.fn(async (_now: number) => [] as ZCodeOffPeakTask[]),
    releaseClaim: vi.fn(async (_offPeakTaskId: string, _options?: unknown) => {}),
    markRunning: vi.fn(async (_offPeakTaskId: string, _options: unknown) => null),
    markTerminal: vi.fn(async (_offPeakTaskId: string, _options: unknown) => null),
    countActive: vi.fn(async () => 0),
    recoverInterrupted: vi.fn(async (_now: number) => 0),
  };
  const executor = {
    dispatchAutomation: vi.fn(
      async (_request: AutomationDispatchRequest) => ({ ok: true }) as AutomationDispatchResult,
    ),
    dispatchOffPeakTask: vi.fn(
      async (_request: OffPeakDispatchRequest) => ({ ok: true }) as OffPeakDispatchResult,
    ),
  };
  const logs: string[] = [];
  const deps = {
    automationRepo,
    offPeakRepo,
    executor,
    log: (level: string, message: string) => {
      logs.push(`${level}:${message}`);
    },
    now: () => NOW,
  } as unknown as AutomationSchedulerLoopDeps;

  return { deps, automationRepo, offPeakRepo, executor, logs };
}

describe("automation scheduler loop tick", () => {
  it("派发认领到的任务，runId 固定为 automationId:计划时刻", async () => {
    const { deps, automationRepo, executor } = createHarness();
    const automation = buildAutomation({ nextRunAt: NOW - 1_000 });
    automationRepo.claimDue.mockResolvedValueOnce([automation]);
    automationRepo.getRun.mockResolvedValueOnce(null);

    const loop = createAutomationSchedulerLoop(deps);
    await loop.runTick();
    await loop.idle();

    expect(automationRepo.upsertRunClaimed).toHaveBeenCalledWith({
      runId: `automation-1:${NOW - 1_000}`,
      automationId: "automation-1",
      workspaceKey: WORKSPACE_PATH,
      scheduledAt: NOW - 1_000,
      trigger: "schedule",
    });
    expect(executor.dispatchAutomation).toHaveBeenCalledTimes(1);
    expect(executor.dispatchAutomation.mock.calls[0]?.[0]).toMatchObject({
      runId: `automation-1:${NOW - 1_000}`,
      trigger: "schedule",
      automation: { automationId: "automation-1" },
    });
  });

  it("没有到期任务时不派发、不写 run 台账", async () => {
    const { deps, automationRepo, executor } = createHarness();

    const loop = createAutomationSchedulerLoop(deps);
    await loop.runTick();
    await loop.idle();

    expect(automationRepo.claimDue).toHaveBeenCalledWith(NOW);
    expect(automationRepo.upsertRunClaimed).not.toHaveBeenCalled();
    expect(executor.dispatchAutomation).not.toHaveBeenCalled();
    expect(executor.dispatchOffPeakTask).not.toHaveBeenCalled();
  });

  it("超过 misfire 宽限的一次性任务记 skipped 并进入终态，不派发", async () => {
    const { deps, automationRepo, executor } = createHarness();
    const missedAt = NOW - AUTOMATION_SCHEDULER_MISFIRE_GRACE_MS - 1;
    const automation = buildAutomation({
      recurring: false,
      maxRuns: 1,
      nextRunAt: missedAt,
    });
    automationRepo.claimDue.mockResolvedValueOnce([automation]);

    const loop = createAutomationSchedulerLoop(deps);
    await loop.runTick();
    await loop.idle();

    expect(automationRepo.skipAndReschedule).toHaveBeenCalledWith({
      automationId: "automation-1",
      runId: `automation-1:${missedAt}`,
      workspaceKey: WORKSPACE_PATH,
      scheduledAt: missedAt,
      reason: "computer_asleep_or_app_not_running",
      nextRunAt: null,
      finalize: true,
    });
    expect(executor.dispatchAutomation).not.toHaveBeenCalled();
  });

  it("宽限内到点照常派发（不误判成 misfire）", async () => {
    const { deps, automationRepo, executor } = createHarness();
    const automation = buildAutomation({
      nextRunAt: NOW - AUTOMATION_SCHEDULER_MISFIRE_GRACE_MS + 1_000,
    });
    automationRepo.claimDue.mockResolvedValueOnce([automation]);

    const loop = createAutomationSchedulerLoop(deps);
    await loop.runTick();
    await loop.idle();

    expect(automationRepo.skipAndReschedule).not.toHaveBeenCalled();
    expect(executor.dispatchAutomation).toHaveBeenCalledTimes(1);
  });

  it("catchUpMissed 的任务超过宽限也照常补跑，runId 仍是原计划时刻", async () => {
    const { deps, automationRepo, executor, logs } = createHarness();
    const missedAt = NOW - 30 * 60_000;
    const automation = buildAutomation({ catchUpMissed: true, nextRunAt: missedAt });
    automationRepo.claimDue.mockResolvedValueOnce([automation]);

    const loop = createAutomationSchedulerLoop(deps);
    await loop.runTick();
    await loop.idle();

    expect(automationRepo.skipAndReschedule).not.toHaveBeenCalled();
    expect(executor.dispatchAutomation.mock.calls[0]?.[0]).toMatchObject({
      runId: `automation-1:${missedAt}`,
    });
    expect(logs.some((entry) => entry.includes("catch-up missed window"))).toBe(true);
  });

  it("同一个计划时刻重复被认领时复用同一个 runId（幂等边界不漂移）", async () => {
    const { deps, automationRepo, executor } = createHarness();
    const automation = buildAutomation({ nextRunAt: NOW - 1_000 });
    automationRepo.claimDue.mockResolvedValue([automation]);

    const loop = createAutomationSchedulerLoop(deps);
    await loop.runTick();
    await loop.idle();
    await loop.runTick();
    await loop.idle();

    const runIds = automationRepo.upsertRunClaimed.mock.calls.map(
      (call) => (call[0] as { runId: string }).runId,
    );
    expect(runIds).toEqual([`automation-1:${NOW - 1_000}`, `automation-1:${NOW - 1_000}`]);
    const dispatchedRunIds = executor.dispatchAutomation.mock.calls.map((call) => call[0].runId);
    expect(dispatchedRunIds).toEqual([
      `automation-1:${NOW - 1_000}`,
      `automation-1:${NOW - 1_000}`,
    ]);
  });

  it("transient 失败写退避，permanent 失败直接进冷却", async () => {
    const { deps, automationRepo, executor } = createHarness();
    const automation = buildAutomation({ nextRunAt: NOW - 1_000 });
    automationRepo.claimDue.mockResolvedValueOnce([automation]);
    executor.dispatchAutomation.mockResolvedValueOnce({
      ok: false,
      failureKind: "transient",
      error: "no local host available",
    });
    automationRepo.get.mockResolvedValue(automation);

    const loop = createAutomationSchedulerLoop(deps);
    await loop.runTick();
    await loop.idle();

    expect(automationRepo.markRunDispatch).toHaveBeenCalledWith({
      runId: `automation-1:${NOW - 1_000}`,
      dispatchStatus: "failed_to_dispatch",
      error: "no local host available",
    });
    expect(automationRepo.markDispatchFailed).toHaveBeenCalledWith(
      "automation-1",
      expect.objectContaining({ kind: "transient", error: "no local host available" }),
    );

    const permanentHarness = createHarness();
    permanentHarness.automationRepo.claimDue.mockResolvedValueOnce([automation]);
    permanentHarness.automationRepo.get.mockResolvedValue(automation);
    permanentHarness.executor.dispatchAutomation.mockResolvedValueOnce({
      ok: false,
      failureKind: "permanent",
      error: "invalid schedule target",
    });
    const permanentLoop = createAutomationSchedulerLoop(permanentHarness.deps);
    await permanentLoop.runTick();
    await permanentLoop.idle();

    expect(permanentHarness.automationRepo.markDispatchFailed).toHaveBeenCalledWith(
      "automation-1",
      expect.objectContaining({ kind: "permanent" }),
    );
  });

  it("派发成功推进 automation 节奏，manual 只推进 run 台账并保留 claim", async () => {
    const { deps, automationRepo } = createHarness();
    const automation = buildAutomation({ nextRunAt: NOW - 1_000 });
    automationRepo.claimDue.mockResolvedValueOnce([automation]);
    automationRepo.get.mockResolvedValue(automation);

    const loop = createAutomationSchedulerLoop(deps);
    await loop.runTick();
    await loop.idle();

    expect(automationRepo.markRunDispatch).toHaveBeenCalledWith(
      expect.objectContaining({ dispatchStatus: "dispatched" }),
    );
    expect(automationRepo.markDispatched).toHaveBeenCalledWith(
      "automation-1",
      expect.objectContaining({ dispatchedAt: NOW }),
    );

    const manualHarness = createHarness();
    const run: ZCodeAutomationRun = {
      runId: "automation-2:manual:run-1",
      automationId: "automation-2",
      workspaceKey: WORKSPACE_PATH,
      trigger: "manual",
      dispatchStatus: "claimed",
      attempts: 1,
      createdAt: NOW,
      updatedAt: NOW,
    };
    manualHarness.automationRepo.claimManualRuns.mockResolvedValueOnce([
      { automation: buildAutomation({ automationId: "automation-2" }), run },
    ]);
    manualHarness.executor.dispatchAutomation.mockResolvedValueOnce({
      ok: true,
      sessionId: "session-1",
    });

    const manualLoop = createAutomationSchedulerLoop(manualHarness.deps);
    await manualLoop.runTick();
    await manualLoop.idle();

    expect(manualHarness.automationRepo.markManualRunDispatched).toHaveBeenCalledWith({
      runId: "automation-2:manual:run-1",
      sessionId: "session-1",
      dispatchedAt: NOW,
    });
    expect(manualHarness.automationRepo.markDispatched).not.toHaveBeenCalled();
    expect(manualHarness.automationRepo.releaseManualClaim).not.toHaveBeenCalled();
  });

  it("manual 派发失败释放 single-flight 锁", async () => {
    const { deps, automationRepo, executor } = createHarness();
    const run: ZCodeAutomationRun = {
      runId: "automation-2:manual:run-2",
      automationId: "automation-2",
      workspaceKey: WORKSPACE_PATH,
      trigger: "manual",
      dispatchStatus: "claimed",
      attempts: 1,
      createdAt: NOW,
      updatedAt: NOW,
    };
    automationRepo.claimManualRuns.mockResolvedValueOnce([
      { automation: buildAutomation({ automationId: "automation-2" }), run },
    ]);
    executor.dispatchAutomation.mockResolvedValueOnce({ ok: false, error: "host rejected" });

    const loop = createAutomationSchedulerLoop(deps);
    await loop.runTick();
    await loop.idle();

    expect(automationRepo.releaseManualClaim).toHaveBeenCalledWith("automation-2", WORKSPACE_PATH);
    expect(automationRepo.markDispatchFailed).not.toHaveBeenCalled();
  });

  it("off-peak 派发成功后按 running 收口；transient 失败写进程内退避并释放认领", async () => {
    const { deps, offPeakRepo, executor } = createHarness();
    const task = buildOffPeakTask();
    offPeakRepo.claimDue.mockResolvedValueOnce([task]);
    offPeakRepo.markRunning.mockResolvedValueOnce(task);

    const loop = createAutomationSchedulerLoop(deps);
    await loop.runTick();
    await loop.idle();

    expect(executor.dispatchOffPeakTask).toHaveBeenCalledWith({
      task,
      modelSelection: task.modelSelection,
    });
    expect(offPeakRepo.markRunning).toHaveBeenCalledWith(
      "offpeak-1",
      expect.objectContaining({ startedAt: NOW }),
    );

    const retryHarness = createHarness();
    retryHarness.offPeakRepo.claimDue.mockResolvedValueOnce([task]);
    retryHarness.executor.dispatchOffPeakTask.mockResolvedValueOnce({
      ok: false,
      failureKind: "transient",
      error: "no local host available",
    });
    const retryLoop = createAutomationSchedulerLoop(retryHarness.deps);
    await retryLoop.runTick();
    await retryLoop.idle();

    expect(retryHarness.offPeakRepo.releaseClaim).toHaveBeenCalledWith(
      "offpeak-1",
      expect.objectContaining({ error: "no local host available", now: NOW }),
    );

    // 退避窗口内再次被认领：立即释放认领、不再派发（这是进程内退避表的唯一作用）。
    retryHarness.offPeakRepo.claimDue.mockResolvedValueOnce([task]);
    await retryLoop.runTick();
    await retryLoop.idle();
    expect(retryHarness.executor.dispatchOffPeakTask).toHaveBeenCalledTimes(1);
    expect(retryHarness.offPeakRepo.releaseClaim).toHaveBeenLastCalledWith("offpeak-1", {
      now: NOW,
    });
    expect(OFF_PEAK_DISPATCH_RETRY_BASE_MS).toBe(30_000);
  });

  it("off-peak 确定性失败直接终态，不缺模型的任务释放认领并告警", async () => {
    const { deps, offPeakRepo, executor } = createHarness();
    const task = buildOffPeakTask();
    offPeakRepo.claimDue.mockResolvedValueOnce([task]);
    executor.dispatchOffPeakTask.mockResolvedValueOnce({
      ok: false,
      failureKind: "permanent",
      error: "credential missing",
    });

    const loop = createAutomationSchedulerLoop(deps);
    await loop.runTick();
    await loop.idle();

    expect(offPeakRepo.markTerminal).toHaveBeenCalledWith(
      "offpeak-1",
      expect.objectContaining({ status: "failed", dispatchError: "credential missing" }),
    );

    const missingSelection = createHarness();
    const brokenTask = buildOffPeakTask({ modelSelection: undefined });
    missingSelection.offPeakRepo.claimDue.mockResolvedValueOnce([brokenTask]);
    const brokenLoop = createAutomationSchedulerLoop(missingSelection.deps);
    await brokenLoop.runTick();
    await brokenLoop.idle();

    expect(missingSelection.offPeakRepo.releaseClaim).toHaveBeenCalledWith("offpeak-1", {
      now: NOW,
    });
    expect(missingSelection.executor.dispatchOffPeakTask).not.toHaveBeenCalled();
  });

  it("dispose 释放本进程在途认领与 off-peak 认领", async () => {
    const { deps, automationRepo, offPeakRepo, executor } = createHarness();
    automationRepo.claimDue.mockResolvedValueOnce([buildAutomation({ nextRunAt: NOW - 1_000 })]);
    offPeakRepo.claimDue.mockResolvedValueOnce([buildOffPeakTask()]);
    // 派发结果永不回流：认领必须停留在途，由 dispose 释放。
    executor.dispatchAutomation.mockReturnValue(new Promise(() => {}));
    executor.dispatchOffPeakTask.mockReturnValue(new Promise(() => {}));

    const loop = createAutomationSchedulerLoop(deps);
    await loop.runTick();
    await loop.dispose();

    expect(automationRepo.releaseClaim).toHaveBeenCalledWith("automation-1");
    expect(offPeakRepo.releaseClaim).toHaveBeenCalledWith("offpeak-1");
  });
});
