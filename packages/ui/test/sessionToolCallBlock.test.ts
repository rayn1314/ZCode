// @vitest-environment jsdom
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { TooltipProvider } from "@/components/ui/tooltip.js";
import { ZCodeIntlProvider } from "@/i18n/IntlProvider.js";
import { SessionToolCallBlock } from "../src/ToolCallBlocks/session/session.js";
import type { ToolCallBlockRenderContext } from "../src/ToolCallBlocks/shared.js";

function renderTool(name: string, input: unknown, output: unknown): string {
  const toolCall = {
    toolId: "call_session",
    kind: name,
    toolName: name,
    status: "completed",
    input,
    output,
  } as ToolCallBlockRenderContext["toolCallNode"]["toolCall"];
  const context = {
    toolCallNode: { toolCall },
    isRunning: false,
    forceOpen: true,
  } as unknown as ToolCallBlockRenderContext;
  return renderToStaticMarkup(
    createElement(
      ZCodeIntlProvider,
      { initialLocale: "zh-CN" },
      createElement(TooltipProvider, null, createElement(SessionToolCallBlock, context)),
    ),
  );
}

describe("SessionToolCallBlock", () => {
  it("shows the message-read session title and the older-pages hint", () => {
    const html = renderTool(
      "ReadSession",
      { sessionId: "sess_target", view: "messages" },
      {
        view: "messages",
        session: { kind: "cli", workspacePath: "/workspace", sessionId: "sess_target" },
        sessionTitle: "保存同步与备份恢复蓝图",
        messages: [{ id: "msg_1", role: "user", text: "最新进展" }],
        previousCursor: "before:3",
      },
    );
    expect(html).toContain("保存同步与备份恢复蓝图");
    expect(html).toContain("还有更早消息");
    expect(html).not.toContain("未知会话");
  });

  it("falls back to unknown session when a message read has no title", () => {
    const html = renderTool(
      "ReadSession",
      { sessionId: "sess_target", view: "messages" },
      {
        view: "messages",
        session: { kind: "cli", workspacePath: "/workspace", sessionId: "sess_target" },
        messages: [{ id: "msg_1", role: "user", text: "最新进展" }],
      },
    );
    expect(html).toContain("未知会话");
    expect(html).not.toContain("还有更早消息");
  });

  it("keeps the generic more-results hint for ListSessions", () => {
    const html = renderTool("ListSessions", {}, { sessions: [], nextCursor: "offset:20" });
    expect(html).toContain("还有更多结果");
  });
});
