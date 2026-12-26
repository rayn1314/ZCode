import { createHash } from "node:crypto";
import type { ConversationShareCapabilities } from "@zcode/shared";
import type { WireConversationRow } from "@zcode/shared/zcode-protocol-v4";
import type { ConversationShareFailureIssue } from "./conversationShare.js";

/**
 * SendImage 工具行引用的 session artifact 字节（由调用方经 `attachment/read` 预读）。
 * 读取失败时记入 `failuresByRef`，物化阶段降级为 warning，不阻断整次分享。
 */
export interface ConversationShareSentImageBytes {
  bytesByRef: ReadonlyMap<string, { bytes: Uint8Array; mediaType: string }>;
  failuresByRef: ReadonlyMap<string, "artifact_read_failed" | "content_unavailable">;
}

const SESSION_ARTIFACT_IMAGE_PATTERN =
  /!\[((?:\\.|[^\]])*)\]\(\s*zcode-artifact:\/\/(?!share\/)[^\s)]+\s*\)/gu;
const SESSION_ARTIFACT_REF_PATTERN = /zcode-artifact:\/\/(?!share\/)[^\s)\]"'`<>]+/gu;
const MARKDOWN_ESCAPE_PATTERN = /\\([\\[\]`*_~<>|])/gu;

/**
 * 公开投影不解析 session artifact URI：把正文中的 session artifact 图片语法降级为 alt 文本，
 * 其余裸引用替换为占位文本，避免把 `zcode-artifact://<sessionId>/...` 泄漏到分享页。
 */
export function degradeSessionArtifactReferencesInText(text: string): string {
  if (!text.includes("zcode-artifact://")) return text;
  return text
    .replace(SESSION_ARTIFACT_IMAGE_PATTERN, (_match, rawAlt: string) => {
      const alt = rawAlt.replace(MARKDOWN_ESCAPE_PATTERN, "$1").trim();
      return alt.length > 0 ? alt : "image";
    })
    .replace(SESSION_ARTIFACT_REF_PATTERN, "image");
}

/** 内嵌图片转为既有 artifact；预检和发布使用同一份确定性转换，不新增文件读取通道。 */
export function materializeConversationShareInlineImages(
  sourceRows: readonly WireConversationRow[],
  capabilities: ConversationShareCapabilities,
  turnOrdinals: ReadonlyMap<string, number>,
  sentImages?: ConversationShareSentImageBytes,
): {
  rows: WireConversationRow[];
  bytesBySourceRef: Map<string, Uint8Array>;
  warnings: ConversationShareFailureIssue[];
  toolImages: Map<number, Array<{ resourceId: string; mimeType: string }>>;
} {
  const rows: WireConversationRow[] = [];
  const toolImages = new Map<number, Array<{ resourceId: string; mimeType: string }>>();
  const bytesBySourceRef = new Map<string, Uint8Array>();
  const warnings: ConversationShareFailureIssue[] = [];
  let nextRowId = sourceRows.reduce((max, row) => Math.max(max, row.rowId), 0);

  const allowedImageExtension = (mimeType: string): string | undefined => {
    const allowed = capabilities.allowed_artifacts.find(
      (candidate) =>
        candidate.type === "image" &&
        candidate.mime_types.some((mime) => mime.toLowerCase() === mimeType),
    );
    const extensions: Record<string, string[]> = {
      "image/png": ["png"],
      "image/jpeg": ["jpg", "jpeg"],
      "image/webp": ["webp"],
      "image/gif": ["gif"],
      "image/svg+xml": ["svg"],
    };
    return allowed?.extensions
      .map((value) => value.replace(/^\./u, "").toLowerCase())
      .find((value) => extensions[mimeType]?.includes(value));
  };

  const appendImageArtifact = (options: {
    row: Extract<WireConversationRow, { kind: "toolCall" }>;
    sourceRef: string;
    displayName: string;
    mimeType: string;
    bytes: Uint8Array;
  }): void => {
    const { row, sourceRef, displayName, mimeType, bytes } = options;
    bytesBySourceRef.set(sourceRef, bytes);
    const references = toolImages.get(row.rowId) ?? [];
    references.push({ resourceId: sourceRef, mimeType });
    toolImages.set(row.rowId, references);
    rows.push({
      kind: "artifact",
      rowId: ++nextRowId,
      turnId: row.turnId,
      productTurnId: row.productTurnId,
      createdAt: row.createdAt,
      createdAtSeq: row.createdAtSeq,
      artifactVersionId: sourceRef,
      logicalArtifactKey: sourceRef,
      displayName,
      artifactType: "image",
      mimeType,
      sizeBytes: bytes.byteLength,
      sha256: createHash("sha256").update(bytes).digest("hex"),
      ref: sourceRef,
      state: "current",
    });
  };

  for (const row of sourceRows) {
    if (row.kind === "assistantText") {
      // 正文图片在公开页没有 readAttachment，统一降级为 alt 文本；不把 session URI 带进投影。
      rows.push({ ...row, text: degradeSessionArtifactReferencesInText(row.text) });
      continue;
    }
    if (row.kind !== "toolCall") {
      rows.push(row);
      continue;
    }

    // SendImage 工具行：display.ref 是 session artifact URI，公开投影必须移除本地 ref。
    // 字节可读时物化为公开 share artifact 并通过 tool-presentation images 展示缩略图；
    // 不可读或类型不允许时只记 warning，卡片退回纯文本，不阻断整次分享（21-send-image.md D8）。
    if (row.display?.kind === "sent_image") {
      const sentImage = row.display;
      const { display: _display, ...toolRow } = row;
      rows.push(toolRow);
      const materialized = sentImages?.bytesByRef.get(sentImage.ref);
      const mimeType = (materialized?.mediaType || sentImage.mimeType).toLowerCase();
      const displayNameBase = `sent-image-${row.rowId}`;
      const issue = {
        scope: "artifact" as const,
        rowId: row.rowId,
        productTurnId: row.productTurnId,
        turnOrdinal: row.productTurnId ? turnOrdinals.get(row.productTurnId) : undefined,
        artifactDisplayName: displayNameBase,
        artifactType: "image" as const,
        mimeType,
      };
      if (!materialized) {
        warnings.push({
          ...issue,
          code: sentImages?.failuresByRef.get(sentImage.ref) ?? "content_unavailable",
          availability: "unknown",
        });
        continue;
      }
      const extension = allowedImageExtension(mimeType);
      if (!extension) {
        warnings.push({
          ...issue,
          code: "artifact_type_not_allowed",
          allowedArtifacts: capabilities.allowed_artifacts.map((candidate) => ({
            type: candidate.type,
            extensions: candidate.extensions,
            mimeTypes: candidate.mime_types,
          })),
        });
        continue;
      }
      appendImageArtifact({
        row,
        sourceRef: `inline-sent-image:${row.rowId}:0`,
        displayName: `${displayNameBase}.${extension}`,
        mimeType,
        bytes: materialized.bytes,
      });
      continue;
    }

    const display = row.display?.kind === "node_repl_images" ? row.display : undefined;
    const media = row.output?.display?.kind === "cua" ? row.output.display.media : undefined;
    if (media?.some((item) => item.artifactUri && !item.data)) {
      // 只有资源引用、没有公开可读取字节时保持文本回退，不把本地读取权限带入分享。
      warnings.push({
        code: "content_unavailable",
        scope: "turn",
        rowId: row.rowId,
        productTurnId: row.productTurnId,
      });
    }
    const images = [
      ...(display?.images ?? []),
      ...(media ?? []).flatMap((item) =>
        item.data && item.mimeType.startsWith("image/")
          ? [{ base64: item.data.replace(/^data:[^;]+;base64,/u, ""), mimeType: item.mimeType }]
          : [],
      ),
    ];
    if (display) {
      const { display: _display, ...toolRow } = row;
      rows.push(toolRow);
    } else rows.push(row);
    for (const [index, image] of images.entries()) {
      const mimeType = image.mimeType.toLowerCase();
      const extension = allowedImageExtension(mimeType);
      const displayName = `tool-image-${row.rowId}-${index + 1}.${extension ?? "image"}`;
      const issue = {
        scope: "artifact" as const,
        rowId: row.rowId,
        productTurnId: row.productTurnId,
        turnOrdinal: row.productTurnId ? turnOrdinals.get(row.productTurnId) : undefined,
        artifactDisplayName: displayName,
        artifactType: "image",
        mimeType,
      };
      if (!extension) {
        warnings.push({
          ...issue,
          code: "artifact_type_not_allowed",
          allowedArtifacts: capabilities.allowed_artifacts.map((candidate) => ({
            type: candidate.type,
            extensions: candidate.extensions,
            mimeTypes: candidate.mime_types,
          })),
        });
        continue;
      }
      const bytes = Buffer.from(image.base64, "base64");
      // Buffer.from 对非法 base64 宽松容错，必须复核，避免分享一个已损坏的图片文件。
      if (
        !bytes.length ||
        bytes.toString("base64").replace(/=+$/u, "") !== image.base64.replace(/=+$/u, "")
      ) {
        warnings.push({
          ...issue,
          code: "artifact_read_failed",
          availability: "unknown",
        });
        continue;
      }
      appendImageArtifact({
        row,
        sourceRef: `inline-tool-image:${row.rowId}:${index}`,
        displayName,
        mimeType,
        bytes,
      });
    }
  }
  return { rows, bytesBySourceRef, warnings, toolImages };
}
