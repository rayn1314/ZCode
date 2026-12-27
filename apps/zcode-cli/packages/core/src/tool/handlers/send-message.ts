import {
  SEND_MESSAGE_TOOL_NAME,
  SendMessageInputJsonSchema,
  SendMessageOutputSchema,
  SendMessageRuntimeInputSchema,
  createCoreError,
  SessionMessageChainExceededError,
  SessionMessageUndeliverableError,
  formatSessionMessageChainReminder,
  type SendMessageInput,
  type SendMessageOutput,
  type SessionMessageChain,
  type SessionMessageDeliveryRequest,
  type SessionMessageDeliveryResult,
  type SessionMessageSenderKind,
  type TraceContext,
} from "@zcode/contracts";
import type {
  ToolEntry,
  ToolExecutionContext,
  ToolHandler,
  ToolHandlerFailure,
  ToolInputValidationResult,
} from "../types.js";
import { assertNotOffPeakTurn } from "./off-peak.js";

const MAX_SEND_MESSAGE_MODEL_BYTES = 4096;
const SEND_MESSAGE_INVALID_INPUT_ERROR_CODE = 9;
/** 两类收件人前缀：与 D2 的寻址约定一致，不解析 title/alias。 */
const AGENT_RECIPIENT_PREFIX = "agent_";
const SESSION_RECIPIENT_PREFIX = "sess_";
/** 与 workflow 内省工具同款：判别键在 message 前缀，码本身不进模型。 */
const SEND_MESSAGE_FAILURE_CODE = {
  RECIPIENT_INVALID: 1,
  SUBAGENT_REGISTRY_UNAVAILABLE: 2,
  SESSION_MESSAGE_UNAVAILABLE: 3,
  CHAIN_EXCEEDED: 4,
  UNDELIVERABLE: 5,
} as const;
/**
 * SendMessage 续跑已完成子 Agent 走
 * resumeTerminalAgentInBackground，不携带闲时轮的 subagentModelOverride，子 Agent 按父会话
 * 常驻选择重建模型，请求全部计入用户 Coding Plan。闲时轮内子 Agent 均为前台同步完成，
 * SendMessage 唯一有意义的用途就是这条泄漏路径，因此直接拒绝。
 */
const OFF_PEAK_SEND_MESSAGE_HINT =
  "Spawn a new foreground Agent with the full context instead of resuming a completed one.";

const SEND_MESSAGE_PROVIDER_DESCRIPTION = [
  "# SendMessage",
  "",
  "Send a message to another agent or to any session.",
  "",
  "```json",
  '{"to": "agent_<uuid>", "summary": "assign task 1", "message": "start on task #1"}',
  "```",
  "",
  "Recipients, by `to` prefix:",
  "- `agent_<uuid>`: a subagent this session spawned; use the `agentId` from the Agent result. The message is steered into its active turn, queued for its next tool round, or resumes a settled agent in the background.",
  "- `sess_*`: any session by its ID (for a subagent, `sess_subagent_<uuid>`). Cross-session delivery reports how it landed: `steered` (injected into the target's running turn), `woken` (opened a new turn for an idle or cold session), or `stored` (target unreachable; kept in its mailbox for the next drain). A session ID that does not exist is a hard failure — nothing is delivered or stored; verify the ID instead of assuming `stored`. You cannot send to your own session ID.",
  "- Any other value is rejected. Address sessions by their `sess_*` ID, not by title.",
  "",
  "Replies between two sessions are chain-limited: from hop 7 onward each delivered message carries a depth notice, and a message that would exceed 12 hops in one back-and-forth chain is rejected instead of delivered. If that happens, stop replying, summarize what you learned, and report to the user; a new human message resets the chain.",
  "",
  "## Resuming a finished agent",
  "",
  // 2026-10-18 追记（spec `core/spec/subagent-continuation-copy.md` D5）：终态子代理的续跑把
  // 这条消息作为新轮的输入 steer 进去（`resumeTerminalAgentInBackground` + coordinator guide），
  // 子会话的历史都在，但它对你此刻想要什么一无所知。因此「continue」是空指令——父代理写的
  // 这句就是续跑的全部意图，必须自带判断。三态（steered/queued/resumed）已在上面说明，不重复。
  '- A resumed agent keeps its history but sees only this message: say what it already covered, what is still missing, and what not to redo. A bare "continue" wastes the resume.',
  "",
  "Your plain text output is NOT visible to other agents — to communicate, you MUST call this tool. Messages from agents are delivered automatically; you don't check an inbox.",
].join("\n");

