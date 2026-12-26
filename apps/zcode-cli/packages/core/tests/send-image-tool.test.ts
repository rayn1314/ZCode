import { describe, expect, it, vi } from "vitest";
import {
  FileSystemPortError,
  SEND_IMAGE_FAILURE_CODES,
  SEND_IMAGE_TOOL_NAME,
  SendImageRuntimeInputSchema,
  createImageProcessorError,
  createSessionId,
  createTraceId,
  formatSendImageModelContent,
  type SendImageOutput,
} from "@zcode/contracts";
import { sendImageHandler, sendImageToolEntry } from "../src/tool/handlers/send-image.js";
import { createToolResultDisplay } from "../src/tool/executor/result-display.js";
import type { ToolExecutionContext } from "../src/tool/types.js";

// 最小 PNG 头部 + 占位负载：handler 只校验 magic bytes 与压缩结果，不解析像素。
const PNG_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);

function createContext(overrides: Partial<ToolExecutionContext> = {}): ToolExecutionContext {
  return {
    toolCallId: "tool_send_image",
    traceId: createTraceId(),
    abortSignal: new AbortController().signal,
    workingDirectory: "/repo",
    workspaceRoot: "/repo",
    sessionId: createSessionId("current"),
    ...overrides,
  };
}

function createPorts() {
  const readBinaryFile = vi.fn(async () => ({ content: PNG_BYTES, bytes: PNG_BYTES.byteLength }));
  const prepareForModel = vi.fn(async () => ({
    data: PNG_BYTES,
    mediaType: "image/png",
    width: 640,
    height: 480,
    compressed: false,
    originalSizeBytes: PNG_BYTES.byteLength,
    strategy: "original" as const,
    transformedSizeBytes: PNG_BYTES.byteLength,
  }));
  const writeToolResultBinaryArtifact = vi.fn(async () => ({
    id: "art_1",
    uri: "zcode-artifact://sess_current/art_1",
    path: "/artifacts/art_1.png",
    bytes: PNG_BYTES.byteLength,
    contentType: "image/png",
    createdAt: new Date(),
  }));
  return {
    readBinaryFile,
    prepareForModel,
    writeToolResultBinaryArtifact,
    fileSystemPort: { readBinaryFile } as never,
    imageProcessorPort: { prepareForModel } as never,
    artifactStore: { writeToolResultBinaryArtifact } as never,
  };
}

describe("SendImage tool contract", () => {
  it("declares a non-deferred main-session tool that writes only session artifacts", () => {
    expect(sendImageToolEntry.metadata).toMatchObject({
      name: SEND_IMAGE_TOOL_NAME,
      shouldDefer: false,
      readOnly: false,
      destructive: false,
      concurrentSafe: true,
      sideEffectScope: "session",
      needsApproval: false,
    });
    expect(sendImageToolEntry.permission).toMatchObject({
      permission: "read",
      patternSources: ["path"],
      alwaysAllowPatternSources: ["path"],
    });
  });

  it("rejects unknown input fields and keeps alt single-line", () => {
    expect(SendImageRuntimeInputSchema.safeParse({ path: "a.png", extra: 1 }).success).toBe(false);
    const parsed = SendImageRuntimeInputSchema.parse({
      path: "a.png",
      alt: "  line one\nline [two] ",
    });
    expect(parsed.alt).toBe("line one line \\[two\\]");
  });

  it("truncates an over-long alt without leaving a broken surrogate", () => {
    const parsed = SendImageRuntimeInputSchema.parse({ path: "a.png", alt: "😀".repeat(200) });
    expect(parsed.alt?.length).toBeLessThanOrEqual(200);
    expect(parsed.alt?.endsWith("\ufffd")).toBe(false);
  });
});

