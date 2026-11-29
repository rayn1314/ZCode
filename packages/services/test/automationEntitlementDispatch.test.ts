import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ModelSelection, ZCodeAutomation } from "@zcode/shared";
import {
  ENTITLEMENT_ACTIVATION_GRACE_MS,
  ENTITLEMENT_RECHECK_MS,
  MAX_ENTITLEMENT_WAIT_MS,
} from "../src/session/automationSchedulerLoop.js";
import { AutomationRepo } from "../src/session/automationRepo.js";
import {
  AutomationModelEffectiveLaterError,
  AUTOMATION_MODEL_EFFECTIVE_LATER_ERROR_CODE,
} from "../src/session/automationErrors.js";
import {
  resolveAutomationDispatchEntitlement,
  resolveAutomationSubmissionModelSelection,
} from "../src/session/automationModelSelection.js";
import { createAutomationSchedulerLoop } from "../src/session/automationSchedulerLoop.js";
import { sealDataRoot, type SealedDataRoot } from "./helpers/sealedDataRoot.js";

const START = 1_700_000_000_000;
const WORKSPACE_PATH = "/work/demo";
const SELECTION: ModelSelection = {
  providerId: "zcode-start-plan",
  modelId: "glm-5.3-flash",
  options: { reasoningLevel: "high" },
};

/** 生效时刻（Unix 秒）：默认在 START 之后 1 小时，任务时刻早于生效点的标准场景。 */
const EFFECTIVE_AT_SEC = Math.floor(START / 1000) + 3600;

/**
 * P2「到点未生效顺延等待」的行为面：预检 defer → 等待态（不计失败、不建 run 行）→
 * 生效点唤醒补跑。循环用假执行器脚本化预检结果，仓储用真实 sqlite 断言落库语义。
 */
/** 两个 describe 共用一组清理夹具：先关库再销毁密封数据根。 */
const sealedRoots: SealedDataRoot[] = [];
const repos: AutomationRepo[] = [];

afterEach(async () => {
  for (const repo of repos.splice(0).reverse()) repo.close();
  for (const sealed of sealedRoots.splice(0).reverse()) {
    await sealed[Symbol.asyncDispose]();
  }
});

async function openSealedRepo(prefix: string, claimerId = "claimer-a"): Promise<AutomationRepo> {
  const sealed = await sealDataRoot(prefix);
  sealedRoots.push(sealed);
  const repo = new AutomationRepo(join(sealed.baseDir, "tasks-index.sqlite"), 5000, claimerId);
  repos.push(repo);
  return repo;
}

