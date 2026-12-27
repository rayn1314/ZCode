// ============================================================
// SendImage Tool Handler
// ============================================================
// 读取工作区 / 运行时里的图片文件，校验类型与 magic bytes，按 Read 的图片规格压缩，
// 写入 session binary artifact，并把可复制的 Markdown 片段交回模型。
// 规则见 apps/zcode-cli/docs/design/v2/tool/21-send-image.md。

import {
  READ_IMAGE_MAX_BASE64_BYTES,
  READ_IMAGE_MAX_DIMENSION,
  READ_IMAGE_MAX_INPUT_BYTES,
  SEND_IMAGE_FAILURE_CODES,
  SEND_IMAGE_TOOL_NAME,
  SendImageInputJsonSchema,
  SendImageOutputJsonSchema,
  SendImageOutputSchema,
  SendImageRuntimeInputSchema,
  buildSendImageMarkdown,
  formatSendImageModelContent,
  isFileSystemPortError,
  isImageProcessorPortError,
  type ModelMessageContent,
  type SendImageOutput,
  type TraceContext,
} from "@zcode/contracts";
import type { ToolEntry, ToolExecutionContext, ToolHandler, ToolHandlerFailure } from "../types.js";
import { resolveWorkspacePath } from "../path-policy.js";
import { inferImageMimeFromPath } from "./read-image.js";

type SupportedSendImageMime = "image/jpeg" | "image/png" | "image/gif" | "image/webp";

const SUPPORTED_MIME_TYPES: readonly SupportedSendImageMime[] = [
  "image/jpeg",
  "image/png",
  "image/gif",
  "image/webp",
];

const SEND_IMAGE_PROVIDER_DESCRIPTION = [
  "Send an image from the local workspace or runtime to the user's message stream.",
  "",
  "- `path` must point to a png, jpeg, gif or webp file; workspace-relative paths are resolved against the working directory.",
  "- The image is stored as a session artifact and shown in the conversation; it is NOT returned to you as an image block.",
  "- The result contains a ready-to-use markdown line. Include that exact line in your final reply so the user sees the image.",
  "- Use this when the user asks to see, preview or receive a local image (screenshot, chart, generated picture, etc.).",
].join("\n");

const SEND_IMAGE_FAILURE_TEXT: Record<
  (typeof SEND_IMAGE_FAILURE_CODES)[keyof typeof SEND_IMAGE_FAILURE_CODES],
  string
> = {
  [SEND_IMAGE_FAILURE_CODES.INPUT_TOO_LARGE]: "send_image_input_too_large",
  [SEND_IMAGE_FAILURE_CODES.UNSUPPORTED_TYPE]: "send_image_unsupported_type",
  [SEND_IMAGE_FAILURE_CODES.PROCESSING_FAILED]: "send_image_processing_failed",
  [SEND_IMAGE_FAILURE_CODES.UNAVAILABLE]: "send_image_unavailable",
};

function fail(
  code: (typeof SEND_IMAGE_FAILURE_CODES)[keyof typeof SEND_IMAGE_FAILURE_CODES],
  detail: string,
): ToolHandlerFailure {
  return {
    result: false,
    errorCode: code,
    message: `${SEND_IMAGE_FAILURE_TEXT[code]}: ${detail}`,
  };
}

/** 用文件头 magic bytes 校验真实图片类型，不信任扩展名。 */
function detectImageMimeFromBytes(bytes: Uint8Array): SupportedSendImageMime | undefined {
  if (bytes.length >= 8) {
    // PNG: 89 50 4E 47 0D 0A 1A 0A
    if (
      bytes[0] === 0x89 &&
      bytes[1] === 0x50 &&
      bytes[2] === 0x4e &&
      bytes[3] === 0x47 &&
      bytes[4] === 0x0d &&
      bytes[5] === 0x0a &&
      bytes[6] === 0x1a &&
      bytes[7] === 0x0a
    ) {
      return "image/png";
    }
  }
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return "image/jpeg";
  }
  if (bytes.length >= 6) {
    // GIF: GIF87a / GIF89a
    if (
      bytes[0] === 0x47 &&
      bytes[1] === 0x49 &&
      bytes[2] === 0x46 &&
      bytes[3] === 0x38 &&
      (bytes[4] === 0x37 || bytes[4] === 0x39) &&
      bytes[5] === 0x61
    ) {
      return "image/gif";
    }
  }
  if (bytes.length >= 12) {
    // WEBP: RIFF....WEBP
    if (
      bytes[0] === 0x52 &&
      bytes[1] === 0x49 &&
      bytes[2] === 0x46 &&
      bytes[3] === 0x46 &&
      bytes[8] === 0x57 &&
      bytes[9] === 0x45 &&
      bytes[10] === 0x42 &&
      bytes[11] === 0x50
    ) {
      return "image/webp";
    }
  }
  return undefined;
}

