import {
  dropTrailingHighSurrogate,
  type ModelUsage,
  type SubagentResultMeta,
  type SubagentStopInitiator,
} from "@zcode/contracts";
import { formatTaskNotification } from "../runtime-task/notification.js";
import type { SubagentFailureRecovery } from "./failure-recovery.js";
import { formatSubagentFailureGuidance } from "./failure-recovery.js";

/**
 * parked：后台子代理 parked 时的中间通知，不是这次运行的终态（07-subagent.md「子代理自己的后台工作」）。
 * 崩溃后的对账按 `<status>` 区分中间通知和终态通知。
 * 合并 D4：fork 的 stopped 与上游的 killed 并集为五值内部词表，结构化结果映射 stopped→killed、排除 parked。
 */
export type LocalAgentTaskNotificationStatus = "completed" | "failed" | "stopped" | "killed" | "parked";

const UNKNOWN_ERROR = "Unknown error";
/** 结构化 error 的上限，与 workflow 行的 error 相同。 */
const SUBAGENT_RESULT_ERROR_MAX_CHARS = 2_000;

export interface LocalAgentTaskNotificationInput {
  agentId: string;
  agentType: string;
  description: string;
  error?: string;
  /**
   * 失败的「可续跑性」分类，由失败现场用 `classifySubagentFailure(error)` 现算。
   * 缺省（例如测试或非 model 失败）时退回条件式指引，不假装知道原因。
   */
  failureRecovery?: SubagentFailureRecovery;
  outputFile: string;
  parentToolCallId: string;
  result?: string;
  status: LocalAgentTaskNotificationStatus;
  /**
   * 谁停的（`stopped` 才有意义）。由 `subagentPort.stopTask` 的调用方转交：
   * `TaskStop` → `"model"`，GUI / 面板 / 远端的停止按钮 → `"user"`，系统清扫不填。
   * 通知据此给不同动作，而不是把已知事实交回给模型猜（spec D8）。
   */
  stopInitiator?: SubagentStopInitiator;
  totalDurationMs?: number;
  totalTokens?: number;
  totalToolUseCount?: number;
  usage?: ModelUsage;
}

export function formatLocalAgentTaskNotification(input: LocalAgentTaskNotificationInput): string {
  const notification = formatTaskNotification({
    agentId: input.agentId,
    description: input.description,
    error: input.error,
    outputFile: input.outputFile,
    result: input.result,
    status: input.status,
    subagentType: input.agentType,
    summary: formatLocalAgentNotificationSummary(input),
    taskId: input.agentId,
    taskType: "local_agent",
    toolUseId: input.parentToolCallId,
    // completed 与 parked（中间通知，统计到此为止）带 <usage>；failed / killed 不带。
    usage:
      input.status === "completed" || input.status === "parked"
        ? {
            durationMs: input.totalDurationMs,
            modelUsage: input.usage,
            toolUseCount: input.totalToolUseCount,
            totalTokens: input.totalTokens,
          }
        : undefined,
  });
  const nextSteps = formatLocalAgentNextSteps(input); // next-steps 必须落在 `</task-notification>` **之前**：父侧按 XML 节读内容，闭合标签之外的
  // 散文会失联。usage 之后是 local_agent 分支内唯一的追加位（未越界到外部）。
  return nextSteps ? insertBeforeTaskNotificationClose(notification, nextSteps) : notification;
}

const TASK_NOTIFICATION_CLOSE = "</task-notification>";

function insertBeforeTaskNotificationClose(notification: string, nextSteps: string): string {
  const close = notification.lastIndexOf(TASK_NOTIFICATION_CLOSE);
  if (close < 0) return notification;
  // 只转义会破坏 XML 结构的三个字符：引号必须原样保留。指引里带着
  // `SendMessage with to: 'agent_x'`，转成 &apos;/&quot; 会让父代理多绕一步、
  // 甚至把实体当 id 抄进 to 字段。
  const escaped = nextSteps.replace(/&/gu, "&amp;").replace(/</gu, "&lt;").replace(/>/gu, "&gt;");
  return `${notification.slice(0, close)}<next-steps>\n${escaped}\n</next-steps>\n${notification.slice(close)}`;
}

