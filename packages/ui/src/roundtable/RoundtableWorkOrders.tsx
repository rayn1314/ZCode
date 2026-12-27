import { useMemo, useState } from "react";
import { ChevronDown, ChevronRight, Copy } from "lucide-react";
import { Button } from "@/components/ui/button.js";
import { toast } from "@/components/ui/toast.js";
import { cn } from "@/components/lib/utils.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import type { CoordinationWorkOrderPublic, CoordinationWorkOrderStepPublic } from "./contract.js";
import {
  resolveRoundtableWorkOrderEvidenceId,
  resolveRoundtableWorkOrderKindId,
  resolveRoundtableWorkOrderStatusId,
  resolveRoundtableWorkOrderStatusTone,
  resolveRoundtableWorkOrderStepStatusId,
  resolveRoundtableWorkOrderStepStatusTone,
  sortRoundtableWorkOrders,
  type RoundtableWorkOrderTone,
} from "./executionPure.js";
import { resolveRoundtableWorkOrderCodeDetail } from "./errorIds.js";

function workOrderToneClass(tone: RoundtableWorkOrderTone): string {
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

/** 工单等待/结果原因的弱提示色调：失败用危险色，等待/待核实用警示色，其余保持次要文本。 */
function workOrderReasonToneClass(status: string): string {
  if (status === "failed") return "text-danger";
  if (status === "waiting_resource" || status === "needs_review") return "text-warning";
  return "text-foreground-subtle";
}

/** 单个步骤的证据行：状态、退出码、结果说明、摘要与可复制日志路径（默认折叠在工单内）。 */
function WorkOrderStepRow({
  step,
  onCopyLogPath,
}: {
  step: CoordinationWorkOrderStepPublic;
  onCopyLogPath: (logPath: string) => void;
}) {
  const { intl } = useZCodeIntl();
  const statusTone = resolveRoundtableWorkOrderStepStatusTone(step.status);
  const statusLabel = intl.formatMessage({
    id: resolveRoundtableWorkOrderStepStatusId(step.status),
  });
  const resultText = resolveRoundtableWorkOrderCodeDetail(intl, step.resultCode);
  const logPath = step.logPath?.trim();
  const label = step.label.trim() || `#${step.stepIndex + 1}`;
  const summary = step.summary?.trim();

  return (
    <li
      className="flex flex-col gap-1 rounded-md bg-surface px-2 py-1.5"
      data-roundtable-work-order-step={step.status}
    >
      <div className="flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-1">
        <span
          className="min-w-0 flex-1 break-words text-ui-sm font-medium text-foreground"
          title={label}
        >
          <span className="mr-1 tabular-nums text-foreground-subtle">{step.stepIndex + 1}.</span>
          {label}
        </span>
        <span className={cn("rounded px-1.5 py-0.5 text-ui-xs", workOrderToneClass(statusTone))}>
          {statusLabel}
        </span>
        {typeof step.exitCode === "number" ? (
          <span className="rounded bg-background px-1.5 py-0.5 font-mono text-ui-xs tabular-nums text-foreground-subtle">
            {intl.formatMessage(
              { id: "roundtable.workOrder.step.exitCode" },
              { code: step.exitCode },
            )}
          </span>
        ) : null}
      </div>
      {resultText ? (
        <p className="break-words text-ui-sm text-foreground-subtle">{resultText}</p>
      ) : null}
      {summary ? <p className="break-words text-ui-sm text-foreground-subtle">{summary}</p> : null}
      {logPath ? (
        <div className="flex min-w-0 items-center gap-1.5">
          <span
            className="min-w-0 flex-1 truncate font-mono text-ui-xs text-foreground-subtle"
            title={logPath}
          >
            {logPath}
          </span>
          <Button
            type="button"
            size="icon-xs"
            variant="ghost"
            aria-label={intl.formatMessage({ id: "roundtable.workOrder.step.copyLog" })}
            onClick={() => onCopyLogPath(logPath)}
          >
            <Copy className="size-3" aria-hidden="true" />
          </Button>
        </div>
      ) : null}
    </li>
  );
}

/**
 * C 阶段「工单进度」列表：
 * 默认只展示标题、类型、状态、等待/结果原因与步骤折叠入口；步骤证据（退出码、日志路径）收在二级展开里。
 * 状态与原因全部走 i18n；未知内部 code 不展示原文。
 */
export function RoundtableWorkOrders({
  workOrders,
}: {
  workOrders: readonly CoordinationWorkOrderPublic[];
}) {
  const { intl } = useZCodeIntl();
  const [expandedIds, setExpandedIds] = useState<ReadonlySet<string>>(() => new Set());
  const sorted = useMemo(() => sortRoundtableWorkOrders(workOrders), [workOrders]);

  const toggleExpanded = (workOrderId: string) => {
    setExpandedIds((previous) => {
      const next = new Set(previous);
      if (next.has(workOrderId)) next.delete(workOrderId);
      else next.add(workOrderId);
      return next;
    });
  };

  const copyLogPath = async (logPath: string) => {
    try {
      if (typeof navigator === "undefined" || !navigator.clipboard?.writeText) {
        throw new Error("clipboard_unavailable");
      }
      await navigator.clipboard.writeText(logPath);
      toast(intl.formatMessage({ id: "roundtable.workOrder.step.logCopied" }));
    } catch {
      toast(intl.formatMessage({ id: "roundtable.workOrder.step.logCopyFailed" }));
    }
  };

  if (sorted.length === 0) {
    return (
      <p className="px-1 py-1 text-ui-sm text-foreground-subtle">
        {intl.formatMessage({ id: "roundtable.workOrder.empty" })}
      </p>
    );
  }

  return (
    <ul className="flex flex-col gap-1.5">
      {sorted.map((workOrder) => {
        const expanded = expandedIds.has(workOrder.workOrderId);
        const statusTone = resolveRoundtableWorkOrderStatusTone(workOrder.status);
        const statusLabel = intl.formatMessage({
          id: resolveRoundtableWorkOrderStatusId(workOrder.status, workOrder.kind),
        });
        const evidenceId = resolveRoundtableWorkOrderEvidenceId(workOrder.evidenceKind);
        // 等待原因与结果码共用映射：优先 waitingReason（如 exit_78_unknown），未知 code 不展示原文。
        const codeReason =
          resolveRoundtableWorkOrderCodeDetail(intl, workOrder.waitingReason) ??
          resolveRoundtableWorkOrderCodeDetail(intl, workOrder.resultCode);
        const fallbackReasonId =
          workOrder.status === "waiting_resource"
            ? "roundtable.workOrder.reason.waiting"
            : workOrder.status === "failed"
              ? "roundtable.workOrder.result.failedHint"
              : workOrder.status === "needs_review"
                ? "roundtable.workOrder.result.needsReviewHint"
                : null;
        const reasonText =
          codeReason ?? (fallbackReasonId ? intl.formatMessage({ id: fallbackReasonId }) : null);
        const steps = workOrder.steps ?? [];

        return (
          <li
            key={workOrder.workOrderId}
            className="flex flex-col gap-1.5 rounded-lg border border-border bg-background px-2.5 py-2"
            data-roundtable-work-order={workOrder.status}
          >
            <div className="flex min-w-0 items-start gap-1.5">
              <span
                className="min-w-0 flex-1 break-words text-ui-base font-medium text-foreground"
                title={workOrder.title}
              >
                {workOrder.title}
              </span>
              <span
                className={cn(
                  "shrink-0 rounded px-1.5 py-0.5 text-ui-xs font-medium",
                  workOrderToneClass(statusTone),
                )}
              >
                {statusLabel}
              </span>
            </div>

            <div className="flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-1 text-ui-sm text-foreground-subtle">
              <span className="rounded bg-surface px-1.5 py-0.5 text-ui-xs text-foreground-subtle">
                {intl.formatMessage({ id: resolveRoundtableWorkOrderKindId(workOrder.kind) })}
              </span>
              {evidenceId ? (
                <span
                  className={cn(
                    "rounded px-1.5 py-0.5 text-ui-xs",
                    workOrder.evidenceKind === "check_passed"
                      ? "bg-success-surface text-success-surface-foreground"
                      : "bg-surface text-foreground-subtle",
                  )}
                >
                  {intl.formatMessage({ id: evidenceId })}
                </span>
              ) : null}
              {workOrder.attemptCount > 1 ? (
                <span>
                  {intl.formatMessage(
                    { id: "roundtable.workOrder.attemptCount" },
                    { count: workOrder.attemptCount },
                  )}
                </span>
              ) : null}
            </div>

            {reasonText ? (
              <p
                className={cn("break-words text-ui-sm", workOrderReasonToneClass(workOrder.status))}
              >
                {reasonText}
              </p>
            ) : null}

            {steps.length > 0 ? (
              <div className="flex min-w-0 flex-col gap-1">
                <button
                  type="button"
                  aria-expanded={expanded}
                  onClick={() => toggleExpanded(workOrder.workOrderId)}
                  className="flex w-fit items-center gap-1 rounded-sm text-left text-ui-sm text-foreground-subtle hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-input-border-focused"
                >
                  {expanded ? (
                    <ChevronDown className="size-3.5" aria-hidden="true" />
                  ) : (
                    <ChevronRight className="size-3.5" aria-hidden="true" />
                  )}
                  <span>
                    {intl.formatMessage(
                      {
                        id: expanded
                          ? "roundtable.workOrder.hideSteps"
                          : "roundtable.workOrder.showSteps",
                      },
                      { count: steps.length },
                    )}
                  </span>
                </button>
                {expanded ? (
                  <ol className="flex flex-col gap-1">
                    {steps.map((step) => (
                      <WorkOrderStepRow
                        key={`${step.runId}:${step.stepIndex}`}
                        step={step}
                        onCopyLogPath={(logPath) => void copyLogPath(logPath)}
                      />
                    ))}
                  </ol>
                ) : null}
              </div>
            ) : null}
          </li>
        );
      })}
    </ul>
  );
}