const SEND_MESSAGE_TOOL_OUTPUT_SCHEMA = {
  $schema: "https://json-schema.org/draft/2020-12/schema",
  type: "object",
  properties: {
    success: { type: "boolean" },
    message: { type: "string" },
  },
  required: ["success", "message"],
  additionalProperties: false,
};

const sendMessageHandler: ToolHandler = async (input, context) => {
  const parsed = SendMessageRuntimeInputSchema.parse(input) as SendMessageInput;
  // hook 改写后的输入不再经过 validateInput，这里同样拒绝只有空白的 message。
  const invalid = validateSendMessageInput(parsed);
  if (!invalid.result) return invalid;

  // 统一寻址按前缀分流：`agent_*` 是本会话子代理注册表的便捷别名，`sess_*` 交给跨会话端口。
  // 不解析 title/alias——会话一律用主键寻址（spec D2）。
  if (parsed.to.startsWith(AGENT_RECIPIENT_PREFIX)) {
    return sendToLocalSubagent(parsed, context);
  }
  if (parsed.to.startsWith(SESSION_RECIPIENT_PREFIX)) {
    return sendToSession(parsed, context);
  }
  return invalidRecipientFailure(parsed.to);
};

/**
 * `agent_*`：沿用既有子代理投递（三态 queued/steered/resumed_background）。
 * 子代理 runtime 没有本会话子代理注册表，此处必须明确失败，而不是静默当作成功。
 */
async function sendToLocalSubagent(
  parsed: SendMessageInput,
  context: ToolExecutionContext,
): Promise<SendMessageOutput | ToolHandlerFailure> {
  if (!context.subagentPort?.sendMessage) {
    return {
      result: false,
      errorCode: SEND_MESSAGE_FAILURE_CODE.SUBAGENT_REGISTRY_UNAVAILABLE,
      message:
        `subagent_registry_unavailable: this runtime has no in-memory subagent registry, ` +
        `so it cannot address the local subagent "${parsed.to}". ` +
        "Address a session by its `sess_*` ID instead, or call this tool from the session that spawned the agent.",
    };
  }

  return context.subagentPort.sendMessage(
    {
      sessionId: context.sessionId,
      turnId: context.turnId,
      parentToolCallId: context.toolCallId,
      to: parsed.to,
      summary: parsed.summary,
      message: parsed.message,
      workingDirectory: context.workingDirectory,
      workspaceRoot: context.workspaceRoot,
      trace: resolveToolTraceContext(context),
    },
    {
      signal: context.abortSignal,
      model: context.model,
      modelOverride: context.subagentModelOverride,
    },
  ) satisfies Promise<SendMessageOutput>;
}

/**
 * `sess_*`：走跨会话投递端口，把实际落地方式（steered/woken/stored）如实映射到输出，
 * 不因调用未抛错就报成功。端口缺席或自投递都明确失败。
 */
