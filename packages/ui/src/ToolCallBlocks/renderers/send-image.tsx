import { ImageIcon } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ImagePreviewDialog } from "@/components/ai-elements/image-preview-dialog.js";
import {
  ImageThumbnailGallery,
  imageThumbnailClassName,
  imageThumbnailTriggerClassName,
} from "@/components/ai-elements/image-thumbnail-gallery.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import { getPathLeaf } from "@/lib/path.js";
import { ToolSnapshotFieldNotice } from "@/ToolCallBlocks/ToolSnapshotFieldNotice.js";
import { ToolLayout } from "@/ToolCallBlocks/ToolLayout.js";
import type { ToolCallBlockRenderContext } from "@/ToolCallBlocks/shared.js";
import { readToolResultDisplay } from "@/ToolCallBlocks/toolResultDisplay.js";

const SEND_IMAGE_TOOL_ICON = <ImageIcon className="size-4 shrink-0 text-foreground-subtle" />;

function readInputPath(input: unknown): string | undefined {
  let record: Record<string, unknown> | undefined;
  if (typeof input === "object" && input !== null && !Array.isArray(input)) {
    record = input as Record<string, unknown>;
  } else if (typeof input === "string" && input.trim().length > 0) {
    try {
      const parsed: unknown = JSON.parse(input);
      record =
        typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
          ? (parsed as Record<string, unknown>)
          : undefined;
    } catch {
      record = undefined;
    }
  }
  const path = record?.path;
  return typeof path === "string" && path.trim().length > 0 ? path.trim() : undefined;
}

/**
 * SendImage 工具卡：按 `sent_image` display 的 artifact ref 读取图片并展示缩略图 / 预览。
 *
 * 字节只经 `readAttachment` 按需读取，工具卡不持久化图片数据；公开分享页不提供读取入口时
 * 降级为「图片不可预览」占位，与 MarkdownImage 的失败语义一致。
 */
