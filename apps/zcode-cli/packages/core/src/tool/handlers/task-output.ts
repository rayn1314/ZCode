import {
  CoreErrorType,
  SessionEventType,
  TASK_OUTPUT_ALIASES,
  TASK_OUTPUT_PROVIDER_DESCRIPTION,
  TASK_OUTPUT_TOOL_NAME,
  TaskOutputInputSchema,
  TaskOutputResultSchema,
  TaskOutputResultJsonSchema,
  TaskOutputInputJsonSchema,
  createCoreError,
  type TaskOutputInput,
  type TaskOutputResult,
  type TaskOutputTask,
} from "@zcode/contracts";
import { escapeXml } from "../../runtime-task/notification.js";
import type { RuntimeTaskSnapshot } from "../../runtime-task/registry.js";
import { formatPersistedOutputEnvelope } from "../result-persistence-format.js";
import type {
  ToolEntry,
  ToolExecutionContext,
  ToolHandler,
  ToolHandlerFailure,
  ToolInputValidationContext,
  ToolInputValidationResult,
  ToolPersistedModelContentInput,
} from "../types.js";
import {
  formatCompactFileSize,
  projectTask,
  throwIfAborted,
} from "./task-output-projection.js";

const TASK_OUTPUT_DEFAULT_LENGTH = 32_000;
const TASK_OUTPUT_MAX_LENGTH = 160_000;
const TASK_OUTPUT_PERSIST_THRESHOLD_CHARS = 100_000;
const TASK_OUTPUT_RESULT_BUDGET_BYTES = 400_000;
const TASK_OUTPUT_PERSIST_PREVIEW_CHARS = 2_000;
/**
 * 兜底 tick 间隔。阻塞等待的主路径是 registry 的事件等待（waitForTerminal），
 * tick 只在事件缺口（状态词超出终态集、外部 registry 实现不 resolve）时回读复查，
 * 所以从旧的 100ms 忙轮询放宽到 5s。
 */
const TASK_OUTPUT_FALLBACK_TICK_MS = 5_000;
const TASK_OUTPUT_ERROR_CODE = {
  TASK_ID_REQUIRED: 1,
  TASK_NOT_FOUND: 2,
} as const;

const taskOutputHandler: ToolHandler = async (input, context) => {
  const parsed = TaskOutputInputSchema.parse(input) as TaskOutputInput;
  if (!parsed.task_id) return missingTaskIdFailure();

  const registry = requireRuntimeTaskRegistry(context);
  const registryTask = registry.get(parsed.task_id);
  // 注册表缺席不等于任务不存在（spec `subagent-session-messaging.md` D9）：进程重启后注册表
  // 为空，但上一命的子代理、生命周期 entry 与产物都还在。只在未命中时读持久化，热路径不额外打库。
  const initialTask = registryTask ?? (await context.findPersistedSubagentTask?.(parsed.task_id));
  if (!initialTask) {
    return taskNotFoundFailure(parsed.task_id);
  }

  // 从持久化重建的任务只能是终态，不会再变化：直接投影交付，不进等待循环。
  if (!registryTask && !isTaskActive(initialTask.status)) {
    return completeTerminalTask(initialTask, context);
  }

  if (!parsed.block) {
    if (isTaskActive(initialTask.status)) {
      return taskOutputResult("not_ready", await projectTask(initialTask, context));
    }
    return completeTerminalTask(initialTask, context);
  }

  await emitWaitingProgress(context);
  const task = await waitForTask(parsed.task_id, parsed.timeout, context);
  if (!task) {
    return taskOutputResult("timeout", null);
  }
  if (isTaskActive(task.status)) {
    return taskOutputResult("timeout", await projectTask(task, context));
  }
  return completeTerminalTask(task, context);
};

