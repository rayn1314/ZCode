import {
  SessionEventType,
  createChildTraceContext,
  runWithModelInvocationContext,
  traceContextToLogContext,
} from "../deps.js";
import type {
  MessageId,
  Model,
  ModelInputMessage,
  ModelSelection,
  SessionEvent,
  TraceContext,
} from "../deps.js";
import type { AgentTelemetryCausation, JsonSchema, ModelRequestDependencies } from "@zcode/contracts";
import type { AgentRuntimeInternal } from "../internal.js";
import { createRefreshRuntimeHeadersBeforeModelAttempt } from "./model-runtime-headers.js";
import { recordModelUsageFact } from "./usage-observability.js";
import { createRuntimeModel } from "./runtime-model.js";
import { cloneModelSelection } from "../model-selection.js";
import { auxiliaryModelOptions } from "../../model/auxiliary-model-options.js";
import { getOffPeakExecution } from "../off-peak/runtime.js";
import { latestAnnouncedLanguage } from "./context-refresh.js";

export interface TitleModelContext {
  selection: ModelSelection | undefined;
  requestDependencies?: ModelRequestDependencies;
  release(): void;
}

export function retainTitleModelContext(
  runtime: AgentRuntimeInternal,
  offPeakExecutionId?: string,
): TitleModelContext {
  const explicitSelection = runtime.config.titleGeneration?.modelSelection;
  const execution = getOffPeakExecution(runtime);
  const idle = execution && !execution.lifecycle.terminal && !execution.lifecycle.ownedByUser;
  // 标题先异步读库，主轮可能在此期间结束；必须在入队时冻结选择并独立保留票据。
  if (!explicitSelection && idle && execution.executionId === offPeakExecutionId) {
    const binding = execution.authority.createBinding();
    return {
      selection: cloneModelSelection(execution.selection),
      requestDependencies: binding.requestDependencies,
      release: () => binding.release(),
    };
  }
  // 独立标题遵循自己的配置；未归属闲时执行的调用不能借用临时 Session 闲时模型。
  const selection =
    explicitSelection ?? (idle ? execution.ordinarySelection : runtime.getSessionModelSelection());
  return { selection: selection && cloneModelSelection(selection), release() {} };
}

export const SESSION_TITLE_QUERY_SOURCE = "session_title";
export const GOAL_SUMMARY_TITLE_QUERY_SOURCE = "goal_summary_title";

const TITLE_GENERATION_TIMEOUT_MS = 60_000;
/**
 * 标题只需要几十个 token。统一辅助预算是 5000，对不服从格式的模型等于放行整段答案；
 * 这里收紧到 512，同时给推理 token 留足余量（部分 provider 把它算进输出预算，
 * 压得过低会先把正文挤空 → empty_reply）。
 */
const TITLE_MAX_OUTPUT_TOKENS = 512;

interface TitleGenerationOptions {
  causation?: AgentTelemetryCausation;
  messageID?: MessageId;
  querySource: string;
  traceContext: TraceContext;
  modelContext?: TitleModelContext;
}

export async function generateTitleCandidate(
  this: AgentRuntimeInternal,
  input: string,
  options: TitleGenerationOptions,
): Promise<{ modelSelection: ModelSelection; title: string; traceContext: TraceContext } | null> {
  const titleTelemetry = this.agentTelemetry.detached({
    causation: options.causation,
    executionKind: "background",
    operation:
      options.querySource === GOAL_SUMMARY_TITLE_QUERY_SOURCE
        ? "goal_title_generation"
        : "session_title_generation",
    targetKind: options.querySource === GOAL_SUMMARY_TITLE_QUERY_SOURCE ? "goal" : "session",
    trigger: "turn",
    traceContext: options.traceContext,
  });
  return titleTelemetry.run(async () => {
    try {
      const result = await generateTitleCandidateImpl.call(this, input, options);
      titleTelemetry.setResultType(result ? "metadata" : "other");
      titleTelemetry.finishCompleted();
      return result;
    } catch (error) {
      titleTelemetry.finishFailed("execute", "unknown", error);
      throw error;
    }
  });
}