async function sendToSession(
  parsed: SendMessageInput,
  context: ToolExecutionContext,
): Promise<SendMessageOutput | ToolHandlerFailure> {
  if (parsed.to === context.sessionId) {
    return {
      result: false,
      errorCode: SEND_MESSAGE_FAILURE_CODE.RECIPIENT_INVALID,
      message:
        `invalid_recipient: "${parsed.to}" is the sending session itself; ` +
        "SendMessage cannot deliver a message to its own session. Target a different session or a local subagent.",
    };
  }

  const port = context.sessionMessagePort;
  if (!port) {
    return {
      result: false,
      errorCode: SEND_MESSAGE_FAILURE_CODE.SESSION_MESSAGE_UNAVAILABLE,
      message:
        `session_message_unavailable: this runtime has no cross-session delivery port, ` +
        `so it cannot deliver to "${parsed.to}". This is a capability gap, not a delivered message.`,
    };
  }

  const messageId = `msg_${crypto.randomUUID()}`;
  // 发送方可读标题（spec D4）：从本会话 store 异步读取，让信封卡面显示标题而非裸 ID；
  // 拿不到就省略，UI 回退「未命名会话」+ hover ID，绝不塞 ID 冒充标题。
  // handler 本就是 async，读取失败（store 异常）与读不到一视同仁地降级，不影响投递。
  const fromSessionTitle = await resolveFromSessionTitle(context);
  const request: SessionMessageDeliveryRequest = {
    toSessionId: parsed.to,
    content: parsed.message,
    messageId,
    // 身份由发送方 runtime 填充，接收方只读（spec D4）：子代理 runtime 标附属身份。
    fromSessionId: context.sessionId,
    ...(fromSessionTitle === undefined ? {} : { fromSessionTitle }),
    senderKind: resolveSenderKind(context),
    createdAt: new Date().toISOString(),
    // 发送侧算链（spec D7）：读本会话**实时**入站链（guide 可能在本回合中途注入新链）。
    // reader 缺席按无链处理，不因能力缺席而报错——链上限只是护栏，不是寻址前提。
    sessionMessageChain: resolveOutboundChain(context, messageId),
  };
  let result: SessionMessageDeliveryResult;
  try {
    result = await port.deliver(request, { signal: context.abortSignal });
  } catch (error) {
    // cap 的唯一裁决点在发送侧端口；超限是明确业务失败，必须交回模型，不能悄悄降级成 stored。
    if (error instanceof SessionMessageChainExceededError) {
      return {
        result: false,
        errorCode: SEND_MESSAGE_FAILURE_CODE.CHAIN_EXCEEDED,
        message: error.message,
      };
    }
    // 目标不存在同样是硬失败（spec 失败语义）：不落盘、不唤醒，文案自带"核对 id"的下一步。
    if (error instanceof SessionMessageUndeliverableError) {
      return {
        result: false,
        errorCode: SEND_MESSAGE_FAILURE_CODE.UNDELIVERABLE,
        message: error.message,
      };
    }
    throw error;
  }

  // 深链提醒（spec D7 修订）：投递成功且出站链达到提醒阈值时，把一句只陈述链深与硬上限的
  // 提醒附在工具结果上；不要求收尾、不假定用户意图——深链可能仍是正常协调。
  const reminder = request.sessionMessageChain
    ? formatSessionMessageChainReminder(request.sessionMessageChain)
    : undefined;
  return {
    status: "success",
    messageId: result.messageId,
    delivery: result.status,
    message: reminder
      ? `${formatSessionDeliveryMessage(result)} ${reminder}`
      : formatSessionDeliveryMessage(result),
  } satisfies SendMessageOutput;
}

/**
 * `sess_*` 出站链：入站链存在则接续（hop+1、origin 保持），否则本次消息就是链首（hop=1）。
 * 工具侧不得自行推导链深，只能经 reader 读 runtime 的唯一事实源。
 */
function resolveOutboundChain(
  context: ToolExecutionContext,
  outboundMessageId: string,
): SessionMessageChain {
  const inbound = context.sessionMessageChainReader?.current();
  return inbound
    ? { hop: inbound.hop + 1, originMessageId: inbound.originMessageId }
    : { hop: 1, originMessageId: outboundMessageId };
}

function invalidRecipientFailure(to: string): ToolHandlerFailure {
  return {
    result: false,
    errorCode: SEND_MESSAGE_FAILURE_CODE.RECIPIENT_INVALID,
    message:
      `invalid_recipient: "${to}" is not a valid recipient. ` +
      "Use `agent_<uuid>` for a subagent this session spawned, or `sess_*` for any session.",
  };
}

/**
 * 读取发送方会话的可读标题（spec D4）。子代理的 `sessionId` 是 `sess_subagent_*`、
 * 未必在 store 里有独立行，查不到就是没有标题——按可选字段语义省略，不伪装。
 * store 异常同样降级：标题只是卡面优化，不能让一次跨会话投递失败。
 */
async function resolveFromSessionTitle(context: ToolExecutionContext): Promise<string | undefined> {
  if (!context.sessionStore) return undefined;
  try {
    const stored = await context.sessionStore.getSession(context.sessionId);
    const title = stored?.title;
    return typeof title === "string" && title.trim().length > 0 ? title : undefined;
  } catch {
    return undefined;
  }
}

/**
 * `taskType === "subagent_child"` 在工具上下文里投影为 `runtimeScope === "subagent"`
 * （与 runtime-tools.ts 的判据同源）。据此标注附属身份；其余会话是独立身份。
 */
function resolveSenderKind(context: ToolExecutionContext): SessionMessageSenderKind {
  return context.runtimeScope === "subagent" ? "subagent" : "session";
}

function formatSessionDeliveryMessage(result: SessionMessageDeliveryResult): string {
  switch (result.status) {
    case "steered":
      return `Message ${result.messageId} was steered into the active turn of session ${result.toSessionId}.`;
    case "woken":
      return `Message ${result.messageId} woke idle session ${result.toSessionId} into a new turn.`;
    case "stored":
      return `Session ${result.toSessionId} is unreachable right now; message ${result.messageId} was stored in its mailbox for the next drain.`;
  }
}

