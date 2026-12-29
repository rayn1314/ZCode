import { useMemo, useState } from "react";
import { Plus, X } from "lucide-react";
import { Button } from "@/components/ui/button.js";
import { useOptionalPlatform } from "@/hooks/usePlatform.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import { useZCodeStoreWithDefault } from "@/store/StoreProvider.js";
import type {
  CoordinationGroupPublic,
  CoordinationMemberPublic,
  CoordinationRoundtableSnapshot,
  CoordinationWorktreeFile,
  RoundtableCapabilityView,
  RoundtableServiceAccessor,
  RoundtableSessionOption,
} from "./contract.js";
import { buildPendingItems, buildRoundtableProgress, sortRoundtableMembers } from "./pure.js";
import { resolveRoundtableExecutionView } from "./executionPure.js";
import {
  resolveRoundtableIntegrationView,
  shouldShowRoundtableIntegrationSection,
} from "./integrationPure.js";
import { resolveRoundtableErrorDetail } from "./errorIds.js";
import { requestRoundtableRefresh } from "./useRoundtableProjectSync.js";
import { useRoundtableGroupFileChanges } from "./useGroupFileChanges.js";
import { RoundtablePendingList } from "./RoundtablePendingList.js";
import {
  RoundtableMemberList,
  type RoundtableMemberActionPending,
} from "./RoundtableMemberList.js";
import { RoundtableFileChanges } from "./RoundtableFileChanges.js";
import { RoundtableFileDiffDialog } from "./RoundtableFileDiffDialog.js";
import { RoundtableExecutionPanel } from "./RoundtableExecutionPanel.js";
import { RoundtableIntegrationPanel } from "./RoundtableIntegrationPanel.js";
import { RoundtableWorkOrders } from "./RoundtableWorkOrders.js";
import { AddMembersDialog } from "./AddMembersDialog.js";
import { RoundtableRemoveMemberDialog } from "./RoundtableDialogs.js";