export const taskOutputToolEntry: ToolEntry = {
  aliases: TASK_OUTPUT_ALIASES,
  capability: "read output/logs from a background task",
  maxModelChars: TASK_OUTPUT_PERSIST_THRESHOLD_CHARS,
  metadata: {
    shouldDefer: true,
    name: TASK_OUTPUT_TOOL_NAME,
    searchHint: "read output/logs from a background task",
    description: TASK_OUTPUT_PROVIDER_DESCRIPTION,
    readOnly: true,
    // 修复原因：handler 的 markTaskNotified 会改写任务通知状态（能力声明不能只看是否写工作区），
    // 保守处理为在只读委派轮拒绝，避免只读委派轮吞掉后续完成通知。
    coordinationCapabilities: {
      readOnlyDelegation: false,
      spawnsExecutionSession: false,
      modifiesWorkspace: false,
    },
    destructive: false,
    concurrentSafe: true,
    maxOutputBytes: TASK_OUTPUT_RESULT_BUDGET_BYTES,
    sideEffectScope: "none",
    riskLevel: "low",
    needsApproval: false,
  },
  handler: taskOutputHandler,
  validateInput: validateTaskOutputInput,
  formatModelContent: formatTaskOutputModelContent,
  formatPersistedModelContent: formatPersistedTaskOutputModelContent,
  inputSchema: TaskOutputInputJsonSchema,
  outputSchema: TaskOutputResultJsonSchema,
  runtimeInputSchema: TaskOutputInputSchema,
  runtimeOutputSchema: TaskOutputResultSchema,
  permission: {
    permission: "taskOutput",
    reason: "TaskOutput reads a background task from the current runtime",
    riskLevel: "low",
    sideEffectScope: "none",
    needsApproval: false,
    patternSources: ["toolName", "input"],
    alwaysAllowPatternSources: ["toolName"],
    denyPriority: "beforeAsk",
  },
  resultBudget: {
    maxInlineBytes: TASK_OUTPUT_RESULT_BUDGET_BYTES,
    maxModelBytes: TASK_OUTPUT_RESULT_BUDGET_BYTES,
    strategy: "artifact",
    preview: {
      maxBytes: TASK_OUTPUT_RESULT_BUDGET_BYTES,
      direction: "head",
    },
    artifact: {
      enabled: true,
      retention: "session",
    },
  },
  resultArtifactContentType: "text/plain",
  timeout: {
    kind: "none",
  },
  cancellation: {
    supported: true,
    cleanup: "none",
    userVisibleMessage: "TaskOutput was cancelled while waiting for the task",
  },
  trace: {
    required: true,
    propagateToAdapters: false,
    recordInput: "summary",
    recordOutput: "summary",
  },
};

function taskOutputFailure(errorCode: number, message: string): ToolHandlerFailure {
  return { result: false, errorCode, message };
}

function missingTaskIdFailure(): ToolHandlerFailure {
  return taskOutputFailure(TASK_OUTPUT_ERROR_CODE.TASK_ID_REQUIRED, "Task ID is required");
}

function taskNotFoundFailure(taskId: string): ToolHandlerFailure {
  return taskOutputFailure(
    TASK_OUTPUT_ERROR_CODE.TASK_NOT_FOUND,
    `No task found with ID: ${taskId}`,
  );
}

/**
 * 终态任务的唯一交付出口：投影 → 复查 abort → 提交 `notified` claim。
 *
 * 顺序不能反：`notified` 是「完成结果已成功交付」的 claim，投影前写入会在读取失败或 abort
 * 时吞掉后续 completion notification；异步投影不会被外层取消竞态强制停止，所以 await
 * 返回后必须再看一次 signal。
 */
async function completeTerminalTask(
  task: RuntimeTaskSnapshot,
  context: ToolExecutionContext,
): Promise<TaskOutputResult> {
  const projectedTask = await projectTask(task, context);
  throwIfAborted(context.abortSignal);
  markTaskNotified(task, context);
  return taskOutputResult("success", projectedTask);
}

/**
 * 语义校验保持「hook 与权限之前收口」，但允许异步：`TaskOutput` 的 id 可能只存在于
 * 持久化层（上一命的子代理）。注册表命中即放行，不额外打库。
 */
async function validateTaskOutputInput(
  input: unknown,
  context: ToolInputValidationContext,
): Promise<ToolInputValidationResult> {
  const parsed = TaskOutputInputSchema.parse(input) as TaskOutputInput;
  if (!parsed.task_id) return missingTaskIdFailure();
  // 注册表缺席是装配错误，交给 handler 的 requireRuntimeTaskRegistry 报，别在这里说成「找不到任务」。
  if (!context.runtimeTaskRegistry) return { result: true };
  if (context.runtimeTaskRegistry.get(parsed.task_id)) return { result: true };
  if (await context.findPersistedSubagentTask?.(parsed.task_id)) return { result: true };
  return taskNotFoundFailure(parsed.task_id);
}