describe("SendImage handler", () => {
  it("writes a session binary artifact and returns a copyable markdown line", async () => {
    const ports = createPorts();
    const context = createContext({
      fileSystemPort: ports.fileSystemPort,
      imageProcessorPort: ports.imageProcessorPort,
      artifactStore: ports.artifactStore,
    });
    const output = (await sendImageHandler({ path: "shots/chart.png", alt: "增长图" }, context)) as SendImageOutput;

    expect(output).toMatchObject({
      ok: true,
      artifactUri: "zcode-artifact://sess_current/art_1",
      markdown: "![增长图](zcode-artifact://sess_current/art_1)",
      alt: "增长图",
      mimeType: "image/png",
      bytes: PNG_BYTES.byteLength,
      width: 640,
      height: 480,
    });
    expect(ports.readBinaryFile).toHaveBeenCalledWith(
      expect.objectContaining({ path: expect.stringMatching(/shots[\\/]+chart\.png$/) }),
      expect.any(Object),
    );
    // 硬上限只有最长边与 base64 体积，不按 token 预算二次强压。
    expect(ports.prepareForModel).toHaveBeenCalledWith(
      expect.objectContaining({
        maxDimension: 2000,
        maxBase64Bytes: 5 * 1024 * 1024,
        maxRawBytes: 20 * 1024 * 1024,
        mediaType: "image/png",
      }),
      expect.any(Object),
    );
    expect(ports.writeToolResultBinaryArtifact).toHaveBeenCalledWith(
      expect.objectContaining({
        contentType: "image/png",
        retention: "session",
        toolName: SEND_IMAGE_TOOL_NAME,
        content: PNG_BYTES,
      }),
      expect.any(Object),
    );
    expect(formatSendImageModelContent(output)).toContain(
      "![增长图](zcode-artifact://sess_current/art_1)",
    );
  });

  it("rejects an unsupported extension before reading the file", async () => {
    const ports = createPorts();
    const result = await sendImageHandler(
      { path: "diagram.svg" },
      createContext({
        fileSystemPort: ports.fileSystemPort,
        imageProcessorPort: ports.imageProcessorPort,
        artifactStore: ports.artifactStore,
      }),
    );
    expect(result).toMatchObject({
      result: false,
      errorCode: SEND_IMAGE_FAILURE_CODES.UNSUPPORTED_TYPE,
    });
    expect((result as { message: string }).message).toContain("send_image_unsupported_type");
    expect(ports.readBinaryFile).not.toHaveBeenCalled();
  });

  it("rejects content whose magic bytes do not match the extension", async () => {
    const ports = createPorts();
    ports.readBinaryFile.mockResolvedValueOnce({
      content: new Uint8Array([0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 0, 0]),
      bytes: 8,
    } as never);
    const result = await sendImageHandler(
      { path: "fake.png" },
      createContext({
        fileSystemPort: ports.fileSystemPort,
        imageProcessorPort: ports.imageProcessorPort,
        artifactStore: ports.artifactStore,
      }),
    );
    expect(result).toMatchObject({
      result: false,
      errorCode: SEND_IMAGE_FAILURE_CODES.UNSUPPORTED_TYPE,
    });
    expect(ports.writeToolResultBinaryArtifact).not.toHaveBeenCalled();
  });

  it("maps FileSystemPort too_large to send_image_input_too_large", async () => {
    const ports = createPorts();
    ports.readBinaryFile.mockRejectedValueOnce(
      new FileSystemPortError({
        code: "too_large",
        message: "file is too large",
        path: "/repo/big.png",
      }),
    );
    const result = await sendImageHandler(
      { path: "big.png" },
      createContext({
        fileSystemPort: ports.fileSystemPort,
        imageProcessorPort: ports.imageProcessorPort,
        artifactStore: ports.artifactStore,
      }),
    );
    expect(result).toMatchObject({
      result: false,
      errorCode: SEND_IMAGE_FAILURE_CODES.INPUT_TOO_LARGE,
    });
    expect((result as { message: string }).message).toContain("send_image_input_too_large");
  });

  it("maps image processing failures to send_image_processing_failed", async () => {
    const ports = createPorts();
    ports.prepareForModel.mockRejectedValueOnce(
      createImageProcessorError({
        code: "processing_failed",
        message: "decode failed",
      }),
    );
    const result = await sendImageHandler(
      { path: "chart.png" },
      createContext({
        fileSystemPort: ports.fileSystemPort,
        imageProcessorPort: ports.imageProcessorPort,
        artifactStore: ports.artifactStore,
      }),
    );
    expect(result).toMatchObject({
      result: false,
      errorCode: SEND_IMAGE_FAILURE_CODES.PROCESSING_FAILED,
    });
    expect((result as { message: string }).message).toContain("send_image_processing_failed");
    expect(ports.writeToolResultBinaryArtifact).not.toHaveBeenCalled();
  });

  it("fails closed with send_image_unavailable when required ports are missing", async () => {
    const result = await sendImageHandler({ path: "chart.png" }, createContext());
    expect(result).toMatchObject({
      result: false,
      errorCode: SEND_IMAGE_FAILURE_CODES.UNAVAILABLE,
    });
    expect((result as { message: string }).message).toContain("send_image_unavailable");
  });

  it("produces a sent_image display payload without image bytes", async () => {
    const ports = createPorts();
    const output = (await sendImageHandler(
      { path: "chart.png", alt: "增长图" },
      createContext({
        fileSystemPort: ports.fileSystemPort,
        imageProcessorPort: ports.imageProcessorPort,
        artifactStore: ports.artifactStore,
      }),
    )) as SendImageOutput;
    const display = createToolResultDisplay(SEND_IMAGE_TOOL_NAME, output);
    expect(display).toEqual({
      kind: "sent_image",
      ref: "zcode-artifact://sess_current/art_1",
      alt: "增长图",
      mimeType: "image/png",
      width: 640,
      height: 480,
    });
    expect(JSON.stringify(display)).not.toContain("base64");
  });
});