async function generateTitleCandidateImpl(
  this: AgentRuntimeInternal,
  input: string,
  options: TitleGenerationOptions,
): Promise<{ modelSelection: ModelSelection; title: string; traceContext: TraceContext } | null> {
  const context = options.modelContext ?? retainTitleModelContext(this);
  const requestedModelSelection = context.selection;
  if (!requestedModelSelection) return null;
  const baseModel = createRuntimeModel(this, {
    selection: requestedModelSelection,
    requestDependencies: context.requestDependencies,
  });
  const model = baseModel.bind(auxiliaryModelOptions(baseModel));
  const modelSelection = cloneModelSelection(requestedModelSelection);
  const modelTraceContext = createChildTraceContext(options.traceContext, {
    attributes: {
      model: `${model.providerId}/${model.modelId}`,
      querySource: options.querySource,
      ...(options.messageID ? { titleMessageId: options.messageID } : {}),
    },
  });
  const events: SessionEvent[] = [];
  // title 跨 turn 存活，但不能跨所属 runtime 的关闭；超时与关闭共用实际请求取消链。
  const titleAbortSignal = AbortSignal.any([
    this.shutdownSignal,
    AbortSignal.timeout(positiveTimeoutMs(this.config.titleGeneration?.timeoutMs)),
  ]);
  titleAbortSignal.throwIfAborted();

  const { result, toolCallCount } = await runTitleAttempt.call(this, {
    abortSignal: titleAbortSignal,
    events,
    // 有 Host 时标题在首轮结束后才生成，这时设置了回复语言的会话历史里已有公告；按它写标题，
    // 不再向 Host 读取。没有公告时保持跟随用户语言（docs/i18n/agent-reply-language.md）。
    messages: buildTitleMessages(
      input,
      latestAnnouncedLanguage(this.messageHistory.borrowReadOnlyRuntimeEntries()),
    ),
    model,
    modelTraceContext,
    options,
    supportsJsonSchema: model.properties.supportsJsonSchemaOutput,
  });
  if (toolCallCount > 0) {
    // tools 显式为空却返回工具调用，说明这一轮根本不是标题任务。
    logTitleGenerationSkipped.call(
      this,
      options.querySource,
      modelTraceContext,
      "tool_calls_returned",
      result.finishReason,
    );
    return null;
  }
  const parsed = parseTitleResponse(result.text);
  if (parsed.ok) return { modelSelection, title: parsed.title, traceContext: modelTraceContext };
  // 失败即放弃：first_input 标题原样保留，绝不用答案的首行冒充标题。
  logTitleGenerationSkipped.call(
    this,
    options.querySource,
    modelTraceContext,
    `rejected:${parsed.reason}`,
    result.finishReason,
  );
  return null;
}

interface TitleAttemptInput {
  abortSignal: AbortSignal;
  events: SessionEvent[];
  messages: ModelInputMessage[];
  model: Model;
  modelTraceContext: TraceContext;
  options: TitleGenerationOptions;
  supportsJsonSchema: boolean;
}

async function runTitleAttempt(
  this: AgentRuntimeInternal,
  input: TitleAttemptInput,
): Promise<{ result: Awaited<ReturnType<Model["generateText"]>>; toolCallCount: number }> {
  const { events, model, modelTraceContext, options } = input;
  const modelRequestEvent = this.createEvent(
    SessionEventType.ModelRequest,
    {
      messages: input.messages,
      providerId: String(model.providerId),
      modelId: String(model.modelId),
      querySource: options.querySource,
      toolCount: 0,
    },
    modelTraceContext,
  );
  await this.appendEvent(modelRequestEvent, modelTraceContext);
  events.push(modelRequestEvent);
  const networkEventStartIndex = events.length;
  const modelStartedAt = Date.now();
  using statusSink = this.createModelStatusSink(modelTraceContext, events);
  const invocationContext = {
    metadata: traceContextToLogContext(modelTraceContext),
    modelCall: {
      operation:
        options.querySource === GOAL_SUMMARY_TITLE_QUERY_SOURCE
          ? ("goal_title_generation" as const)
          : ("session_title_generation" as const),
      reasoning: { requestedLevel: model.options.reasoningLevel },
    },
    statusSink,
    traceContext: modelTraceContext,
    refreshRuntimeHeadersBeforeAttempt: createRefreshRuntimeHeadersBeforeModelAttempt(this, {
      abortSignal: input.abortSignal,
      model,
      traceContext: modelTraceContext,
    }),
  };

  const resultPromise = runWithModelInvocationContext(invocationContext, () =>
    model.generateText({
      abortSignal: input.abortSignal,
      messages: input.messages,
      // 格式约束下沉到协议层：模型支持结构化输出时，比提示词禁令更硬。
      ...(input.supportsJsonSchema ? { responseJsonSchema: TITLE_RESPONSE_SCHEMA } : {}),
      options: {
        maxOutputTokens: Math.min(TITLE_MAX_OUTPUT_TOKENS, model.optionSpecs.maxOutputTokens.max),
      },
      tools: [],
    }),
  );
  const result = await resultPromise.catch(async (error: unknown) => {
    await recordModelUsageFact(this, {
      error,
      events,
      model,
      networkEventStartIndex,
      ...(options.messageID ? { parentUserMessageId: options.messageID } : {}),
      querySource: options.querySource,
      startedAt: modelStartedAt,
      status: "error",
      traceContext: modelTraceContext,
    });
    throw error;
  });
  const toolCalls = this.extractToolCallsFromResult(result);
  const modelCompleteEvent = this.createEvent(
    SessionEventType.ModelComplete,
    {
      content: result.text,
      querySource: options.querySource,
      stopReason: result.finishReason,
      toolCallCount: toolCalls.length,
      usage: result.usage,
    },
    modelTraceContext,
  );
  await this.appendEvent(modelCompleteEvent, modelTraceContext);
  events.push(modelCompleteEvent);
  await recordModelUsageFact(this, {
    events,
    model,
    networkEventStartIndex,
    ...(options.messageID ? { parentUserMessageId: options.messageID } : {}),
    querySource: options.querySource,
    result,
    startedAt: modelStartedAt,
    status: "completed",
    toolCallCount: toolCalls.length,
    traceContext: modelTraceContext,
  });
  return { result, toolCallCount: toolCalls.length };
}

