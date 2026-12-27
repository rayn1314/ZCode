import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Button } from "@/components/ui/button.js";
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog.js";
import { ResizableHandle, ResizablePanel, ResizablePanelGroup } from "@/components/ui/resizable.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import { SessionPane } from "@/v4/SessionPane.js";
import { V4PaneConversationProvider } from "@/v4/V4ConversationContext.js";
import {
  getRoundtableDelegationControlService,
  type CoordinationMemberPublic,
  type RoundtableWorkspaceProps,
} from "./contract.js";
import {
  buildPendingItems,
  formatRoundtableErrorCode,
  isRoundtableDelegationControlAvailable,
  resolveRoundtableCapabilityView,
} from "./pure.js";
import { formatRoundtableOperationError, resolveRoundtableOperationErrorId } from "./errorIds.js";
import {
  createRoundtableOperationId,
  RoundtableOperationError,
  runRoundtableOperation,
} from "./operations.js";
import { requestRoundtableRefresh } from "./useRoundtableProjectSync.js";
import { useRoundtableSessionOptions } from "./useRoundtableSessionOptions.js";
import { useMediaQuery } from "./useMediaQuery.js";
import {
  clearRoundtableRejectedMembers,
  setRoundtableDetailsOpen,
  setRoundtableDirectReplySession,
  setRoundtablePreviewSession,
  useRoundtableWorkspaceUi,
} from "./store.js";
import { RoundtableHeader } from "./RoundtableHeader.js";
import { RoundtableDetailsPane } from "./RoundtableDetailsPane.js";
import { RoundtableMemberPane } from "./RoundtableMemberPane.js";
import type {
  RoundtableMemberAction,
  RoundtableMemberActionPending,
} from "./RoundtableMemberList.js";
import { RejectedMembersList } from "./RejectedMembersList.js";
import {
  RoundtableEndDialog,
  RoundtableReassignLeaderDialog,
  RoundtableRenameDialog,
} from "./RoundtableDialogs.js";

const ROUNDTABLE_PANELS_WITH_DETAILS = ["roundtable-conversation", "roundtable-details"];
const ROUNDTABLE_PANELS_CONVERSATION_ONLY = ["roundtable-conversation"];

type WorkspaceDialog = "rename" | "reassign" | "end" | null;

