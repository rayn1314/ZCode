// @vitest-environment jsdom
//
// SendImage 工具卡渲染契约：按名分流到专用卡片，按 artifact ref 经 readAttachment 取图；
// 读取入口缺席（公开分享页）或读取失败时显示统一的「图片不可预览」占位，不抛错。
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { TooltipProvider } from "@/components/ui/tooltip.js";
import { ZCodeIntlProvider } from "@/i18n/IntlProvider.js";
import { resolveToolCallRenderer } from "@/ToolCallBlocks/resolveRenderer.js";
import { SendImageToolCallBlock } from "@/ToolCallBlocks/renderers/send-image.js";
import type { ToolCallBlockRenderContext } from "@/ToolCallBlocks/shared.js";

const ARTIFACT_REF = "zcode-artifact://s1/art_1";

function makeContext(overrides: Partial<ToolCallBlockRenderContext> = {}) {
  const toolCall = {
    toolId: "call-send-image",
    toolName: "SendImage",
    kind: "SendImage",
    input: { path: "shots/chart.png" },
    output: "",
    raw: {
      display: {
        kind: "sent_image",
        ref: ARTIFACT_REF,
        alt: "增长图",
        mimeType: "image/png",
      },
    },
    status: "completed",
  };
  return {
    toolCallNode: { toolCall, childToolCalls: [] },
    workspacePath: "/workspace",
    displayModel: {
      inlinePreview: { type: "none" },
      planResult: null,
      viewerSource: null,
      viewerLabelId: "codeViewer.viewCode",
      showSummaryFileLink: false,
      showInput: false,
      showOutput: false,
      showKind: false,
    },
    viewerSource: null,
    rawFileSummaries: [],
    isRunning: false,
    statusLabel: "已执行",
    childToolList: null,
    forceOpen: true,
    canToggle: true,
    showIcon: true,
    sessionId: "s1",
    readAttachment: vi.fn(),
    ...overrides,
  } as unknown as ToolCallBlockRenderContext;
}

function renderCard(context: ToolCallBlockRenderContext) {
  return render(
    <ZCodeIntlProvider initialLocale="zh-CN">
      <TooltipProvider>
        <SendImageToolCallBlock {...context} />
      </TooltipProvider>
    </ZCodeIntlProvider>,
  );
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("SendImage 工具卡", () => {
  it("按工具名精确分流到 SendImageToolCallBlock", () => {
    expect(resolveToolCallRenderer(makeContext())).toBe(SendImageToolCallBlock);
  });

  it("按 artifact ref 读取图片并渲染缩略图", async () => {
    const readAttachment = vi.fn(async () => ({
      url: "blob:send-image-mock",
      mediaType: "image/png",
    }));
    renderCard(makeContext({ readAttachment }));

    const image = await screen.findByRole("img", { name: "增长图" });
    expect(image.getAttribute("src")).toBe("blob:send-image-mock");
    expect(readAttachment).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionId: "s1",
        ref: ARTIFACT_REF,
        mediaType: "image/png",
      }),
    );
  });

  it("读取失败时显示统一的图片不可预览占位", async () => {
    const readAttachment = vi.fn(async () => {
      throw new Error("denied");
    });
    renderCard(makeContext({ readAttachment }));

    expect(await screen.findByText("暂时无法显示这张图片。")).toBeTruthy();
  });

  it("缺少读取入口（公开分享页）时降级占位而不是报错", async () => {
    renderCard(makeContext({ sessionId: undefined, readAttachment: undefined }));

    expect(await screen.findByText("暂时无法显示这张图片。")).toBeTruthy();
  });
});