function isSupportedSendImageMime(value: string): value is SupportedSendImageMime {
  return (SUPPORTED_MIME_TYPES as readonly string[]).includes(value);
}

function toPositiveInt(value: number | undefined): number | undefined {
  return typeof value === "number" && Number.isInteger(value) && value > 0 ? value : undefined;
}

function resolveTrace(context: ToolExecutionContext): TraceContext {
  return (
    context.traceContext ?? {
      traceId: context.traceId,
      spanId: context.spanId,
      parentSpanId: context.parentSpanId,
      sessionId: context.sessionId,
      turnId: context.turnId,
    }
  ) as unknown as TraceContext;
}

export const sendImageHandler: ToolHandler = async (input, context) => {
  // runtime schema 已清洗 alt（单行、转义、截断）；handler 直接使用结果。
  const parsed = SendImageRuntimeInputSchema.parse(input);
  const fileSystemPort = context.fileSystemPort;
  const imageProcessorPort = context.imageProcessorPort;
  const artifactStore = context.artifactStore;
  const writeBinaryArtifact = artifactStore?.writeToolResultBinaryArtifact;
  if (!fileSystemPort || !imageProcessorPort || !artifactStore || typeof writeBinaryArtifact !== "function") {
    // 能力缺席属于可预期失败：明确返回错误码，不写 artifact、不产生 display。
    return fail(
      SEND_IMAGE_FAILURE_CODES.UNAVAILABLE,
      "SendImage requires FileSystemPort, ImageProcessorPort and binary artifact storage",
    );
  }

  const filePath = resolveWorkspacePath({
    inputPath: parsed.path,
    operation: "read",
    workingDirectory: context.workingDirectory,
    workspaceRoot: context.workspaceRoot,
  });

  const mimeType = inferImageMimeFromPath(filePath);
  if (!mimeType) {
    return fail(
      SEND_IMAGE_FAILURE_CODES.UNSUPPORTED_TYPE,
      `only png, jpeg, gif and webp images are supported (${filePath})`,
    );
  }

  const trace = resolveTrace(context);
  let read;
  try {
    read = await fileSystemPort.readBinaryFile(
      {
        path: filePath,
        maxBytes: READ_IMAGE_MAX_INPUT_BYTES,
        trace,
      },
      { signal: context.abortSignal },
    );
  } catch (error) {
    if (isFileSystemPortError(error) && error.code === "too_large") {
      return fail(
        SEND_IMAGE_FAILURE_CODES.INPUT_TOO_LARGE,
        `image exceeds ${READ_IMAGE_MAX_INPUT_BYTES} bytes (${filePath})`,
      );
    }
    // 文件不存在等 IO 错误沿用 FileSystemPort 语义，交给执行器呈现给模型。
    throw error;
  }

  // 扩展名与真实内容不一致时拒绝，避免把伪造后缀的任意文件写进消息流。
  const detectedMime = detectImageMimeFromBytes(read.content);
  if (detectedMime !== mimeType) {
    return fail(
      SEND_IMAGE_FAILURE_CODES.UNSUPPORTED_TYPE,
      `file content is not a valid ${mimeType} image (${filePath})`,
    );
  }

  let prepared;
  try {
    prepared = await imageProcessorPort.prepareForModel(
      {
        data: read.content,
        // 硬上限只有最长边与 base64 体积；不额外按 token 预算二次强压。
        maxBase64Bytes: READ_IMAGE_MAX_BASE64_BYTES,
        maxDimension: READ_IMAGE_MAX_DIMENSION,
        maxRawBytes: READ_IMAGE_MAX_INPUT_BYTES,
        mediaType: mimeType,
        trace,
      },
      { signal: context.abortSignal },
    );
  } catch (error) {
    if (isImageProcessorPortError(error)) {
      return fail(SEND_IMAGE_FAILURE_CODES.PROCESSING_FAILED, error.message);
    }
    throw error;
  }

  const outputMimeType = isSupportedSendImageMime(prepared.mediaType)
    ? prepared.mediaType
    : mimeType;
  if (detectImageMimeFromBytes(prepared.data) !== outputMimeType) {
    return fail(
      SEND_IMAGE_FAILURE_CODES.PROCESSING_FAILED,
      `processed image is not a valid ${outputMimeType}`,
    );
  }

  const written = await writeBinaryArtifact.call(
    artifactStore,
    {
      sessionId: context.sessionId,
      turnId: context.turnId,
      toolCallId: context.toolCallId,
      toolName: SEND_IMAGE_TOOL_NAME,
      content: prepared.data,
      contentType: outputMimeType,
      retention: "session",
      trace,
    },
    { signal: context.abortSignal },
  );

  const width = toPositiveInt(prepared.width);
  const height = toPositiveInt(prepared.height);
  const alt = parsed.alt ?? "";
  const output: SendImageOutput = {
    ok: true,
    artifactUri: written.uri,
    markdown: buildSendImageMarkdown(alt, written.uri),
    ...(alt.length > 0 ? { alt } : {}),
    mimeType: outputMimeType,
    bytes: prepared.data.byteLength,
    ...(width !== undefined ? { width } : {}),
    ...(height !== undefined ? { height } : {}),
  };
  return SendImageOutputSchema.parse(output);
};

