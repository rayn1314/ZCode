// ============================================================
// 上一代 runtime 后台 Bash 中断对账（spec core/spec/previous-runtime-background-bash-reconciliation.md）
// ============================================================
//
// 后台 Bash 的终态通知只在内存命令队列与 session_input 账本里，事件不落 transcript/DB。
// 上一代 runtime 进程退出（崩溃或可控停机）后，模型只剩启动回执，会以为命令还在跑。
// 这里在会话恢复时做两件事：
//   1. 读取停机时写下的精确终态 entry（`runtime/previous_runtime_background_notice`），补发带退出码的通知；
//   2. 对没有精确记录的上一代后台 Bash，按启动 part 补一条「结果未知、先看输出文件」的中断通知。
// 两条路都只补事实提醒，不自动重跑、不复活任务。

import {
  SESSION_ENTRY_PREVIOUS_RUNTIME_BACKGROUND_NOTICE,
  type SessionEntryInfo,
  type TraceContext,
} from "@zcode/contracts";
import { traceContextToLogContext } from "../deps.js";
import type { MessageWithParts } from "../deps.js";
import type { AgentRuntimeInternal } from "../internal.js";
import { formatTaskNotification } from "../../runtime-task/notification.js";
import {
  TASK_ID_PATTERN,
  TASK_NOTIFICATION_BLOCK_PATTERN,
  TASK_STATUS_PATTERN,
} from "./background-notifications.js";

/** 停机精确 entry 的稳定 id：同一 task 重复写入覆盖同一行。 */
function shutdownBackgroundNoticeEntryId(taskId: string): string {
  return `previous-runtime-background-notice:${taskId}`;
}

interface PreviousRuntimeBashLaunch {
  taskId: string;
  callId: string;
  startedAt: number;
  command?: string;
  description?: string;
  outputFile?: string;
}

interface StoredShutdownBackgroundNotice {
  taskId: string;
  status: string;
  toolCallId?: string;
  command?: string;
  description?: string;
  exitCode?: number;
  outputFile?: string;
  completedAt?: number;
}

export interface ShutdownBackgroundTaskNoticeFacts {
  taskId: string;
  status: string;
  toolCallId?: string;
  command?: string;
  description?: string;
  exitCode?: number;
  outputFile?: string;
  completedAt?: number;
}

/**
 * 是否处于「子代理已封存后台 Bash 通知」的语义：封存表示主动不通知（同步子代理最终回复后命令会被
 * 终止、不再有通知），这类任务不能写停机精确 entry，也不能在恢复时补发。
 */
export function isSubagentBashNotificationsSealed(
  runtime: Pick<AgentRuntimeInternal, "config" | "backgroundTaskNotificationsSealed">,
): boolean {
  return runtime.config.taskType === "subagent_child" && runtime.backgroundTaskNotificationsSealed;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function nonEmptyString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function completedAtMs(value: unknown): number | undefined {
  if (value instanceof Date) return value.getTime();
  return finiteNumber(value);
}

interface BashBackgroundLaunchFacts {
  taskId: string;
  outputFile?: string;
}

/** 新 part：结算写进 `part.metadata.backgroundTask` 的结构化事实。 */
function readStructuredBackgroundTask(
  partMetadata: Record<string, unknown> | undefined,
): BashBackgroundLaunchFacts | undefined {
  const raw = partMetadata?.backgroundTask;
  if (!isRecord(raw)) return undefined;
  const taskId = nonEmptyString(raw.taskId);
  if (!taskId) return undefined;
  return {
    taskId,
    ...(nonEmptyString(raw.outputFile) ? { outputFile: String(raw.outputFile).trim() } : {}),
  };
}

// 旧 part 的四种后台启动回执（bash-model-content.ts 的 formatBackgroundStartForModel）：
// 显式 run_in_background、assistant 模式自动转后台、用户手动转后台、超时转后台。
const BASH_BACKGROUND_RECEIPT_PATTERNS: readonly RegExp[] = [
  /(?:^|\n)Command running in background with ID:\s*([^\s.]+)\./,
  /(?:^|\n)Command exceeded the assistant-mode blocking budget \([^)]*\) and was moved to the background with ID:\s*([^\s.]+)\./,
  /(?:^|\n)Command was manually backgrounded by user with ID:\s*([^\s.]+)\./,
  /(?:^|\n)Command did not complete within its [^\n]*? timeout and was moved to the background \(ID:\s*([^\s)]+)\)/,
];
const BASH_BACKGROUND_OUTPUT_PATTERN =
  /(?:^|\s)Output is being written to:\s*(.+?)(?:\.(?=\s|$)|$)/;

