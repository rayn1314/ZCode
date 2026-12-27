import { MoreHorizontal } from "lucide-react";
import { Button } from "@/components/ui/button.js";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import type { CoordinationMemberPublic, CoordinationPendingInteraction } from "./contract.js";
import {
  getMemberPendingCount,
  getMemberShortLabel,
  resolveRoundtableMemberStatusId,
} from "./pure.js";

export function RoundtableMemberList({
  members,
  pendingInteractions,
  sessionTitleById,
  canManage,
  onPreview,
  onAdd,
  onRemove,
}: {
  members: readonly CoordinationMemberPublic[];
  pendingInteractions: readonly CoordinationPendingInteraction[];
  sessionTitleById: ReadonlyMap<string, string>;
  canManage: boolean;
  onPreview: (sessionId: string) => void;
  onAdd: () => void;
  onRemove: (member: CoordinationMemberPublic) => void;
}) {
  const { intl } = useZCodeIntl();

  if (members.length === 0) {
    return (
      <div className="flex flex-col items-start gap-2 rounded-lg border border-dashed border-border px-3 py-3">
        <p className="text-ui-sm text-foreground">
          {intl.formatMessage({ id: "roundtable.member.empty" })}
        </p>
        <Button type="button" size="sm" variant="outline" disabled={!canManage} onClick={onAdd}>
          {intl.formatMessage({ id: "roundtable.member.add" })}
        </Button>
        <p className="text-ui-sm text-foreground-subtle">
          {intl.formatMessage({ id: "roundtable.member.emptyGoalHint" })}
        </p>
      </div>
    );
  }

  return (
    <ul className="flex flex-col gap-1">
      {members.map((member) => {
        const name = sessionTitleById.get(member.sessionId) ?? member.sessionId.slice(0, 8);
        const shortLabel = getMemberShortLabel(member);
        const pending = getMemberPendingCount(member, pendingInteractions);
        const hasPending = pending.permissionCount + pending.userInputCount > 0;
        const statusText = intl.formatMessage({ id: resolveRoundtableMemberStatusId(member) });
        return (
          <li
            key={member.sessionId}
            className="flex items-center gap-1 rounded-lg border border-border bg-background pr-1"
          >
            <button
              type="button"
              onClick={() => onPreview(member.sessionId)}
              className="flex min-w-0 flex-1 flex-col gap-0.5 px-2.5 py-2 text-left transition-colors hover:bg-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-input-border-focused"
            >
              <span className="flex min-w-0 items-center gap-1.5">
                <span
                  className="min-w-0 flex-1 truncate text-ui-base font-medium text-foreground"
                  title={name}
                >
                  {name}
                </span>
                {shortLabel ? (
                  <span
                    className="max-w-28 shrink-0 truncate rounded bg-surface px-1.5 py-0.5 text-ui-xs text-foreground-subtle"
                    title={shortLabel}
                  >
                    {shortLabel}
                  </span>
                ) : null}
              </span>
              <span className="flex min-w-0 flex-wrap items-center gap-x-1.5 text-ui-sm text-foreground-subtle">
                {hasPending ? (
                  <>
                    {pending.permissionCount > 0 ? (
                      <span className="rounded bg-warning/15 px-1.5 py-0.5 text-ui-xs text-warning">
                        {intl.formatMessage(
                          { id: "roundtable.member.pendingPermission" },
                          { count: pending.permissionCount },
                        )}
                      </span>
                    ) : null}
                    {pending.userInputCount > 0 ? (
                      <span className="rounded bg-warning/15 px-1.5 py-0.5 text-ui-xs text-warning">
                        {intl.formatMessage(
                          { id: "roundtable.member.pendingUserInput" },
                          { count: pending.userInputCount },
                        )}
                      </span>
                    ) : null}
                  </>
                ) : null}
                <span className="min-w-0 truncate">{statusText}</span>
              </span>
            </button>
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button
                  type="button"
                  size="icon-sm"
                  variant="ghost"
                  aria-label={intl.formatMessage({ id: "roundtable.member.menuAria" }, { name })}
                >
                  <MoreHorizontal className="size-4" />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end">
                <DropdownMenuItem disabled={!canManage} onSelect={() => onRemove(member)}>
                  {intl.formatMessage({ id: "roundtable.member.remove" })}
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          </li>
        );
      })}
    </ul>
  );
}
