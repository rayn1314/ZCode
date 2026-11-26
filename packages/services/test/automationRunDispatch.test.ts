import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { formatModelPickerValue, type ModelSelection, type ZCodeTaskMeta } from "@zcode/shared";
import { IBotsService } from "../src/bots/bots.js";
import { IModelSelectionService } from "../src/model-provider/providerFacadeServices.js";
import { AutomationRepo } from "../src/session/automationRepo.js";
import {
  dispatchAutomationRun,
  disposeAutomationRunSubscriptions,
  type AutomationDispatchServices,
  type AutomationLog,
} from "../src/session/automationRunDispatch.js";
import {
  IZCodeTaskService,
  type ZCodeTaskTerminalOutcome,
} from "../src/session/zcodeTaskService.js";

const WORKSPACE_PATH = "/work/dispatch-demo";
const SELECTION: ModelSelection = {
  providerId: "zcode",
  modelId: "glm-5",
  options: { reasoningLevel: "high" },
};

function buildMeta(taskId: string): ZCodeTaskMeta {
  return {
    taskId,
    traceId: `${taskId}:trace`,
    title: "定时任务",
    workspacePath: WORKSPACE_PATH,
    createdAt: 1,
    updatedAt: 1,
    mode: "default",
  };
}

/**
 * 共享派发的参数整形契约：这里断言「派发最终交给 task service 的是什么」——
 * traceId 必须是 runId、model/thoughtLevel 来自固定后的 Selection、绑定会话走 resume
 * 而不是 create、goal 只在带目标时桥接、终态回写与失败回写落 run 台账。
 */
function createHarness() {
  const terminalListeners: Array<(result: ZCodeTaskTerminalOutcome) => void> = [];
  const taskService = {
    createTask: vi.fn(async (params: { automationId?: string }) =>
      buildMeta(`task-create-${params.automationId ?? "x"}`),
    ),
    resumeTask: vi.fn(async (params: { taskId: string }) => buildMeta(params.taskId)),
    setAutomationSessionConfig: vi.fn(async () => []),
    setConfigOption: vi.fn(async () => []),
    sendPrompt: vi.fn(async () => undefined),
    goalSession: vi.fn(async () => ({ active: true })),
    setTaskUnread: vi.fn(async () => buildMeta("task")),
    onDynamicTaskTerminalOutcome: vi.fn(
      (_taskId: string) => (listener: (result: ZCodeTaskTerminalOutcome) => void) => {
        terminalListeners.push(listener);
        return { dispose: () => {} };
      },
    ),
  };
  const modelSelectionService = {
    getView: vi.fn(async () => ({
      preferredSelection: SELECTION,
      effectiveSelection: SELECTION,
    })),
  };
  const services: AutomationDispatchServices = {
    getOptional: ((descriptor: unknown) => {
      if (descriptor === IZCodeTaskService) return taskService;
      if (descriptor === IModelSelectionService) return modelSelectionService;
      if (descriptor === IBotsService) return undefined;
      return undefined;
    }) as AutomationDispatchServices["getOptional"],
  };
  const logs: string[] = [];
  const log: AutomationLog = (level, message, error) => {
    logs.push(`${level}:${message}${error ? `:${String(error)}` : ""}`);
  };
  return { taskService, services, log, logs, terminalListeners };
}

