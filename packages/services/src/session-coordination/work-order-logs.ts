import { mkdir, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { CoordinationIsolationRunResult } from "@zcode/shared";
import type {
  CoordinationWorkOrderRow,
  CoordinationWorkOrderRunRow,
} from "#src/session-coordination/repo.js";

export function summaryJson(summary: string): string {
  return JSON.stringify({ summary });
}

/** 读取日志根：优先工单记录的 log_root，其次装配注入，最后落到系统临时目录。 */
export function resolveWorkOrderLogRoot(
  row: CoordinationWorkOrderRow,
  engineLogRoot?: string,
): string {
  return row.logRoot ?? engineLogRoot ?? path.join(os.tmpdir(), "zcode-coordination-work-orders");
}

/** 写步骤证据日志（stdout/stderr 截断与元信息）；写盘失败只告警并返回空日志引用。 */
export async function writeWorkOrderStepLog(input: {
  row: CoordinationWorkOrderRow;
  run: CoordinationWorkOrderRunRow;
  argv: string[];
  cwd: string;
  result: CoordinationIsolationRunResult;
  finalStatus: string;
  resultCode: string | null;
  engineLogRoot?: string;
  logger?: { warn?(message: string, data?: unknown): void };
}): Promise<{ logPath: string | null; logBytes: number | null }> {
  const logRoot = resolveWorkOrderLogRoot(input.row, input.engineLogRoot);
  const logDir = path.join(logRoot, input.row.workOrderId);
  const logPath = path.join(logDir, `${input.run.stepIndex}.log`);
  const lines = [
    `workOrderId: ${input.row.workOrderId}`,
    `stepIndex: ${input.run.stepIndex}`,
    `label: ${input.run.label}`,
    `argv: ${JSON.stringify(input.argv)}`,
    `cwd: ${input.cwd}`,
    `status: ${input.finalStatus}`,
    `exitCode: ${input.result.exitCode === null ? "null" : String(input.result.exitCode)}`,
    `resultCode: ${input.resultCode ?? "null"}`,
    `startedAt: ${new Date(input.result.startedAt).toISOString()}`,
    `finishedAt: ${new Date(input.result.finishedAt).toISOString()}`,
    "--- stdout ---",
    input.result.stdout,
    "--- stderr ---",
    input.result.stderr,
    "",
  ];
  const content = lines.join("\n");
  try {
    await mkdir(logDir, { recursive: true });
    await writeFile(logPath, content, "utf8");
    return { logPath, logBytes: Buffer.byteLength(content, "utf8") };
  } catch (error) {
    input.logger?.warn?.("统筹：写入工单步骤日志失败", {
      workOrderId: input.row.workOrderId,
      error,
    });
    return { logPath: null, logBytes: null };
  }
}