export function formatTaskOutputModelContent(output: unknown): string {
  const parsed = TaskOutputResultSchema.parse(output);
  const blocks = [`<retrieval_status>${parsed.retrieval_status}</retrieval_status>`];
  const task = parsed.task;
  if (task) {
    blocks.push(`<task_id>${task.task_id}</task_id>`);
    blocks.push(`<task_type>${task.task_type}</task_type>`);
    blocks.push(`<status>${task.status}</status>`);
    if (task.exitCode !== undefined && task.exitCode !== null) {
      blocks.push(`<exit_code>${task.exitCode}</exit_code>`);
    }
    if (task.output.trim()) {
      // 没有真实完整文件时，task_id 不是可读取路径，不能把它伪装成
      // “Full output”；此时保留原文，由外层的大结果 artifact 机制继续处理。
      const content = (
        task.outputFile ? truncateTaskOutput(task.output, task.outputFile) : task.output
      ).trimEnd();
      blocks.push(`<output>\n${content}\n</output>`);
    }
    if (task.error) {
      blocks.push(`<error>${task.error}</error>`);
    }
    if (task.activity) {
      blocks.push(formatTaskActivity(task.activity));
    }
  }
  return blocks.join("\n\n");
}

/** 运行中后台 Agent 的进展（与无进展提醒同一份事实），让模型判断是否卡住。 */
function formatTaskActivity(activity: NonNullable<TaskOutputTask["activity"]>): string {
  const lines = [
    "<activity>",
    `<last_progress_at>${activity.last_progress_at}</last_progress_at>`,
    `<no_progress_for_ms>${Math.floor(activity.no_progress_for_ms)}</no_progress_for_ms>`,
  ];
  // parked 时无进展时长照常增长，这一行说明它在等自己的后台工作、不是卡住（07-subagent.md「子代理自己的后台工作」）。
  if (activity.parked) {
    lines.push("<parked>true</parked>");
  }
  if (activity.waiting_for_permission) {
    lines.push("<waiting_for_permission>true</waiting_for_permission>");
  }
  for (const tool of activity.running_tools) {
    lines.push(
      // 工具名和摘要来自 child 模型生成的工具入参，转义后才不会打乱父模型看到的块结构（!3563 评审 SG-04）。
      `<running_tool name="${escapeXml(tool.tool_name)}" running_for_ms="${Math.floor(tool.running_for_ms)}">${escapeXml(tool.summary ?? "")}</running_tool>`,
    );
  }
  lines.push("</activity>");
  return lines.join("\n");
}

export function truncateTaskOutput(
  output: string,
  outputPath: string,
  configuredValue = process.env.TASK_MAX_OUTPUT_LENGTH,
): string {
  const maxLength = resolveTaskOutputLength(configuredValue);
  if (output.length <= maxLength) return output;

  const prefix = `[Truncated. Full output: ${outputPath}]\n\n`;
  const tailLength = maxLength - prefix.length;
  return prefix + output.slice(-tailLength);
}

export function resolveTaskOutputLength(
  configuredValue = process.env.TASK_MAX_OUTPUT_LENGTH,
): number {
  if (!configuredValue) return TASK_OUTPUT_DEFAULT_LENGTH;
  const parsed = Number.parseInt(configuredValue, 10);
  if (Number.isNaN(parsed) || parsed <= 0) return TASK_OUTPUT_DEFAULT_LENGTH;
  return Math.min(parsed, TASK_OUTPUT_MAX_LENGTH);
}

function formatPersistedTaskOutputModelContent(input: ToolPersistedModelContentInput): string {
  return formatPersistedOutputEnvelope({
    content: input.content,
    formatBytes: formatCompactFileSize,
    originalBytes: input.content.length,
    persistedPath: input.persistedPath,
    previewChars: TASK_OUTPUT_PERSIST_PREVIEW_CHARS,
  });
}

/**
 * 阻塞等待任务终态。主路径是 registry 的事件等待（`waitForTerminal`：终态 update /
 * remove 即 resolve，不再 100ms 忙轮询）；每段再叠一个兜底 tick，覆盖事件缺口
 * （外部 registry 实现不 resolve、状态词超出终态集）——tick 只回读复查，间隔 5s。
 *
 * 超时/abort 的裁决顺序与旧轮询逐拍一致：每次回到入口先判超时（超时不查 abort，
 * 直接回当前快照）→ 再判 abort（抛与旧实现同形的 AbortError）→ 再读快照。
 */