/** 旧 part：按启动回执文本解析 taskId 与输出文件路径。 */
function parseLegacyBackgroundReceipt(output: string): BashBackgroundLaunchFacts | undefined {
  for (const pattern of BASH_BACKGROUND_RECEIPT_PATTERNS) {
    const taskId = output.match(pattern)?.[1]?.trim();
    if (!taskId) continue;
    const rawOutputFile = output.match(BASH_BACKGROUND_OUTPUT_PATTERN)?.[1]?.trim();
    const outputFile =
      rawOutputFile && rawOutputFile.length > 0
        ? rawOutputFile.startsWith(".") && rawOutputFile.length === 1
          ? undefined
          : rawOutputFile
        : undefined;
    return { taskId, ...(outputFile ? { outputFile } : {}) };
  }
  return undefined;
}

/** 扫描 active messages 里所有后台启动过的 Bash part（不论哪个进程启动）。 */
function collectBashLaunches(
  messages: readonly MessageWithParts[],
): Map<string, PreviousRuntimeBashLaunch> {
  const launches = new Map<string, PreviousRuntimeBashLaunch>();
  for (const message of messages) {
    if (message.info.role !== "assistant") continue;
    for (const part of message.parts) {
      if (part.type !== "tool" || part.tool !== "Bash") continue;
      if (part.state.status !== "completed") continue;
      const facts =
        readStructuredBackgroundTask(part.metadata) ??
        (typeof part.state.output === "string"
          ? parseLegacyBackgroundReceipt(part.state.output)
          : undefined);
      if (!facts || launches.has(facts.taskId)) continue;
      const input = isRecord(part.state.input) ? part.state.input : {};
      launches.set(facts.taskId, {
        taskId: facts.taskId,
        callId: part.callID,
        startedAt: part.state.time.start,
        ...(nonEmptyString(input.description)
          ? { description: String(input.description).trim() }
          : {}),
        ...(nonEmptyString(input.command) ? { command: String(input.command).trim() } : {}),
        ...(facts.outputFile ? { outputFile: facts.outputFile } : {}),
      });
    }
  }
  return launches;
}

/** active transcript 里已经送过终态通知的 taskId（`<task-notification>` 块，parked 中间通知不算）。 */
function collectNotifiedTaskIds(messages: readonly MessageWithParts[]): Set<string> {
  const notified = new Set<string>();
  for (const message of messages) {
    for (const part of message.parts) {
      if (part.type !== "text") continue;
      for (const [block] of part.text.matchAll(TASK_NOTIFICATION_BLOCK_PATTERN)) {
        const taskId = block.match(TASK_ID_PATTERN)?.[1]?.trim();
        if (!taskId) continue;
        if (block.match(TASK_STATUS_PATTERN)?.[1]?.trim() === "parked") continue;
        notified.add(taskId);
      }
    }
  }
  return notified;
}

function normalizeBashTaskNotificationStatus(status: string): "completed" | "failed" | "killed" {
  switch (status) {
    case "completed":
      return "completed";
    case "cancelled":
    case "timed_out":
    case "killed":
    case "stopped":
      return "killed";
    default:
      return "failed";
  }
}

function parseStoredShutdownNotice(
  entry: SessionEntryInfo,
): StoredShutdownBackgroundNotice | undefined {
  if (entry.type !== SESSION_ENTRY_PREVIOUS_RUNTIME_BACKGROUND_NOTICE) return undefined;
  if (!isRecord(entry.data)) return undefined;
  const taskId = nonEmptyString(entry.data.taskId);
  const status = nonEmptyString(entry.data.status);
  if (!taskId || !status) return undefined;
  return {
    taskId,
    status,
    ...(nonEmptyString(entry.data.toolCallId)
      ? { toolCallId: String(entry.data.toolCallId).trim() }
      : {}),
    ...(nonEmptyString(entry.data.command) ? { command: String(entry.data.command).trim() } : {}),
    ...(nonEmptyString(entry.data.description)
      ? { description: String(entry.data.description).trim() }
      : {}),
    ...(finiteNumber(entry.data.exitCode) !== undefined
      ? { exitCode: finiteNumber(entry.data.exitCode) }
      : {}),
    ...(nonEmptyString(entry.data.outputFile)
      ? { outputFile: String(entry.data.outputFile).trim() }
      : {}),
    ...(finiteNumber(entry.data.completedAt) !== undefined
      ? { completedAt: finiteNumber(entry.data.completedAt) }
      : {}),
  };
}