/**
 * 与通知文本同一份输入生成的结构化终态，随 originMeta 下发。
 * App 的“执行失败”hover 读这里的 error，不解析 summary 文本。中间通知（parked）不是终态，没有这一项。
 */
export function localAgentSubagentResult(input: {
  error?: string;
  status: Exclude<LocalAgentTaskNotificationStatus, "parked">;
}): SubagentResultMeta {
  if (input.status === "failed") {
    return { status: "failed", error: boundStructuredError(failureReason(input.error)) };
  }
  // 协议侧终态词表仍是 killed；本仓通知内部用 stopped 表达「被停止」。
  return { status: input.status === "stopped" ? "killed" : input.status };
}

// 修复原因：结构化 error 随 originMeta 进入轮头和每一帧快照，原样复制超长的 provider 原文
// 会让快照和持久化 metadata 膨胀。只截这里；模型看到的 summary 仍是全文。
function boundStructuredError(error: string): string {
  if (error.length <= SUBAGENT_RESULT_ERROR_MAX_CHARS) return error;
  return `${dropTrailingHighSurrogate(error.slice(0, SUBAGENT_RESULT_ERROR_MAX_CHARS - 1))}…`;
}

// 修复原因：用 `||` 兜底时，只有空白的 error 不会变成 Unknown error，
// summary 会以 "failed: " 加空白结尾，hover 也是空白。
function failureReason(error: string | undefined): string {
  return error?.trim() ? error : UNKNOWN_ERROR;
}

function formatLocalAgentNotificationSummary(
  input: Pick<
    LocalAgentTaskNotificationInput,
    "agentType" | "description" | "error" | "result" | "status" | "stopInitiator"
  >,
): string {
  // parked 是中间通知：补上游分支文案，明确它在等自己的后台工作、不是终态（合并 D4）。
  if (input.status === "parked") {
    return `Agent ${input.agentType} task "${input.description}" is waiting on its own background work.`;
  }
  // 谁停的是运行时已知的事实，写进 summary：通知被 120k 上限截断后，父代理至少还读得到这一行。
  // 上游调用点用 killed 表达同一终态，合并后一并走 stoppedSummaryPhrase（输入字段统一 stopInitiator）。
  if (input.status === "stopped" || input.status === "killed") {
    return `Agent ${input.agentType} task "${input.description}" ${stoppedSummaryPhrase(input.stopInitiator)}`;
  }
  const summary = `Agent ${input.agentType} task "${input.description}" ${input.status}.`;
  const error = input.status === "failed" && input.error?.trim() ? input.error : undefined;
  // 修复原因：失败 summary 是 Agent 卡“子智能体输出”的来源，必须保留原前缀并
  // 直接追加与 <error> 相同的失败原因；completed 文案保持不变。
  if (error) return `${summary} ${error}`;
  // 空 result 的同义短句：终态通知可能被 120k 上限截断，summary 是父代理至少还能
  // 读到的一行。丢了结论的子代理要被告知去续跑，而不是重开一个同任务的（spec
  // `subagent-continuation-copy.md` D3/D5）。
  if (input.status === "completed" && isBlankResult(input.result)) {
    return `${summary} It did the work but its final message was lost; resume it with SendMessage to its agentId instead of re-dispatching.`;
  }
  return summary;
}

/** result 缺席、空串或全空白都算「丢了结论」：provider 截断时送到这里的就是空串。 */
function isBlankResult(result: string | undefined): boolean {
  return result === undefined || result.trim().length === 0;
}

/** stopped 的 summary 短语，与 workflow 的 `buildWorkflowTaskSummary` 同一口径。 */
function stoppedSummaryPhrase(initiator: SubagentStopInitiator | undefined): string {
  switch (initiator) {
    case "user":
      return "was stopped by the user.";
    case "model":
      return "was stopped by you (TaskStop).";
    default:
      return "was stopped by the system.";
  }
}

