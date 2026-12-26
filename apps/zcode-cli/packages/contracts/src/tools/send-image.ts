// ============================================================
// SendImage Tool - 把工作区 / 运行时里的图片发到消息流
// ============================================================
// 契约唯一来源：输入只接受图片文件路径（不接受 base64 / URL），输出给出
// session artifact URI 与模型可直接放进最终回复的 Markdown 片段。
// 规则见 apps/zcode-cli/docs/design/v2/tool/21-send-image.md。

import { z } from "zod";
import { dropTrailingHighSurrogate } from "../interfaces/shared.js";
import { toToolJsonSchema } from "./json-schema.js";

export const SEND_IMAGE_TOOL_NAME = "SendImage";
export const SEND_IMAGE_MAX_PATH_CHARS = 4_096;
export const SEND_IMAGE_MAX_ALT_CHARS = 200;
export const SEND_IMAGE_ARTIFACT_URI_MAX_CHARS = 512;
export const SEND_IMAGE_MIME_TYPE_PATTERN = /^image\/[a-z0-9.+-]+$/iu;

/** 与 contracts / shared 的 sent_image display 同名的限长，避免两侧漂移。 */
export const SENT_IMAGE_DISPLAY_MAX_REF_CHARS = SEND_IMAGE_ARTIFACT_URI_MAX_CHARS;
export const SENT_IMAGE_DISPLAY_MAX_ALT_CHARS = SEND_IMAGE_MAX_ALT_CHARS;

/**
 * 模型可见失败码：ToolHandlerFailure.errorCode 是 number，字符串码写进 message 前缀，
 * 与 SendMessage 的 `subagent_registry_unavailable: ...` 同款。
 */
export const SEND_IMAGE_FAILURE_CODES = {
  INPUT_TOO_LARGE: 1,
  UNSUPPORTED_TYPE: 2,
  PROCESSING_FAILED: 3,
  UNAVAILABLE: 4,
} as const;

const SEND_IMAGE_ALT_DESCRIPTION = `Optional single-line alt text shown when the image cannot be displayed (max ${SEND_IMAGE_MAX_ALT_CHARS} characters; longer text is truncated).`;

export const SendImageInputSchema = z
  .object({
    path: z
      .string()
      .min(1)
      .max(SEND_IMAGE_MAX_PATH_CHARS)
      .describe(
        "Path to an image file: workspace-relative or absolute. Supported types: png, jpeg, gif, webp.",
      ),
    alt: z
      .string()
      .max(SEND_IMAGE_MAX_ALT_CHARS)
      .optional()
      .describe(SEND_IMAGE_ALT_DESCRIPTION),
  })
  .strict();

export type SendImageInput = z.infer<typeof SendImageInputSchema>;

export const SendImageInputJsonSchema = toToolJsonSchema(SendImageInputSchema);

/**
 * 运行时输入：alt 在这里统一清洗（去首尾空白、折叠换行/控制字符、转义 Markdown 特殊字符、截断），
 * handler 不再重复处理；路径不做归一化，由 handler 按会话 workingDirectory 解析。
 */
export const SendImageRuntimeInputSchema = SendImageInputSchema.extend({
  alt: z
    .string()
    .optional()
    .transform((alt) => (alt === undefined ? undefined : sanitizeSendImageAlt(alt))),
});

export const SendImageOutputSchema = z
  .object({
    ok: z.literal(true),
    artifactUri: z.string().min(1).max(SEND_IMAGE_ARTIFACT_URI_MAX_CHARS),
    markdown: z.string().min(1),
    alt: z.string().max(SEND_IMAGE_MAX_ALT_CHARS).optional(),
    mimeType: z.string().regex(SEND_IMAGE_MIME_TYPE_PATTERN),
    bytes: z.number().int().nonnegative(),
    width: z.number().int().positive().optional(),
    height: z.number().int().positive().optional(),
  })
  .strict();

export type SendImageOutput = z.infer<typeof SendImageOutputSchema>;

export const SendImageOutputJsonSchema = toToolJsonSchema(SendImageOutputSchema);

/**
 * 清洗 alt：单行、无控制字符、转义会破坏 Markdown 图片语法的字符、按字符上限截断。
 * 模型原文绝不直接拼进 Markdown 片段。
 */
export function sanitizeSendImageAlt(value: string): string {
  const collapsed = value
    // 换行、制表与其余控制字符（Unicode Cc 类）统一折叠成一个空格，保留普通可读文本。
    .replace(/[\p{Cc}]+/gu, " ")
    .replace(/\s+/gu, " ")
    .trim();
  if (collapsed.length === 0) return "";
  // 只转义在 `![alt](url)` 文本位置有语法意义的字符，避免把 alt 变成格式或嵌套链接。
  const escaped = collapsed.replace(/[\\[\]`*_~<>|]/gu, (char) => `\\${char}`);
  if (escaped.length <= SEND_IMAGE_MAX_ALT_CHARS) return escaped;
  // 截断前丢弃孤立高位代理，避免产生无法稳定序列化的字符串。
  return dropTrailingHighSurrogate(escaped.slice(0, SEND_IMAGE_MAX_ALT_CHARS)).trimEnd();
}

/** 由 artifact URI 与清洗后的 alt 构造模型可直接复制的 Markdown 图片片段。 */
export function buildSendImageMarkdown(alt: string, artifactUri: string): string {
  return `![${alt}](${artifactUri})`;
}

/** 模型可见 tool_result 正文：固定格式，模型只需原样放进最终回复。 */
export function formatSendImageModelContent(output: SendImageOutput): string {
  return [
    "Image ready. Include this markdown line in your final reply so the user sees it:",
    "",
    output.markdown,
  ].join("\n");
}