export const sendMessageToolEntry: ToolEntry = {
  capability: "Send a short message to a local agent or another session",
  metadata: {
    shouldDefer: true,
    name: SEND_MESSAGE_TOOL_NAME,
    searchHint: "send messages to agent teammates",
    description: SEND_MESSAGE_PROVIDER_DESCRIPTION,
    // 修复原因（ZCT-2119028473032097792）：曾声明为非只读，Plan 闸门直接拒绝，父会话在 Plan 下
    // 无法唤醒已结束的子代理补发报告；Agent 已是只读。子代理的工具由子会话自己的权限模式判定，
    // 恢复时与新开用同一规则按父会话当前状态重算，所以这里与 Agent 一致声明只读。
    readOnly: true,
    coordinationCapabilities: {
      // 能唤醒空闲会话、续跑已结束子代理，只读委派轮必须拒绝，不能按 readOnly 放行。
      readOnlyDelegation: false,
      spawnsExecutionSession: true,
      modifiesWorkspace: false,
    },
    destructive: false,
    concurrentSafe: true,
    timeoutMs: 10000,
    maxOutputBytes: MAX_SEND_MESSAGE_MODEL_BYTES,
    sideEffectScope: "session",
    riskLevel: "low",
    needsApproval: false,
  },
  handler: sendMessageHandler,
  validateInput: validateSendMessageInput,
  formatModelContent: formatSendMessageModelContent,
  inputSchema: SendMessageInputJsonSchema,
  outputSchema: SEND_MESSAGE_TOOL_OUTPUT_SCHEMA,
  runtimeInputSchema: SendMessageRuntimeInputSchema,
  runtimeOutputSchema: SendMessageOutputSchema,
  permission: {
    permission: "agent.message.send",
    reason: "SendMessage writes a message to a local agent queue or delivers it to another session",
    riskLevel: "low",
    sideEffectScope: "session",
    needsApproval: false,
    patternSources: ["toolName", "input"],
    alwaysAllowPatternSources: ["toolName"],
    denyPriority: "beforeAsk",
  },
  resultBudget: {
    maxInlineBytes: MAX_SEND_MESSAGE_MODEL_BYTES,
    maxModelBytes: MAX_SEND_MESSAGE_MODEL_BYTES,
    strategy: "truncate",
    preview: {
      maxBytes: MAX_SEND_MESSAGE_MODEL_BYTES,
      direction: "head",
    },
  },
  timeout: {
    defaultMs: 10000,
    maxMs: 10000,
    allowCallOverride: false,
  },
  cancellation: {
    supported: true,
    cleanup: "none",
    userVisibleMessage: "SendMessage was cancelled before delivery status returned",
  },
  trace: {
    required: true,
    propagateToAdapters: true,
    recordInput: "summary",
    recordOutput: "summary",
  },
};

/**
 * 修复原因：只有空白的 message 能通过 provider JSON Schema（minLength 1），child 只收到 message、会拒收它，
 * 待发队列却回报 queued，永远送不到；原来 runtime schema 的拒绝要到 handler 才生效——Hook、权限都已跑过，
 * 模型收到的是原始 ZodError JSON。这里在 Hook 之前按工具输入错误返回。检查不写进 runtime schema：
 * runtime schema 失败会先返回 InputValidationError（docs/model-tool-call-validation.md），固定文字会变成 JSON。
 */
function validateSendMessageInput(input: unknown): ToolInputValidationResult {
  const message = (input as { message?: unknown } | null)?.message;
  if (typeof message !== "string" || message.trim().length > 0) return { result: true };
  return {
    result: false,
    errorCode: SEND_MESSAGE_INVALID_INPUT_ERROR_CODE,
    message: "message must not be empty",
  };
}

function formatSendMessageModelContent(output: unknown): string {
  const result = SendMessageOutputSchema.parse(output);
  if (result.message) return result.message;
  if (result.status === "success") {
    if (result.delivery) {
      return `Message ${result.messageId} was ${result.delivery} for local agent ${result.agentId ?? result.taskId ?? "unknown"}.`;
    }
    return `Message ${result.messageId} was queued for local agent ${result.agentId ?? result.taskId ?? "unknown"}.`;
  }
  return `Message ${result.messageId} failed to send to local agent ${result.agentId ?? result.taskId ?? "unknown"}: ${result.error ?? "unknown error"}.`;
}

function resolveToolTraceContext(context: Parameters<ToolHandler>[1]): TraceContext {
  return (
    context.traceContext ?? {
      traceId: context.traceId,
      spanId: context.spanId,
      parentSpanId: context.parentSpanId,
      sessionId: context.sessionId,
      turnId: context.turnId,
    }
  );
}