async function readStoredShutdownNotices(
  runtime: AgentRuntimeInternal,
): Promise<StoredShutdownBackgroundNotice[]> {
  const store = runtime.sessionStore;
  const sessionEntries = store?.sessionEntries;
  if (!store || !sessionEntries) return [];
  try {
    // 保留接收者再调用：真实 SqliteSessionStore 的方法是原型方法，解构裸调会丢 this。
    const entries = await sessionEntries.call(store, {
      sessionID: runtime.sessionId,
      type: SESSION_ENTRY_PREVIOUS_RUNTIME_BACKGROUND_NOTICE,
    });
    return entries.flatMap((entry) => {
      const parsed = parseStoredShutdownNotice(entry);
      return parsed ? [parsed] : [];
    });
  } catch (error) {
    runtime.logger?.warn("Failed to read previous runtime background Bash notices", {
      ...traceContextToLogContext(runtime.rootTraceContext),
      errorMessage: error instanceof Error ? error.message : String(error),
      event: "session.resume.previous_runtime_bash_read_failed",
      module: "core.runtime",
      status: "failed",
    });
    return [];
  }
}

function bashBackgroundSubject(...candidates: readonly (string | undefined)[]): string {
  for (const candidate of candidates) {
    if (candidate) return candidate;
  }
  return "Bash background command";
}

function formatPreciseShutdownNotification(
  notice: StoredShutdownBackgroundNotice,
  launch: PreviousRuntimeBashLaunch,
): string {
  const subject = bashBackgroundSubject(
    notice.description,
    launch.description,
    notice.command,
    launch.command,
  );
  const status = normalizeBashTaskNotificationStatus(notice.status);
  const exitSuffix = notice.exitCode !== undefined ? ` (exit code ${notice.exitCode})` : "";
  const summary =
    status === "completed"
      ? `Background command "${subject}" completed${exitSuffix}`
      : status === "killed"
        ? `Background command "${subject}" was stopped when the ZCode runtime shut down${exitSuffix}`
        : `Background command "${subject}" failed${exitSuffix}`;
  const outputFile = notice.outputFile ?? launch.outputFile;
  return formatTaskNotification({
    ...(outputFile ? { outputFile } : {}),
    status,
    summary,
    taskId: notice.taskId,
    taskType: "local_bash",
    toolUseId: notice.toolCallId ?? launch.callId,
  });
}

function formatUnknownInterruptedNotification(launch: PreviousRuntimeBashLaunch): string {
  const subject = bashBackgroundSubject(launch.description, launch.command);
  return formatTaskNotification({
    ...(launch.outputFile ? { outputFile: launch.outputFile } : {}),
    status: "failed",
    summary: `Background command "${subject}" did not finish: the ZCode runtime process exited before it reported a result, so its outcome is unknown`,
    taskId: launch.taskId,
    taskType: "local_bash",
    toolUseId: launch.callId,
  });
}

/**
 * 上一代 runtime 停机或退出时仍在后台运行的 Bash 命令，汇总成给模型的提醒正文。
 *
 * 只补事实，不自动重跑；恢复本身不开新轮，由下一轮作为 task_status 隐藏提醒落盘送达。
 */
export async function collectPreviousRuntimeBashInterruptions(
  this: AgentRuntimeInternal,
  messages: readonly MessageWithParts[],
  runtimeStartedAt: number = performance.timeOrigin,
): Promise<string | undefined> {
  if (isSubagentBashNotificationsSealed(this)) return undefined;
  const notified = collectNotifiedTaskIds(messages);
  const launches = collectBashLaunches(messages);
  const registry = this.runtimeTaskRegistry;
  const handled = new Set<string>();

  const preciseNotices: string[] = [];
  const storedNotices = await readStoredShutdownNotices(this);
  for (const notice of storedNotices) {
    const launch = launches.get(notice.taskId);
    // 没有对应启动 part（例如启动已被 rewind 掉）的旧 entry 不生效，防止幽灵通知。
    if (!launch) continue;
    if (handled.has(notice.taskId)) continue;
    if (registry.get(notice.taskId)) continue;
    if (notified.has(notice.taskId)) continue;
    handled.add(notice.taskId);
    preciseNotices.push(formatPreciseShutdownNotification(notice, launch));
  }

  const unknownNotices: string[] = [];
  for (const launch of launches.values()) {
    if (handled.has(launch.taskId)) continue;
    // 本进程启动的任务不在上一代遗留范围；本进程内的停机由上面的精确 entry 覆盖。
    if (launch.startedAt >= runtimeStartedAt) continue;
    if (registry.get(launch.taskId)) continue;
    if (notified.has(launch.taskId)) continue;
    handled.add(launch.taskId);
    unknownNotices.push(formatUnknownInterruptedNotification(launch));
  }

  const segments: string[] = [];
  if (preciseNotices.length > 0) {
    segments.push(
      [
        "The previous ZCode runtime process for this workspace shut down before these background Bash commands reported their result. Their final state was recorded during shutdown; no completion notification was delivered.",
        "Check the output file if you need the last output. Decide whether the work still needs to be run; nothing was re-run automatically.",
        "",
        ...preciseNotices,
      ].join("\n"),
    );
  }
  if (unknownNotices.length > 0) {
    segments.push(
      [
        "The previous ZCode runtime process for this workspace exited before these background Bash commands finished, so their results were never reported. A command may have been stopped with the runtime or left running outside it.",
        "Check each output file to see how far the command got before deciding whether it completed or needs to be run again. Tell the user if they are waiting on it.",
        "",
        ...unknownNotices,
      ].join("\n"),
    );
  }
  return segments.length > 0 ? segments.join("\n\n") : undefined;
}