async function waitForTask(
  taskId: string,
  timeoutMs: number,
  context: ToolExecutionContext,
): Promise<RuntimeTaskSnapshot | undefined> {
  const registry = context.runtimeTaskRegistry;
  // handler 入口的 requireRuntimeTaskRegistry 已保证在场，这里只为类型收窄 + 保留旧的
  // 「registry 缺席 → undefined → timeout/null」返回形状。
  if (!registry) return undefined;
  // 旧轮询对 timeout<=0 不进循环、不查 abort，直接回当前快照。
  if (timeoutMs <= 0) return registry.get(taskId);

  const startedAt = Date.now();
  for (;;) {
    if (Date.now() - startedAt >= timeoutMs) return registry.get(taskId);
    throwIfAborted(context.abortSignal);
    const task = registry.get(taskId);
    if (!task) return undefined;
    if (!isTaskActive(task.status)) return task;

    // 事件等待 + 兜底 tick 的分段竞速。segment controller 是本段 waiter 的唯一取消
    // 通道：tick 赢或外层 abort 时都要撤下已注册的 waiter，否则 terminalWaiters 里会
    // 残留一个要等到任务终态才被清掉的条目。
    const segment = new AbortController();
    const forwardAbort = (): void => segment.abort(context.abortSignal.reason);
    context.abortSignal.addEventListener("abort", forwardAbort, { once: true });
    const remainingMs = timeoutMs - (Date.now() - startedAt);
    let tickTimer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        registry.waitForTerminal(taskId, { signal: segment.signal }),
        new Promise<"tick">((resolve) => {
          tickTimer = setTimeout(
            () => resolve("tick"),
            Math.min(remainingMs, TASK_OUTPUT_FALLBACK_TICK_MS),
          );
        }),
      ]);
      // 等到终态 / 任务被移除（waitForTerminal 对 remove resolve undefined）后回到入口，
      // 按旧轮询的顺序统一裁决；tick 同样回到入口回读复查。
    } catch (error) {
      // waitForTerminal 的 reject 只来自 signal abort：外层 abort 抛出与旧实现
      // （throwIfAborted）完全同形的 AbortError；本段 tick 收口的 abort 走不到这里。
      throwIfAborted(context.abortSignal);
      throw error;
    } finally {
      if (tickTimer) clearTimeout(tickTimer);
      context.abortSignal.removeEventListener("abort", forwardAbort);
      // race 因 tick 结束时撤下仍挂着的 waiter；已 resolve 时 abort 无副作用。
      segment.abort();
    }
  }
}

const isTaskActive = (status: string): boolean => status === "running" || status === "pending";

function markTaskNotified(task: RuntimeTaskSnapshot, context: ToolExecutionContext): void {
  context.runtimeTaskRegistry?.update(task.taskId, (current) =>
    current.notified ? current : { ...current, notified: true },
  );
}

async function emitWaitingProgress(context: ToolExecutionContext): Promise<void> {
  if (!context.emitEvent) return;

  await context.emitEvent({
    id: crypto.randomUUID() as never,
    sessionId: context.sessionId,
    turnId: context.turnId,
    type: SessionEventType.ToolCallProgress,
    timestamp: new Date(),
    traceId: context.traceId,
    sequenceNumber: 0,
    payload: {
      toolCallId: context.toolCallId as never,
      toolName: TASK_OUTPUT_TOOL_NAME,
      elapsedMs: 0,
    },
  });
}

function taskOutputResult(
  retrievalStatus: TaskOutputResult["retrieval_status"],
  task: TaskOutputTask | null,
): TaskOutputResult {
  return {
    retrieval_status: retrievalStatus,
    task,
  };
}

function requireRuntimeTaskRegistry(context: ToolExecutionContext) {
  const registry = context.runtimeTaskRegistry;
  if (registry) return registry;

  throw createCoreError(
    CoreErrorType.ConfigurationError,
    "Runtime task registry is not configured for TaskOutput",
    {
      context: {
        toolCallId: context.toolCallId,
        toolName: TASK_OUTPUT_TOOL_NAME,
      },
      recoverable: false,
    },
  );
}
