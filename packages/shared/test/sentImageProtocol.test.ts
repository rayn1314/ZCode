// SendImage 协议 display 契约：v3 事件与 v4 工具行都只携带 session artifact 引用与元数据，
// 两侧 schema 都是 strict 且限长，不内嵌图片字节。
import { describe, expect, it } from "vitest";
import { zcodeSessionEventSchema } from "../src/zcode-protocol/index.js";
import { conversationRowSchema } from "../src/zcode-protocol-v4/rows.js";

const SENT_IMAGE_DISPLAY = {
  kind: "sent_image",
  ref: "zcode-artifact://sess_1/art_1",
  alt: "增长图",
  mimeType: "image/png",
  width: 640,
  height: 480,
} as const;

function sentImageEvent(display: Record<string, unknown> = SENT_IMAGE_DISPLAY) {
  return {
    eventId: "evt_tool_sent_image_1",
    seq: 14,
    sessionId: "sess_1",
    timestamp: 14,
    type: "tool.updated",
    payload: {
      kind: "result",
      toolCallId: "tool_sent_image_1",
      toolName: "SendImage",
      duration: 12,
      result: {
        success: true,
        content: `![增长图](${SENT_IMAGE_DISPLAY.ref})`,
        display,
      },
    },
  };
}

describe("sent_image 协议展示载荷", () => {
  it("v3 事件接受合法 sent_image display，并拒绝多字段与越界值", () => {
    expect(zcodeSessionEventSchema.parse(sentImageEvent()).payload).toMatchObject({
      kind: "result",
      result: { display: SENT_IMAGE_DISPLAY },
    });

    for (const invalidDisplay of [
      { ...SENT_IMAGE_DISPLAY, base64: "AAAA" },
      { ...SENT_IMAGE_DISPLAY, ref: "x".repeat(513) },
      { ...SENT_IMAGE_DISPLAY, alt: "a".repeat(201) },
      { ...SENT_IMAGE_DISPLAY, mimeType: "text/plain" },
    ]) {
      expect(() => zcodeSessionEventSchema.parse(sentImageEvent(invalidDisplay))).toThrow();
    }
  });

  it("v4 工具行保留合法 sent_image display，解析失败只丢载荷不拒整行", () => {
    const baseRow = {
      rowId: 6,
      turnId: "turn-1",
      createdAt: 10,
      createdAtSeq: 6,
      kind: "toolCall",
      toolCallId: "tool-sent-image",
      toolName: "SendImage",
      status: "success",
      inputText: '{"path":"chart.png"}',
    } as const;
    expect(conversationRowSchema.parse({ ...baseRow, display: SENT_IMAGE_DISPLAY })).toMatchObject({
      kind: "toolCall",
      display: SENT_IMAGE_DISPLAY,
    });

    const degraded = conversationRowSchema.parse({
      ...baseRow,
      display: { ...SENT_IMAGE_DISPLAY, unexpected: true },
    });
    expect(degraded.display).toBeUndefined();
  });
});
