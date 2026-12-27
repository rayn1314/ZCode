import type { CoordBridgeRunLeaderCommandOutput } from "@zcode/shared";
import {
  CoreErrorType,
  createCoreError,
  type BashInput,
  type BashOutput,
  type ExecutionResult,
} from "@zcode/contracts";
import type { ToolExecutionContext } from "../types.js";
import { resolveBashTimeoutMs, type BashTimeoutPolicy } from "../bash-timeout-policy.js";
import { toBashOutput } from "./bash-output.js";
import { applyBashReadFileStateEffects } from "./bash-read-file-state.js";
import {
  finishBashCommandTelemetry,
  logBashProcessExited,
  startBashCommandTelemetry,
} from "./bash-observability.js";

function coordinationBashError(message: string, context: ToolExecutionContext) {
  return createCoreError(CoreErrorType.PermissionDenied, message, {
    context: {
      toolCallId: context.toolCallId,
      toolName: "Bash",
    },
    recoverable: true,
  });
}

function toExecutionResultFromLeaderCommand(
  commandResult: CoordBridgeRunLeaderCommandOutput,
): ExecutionResult {
  const status: ExecutionResult["status"] =
    commandResult.status === "exited"
      ? commandResult.exitCode === 0
        ? "completed"
        : "failed"
      : commandResult.status === "timed_out"
        ? "timed_out"
        : commandResult.status === "cancelled"
          ? "cancelled"
          : "spawn_error";
  return {
    status,
    ...(commandResult.exitCode !== null ? { exitCode: commandResult.exitCode } : {}),
    ...(commandResult.signal ? { signal: commandResult.signal } : {}),
    stdout: {
      text: commandResult.stdout,
      bytes: Buffer.byteLength(commandResult.stdout, "utf8"),
      truncated: false,
    },
    stderr: {
      text: commandResult.stderr,
      bytes: Buffer.byteLength(commandResult.stderr, "utf8"),
      truncated: false,
    },
    durationMs: Math.max(0, commandResult.finishedAt - commandResult.startedAt),
    timedOut: commandResult.status === "timed_out",
    cancelled: commandResult.status === "cancelled",
    startedAt: new Date(commandResult.startedAt),
    completedAt: new Date(commandResult.finishedAt),
    ...(commandResult.status === "spawn_failed"
      ? { error: { type: "spawn_error" as const, message: commandResult.stderr || "spawn failed" } }
      : {}),
  };
}

export async function executeCoordinationLeaderBash(
  input: BashInput,
  context: ToolExecutionContext,
  timeoutPolicy: BashTimeoutPolicy,
): Promise<BashOutput> {
  if (input.run_in_background === true) {
    throw coordinationBashError(
      "受管副本内组长命令一律前台执行，不支持 run_in_background。",
      context,
    );
  }
  if (input.dangerouslyDisableSandbox === true) {
    throw coordinationBashError("受管副本内组长命令必须经隔离执行，不能关闭沙箱。", context);
  }
  const coordination = context.coordination;
  if (!coordination || coordination.stateCache.leaderCommandViaHost !== true) {
    throw coordinationBashError(
      "当前 Host 不支持经隔离端口执行组长命令，已拒绝 Bash；请更新 Host 或改用 CoordRequestWorkOrder。",
      context,
    );
  }
  const selection = context.bashShellSelection;
  if (selection?.dialect === "cmd" || selection?.dialect === "git-bash") {
    throw coordinationBashError(
      "受管副本内组长命令仅支持 POSIX bash/sh，不支持当前会话 shell。",
      context,
    );
  }
  const shellPath = selection?.path ?? (selection?.dialect === "legacy-shell" ? "/bin/sh" : "bash");
  const command = input.command;
  if (command.includes("\0") || command.length > 4000) {
    throw coordinationBashError("组长命令过长或含非法字符，不能经隔离端口执行。", context);
  }
  const timeoutMs = Math.min(
    3_600_000,
    Math.max(1_000, Math.round(resolveBashTimeoutMs(input.timeout, timeoutPolicy))),
  );
  const commandTelemetry = startBashCommandTelemetry(input, context);
  let commandResult: CoordBridgeRunLeaderCommandOutput;
  try {
    commandResult = await coordination.bridge.runLeaderCommand(
      { argv: [shellPath, "-c", command], cwd: ".", timeoutMs },
      { signal: context.abortSignal },
    );
  } catch (error) {
    commandTelemetry?.finishFailed(
      "execute",
      "internal",
      error instanceof Error ? error.message : String(error),
    );
    throw error;
  }
  const result = toExecutionResultFromLeaderCommand(commandResult);
  if (commandTelemetry) finishBashCommandTelemetry(commandTelemetry, result);
  logBashProcessExited(context, result);
  const output = await toBashOutput(result, input, context, { timeoutMs });
  await applyBashReadFileStateEffects({
    command: input.command,
    context,
    output,
    result,
  });
  return output;
}
