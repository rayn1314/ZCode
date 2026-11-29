import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  AutomationRepo,
  getDataRootDirForBaseDir,
  setDataBaseDir,
  setDataRootDir,
} from "@zcode/services/node";

/**
 * 桌面 scheduler 薄壳的契约：循环本体在 @zcode/services，本进程只负责
 * 「把循环要求的派发翻成 cron-dispatch-request 发给 main」+「把 main 的回报交回循环结算」。
 *
 * 这里把真实入口模块跑起来（假 parentPort、封住数据根），断言消息字段与结算结果，
 * 证明重构后薄壳仍按原样调用 executor、派发链一行没变。
 */
type SchedulerMessageHandler = (event: { data: unknown }) => void;

const DISPATCH_TIMEOUT_MS = 5_000;

async function waitFor<T>(
  probe: () => T | undefined | Promise<T | undefined>,
  label: string,
): Promise<T> {
  const deadline = Date.now() + DISPATCH_TIMEOUT_MS;
  while (Date.now() < deadline) {
    const value = await probe();
    if (value !== undefined) return value;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`等待超时：${label}`);
}

function findMessage<T extends { type: string }>(
  posted: unknown[],
  predicate: (message: T) => boolean,
): T | undefined {
  for (const raw of posted) {
    const message = raw as T;
    if (message && typeof message === "object" && predicate(message)) return message;
  }
  return undefined;
}

describe("desktop scheduler 薄壳", () => {
  const posted: unknown[] = [];
  let messageHandler: SchedulerMessageHandler | undefined;
  let baseDir = "";
  let repo: AutomationRepo;
  let exitCalls = 0;

  beforeAll(async () => {
    baseDir = await mkdtemp(join(tmpdir(), "zcode-desktop-scheduler-shell-"));
    setDataBaseDir(baseDir);
    setDataRootDir(getDataRootDirForBaseDir(baseDir));
    repo = new AutomationRepo();
    // 薄壳退出路径会调 process.exit：换成本进程内的计数，避免打穿 vitest worker。
    vi.spyOn(process, "exit").mockImplementation((() => {
      exitCalls += 1;
      return undefined;
    }) as never);
    (process as unknown as { parentPort?: unknown }).parentPort = {
      postMessage: (message: unknown) => {
        posted.push(message);
      },
      on: (event: string, handler: SchedulerMessageHandler) => {
        if (event === "message") messageHandler = handler;
      },
    };
    await import("../src/scheduler/index.js");
    await waitFor(
      () =>
        findMessage(
          posted,
          (m: { type: string; message?: string }) => m.message === "cron scheduler started",
        ),
      "scheduler 启动",
    );
  });

  afterAll(async () => {
    if (messageHandler) messageHandler({ data: { type: "scheduler-dispose" } });
    await waitFor(() => (exitCalls > 0 ? true : undefined), "scheduler 退出");
    delete (process as unknown as { parentPort?: unknown }).parentPort;
    vi.restoreAllMocks();
    try {
      repo.close();
    } catch {
      // 忽略：测试收尾尽力而为。
    }
    setDataRootDir(null);
    setDataBaseDir(null);
    await rm(baseDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  it("把到期任务按原样翻成 cron-dispatch-request，并把回报交给循环结算", async () => {
    const nextRunAt = Date.now() - 1_000;
    const automation = await repo.create(
      {
        title: "薄壳契约",
        cronExpr: "0 9 * * *",
        prompt: "检查构建",
        workspacePath: "/work/shell",
        projectId: "project-shell",
        hostId: "local",
        additionalDirectories: ["/work/extra"],
        recurring: true,
      },
      { nextRunAt },
    );
    const runId = `${automation.automationId}:${nextRunAt}`;

    // main 触发 manual run 时正是用 scheduler-wake 让 scheduler 立刻补一轮。
    messageHandler?.({ data: { type: "scheduler-wake", automationId: automation.automationId } });

    // P2 预检成为派发前置：先收到 automation-preflight-request，回报 ok 后才建 run 并派发。
    const preflight = await waitFor(
      () =>
        findMessage(
          posted,
          (message: { type: string; automationId?: string }) =>
            message.type === "automation-preflight-request" &&
            message.automationId === automation.automationId,
        ),
      "automation-preflight-request",
    );
    expect(preflight).toMatchObject({
      type: "automation-preflight-request",
      automationId: automation.automationId,
      workspacePath: "/work/shell",
      hostId: "local",
    });
    expect(typeof (preflight as { preflightId?: string }).preflightId).toBe("string");
    messageHandler?.({
      data: {
        type: "automation-preflight-result",
        preflightId: (preflight as { preflightId: string }).preflightId,
        ok: true,
        selection: { providerId: "zcode", modelId: "glm-5", options: { reasoningLevel: "high" } },
      },
    });

    const dispatch = await waitFor(
      () =>
        findMessage(
          posted,
          (message: { type: string; runId?: string }) =>
            message.type === "cron-dispatch-request" && message.runId === runId,
        ),
      "cron-dispatch-request",
    );

    // 字段集合沿用重构前的 postDispatchRequest（projectId 必须透传）；modelSelection 来自预检回报。
    expect(dispatch).toEqual({
      type: "cron-dispatch-request",
      automationId: automation.automationId,
      runId,
      prompt: "检查构建",
      modelSelection: {
        providerId: "zcode",
        modelId: "glm-5",
        options: { reasoningLevel: "high" },
      },
      workspacePath: "/work/shell",
      projectId: "project-shell",
      hostId: "local",
      additionalDirectories: ["/work/extra"],
    });

    messageHandler?.({
      data: { type: "cron-dispatch-result", runId, ok: true, sessionId: "session-shell" },
    });

    const storedRun = await waitFor(async () => {
      const run = await repo.getRun(runId);
      return run?.dispatchStatus === "dispatched" ? run : undefined;
    }, "run 台账结算");
    expect(storedRun.sessionId).toBe("session-shell");

    const settled = await waitFor(async () => {
      const row = await repo.get(automation.automationId);
      return row && row.runCount === 1 ? row : undefined;
    }, "automation 结算");
    expect(settled.nextRunAt).not.toBe(nextRunAt);
  });
});
