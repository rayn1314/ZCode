// @vitest-environment jsdom
import { createElement } from "react";
import { fireEvent, render, screen, cleanup } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { TID_V4_PENDING_GUIDE_RECALL, testId } from "@zcode/shared/test-ids";
import type { QueueItem } from "@zcode/shared/zcode-protocol-v4";
import { ZCodeIntlProvider } from "@/i18n/IntlProvider.js";
import type { ConversationRowRenderContext } from "@/v4/conversationRowContext.js";
import { ConversationPendingGuideList } from "@/v4/ConversationPendingGuideList.js";

vi.mock("@/v4/ConversationTurnRow.js", () => ({
  ConversationTurnRow: ({ row }: { row: { text: string } }) =>
    createElement("div", { "data-mock-turn-row": "true" }, row.text),
}));

// ControlHintTooltip 依赖应用根部的 TooltipProvider；测试里按既有惯例替换为透传桩。
vi.mock("@/ControlHintTooltip.js", () => ({
  ControlHintTooltip: ({ children }: { children?: unknown }) => children,
}));

function guideItem(id: string, text: string): QueueItem {
  return {
    sourceCommandId: `command-${id}`,
    queueItemId: id,
    clientId: "desktop",
    kind: "sendText",
    text,
    attachments: [],
    delivery: { requested: "guide", admitted: "guide" },
    order: { admissionSeq: Number(id.replace(/\D/gu, "")) || 0, queuePosition: 0 },
    steer: { state: "steering" },
    dispatch: { state: "queued" },
    admittedAt: 100,
  };
}

function baseContext(
  overrides: Partial<ConversationRowRenderContext> = {},
): ConversationRowRenderContext {
  return {
    workspacePath: "/workspace",
    theme: "light",
    codePreviewSettings: {
      showLineNumbers: false,
      wrapLongLines: false,
      fontSize: 13,
      enableCodeActions: false,
    },
    ...overrides,
  } as ConversationRowRenderContext;
}

function renderList(overrides: Partial<ConversationRowRenderContext> = {}) {
  const items = [guideItem("7", "帮我改这段")];
  return render(
    createElement(
      ZCodeIntlProvider,
      { initialLocale: "zh-CN" },
      createElement(ConversationPendingGuideList, {
        context: baseContext(overrides),
        items,
        turnId: "turn-1",
      }),
    ),
  );
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("ConversationPendingGuideList 撤回编辑入口", () => {
  it("宿主下发 onRecallPendingGuide 时渲染撤回按钮，点击时传出该 guide 的 id 与原文", () => {
    const onRecall = vi.fn();
    renderList({ onRecallPendingGuide: onRecall });

    const button = screen.getByTestId(testId(TID_V4_PENDING_GUIDE_RECALL, "7"));
    expect(button).toBeTruthy();
    fireEvent.click(button);
    expect(onRecall).toHaveBeenCalledTimes(1);
    expect(onRecall).toHaveBeenCalledWith("7", "帮我改这段");
  });

  it("宿主未下发回调（只读 / runtime 未就绪）时不渲染撤回按钮", () => {
    renderList();
    expect(screen.queryByTestId(testId(TID_V4_PENDING_GUIDE_RECALL, "7"))).toBeNull();
  });

  it("多条等待 guide 各自带独立的撤回按钮与原文", () => {
    const onRecall = vi.fn();
    render(
      createElement(
        ZCodeIntlProvider,
        { initialLocale: "zh-CN" },
        createElement(ConversationPendingGuideList, {
          context: baseContext({ onRecallPendingGuide: onRecall }),
          items: [guideItem("3", "第一条"), guideItem("4", "第二条")],
          turnId: "turn-1",
        }),
      ),
    );

    fireEvent.click(screen.getByTestId(testId(TID_V4_PENDING_GUIDE_RECALL, "4")));
    expect(onRecall).toHaveBeenCalledWith("4", "第二条");
  });
});
