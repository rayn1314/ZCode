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
import { Input } from "@/components/ui/input.js";
import { Textarea } from "@/components/ui/textarea.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import { cn } from "@/components/lib/utils.js";
import type {
  CoordinationGroupPublic,
  RoundtableServiceAccessor,
  RoundtableSessionOption,
} from "./contract.js";
import {
  deriveRoundtableTitle,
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
import {
  selectRoundtableGroup,
  setRoundtableRejectedMembers,
  stopRoundtableSelection,
  upsertRoundtableGroup,
  useRoundtableWorkspaceUi,
} from "./store.js";
import { RoundtableSessionPicker } from "./RoundtableSessionPicker.js";

function buildSessionTitleMap(tasks: readonly RoundtableSessionOption[]): Map<string, string> {
  return new Map(tasks.map((task) => [task.taskId, task.title || task.taskId]));
}

export function CreateRoundtableDialog({
  workspaceKey,
  workspacePath,
  workspaceIdentity,
  services,
  tasks,
  groups,
  initialSessionIds,
  onClose,
  onOpenGroup,
}: {
  workspaceKey: string;
  workspacePath: string;
  workspaceIdentity?: string;
  services?: RoundtableServiceAccessor | null;
  tasks: readonly RoundtableSessionOption[];
  groups: readonly CoordinationGroupPublic[];
  initialSessionIds: readonly string[];
  onClose: () => void;
  onOpenGroup: (groupId: string) => void;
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
  const activeGroups = useMemo(() => groups.filter((group) => group.status === "active"), [groups]);
  const [mode, setMode] = useState<"new" | "existing">("new");
  const [title, setTitle] = useState("");
  const [goal, setGoal] = useState("");
  const [targetGroupId, setTargetGroupId] = useState(activeGroups[0]?.groupId ?? "");
  const [selectedIds, setSelectedIds] = useState<string[]>([...initialSessionIds]);
  const [submitting, setSubmitting] = useState(false);
  const [unresolved, setUnresolved] = useState(false);
  const [errorId, setErrorId] = useState<string | null>(null);
  const [errorDetail, setErrorDetail] = useState<string | null>(null);
  const operationIdRef = useRef<string | null>(null);
  const operationSignatureRef = useRef("");
  const displayErrorDetail = resolveRoundtableErrorDetail(intl, errorDetail);

  const titleMap = useMemo(() => buildSessionTitleMap(tasks), [tasks]);
  const selectedIdSet = useMemo(() => new Set(selectedIds), [selectedIds]);
  const activeLeaderIds = useMemo(
    () =>
      new Set(
        activeGroups
          .map((group) => group.leaderSessionId)
          .filter((id): id is string => Boolean(id)),
      ),
    [activeGroups],
  );

  const excludedIds = useMemo(() => {
    if (mode === "new") return activeLeaderIds;
    const excluded = new Set(activeLeaderIds);
    const targetGroup = activeGroups.find((group) => group.groupId === targetGroupId);
    if (targetGroup?.leaderSessionId) excluded.add(targetGroup.leaderSessionId);
    const snapshot = ui.snapshots[targetGroupId];
    for (const member of snapshot?.members ?? []) excluded.add(member.sessionId);
    return excluded;
  }, [activeGroups, activeLeaderIds, mode, targetGroupId, ui.snapshots]);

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

  const selectedNames = useMemo(
    () => selectedIds.map((id) => titleMap.get(id) ?? id.slice(0, 8)),
    [selectedIds, titleMap],
  );

  const signature = JSON.stringify({
    mode,
    title: title.trim(),
    goal: goal.trim(),
    targetGroupId: mode === "existing" ? targetGroupId : "",
    selectedIds: [...selectedIds].sort(),
  });
  const hasNewInputs = goal.trim().length > 0 || selectedIds.length > 0;
  const valid = mode === "new" ? hasNewInputs : Boolean(targetGroupId) && selectedIds.length > 0;
  const canSubmit =
    !submitting && valid && (mode === "new" ? capability.canCreate : capability.canMutate);
  const inputsDisabled = submitting || unresolved;

  const handleCancel = () => {
    if (submitting) return;
    stopRoundtableSelection(workspaceKey);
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
    try {
      if (mode === "new") {
        const trimmedGoal = goal.trim();
        const result = await runRoundtableOperation({
          operationId,
          execute: (id) =>
            service.createGroup({
              operationId: id,
              workspaceKey,
              workspacePath,
              ...(workspaceIdentity?.trim() ? { workspaceIdentity: workspaceIdentity.trim() } : {}),
              title:
                title.trim() ||
                deriveRoundtableTitle(
                  trimmedGoal,
                  intl.formatMessage({ id: "roundtable.defaultTitle" }),
                ),
              ...(trimmedGoal ? { goal: trimmedGoal } : {}),
              ...(selectedIds.length > 0 ? { memberSessionIds: selectedIds } : {}),
            }),
          getOperation: (id) => service.getOperation({ operationId: id }),
        });
        upsertRoundtableGroup(workspaceKey, result.group);
        setRoundtableRejectedMembers(workspaceKey, result.group.groupId, result.rejectedMembers);
        stopRoundtableSelection(workspaceKey);
        selectRoundtableGroup(workspaceKey, result.group.groupId);
        requestRoundtableRefresh(workspaceKey);
        onOpenGroup(result.group.groupId);
        onClose();
      } else {
        const result = await runRoundtableOperation({
          operationId,
          execute: (id) =>
            service.addMembers({
              operationId: id,
              groupId: targetGroupId,
              sessionIds: selectedIds,
            }),
          getOperation: (id) => service.getOperation({ operationId: id }),
        });
        setRoundtableRejectedMembers(workspaceKey, targetGroupId, result.rejectedMembers);
        stopRoundtableSelection(workspaceKey);
        selectRoundtableGroup(workspaceKey, targetGroupId);
        requestRoundtableRefresh(workspaceKey);
        onOpenGroup(targetGroupId);
        onClose();
      }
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
          <DialogTitle>{intl.formatMessage({ id: "roundtable.create.title" })}</DialogTitle>
          <DialogDescription>
            {intl.formatMessage({ id: "roundtable.create.description" })}
          </DialogDescription>
        </DialogHeader>

        <div className="flex flex-col gap-3">
          <div
            role="tablist"
            aria-label={intl.formatMessage({ id: "roundtable.create.modeLabel" })}
            className="grid grid-cols-2 gap-1 rounded-lg bg-surface p-1"
          >
            <button
              type="button"
              role="tab"
              aria-selected={mode === "new"}
              disabled={inputsDisabled}
              onClick={() => setMode("new")}
              className={cn(
                "rounded-md px-2 py-1.5 text-ui-sm transition-colors",
                mode === "new"
                  ? "bg-background text-foreground shadow-sm"
                  : "text-foreground-subtle hover:text-foreground",
              )}
            >
              {intl.formatMessage({ id: "roundtable.create.modeNew" })}
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={mode === "existing"}
              disabled={inputsDisabled || activeGroups.length === 0}
              onClick={() => setMode("existing")}
              title={
                activeGroups.length === 0
                  ? intl.formatMessage({ id: "roundtable.create.noExistingGroup" })
                  : undefined
              }
              className={cn(
                "rounded-md px-2 py-1.5 text-ui-sm transition-colors disabled:opacity-50",
                mode === "existing"
                  ? "bg-background text-foreground shadow-sm"
                  : "text-foreground-subtle hover:text-foreground",
              )}
            >
              {intl.formatMessage({ id: "roundtable.create.modeExisting" })}
            </button>
          </div>

          {mode === "new" ? (
            <>
              <label className="flex flex-col gap-1">
                <span className="text-ui-sm text-foreground-subtle">
                  {intl.formatMessage({ id: "roundtable.create.titleField" })}
                </span>
                <Input
                  value={title}
                  disabled={inputsDisabled}
                  onChange={(event) => setTitle(event.target.value)}
                  placeholder={intl.formatMessage({ id: "roundtable.create.titlePlaceholder" })}
                  maxLength={120}
                />
              </label>
              <label className="flex flex-col gap-1">
                <span className="text-ui-sm text-foreground-subtle">
                  {intl.formatMessage({ id: "roundtable.create.goalField" })}
                </span>
                <Textarea
                  value={goal}
                  disabled={inputsDisabled}
                  onChange={(event) => setGoal(event.target.value)}
                  placeholder={intl.formatMessage({ id: "roundtable.create.goalPlaceholder" })}
                  rows={3}
                  className="min-h-20 resize-y"
                />
              </label>
            </>
          ) : (
            <div className="flex flex-col gap-1">
              <span className="text-ui-sm text-foreground-subtle">
                {intl.formatMessage({ id: "roundtable.create.existingGroupLabel" })}
              </span>
              <div className="flex max-h-36 flex-col gap-1 overflow-y-auto rounded-lg border border-border p-1">
                {activeGroups.map((group) => {
                  const selected = group.groupId === targetGroupId;
                  return (
                    <button
                      key={group.groupId}
                      type="button"
                      role="radio"
                      aria-checked={selected}
                      disabled={inputsDisabled}
                      onClick={() => setTargetGroupId(group.groupId)}
                      className={cn(
                        "flex min-w-0 items-center gap-2 rounded-md px-2 py-1.5 text-left text-ui-base transition-colors",
                        selected ? "bg-selected text-foreground" : "hover:bg-hover",
                      )}
                    >
                      <span
                        aria-hidden="true"
                        className={cn(
                          "size-3 shrink-0 rounded-full border",
                          selected ? "border-primary bg-primary" : "border-border",
                        )}
                      />
                      <span className="min-w-0 flex-1 truncate">{group.title}</span>
                    </button>
                  );
                })}
              </div>
            </div>
          )}

          <div className="flex flex-col gap-1.5">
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
            ) : (
              <p className="text-ui-sm text-foreground-subtle">
                {intl.formatMessage({ id: "roundtable.create.noSessionsHint" })}
              </p>
            )}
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
            />
          </div>

          <p className="rounded-lg bg-surface px-3 py-2 text-ui-sm text-foreground-subtle">
            {intl.formatMessage({ id: "roundtable.create.permissionNotice" })}
          </p>

          {unavailableReason ? (
            <p role="status" className="text-ui-sm text-warning">
              {unavailableReason}
            </p>
          ) : null}
          {errorId ? (
            <p role="alert" className="text-ui-sm text-danger">
              {intl.formatMessage({ id: errorId })}
              {unresolved
                ? ` · ${intl.formatMessage({ id: "roundtable.operation.unresolvedHint" })}`
                : displayErrorDetail
                  ? ` · ${displayErrorDetail}`
                  : ""}
            </p>
          ) : null}
        </div>

        <DialogFooter>
          <Button type="button" variant="outline" disabled={submitting} onClick={handleCancel}>
            {intl.formatMessage({ id: "roundtable.action.cancel" })}
          </Button>
          <Button type="button" disabled={!canSubmit} onClick={() => void handleSubmit()}>
            {submitting
              ? mode === "new"
                ? intl.formatMessage({ id: "roundtable.create.submitting" })
                : intl.formatMessage({ id: "roundtable.addMembers.submitting" })
              : unresolved
                ? intl.formatMessage({ id: "roundtable.action.retry" })
                : mode === "new"
                  ? intl.formatMessage({ id: "roundtable.create.submit" })
                  : intl.formatMessage({ id: "roundtable.addMembers.submit" })}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
