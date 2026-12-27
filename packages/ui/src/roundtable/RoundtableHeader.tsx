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
import { resolveRoundtableHeaderControls, resolveRoundtableHeaderStatusView } from "./pure.js";

export function RoundtableHeader({
  group,
  snapshot,
  pendingCount,
  detailsOpen,
  capability,
  disconnected,
  leaderMissing,
  leaderNotReady,
  actionsDisabled,
  pausePending,
  isMobile,
  reserveWindowControls,
  windowsWindowControlsRightPaddingPx,
  onToggleDetails,
  onTogglePause,
  onRename,
  onReassign,
  onEnd,
}: {
  group: CoordinationGroupPublic;
  snapshot?: CoordinationRoundtableSnapshot;
  pendingCount: number;
  detailsOpen: boolean;
  capability: RoundtableCapabilityView;
  disconnected: boolean;
  leaderMissing: boolean;
  leaderNotReady: boolean;
  actionsDisabled: boolean;
  /** 暂停/恢复提交中的动作；null 表示空闲。 */
  pausePending: "pause" | "resume" | null;
  isMobile: boolean;
  reserveWindowControls?: boolean;
  windowsWindowControlsRightPaddingPx?: number;
  onToggleDetails: () => void;
  onTogglePause: () => void;
  onRename: () => void;
  onReassign: () => void;
  onEnd: () => void;
}) {
  const { intl } = useZCodeIntl();
  const status = resolveRoundtableHeaderStatusView({
    group,
    snapshot,
    capability,
    leaderMissing,
    leaderNotReady,
  });
  const controls = resolveRoundtableHeaderControls({
    capabilities: capability.capabilities,
    group,
    snapshot,
    disconnected,
  });
  // 能力未就绪（关闭/后台不可用/读取失败）时不展示失效的暂停/恢复按钮。
  const showPauseToggle = controls.canTogglePause && capability.canMutate;
  const statusLabel = intl.formatMessage(
    { id: status.labelId },
    status.count !== undefined ? { count: status.count } : undefined,
  );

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

  const pauseLabel =
    pausePending === "pause"
      ? intl.formatMessage({ id: "roundtable.action.pausing" })
      : pausePending === "resume"
        ? intl.formatMessage({ id: "roundtable.action.resuming" })
        : controls.paused
          ? intl.formatMessage({ id: "roundtable.action.resumeScheduling" })
          : intl.formatMessage({ id: "roundtable.action.pauseScheduling" });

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
          {statusLabel}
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
        {showPauseToggle ? (
          <Button
            type="button"
            size="sm"
            variant="default"
            disabled={pausePending !== null}
            aria-busy={pausePending !== null}
            onClick={onTogglePause}
          >
            {pauseLabel}
          </Button>
        ) : null}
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
