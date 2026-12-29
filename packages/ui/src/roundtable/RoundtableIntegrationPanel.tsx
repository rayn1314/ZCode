import { useState } from "react";
import { Button } from "@/components/ui/button.js";
import { cn } from "@/components/lib/utils.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import {
  getRoundtableIntegrationControlService,
  type CoordinationGroupPublic,
  type RoundtableServiceAccessor,
} from "./contract.js";
import type { RoundtableIntegrationTone, RoundtableIntegrationView } from "./integrationPure.js";
import {
  RoundtableAuthorizeLandingDialog,
  RoundtableCancelIntegrationDialog,
  RoundtableConflictDecisionDialog,
  RoundtableRevokeLandingDialog,
} from "./RoundtableIntegrationDialogs.js";

function integrationToneClass(tone: RoundtableIntegrationTone): string {
  switch (tone) {
    case "progress":
      return "bg-progress-surface text-progress-surface-foreground";
    case "warning":
      return "bg-warning-surface text-warning-surface-foreground";
    case "success":
      return "bg-success-surface text-success-surface-foreground";
    case "danger":
      return "bg-destructive-surface text-destructive-surface-foreground";
    default:
      return "bg-surface text-foreground-subtle";
  }
}

function IntegrationBadge({ labelId, tone }: { labelId: string; tone: RoundtableIntegrationTone }) {
  const { intl } = useZCodeIntl();
  return (
    <span
      className={cn(
        "shrink-0 rounded px-1.5 py-0.5 text-ui-xs font-medium",
        integrationToneClass(tone),
      )}
    >
      {intl.formatMessage({ id: labelId })}
    </span>
  );
}

type IntegrationDialogKind = "authorize" | "revoke" | "decide" | "cancel";

/**
 * D 阶段「集成与落地」面板：
 * - 只展示投影与领域文案，不暴露内部枚举/code；
 * - 授权/撤权/冲突决策/取消入口按业务状态与写权限显示；旧 Host 缺接口时只读；
 * - 没有集成计划且能力可用时显示一行空位提示，避免出现一块无内容的死区。
 */
