// ============================================================
// Agent Tool - Subagent orchestration tool
// ============================================================
// 支持基于配置的子代理；默认派发即句柄（后台），wait: true 走前台同步。

import { z } from "zod";
import type { ToolCallId, TraceId } from "../interfaces/shared.js";
import type { ModelUsage } from "../model/index.js";
import { toToolJsonSchema } from "./json-schema.js";

export const AgentType = {
  GeneralPurpose: "general-purpose",
  Explore: "Explore",
} as const;

export type AgentType = string;

// Agent 总在后台运行时（开关打开，缺省）的输入，没有 run_in_background（07-subagent.md「ZCode 当前实现」）。
// 不能改成 strict：模型和插件指令仍会传这个字段，非 strict 的解析把它丢掉，不报参数错误。
export const AgentInputSchema = z.object({
  description: z.string().describe("A short (3-5 word) description of the task"),
  prompt: z.string().describe("The task for the agent to perform"),
  subagent_type: z
    .string()
    .optional()
    .describe("The type of specialized agent to use for this task"),
  // 派发即句柄：默认后台启动并立即返回 agentId/childSessionId，父代理可在子代理完成前
  // 用 SendMessage 继续指挥；wait: true 才阻塞到完成、一次拿回正文（一次性委派/并行 fan-out）。
  // 总后台形态没有 run_in_background，本 schema 非 strict，历史/旧端残留的该键会被静默剥离；
  // 开关关闭时改走下面的 AgentInputWithBackgroundSchema（同一命名空间外挂那一键）。
  wait: z
    .boolean()
    .optional()
    .describe(
      "Defaults to false: the agent is launched in the background and the call returns a handle " +
        "(agentId, childSessionId) immediately, without waiting for any model call. Keep steering it with " +
        "SendMessage, or wait for the result with TaskOutput(task_id, block:true); you are notified " +
        "automatically when it completes. Set true to block until the agent finishes and return its final " +
        "message in this same tool result.",
    ),
  /**
   * 调用级 model：**三态**，与 `AmendWorkflow.subagent_model` 同规——省略 = 沿用该类型在设置页的
   * 模型、`null` = 本次显式继承父会话（忽略 profile 的选择）、字符串 = 指定一个模型（规范形与
   * `CreateWorkflow` 的 `subagent_model` 完全同形，`resolveInput` 先用宿主模型目录解析，解不开即
   * 整次调用业务失败）。与 workflow 同一条纪律：**不留痕**——它只在 handler →
   * `subagentPort.launch` 的本次 options 里生效，绝不回写 Settings / profile / turn 状态。
   *
   * 这一点是该字段当年被移除的原因的反面：父模型暴露一个"选模"参数后，历史 tool call 会持续
   * 带着旧 override 复现并覆盖用户当前配置；规范化为"一次调用的一次性请求、零持久化"之后，
   * 历史回放不再有任何副作用可覆写。
   *
   * 主代理自己的模型不受影响（与 ListModels 的描述口径一致）：它只描述这个子代理。
   *
   * **三态必须逐字写明**（解析顺序 `override(turn) > 调用级 > profile > 父模型`）：省略即走该类型
   * 在设置页的模型，只有那里是「继承」时才落到会话模型——写成 "profile/session model" 一个词会被
   * 读成「省略 = 会话模型」，于是模型既不传参又向用户复述一个没发生过的继承（2026-10-17 实测）。
   * `null` 是给模型用的那把扳手：用户说「这一发跟着会话模型走」时，模型能自己做到，不必让用户
   * 去改设置，也不必拿 `ListModels` 的 `[current]` id 去钉一个模型。
   */
  model: z
    .string()
    .trim()
    .min(1)
    .nullable()
    .optional()
    .describe(
      "Model for this one spawn (`providerId/modelId`, optionally `$<reasoningLevel>`; ListModels prints ids in this shape). " +
        "Omit to keep that agent type's own configured model. " +
        "Pass null to make this one spawn inherit the session model instead: it ignores the agent type's configured model, the setting is left untouched, and it applies to both launch modes — " +
        'that is how to honor a user asking for "inherit" / "follow my session model". ' +
        "Pass a model id only when the user asks this agent to run on a different one. " +
        "It applies to this one call only and never changes the agent type's setting, the session model, or later Agent calls; you stay on the session model yourself. " +
        "A pinned model id is honored on a foreground spawn (`wait: true`) only, because a background launch (the default) carries no call-level model.",
    ),
});

// 开关关闭时的输入：可选 run_in_background，省略时前台。字段排在最后，与开关出现前的 schema 字节相同。
// 修复原因：合并时只保留了总后台形态的 schema，运行期仍会剥掉 run_in_background，关闭开关的形态因此
// 永远拿不到模型的「后台」请求；handler / createAgentToolEntry 已按开关切换 schema，这里补回那份定义。
export const AgentInputWithBackgroundSchema = AgentInputSchema.extend({
  run_in_background: z
    .boolean()
    .optional()
    .describe(
      "Set to true to run this agent in the background. You will be notified when it completes.",
    ),
});

