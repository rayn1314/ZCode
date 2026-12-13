import { createRequire } from "node:module";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AUTOMATION_CREATE_LIMIT } from "@zcode/shared";
import { AutomationRepo } from "../src/session/automationRepo.js";
import {
  recordAutomationRunOutcomeBestEffort,
  settleAutomationRunTerminalOutcome,
} from "../src/session/automationRunLifecycle.js";

const require = createRequire(import.meta.url);
const { DatabaseSync } = require("node:sqlite") as typeof import("node:sqlite");

const WORKSPACE_PATH = "/work/cleanup-demo";
const NOW = 1_700_000_000_000;

/**
 * 核心契约：已完成的一次性任务在运行真正终态收口后整行被删（含 runs），
 * 释放创建额度；循环/有限次/failed/paused/active 一律保留；存量扫表在初始化时跑一次。
 */
describe("已完成的一次性任务自动清理", () => {
  let tempDir: string;
  let dbPath: string;
  let repo: AutomationRepo;
  const warnings: string[] = [];

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), "zcode-automation-cleanup-"));
    dbPath = join(tempDir, "tasks-index.sqlite");
    repo = new AutomationRepo(dbPath);
    warnings.length = 0;
  });

  afterEach(() => {
    repo.close();
    rmSync(tempDir, { recursive: true, force: true });
  });

  const logWarn = (message: string, error: unknown) => {
    warnings.push(error instanceof Error ? `${message}:${error.message}` : message);
  };

  async function createAutomation(overrides: Record<string, unknown> = {}) {
    return repo.create(
      {
        title: "测试任务",
        cronExpr: "0 9 * * *",
        prompt: "做点什么",
        workspacePath: WORKSPACE_PATH,
        recurring: false,
        ...overrides,
      },
      { nextRunAt: NOW + 60_000 },
    );
  }

  /** 把一行直接改成指定终态（绕过完整调度结算，只构造清理的输入状态）。 */
  function setLifecycle(automationId: string, status: string): void {
    const db = new DatabaseSync(dbPath);
    try {
      db.prepare(
        `UPDATE automations
         SET lifecycle_status = @status,
             enabled = CASE WHEN @status = 'active' THEN 1 ELSE 0 END,
             next_run_at = CASE WHEN @status = 'active' THEN @next_run_at ELSE NULL END
         WHERE automation_id = @id`,
      ).run({ id: automationId, status, next_run_at: NOW + 60_000 });
    } finally {
      db.close();
    }
  }

  async function addRun(automationId: string, runId: string): Promise<void> {
    await repo.ensureRunClaimed({
      runId,
      automationId,
      workspaceKey: WORKSPACE_PATH,
      scheduledAt: NOW,
      trigger: "schedule",
    });
  }

  async function settle(
    automation: Awaited<ReturnType<typeof createAutomation>>,
    outcome: "succeeded" | "failed",
  ) {
    const runId = `${automation.automationId}:manual-cleanup`;
    await addRun(automation.automationId, runId);
    await settleAutomationRunTerminalOutcome({
      runId,
      automationId: automation.automationId,
      workspaceKey: automation.workspaceKey,
      scheduledAt: NOW,
      trigger: "schedule",
      outcome,
      repo,
      logWarn,
    });
  }

  it("一次性任务终态收口后 automations 与 runs 整行被删，20 名额立即释放", async () => {
    const oneShot = await createAutomation();
    await addRun(oneShot.automationId, `${oneShot.automationId}:scheduled-1`);
    await repo.markDispatched(oneShot.automationId, { dispatchedAt: NOW, nextRunAt: null });
    // 前置状态：已 completed，但 turn 还没真正收口前行必须还在（派发瞬间不删）。
    expect((await repo.get(oneShot.automationId))?.lifecycleStatus).toBe("completed");

    // 额度对照组：补满到 20 后清理前创建必须被拒。
    for (let i = 0; i < AUTOMATION_CREATE_LIMIT - 1; i += 1) {
      await createAutomation({ title: `占位 ${i}` });
    }
    await expect(createAutomation({ title: "第 21 个" })).rejects.toThrow(
      /automations may be retained/,
    );

    await settle(oneShot, "succeeded");

    expect(await repo.get(oneShot.automationId)).toBeNull();
    expect(await repo.listRuns(oneShot.automationId)).toEqual([]);
    // 清理只删了目标行，其余 19 行不受影响。
    expect((await repo.list()).length).toBe(AUTOMATION_CREATE_LIMIT - 1);
    // 额度释放：现在能建第 20 个。
    const created = await createAutomation({ title: "释放后新建" });
    expect(created.automationId).toBeTruthy();
  });

  it("循环任务即使 completed 也不清理（含 end_at 到期转 completed）", async () => {
    const recurring = await createAutomation({ recurring: true });
    await addRun(recurring.automationId, `${recurring.automationId}:scheduled-1`);
    setLifecycle(recurring.automationId, "completed");

    await settle(recurring, "succeeded");

    expect((await repo.get(recurring.automationId))?.lifecycleStatus).toBe("completed");
    // 两条：预置的调度 run + settle 兜底建的终态 run；重点是历史一条没被清理误删。
    expect(await repo.listRuns(recurring.automationId)).toHaveLength(2);
    // 全表扫也清不掉它。
    await repo.cleanupCompletedOneShot();
    expect(await repo.get(recurring.automationId)).not.toBeNull();
  });

  it("failed / paused 的一次性任务不清理（restart 只认 failed，信息要留）", async () => {
    const failed = await createAutomation({ title: "失败行" });
    setLifecycle(failed.automationId, "failed");
    const paused = await createAutomation({ title: "暂停行" });
    setLifecycle(paused.automationId, "paused");

    await settle(failed, "failed");
    await repo.cleanupCompletedOneShot(paused.automationId);
    await repo.cleanupCompletedOneShot();

    expect((await repo.get(failed.automationId))?.lifecycleStatus).toBe("failed");
    expect((await repo.get(paused.automationId))?.lifecycleStatus).toBe("paused");
  });

  it("active 的一次性任务（还没到终态收口）不清理，running 回写也不触发", async () => {
    const active = await createAutomation();
    await addRun(active.automationId, `${active.automationId}:scheduled-1`);

    await repo.cleanupCompletedOneShot(active.automationId);
    await recordAutomationRunOutcomeBestEffort({
      runId: `${active.automationId}:scheduled-1`,
      automationId: active.automationId,
      workspaceKey: active.workspaceKey,
      scheduledAt: NOW,
      trigger: "schedule",
      outcome: "running",
      repo,
      logWarn,
    });

    expect((await repo.get(active.automationId))?.lifecycleStatus).toBe("active");
    expect(await repo.listRuns(active.automationId)).toHaveLength(1);
  });

  it("有限次任务（recurring=false、maxRuns=3）跑完保留完成态，不自动删", async () => {
    const finite = await createAutomation({ maxRuns: 3 });
    setLifecycle(finite.automationId, "completed");

    await settle(finite, "succeeded");

    expect((await repo.get(finite.automationId))?.lifecycleStatus).toBe("completed");
  });

  it("清理幂等：重复调用与扫表不报错，返回真实删除数", async () => {
    const oneShot = await createAutomation();
    setLifecycle(oneShot.automationId, "completed");
    await addRun(oneShot.automationId, `${oneShot.automationId}:scheduled-1`);

    await expect(repo.cleanupCompletedOneShot(oneShot.automationId)).resolves.toBe(1);
    await expect(repo.cleanupCompletedOneShot(oneShot.automationId)).resolves.toBe(0);
    await expect(repo.cleanupCompletedOneShot()).resolves.toBe(0);
    await expect(repo.cleanupCompletedOneShot("automation-does-not-exist")).resolves.toBe(0);
    expect(await repo.get(oneShot.automationId)).toBeNull();
    expect(await repo.listRuns(oneShot.automationId)).toEqual([]);
  });

  it("存量扫表：初始化时直接清掉已躺着的 completed 一次性行（新实例 ensureReady 触发）", async () => {
    const stock = await createAutomation({ title: "存量完成行" });
    setLifecycle(stock.automationId, "completed");
    await addRun(stock.automationId, `${stock.automationId}:scheduled-1`);
    const keep = await createAutomation({ title: "进行中的行", recurring: true });

    // 模拟下次进程启动：关掉当前实例，用新实例打开同一库文件。
    repo.close();
    const reopened = new AutomationRepo(dbPath);
    repo = reopened;
    await reopened.ensureReady();

    expect(await reopened.get(stock.automationId)).toBeNull();
    expect(await reopened.listRuns(stock.automationId)).toEqual([]);
    expect(await reopened.get(keep.automationId)).not.toBeNull();
  });

  it("清理失败只记 warn 不抛错：outcome 回写结果不受影响", async () => {
    const oneShot = await createAutomation();
    await addRun(oneShot.automationId, `${oneShot.automationId}:scheduled-1`);
    await repo.markDispatched(oneShot.automationId, { dispatchedAt: NOW, nextRunAt: null });

    const failingRepo = {
      ensureRunClaimed: (params: Parameters<AutomationRepo["ensureRunClaimed"]>[0]) =>
        repo.ensureRunClaimed(params),
      markRunOutcome: (
        runId: string,
        outcome: Parameters<AutomationRepo["markRunOutcome"]>[1],
        error?: string,
      ) => repo.markRunOutcome(runId, outcome, error),
      markRunDispatch: (params: Parameters<AutomationRepo["markRunDispatch"]>[0]) =>
        repo.markRunDispatch(params),
      touchManualClaim: (id: string, key: string) => repo.touchManualClaim(id, key),
      releaseManualClaim: (id: string, key: string) => repo.releaseManualClaim(id, key),
      cleanupCompletedOneShot: async (): Promise<number> => {
        throw new Error("database is locked");
      },
    };

    await expect(
      settleAutomationRunTerminalOutcome({
        runId: `${oneShot.automationId}:scheduled-1`,
        automationId: oneShot.automationId,
        workspaceKey: oneShot.workspaceKey,
        scheduledAt: NOW,
        trigger: "schedule",
        outcome: "succeeded",
        repo: failingRepo,
        logWarn,
      }),
    ).resolves.toBeUndefined();

    // 回写照常落库，清理失败被隔离为 warn，行留给下次收口/扫表重试。
    expect(await repo.getRun(`${oneShot.automationId}:scheduled-1`)).toMatchObject({
      outcome: "succeeded",
    });
    expect(await repo.get(oneShot.automationId)).not.toBeNull();
    expect(warnings.some((line) => line.includes("自动清理已完成的一次性定时任务失败"))).toBe(true);
  });
});