/**
 * 可控停机时写一条精确终态 entry。调用方保证「终端通知本应发出但被 shuttingDown 守卫丢弃」；
 * 重复调用写同一 id，缺失字段从 runtime task registry 补齐。
 *
 * 写失败只 warn，不阻断关闭；下次恢复走未知结果对账兜底。
 */
export async function recordShutdownBackgroundTaskNotice(
  this: AgentRuntimeInternal,
  facts: ShutdownBackgroundTaskNoticeFacts,
  traceContext: TraceContext = this.rootTraceContext,
): Promise<void> {
  const store = this.sessionStore;
  const saveSessionEntry = store?.saveSessionEntry;
  if (!store || !saveSessionEntry) return;
  const registryTask = this.runtimeTaskRegistry.get(facts.taskId);
  const status = nonEmptyString(facts.status);
  if (!status) return;
  const data: Record<string, unknown> = {
    taskId: facts.taskId,
    status,
    ...(nonEmptyString(facts.toolCallId ?? registryTask?.parentToolCallId)
      ? { toolCallId: String(facts.toolCallId ?? registryTask?.parentToolCallId).trim() }
      : {}),
    ...(nonEmptyString(facts.command ?? registryTask?.command)
      ? { command: String(facts.command ?? registryTask?.command).trim() }
      : {}),
    ...(nonEmptyString(facts.description ?? registryTask?.description)
      ? { description: String(facts.description ?? registryTask?.description).trim() }
      : {}),
    ...(finiteNumber(facts.exitCode ?? registryTask?.exitCode) !== undefined
      ? { exitCode: finiteNumber(facts.exitCode ?? registryTask?.exitCode) }
      : {}),
    ...(nonEmptyString(facts.outputFile ?? registryTask?.outputFile)
      ? { outputFile: String(facts.outputFile ?? registryTask?.outputFile).trim() }
      : {}),
    ...(completedAtMs(facts.completedAt ?? registryTask?.completedAt) !== undefined
      ? { completedAt: completedAtMs(facts.completedAt ?? registryTask?.completedAt) }
      : {}),
  };
  const now = this.now().getTime();
  const entry: SessionEntryInfo = {
    id: shutdownBackgroundNoticeEntryId(facts.taskId),
    sessionID: this.sessionId,
    type: SESSION_ENTRY_PREVIOUS_RUNTIME_BACKGROUND_NOTICE,
    touchSession: false,
    time: { created: now, updated: now },
    data,
  };
  const warnPersistFailed = (error: unknown) => {
    this.logger?.warn("Failed to persist background Bash shutdown notice", {
      ...traceContextToLogContext(traceContext),
      errorMessage: error instanceof Error ? error.message : String(error),
      event: "session.background_shutdown_notice.persist_failed",
      module: "core.runtime",
      status: "failed",
      taskId: facts.taskId,
    });
  };
  let write: Promise<void>;
  try {
    write = Promise.resolve(saveSessionEntry.call(store, entry)).then(
      () => undefined,
      warnPersistFailed,
    );
  } catch (error) {
    warnPersistFailed(error);
    return;
  }
  // 关闭期间写入必须被常驻池/关闭流程等到，不能和随后关闭的 session store 竞态。
  if (this.trackResidencyBlockingWork) {
    await this.trackResidencyBlockingWork(write);
  } else {
    await write;
  }
}