/**
 * 终态通知的下一步指引（spec `subagent-continuation-copy.md` D4/D5）。
 *
 * 子代理续跑（SendMessage 到同一 agentId，runner 复用同一子会话）比重开便宜一个量级——
 * 工具结果与上下文都还在。父代理此前没有任何地方被告知这一点，于是「一个返回空输出 /
 * 一个失败」的默认反应是重新派发，把已花的 token 与已产出的工作一起作废。
 *
 * failed 支优先用失败现场算好的 `failureRecovery` 说清类型与处置；拿不到分类时才退回
 * 条件式判据，不凭空编一个 taxonomy。
 */
function formatLocalAgentNextSteps(
  input: Pick<
    LocalAgentTaskNotificationInput,
    "agentType" | "description" | "error" | "failureRecovery" | "result" | "status" | "stopInitiator"
  > & { agentId: string },
): string | undefined {
  if (input.status === "completed" && isBlankResult(input.result)) {
    return [
      "This agent did the work but its final message was lost. Do NOT re-dispatch the same task.",
      `Call SendMessage with to: "${input.agentId}" to have it finish and report: say what it already covered, what is still missing, and what not to redo.`,
    ].join("\n");
  }
  if (input.status === "failed") {
    // 有分类就照实说类型与处置；没有分类（非 model 失败、旧调用点）才退回条件式文案。
    // 父代理拿到的 <error> 只是根因字符串，它读不出「瞬时抖动」还是「配置错了」，
    // 这正是上一轮它把 provider 抖动当成任务失败、直接重派的原因。
    if (input.failureRecovery) {
      return formatSubagentFailureGuidance(input.failureRecovery, input.agentId);
    }
    return [
      "This agent failed; the <error> above is the cause. If it looks like something interrupted work the agent had already done (a timeout, a provider failure, a truncated stream), resume it with SendMessage to its agentId instead of re-dispatching; otherwise fix what the error names, or change the scope and dispatch a new agent.",
    ].join("\n");
  }
  if (input.status === "stopped" || input.status === "killed") {
    // 「谁停的」是运行时已知的事实（spec D8）：三档给不同动作，不让模型猜。
    // 对用户刚停掉的代理说「还想要就续跑」，正是工作流 deliveryGuidance 点名的反模式。
    switch (input.stopInitiator) {
      case "user":
        return "The user stopped this agent on purpose. That is a decision, not a failure: do not resume it and do not dispatch a replacement unless the user asks you to.";
      case "model":
        return "You stopped this agent with TaskStop, so it did not fail. Resume it with SendMessage to its agentId if it should keep working, or dispatch a new agent if the scope changed.";
      default:
        return "This agent was stopped by the system, not by you and not by the user — for example because its conversation branch was discarded. Do not resume it or dispatch a replacement for that branch.";
    }
  }
  return undefined;
}

export interface LocalAgentTaskRevivedNotificationInput {
  agentId: string;
  agentType: string;
  description: string;
  outputFile: string;
  parentToolCallId: string;
}

/**
 * 复活可见性通知（spec `subagent-input-revival.md` D8）：同一 taskId、非终态
 * running——父代理据此知道「这个子代理又活了」，等它的终态通知而不是重开一个。
 * 刻意不复用终态格式化器：那条路绑定 finalize 数据（error/result/usage），
 * 复活时还没有结果可言。status=「running」也让投递期的过期消解规则
 * （spec `background-notification-supersession.md`）永远不会误杀它。
 */
export function formatLocalAgentTaskRevivedNotification(
  input: LocalAgentTaskRevivedNotificationInput,
): string {
  return formatTaskNotification({
    agentId: input.agentId,
    description: input.description,
    outputFile: input.outputFile,
    status: "running",
    subagentType: input.agentType,
    summary:
      `Agent ${input.agentType} task "${input.description}" was resumed and is running again. ` +
      "Wait for its completion notification; do not dispatch a duplicate agent for the same work.",
    taskId: input.agentId,
    taskType: "local_agent",
    toolUseId: input.parentToolCallId,
  });
}