describe("automation 派发预检与等待", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  /** 真实仓储 + 脚本化预检的循环夹具；时间由测试推进，不启动轮询定时器。 */
  async function createHarness(options: {
    preflight: (request: {
      automation: ZCodeAutomation;
    }) => Promise<
      | { ok: true; selection: ModelSelection }
      | { ok: false; kind: "defer"; effectiveAt: number; reason: string }
      | { ok: false; kind: "transient" | "permanent"; error: string }
    >;
    currentTime?: number;
  }) {
    const repo = await openSealedRepo("zcode-automation-entitlement-");
    let currentTime = options.currentTime ?? START;
    const dispatchAutomation = vi.fn(async () => ({ ok: true as const, sessionId: "session-1" }));
    const preflightAutomation = vi.fn(options.preflight);
    const logs: string[] = [];
    const loop = createAutomationSchedulerLoop({
      automationRepo: repo,
      executor: { dispatchAutomation, preflightAutomation },
      log: (level, message) => logs.push(`${level}:${message}`),
      now: () => currentTime,
    });
    return {
      repo,
      loop,
      dispatchAutomation,
      preflightAutomation,
      logs,
      advance(ms: number) {
        currentTime += ms;
      },
      get now(): number {
        return currentTime;
      },
    };
  }

  async function seedDueAutomation(
    repo: AutomationRepo,
    overrides: Partial<Parameters<AutomationRepo["create"]>[0]> = {},
    nextRunAt = START - 1_000,
  ) {
    return repo.create(
      {
        title: "套餐巡检",
        cronExpr: "0 9 * * *",
        prompt: "检查构建结果",
        workspacePath: WORKSPACE_PATH,
        recurring: false,
        ...overrides,
      },
      { nextRunAt },
    );
  }

  it("预检 defer：一次性任务进入 waiting_entitlement，顺延到生效时刻且不计失败", async () => {
    const h = await createHarness({
      preflight: async () => ({
        ok: false,
        kind: "defer",
        effectiveAt: EFFECTIVE_AT_SEC,
        reason: "start-plan-effective-later",
      }),
    });
    const created = await seedDueAutomation(h.repo);
    await h.loop.runTick();

    const row = await h.repo.get(created.automationId);
    expect(row).toMatchObject({
      dispatchStatus: "waiting_entitlement",
      nextRunAt: EFFECTIVE_AT_SEC * 1000,
      dispatchAttempts: 0,
    });
    expect(row?.retryAt).toBeUndefined();
    expect(row?.lastError).toBeUndefined();
    // defer 已释放认领（running 复位为 0）：同一 owner 的二次 defer 不再命中，changes=0。
    await expect(
      h.repo.deferDispatchUntil({
        automationId: created.automationId,
        nextRunAt: EFFECTIVE_AT_SEC * 1000,
        reason: "entitlement-pending",
        now: h.now,
      }),
    ).resolves.toBe(false);
    // 等待不产生 run 行：同一 automation 的 run 台账只在真正派发前落（幂等边界不变）。
    expect(await h.repo.getRun(`${created.automationId}:${START - 1_000}`)).toBeNull();
    expect(h.dispatchAutomation).not.toHaveBeenCalled();
    expect(h.preflightAutomation).toHaveBeenCalledTimes(1);
  });

  it("等待跨休眠：生效点唤醒保留等待标记并补跑一次（不按 misfire 终结）", async () => {
    const h = await createHarness({
      preflight: vi
        .fn()
        .mockResolvedValueOnce({
          ok: false,
          kind: "defer",
          effectiveAt: EFFECTIVE_AT_SEC,
          reason: "start-plan-effective-later",
        })
        .mockResolvedValue({ ok: true, selection: SELECTION }),
    });
    const created = await seedDueAutomation(h.repo);
    await h.loop.runTick();
    expect((await h.repo.get(created.automationId))?.dispatchStatus).toBe("waiting_entitlement");

    // App 睡过生效点 6 分钟（超出 misfire 宽限）：等待型任务按「补跑」语义唤醒，不记 skipped。
    h.advance(EFFECTIVE_AT_SEC * 1000 - h.now + 6 * 60_000);
    await h.loop.runTick();
    await h.loop.idle();

    expect(h.preflightAutomation).toHaveBeenCalledTimes(2);
    const runId = `${created.automationId}:${EFFECTIVE_AT_SEC * 1000}`;
    const run = await h.repo.getRun(runId);
    // runId 的计划时刻取生效时刻（resolveScheduledAt），不是已被顺延掉的原始触发时刻。
    expect(run?.scheduledAt).toBe(EFFECTIVE_AT_SEC * 1000);
    expect(run?.modelSelection).toEqual(SELECTION);
    expect(h.dispatchAutomation).toHaveBeenCalledTimes(1);
    expect(h.dispatchAutomation.mock.calls[0]?.[0]).toMatchObject({
      runId,
      modelSelection: SELECTION,
    });
    // 派发成功：一次性任务随之进入终态。
    const row = await h.repo.get(created.automationId);
    expect(row?.lifecycleStatus).toBe("completed");
    expect(row?.runCount).toBe(1);
  });

  it("到生效点仍 pending：激活宽限内按重检档顺延，不计失败次数", async () => {
    const lateEffectiveAt = Math.floor((START - 60_000) / 1000);
    const h = await createHarness({
      preflight: async () => ({
        ok: false,
        kind: "defer",
        effectiveAt: lateEffectiveAt,
        reason: "start-plan-effective-later",
      }),
      currentTime: START,
    });
    const created = await seedDueAutomation(h.repo);
    await h.loop.runTick();

    const row = await h.repo.get(created.automationId);
    expect(row?.dispatchStatus).toBe("waiting_entitlement");
    expect(row?.nextRunAt).toBe(h.now + ENTITLEMENT_RECHECK_MS);
    expect(row?.dispatchAttempts).toBe(0);
    expect(await h.repo.getRun(`${created.automationId}:${START - 1_000}`)).toBeNull();

    // 重检档到期后仍 pending：继续顺延 2 分钟，宽限窗口从生效时刻起算。
    h.advance(ENTITLEMENT_RECHECK_MS);
    await h.loop.runTick();
    const rechecked = await h.repo.get(created.automationId);
    expect(rechecked?.dispatchStatus).toBe("waiting_entitlement");
    expect(rechecked?.nextRunAt).toBe(h.now + ENTITLEMENT_RECHECK_MS);
    expect(rechecked?.dispatchAttempts).toBe(0);
  });

  it("超过激活宽限仍 pending：permanent 终态并写明诊断", async () => {
    const lateEffectiveAt = Math.floor((START - ENTITLEMENT_ACTIVATION_GRACE_MS - 60_000) / 1000);
    const h = await createHarness({
      preflight: async () => ({
        ok: false,
        kind: "defer",
        effectiveAt: lateEffectiveAt,
        reason: "start-plan-effective-later",
      }),
    });
    const created = await seedDueAutomation(h.repo);
    await h.loop.runTick();

    const row = await h.repo.get(created.automationId);
    expect(row?.lifecycleStatus).toBe("failed");
    expect(row?.dispatchStatus).toBe("failed_to_dispatch");
    expect(row?.enabled).toBe(false);
    expect(row?.lastError).toContain("仍未生效");
    expect(h.dispatchAutomation).not.toHaveBeenCalled();
  });

  it("任务截止早于套餐生效：立即 permanent，不进入等待（一次性）", async () => {
    const h = await createHarness({
      preflight: async () => ({
        ok: false,
        kind: "defer",
        effectiveAt: EFFECTIVE_AT_SEC,
        reason: "start-plan-effective-later",
      }),
    });
    const created = await seedDueAutomation(h.repo, {
      endAt: EFFECTIVE_AT_SEC * 1000 - 60_000,
    });
    await h.loop.runTick();

    const row = await h.repo.get(created.automationId);
    expect(row?.lifecycleStatus).toBe("failed");
    expect(row?.dispatchStatus).toBe("failed_to_dispatch");
    expect(row?.lastError).toContain("晚于任务截止时间");
    expect(row?.dispatchStatus).not.toBe("waiting_entitlement");
  });

  it("等待超过 30 天上限：permanent，防止异常快照挂死任务", async () => {
    const farEffectiveAt = Math.floor((START + MAX_ENTITLEMENT_WAIT_MS + 86_400_000) / 1000);
    const h = await createHarness({
      preflight: async () => ({
        ok: false,
        kind: "defer",
        effectiveAt: farEffectiveAt,
        reason: "start-plan-effective-later",
      }),
    });
    const created = await seedDueAutomation(h.repo);
    await h.loop.runTick();

    const row = await h.repo.get(created.automationId);
    expect(row?.lifecycleStatus).toBe("failed");
    expect(row?.lastError).toContain("上限");
    expect(row?.dispatchStatus).not.toBe("waiting_entitlement");
  });

  it("重复任务不进入等待：本轮记 skipped (entitlement-pending) 并推进下一周期", async () => {
    const h = await createHarness({
      preflight: async () => ({
        ok: false,
        kind: "defer",
        effectiveAt: EFFECTIVE_AT_SEC,
        reason: "start-plan-effective-later",
      }),
    });
    const created = await seedDueAutomation(h.repo, { recurring: true });
    await h.loop.runTick();

    const row = await h.repo.get(created.automationId);
    expect(row?.dispatchStatus).toBe("idle");
    expect(row?.dispatchAttempts).toBe(0);
    expect(row?.lastError).toBeUndefined();
    expect(row?.nextRunAt).toBeGreaterThan(h.now);
    const runs = await h.repo.listRuns(created.automationId);
    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatchObject({ dispatchStatus: "skipped", error: "entitlement-pending" });
    expect(h.dispatchAutomation).not.toHaveBeenCalled();
  });

  it("重复任务截止早于生效时间：permanent 终态", async () => {
    const h = await createHarness({
      preflight: async () => ({
        ok: false,
        kind: "defer",
        effectiveAt: EFFECTIVE_AT_SEC,
        reason: "start-plan-effective-later",
      }),
    });
    const created = await seedDueAutomation(h.repo, {
      recurring: true,
      endAt: EFFECTIVE_AT_SEC * 1000 - 60_000,
    });
    await h.loop.runTick();
    expect((await h.repo.get(created.automationId))?.lifecycleStatus).toBe("failed");
  });

  it("预检 transient 失败不建 run 行，按既有退避计数；permanent 直接终态", async () => {
    const h = await createHarness({
      preflight: async () => ({ ok: false, kind: "transient", error: "preflight timed out" }),
    });
    const created = await seedDueAutomation(h.repo);
    await h.loop.runTick();

    let row = await h.repo.get(created.automationId);
    expect(row?.dispatchStatus).toBe("failed_to_dispatch");
    expect(row?.dispatchAttempts).toBe(1);
    expect(row?.retryAt).toBeGreaterThan(h.now);
    expect(await h.repo.getRun(`${created.automationId}:${START - 1_000}`)).toBeNull();

    const permanentHarness = await createHarness({
      preflight: async () => ({
        ok: false,
        kind: "permanent",
        error: "Automation 模型选择不可用，请重新选择模型与思考档位",
      }),
    });
    const permanentCreated = await seedDueAutomation(permanentHarness.repo);
    await permanentHarness.loop.runTick();
    const permanentRow = await permanentHarness.repo.get(permanentCreated.automationId);
    expect(permanentRow?.lifecycleStatus).toBe("failed");
    expect(permanentRow?.dispatchAttempts).toBe(0);
    expect(
      await permanentHarness.repo.getRun(`${permanentCreated.automationId}:${START - 1_000}`),
    ).toBeNull();
  });

  it("已有 run 台账的重试跳过预检，按固定 run.modelSelection 派发", async () => {
    const h = await createHarness({
      preflight: async () => ({ ok: true, selection: SELECTION }),
    });
    const created = await seedDueAutomation(h.repo);
    // 首轮：预检 ok → 建 run 行并派发；派发结果按 transient 失败结算（attempts=1）。
    (h.dispatchAutomation as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
      ok: false,
      failureKind: "transient",
      error: "no local host available",
    });
    await h.loop.runTick();
    await h.loop.idle();
    expect(h.preflightAutomation).toHaveBeenCalledTimes(1);

    // 重试轮：预检不再被调用，固定执行事实复用 run.modelSelection。
    h.advance(60_000);
    await h.loop.runTick();
    await h.loop.idle();

    expect(h.preflightAutomation).toHaveBeenCalledTimes(1);
    expect(h.dispatchAutomation).toHaveBeenCalledTimes(2);
    expect(h.dispatchAutomation.mock.calls[1]?.[0]).toMatchObject({
      runId: `${created.automationId}:${START - 1_000}`,
      modelSelection: SELECTION,
    });
  });

  it("旧宿主未实现 preflight：视为 ok，行为与无预检一致", async () => {
    const repo = await openSealedRepo("zcode-automation-entitlement-");
    const dispatchAutomation = vi.fn(async () => ({ ok: true as const }));
    const loop = createAutomationSchedulerLoop({
      automationRepo: repo,
      executor: { dispatchAutomation },
      log: () => {},
      now: () => START,
    });
    const created = await seedDueAutomation(repo);
    await loop.runTick();
    await loop.idle();

    expect(dispatchAutomation).toHaveBeenCalledTimes(1);
    expect(await repo.getRun(`${created.automationId}:${START - 1_000}`)).not.toBeNull();
    expect((await repo.get(created.automationId))?.dispatchStatus).toBe("dispatched");
  });

  it("deferDispatchUntil 只清理本实例持有的认领（owner 守卫）", async () => {
    const sealedOwner = await sealDataRoot("zcode-automation-defer-owner-");
    sealedRoots.push(sealedOwner);
    const dbPath = join(sealedOwner.baseDir, "tasks-index.sqlite");
    const a = new AutomationRepo(dbPath, 5000, "claimer-a");
    const b = new AutomationRepo(dbPath, 5000, "claimer-b");
    repos.push(a, b);
    const created = await a.create(
      {
        title: "套餐巡检",
        cronExpr: "0 9 * * *",
        prompt: "检查构建结果",
        workspacePath: WORKSPACE_PATH,
        recurring: false,
      },
      { nextRunAt: START - 1_000 },
    );
    await a.claimDue(START);

    // 别的实例没有认领：changes=0，不得覆盖他人状态。
    await expect(
      b.deferDispatchUntil({
        automationId: created.automationId,
        nextRunAt: EFFECTIVE_AT_SEC * 1000,
        reason: "entitlement-pending",
        now: START,
      }),
    ).resolves.toBe(false);
    // a 的同 owner defer 成功，反证 b 失败时认领确实在 a 手上（running=1 且 owner 不匹配）。
    expect(await a.get(created.automationId)).toMatchObject({
      dispatchStatus: "claimed",
      nextRunAt: START - 1_000,
      retryAt: undefined,
    });

    await expect(
      a.deferDispatchUntil({
        automationId: created.automationId,
        nextRunAt: EFFECTIVE_AT_SEC * 1000,
        reason: "entitlement-pending",
        now: START,
      }),
    ).resolves.toBe(true);
    // defer 成功后行进入等待态；认领锁是否释放用「再 defer 返回 false」验证（running 已复位）。
    expect(await a.get(created.automationId)).toMatchObject({
      dispatchStatus: "waiting_entitlement",
      nextRunAt: EFFECTIVE_AT_SEC * 1000,
      retryAt: undefined,
      lastError: undefined,
    });
    await expect(
      a.deferDispatchUntil({
        automationId: created.automationId,
        nextRunAt: EFFECTIVE_AT_SEC * 2000,
        reason: "entitlement-pending",
        now: START,
      }),
    ).resolves.toBe(false);
  });

  it("claimDue 在 waiting_entitlement + next_run_at 下正确唤醒并保留等待标记", async () => {
    const repo = await openSealedRepo("zcode-automation-entitlement-");
    const created = await seedDueAutomation(repo);
    await repo.claimDue(START);
    await expect(
      repo.deferDispatchUntil({
        automationId: created.automationId,
        nextRunAt: EFFECTIVE_AT_SEC * 1000,
        reason: "entitlement-pending",
        now: START,
      }),
    ).resolves.toBe(true);

    // 生效点前不唤醒；到点唤醒且返回对象保留 waiting_entitlement（循环据此跳过 misfire）。
    expect(await repo.claimDue(EFFECTIVE_AT_SEC * 1000 - 1_000)).toEqual([]);
    const woken = await repo.claimDue(EFFECTIVE_AT_SEC * 1000 + 1_000);
    expect(woken.map((row) => row.automationId)).toEqual([created.automationId]);
    expect(woken[0]?.dispatchStatus).toBe("waiting_entitlement");
    // 唤醒即占用认领锁：立刻再认领不会重复返回同一行。
    expect(await repo.claimDue(EFFECTIVE_AT_SEC * 1000 + 2_000)).toEqual([]);
  });
});