export function RoundtableIntegrationPanel({
  workspaceKey,
  services,
  group,
  view,
  sessionTitleById,
  canManage,
}: {
  workspaceKey: string;
  services?: RoundtableServiceAccessor | null;
  group: CoordinationGroupPublic;
  view: RoundtableIntegrationView | null;
  sessionTitleById: ReadonlyMap<string, string>;
  canManage: boolean;
}) {
  const { intl } = useZCodeIntl();
  const [dialog, setDialog] = useState<IntegrationDialogKind | null>(null);
  const controlService = getRoundtableIntegrationControlService(services);
  const canWrite = canManage && controlService !== null;

  if (!view) {
    return (
      <p
        className="rounded-lg border border-border bg-background px-2.5 py-2 text-ui-sm text-foreground-subtle"
        data-roundtable-integration-empty
      >
        {intl.formatMessage({ id: "roundtable.integration.empty" })}
      </p>
    );
  }

  const showAuthorize = canWrite && view.actions.canAuthorize && view.authorizationRequest !== null;
  const showRevoke = canWrite && view.actions.canRevoke;
  const showDecide = canWrite && view.actions.canDecide;
  const showCancel = canWrite && view.actions.canCancel;
  const hasActions = showAuthorize || showRevoke || showDecide || showCancel;
  const reasonText = view.reasonId ? intl.formatMessage({ id: view.reasonId }) : null;
  const candidate = view.candidate;
  const landing = view.landing;
  const blockedReasonText = landing?.blockedReasonId
    ? intl.formatMessage({ id: landing.blockedReasonId })
    : null;
  const resultText = landing?.resultId ? intl.formatMessage({ id: landing.resultId }) : null;

  return (
    <>
      <div
        className="flex flex-col gap-2.5 rounded-lg border border-border bg-background px-2.5 py-2"
        data-roundtable-integration-panel
        data-integration-tone={view.statusTone}
      >
        <div className="flex min-w-0 flex-wrap items-center gap-1.5">
          <span className="text-ui-sm font-medium text-foreground">
            {intl.formatMessage(
              { id: "roundtable.integration.planVersion" },
              { version: view.version },
            )}
          </span>
          <IntegrationBadge labelId={view.statusLabelId} tone={view.statusTone} />
        </div>

        {reasonText ? (
          <p className="break-words text-ui-sm text-foreground-subtle">{reasonText}</p>
        ) : null}

        {view.inputs.length > 0 ? (
          <div className="flex flex-col gap-1">
            <span className="text-ui-xs font-medium text-foreground-subtle">
              {intl.formatMessage({ id: "roundtable.integration.inputs.heading" })}
            </span>
            <ul className="flex flex-col gap-1">
              {view.inputs.map((input) => {
                const name = sessionTitleById.get(input.sessionId) ?? input.sessionId.slice(0, 8);
                return (
                  <li key={input.inputId} className="flex min-w-0 items-center gap-1.5 text-ui-sm">
                    <span className="min-w-0 flex-1 truncate text-foreground" title={name}>
                      {name}
                    </span>
                    <code
                      className="shrink-0 font-mono text-ui-xs text-foreground-subtle"
                      title={input.commit}
                    >
                      {input.shortCommit}
                    </code>
                    <IntegrationBadge labelId={input.statusLabelId} tone={input.statusTone} />
                  </li>
                );
              })}
            </ul>
          </div>
        ) : null}

        {candidate ? (
          <div className="flex flex-col gap-1">
            <span className="text-ui-xs font-medium text-foreground-subtle">
              {intl.formatMessage({ id: "roundtable.integration.candidate.heading" })}
            </span>
            <div className="flex min-w-0 flex-wrap items-center gap-1.5">
              <IntegrationBadge labelId={candidate.statusLabelId} tone={candidate.statusTone} />
              {candidate.candidateShort ? (
                <code
                  className="rounded bg-surface px-1.5 py-0.5 font-mono text-ui-xs text-foreground-subtle"
                  title={candidate.candidateCommit}
                >
                  {candidate.candidateShort}
                </code>
              ) : null}
              <span className="text-ui-xs text-foreground-subtle">
                {intl.formatMessage(
                  { id: "roundtable.integration.baseCommit" },
                  { commit: candidate.baseShort },
                )}
              </span>
              {candidate.reworkAttempt > 0 ? (
                <span className="text-ui-xs text-foreground-subtle">
                  {intl.formatMessage(
                    { id: "roundtable.integration.reworkAttempt" },
                    { count: candidate.reworkAttempt },
                  )}
                </span>
              ) : null}
            </div>
            {candidate.conflictPaths.length > 0 ? (
              <div className="flex flex-col gap-1">
                <span className="text-ui-xs text-warning">
                  {intl.formatMessage({ id: "roundtable.integration.conflictPaths" })}
                </span>
                <ul className="flex flex-col gap-0.5">
                  {candidate.conflictPaths.map((conflictPath) => (
                    <li key={conflictPath}>
                      <code className="break-all font-mono text-ui-xs text-foreground-subtle">
                        {conflictPath}
                      </code>
                    </li>
                  ))}
                </ul>
              </div>
            ) : null}
          </div>
        ) : null}

        <div className="flex flex-col gap-1">
          <span className="text-ui-xs font-medium text-foreground-subtle">
            {intl.formatMessage({ id: "roundtable.landing.heading" })}
          </span>
          {landing ? (
            <div className="flex flex-col gap-1">
              <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                <IntegrationBadge labelId={landing.statusLabelId} tone={landing.statusTone} />
                <code
                  className="break-all rounded bg-surface px-1.5 py-0.5 font-mono text-ui-xs text-foreground-subtle"
                  title={landing.targetBranch}
                >
                  {landing.targetBranch}
                </code>
                {landing.beforeShort || landing.afterShort ? (
                  <span className="font-mono text-ui-xs text-foreground-subtle">
                    {landing.beforeShort ?? "—"} → {landing.afterShort ?? "—"}
                  </span>
                ) : null}
                {landing.attempts > 0 ? (
                  <span className="text-ui-xs text-foreground-subtle">
                    {intl.formatMessage(
                      { id: "roundtable.landing.attempts" },
                      { count: landing.attempts },
                    )}
                  </span>
                ) : null}
              </div>
              {landing.authorization ? (
                <p className="text-ui-xs text-foreground-subtle">
                  {intl.formatMessage(
                    { id: "roundtable.landing.authorizationInfo" },
                    {
                      authVersion: landing.authorization.authVersion,
                      base: landing.authorization.expectedBaseShort,
                    },
                  )}
                </p>
              ) : null}
              {blockedReasonText || resultText ? (
                <p className="break-words text-ui-sm text-warning">
                  {blockedReasonText ?? resultText}
                </p>
              ) : null}
            </div>
          ) : (
            <p className="text-ui-sm text-foreground-subtle">
              {intl.formatMessage({ id: "roundtable.landing.empty" })}
            </p>
          )}
        </div>

        {hasActions ? (
          <div className="flex flex-wrap items-center gap-1.5">
            {showAuthorize ? (
              <Button type="button" size="sm" onClick={() => setDialog("authorize")}>
                {intl.formatMessage({ id: "roundtable.integration.action.authorize" })}
              </Button>
            ) : null}
            {showRevoke ? (
              <Button type="button" size="sm" variant="outline" onClick={() => setDialog("revoke")}>
                {intl.formatMessage({ id: "roundtable.integration.action.revoke" })}
              </Button>
            ) : null}
            {showDecide ? (
              <Button type="button" size="sm" variant="outline" onClick={() => setDialog("decide")}>
                {intl.formatMessage({ id: "roundtable.integration.action.decide" })}
              </Button>
            ) : null}
            {showCancel ? (
              <Button
                type="button"
                size="sm"
                variant="outline"
                className="text-danger"
                onClick={() => setDialog("cancel")}
              >
                {intl.formatMessage({ id: "roundtable.integration.action.cancel" })}
              </Button>
            ) : null}
          </div>
        ) : null}
      </div>

      {dialog === "authorize" && view.authorizationRequest ? (
        <RoundtableAuthorizeLandingDialog
          workspaceKey={workspaceKey}
          services={services}
          group={group}
          request={view.authorizationRequest}
          onClose={() => setDialog(null)}
        />
      ) : null}
      {dialog === "revoke" ? (
        <RoundtableRevokeLandingDialog
          workspaceKey={workspaceKey}
          services={services}
          group={group}
          planId={view.planId}
          onClose={() => setDialog(null)}
        />
      ) : null}
      {dialog === "decide" ? (
        <RoundtableConflictDecisionDialog
          workspaceKey={workspaceKey}
          services={services}
          group={group}
          planId={view.planId}
          onClose={() => setDialog(null)}
        />
      ) : null}
      {dialog === "cancel" ? (
        <RoundtableCancelIntegrationDialog
          workspaceKey={workspaceKey}
          services={services}
          group={group}
          planId={view.planId}
          onClose={() => setDialog(null)}
        />
      ) : null}
    </>
  );
}