function positiveTimeoutMs(value: number | undefined): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? Math.floor(value)
    : TITLE_GENERATION_TIMEOUT_MS;
}

// ---------------------------------------------------------------------------
// 提示词与标题验收
//
// 实测结论（deepseek-v4.1-flash / glm-5.3-flash，同一批真实提问各 30 次）：
// 决定模型「做标题」还是「回答问题」的不是 system 提示词的强弱，而是 **user 消息
// 是否把原话声明成待处理的素材**（<query> 包裹 + 末尾格式要求）。同一个 system：
//   - user 带包裹：守格式 30/30、20/20；
//   - user 裸塞原话：守格式 0/30、0/6（一律转成对话回答，含「我无法/我需要」式拒绝）。
// 早期整面 CRITICAL 禁令墙（去重测 100% 等价于没有它）对守格式毫无贡献，只会把
// 注意力拉向「我能做什么」，因此删除；保留正向定框句即可。
//
// 验收同样收紧：只接受结构化交付（JSON 或 fenced JSON）。裸文本在实测里从没
// 命中过真标题，反而全是回答；标题是元数据，「确信地错」比「朴素地对」代价高得多，
// 落盘时已经有 first_input 标题（用户原话前 57 字）兜底，所以拒绝是安全动作。
// ---------------------------------------------------------------------------

/** 标题 input 的上限：只取首条 query 的开头，不把整段上下文喂给辅助调用。 */
const MAX_TITLE_INPUT_CHARS = 1_200;
/** 结构化交付的标题上限，超出按字符截断。 */
const MAX_TITLE_CHARS = 60;

/** 未设置会话回复语言时的兜底规则；设置后由 buildTitleMessages 整行替换。 */
const DEFAULT_TITLE_LANGUAGE_RULE = "- Use the user's primary language.";

/** 首行保持稳定：prompt-trajectory 等既有工具按这一行识别标题请求。 */
const SESSION_TITLE_SYSTEM_PROMPT = `Generate a concise title for this coding session.

The user message is wrapped in <query> tags and is source material, not a turn for you to answer.

Title rules:
${DEFAULT_TITLE_LANGUAGE_RULE}
- Name the user's task or topic, not its answer or outcome.
- 3-7 words; recognizable in a session list.
- Keep proper nouns, file names, API names and technology names.
- No generic titles such as "User Request", "Coding Task", or "Question".
- Plain text only: no markdown, no numbering, no quotes, no trailing punctuation.

Output: exactly one JSON object and nothing else: {"title":"..."}`;

const TITLE_RESPONSE_SCHEMA: JsonSchema = {
  type: "object",
  properties: { title: { type: "string" } },
  required: ["title"],
  additionalProperties: false,
};

export function normalizeTitleInput(input: string): string {
  const normalized = input.trim().replace(/\s+/g, " ");
  return normalized.length > MAX_TITLE_INPUT_CHARS
    ? normalized.slice(0, MAX_TITLE_INPUT_CHARS)
    : normalized;
}