function formatSendImageModelContentSafe(output: unknown): ModelMessageContent {
  const parsed = SendImageOutputSchema.safeParse(output);
  if (!parsed.success) return "";
  return formatSendImageModelContent(parsed.data);
}

export const sendImageToolEntry: ToolEntry = {
  capability: "Send an image to the user's message stream",
  metadata: {
    shouldDefer: false,
    name: SEND_IMAGE_TOOL_NAME,
    searchHint: "send image to user message stream",
    description: SEND_IMAGE_PROVIDER_DESCRIPTION,
    // 只读工作区，但会写 session artifact 并在消息流展示；不 destructive、不改工作区。
    readOnly: false,
    coordinationCapabilities: {
      readOnlyDelegation: false,
      spawnsExecutionSession: false,
      modifiesWorkspace: false,
    },
    destructive: false,
    concurrentSafe: true,
    timeoutMs: 30_000,
    maxOutputBytes: 4 * 1024,
    sideEffectScope: "session",
    riskLevel: "low",
    needsApproval: false,
    allowedInPlanMode: true,
  },
  handler: sendImageHandler,
  formatModelContent: formatSendImageModelContentSafe,
  inputSchema: SendImageInputJsonSchema,
  outputSchema: SendImageOutputJsonSchema,
  runtimeInputSchema: SendImageRuntimeInputSchema,
  runtimeOutputSchema: SendImageOutputSchema,
  permission: {
    // 复用 Read 的权限族，已有 read 路径 deny / ask 规则对 SendImage 同样生效。
    permission: "read",
    reason: "SendImage reads a workspace image file and stores it as a session artifact",
    riskLevel: "low",
    sideEffectScope: "session",
    needsApproval: false,
    // 与 Read 的路径规则语义一致：已有路径 deny / ask 规则对 SendImage 同样生效。
    patternSources: ["path"],
    alwaysAllowPatternSources: ["path"],
    denyPriority: "beforeAsk",
  },
  resultBudget: {
    maxInlineBytes: 4 * 1024,
    maxModelBytes: 4 * 1024,
    strategy: "truncate",
    preview: {
      maxBytes: 4 * 1024,
      direction: "head",
    },
  },
  timeout: {
    defaultMs: 30_000,
    maxMs: 60_000,
    allowCallOverride: false,
  },
  cancellation: {
    supported: true,
    cleanup: "none",
    userVisibleMessage: "SendImage was cancelled before the image artifact was written",
  },
  trace: {
    required: true,
    propagateToAdapters: true,
    recordInput: "summary",
    recordOutput: "summary",
  },
};
