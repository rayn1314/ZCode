import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ModelSelection, ZCodeTaskMeta } from "@zcode/shared";
import { IModelSelectionService } from "../src/model-provider/providerFacadeServices.js";
import { AutomationRepo } from "../src/session/automationRepo.js";
import type { AutomationDispatchServices } from "../src/session/automationRunDispatch.js";
import { createServerAutomationRuntime } from "../src/session/automationRuntime.js";
import { IZCodeTaskService } from "../src/session/zcodeTaskService.js";

const WORKSPACE_PATH = "/work/runtime-demo";
const SELECTION: ModelSelection = {
  providerId: "zcode",
  modelId: "glm-5",
  options: { reasoningLevel: "high" },
};

function buildMeta(taskId: string): ZCodeTaskMeta {
  return {
    taskId,
    traceId: `${taskId}:trace`,
    title: "云机定时任务",
    workspacePath: WORKSPACE_PATH,
    createdAt: 1,
    updatedAt: 1,
    mode: "default",
  };
}

function createServices(sendPrompt: ReturnType<typeof vi.fn>): AutomationDispatchServices {
  const taskService = {
    createTask: vi.fn(async (params: { automationId?: string }) =>
      buildMeta(`task-${params.automationId ?? "x"}`),
    ),
    resumeTask: vi.fn(async () => buildMeta("task")),
    sendPrompt,
    setTaskUnread: vi.fn(async () => buildMeta("task")),
    onDynamicTaskTerminalOutcome: vi.fn(() => (_listener: unknown) => ({ dispose: () => {} })),
  };
  const modelSelectionService = {
    getView: vi.fn(async () => ({
      preferredSelection: SELECTION,
      effectiveSelection: SELECTION,
    })),
  };
  return {
    getOptional: ((descriptor: unknown) => {
      if (descriptor === IZCodeTaskService) return taskService;
      if (descriptor === IModelSelectionService) return modelSelectionService;
      return undefined;
    }) as AutomationDispatchServices["getOptional"],
  };
}

async function seedDueAutomation(repo: AutomationRepo, prompt = "检查构建结果") {
  return repo.create(
    {
      title: "云机构建巡检",
      cronExpr: "0 9 * * *",
      prompt,
      workspacePath: WORKSPACE_PATH,
      recurring: true,
    },
    // 落在 misfire 宽限内，确保本轮 claimDue 直接认领而不是记 skipped。
    { nextRunAt: Date.now() - 1_000 },
  );
}

describe("createServerAutomationRuntime（云机进程内点火）", () => {
  let tempDir: string;
  let repo: AutomationRepo;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), "zcode-automation-runtime-"));
    repo = new AutomationRepo(join(tempDir, "tasks-index.sqlite"));
  });

  afterEach(() => {
    repo.close();
    rmSync(tempDir, { recursive: true, force: true });
  });

  it("空表启动不派发任何任务，dispose 幂等", async () => {
    const sendPrompt = vi.fn(async () => undefined);
    const runtime = createServerAutomationRuntime({
      services: createServices(sendPrompt),
      repo,
      log: () => {},
    });

    await runtime.start();
    await runtime.dispose();
    await runtime.dispose();

    expect(sendPrompt).not.toHaveBeenCalled();
  });

  it("到期行在进程内被派发，run 台账写 dispatched + running", async () => {
    const automation = await seedDueAutomation(repo);
    const sendPrompt = vi.fn(async () => undefined);
    const runtime = createServerAutomationRuntime({
      services: createServices(sendPrompt),
      repo,
      log: () => {},
    });

    await runtime.start();
    const runId = `${automation.automationId}:${automation.nextRunAt}`;
    await vi.waitFor(async () => {
      const run = await repo.getRun(runId);
      expect(run?.dispatchStatus).toBe("dispatched");
      expect(run?.outcome).toBe("running");
    });
    await runtime.dispose();

    expect(sendPrompt).toHaveBeenCalledTimes(1);
    const dispatchedAutomation = await repo.get(automation.automationId);
    expect(dispatchedAutomation?.dispatchStatus).toBe("dispatched");
  });

  it("宿主服务缺失时预检按 transient 退避，不建 run 行且行保持可重试", async () => {
    const automation = await seedDueAutomation(repo, "无 task service");
    const logs: string[] = [];
    const runtime = createServerAutomationRuntime({
      // 服务集合里没有 IZCodeTaskService / IModelSelectionService：云机宿主未就绪。
      // P2 预检在建 run 行之前执行，缺失按 transient 结算在 automation 行上（spec D3 第 7 步）。
      services: { getOptional: (() => undefined) as AutomationDispatchServices["getOptional"] },
      repo,
      log: (level, message) => logs.push(`${level}:${message}`),
    });

    await runtime.start();
    await vi.waitFor(async () => {
      const row = await repo.get(automation.automationId);
      expect(row?.dispatchAttempts).toBeGreaterThan(0);
    });
    await runtime.dispose();

    const runId = `${automation.automationId}:${automation.nextRunAt}`;
    // 预检失败不建 run 行：幂等台账只在真正派发前落。
    expect(await repo.getRun(runId)).toBeNull();
    const row = await repo.get(automation.automationId);
    expect(row?.lifecycleStatus).toBe("active");
    expect(row?.retryAt).toBeDefined();
    expect(logs.some((entry) => entry.startsWith("info:preflight transient failure"))).toBe(true);
  });

  it("runNow 只派发调用方已认领的 manual run 并回写 dispatched", async () => {
    const template = await repo.create(
      {
        title: "模板任务",
        cronExpr: "",
        prompt: "立即执行",
        workspacePath: WORKSPACE_PATH,
        recurring: false,
      },
      { nextRunAt: null },
    );
    const sendPrompt = vi.fn(async () => undefined);
    const runtime = createServerAutomationRuntime({
      services: createServices(sendPrompt),
      repo,
      log: () => {},
    });

    // agent service 用 single-flight 认领后才回调运行时；这里直接构造同一份已认领事实。
    const claimed = await repo.runNow(template.automationId, { now: Date.now() });
    expect(claimed).not.toBeNull();

    await runtime.runNow({ automation: claimed!.automation, run: claimed!.run });
    expect(sendPrompt).toHaveBeenCalledTimes(1);

    const manualRun = (await repo.listRuns(template.automationId))[0];
    expect(manualRun?.dispatchStatus).toBe("dispatched");
    expect(manualRun?.trigger).toBe("manual");

    await runtime.dispose();
  });
});