describe("dispatchAutomationRun 参数整形", () => {
  let tempDir: string;
  let repo: AutomationRepo;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), "zcode-automation-dispatch-"));
    repo = new AutomationRepo(join(tempDir, "tasks-index.sqlite"));
  });

  afterEach(() => {
    disposeAutomationRunSubscriptions();
    repo.close();
    rmSync(tempDir, { recursive: true, force: true });
  });

  async function seedAutomation(overrides: Record<string, unknown> = {}) {
    return repo.create(
      {
        title: "构建巡检",
        cronExpr: "0 9 * * *",
        prompt: "检查构建结果",
        projectId: "project-1",
        workspacePath: WORKSPACE_PATH,
        recurring: true,
        ...overrides,
      },
      { nextRunAt: null },
    );
  }

  it("schedule 派发：traceId=runId、model/thoughtLevel 来自固定 Selection、终态回写台账", async () => {
    const automation = await seedAutomation();
    const scheduledAt = 1_700_000_000_000;
    const runId = `${automation.automationId}:${scheduledAt}`;
    await repo.upsertRunClaimed({
      runId,
      automationId: automation.automationId,
      workspaceKey: automation.workspaceKey,
      scheduledAt,
      trigger: "schedule",
    });
    const harness = createHarness();

    const dispatched = await dispatchAutomationRun({
      services: harness.services,
      repo,
      request: {
        automationId: automation.automationId,
        runId,
        prompt: "检查构建结果",
        objective: "持续巡检",
        deadlineMs: 1_800_000_000_000,
        projectId: "project-1",
        workspacePath: WORKSPACE_PATH,
      },
      log: harness.log,
    });

    expect(dispatched.taskId).toBe(`task-create-${automation.automationId}`);
    expect(harness.taskService.createTask).toHaveBeenCalledWith(
      expect.objectContaining({
        projectId: "project-1",
        workspacePath: WORKSPACE_PATH,
        model: formatModelPickerValue(SELECTION),
        thoughtLevel: "high",
        automationId: automation.automationId,
      }),
    );
    expect(harness.taskService.sendPrompt).toHaveBeenCalledWith({
      taskId: dispatched.taskId,
      traceId: runId,
      content: "检查构建结果",
      clientMode: "desktop-continuous",
      automationId: automation.automationId,
    });
    expect(harness.taskService.goalSession).toHaveBeenCalledWith(
      expect.objectContaining({
        taskId: dispatched.taskId,
        inputId: runId,
        action: "set",
        objective: "持续巡检",
        endAtMs: 1_800_000_000_000,
        start: true,
      }),
    );

    // 固定后的 Selection 落在 run 台账，重试不会重新解释。
    const claimedRun = await repo.getRun(runId);
    expect(claimedRun?.modelSelection).toEqual(SELECTION);
    expect(claimedRun?.outcome).toBe("running");

    harness.terminalListeners[0]?.({
      taskId: dispatched.taskId,
      inputId: runId,
      outcome: "succeeded",
    });
    await vi.waitFor(async () => {
      const run = await repo.getRun(runId);
      expect(run?.outcome).toBe("succeeded");
    });
    expect(harness.taskService.setTaskUnread).toHaveBeenCalledWith(
      expect.objectContaining({ taskId: dispatched.taskId, unread: true }),
    );
  });

  it("targetTaskId：走 resumeTask + setAutomationSessionConfig，不新建会话、不桥接 goal", async () => {
    const automation = await seedAutomation({ targetTaskId: "task-bound" });
    const runId = `${automation.automationId}:manual:run-bound`;
    await repo.ensureRunClaimed({
      runId,
      automationId: automation.automationId,
      workspaceKey: automation.workspaceKey,
      scheduledAt: null,
      trigger: "manual",
    });
    const harness = createHarness();

    const dispatched = await dispatchAutomationRun({
      services: harness.services,
      repo,
      request: {
        automationId: automation.automationId,
        runId,
        prompt: "继续巡检",
        targetTaskId: "task-bound",
        mode: "default",
        workspacePath: WORKSPACE_PATH,
      },
      log: harness.log,
    });

    expect(dispatched.taskId).toBe("task-bound");
    expect(harness.taskService.createTask).not.toHaveBeenCalled();
    expect(harness.taskService.resumeTask).toHaveBeenCalledWith(
      expect.objectContaining({ taskId: "task-bound", automationId: automation.automationId }),
    );
    expect(harness.taskService.setAutomationSessionConfig).toHaveBeenCalledWith({
      taskId: "task-bound",
      traceId: runId,
      modelSelection: SELECTION,
      thoughtLevel: "high",
      mode: "default",
    });
    expect(harness.taskService.goalSession).not.toHaveBeenCalled();
  });

  it("派发抛错：终态订阅释放并回写 failed 与错误信息后原样抛出", async () => {
    const automation = await seedAutomation();
    const runId = `${automation.automationId}:1700000000999`;
    await repo.upsertRunClaimed({
      runId,
      automationId: automation.automationId,
      workspaceKey: automation.workspaceKey,
      scheduledAt: 1_700_000_000_999,
      trigger: "schedule",
    });
    const harness = createHarness();
    harness.taskService.createTask.mockRejectedValueOnce(new Error("target host unavailable"));

    await expect(
      dispatchAutomationRun({
        services: harness.services,
        repo,
        request: {
          automationId: automation.automationId,
          runId,
          prompt: "检查构建结果",
          workspacePath: WORKSPACE_PATH,
        },
        log: harness.log,
      }),
    ).rejects.toThrow("target host unavailable");

    await vi.waitFor(async () => {
      const run = await repo.getRun(runId);
      expect(run?.outcome).toBe("failed");
      expect(run?.error).toContain("target host unavailable");
    });
  });

  it("task service 未注册时明确失败（派发入口现取服务，不缓存）", async () => {
    const automation = await seedAutomation();
    const runId = `${automation.automationId}:1700000000123`;
    await repo.upsertRunClaimed({
      runId,
      automationId: automation.automationId,
      workspaceKey: automation.workspaceKey,
      scheduledAt: 1_700_000_000_123,
      trigger: "schedule",
    });
    const harness = createHarness();

    await expect(
      dispatchAutomationRun({
        services: {
          getOptional: (() => undefined) as AutomationDispatchServices["getOptional"],
        },
        repo,
        request: {
          automationId: automation.automationId,
          runId,
          prompt: "检查构建结果",
          workspacePath: WORKSPACE_PATH,
        },
        log: harness.log,
      }),
    ).rejects.toThrow("ZCode task service is not initialized.");
  });
});