describe("resolveAutomationDispatchEntitlement（预检解析口径）", () => {
  function buildService(
    view:
      | {
          selectionIssue?: string;
          effectiveAt?: number;
          effectiveSelection?: ModelSelection | null;
          preferredSelection?: ModelSelection | null;
        }
      | { throws: unknown },
  ) {
    return {
      getView:
        "throws" in view
          ? vi.fn(async () => {
              throw view.throws;
            })
          : vi.fn(async () => view),
    };
  }

  it("命中 start-plan-effective-later 返回 defer 并携带 Unix 秒生效时刻", async () => {
    const { repo, automationId } = await openEntitlementRepo({ selection: SELECTION });
    const service = buildService({
      selectionIssue: "start-plan-effective-later",
      effectiveAt: EFFECTIVE_AT_SEC,
      effectiveSelection: null,
    });
    await expect(
      resolveAutomationDispatchEntitlement({
        automationId,
        workspaceKey: WORKSPACE_PATH,
        repo,
        modelSelectionService: service,
      }),
    ).resolves.toEqual({
      ok: false,
      kind: "defer",
      effectiveAt: EFFECTIVE_AT_SEC,
      reason: "start-plan-effective-later",
    });
  });

  it("SQL 显式跟随 Workspace 时取 Host preferred，与派发同源", async () => {
    const { repo, automationId } = await openEntitlementRepo({ selection: undefined });
    const preferred: ModelSelection = {
      providerId: "zcode",
      modelId: "glm-5",
      options: { reasoningLevel: "high" },
    };
    const service = buildService({ preferredSelection: preferred });
    await expect(
      resolveAutomationDispatchEntitlement({
        automationId,
        workspaceKey: WORKSPACE_PATH,
        repo,
        modelSelectionService: service,
      }),
    ).resolves.toEqual({ ok: true, selection: preferred });
  });

  it("其余选择问题按 permanent；getView 异常按 transient；持久层读取损坏按 permanent", async () => {
    const broken = await openEntitlementRepo({ brokenSelection: true });
    const brokenService = buildService({});
    await expect(
      resolveAutomationDispatchEntitlement({
        automationId: broken.automationId,
        workspaceKey: WORKSPACE_PATH,
        repo: broken.repo,
        modelSelectionService: brokenService,
      }),
    ).resolves.toMatchObject({ ok: false, kind: "permanent" });

    const { repo, automationId } = await openEntitlementRepo({ selection: SELECTION });
    const throwingService = buildService({ throws: new Error("connection reset") });
    await expect(
      resolveAutomationDispatchEntitlement({
        automationId,
        workspaceKey: WORKSPACE_PATH,
        repo,
        modelSelectionService: throwingService,
      }),
    ).resolves.toMatchObject({ ok: false, kind: "transient", error: "connection reset" });

    const issueService = buildService({ selectionIssue: "model-not-found" });
    await expect(
      resolveAutomationDispatchEntitlement({
        automationId,
        workspaceKey: WORKSPACE_PATH,
        repo,
        modelSelectionService: issueService,
      }),
    ).resolves.toMatchObject({ ok: false, kind: "permanent" });
  });

  it("手动立即运行不 defer：派发解析抛携带生效时间的 AutomationModelEffectiveLaterError", async () => {
    const service = buildService({
      selectionIssue: "start-plan-effective-later",
      effectiveAt: EFFECTIVE_AT_SEC,
      effectiveSelection: null,
    });
    await expect(
      resolveAutomationSubmissionModelSelection({
        selection: SELECTION,
        modelSelectionService: service,
      }),
    ).rejects.toSatisfy((error: unknown) => {
      expect(error).toBeInstanceOf(AutomationModelEffectiveLaterError);
      expect((error as AutomationModelEffectiveLaterError).effectiveAt).toBe(EFFECTIVE_AT_SEC);
      expect((error as Error).message).toContain(AUTOMATION_MODEL_EFFECTIVE_LATER_ERROR_CODE);
      expect((error as Error).message).toContain("生效");
      return true;
    });
  });

  /** 直接开一条 automation 行并按需写坏 model_selection（绕过 repo 校验模拟脏数据）。 */
  async function openEntitlementRepo(options: {
    selection?: ModelSelection;
    brokenSelection?: boolean;
  }): Promise<{ repo: AutomationRepo; automationId: string }> {
    const sealed = await sealDataRoot("zcode-automation-entitlement-resolve-");
    sealedRoots.push(sealed);
    const repo = new AutomationRepo(join(sealed.baseDir, "tasks-index.sqlite"), 5000, "claimer-a");
    repos.push(repo);
    const created = await repo.create(
      {
        title: "套餐巡检",
        cronExpr: "0 9 * * *",
        prompt: "检查构建结果",
        workspacePath: WORKSPACE_PATH,
        recurring: false,
        ...(options.selection ? { modelSelection: options.selection } : {}),
      },
      { nextRunAt: null },
    );
    if (options.brokenSelection) {
      // 绕过 repo 写入非法值：预检必须按 permanent 拒绝，不能当成跟随 Workspace。
      const { DatabaseSync } = await import("node:sqlite");
      const db = new DatabaseSync(join(sealed.baseDir, "tasks-index.sqlite"));
      try {
        db.prepare(`UPDATE automations SET model_selection = '{oops' WHERE automation_id = ?`).run(
          created.automationId,
        );
      } finally {
        db.close();
      }
    }
    return { repo, automationId: created.automationId };
  }
});
