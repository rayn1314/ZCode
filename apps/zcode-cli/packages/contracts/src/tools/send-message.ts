import { z } from "zod";
import { dropTrailingHighSurrogate } from "../interfaces/shared.js";
import { toToolJsonSchema } from "./json-schema.js";

export const SEND_MESSAGE_TOOL_NAME = "SendMessage";
export const SEND_MESSAGE_MAX_CONTENT_CHARS = 20_000;
const SEND_MESSAGE_MAX_SUMMARY_CHARS = 200;
const SEND_MESSAGE_SUMMARY_ELLIPSIS = "…";

const SEND_MESSAGE_SUMMARY_DESCRIPTION = `A 5-10 word summary shown as a one-line preview in the UI. Defaults to the first line of a plain-text message; longer summaries are truncated to ${SEND_MESSAGE_MAX_SUMMARY_CHARS} characters rather than rejected.`;

// summary 可选；provider schema 声明上限，运行时超长截断而不是拒绝。
export const SendMessageInputSchema = z
  .object({
    to: z
      .string()
      .min(1)
      .max(200)
      .describe(
        "Recipient. Either a local subagent ID returned by Agent (format agent_<uuid>), " +
          "or any session ID (format sess_*, e.g. sess_subagent_<uuid> for another session's subagent) " +
          "for cross-session delivery.",
      ),
    summary: z
      .string()
      .max(SEND_MESSAGE_MAX_SUMMARY_CHARS)
      .optional()
      .describe(SEND_MESSAGE_SUMMARY_DESCRIPTION),
    message: z
      .string()
      .min(1)
      .max(SEND_MESSAGE_MAX_CONTENT_CHARS)
      .describe("Plain text message content"),
  })
  .strict();

export type SendMessageInput = z.infer<typeof SendMessageInputSchema>;

export const SendMessageInputJsonSchema = toToolJsonSchema(SendMessageInputSchema);

/**
 * SendMessage 的机器可读失败码（schema 同步面）。判别键与 workflow 内省工具一致走
 * message 前缀，模型先读到一句话，程序侧再读 `errorCode`。
 */
export const SendMessageErrorCode = {
  /** 目标子代理的待投递消息队列已满（pendingMessages 超上限），本条消息未入队。 */
  AGENT_QUEUE_FULL: "agent_queue_full",
} as const;

export type SendMessageErrorCode = (typeof SendMessageErrorCode)[keyof typeof SendMessageErrorCode];
export const SendMessageRuntimeInputSchema = SendMessageInputSchema.extend({
  // child 只收到 message；修复原因：只有空白的 message 会被 child 拒收，却在待发队列里回报 queued，
  // 永远送不到。运行时立即判为输入错误，provider schema 不变。
  message: SendMessageInputSchema.shape.message.refine((message) => message.trim().length > 0, {
    message: "message must not be empty",
  }),
  summary: z
    .string()
    .optional()
    .transform((summary) =>
      // 超长时留一位给省略号；修复原因：直接 slice 会切断 emoji 等代理对，留下孤立的高位代理。
      summary !== undefined && summary.length > SEND_MESSAGE_MAX_SUMMARY_CHARS
        ? `${dropTrailingHighSurrogate(summary.slice(0, SEND_MESSAGE_MAX_SUMMARY_CHARS - 1))}${SEND_MESSAGE_SUMMARY_ELLIPSIS}`
        : summary,
    ),
});

export const SendMessageOutputSchema = z
  .object({
    status: z.enum(["success", "failed"]),
    messageId: z.string(),
    agentId: z.string().optional(),
    // `woken`/`stored` 是跨会话投递（to 为 sess_*）的落地方式；`queued`/`steered`/
    // `resumed_background` 是本会话子代理的既有三态，保留不动。
    delivery: z.enum(["queued", "steered", "resumed_background", "woken", "stored"]).optional(),
    error: z.string().optional(),
    /** 结构化失败码（当前仅 `agent_queue_full`）；旧 Host/旧端缺席即 unknown failure。 */
    errorCode: z.enum([SendMessageErrorCode.AGENT_QUEUE_FULL]).optional(),
    message: z.string().optional(),
    outputFile: z.string().optional(),
    taskId: z.string().optional(),
  })
  .strict();

export type SendMessageOutput = z.infer<typeof SendMessageOutputSchema>;

export const SendMessageOutputJsonSchema = toToolJsonSchema(SendMessageOutputSchema);