export function RoundtableDetailsPane({
  workspaceKey,
  workspacePath,
  workspaceIdentity,
  services,
  group,
  snapshot,
  snapshotError,
  tasks,
  capability,
  disconnected,
  canControlDelegation,
  memberActionPending,
  onOpenSession,
  onPreviewMember,
  onTakeoverMember,
  onReleaseMember,
  onStopMember,
  onCloseDetails,
}: {
  workspaceKey: string;
  workspacePath: string;
  workspaceIdentity?: string;
  services?: RoundtableServiceAccessor | null;
  group: CoordinationGroupPublic;
  snapshot?: CoordinationRoundtableSnapshot;
  snapshotError?: string;
  tasks: readonly RoundtableSessionOption[];
  capability: RoundtableCapabilityView;
  disconnected: boolean;
  /** B 阶段接管/交还/停止入口可用（能力握手 + 活跃桌 + 非 advisory + 未断线）。 */
  canControlDelegation: boolean;
  memberActionPending: RoundtableMemberActionPending | null;
  onOpenSession: (sessionId: string, interactionId?: string) => void;
  onPreviewMember: (sessionId: string) => void;
  onTakeoverMember: (member: CoordinationMemberPublic) => void;
  onReleaseMember: (member: CoordinationMemberPublic) => void;
  onStopMember: (member: CoordinationMemberPublic) => void;
  onCloseDetails?: () => void;
}) {
  const { intl } = useZCodeIntl();
  const platform = useOptionalPlatform();
  const notificationEnabled = useZCodeStoreWithDefault((state) => state.notificationEnabled, true);
  const [addDialogOpen, setAddDialogOpen] = useState(false);
  const [removeTarget, setRemoveTarget] = useState<CoordinationMemberPublic | null>(null);
  const [diffTarget, setDiffTarget] = useState<{
    worktreePath: string;
    file: CoordinationWorktreeFile;
  } | null>(null);

  const sessionTitleById = useMemo(
    () => new Map(tasks.map((task) => [task.taskId, task.title || task.taskId])),
    [tasks],
  );
  const pendingItems = useMemo(() => buildPendingItems(snapshot), [snapshot]);
  const members = useMemo(
    () => sortRoundtableMembers(snapshot?.members ?? [], snapshot?.pendingInteractions ?? []),
    [snapshot?.members, snapshot?.pendingInteractions],
  );
  const progress = useMemo(() => buildRoundtableProgress(snapshot), [snapshot]);
  // C 阶段：旧 Host 或 Host 未提供 execution 时返回 null，隐藏执行/验收区块，不伪造降级状态。
  const executionView = useMemo(
    () => resolveRoundtableExecutionView(snapshot?.execution),
    [snapshot?.execution],
  );
  const workOrders = snapshot?.workOrders ?? [];
  // 有工单证据就展示；没有工单时只在执行可用时展示空位提示，避免协调模式多出一块死区。
  const showWorkOrders = workOrders.length > 0 || Boolean(executionView?.available);
  const integrationView = useMemo(
    () => resolveRoundtableIntegrationView(snapshot?.integration),
    [snapshot?.integration],
  );
  const showIntegration = shouldShowRoundtableIntegrationSection({
    integration: snapshot?.integration,
    integrationAvailable: capability.integrationAvailable,
    groupMode: group.mode,
    groupStatus: group.status,
  });
  const delegations = snapshot?.delegations ?? [];
  const advisoryOnly = snapshot?.advisoryOnly ?? group.mode === "advisory";
  // advisory 组保持 A 阶段隐藏进度；delegated 组无委派时压成一行「暂无委派」。
  const showProgress = !advisoryOnly || delegations.length > 0;
  const nextSessionName = progress.next
    ? (sessionTitleById.get(progress.next.sessionId) ?? progress.next.sessionId.slice(0, 8))
    : null;
  const failureReason = progress.lastFailure
    ? (resolveRoundtableErrorDetail(intl, progress.lastFailure.errorText) ??
      intl.formatMessage({ id: "roundtable.progress.failureFallback" }))
    : null;
  const fileChanges = useRoundtableGroupFileChanges({
    services,
    groupId: group.groupId,
  });
  const canManage = capability.canMutate && !disconnected && group.status === "active";
  const initialLoading = !snapshot && !snapshotError;

  const handleCloseRequest = async (requestId: string) => {
    const service = services?.sessionCoordinationService;
    if (!service) throw new Error("service unavailable");
    try {
      await service.closeHumanRequest({ requestId });
    } finally {
      // 无论成功还是过期/失效都重新拉快照，避免本地保留已失效项；不代答下一项。
      requestRoundtableRefresh(workspaceKey);
    }
  };

  return (
    <div className="flex h-full min-h-0 min-w-0 flex-col bg-background">
      <div className="flex h-10 shrink-0 items-center gap-2 border-b border-border px-3">
        <span className="min-w-0 flex-1 truncate text-ui-sm font-medium text-foreground">
          {intl.formatMessage({ id: "roundtable.details.title" })}
        </span>
        {onCloseDetails ? (
          <Button
            type="button"
            size="icon-sm"
            variant="ghost"
            aria-label={intl.formatMessage({ id: "roundtable.details.close" })}
            onClick={onCloseDetails}
          >
            <X className="size-4" />
          </Button>
        ) : null}
      </div>

      <div className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto px-3 py-3">
        {snapshotError ? (
          <div className="flex items-center justify-between gap-2 rounded-lg border border-border px-2.5 py-1.5">
            <span className="text-ui-sm text-danger">
              {intl.formatMessage({ id: "roundtable.details.loadError" })}
            </span>
            <Button
              type="button"
              size="sm"
              variant="outline"
              onClick={() => requestRoundtableRefresh(workspaceKey)}
            >
              {intl.formatMessage({ id: "roundtable.action.retry" })}
            </Button>
          </div>
        ) : null}

        {initialLoading ? (
          <div className="flex flex-col gap-3" aria-hidden="true">
            {[0, 1, 2].map((section) => (
              <div key={section} className="flex flex-col gap-2">
                <div className="h-4 w-24 animate-pulse rounded bg-surface" />
                <div className="h-12 animate-pulse rounded-lg bg-surface" />
                <div className="h-12 animate-pulse rounded-lg bg-surface" />
              </div>
            ))}
          </div>
        ) : (
          <>
            <section className="flex flex-col gap-2">
              <div className="flex items-center justify-between gap-2">
                <h3 className="text-ui-sm font-medium text-foreground">
                  {intl.formatMessage({ id: "roundtable.pending.heading" })}
                </h3>
                {pendingItems.length > 0 ? (
                  <span className="rounded-full bg-primary px-1.5 py-0.5 text-ui-xs font-medium text-primary-foreground">
                    {pendingItems.length}
                  </span>
                ) : null}
              </div>
              {pendingItems.length > 0 && (!notificationEnabled || !platform || disconnected) ? (
                <p className="rounded-md bg-surface px-2 py-1 text-ui-xs text-foreground-subtle">
                  {intl.formatMessage({ id: "roundtable.pending.inAppOnly" })}
                </p>
              ) : null}
              <RoundtablePendingList
                items={pendingItems}
                sessionTitleById={sessionTitleById}
                canCloseRequest={canManage}
                onOpenSession={onOpenSession}
                onCloseRequest={handleCloseRequest}
              />
            </section>

            {showProgress ? (
              <section className="flex flex-col gap-2" data-roundtable-progress>
                <h3 className="text-ui-sm font-medium text-foreground">
                  {intl.formatMessage({ id: "roundtable.progress.heading" })}
                </h3>
                {progress.hasDelegations ? (
                  <div className="flex flex-col gap-1.5">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="rounded bg-surface px-1.5 py-0.5 text-ui-sm font-medium text-foreground">
                        {intl.formatMessage(
                          { id: "roundtable.progress.delivered" },
                          { delivered: progress.delivered, total: progress.total },
                        )}
                      </span>
                      {progress.running > 0 ? (
                        <span className="rounded bg-primary/10 px-1.5 py-0.5 text-ui-xs text-primary">
                          {intl.formatMessage(
                            { id: "roundtable.progress.running" },
                            { count: progress.running },
                          )}
                        </span>
                      ) : null}
                      {progress.pending > 0 ? (
                        <span className="rounded bg-surface px-1.5 py-0.5 text-ui-xs text-foreground-subtle">
                          {intl.formatMessage(
                            { id: "roundtable.progress.pending" },
                            { count: progress.pending },
                          )}
                        </span>
                      ) : null}
                      {progress.blocked > 0 ? (
                        <span className="rounded bg-warning/15 px-1.5 py-0.5 text-ui-xs text-warning">
                          {intl.formatMessage(
                            { id: "roundtable.progress.blocked" },
                            { count: progress.blocked },
                          )}
                        </span>
                      ) : null}
                    </div>
                    {progress.next && nextSessionName ? (
                      <p className="flex min-w-0 flex-wrap items-center gap-x-1.5 text-ui-sm text-foreground-subtle">
                        <span className="text-foreground">
                          {intl.formatMessage({ id: "roundtable.progress.next" })}
                        </span>
                        <span className="min-w-0 truncate" title={nextSessionName}>
                          {nextSessionName}
                        </span>
                        <span>· {intl.formatMessage({ id: progress.next.kindId })}</span>
                        <span>· {intl.formatMessage({ id: progress.next.statusId })}</span>
                      </p>
                    ) : null}
                    {progress.lastFailure && failureReason ? (
                      <p className="flex min-w-0 flex-wrap items-center gap-x-1.5 text-ui-sm text-danger">
                        <span>{intl.formatMessage({ id: "roundtable.progress.lastFailure" })}</span>
                        <span className="min-w-0 break-words">· {failureReason}</span>
                      </p>
                    ) : null}
                  </div>
                ) : (
                  <p className="text-ui-sm text-foreground-subtle">
                    {intl.formatMessage({ id: "roundtable.progress.empty" })}
                  </p>
                )}
              </section>
            ) : null}

            <section className="flex flex-col gap-2">
              <div className="flex items-center justify-between gap-2">
                <h3 className="text-ui-sm font-medium text-foreground">
                  {intl.formatMessage({ id: "roundtable.member.heading" })}
                </h3>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  disabled={!canManage}
                  onClick={() => setAddDialogOpen(true)}
                >
                  <Plus className="size-3.5" aria-hidden="true" />
                  {intl.formatMessage({ id: "roundtable.member.add" })}
                </Button>
              </div>
              <RoundtableMemberList
                members={members}
                pendingInteractions={snapshot?.pendingInteractions ?? []}
                delegations={delegations}
                sessionTitleById={sessionTitleById}
                canManage={canManage}
                canControlDelegation={canControlDelegation}
                memberActionPending={memberActionPending}
                onPreview={onPreviewMember}
                onOpenSession={(sessionId) => onOpenSession(sessionId)}
                onAdd={() => setAddDialogOpen(true)}
                onRemove={(member) => setRemoveTarget(member)}
                onTakeover={onTakeoverMember}
                onRelease={onReleaseMember}
                onStop={onStopMember}
              />
            </section>

            {executionView ? (
              <section className="flex flex-col gap-2" data-roundtable-execution>
                <h3 className="text-ui-sm font-medium text-foreground">
                  {intl.formatMessage({ id: "roundtable.execution.heading" })}
                </h3>
                <RoundtableExecutionPanel
                  workspaceKey={workspaceKey}
                  services={services}
                  group={group}
                  view={executionView}
                  canManage={canManage}
                />
              </section>
            ) : null}

            {showWorkOrders ? (
              <section className="flex flex-col gap-2" data-roundtable-work-orders>
                <h3 className="text-ui-sm font-medium text-foreground">
                  {intl.formatMessage({ id: "roundtable.workOrder.heading" })}
                </h3>
                <RoundtableWorkOrders workOrders={workOrders} />
              </section>
            ) : null}

            {showIntegration ? (
              <section className="flex flex-col gap-2" data-roundtable-integration>
                <h3 className="text-ui-sm font-medium text-foreground">
                  {intl.formatMessage({ id: "roundtable.integration.heading" })}
                </h3>
                <RoundtableIntegrationPanel
                  workspaceKey={workspaceKey}
                  services={services}
                  group={group}
                  view={integrationView}
                  sessionTitleById={sessionTitleById}
                  canManage={canManage}
                />
              </section>
            ) : null}

            <section className="flex flex-col gap-2">
              <h3 className="text-ui-sm font-medium text-foreground">
                {intl.formatMessage({ id: "roundtable.files.heading" })}
              </h3>
              <RoundtableFileChanges
                state={fileChanges}
                retry={fileChanges.retry}
                sessionTitleById={sessionTitleById}
                onOpenFile={(worktreePath, file) => setDiffTarget({ worktreePath, file })}
              />
            </section>
          </>
        )}
      </div>

      {addDialogOpen ? (
        <AddMembersDialog
          workspaceKey={workspaceKey}
          workspacePath={workspacePath}
          workspaceIdentity={workspaceIdentity}
          services={services}
          group={group}
          snapshot={snapshot}
          tasks={tasks}
          onClose={() => setAddDialogOpen(false)}
        />
      ) : null}

      {removeTarget ? (
        <RoundtableRemoveMemberDialog
          workspaceKey={workspaceKey}
          services={services}
          group={group}
          member={removeTarget}
          sessionName={
            sessionTitleById.get(removeTarget.sessionId) ?? removeTarget.sessionId.slice(0, 8)
          }
          onClose={() => setRemoveTarget(null)}
        />
      ) : null}

      {diffTarget ? (
        <RoundtableFileDiffDialog
          services={services}
          worktreePath={diffTarget.worktreePath}
          file={diffTarget.file}
          onClose={() => setDiffTarget(null)}
        />
      ) : null}
    </div>
  );
}
