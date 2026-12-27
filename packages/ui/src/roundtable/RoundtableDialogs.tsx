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
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import type {
  CoordinationGroupPublic,
  CoordinationMemberPublic,
  RoundtableServiceAccessor,
  RoundtableSessionOption,
} from "./contract.js";
import { filterAddableSessionOptions, formatRoundtableErrorCode } from "./pure.js";
import {
  createRoundtableOperationId,
  RoundtableOperationError,
  runRoundtableOperation,
} from "./operations.js";
import { resolveRoundtableErrorDetail, resolveRoundtableOperationErrorId } from "./errorIds.js";
import { requestRoundtableRefresh } from "./useRoundtableProjectSync.js";
import { setRoundtableDirectReplySession, setRoundtablePreviewSession } from "./store.js";
import { RoundtableSessionPicker } from "./RoundtableSessionPicker.js";

function useSimpleMutation() {
  const { intl } = useZCodeIntl();
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const run = async (action: () => Promise<void>, onSuccess: () => void) => {
    if (submitting) return;
    setSubmitting(true);
    setError(null);
    try {
      await action();
      onSuccess();
    } catch (caught) {
      const code = formatRoundtableErrorCode(caught);
      const base = intl.formatMessage({ id: resolveRoundtableOperationErrorId(code) });
      const detail = resolveRoundtableErrorDetail(
        intl,
        caught instanceof Error ? caught.message : null,
      );
      setError(detail ? `${base} · ${detail}` : base);
    } finally {
      setSubmitting(false);
    }
  };
  return { submitting, error, setError, run };
}

