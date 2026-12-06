import type { LogContext } from "@zcode/contracts";
import {
  INTENT_CONTINUATION_CORE_HARD_LIMIT,
  type IntentContinuationPreferences,
} from "@zcode/shared";
import { traceContextToLogContext } from "../deps.js";
import type { AgentRuntimeInternal } from "../internal.js";
import type { RegularTurnLoopState } from "./turn-loop-state.js";
import { appendContinuationReminder } from "./turn-output-token-continuation.js";

/**
 * 光说不做护栏：模型说「接下来去做某事」却零工具调用收尾时，追一条隐藏提醒让它接着做。
 * 词表来自 shared 的同一份默认值；句子结构规则固定不可调（回测里固定规则负责排除误报）。
 */

export const INTENT_CONTINUATION_PROMPT =
  "Your last reply described what you are about to do next, but you stopped without " +
  "calling any tools. If that work is not done yet, do it now with tool calls instead " +
  "of describing it again. Before repeating any step, check whether it already ran in " +
  "this conversation: never repeat side-effecting actions such as committing, pushing, " +
  "sending, or deleting. If everything is already done, or the next step needs a " +
  "decision from the user, say so in one sentence and stop.";

export type IntentContinuationReason =
  | "disabled"
  | "subagent"
  | "finish_reason"
  | "limit"
  | "tool_calls"
  | "empty"
  | "too_long"
  | "second_person"
  | "done"
  | "handoff"
  | "structured"
  | "question"
  | "plan"
  | "probe"
  | "none";

export interface IntentContinuationRules {
  done: RegExp | null;
  handoff: RegExp | null;
  secondPerson: RegExp | null;
  plan: RegExp | null;
  probe: RegExp;
  structured: RegExp;
  question: RegExp;
}

export interface IntentContinuationDecision {
  hit: boolean;
  reason: IntentContinuationReason;
  textLength: number;
  continuationCount: number;
  toolCallCount: number;
}

export interface IntentContinuationEvaluationInput {
  text: string;
  finishReason: string | undefined;
  turnToolCallCount: number;
  continuationCount: number;
  config: IntentContinuationPreferences | undefined;
  isSubagentChild: boolean;
}

function escapeRegExp(word: string): string {
  return word.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** 空词表返回 null，避免编译出匹配一切的 alternation 空分支。 */
function compileAlternation(words: readonly string[]): string | null {
  if (words.length === 0) return null;
  return [...words]
    .filter((word) => word.length > 0)
    .sort((a, b) => b.length - a.length)
    .map(escapeRegExp)
    .join("|");
}

export function buildIntentContinuationRules(
  config: IntentContinuationPreferences,
): IntentContinuationRules {
  const doneWords = compileAlternation(config.doneRoots);
  const handoffWords = compileAlternation(config.handoffMarkers);
  const secondPersonWords = compileAlternation(config.secondPerson);
  const planWords = compileAlternation(config.planMarkers);
  const probeWords = compileAlternation(config.probeVerbs);
  const doneSource = doneWords
    ? `(?:已经|已)[^。！？\\n]{0,8}(?:${doneWords})|(?:${doneWords})了|开始[^。！？\\n]{0,8}了`
    : "开始[^。！？\\n]{0,8}了";
  return {
    done: new RegExp(doneSource),
    handoff: handoffWords ? new RegExp(handoffWords) : null,
    secondPerson: secondPersonWords ? new RegExp(secondPersonWords) : null,
    plan:
      planWords && probeWords
        ? new RegExp(`(?:${planWords})[^。！？\\n]{0,15}?(?:${probeWords})`)
        : null,
    probe: new RegExp("(?:用|拿)[^。！？\\n]{1,20}?(?:测试|验证|确认|检查)一下"),
    structured: new RegExp(
      "(^|\\n)\\s*([-*•]|\\d+[.、)])\\s+|\\n\\|[-: ]+\\||```|https?://|\\n#{1,4}\\s",
    ),
    question: new RegExp("[？?]\\s*$"),
  };
}

/** 纯文本分类，顺序不可调换：先排除，后命中。 */
export function classifyIntentContinuation(
  text: string,
  rules: IntentContinuationRules,
  maxTextLength: number,
): IntentContinuationReason {
  if (text.trim().length === 0) return "empty";
  if (text.length > maxTextLength) return "too_long";
  if (rules.secondPerson?.test(text)) return "second_person";
  if (rules.done?.test(text)) return "done";
  if (rules.handoff?.test(text)) return "handoff";
  if (rules.structured.test(text)) return "structured";
  if (rules.question.test(text)) return "question";
  if (rules.plan?.test(text)) return "plan";
  if (rules.probe.test(text)) return "probe";
  return "none";
}

function decision(
  reason: IntentContinuationReason,
  textLength: number,
  continuationCount: number,
  toolCallCount: number,
): IntentContinuationDecision {
  return {
    hit: reason === "plan" || reason === "probe",
    reason,
    textLength,
    continuationCount,
    toolCallCount,
  };
}

/** 4.1 的完整闸门：任一条件不满足即不续跑，文本判定放最后。 */
export function evaluateIntentContinuation(
  input: IntentContinuationEvaluationInput,
): IntentContinuationDecision {
  const { config, text, continuationCount, turnToolCallCount } = input;
  const base = [text.length, continuationCount, turnToolCallCount] as const;
  if (!config || config.enabled !== true) return decision("disabled", ...base);
  if (input.isSubagentChild) return decision("subagent", ...base);
  if ((input.finishReason ?? "").trim().toLowerCase() !== "stop") {
    return decision("finish_reason", ...base);
  }
  const limit = Math.min(config.maxContinuations, INTENT_CONTINUATION_CORE_HARD_LIMIT);
  if (continuationCount >= limit) return decision("limit", ...base);
  if (turnToolCallCount < config.minToolCalls) return decision("tool_calls", ...base);
  const reason = classifyIntentContinuation(
    text,
    buildIntentContinuationRules(config),
    config.maxTextLength,
  );
  return decision(reason, ...base);
}

export function logIntentContinuation(
  runtime: AgentRuntimeInternal,
  state: RegularTurnLoopState,
  result: IntentContinuationDecision,
): void {
  const context = {
    ...traceContextToLogContext(state.turnTraceContext),
    event: "model.response.intent_continuation",
    module: "core.runtime",
    // 这里的 status 是「是否续跑」的业务结果，不是日志生命周期状态；公共 LogContext 的
    // status 只收 started/completed 等，故在此收窄，日志字段仍按 spec 输出 continued/skipped。
    status: (result.hit ? "continued" : "skipped") as LogContext["status"],
    reason: result.reason,
    textLength: result.textLength,
    continuationCount: result.continuationCount,
    toolCallCount: result.toolCallCount,
  };
  if (result.hit) {
    runtime.logger?.info("Intent continuation triggered", context);
  } else {
    runtime.logger?.debug("Intent continuation evaluated", context);
  }
}

export async function appendIntentContinuation(
  runtime: AgentRuntimeInternal,
  state: RegularTurnLoopState,
): Promise<void> {
  await appendContinuationReminder(runtime, state, INTENT_CONTINUATION_PROMPT);
  state.intentContinuationCount += 1;
}
