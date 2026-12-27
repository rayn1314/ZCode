import { useRef, useState } from "react";
import { Button } from "@/components/ui/button.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import { cn } from "@/components/lib/utils.js";
import type { RoundtablePendingItem } from "./contract.js";

function resolvePendingTitle(
  item: RoundtablePendingItem,
  formatMessage: (descriptor: { id: string }, values?: Record<string, string | number>) => string,
): string {
  if (item.kind === "humanRequest") {
    if (item.title?.trim()) return item.title.trim();
    return formatMessage({ id: "roundtable.pending.humanRequestFallback" });
  }
  const base = formatMessage({
    id:
      item.interactionKind === "userInput"
        ? "roundtable.pending.userInput"
        : "roundtable.pending.permission",
  });
  const withTool = item.toolName ? `${base} · ${item.toolName}` : base;
  const count =
    item.interactionKind === "userInput" ? (item.userInputCount ?? 1) : (item.permissionCount ?? 1);
  return count > 1 ? `${withTool} ×${count}` : withTool;
}

function severityClass(severity: RoundtablePendingItem["severity"]): string {
  switch (severity) {
    case "critical":
      return "bg-danger";
    case "warn":
      return "bg-warning";
    default:
      return "bg-foreground-subtle";
  }
}

export function RoundtablePendingList({
  items,
  sessionTitleById,
  canCloseRequest,
  onOpenSession,
  onCloseRequest,
}: {
  items: readonly RoundtablePendingItem[];
  sessionTitleById: ReadonlyMap<string, string>;
  canCloseRequest: boolean;
  onOpenSession: (sessionId: string, interactionId?: string) => void;
  onCloseRequest: (requestId: string) => Promise<void>;
}) {
  const { intl } = useZCodeIntl();
  const [closingRequestId, setClosingRequestId] = useState<string | null>(null);
  const [errorRequestId, setErrorRequestId] = useState<string | null>(null);
  // 同一事件循环内的连点可能早于 state 提交，用 ref 保证提交中不会重复调用 closeHumanRequest。
  const closingRef = useRef(false);

  if (items.length === 0) {
    return (
      <p className="px-1 py-2 text-ui-sm text-foreground-subtle">
        {intl.formatMessage({ id: "roundtable.pending.empty" })}
      </p>
    );
  }

  const handleClose = async (requestId: string) => {
    if (closingRef.current) return;
    closingRef.current = true;
    setClosingRequestId(requestId);
    setErrorRequestId(null);
    try {
      await onCloseRequest(requestId);
    } catch {
      setErrorRequestId(requestId);
    } finally {
      closingRef.current = false;
      setClosingRequestId(null);
    }
  };

  return (
    <ul className="flex flex-col gap-1.5">
      {items.map((item) => {
        const title = resolvePendingTitle(item, intl.formatMessage);
        const sessionName = item.sessionId
          ? (sessionTitleById.get(item.sessionId) ?? item.sessionId.slice(0, 8))
          : null;
        const canOpen = Boolean(item.sessionId);
        const closing = closingRequestId === item.requestId;
        return (
          <li
            key={item.id}
            className="rounded-lg border border-border bg-background px-2.5 py-2"
            data-roundtable-pending-item={item.kind}
          >
            <div className="flex items-start gap-2">
              <button
                type="button"
                disabled={!canOpen}
                onClick={() => {
                  if (item.sessionId) onOpenSession(item.sessionId, item.interactionId);
                }}
                className="flex min-w-0 flex-1 flex-col gap-0.5 text-left disabled:cursor-default"
              >
                <span className="flex min-w-0 items-center gap-1.5">
                  <span
                    aria-hidden="true"
                    className={cn("size-1.5 shrink-0 rounded-full", severityClass(item.severity))}
                  />
                  <span
                    className="min-w-0 flex-1 truncate text-ui-base font-medium text-foreground"
                    title={title}
                  >
                    {title}
                  </span>
                </span>
                <span className="flex min-w-0 flex-wrap gap-x-1.5 text-ui-sm text-foreground-subtle">
                  <span>{intl.formatMessage({ id: `roundtable.severity.${item.severity}` })}</span>
                  {sessionName ? (
                    <span className="max-w-full truncate">· {sessionName}</span>
                  ) : null}
                  {item.category ? <span>· {item.category}</span> : null}
                  {item.pendingReason ? (
                    <span className="max-w-full truncate">· {item.pendingReason}</span>
                  ) : null}
                </span>
              </button>
              {item.kind === "humanRequest" && item.requestId ? (
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  disabled={!canCloseRequest || closingRequestId !== null}
                  onClick={() => void handleClose(item.requestId!)}
                >
                  {closing
                    ? intl.formatMessage({ id: "roundtable.pending.closing" })
                    : intl.formatMessage({ id: "roundtable.pending.markHandled" })}
                </Button>
              ) : canOpen ? (
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  onClick={() =>
                    item.sessionId && onOpenSession(item.sessionId, item.interactionId)
                  }
                >
                  {intl.formatMessage({ id: "roundtable.pending.goHandle" })}
                </Button>
              ) : null}
            </div>
            {errorRequestId === item.requestId ? (
              <p role="alert" className="mt-1 text-ui-sm text-danger">
                {intl.formatMessage({ id: "roundtable.pending.closeFailed" })}
              </p>
            ) : null}
          </li>
        );
      })}
    </ul>
  );
}