export function RoundtableWorkspace({
  workspaceKey,
  workspacePath,
  workspaceIdentity,
  remoteSessionId,
  services,
  isDesktop,
  reserveWindowControls,
  windowsWindowControlsRightPaddingPx,
  onOpenSession,
  onExitRoundtable,
}: RoundtableWorkspaceProps) {
  const { intl } = useZCodeIntl();
  const ui = useRoundtableWorkspaceUi(workspaceKey);
  const isMobile = useMediaQuery("(max-width: 767px)");
  const isNarrow = useMediaQuery("(max-width: 1023px)");
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [dialog, setDialog] = useState<WorkspaceDialog>(null);
  const [rejectedExpanded, setRejectedExpanded] = useState(false);
  const [leaderActionPending, setLeaderActionPending] = useState(false);
  const [leaderActionErrorId, setLeaderActionErrorId] = useState<string | null>(null);
  const [groupControlPending, setGroupControlPending] = useState<"pause" | "resume" | null>(null);
  const [memberActionPending, setMemberActionPending] =
    useState<RoundtableMemberActionPending | null>(null);
  const [mutationError, setMutationError] = useState<string | null>(null);
  // 未确认结果的操作按同一 operationId 重试，避免超时/断线造成重复暂停或重复接管。
  const groupControlOperationRef = useRef<{
    action: "pause" | "resume";
    operationId: string;
  } | null>(null);
  const memberOperationRef = useRef<{ key: string; operationId: string } | null>(null);

  const selectedGroupId = ui.selectedGroupId;
  useEffect(() => {
    setDrawerOpen(false);
    setDialog(null);
    setRejectedExpanded(false);
    setLeaderActionErrorId(null);
    setGroupControlPending(null);
    setMemberActionPending(null);
    setMutationError(null);
    groupControlOperationRef.current = null;
    memberOperationRef.current = null;
  }, [selectedGroupId]);

  const capability = useMemo(
    () =>
      resolveRoundtableCapabilityView({
        state: ui.capabilityState,
        capabilities: ui.capabilities,
        disconnected: ui.disconnected,
      }),
    [ui.capabilities, ui.capabilityState, ui.disconnected],
  );
  const taskOptions = useRoundtableSessionOptions({
    services,
    workspaceKey,
    workspacePath,
    workspaceIdentity,
  });
  const sessionTitleById = useMemo(
    () => new Map(taskOptions.map((task) => [task.taskId, task.title || task.taskId])),
    [taskOptions],
  );

  const group = selectedGroupId
    ? ui.groups.find((item) => item.groupId === selectedGroupId)
    : undefined;
  const snapshot = selectedGroupId ? ui.snapshots[selectedGroupId] : undefined;
  const snapshotError = selectedGroupId ? ui.snapshotErrors[selectedGroupId] : undefined;
  const pendingCount = useMemo(() => buildPendingItems(snapshot).length, [snapshot]);
  const previewSessionId = ui.previewSessionId;
  const directReplySessionId = ui.directReplySessionId;

  const handleOpenSession = useCallback(
    (sessionId: string, interactionId?: string) => {
      onOpenSession({
        workspacePath,
        workspaceIdentity,
        remoteSessionId,
        sessionId,
        ...(interactionId ? { interactionId } : {}),
      });
    },
    [onOpenSession, remoteSessionId, workspaceIdentity, workspacePath],
  );

  if (!selectedGroupId) return null;

  if (!group) {
    return (
      <div className="flex h-full min-h-0 min-w-0 flex-1 flex-col items-center justify-center gap-3 bg-background p-6 text-center">
        {ui.loading ? (
          <div className="flex w-full max-w-sm flex-col gap-2" aria-hidden="true">
            <div className="h-5 w-40 animate-pulse rounded bg-surface" />
            <div className="h-24 animate-pulse rounded-lg bg-surface" />
          </div>
        ) : (
          <>
            <p className="text-ui-base text-foreground">
              {intl.formatMessage({ id: "roundtable.state.groupMissing" })}
            </p>
            <Button type="button" variant="outline" onClick={onExitRoundtable}>
              {intl.formatMessage({ id: "roundtable.action.backToConversation" })}
            </Button>
          </>
        )}
      </div>
    );
  }

  const effectiveGroup = snapshot?.group ?? group;
  const leaderSessionId = snapshot?.leader.sessionId ?? effectiveGroup.leaderSessionId ?? null;
  const leaderMissing = snapshot
    ? Boolean(snapshot.leader.missing || !snapshot.leader.sessionId)
    : !ui.loading && !effectiveGroup.leaderSessionId;
  const leaderNotReady =
    !leaderMissing &&
    (snapshot ? snapshot.leader.state !== "ready" : effectiveGroup.leaderState !== "ready");
  const ended = effectiveGroup.status === "ended";
  const canManage = capability.canMutate && !ended;
  const actionsDisabled = ended || !capability.canMutate;
  // B 阶段接管/交还/停止入口：能力握手 + 活跃桌 + 非 advisory + 未断线。
  const canControlDelegation =
    capability.canMutate &&
    isRoundtableDelegationControlAvailable({
      capabilities: capability.capabilities,
      group: effectiveGroup,
      snapshot,
      disconnected: ui.disconnected,
    });
  const leaderReadOnly = ended || !capability.canCreate;
  const overlayDetails = isNarrow || isMobile;
  const detailsVisible = overlayDetails ? drawerOpen : ui.detailsOpen;
  const capabilityBlocked =
    capability.state === "disabled" ||
    capability.state === "unavailable" ||
    capability.state === "unsupported" ||
    capability.state === "error";
  const rejectedMembers = ui.rejectedMembersByGroup[effectiveGroup.groupId] ?? [];

  const handleToggleDetails = () => {
    if (overlayDetails) {
      setDrawerOpen((open) => !open);
    } else {
      setRoundtableDetailsOpen(workspaceKey, !ui.detailsOpen);
    }
  };

  const handlePreviewMember = (sessionId: string) => {
    setRoundtablePreviewSession(workspaceKey, sessionId);
    if (isMobile) {
      setRoundtableDirectReplySession(workspaceKey, null);
      setDrawerOpen(false);
    }
  };

  const handleStartDirectReply = (sessionId: string) => {
    setRoundtablePreviewSession(workspaceKey, null);
    setRoundtableDirectReplySession(workspaceKey, sessionId);
    setDrawerOpen(false);
  };

  const handleBackToLeader = () => {
    setRoundtableDirectReplySession(workspaceKey, null);
  };

  const handleBackToDetails = () => {
    setRoundtablePreviewSession(workspaceKey, null);
    if (overlayDetails) setDrawerOpen(true);
  };

  const handleRetryLeaderInit = async () => {
    if (leaderActionPending) return;
    const service = services?.sessionCoordinationService;
    if (!service) {
      setLeaderActionErrorId("roundtable.capability.unsupported");
      return;
    }
    setLeaderActionPending(true);
    setLeaderActionErrorId(null);
    try {
      await service.retryLeaderInit({ groupId: effectiveGroup.groupId });
      requestRoundtableRefresh(workspaceKey);
    } catch (error) {
      setLeaderActionErrorId(resolveRoundtableOperationErrorId(formatRoundtableErrorCode(error)));
    } finally {
      setLeaderActionPending(false);
    }
  };

  const getSessionName = (sessionId: string) =>
    sessionTitleById.get(sessionId) ?? sessionId.slice(0, 8);

  const reportOperationError = (error: unknown) => {
    const base = formatRoundtableOperationError(intl, error);
    setMutationError(
      error instanceof RoundtableOperationError && error.unresolved
        ? `${base} · ${intl.formatMessage({ id: "roundtable.operation.unresolvedHint" })}`
        : base,
    );
  };

  const handleToggleGroupPaused = async () => {
    if (groupControlPending) return;
    const service = getRoundtableDelegationControlService(services);
    if (!service) {
      setMutationError(intl.formatMessage({ id: "roundtable.capability.unsupported" }));
      return;
    }
    const action: "pause" | "resume" = effectiveGroup.paused ? "resume" : "pause";
    const operationId =
      groupControlOperationRef.current?.action === action
        ? groupControlOperationRef.current.operationId
        : createRoundtableOperationId();
    groupControlOperationRef.current = { action, operationId };
    setGroupControlPending(action);
    setMutationError(null);
    try {
      await runRoundtableOperation({
        operationId,
        execute: (id) =>
          action === "pause"
            ? service.pauseGroup({ groupId: effectiveGroup.groupId, operationId: id })
            : service.resumeGroup({ groupId: effectiveGroup.groupId, operationId: id }),
        getOperation: (id) => service.getOperation({ operationId: id }),
      });
      groupControlOperationRef.current = null;
      requestRoundtableRefresh(workspaceKey);
    } catch (error) {
      if (error instanceof RoundtableOperationError && !error.unresolved) {
        groupControlOperationRef.current = null;
      }
      reportOperationError(error);
    } finally {
      setGroupControlPending(null);
    }
  };

  const handleMemberAction = async (
    member: CoordinationMemberPublic,
    action: RoundtableMemberAction,
  ) => {
    if (memberActionPending) return;
    const service = getRoundtableDelegationControlService(services);
    if (!service) {
      setMutationError(intl.formatMessage({ id: "roundtable.capability.unsupported" }));
      return;
    }
    const key = `${action}:${member.sessionId}`;
    const operationId =
      memberOperationRef.current?.key === key
        ? memberOperationRef.current.operationId
        : createRoundtableOperationId();
    memberOperationRef.current = { key, operationId };
    setMemberActionPending({ sessionId: member.sessionId, action });
    setMutationError(null);
    try {
      await runRoundtableOperation<unknown>({
        operationId,
        execute: (id) => {
          if (action === "takeover") {
            return service.takeoverMember({
              groupId: effectiveGroup.groupId,
              sessionId: member.sessionId,
              operationId: id,
            });
          }
          if (action === "release") {
            return service.releaseMember({
              groupId: effectiveGroup.groupId,
              sessionId: member.sessionId,
              operationId: id,
            });
          }
          return service.stopGroupWork({
            groupId: effectiveGroup.groupId,
            sessionId: member.sessionId,
            operationId: id,
          });
        },
        getOperation: (id) => service.getOperation({ operationId: id }),
      });
      memberOperationRef.current = null;
      requestRoundtableRefresh(workspaceKey);
    } catch (error) {
      if (error instanceof RoundtableOperationError && !error.unresolved) {
        memberOperationRef.current = null;
      }
      reportOperationError(error);
    } finally {
      setMemberActionPending(null);
    }
  };

  const detailsContent = (() => {
    if (previewSessionId && !isMobile) {
      return (
        <RoundtableMemberPane
          mode="preview"
          sessionId={previewSessionId}
          sessionName={getSessionName(previewSessionId)}
          workspacePath={workspacePath}
          workspaceIdentity={workspaceIdentity}
          remoteSessionId={remoteSessionId}
          compact={isMobile}
          onBack={handleBackToDetails}
          onDirectReply={() => handleStartDirectReply(previewSessionId)}
        />
      );
    }
    return (
      <RoundtableDetailsPane
        // 切换圆桌时重建详情面板，清掉门禁批准进行态/错误与弹窗目标，避免旧桌状态串到新桌。
        key={effectiveGroup.groupId}
        workspaceKey={workspaceKey}
        workspacePath={workspacePath}
        workspaceIdentity={workspaceIdentity}
        services={services}
        group={effectiveGroup}
        snapshot={snapshot}
        snapshotError={snapshotError}
        tasks={taskOptions}
        capability={capability}
        disconnected={ui.disconnected}
        canControlDelegation={canControlDelegation}
        memberActionPending={memberActionPending}
        onOpenSession={handleOpenSession}
        onPreviewMember={handlePreviewMember}
        onTakeoverMember={(member) => void handleMemberAction(member, "takeover")}
        onReleaseMember={(member) => void handleMemberAction(member, "release")}
        onStopMember={(member) => void handleMemberAction(member, "stop")}
        onCloseDetails={
          overlayDetails
            ? () => setDrawerOpen(false)
            : () => setRoundtableDetailsOpen(workspaceKey, false)
        }
      />
    );
  })();

  const leaderConversation = leaderSessionId ? (
    <V4PaneConversationProvider
      scope={{
        workspacePath,
        ...(workspaceIdentity ? { workspaceIdentity } : {}),
        ...(remoteSessionId ? { remoteSessionId } : {}),
      }}
      sessionId={leaderSessionId}
      unavailableFallback={
        <div className="flex h-full items-center justify-center p-4 text-ui-sm text-foreground-subtle">
          {intl.formatMessage({ id: "roundtable.preview.connecting" })}
        </div>
      }
    >
      <SessionPane
        paneId={`roundtable-leader-${effectiveGroup.groupId}`}
        sessionId={leaderSessionId}
        shape={leaderReadOnly ? "observe" : "interactive"}
        workspacePath={workspacePath}
        workspaceIdentity={workspaceIdentity}
        remoteSessionId={remoteSessionId}
        isDesktop={isDesktop}
        compactForRemoteControl={isMobile}
        focused={!directReplySessionId && !(isMobile && previewSessionId)}
        telemetryVisible
        composerNotice={
          leaderReadOnly
            ? undefined
            : intl.formatMessage({ id: "roundtable.composer.sendToLeader" })
        }
      />
    </V4PaneConversationProvider>
  ) : (
    <div className="flex h-full flex-col items-center justify-center gap-3 p-6 text-center">
      <p className="text-ui-base text-foreground">
        {ended
          ? intl.formatMessage({ id: "roundtable.status.ended" })
          : intl.formatMessage({ id: "roundtable.status.leaderMissing" })}
      </p>
      <div className="flex flex-wrap items-center justify-center gap-2">
        {!ended && canManage ? (
          <Button type="button" variant="outline" onClick={() => setDialog("reassign")}>
            {intl.formatMessage({ id: "roundtable.leader.reassign" })}
          </Button>
        ) : null}
        <Button type="button" variant="ghost" onClick={onExitRoundtable}>
          {intl.formatMessage({ id: "roundtable.action.backToConversation" })}
        </Button>
      </div>
    </div>
  );

  const centerContent = directReplySessionId ? (
    <RoundtableMemberPane
      mode="directReply"
      sessionId={directReplySessionId}
      sessionName={getSessionName(directReplySessionId)}
      workspacePath={workspacePath}
      workspaceIdentity={workspaceIdentity}
      remoteSessionId={remoteSessionId}
      compact={isMobile}
      onBack={handleBackToLeader}
    />
  ) : isMobile && previewSessionId ? (
    <RoundtableMemberPane
      mode="preview"
      sessionId={previewSessionId}
      sessionName={getSessionName(previewSessionId)}
      workspacePath={workspacePath}
      workspaceIdentity={workspaceIdentity}
      remoteSessionId={remoteSessionId}
      compact
      onBack={handleBackToDetails}
      onDirectReply={() => handleStartDirectReply(previewSessionId)}
    />
  ) : (
    leaderConversation
  );

  return (
    <div
      className="relative flex h-full min-h-0 min-w-0 flex-1 flex-col bg-background"
      data-roundtable-workspace
    >
      <RoundtableHeader
        group={effectiveGroup}
        snapshot={snapshot}
        pendingCount={pendingCount}
        detailsOpen={detailsVisible}
        capability={capability}
        disconnected={ui.disconnected}
        leaderMissing={leaderMissing}
        leaderNotReady={leaderNotReady}
        actionsDisabled={actionsDisabled}
        pausePending={groupControlPending}
        isMobile={isMobile}
        reserveWindowControls={reserveWindowControls}
        windowsWindowControlsRightPaddingPx={windowsWindowControlsRightPaddingPx}
        onToggleDetails={handleToggleDetails}
        onTogglePause={() => void handleToggleGroupPaused()}
        onRename={() => setDialog("rename")}
        onReassign={() => setDialog("reassign")}
        onEnd={() => setDialog("end")}
      />

      <div className="flex min-h-0 flex-1 flex-col">
        {mutationError ? (
          <div
            role="alert"
            className="flex shrink-0 items-center justify-between gap-2 border-b border-border bg-danger/10 px-3 py-1.5 text-ui-sm text-danger"
          >
            <span className="min-w-0 flex-1 break-words">{mutationError}</span>
            <Button
              type="button"
              size="icon-xs"
              variant="ghost"
              aria-label={intl.formatMessage({ id: "roundtable.action.dismiss" })}
              onClick={() => setMutationError(null)}
            >
              <span aria-hidden="true">×</span>
            </Button>
          </div>
        ) : null}
        {ui.disconnected ? (
          <div
            role="status"
            className="flex shrink-0 items-center justify-between gap-2 border-b border-border bg-warning/10 px-3 py-1.5 text-ui-sm text-warning"
          >
            <span>{intl.formatMessage({ id: "roundtable.state.disconnectedBanner" })}</span>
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
        {ended ? (
          <div
            role="status"
            className="flex shrink-0 items-center gap-2 border-b border-border bg-surface px-3 py-1.5 text-ui-sm text-foreground-subtle"
          >
            <span>{intl.formatMessage({ id: "roundtable.state.endedBanner" })}</span>
          </div>
        ) : null}
        {capabilityBlocked && capability.reasonId ? (
          <div
            role="status"
            className="flex shrink-0 items-center gap-2 border-b border-border bg-surface px-3 py-1.5 text-ui-sm text-foreground-subtle"
          >
            <span>{intl.formatMessage({ id: capability.reasonId })}</span>
          </div>
        ) : null}
        {!ended && leaderMissing ? (
          <div
            role="status"
            className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-border bg-warning/10 px-3 py-1.5 text-ui-sm text-warning"
          >
            <span>{intl.formatMessage({ id: "roundtable.leader.missing" })}</span>
            {canManage ? (
              <Button
                type="button"
                size="sm"
                variant="outline"
                onClick={() => setDialog("reassign")}
              >
                {intl.formatMessage({ id: "roundtable.leader.reassign" })}
              </Button>
            ) : null}
          </div>
        ) : null}
        {!ended && leaderNotReady ? (
          <div
            role="status"
            className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-border bg-warning/10 px-3 py-1.5 text-ui-sm text-warning"
          >
            <span className="flex flex-col gap-0.5">
              <span>{intl.formatMessage({ id: "roundtable.leader.notReady" })}</span>
              {leaderActionErrorId ? (
                <span role="alert" className="text-danger">
                  {intl.formatMessage({ id: leaderActionErrorId })}
                </span>
              ) : null}
            </span>
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={!canManage || leaderActionPending}
              onClick={() => void handleRetryLeaderInit()}
            >
              {leaderActionPending
                ? intl.formatMessage({ id: "roundtable.leader.retrying" })
                : intl.formatMessage({ id: "roundtable.action.retry" })}
            </Button>
          </div>
        ) : null}
        {rejectedMembers.length > 0 ? (
          <div className="flex shrink-0 flex-col gap-1.5 border-b border-border bg-surface px-3 py-1.5 text-ui-sm">
            <div className="flex items-center gap-2">
              <button
                type="button"
                aria-expanded={rejectedExpanded}
                onClick={() => setRejectedExpanded((expanded) => !expanded)}
                className="text-left font-medium text-warning hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-input-border-focused"
              >
                {intl.formatMessage({ id: "roundtable.rejected.banner" })}
              </button>
              <Button
                type="button"
                size="icon-xs"
                variant="ghost"
                aria-label={intl.formatMessage({ id: "roundtable.action.dismiss" })}
                onClick={() => clearRoundtableRejectedMembers(workspaceKey, effectiveGroup.groupId)}
              >
                <span aria-hidden="true">×</span>
              </Button>
            </div>
            {rejectedExpanded ? (
              <RejectedMembersList rejected={rejectedMembers} tasks={taskOptions} />
            ) : null}
          </div>
        ) : null}

        <div className="relative min-h-0 flex-1">
          {isNarrow || isMobile ? (
            <div className="flex h-full min-h-0 min-w-0 flex-col">{centerContent}</div>
          ) : (
            <ResizablePanelGroup
              orientation="horizontal"
              layoutId="roundtable-workspace-layout"
              panelIds={
                ui.detailsOpen
                  ? ROUNDTABLE_PANELS_WITH_DETAILS
                  : ROUNDTABLE_PANELS_CONVERSATION_ONLY
              }
              className="min-h-0 flex-1"
            >
              <ResizablePanel id="roundtable-conversation" minSize="320px" className="min-w-0">
                <div className="flex h-full min-h-0 min-w-0 flex-col">{centerContent}</div>
              </ResizablePanel>
              {ui.detailsOpen ? (
                <>
                  <ResizableHandle />
                  <ResizablePanel
                    id="roundtable-details"
                    defaultSize="34%"
                    minSize="280px"
                    maxSize="560px"
                    className="min-w-0"
                  >
                    {detailsContent}
                  </ResizablePanel>
                </>
              ) : null}
            </ResizablePanelGroup>
          )}

          {isNarrow && !isMobile && drawerOpen ? (
            <div className="absolute inset-0 z-30 flex justify-end">
              <button
                type="button"
                aria-label={intl.formatMessage({ id: "roundtable.details.close" })}
                className="absolute inset-0 bg-background/40"
                onClick={() => setDrawerOpen(false)}
              />
              <div className="relative flex h-full w-[min(88vw,420px)] min-w-0 flex-col border-l border-border bg-background shadow-lg">
                {detailsContent}
              </div>
            </div>
          ) : null}
        </div>
      </div>

      {isMobile ? (
        <Dialog
          open={drawerOpen}
          onOpenChange={(next) => {
            if (!next) setDrawerOpen(false);
          }}
        >
          <DialogContent
            showCloseButton={false}
            className="fixed inset-x-0 top-auto bottom-0 left-0 max-h-[85dvh] w-full max-w-none translate-x-0 translate-y-0 gap-0 rounded-t-2xl rounded-b-none border-x-0 border-b-0 p-0"
          >
            <DialogTitle className="sr-only">
              {intl.formatMessage({ id: "roundtable.details.title" })}
            </DialogTitle>
            <div className="h-[75dvh] min-h-0">{detailsContent}</div>
          </DialogContent>
        </Dialog>
      ) : null}

      {dialog === "rename" ? (
        <RoundtableRenameDialog
          workspaceKey={workspaceKey}
          services={services}
          group={effectiveGroup}
          onClose={() => setDialog(null)}
        />
      ) : null}
      {dialog === "reassign" ? (
        <RoundtableReassignLeaderDialog
          workspaceKey={workspaceKey}
          workspacePath={workspacePath}
          workspaceIdentity={workspaceIdentity}
          services={services}
          group={effectiveGroup}
          tasks={taskOptions}
          onClose={() => setDialog(null)}
        />
      ) : null}
      {dialog === "end" ? (
        <RoundtableEndDialog
          workspaceKey={workspaceKey}
          services={services}
          group={effectiveGroup}
          onClose={() => setDialog(null)}
        />
      ) : null}
    </div>
  );
}
