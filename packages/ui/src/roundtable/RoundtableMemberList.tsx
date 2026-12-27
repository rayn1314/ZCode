import { MoreHorizontal } from "lucide-react";
import { Button } from "@/components/ui/button.js";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu.js";
import { cn } from "@/components/lib/utils.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import type {
  CoordinationDelegationPublic,
  CoordinationMemberPublic,
  CoordinationPendingInteraction,
} from "./contract.js";
import {
  getMemberPendingCount,
  getMemberShortLabel,
  resolveRoundtableMemberActions,
  resolveRoundtableMemberBadgeIds,
  resolveRoundtableMemberStatusId,
} from "./pure.js";

export type RoundtableMemberAction = "takeover" | "release" | "stop";

export interface RoundtableMemberActionPending {
  sessionId: string;
  action: RoundtableMemberAction;
}

/** 徽标配色：接管中/已停用用警示色，你在负责用主色，准备中用弱化色。 */
function memberBadgeToneClass(badgeId: string): string {
  switch (badgeId) {
    case "roundtable.member.badge.takingOver":
    case "roundtable.member.badge.disabled":
      return "bg-warning/15 text-warning";
    case "roundtable.member.badge.human":
      return "bg-primary/10 text-primary";
    default:
      return "bg-surface text-foreground-subtle";
  }
}

export function RoundtableMemberList({
  members,
  pendingInteractions,
  delegations,
  sessionTitleById,
  canManage,
  canControlDelegation,
  memberActionPending,
  onPreview,
  onOpenSession,
  onAdd,
  onRemove,
  onTakeover,
  onRelease,
  onStop,
}: {
  members: readonly CoordinationMemberPublic[];
  pendingInteractions: readonly CoordinationPendingInteraction[];
  delegations: readonly CoordinationDelegationPublic[];
  sessionTitleById: ReadonlyMap<string, string>;
  canManage: boolean;
  /** B 阶段委派控制入口（能力握手 + 活跃桌 + 非 advisory + 未断线）。 */
  canControlDelegation: boolean;
  memberActionPending: RoundtableMemberActionPending | null;
  onPreview: (sessionId: string) => void;
  onOpenSession: (sessionId: string) => void;
  onAdd: () => void;
  onRemove: (member: CoordinationMemberPublic) => void;
  onTakeover: (member: CoordinationMemberPublic) => void;
  onRelease: (member: CoordinationMemberPublic) => void;
  onStop: (member: CoordinationMemberPublic) => void;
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

  const anyActionPending = memberActionPending !== null;

  return (
    <ul className="flex flex-col gap-1">
      {members.map((member) => {
        const name = sessionTitleById.get(member.sessionId) ?? member.sessionId.slice(0, 8);
        const shortLabel = getMemberShortLabel(member);
        const pending = getMemberPendingCount(member, pendingInteractions);
        const hasPending = pending.permissionCount + pending.userInputCount > 0;
        const statusText = intl.formatMessage({ id: resolveRoundtableMemberStatusId(member) });
        const badgeIds = resolveRoundtableMemberBadgeIds(member);
        const memberDelegations = delegations.filter(
          (delegation) => delegation.sessionId === member.sessionId,
        );
        const actions = resolveRoundtableMemberActions({
          member,
          delegations: memberDelegations,
          canControlDelegation,
        });
        const pendingAction =
          memberActionPending?.sessionId === member.sessionId ? memberActionPending.action : null;
        const hasControlMenu =
          actions.takingOver ||
          actions.canRelease ||
          actions.canTakeover ||
          actions.canStop ||
          actions.openSession;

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
              <span className="flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-1 text-ui-sm text-foreground-subtle">
                {badgeIds.map((badgeId) => (
                  <span
                    key={badgeId}
                    className={cn(
                      "rounded px-1.5 py-0.5 text-ui-xs",
                      memberBadgeToneClass(badgeId),
                    )}
                  >
                    {intl.formatMessage({ id: badgeId })}
                  </span>
                ))}
                {actions.stopPending ? (
                  <span className="rounded bg-warning/15 px-1.5 py-0.5 text-ui-xs text-warning">
                    {intl.formatMessage({ id: "roundtable.delegation.status.stopping" })}
                  </span>
                ) : null}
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
                {member.state === "reserved" ? null : (
                  <span className="min-w-0 truncate">{statusText}</span>
                )}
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
                {canControlDelegation && hasControlMenu ? (
                  <>
                    {actions.takingOver ? (
                      <DropdownMenuItem disabled>
                        {intl.formatMessage({ id: "roundtable.member.action.takingOver" })}
                      </DropdownMenuItem>
                    ) : actions.canRelease ? (
                      <DropdownMenuItem
                        disabled={anyActionPending}
                        onSelect={() => onRelease(member)}
                      >
                        {pendingAction === "release"
                          ? intl.formatMessage({ id: "roundtable.member.action.releasing" })
                          : intl.formatMessage({ id: "roundtable.member.action.release" })}
                      </DropdownMenuItem>
                    ) : actions.canTakeover ? (
                      <DropdownMenuItem
                        disabled={anyActionPending}
                        onSelect={() => onTakeover(member)}
                      >
                        {pendingAction === "takeover"
                          ? intl.formatMessage({ id: "roundtable.member.action.takingOver" })
                          : intl.formatMessage({ id: "roundtable.member.action.takeover" })}
                      </DropdownMenuItem>
                    ) : null}
                    {actions.canStop ? (
                      <DropdownMenuItem
                        disabled={anyActionPending || actions.stopPending}
                        onSelect={() => onStop(member)}
                      >
                        {actions.stopPending
                          ? intl.formatMessage({ id: "roundtable.member.action.stopped" })
                          : pendingAction === "stop"
                            ? intl.formatMessage({ id: "roundtable.member.action.stopping" })
                            : intl.formatMessage({ id: "roundtable.member.action.stop" })}
                      </DropdownMenuItem>
                    ) : null}
                    {actions.openSession ? (
                      <DropdownMenuItem onSelect={() => onOpenSession(member.sessionId)}>
                        {intl.formatMessage({ id: "roundtable.member.action.openSession" })}
                      </DropdownMenuItem>
                    ) : null}
                    <DropdownMenuSeparator />
                  </>
                ) : null}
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
