import { useRef, useState } from "react";
import { Button } from "@/components/ui/button.js";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog.js";
import { Textarea } from "@/components/ui/textarea.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import {
  getRoundtableIntegrationControlService,
  type CoordinationGroupPublic,
  type RoundtableIntegrationControlService,
  type RoundtableServiceAccessor,
} from "./contract.js";
import type { RoundtableIntegrationAuthorizationRequest } from "./integrationPure.js";
import {
  createRoundtableOperationId,
  RoundtableOperationError,
  runRoundtableOperation,
} from "./operations.js";
import { formatRoundtableOperationError } from "./errorIds.js";
import { requestRoundtableRefresh } from "./useRoundtableProjectSync.js";

type IntegrationDecision = "accept_recommendation" | "request_rework" | "cancel_integration";

function integrationOperation<T>(
  service: RoundtableIntegrationControlService,
  operationId: string,
  execute: (id: string) => Promise<T>,
): Promise<T> {
  return runRoundtableOperation({
    operationId,
    execute,
    getOperation: (id) => service.getOperation({ operationId: id }),
  });
}

export function RoundtableAuthorizeLandingDialog({
  workspaceKey,
  services,
  group,
  request,
  onClose,
}: {
  workspaceKey: string;
  services?: RoundtableServiceAccessor | null;
  group: CoordinationGroupPublic;
  request: RoundtableIntegrationAuthorizationRequest;
  onClose: () => void;
}) {
  const { intl } = useZCodeIntl();
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const operationIdRef = useRef<string | null>(null);
  const shortBase = request.expectedBaseCommit.slice(0, 7);

  const handleSubmit = async () => {
    if (submitting) return;
    const service = getRoundtableIntegrationControlService(services);
    if (!service) {
      setError(intl.formatMessage({ id: "roundtable.capability.unsupported" }));
      return;
    }
    const operationId = operationIdRef.current ?? createRoundtableOperationId();
    operationIdRef.current = operationId;
    setSubmitting(true);
    setError(null);
    try {
      await integrationOperation(service, operationId, (id) =>
        service.authorizeLanding({
          groupId: group.groupId,
          planId: request.planId,
          planVersion: request.planVersion,
          targetBranch: request.targetBranch,
          expectedBaseCommit: request.expectedBaseCommit,
          operationId: id,
        }),
      );
      requestRoundtableRefresh(workspaceKey);
      onClose();
    } catch (caught) {
      if (!(caught instanceof RoundtableOperationError) || !caught.unresolved) {
        operationIdRef.current = null;
      }
      setError(formatRoundtableOperationError(intl, caught));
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
          <DialogTitle>
            {intl.formatMessage({ id: "roundtable.integration.authorize.title" })}
          </DialogTitle>
          <DialogDescription>
            {intl.formatMessage({ id: "roundtable.integration.authorize.description" })}
          </DialogDescription>
        </DialogHeader>
        <div className="flex flex-col gap-1.5 rounded-lg bg-surface px-3 py-2 text-ui-sm">
          <p className="flex min-w-0 flex-wrap items-center gap-x-2 text-foreground-subtle">
            <span>{intl.formatMessage({ id: "roundtable.landing.field.targetBranch" })}</span>
            <code className="break-all font-mono text-ui-xs text-foreground">
              {request.targetBranch}
            </code>
          </p>
          <p className="flex min-w-0 flex-wrap items-center gap-x-2 text-foreground-subtle">
            <span>{intl.formatMessage({ id: "roundtable.landing.field.baseCommit" })}</span>
            <code className="font-mono text-ui-xs text-foreground">{shortBase}</code>
          </p>
          <p className="flex min-w-0 flex-wrap items-center gap-x-2 text-foreground-subtle">
            <span>{intl.formatMessage({ id: "roundtable.integration.field.planVersion" })}</span>
            <span className="text-foreground">v{request.planVersion}</span>
          </p>
        </div>
        {error ? (
          <p role="alert" className="break-words text-ui-sm text-danger">
            {error}
          </p>
        ) : null}
        <DialogFooter>
          <Button type="button" variant="outline" disabled={submitting} onClick={onClose}>
            {intl.formatMessage({ id: "roundtable.action.cancel" })}
          </Button>
          <Button type="button" disabled={submitting} onClick={() => void handleSubmit()}>
            {submitting
              ? intl.formatMessage({ id: "roundtable.integration.authorize.submitting" })
              : intl.formatMessage({ id: "roundtable.integration.authorize.submit" })}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

export function RoundtableRevokeLandingDialog({
  workspaceKey,
  services,
  group,
  planId,
  onClose,
}: {
  workspaceKey: string;
  services?: RoundtableServiceAccessor | null;
  group: CoordinationGroupPublic;
  planId: string;
  onClose: () => void;
}) {
  const { intl } = useZCodeIntl();
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const operationIdRef = useRef<string | null>(null);

  const handleSubmit = async () => {
    if (submitting) return;
    const service = getRoundtableIntegrationControlService(services);
    if (!service) {
      setError(intl.formatMessage({ id: "roundtable.capability.unsupported" }));
      return;
    }
    const operationId = operationIdRef.current ?? createRoundtableOperationId();
    operationIdRef.current = operationId;
    setSubmitting(true);
    setError(null);
    try {
      await integrationOperation(service, operationId, (id) =>
        service.revokeLandingAuthorization({
          groupId: group.groupId,
          planId,
          operationId: id,
        }),
      );
      requestRoundtableRefresh(workspaceKey);
      onClose();
    } catch (caught) {
      if (!(caught instanceof RoundtableOperationError) || !caught.unresolved) {
        operationIdRef.current = null;
      }
      setError(formatRoundtableOperationError(intl, caught));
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
          <DialogTitle>
            {intl.formatMessage({ id: "roundtable.integration.revoke.title" })}
          </DialogTitle>
          <DialogDescription>
            {intl.formatMessage({ id: "roundtable.integration.revoke.description" })}
          </DialogDescription>
        </DialogHeader>
        {error ? (
          <p role="alert" className="break-words text-ui-sm text-danger">
            {error}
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
              ? intl.formatMessage({ id: "roundtable.integration.revoke.submitting" })
              : intl.formatMessage({ id: "roundtable.integration.revoke.submit" })}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

export function RoundtableConflictDecisionDialog({
  workspaceKey,
  services,
  group,
  planId,
  onClose,
}: {
  workspaceKey: string;
  services?: RoundtableServiceAccessor | null;
  group: CoordinationGroupPublic;
  planId: string;
  onClose: () => void;
}) {
  const { intl } = useZCodeIntl();
  const [decision, setDecision] = useState<IntegrationDecision>("accept_recommendation");
  const [note, setNote] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const operationIdRef = useRef<string | null>(null);
  const normalizedNote = note.trim();
  const defaultNote =
    decision === "accept_recommendation"
      ? intl.formatMessage({ id: "roundtable.integration.decision.defaultAcceptNote" })
      : decision === "cancel_integration"
        ? intl.formatMessage({ id: "roundtable.integration.decision.defaultCancelNote" })
        : "";
  const effectiveNote = normalizedNote || defaultNote;
  const canSubmit =
    !submitting &&
    effectiveNote.length > 0 &&
    (decision !== "request_rework" || normalizedNote.length > 0);

  const options: Array<{ value: IntegrationDecision; labelId: string }> = [
    {
      value: "accept_recommendation",
      labelId: "roundtable.integration.decision.acceptRecommendation",
    },
    { value: "request_rework", labelId: "roundtable.integration.decision.requestRework" },
    { value: "cancel_integration", labelId: "roundtable.integration.decision.cancelIntegration" },
  ];

  const handleSubmit = async () => {
    if (!canSubmit) return;
    const service = getRoundtableIntegrationControlService(services);
    if (!service) {
      setError(intl.formatMessage({ id: "roundtable.capability.unsupported" }));
      return;
    }
    const operationId = operationIdRef.current ?? createRoundtableOperationId();
    operationIdRef.current = operationId;
    setSubmitting(true);
    setError(null);
    try {
      await integrationOperation(service, operationId, (id) =>
        service.submitIntegrationDecision({
          groupId: group.groupId,
          planId,
          decision,
          note: effectiveNote,
          operationId: id,
        }),
      );
      requestRoundtableRefresh(workspaceKey);
      onClose();
    } catch (caught) {
      if (!(caught instanceof RoundtableOperationError) || !caught.unresolved) {
        operationIdRef.current = null;
      }
      setError(formatRoundtableOperationError(intl, caught));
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
          <DialogTitle>
            {intl.formatMessage({ id: "roundtable.integration.decision.title" })}
          </DialogTitle>
          <DialogDescription>
            {intl.formatMessage({ id: "roundtable.integration.decision.description" })}
          </DialogDescription>
        </DialogHeader>
        <div
          className="flex flex-wrap gap-1.5"
          role="group"
          aria-label={intl.formatMessage({ id: "roundtable.integration.decision.optionLabel" })}
        >
          {options.map((option) => (
            <Button
              key={option.value}
              type="button"
              size="sm"
              variant={decision === option.value ? "default" : "outline"}
              aria-pressed={decision === option.value}
              disabled={submitting}
              onClick={() => setDecision(option.value)}
            >
              {intl.formatMessage({ id: option.labelId })}
            </Button>
          ))}
        </div>
        <Textarea
          value={note}
          disabled={submitting}
          maxLength={1000}
          rows={3}
          aria-label={intl.formatMessage({ id: "roundtable.integration.decision.noteLabel" })}
          placeholder={intl.formatMessage({
            id:
              decision === "request_rework"
                ? "roundtable.integration.decision.notePlaceholderRework"
                : "roundtable.integration.decision.notePlaceholder",
          })}
          onChange={(event) => setNote(event.target.value)}
        />
        {decision === "request_rework" && normalizedNote.length === 0 ? (
          <p className="text-ui-xs text-foreground-subtle">
            {intl.formatMessage({ id: "roundtable.integration.decision.noteRequired" })}
          </p>
        ) : null}
        {error ? (
          <p role="alert" className="break-words text-ui-sm text-danger">
            {error}
          </p>
        ) : null}
        <DialogFooter>
          <Button type="button" variant="outline" disabled={submitting} onClick={onClose}>
            {intl.formatMessage({ id: "roundtable.action.cancel" })}
          </Button>
          <Button
            type="button"
            variant={decision === "cancel_integration" ? "destructive" : "default"}
            disabled={!canSubmit}
            aria-busy={submitting}
            onClick={() => void handleSubmit()}
          >
            {submitting
              ? intl.formatMessage({ id: "roundtable.integration.decision.submitting" })
              : intl.formatMessage({ id: "roundtable.integration.decision.submit" })}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

export function RoundtableCancelIntegrationDialog({
  workspaceKey,
  services,
  group,
  planId,
  onClose,
}: {
  workspaceKey: string;
  services?: RoundtableServiceAccessor | null;
  group: CoordinationGroupPublic;
  planId: string;
  onClose: () => void;
}) {
  const { intl } = useZCodeIntl();
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const operationIdRef = useRef<string | null>(null);

  const handleSubmit = async () => {
    if (submitting) return;
    const service = getRoundtableIntegrationControlService(services);
    if (!service) {
      setError(intl.formatMessage({ id: "roundtable.capability.unsupported" }));
      return;
    }
    const operationId = operationIdRef.current ?? createRoundtableOperationId();
    operationIdRef.current = operationId;
    setSubmitting(true);
    setError(null);
    try {
      await integrationOperation(service, operationId, (id) =>
        service.cancelIntegration({
          groupId: group.groupId,
          planId,
          operationId: id,
        }),
      );
      requestRoundtableRefresh(workspaceKey);
      onClose();
    } catch (caught) {
      if (!(caught instanceof RoundtableOperationError) || !caught.unresolved) {
        operationIdRef.current = null;
      }
      setError(formatRoundtableOperationError(intl, caught));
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
          <DialogTitle>
            {intl.formatMessage({ id: "roundtable.integration.cancel.title" })}
          </DialogTitle>
          <DialogDescription>
            {intl.formatMessage({ id: "roundtable.integration.cancel.description" })}
          </DialogDescription>
        </DialogHeader>
        {error ? (
          <p role="alert" className="break-words text-ui-sm text-danger">
            {error}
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
              ? intl.formatMessage({ id: "roundtable.integration.cancel.submitting" })
              : intl.formatMessage({ id: "roundtable.integration.cancel.submit" })}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