export function SendImageToolCallBlock(context: ToolCallBlockRenderContext) {
  const { intl } = useZCodeIntl();
  const { toolCall } = context.toolCallNode;
  const sentImage = useMemo(() => {
    const display = readToolResultDisplay(toolCall.raw);
    return display?.kind === "sent_image" ? display : undefined;
  }, [toolCall.raw]);
  const inputPath = useMemo(() => readInputPath(toolCall.input), [toolCall.input]);
  const fallbackName = inputPath ? getPathLeaf(inputPath) : undefined;
  const imageName = sentImage?.alt ?? fallbackName;
  const sessionId = context.sessionId ?? undefined;
  const readAttachment = context.readAttachment;
  const [imageUrl, setImageUrl] = useState<string | null>(null);
  const [imageFailed, setImageFailed] = useState(false);
  const [previewOpen, setPreviewOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement | null>(null);

  useEffect(() => {
    setImageUrl(null);
    setImageFailed(false);
    if (!sentImage) return;
    if (!sessionId || !readAttachment) {
      setImageFailed(true);
      return;
    }
    let disposed = false;
    let objectUrl: string | null = null;
    const controller = new AbortController();
    readAttachment({
      sessionId,
      ref: sentImage.ref,
      mediaType: sentImage.mimeType,
      signal: controller.signal,
    })
      .then((result) => {
        if (disposed) return;
        if ("url" in result) {
          setImageUrl(result.url);
          return;
        }
        objectUrl = URL.createObjectURL(
          new Blob([Uint8Array.from(result.bytes)], { type: result.mediaType }),
        );
        setImageUrl(objectUrl);
      })
      .catch(() => {
        if (!disposed) setImageFailed(true);
      });
    return () => {
      disposed = true;
      controller.abort();
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [readAttachment, sentImage, sessionId]);

  const isDenied = toolCall.status === "denied";
  const isStopped = toolCall.status === "stopped";
  const isFailed = !isDenied && !isStopped && toolCall.status === "failed";
  const hasDetails = Boolean(sentImage);
  const statusLabelId = isFailed
    ? "chat.toolCall.sendImage.failed"
    : isDenied
      ? "chat.toolCall.status.denied"
      : isStopped
        ? "chat.toolCall.status.stopped"
        : undefined;
  const summaryLabel = context.isRunning
    ? intl.formatMessage({ id: "chat.toolCall.sendImage.sending" })
    : intl.formatMessage({ id: "chat.toolCall.sendImage.sent" });
  const altLabel =
    imageName ??
    (sentImage ? intl.formatMessage({ id: "chat.toolCall.sendImage.image" }) : "SendImage");
  const summaryText = useMemo(
    () => (
      <span className="inline-flex min-w-0 items-center gap-2 font-normal text-foreground-subtle">
        <span className="min-w-0 truncate">{summaryLabel}</span>
        {imageName ? (
          <span className="min-w-0 truncate text-foreground-subtlest">{imageName}</span>
        ) : null}
      </span>
    ),
    [imageName, summaryLabel],
  );
  const previewItems = useMemo(
    () => (imageUrl ? [{ alt: altLabel, filename: altLabel, src: imageUrl }] : []),
    [altLabel, imageUrl],
  );
  const openImageLabel = intl.formatMessage({ id: "chat.attachments.preview.open" });
  const unavailableLabel = intl.formatMessage({ id: "codeViewer.imageUnavailable" });

  const handleOpenChange = useCallback((open: boolean) => {
    setPreviewOpen(open);
    if (!open) {
      window.setTimeout(() => triggerRef.current?.focus(), 0);
    }
  }, []);

  const renderContent = useCallback(
    () => (
      <div className="mb-2 py-1" data-testid="send-image-expanded-content">
        {imageUrl ? (
          <ImageThumbnailGallery data-send-image-gallery="" grouped={false}>
            <button
              ref={triggerRef}
              type="button"
              aria-label={openImageLabel}
              className={imageThumbnailTriggerClassName}
              data-image-thumbnail-trigger=""
              onClick={() => setPreviewOpen(true)}
            >
              <img
                alt={altLabel}
                className={imageThumbnailClassName}
                draggable={false}
                loading="lazy"
                src={imageUrl}
              />
            </button>
          </ImageThumbnailGallery>
        ) : imageFailed ? (
          <div className="inline-flex items-center gap-2 rounded-lg border border-border bg-card px-3 py-2 text-ui-base text-foreground-subtle">
            <ImageIcon className="size-4 shrink-0" />
            <span>{unavailableLabel}</span>
          </div>
        ) : (
          <div
            aria-hidden
            className="h-24 w-40 animate-pulse rounded-lg bg-muted"
            data-testid="send-image-loading"
          />
        )}
      </div>
    ),
    [altLabel, imageFailed, imageUrl, openImageLabel, unavailableLabel],
  );

  return (
    <>
      <ToolLayout
        toolId={toolCall.toolId}
        icon={SEND_IMAGE_TOOL_ICON}
        showIcon={context.showIcon !== false}
        canToggle={hasDetails && (context.canToggle ?? true)}
        forceOpen={hasDetails && (context.forceOpen ?? false)}
        kindLabel={null}
        sourceLabel={context.sourceLabel}
        primaryText={summaryText}
        statusLabel={statusLabelId ? intl.formatMessage({ id: statusLabelId }) : undefined}
        showStatusLabel={statusLabelId != null}
        statusTooltip={isFailed ? context.errorText : undefined}
        showFailureStatus={isFailed}
        isRunning={context.isRunning}
        title={toolCall.title ?? "SendImage"}
        renderContent={hasDetails ? renderContent : undefined}
      />
      {imageUrl ? (
        <ImagePreviewDialog
          dialogTestId="send-image-lightbox"
          imageTestId="send-image-lightbox-image"
          initialIndex={0}
          items={previewItems}
          onOpenChange={handleOpenChange}
          open={previewOpen}
        />
      ) : null}
      <ToolSnapshotFieldNotice
        refs={toolCall.snapshotRefs ?? []}
        onLoadFullToolCallFields={
          context.onLoadFullToolCallFields
            ? () => context.onLoadFullToolCallFields?.(toolCall.toolId)
            : undefined
        }
      />
    </>
  );
}
