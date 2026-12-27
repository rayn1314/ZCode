import { useMemo, useState } from "react";
import { ChevronDown, ChevronRight, Plus, X } from "lucide-react";
import { Button } from "@/components/ui/button.js";
import { useOptionalServices } from "@/hooks/useServices.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import { cn } from "@/components/lib/utils.js";
import type { RoundtableSidebarSectionProps } from "./contract.js";
import {
  buildPendingItems,
  resolveRoundtableCapabilityView,
  resolveRoundtableWorkspaceKey,
  sortRoundtableGroups,
} from "./pure.js";
import {
  selectRoundtableGroup,
  stopRoundtableSelection,
  toggleRoundtableSidebarCollapsed,
  useRoundtableWorkspaceUi,
} from "./store.js";
import { CreateRoundtableDialog } from "./CreateRoundtableDialog.js";

export function RoundtableSidebarSection({
  workspacePath,
  workspaceIdentity,
  tasks,
  onSelectRoundtable,
  services: explicitServices,
}: RoundtableSidebarSectionProps) {
  const { intl } = useZCodeIntl();
  const contextServices = useOptionalServices();
  const services = explicitServices ?? contextServices;
  const workspaceKey = resolveRoundtableWorkspaceKey(workspacePath, workspaceIdentity);
  const ui = useRoundtableWorkspaceUi(workspaceKey);
  const [dialog, setDialog] = useState<{
    key: string;
    initialSessionIds: string[];
  } | null>(null);

  const capability = useMemo(
    () =>
      resolveRoundtableCapabilityView({
        state: ui.capabilityState,
        capabilities: ui.capabilities,
        disconnected: ui.disconnected,
      }),
    [ui.capabilities, ui.capabilityState, ui.disconnected],
  );
  const groups = useMemo(
    () =>
      sortRoundtableGroups(ui.groups, ui.snapshots, {
        workspaceKey,
        workspacePath,
        workspaceIdentity,
      }),
    [ui.groups, ui.snapshots, workspaceIdentity, workspaceKey, workspacePath],
  );
  const pendingCountByGroup = useMemo(() => {
    const counts = new Map<string, number>();
    for (const group of groups) {
      counts.set(group.groupId, buildPendingItems(ui.snapshots[group.groupId]).length);
    }
    return counts;
  }, [groups, ui.snapshots]);

  const collapsed = ui.sidebarCollapsed;
  const selectionActive = ui.selection.active;
  const selectedCount = ui.selection.selectedTaskIds.length;
  const statusReason = capability.reasonId ? intl.formatMessage({ id: capability.reasonId }) : null;

  const handleSelectGroup = (groupId: string) => {
    selectRoundtableGroup(workspaceKey, groupId);
    onSelectRoundtable?.(groupId);
  };

  const openCreateDialog = (initialSessionIds: string[] = []) => {
    setDialog({ key: `${Date.now()}-${Math.random()}`, initialSessionIds });
  };

  return (
    <section
      aria-label={intl.formatMessage({ id: "roundtable.sidebar.sectionLabel" })}
      className="flex flex-col gap-1 px-2 pt-2 pb-1"
      data-roundtable-sidebar-section
    >
      <div className="flex items-center gap-1">
        <button
          type="button"
          aria-expanded={!collapsed}
          onClick={() => toggleRoundtableSidebarCollapsed(workspaceKey)}
          className="flex min-w-0 flex-1 items-center gap-1 rounded-md px-1 py-1 text-left text-ui-sm font-medium text-foreground-subtle transition-colors hover:bg-hover hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-input-border-focused"
        >
          {collapsed ? (
            <ChevronRight className="size-3.5 shrink-0" aria-hidden="true" />
          ) : (
            <ChevronDown className="size-3.5 shrink-0" aria-hidden="true" />
          )}
          <span className="truncate">{intl.formatMessage({ id: "roundtable.sidebar.title" })}</span>
        </button>
        {selectionActive ? (
          <Button
            type="button"
            size="icon-sm"
            variant="ghost"
            aria-label={intl.formatMessage({ id: "roundtable.selection.cancel" })}
            title={intl.formatMessage({ id: "roundtable.selection.cancel" })}
            onClick={() => stopRoundtableSelection(workspaceKey)}
          >
            <X className="size-4" />
          </Button>
        ) : null}
        {capability.canCreate ? (
          <Button
            type="button"
            size="icon-sm"
            variant="ghost"
            aria-label={intl.formatMessage({ id: "roundtable.sidebar.new" })}
            title={intl.formatMessage({ id: "roundtable.sidebar.new" })}
            onClick={() => openCreateDialog()}
          >
            <Plus className="size-4" />
          </Button>
        ) : null}
      </div>

      {selectionActive ? (
        <div className="flex items-center gap-1.5 rounded-lg border border-border bg-surface px-2 py-1.5">
          <span className="min-w-0 flex-1 truncate text-ui-sm text-foreground-subtle">
            {intl.formatMessage(
              { id: "roundtable.selection.selectedCount" },
              { count: selectedCount },
            )}
          </span>
          <Button
            type="button"
            size="sm"
            disabled={selectedCount === 0 || !capability.canCreate}
            onClick={() => openCreateDialog(ui.selection.selectedTaskIds)}
          >
            {intl.formatMessage({ id: "roundtable.selection.add" })}
          </Button>
        </div>
      ) : null}

      {!collapsed ? (
        <div className="flex flex-col gap-0.5">
          {ui.loading && groups.length === 0 ? (
            <div className="flex flex-col gap-1 px-1 py-1" aria-hidden="true">
              <div className="h-7 animate-pulse rounded-md bg-surface" />
              <div className="h-7 animate-pulse rounded-md bg-surface" />
            </div>
          ) : groups.length === 0 ? (
            <p className="px-1 py-1 text-ui-sm text-foreground-subtle">
              {capability.canCreate
                ? intl.formatMessage({ id: "roundtable.sidebar.empty" })
                : statusReason}
            </p>
          ) : (
            <ul className="flex flex-col gap-0.5">
              {groups.map((group) => {
                const selected = ui.selectedGroupId === group.groupId;
                const pendingCount = pendingCountByGroup.get(group.groupId) ?? 0;
                const leaderNotReady =
                  group.status === "active" && group.leaderState === "not_ready";
                return (
                  <li key={group.groupId}>
                    <button
                      type="button"
                      aria-current={selected ? "true" : undefined}
                      onClick={() => handleSelectGroup(group.groupId)}
                      className={cn(
                        "flex w-full min-w-0 items-center gap-1.5 rounded-md px-2 py-1.5 text-left text-ui-base transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-input-border-focused",
                        selected ? "bg-selected text-foreground" : "text-foreground hover:bg-hover",
                      )}
                    >
                      <span className="min-w-0 flex-1 truncate" title={group.title}>
                        {group.title}
                      </span>
                      {group.status === "ended" ? (
                        <span className="shrink-0 text-ui-xs text-foreground-subtle">
                          {intl.formatMessage({ id: "roundtable.status.endedShort" })}
                        </span>
                      ) : leaderNotReady ? (
                        <span
                          className="shrink-0 rounded-full bg-warning/15 px-1.5 py-0.5 text-ui-xs text-warning"
                          title={intl.formatMessage({ id: "roundtable.status.leaderNotReady" })}
                        >
                          {intl.formatMessage({ id: "roundtable.status.leaderNotReadyShort" })}
                        </span>
                      ) : null}
                      {pendingCount > 0 ? (
                        <span
                          className="shrink-0 rounded-full bg-primary px-1.5 py-0.5 text-ui-xs font-medium text-primary-foreground"
                          aria-label={intl.formatMessage(
                            { id: "roundtable.pending.badgeAria" },
                            { count: pendingCount },
                          )}
                        >
                          {pendingCount}
                        </span>
                      ) : null}
                    </button>
                  </li>
                );
              })}
            </ul>
          )}
          {groups.length > 0 && !capability.canCreate && statusReason ? (
            <p className="px-1 pt-0.5 text-ui-xs text-foreground-subtle">{statusReason}</p>
          ) : null}
        </div>
      ) : null}

      {dialog ? (
        <CreateRoundtableDialog
          key={dialog.key}
          workspaceKey={workspaceKey}
          workspacePath={workspacePath}
          workspaceIdentity={workspaceIdentity}
          services={services}
          tasks={tasks}
          groups={ui.groups}
          initialSessionIds={dialog.initialSessionIds}
          onClose={() => setDialog(null)}
          onOpenGroup={(groupId) => handleSelectGroup(groupId)}
        />
      ) : null}
    </section>
  );
}
