import { MoreHorizontal, PanelRight } from "lucide-react";
import { Button } from "@/components/ui/button.js";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import { cn } from "@/components/lib/utils.js";
import type {
  CoordinationGroupPublic,
  CoordinationRoundtableSnapshot,
  RoundtableCapabilityView,
} from "./contract.js";

function resolveStatusLabel(params: {
  group: CoordinationGroupPublic;
  snapshot?: CoordinationRoundtableSnapshot;
  capability: RoundtableCapabilityView;
  leaderMissing: boolean;
  leaderNotReady: boolean;
  formatMessage: (descriptor: { id: string }) => string;
}): { label: string; tone: "default" | "warning" | "muted" | "advisory" } {
  const { group, snapshot, capability, leaderMissing, leaderNotReady, formatMessage } = params;
  if (group.status === "ended") {
    return { label: formatMessage({ id: "roundtable.status.ended" }), tone: "muted" };
  }
  if (leaderMissing) {
    return { label: formatMessage({ id: "roundtable.status.leaderMissing" }), tone: "warning" };
  }
  if (leaderNotReady) {
    return { label: formatMessage({ id: "roundtable.status.leaderNotReady" }), tone: "warning" };
  }
  const advisory = snapshot?.advisoryOnly ?? capability.advisoryOnly ?? group.mode === "advisory";
  if (advisory) {
    return { label: formatMessage({ id: "roundtable.status.advisory" }), tone: "advisory" };
  }
  return { label: formatMessage({ id: "roundtable.status.active" }), tone: "default" };
}

export function RoundtableHeader({
  group,
  snapshot,
  pendingCount,
  detailsOpen,
  capability,
  leaderMissing,
  leaderNotReady,
  actionsDisabled,
  isMobile,
  reserveWindowControls,
  windowsWindowControlsRightPaddingPx,
  onToggleDetails,
  onRename,
  onReassign,
  onEnd,
}: {
  group: CoordinationGroupPublic;
  snapshot?: CoordinationRoundtableSnapshot;
  pendingCount: number;
  detailsOpen: boolean;
  capability: RoundtableCapabilityView;
  leaderMissing: boolean;
  leaderNotReady: boolean;
  actionsDisabled: boolean;
  isMobile: boolean;
  reserveWindowControls?: boolean;
  windowsWindowControlsRightPaddingPx?: number;
  onToggleDetails: () => void;
  onRename: () => void;
  onReassign: () => void;
  onEnd: () => void;
}) {
  const { intl } = useZCodeIntl();
  const status = resolveStatusLabel({
    group,
    snapshot,
    capability,
    leaderMissing,
    leaderNotReady,
    formatMessage: intl.formatMessage,
  });

  const toneClass =
    status.tone === "warning"
      ? "bg-warning/15 text-warning"
      : status.tone === "advisory"
        ? "bg-primary/10 text-primary"
        : status.tone === "muted"
          ? "bg-surface text-foreground-subtle"
          : "bg-success/15 text-success";

  const pendingLabel =
    pendingCount > 0
      ? intl.formatMessage({ id: "roundtable.header.pendingAction" }, { count: pendingCount })
      : intl.formatMessage({ id: "roundtable.details.toggle" });

  return (
    <div
      className="flex h-12 shrink-0 items-center gap-2 border-b border-border bg-background px-3 [app-region:drag]"
      style={
        reserveWindowControls && windowsWindowControlsRightPaddingPx
          ? { paddingRight: windowsWindowControlsRightPaddingPx }
          : undefined
      }
    >
      <div className="flex min-w-0 flex-1 items-center gap-2 [app-region:no-drag]">
        <h2
          className="min-w-0 truncate text-ui-base font-medium text-foreground"
          title={group.title}
        >
          {group.title}
        </h2>
        <span
          className={cn("shrink-0 rounded-full px-1.5 py-0.5 text-ui-xs font-medium", toneClass)}
        >
          {status.label}
        </span>
        {group.goal ? (
          <span
            className="hidden min-w-0 truncate text-ui-sm text-foreground-subtle md:inline"
            title={group.goal}
          >
            {group.goal}
          </span>
        ) : null}
      </div>

      <div className="flex shrink-0 items-center gap-1 [app-region:no-drag]">
        {isMobile ? (
          <Button type="button" size="sm" variant="outline" onClick={onToggleDetails}>
            {intl.formatMessage({ id: "roundtable.header.mobileDetails" }, { count: pendingCount })}
          </Button>
        ) : (
          <Button
            type="button"
            size="sm"
            variant={detailsOpen ? "ghost" : "outline"}
            aria-pressed={detailsOpen}
            onClick={onToggleDetails}
          >
            <PanelRight className="size-3.5" aria-hidden="true" />
            {detailsOpen ? intl.formatMessage({ id: "roundtable.details.toggle" }) : pendingLabel}
          </Button>
        )}
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button
              type="button"
              size="icon-sm"
              variant="ghost"
              disabled={actionsDisabled}
              aria-label={intl.formatMessage({ id: "roundtable.header.more" })}
            >
              <MoreHorizontal className="size-4" />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end">
            <DropdownMenuItem disabled={actionsDisabled} onSelect={onRename}>
              {intl.formatMessage({ id: "roundtable.rename.title" })}
            </DropdownMenuItem>
            <DropdownMenuItem disabled={actionsDisabled} onSelect={onReassign}>
              {intl.formatMessage({ id: "roundtable.reassign.title" })}
            </DropdownMenuItem>
            <DropdownMenuSeparator />
            <DropdownMenuItem
              disabled={actionsDisabled}
              className="text-danger focus:text-danger"
              onSelect={onEnd}
            >
              {intl.formatMessage({ id: "roundtable.end.title" })}
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
    </div>
  );
}