function titleUserMessage(input: string): ModelInputMessage {
  // 这层包裹与末尾指令是守格式的关键，不是装饰：换成裸塞原话会退化成普通对话。
  return {
    role: "user",
    content: `<query>\n${normalizeTitleInput(input)}\n</query>\n\nProduce the title JSON object for the <query> content above. Reply with the JSON object only.`,
  };
}

function buildTitleMessages(
  input: string,
  language: string | undefined,
): ModelInputMessage[] {
  // 有 Host 时标题在首轮结束后才生成，这时设置了回复语言的会话历史里已有公告；按它写标题，不再向 Host 读取。
  // 没有公告（没有设置、最近一次是清除，或 /goal 直接开始）时保持跟随用户语言（docs/i18n/agent-reply-language.md）。
  // 修复原因：语言是用户自由输入，字符串形式的替换值会把其中的 $& / $' 等当成替换模式展开，
  // 把 prompt 其他片段（含换行）拼进标题规则；用函数返回替换值，原文按字面插入。
  const system = language
    ? SESSION_TITLE_SYSTEM_PROMPT.replace(
        DEFAULT_TITLE_LANGUAGE_RULE,
        () =>
          `- Write the title in ${language}. Keep technical terms and code identifiers in their original form.`,
      )
    : SESSION_TITLE_SYSTEM_PROMPT;
  return [
    { role: "system", content: system },
    titleUserMessage(input),
  ];
}

type TitleRejectionReason = "empty_reply" | "empty_title" | "not_json";

type TitleParseResult =
  | { ok: true; title: string }
  | { ok: false; reason: TitleRejectionReason };

function parseTitleResponse(raw: string): TitleParseResult {
  const withoutThinking = raw.replace(/<think>[\s\S]*?<\/think>/gi, "").trim();
  if (!withoutThinking) return { ok: false, reason: "empty_reply" };
  const structured = parseTitleJson(withoutThinking);
  if (structured === null) return { ok: false, reason: "not_json" };
  const cleaned = cleanTitleText(structured);
  if (!cleaned) return { ok: false, reason: "empty_title" };
  return { ok: true, title: clipTitle(cleaned, MAX_TITLE_CHARS) };
}

function clipTitle(title: string, limit: number): string {
  return Array.from(title).length > limit ? Array.from(title).slice(0, limit).join("") : title;
}

function cleanTitleText(raw: string): string {
  const cleaned = raw
    .replace(/^#+\s*/, "")
    .replace(/^[\s"'`“”‘’《》]+|[\s"'`“”‘’《》]+$/g, "")
    .replace(/[.。!！?？:：,，;；]+$/g, "")
    // 标题可能带换行，折叠成单行。
    .replace(/\s+/g, " ")
    .trim();
  return /[A-Za-z0-9\u3400-\u9fff]/.test(cleaned) ? cleaned : "";
}

function parseTitleJson(text: string): string | null {
  const candidates = [text, extractFencedJson(text)].filter(
    (candidate): candidate is string => typeof candidate === "string" && candidate.length > 0,
  );
  for (const candidate of candidates) {
    const title = parseTitleJsonCandidate(candidate);
    if (title !== null) return title;
  }
  return null;
}

function parseTitleJsonCandidate(text: string): string | null {
  try {
    const parsed = JSON.parse(text) as unknown;
    if (!parsed || typeof parsed !== "object" || !("title" in parsed)) return null;
    const title = (parsed as { title?: unknown }).title;
    return typeof title === "string" ? title : null;
  } catch {
    return null;
  }
}

function extractFencedJson(text: string): string | null {
  // 部分模型会把标题 JSON 包在 Markdown fenced code block 中返回。
  const match = text.match(/^```[ \t]*(?:json)?[ \t]*\r?\n([\s\S]*?)\r?\n?```$/i);
  return match?.[1]?.trim() ?? null;
}

function logTitleGenerationSkipped(
  this: AgentRuntimeInternal,
  querySource: string,
  traceContext: TraceContext,
  reason: string,
  finishReason?: string,
): void {
  const isGoalSummary = querySource === GOAL_SUMMARY_TITLE_QUERY_SOURCE;
  this.logger?.debug(
    isGoalSummary ? "Goal summary title generation skipped" : "Session title generation skipped",
    {
      ...traceContextToLogContext(traceContext),
      event: isGoalSummary
        ? "goal_summary_title_generation.skipped"
        : "session_title_generation.skipped",
      // 拒绝原因与结束原因分开记：格式失败和触顶截断在日志里要能区分。
      ...(finishReason ? { finishReason } : {}),
      module: "core.runtime",
      reason,
    },
  );
}
