import { CoreErrorType, type TraceContext } from "@zcode/contracts";
import { traceContextToLogContext, type ToolExecutionResult } from "../deps.js";
import {
  INTERRUPT_MARKER_SOURCE,
  PROCESS_CRASH_MARKER_SOURCE,
  type RuntimeMessageEntry,
  type RuntimeMessageSource,
} from "../../agent/message-history.js";
import type { AgentRuntimeInternal } from "../internal.js";
import type { RegularTurnLoopState } from "./turn-loop-state.js";
import { buildProjectionAnchor } from "./projection-anchor.js";
import { persistRuntimeReminderMessage } from "./runtime-reminder-persistence.js";
import { commitTurnRequestEntries } from "./turn-output-token-continuation.js";

/** 用户停止本轮后，下一次请求里模型看到的标记：模型请求阶段与工具执行阶段文字不同。 */
const INTERRUPT_MARKER = "[Request interrupted by user]";
const TOOL_USE_INTERRUPT_MARKER = "[Request interrupted by user for tool use]";

/**
 * 宿主进程崩溃后，冷恢复补写的边界标记。
 *
 * 与用户取消同形（普通 user 文本、隐藏提醒、模型可见），但文案明确「不是用户停止的」，
 * 让模型知道上一轮的未完成状态来自进程死亡，而不是用户否决。不要自动重放那一轮：
 * 工具可能已经真正执行过，重放会重复副作用（见 resume.ts 的判定处）。
 */
const PROCESS_CRASH_MARKER = "[Previous turn interrupted by process crash]";

/** 用户停止时，被取消的工具（未开始、执行中、等待权限）统一给模型这段文字。 */
export const USER_STOPPED_TOOL_RESULT_CONTENT =
  "The user doesn't want to proceed with this tool use. The tool use was rejected (eg. if it was a file edit, the new_string was NOT written to the file). STOP what you are doing and wait for the user to tell you how to proceed.";

/**
 * 用户停止的工具批次：被取消的工具结果改用上面的固定文字。
 * 只换给模型的 modelContent（冷恢复从 part metadata 重放同一文字）；error.message 不变，
 * 工具卡片仍显示各工具自己的取消原因。停止前已完成的结果保持原样。
 * send-now 抢占不换：它是为了交付下一条输入，保持各工具自己的取消文字。
 */
export function withUserStoppedToolResultContent(
  runtime: AgentRuntimeInternal,
  state: RegularTurnLoopState,
  results: ToolExecutionResult[],
): ToolExecutionResult[] {
  if (!state.turnAbortSignal.aborted) return results;
  if (runtime.activeForegroundExecution?.preserveQueueAutoDrainOnCancel === true) return results;
  return results.map((result) =>
    result.error?.type === CoreErrorType.ToolCancelled
      ? { ...result, modelContent: USER_STOPPED_TOOL_RESULT_CONTENT }
      : result,
  );
}

/**
 * 停止的轮次在已提交的 assistant / tool result 之后追加一条普通 user 文本标记。
 * 持久化成功才写入历史；冷恢复按 runtimeMessage.source 还原同一条 entry。
 * 与动态公告同一种隐藏提醒记录，不写顶层 source：旧版本 App 按封闭列表校验该字段。
 */
export async function appendInterruptMarker(
  runtime: AgentRuntimeInternal,
  state: RegularTurnLoopState,
  traceContext: TraceContext,
): Promise<void> {
  const entry = await persistInterruptMarker(
    runtime,
    traceContext,
    state.interruptedDuringToolBatch ? TOOL_USE_INTERRUPT_MARKER : INTERRUPT_MARKER,
    INTERRUPT_MARKER_SOURCE,
  );
  if (entry) commitTurnRequestEntries(runtime, state.turnRequestState, [entry]);
}

/**
 * 冷恢复时补写崩溃边界标记（source `process_crash`）。只负责落盘并接回当前进程的
 * messageHistory，使下一次模型请求能看到它；它不开轮、不触发模型重跑，也不进可见对话。
 *
 * 调用方必须先确认「上一轮确实没走完」且本轮尚无 interrupt_marker / process_crash 标记
 * （去重与幂等），本函数自身不判重。
 */
export async function appendProcessCrashMarker(
  runtime: AgentRuntimeInternal,
  traceContext: TraceContext,
): Promise<void> {
  const entry = await persistInterruptMarker(
    runtime,
    traceContext,
    PROCESS_CRASH_MARKER,
    PROCESS_CRASH_MARKER_SOURCE,
  );
  if (entry) runtime.messageHistory.addEntries([entry]);
}

/**
 * 落一条隐藏提醒形态的中断/崩溃标记，返回带时间的条目；落盘失败只丢这条上下文并返回
 * undefined，由调用方决定是否影响主流程（取消路径必须继续上抛取消错误）。
 */
async function persistInterruptMarker(
  runtime: AgentRuntimeInternal,
  traceContext: TraceContext,
  text: string,
  source: RuntimeMessageSource,
): Promise<RuntimeMessageEntry | undefined> {
  let entry: RuntimeMessageEntry = {
    message: { role: "user", content: text },
    metadata: { source },
  };
  try {
    // 与其他隐藏提醒一样不移动对话指针。
    entry = await persistRuntimeReminderMessage.call(runtime, entry, traceContext, {
      anchor: buildProjectionAnchor(traceContext, "synthetic"),
    });
  } catch (error) {
    // 取消错误仍要继续上抛；标记写入失败只缺这一条上下文，不能替换取消结果。
    runtime.logger?.warn("Failed to persist interrupt marker", {
      ...traceContextToLogContext(traceContext),
      errorMessage: error instanceof Error ? error.message : String(error),
      event: "turn.interrupt_marker.persist_failed",
      module: "core.runtime",
      source,
    });
    return undefined;
  }
  return entry;
}
