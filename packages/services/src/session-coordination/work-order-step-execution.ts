import { randomUUID } from "node:crypto";
import { mkdir } from "node:fs/promises";
import path from "node:path";
import type {
  CoordinationExecutionIsolationPort,
  CoordinationIsolationRunResult,
} from "@zcode/shared";
import { CoordinationError } from "#src/session-coordination/errors.js";
import type { CoordinationIntegrationEngine } from "#src/session-coordination/integration-engine.js";
import type {
  CoordinationGroupRow,
  CoordinationWorkOrderRow,
  CoordinationWorkOrderRunRow,
} from "#src/session-coordination/repo.js";
import { parseWorkOrderStepArgv } from "#src/session-coordination/work-order-step-settlement.js";

export interface WorkOrderStepExecutionInput {
  group: CoordinationGroupRow;
  order: CoordinationWorkOrderRow;
  run: CoordinationWorkOrderRunRow;
  workspacePath: string;
  tempRoot: string;
  workOrderId: string;
  timeoutMs: number;
  startedAt: number;
  signal: AbortSignal;
  isolationPort: CoordinationExecutionIsolationPort;
  integrationEngine?: CoordinationIntegrationEngine;
  now: () => number;
  logger?: { warn?(message: string, data?: unknown): void };
}

export interface WorkOrderStepExecutionResult {
  argv: string[];
  cwd: string;
  runResult: CoordinationIsolationRunResult;
  tempDir: string | null;
}

function spawnFailure(
  stderr: string,
  startedAt: number,
  finishedAt: number,
): CoordinationIsolationRunResult {
  return {
    status: "spawn_failed",
    exitCode: null,
    signal: null,
    stdout: "",
    stderr,
    processTreeExited: true,
    startedAt,
    finishedAt,
  };
}

/** 工单步骤执行：land 步骤在执行前由集成引擎完成最终校验并确定目标仓库执行根。 */
export async function runWorkOrderStepProcess(
  input: WorkOrderStepExecutionInput,
): Promise<WorkOrderStepExecutionResult> {
  const { group, order, run, workspacePath, tempRoot, timeoutMs, startedAt, signal } = input;
  const argv = parseWorkOrderStepArgv(run);
  const runTempDir = path.join(
    tempRoot,
    "coordination",
    "work-orders",
    input.workOrderId,
    `${run.stepIndex}-${randomUUID().slice(0, 8)}`,
  );
  let tempDir: string | null = null;
  try {
    await mkdir(runTempDir, { recursive: true });
    tempDir = runTempDir;
  } catch (error) {
    input.logger?.warn?.("统筹：创建工单步骤临时目录失败", error);
  }
  let executionRoot = workspacePath;
  let cwd = run.cwd ?? workspacePath;
  if (order.kind === "land") {
    if (!input.integrationEngine) {
      return {
        argv,
        cwd,
        tempDir,
        runResult: {
          status: "exited",
          exitCode: 1,
          signal: null,
          stdout: "",
          stderr: "集成落地引擎未配置",
          processTreeExited: true,
          startedAt,
          finishedAt: input.now(),
        },
      };
    }
    const prepared = await input.integrationEngine.prepareLandingExecution({
      group,
      order,
      stepIndex: run.stepIndex,
    });
    if (!prepared.ok) {
      return {
        argv,
        cwd,
        tempDir,
        runResult: {
          status: "exited",
          exitCode: 1,
          signal: null,
          stdout: "",
          stderr: prepared.summary,
          processTreeExited: true,
          startedAt,
          finishedAt: input.now(),
        },
      };
    }
    executionRoot = prepared.repoRoot;
    cwd = run.cwd ?? executionRoot;
  }
  let runResult: CoordinationIsolationRunResult;
  try {
    if (argv.length === 0) {
      throw new CoordinationError("conflict", "步骤 argv 缺失");
    }
    runResult = await input.isolationPort.run({
      argv,
      cwd,
      allowedRoots: [executionRoot, runTempDir],
      denyNetwork: true,
      timeoutMs,
      signal,
    });
  } catch (error) {
    runResult = spawnFailure(
      error instanceof Error ? error.message : String(error),
      startedAt,
      input.now(),
    );
  }
  return { argv, cwd, tempDir, runResult };
}