export type AgentInput = z.infer<typeof AgentInputWithBackgroundSchema>;

export const AgentInputJsonSchema = toToolJsonSchema(AgentInputSchema);

export const AgentInputWithBackgroundJsonSchema = toToolJsonSchema(AgentInputWithBackgroundSchema);

export interface AgentTextContentBlock {
  type: "text";
  text: string;
}

export interface AgentCompletedOutput {
  status: "completed";
  agentId: string;
  agentType: AgentType;
  description: string;
  prompt: string;
  content: AgentTextContentBlock[];
  totalToolUseCount: number;
  totalDurationMs: number;
  totalTokens?: number;
  usage?: ModelUsage;
}

export interface AgentBackgroundedOutput {
  status: "async_launched";
  isAsync: true;
  agentId: string;
  agentType: AgentType;
  description: string;
  prompt: string;
  childSessionId: string;
  backgroundTaskId: string;
  outputFile: string;
  canReadOutputFile: boolean;
}

export type AgentOutput = AgentCompletedOutput | AgentBackgroundedOutput;

export const AgentTextContentBlockSchema = z
  .object({
    type: z.literal("text"),
    text: z.string(),
  })
  .strict();

export const AgentCompletedOutputSchema = z
  .object({
    status: z.literal("completed"),
    agentId: z.string(),
    agentType: z.string(),
    description: z.string(),
    prompt: z.string(),
    content: z.array(AgentTextContentBlockSchema),
    totalToolUseCount: z.number().int().nonnegative(),
    totalDurationMs: z.number().int().nonnegative(),
    totalTokens: z.number().int().nonnegative().optional(),
    usage: z.record(z.string(), z.unknown()).optional(),
  })
  .strict();

export const AgentBackgroundedOutputSchema = z
  .object({
    status: z.literal("async_launched"),
    isAsync: z.literal(true),
    agentId: z.string(),
    agentType: z.string(),
    description: z.string(),
    prompt: z.string(),
    childSessionId: z.string(),
    backgroundTaskId: z.string(),
    outputFile: z.string(),
    canReadOutputFile: z.boolean(),
  })
  .strict();

export const AgentOutputSchema = z.union([
  AgentCompletedOutputSchema,
  AgentBackgroundedOutputSchema,
]);

export const AgentOutputJsonSchema = toToolJsonSchema(AgentOutputSchema);

/**
 * 同步子代理开始运行后失败时，runner 交给 Agent 工具、只给模型的交接数据。
 * 挂在抛出的错误上且不可枚举，不放进 `context`：日志序列化 `context`，UI 摘要读 cause 链，
 * 两边都不会带上部分报告。
 */
export const AgentFailureHandbackSchema = z
  .object({
    agentId: z.string(),
    report: z.string().optional(),
    totalToolUseCount: z.number().int().nonnegative(),
    totalDurationMs: z.number().int().nonnegative(),
    totalTokens: z.number().int().nonnegative().optional(),
  })
  .strict();

export type AgentFailureHandback = z.infer<typeof AgentFailureHandbackSchema>;

const AGENT_FAILURE_HANDBACK_PROPERTY = "agentFailureHandback";

/**
 * 在原错误上挂交接数据，返回同一个对象。
 * 修复原因：曾用 `Object.create` + `getOwnPropertyDescriptors` 复制错误再挂数据。Node 的 `stack`
 * 是读原对象内部槽的 accessor，复制品上读到 undefined，`tool_call_error` 与结果里的 stack 随之丢失。
 * 现在只加一个不可枚举属性，不改任何已有字段，错误身份与 stack 不变；对象不可扩展时不挂。
 */
export function withAgentFailureHandback<T extends Error>(
  error: T,
  handback: AgentFailureHandback,
): T {
  Reflect.defineProperty(error, AGENT_FAILURE_HANDBACK_PROPERTY, {
    configurable: true,
    enumerable: false,
    value: handback,
  });
  return error;
}

export function readAgentFailureHandback(error: unknown): AgentFailureHandback | undefined {
  if (typeof error !== "object" || error === null) return undefined;
  const parsed = AgentFailureHandbackSchema.safeParse(
    (error as Record<string, unknown>)[AGENT_FAILURE_HANDBACK_PROPERTY],
  );
  return parsed.success ? parsed.data : undefined;
}

export interface AgentToolCall {
  id: ToolCallId;
  name: "Agent";
  input: AgentInput;
  traceId: TraceId;
  startedAt: Date;
}

export interface AgentToolResult {
  toolCallId: ToolCallId;
  output: AgentOutput;
  traceId: TraceId;
  durationMs: number;
}

export const AgentErrorCode = {
  SUBAGENT_UNAVAILABLE: "agent_subagent_unavailable",
  BACKGROUND_UNAVAILABLE: "agent_background_unavailable",
  UNKNOWN_AGENT_TYPE: "agent_unknown_type",
  CHILD_RUNTIME_FAILED: "agent_child_runtime_failed",
} as const;

export type AgentErrorCode = (typeof AgentErrorCode)[keyof typeof AgentErrorCode];
