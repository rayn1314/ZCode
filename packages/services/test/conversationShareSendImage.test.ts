// SendImage 分享投影契约：公开分享不得透传 session artifact URI；
// sent_image 卡按分享能力物化为公开图片 artifact，不可读 / 类型不允许时降级 warning 且不阻断整次分享。
import { describe, expect, it } from "vitest";
import type { ConversationShareCapabilities } from "@zcode/shared";
import type { WireConversationRow } from "@zcode/shared/zcode-protocol-v4";
import {
  degradeSessionArtifactReferencesInText,
  materializeConversationShareInlineImages,
} from "../src/conversation-share/conversationShareInlineImages.js";

const SESSION_REF = "zcode-artifact://s1/art_1";

const IMAGE_CAPABILITIES: ConversationShareCapabilities = {
  schema_version: 1,
  access_modes: ["public_readonly"],
  ttl_ms: 86_400_000,
  max_rows: 500,
  max_payload_bytes: 1024 * 1024,
  max_artifact_count: 20,
  max_artifact_bytes: 10 * 1024 * 1024,
  max_total_artifact_bytes: 50 * 1024 * 1024,
  allowed_artifacts: [
    {
      type: "image",
      extensions: [".png", ".jpg", ".jpeg", ".webp", ".gif", ".svg"],
      mime_types: ["image/png", "image/jpeg", "image/webp", "image/gif", "image/svg+xml"],
    },
  ],
};

const PNG_BYTES = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function sentImageRows(): WireConversationRow[] {
  return [
    {
      rowId: 1,
      turnId: "turn-1",
      productTurnId: "product-turn-1",
      createdAt: 1,
      createdAtSeq: 1,
      kind: "assistantText",
      text: "见下图",
      state: "complete",
    },
    {
      rowId: 2,
      turnId: "turn-1",
      productTurnId: "product-turn-1",
      createdAt: 2,
      createdAtSeq: 2,
      kind: "toolCall",
      toolCallId: "call-1",
      toolName: "SendImage",
      status: "success",
      inputText: '{"path":"chart.png"}',
      display: {
        kind: "sent_image",
        ref: SESSION_REF,
        alt: "增长图",
        mimeType: "image/png",
        width: 640,
        height: 480,
      },
    },
  ] as WireConversationRow[];
}

describe("SendImage 会话分享物化", () => {
  it("读取到字节时把 sent_image 物化为公开图片 artifact，并剥掉本地 ref", () => {
    const result = materializeConversationShareInlineImages(
      sentImageRows(),
      IMAGE_CAPABILITIES,
      new Map([["product-turn-1", 1]]),
      {
        bytesByRef: new Map([[SESSION_REF, { bytes: PNG_BYTES, mediaType: "image/png" }]]),
        failuresByRef: new Map(),
      },
    );

    expect(result.warnings).toEqual([]);
    const toolRow = result.rows.find((row) => row.kind === "toolCall");
    expect(toolRow).toBeDefined();
    expect(toolRow).not.toHaveProperty("display");
    const artifact = result.rows.find((row) => row.kind === "artifact");
    expect(artifact).toMatchObject({
      kind: "artifact",
      artifactType: "image",
      displayName: "sent-image-2.png",
      mimeType: "image/png",
      sizeBytes: PNG_BYTES.byteLength,
      ref: "inline-sent-image:2:0",
      state: "current",
    });
    expect(result.bytesBySourceRef.get("inline-sent-image:2:0")).toEqual(PNG_BYTES);
    expect(result.toolImages.get(2)).toEqual([
      { resourceId: "inline-sent-image:2:0", mimeType: "image/png" },
    ]);
    // 公开投影里不得残留 session artifact URI。
    expect(JSON.stringify(result.rows)).not.toContain("zcode-artifact://");
  });

  it("artifact 不可读时只落 warning，不阻断整次分享", () => {
    const result = materializeConversationShareInlineImages(
      sentImageRows(),
      IMAGE_CAPABILITIES,
      new Map(),
      {
        bytesByRef: new Map(),
        failuresByRef: new Map([[SESSION_REF, "artifact_read_failed"]]),
      },
    );

    expect(result.rows.some((row) => row.kind === "artifact")).toBe(false);
    const toolRow = result.rows.find((row) => row.kind === "toolCall");
    expect(toolRow).toBeDefined();
    expect(toolRow).not.toHaveProperty("display");
    expect(result.toolImages.size).toBe(0);
    expect(result.warnings).toEqual([
      expect.objectContaining({
        code: "artifact_read_failed",
        scope: "artifact",
        rowId: 2,
        artifactDisplayName: "sent-image-2",
        artifactType: "image",
        mimeType: "image/png",
      }),
    ]);
  });

  it("分享能力不允许图片类型时降级为 artifact_type_not_allowed", () => {
    const result = materializeConversationShareInlineImages(
      sentImageRows(),
      { ...IMAGE_CAPABILITIES, allowed_artifacts: [] },
      new Map(),
      {
        bytesByRef: new Map([[SESSION_REF, { bytes: PNG_BYTES, mediaType: "image/png" }]]),
        failuresByRef: new Map(),
      },
    );

    expect(result.rows.some((row) => row.kind === "artifact")).toBe(false);
    expect(result.toolImages.size).toBe(0);
    expect(result.warnings).toEqual([
      expect.objectContaining({ code: "artifact_type_not_allowed", rowId: 2 }),
    ]);
  });

  it("正文里的 session artifact 图片与裸引用降级为文本，不泄漏 URI", () => {
    const rows = [
      {
        rowId: 3,
        turnId: "turn-1",
        createdAt: 3,
        createdAtSeq: 3,
        kind: "assistantText",
        text: "前 ![](zcode-artifact://s1/art_1) 中 ![CUA 截图](zcode-artifact://s1/art_2) 后 zcode-artifact://s1/art_3",
        state: "complete",
      },
    ] as WireConversationRow[];

    const result = materializeConversationShareInlineImages(rows, IMAGE_CAPABILITIES, new Map());
    const row = result.rows[0];
    if (row?.kind !== "assistantText") throw new Error("expected assistantText row");
    expect(row.text).toBe("前 image 中 CUA 截图 后 image");
    expect(row.text).not.toContain("zcode-artifact://");
  });

  it("degradeSessionArtifactReferencesInText 保留公开 share URI 与非引用文本", () => {
    expect(degradeSessionArtifactReferencesInText("无引用文本")).toBe("无引用文本");
    expect(degradeSessionArtifactReferencesInText("![alt](zcode-artifact://share/pub-1)")).toBe(
      "![alt](zcode-artifact://share/pub-1)",
    );
  });
});
