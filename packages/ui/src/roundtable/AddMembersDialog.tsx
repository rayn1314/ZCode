import { useMemo, useRef, useState } from "react";
import { Button } from "@/components/ui/button.js";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import type {
  CoordinationGroupPublic,
  CoordinationRejectedMember,
  CoordinationRoundtableSnapshot,
  RoundtableServiceAccessor,
  RoundtableSessionOption,
} from "./contract.js";
import {
  collectRoundtableLeaderSessionIds,
  filterAddableSessionOptions,
  resolveRoundtableCapabilityView,
} from "./pure.js";
import {
  createRoundtableOperationId,
  RoundtableOperationError,
  runRoundtableOperation,
} from "./operations.js";
import { resolveRoundtableErrorDetail, resolveRoundtableOperationErrorId } from "./errorIds.js";
import { requestRoundtableRefresh } from "./useRoundtableProjectSync.js";
import { setRoundtableRejectedMembers, useRoundtableWorkspaceUi } from "./store.js";
import { RoundtableSessionPicker } from "./RoundtableSessionPicker.js";
import { RejectedMembersList } from "./RejectedMembersList.js";

export function AddMembersDialog({
  workspaceKey,
  workspacePath,
  workspaceIdentity,
  services,
  group,
  snapshot,
  tasks,
  onClose,
}: {
  workspaceKey: string;
  workspacePath: string;
  workspaceIdentity?: string;
  services?: RoundtableServiceAccessor | null;
  group: CoordinationGroupPublic;
  snapshot?: CoordinationRoundtableSnapshot;
  tasks: readonly RoundtableSessionOption[];
  onClose: () => void;
}) {
  const { intl } = useZCodeIntl();
  const ui = useRoundtableWorkspaceUi(workspaceKey);
  const capability = useMemo(
    () =>
      resolveRoundtableCapabilityView({
        state: ui.capabilityState,
        capabilities: ui.capabilities,
        disconnected: ui.disconnected,
      }),
    [ui.capabilities, ui.capabilityState, ui.disconnected],
  );
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [submitting, setSubmitting] = useState(false);
  const [unresolved, setUnresolved] = useState(false);
  const [errorId, setErrorId] = useState<string | null>(null);
  const [errorDetail, setErrorDetail] = useState<string | null>(null);
  const [inlineRejected, setInlineRejected] = useState<CoordinationRejectedMember[]>([]);
  const operationIdRef = useRef<string | null>(null);
  const operationSignatureRef = useRef("");
  const displayErrorDetail = resolveRoundtableErrorDetail(intl, errorDetail);
  const errorBase = errorId ? intl.formatMessage({ id: errorId }) : null;
  // 错误原文与基础文案是同一句（如 quota_exceeded）时不重复拼接。
  const dedupedErrorDetail =
    displayErrorDetail && displayErrorDetail !== errorBase ? displayErrorDetail : null;

  const excludedIds = useMemo(() => {
    const excluded = new Set<string>(collectRoundtableLeaderSessionIds(ui.groups));
    if (group.leaderSessionId) excluded.add(group.leaderSessionId);
    for (const member of snapshot?.members ?? []) excluded.add(member.sessionId);
    return excluded;
  }, [group.leaderSessionId, snapshot?.members, ui.groups]);

  const sessionOptions = useMemo(
    () =>
      filterAddableSessionOptions({
        tasks,
        workspacePath,
        workspaceIdentity,
        excludeSessionIds: excludedIds,
      }),
    [excludedIds, tasks, workspaceIdentity, workspacePath],
  );
  const selectedIdSet = useMemo(() => new Set(selectedIds), [selectedIds]);
  const titleMap = useMemo(
    () => new Map(tasks.map((task) => [task.taskId, task.title || task.taskId])),
    [tasks],
  );
  const selectedNames = useMemo(
    () => selectedIds.map((id) => titleMap.get(id) ?? id.slice(0, 8)),
    [selectedIds, titleMap],
  );

  const signature = JSON.stringify({
    groupId: group.groupId,
    selectedIds: [...selectedIds].sort(),
  });
  const canSubmit = !submitting && selectedIds.length > 0 && capability.canMutate;
  const inputsDisabled = submitting || unresolved;
  const ended = group.status === "ended";

  const handleCancel = () => {
    if (submitting) return;
    onClose();
  };

  const handleSubmit = async () => {
    if (!canSubmit) return;
    const service = services?.sessionCoordinationService;
    if (!service) {
      setErrorId("roundtable.capability.unsupported");
      return;
    }
    if (operationSignatureRef.current !== signature || !operationIdRef.current) {
      operationIdRef.current = createRoundtableOperationId();
      operationSignatureRef.current = signature;
    }
    const operationId = operationIdRef.current;
    setSubmitting(true);
    setErrorId(null);
    setErrorDetail(null);
    setInlineRejected([]);
    try {
      const result = await runRoundtableOperation({
        operationId,
        execute: (id) =>
          service.addMembers({
            operationId: id,
            groupId: group.groupId,
            sessionIds: selectedIds,
          }),
        getOperation: (id) => service.getOperation({ operationId: id }),
      });
      requestRoundtableRefresh(workspaceKey);
      if (result.added.length === 0 && result.rejectedMembers.length > 0) {
        setInlineRejected(result.rejectedMembers);
        setSelectedIds([]);
        return;
      }
      setRoundtableRejectedMembers(workspaceKey, group.groupId, result.rejectedMembers);
      onClose();
    } catch (error) {
      if (error instanceof RoundtableOperationError) {
        setUnresolved(error.unresolved);
        if (!error.unresolved) operationIdRef.current = null;
        setErrorId(resolveRoundtableOperationErrorId(error.code));
        setErrorDetail(error.message);
      } else {
        operationIdRef.current = null;
        setErrorId("roundtable.error.unknown");
        setErrorDetail(error instanceof Error ? error.message : null);
      }
    } finally {
      setSubmitting(false);
    }
  };

  const unavailableReason = capability.reasonId
    ? intl.formatMessage({ id: capability.reasonId })
    : null;

  return (
    <Dialog
      open
      onOpenChange={(next) => {
        if (!next) handleCancel();
      }}
    >
      <DialogContent className="max-w-lg" showCloseButton={!submitting}>
        <DialogHeader>
          <DialogTitle>{intl.formatMessage({ id: "roundtable.addMembers.title" })}</DialogTitle>
          <DialogDescription>
            {intl.formatMessage(
              { id: "roundtable.addMembers.description" },
              { title: group.title },
            )}
          </DialogDescription>
        </DialogHeader>

        <div className="flex flex-col gap-3">
          <div className="flex items-center justify-between gap-2 text-ui-sm">
            <span className="text-foreground-subtle">
              {intl.formatMessage({ id: "roundtable.create.sessionsLabel" })}
            </span>
            <span className="font-medium text-foreground">
              {intl.formatMessage(
                { id: "roundtable.create.selectedCount" },
                { count: selectedIds.length },
              )}
            </span>
          </div>
          {selectedNames.length > 0 ? (
            <div className="flex max-h-20 flex-wrap gap-1 overflow-y-auto">
              {selectedNames.map((name, index) => (
                <span
                  key={`${selectedIds[index]}:${name}`}
                  className="max-w-full truncate rounded-md bg-surface px-2 py-0.5 text-ui-sm text-foreground"
                  title={name}
                >
                  {name}
                </span>
              ))}
            </div>
          ) : null}
          <RoundtableSessionPicker
            options={sessionOptions}
            selectedIds={selectedIdSet}
            onToggle={(taskId) => {
              if (inputsDisabled) return;
              setSelectedIds((current) =>
                current.includes(taskId)
                  ? current.filter((id) => id !== taskId)
                  : [...current, taskId],
              );
            }}
            emptyTextId="roundtable.addMembers.empty"
          />
          <p className="rounded-lg bg-surface px-3 py-2 text-ui-sm text-foreground-subtle">
            {intl.formatMessage({ id: "roundtable.create.permissionNotice" })}
          </p>
          {inlineRejected.length > 0 ? (
            <div role="status" className="rounded-lg border border-border px-3 py-2">
              <p className="mb-1 text-ui-sm font-medium text-foreground">
                {intl.formatMessage({ id: "roundtable.addMembers.allRejected" })}
              </p>
              <RejectedMembersList rejected={inlineRejected} tasks={tasks} />
            </div>
          ) : null}
          {ended ? (
            <p role="status" className="text-ui-sm text-warning">
              {intl.formatMessage({ id: "roundtable.state.ended" })}
            </p>
          ) : null}
          {unavailableReason ? (
            <p role="status" className="text-ui-sm text-warning">
              {unavailableReason}
            </p>
          ) : null}
          {errorId ? (
            <p role="alert" className="text-ui-sm text-danger">
              {errorBase}
              {unresolved
                ? ` · ${intl.formatMessage({ id: "roundtable.operation.unresolvedHint" })}`
                : dedupedErrorDetail
                  ? ` · ${dedupedErrorDetail}`
                  : ""}
            </p>
          ) : null}
        </div>

        <DialogFooter>
          <Button type="button" variant="outline" disabled={submitting} onClick={handleCancel}>
            {intl.formatMessage({ id: "roundtable.action.cancel" })}
          </Button>
          <Button type="button" disabled={!canSubmit || ended} onClick={() => void handleSubmit()}>
            {submitting
              ? intl.formatMessage({ id: "roundtable.addMembers.submitting" })
              : unresolved
                ? intl.formatMessage({ id: "roundtable.action.retry" })
                : intl.formatMessage({ id: "roundtable.addMembers.submit" })}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