export function RoundtableRenameDialog({
  workspaceKey,
  services,
  group,
  onClose,
}: {
  workspaceKey: string;
  services?: RoundtableServiceAccessor | null;
  group: CoordinationGroupPublic;
  onClose: () => void;
}) {
  const { intl } = useZCodeIntl();
  const [title, setTitle] = useState(group.title);
  const mutation = useSimpleMutation();
  const trimmed = title.trim();
  const canSubmit = !mutation.submitting && trimmed.length > 0;

  const handleSubmit = () => {
    if (!canSubmit) return;
    const service = services?.sessionCoordinationService;
    if (!service) {
      mutation.setError(intl.formatMessage({ id: "roundtable.capability.unsupported" }));
      return;
    }
    void mutation.run(
      async () => {
        await service.updateGroup({ groupId: group.groupId, title: trimmed });
      },
      () => {
        requestRoundtableRefresh(workspaceKey);
        onClose();
      },
    );
  };

  return (
    <Dialog
      open
      onOpenChange={(next) => {
        if (!next && !mutation.submitting) onClose();
      }}
    >
      <DialogContent className="max-w-md" showCloseButton={!mutation.submitting}>
        <DialogHeader>
          <DialogTitle>{intl.formatMessage({ id: "roundtable.rename.title" })}</DialogTitle>
          <DialogDescription>
            {intl.formatMessage({ id: "roundtable.rename.description" })}
          </DialogDescription>
        </DialogHeader>
        <Input
          value={title}
          disabled={mutation.submitting}
          onChange={(event) => setTitle(event.target.value)}
          maxLength={200}
          aria-label={intl.formatMessage({ id: "roundtable.rename.field" })}
          onKeyDown={(event) => {
            if (event.key === "Enter") handleSubmit();
          }}
        />
        {mutation.error ? (
          <p role="alert" className="text-ui-sm text-danger">
            {mutation.error}
          </p>
        ) : null}
        <DialogFooter>
          <Button type="button" variant="outline" disabled={mutation.submitting} onClick={onClose}>
            {intl.formatMessage({ id: "roundtable.action.cancel" })}
          </Button>
          <Button type="button" disabled={!canSubmit} onClick={handleSubmit}>
            {mutation.submitting
              ? intl.formatMessage({ id: "roundtable.action.saving" })
              : intl.formatMessage({ id: "roundtable.action.save" })}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

export function RoundtableReassignLeaderDialog({
  workspaceKey,
  workspacePath,
  workspaceIdentity,
  services,
  group,
  tasks,
  onClose,
}: {
  workspaceKey: string;
  workspacePath: string;
  workspaceIdentity?: string;
  services?: RoundtableServiceAccessor | null;
  group: CoordinationGroupPublic;
  tasks: readonly RoundtableSessionOption[];
  onClose: () => void;
}) {
  const { intl } = useZCodeIntl();
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const mutation = useSimpleMutation();
  const options = useMemo(() => {
    const excluded = new Set<string>();
    if (group.leaderSessionId) excluded.add(group.leaderSessionId);
    return filterAddableSessionOptions({
      tasks,
      workspacePath,
      workspaceIdentity,
      excludeSessionIds: excluded,
    });
  }, [group.leaderSessionId, tasks, workspaceIdentity, workspacePath]);
  const selectedSet = useMemo(() => new Set(selectedId ? [selectedId] : []), [selectedId]);
  const canSubmit = !mutation.submitting && Boolean(selectedId);

  const handleSubmit = () => {
    if (!canSubmit || !selectedId) return;
    const service = services?.sessionCoordinationService;
    if (!service) {
      mutation.setError(intl.formatMessage({ id: "roundtable.capability.unsupported" }));
      return;
    }
    void mutation.run(
      async () => {
        await service.reassignLeader({ groupId: group.groupId, leaderSessionId: selectedId });
      },
      () => {
        requestRoundtableRefresh(workspaceKey);
        onClose();
      },
    );
  };

  return (
    <Dialog
      open
      onOpenChange={(next) => {
        if (!next && !mutation.submitting) onClose();
      }}
    >
      <DialogContent className="max-w-md" showCloseButton={!mutation.submitting}>
        <DialogHeader>
          <DialogTitle>{intl.formatMessage({ id: "roundtable.reassign.title" })}</DialogTitle>
          <DialogDescription>
            {intl.formatMessage({ id: "roundtable.reassign.description" })}
          </DialogDescription>
        </DialogHeader>
        <RoundtableSessionPicker
          options={options}
          selectedIds={selectedSet}
          onToggle={(taskId) => {
            if (!mutation.submitting)
              setSelectedId((current) => (current === taskId ? null : taskId));
          }}
          emptyTextId="roundtable.reassign.empty"
        />
        {mutation.error ? (
          <p role="alert" className="text-ui-sm text-danger">
            {mutation.error}
          </p>
        ) : null}
        <DialogFooter>
          <Button type="button" variant="outline" disabled={mutation.submitting} onClick={onClose}>
            {intl.formatMessage({ id: "roundtable.action.cancel" })}
          </Button>
          <Button type="button" disabled={!canSubmit} onClick={handleSubmit}>
            {mutation.submitting
              ? intl.formatMessage({ id: "roundtable.action.saving" })
              : intl.formatMessage({ id: "roundtable.reassign.submit" })}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

export function RoundtableEndDialog({
  workspaceKey,
  services,
  group,
  onClose,
}: {
  workspaceKey: string;
  services?: RoundtableServiceAccessor | null;
  group: CoordinationGroupPublic;
  onClose: () => void;
}) {
  const { intl } = useZCodeIntl();
  const [submitting, setSubmitting] = useState(false);
  const [unresolved, setUnresolved] = useState(false);
  const [errorId, setErrorId] = useState<string | null>(null);
  const [errorDetail, setErrorDetail] = useState<string | null>(null);
  const operationIdRef = useRef<string | null>(null);
  const displayErrorDetail = resolveRoundtableErrorDetail(intl, errorDetail);

  const handleSubmit = async () => {
    if (submitting) return;
    const service = services?.sessionCoordinationService;
    if (!service) {
      setErrorId("roundtable.capability.unsupported");
      return;
    }
    const operationId = operationIdRef.current ?? createRoundtableOperationId();
    operationIdRef.current = operationId;
    setSubmitting(true);
    setErrorId(null);
    setErrorDetail(null);
    try {
      await runRoundtableOperation({
        operationId,
        execute: (id) => service.endGroup({ groupId: group.groupId, operationId: id }),
        getOperation: (id) => service.getOperation({ operationId: id }),
      });
      setRoundtablePreviewSession(workspaceKey, null);
      setRoundtableDirectReplySession(workspaceKey, null);
      requestRoundtableRefresh(workspaceKey);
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

  return (
    <Dialog
      open
      onOpenChange={(next) => {
        if (!next && !submitting) onClose();
      }}
    >
      <DialogContent className="max-w-md" showCloseButton={!submitting}>
        <DialogHeader>
          <DialogTitle>{intl.formatMessage({ id: "roundtable.end.title" })}</DialogTitle>
          <DialogDescription>
            {intl.formatMessage({ id: "roundtable.end.description" }, { title: group.title })}
          </DialogDescription>
        </DialogHeader>
        <p className="rounded-lg bg-surface px-3 py-2 text-ui-sm text-foreground-subtle">
          {intl.formatMessage({ id: "roundtable.end.keepNotice" })}
        </p>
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
        <DialogFooter>
          <Button type="button" variant="outline" disabled={submitting} onClick={onClose}>
            {intl.formatMessage({ id: "roundtable.action.cancel" })}
          </Button>
          <Button
            type="button"
            variant="destructive"
            disabled={submitting}
            onClick={() => void handleSubmit()}
          >
            {submitting
              ? intl.formatMessage({ id: "roundtable.action.ending" })
              : unresolved
                ? intl.formatMessage({ id: "roundtable.action.retry" })
                : intl.formatMessage({ id: "roundtable.end.submit" })}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

export function RoundtableRemoveMemberDialog({
  workspaceKey,
  services,
  group,
  member,
  sessionName,
  onClose,
}: {
  workspaceKey: string;
  services?: RoundtableServiceAccessor | null;
  group: CoordinationGroupPublic;
  member: CoordinationMemberPublic;
  sessionName: string;
  onClose: () => void;
}) {
  const { intl } = useZCodeIntl();
  const mutation = useSimpleMutation();

  const handleSubmit = () => {
    const service = services?.sessionCoordinationService;
    if (!service) {
      mutation.setError(intl.formatMessage({ id: "roundtable.capability.unsupported" }));
      return;
    }
    void mutation.run(
      async () => {
        await service.removeMember({ groupId: group.groupId, sessionId: member.sessionId });
      },
      () => {
        requestRoundtableRefresh(workspaceKey);
        onClose();
      },
    );
  };

  return (
    <Dialog
      open
      onOpenChange={(next) => {
        if (!next && !mutation.submitting) onClose();
      }}
    >
      <DialogContent className="max-w-md" showCloseButton={!mutation.submitting}>
        <DialogHeader>
          <DialogTitle>{intl.formatMessage({ id: "roundtable.removeMember.title" })}</DialogTitle>
          <DialogDescription>
            {intl.formatMessage(
              { id: "roundtable.removeMember.description" },
              { name: sessionName, title: group.title },
            )}
          </DialogDescription>
        </DialogHeader>
        <p className="rounded-lg bg-surface px-3 py-2 text-ui-sm text-foreground-subtle">
          {intl.formatMessage({ id: "roundtable.removeMember.keepNotice" })}
        </p>
        {mutation.error ? (
          <p role="alert" className="text-ui-sm text-danger">
            {mutation.error}
          </p>
        ) : null}
        <DialogFooter>
          <Button type="button" variant="outline" disabled={mutation.submitting} onClick={onClose}>
            {intl.formatMessage({ id: "roundtable.action.cancel" })}
          </Button>
          <Button
            type="button"
            variant="destructive"
            disabled={mutation.submitting}
            onClick={handleSubmit}
          >
            {mutation.submitting
              ? intl.formatMessage({ id: "roundtable.action.removing" })
              : intl.formatMessage({ id: "roundtable.removeMember.submit" })}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
