import { useRef, useState } from "react";
import { CircleCheck, TriangleAlert } from "lucide-react";
import { Button } from "@/components/ui/button.js";
import { cn } from "@/components/lib/utils.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import {
  getRoundtableExecutionControlService,
  type CoordinationGroupPublic,
  type RoundtableServiceAccessor,
} from "./contract.js";
import {
  resolveRoundtableCheckConfigStateTone,
  type RoundtableCheckConfigTone,
  type RoundtableExecutionView,
} from "./executionPure.js";
import { formatRoundtableCheckConfigError } from "./errorIds.js";
import { approveRoundtableCheckConfig } from "./operations.js";
import { requestRoundtableRefresh } from "./useRoundtableProjectSync.js";

function checkConfigToneClass(tone: RoundtableCheckConfigTone): string {
  switch (tone) {
    case "success":
      return "bg-success-surface text-success-surface-foreground";
    case "danger":
      return "bg-destructive-surface text-destructive-surface-foreground";
    default:
      return "bg-warning-surface text-warning-surface-foreground";
  }
}

/**
 * C 阶段「执行与验收」面板：
 * - 展示执行能力降级（隔离不可用时明确提示「当前环境只能协调，不能自动执行命令」）；
 * - 展示门禁状态（缺少验收规则 / 检查配置无效 / 待复核 / 已批准）；
 * - 待复核且当前版本指纹存在、具备写权限、Host 支持 approveCheckConfig 时提供人类「批准此配置」入口。
 */
export function RoundtableExecutionPanel({
  workspaceKey,
  services,
  group,
  view,
  canManage,
}: {
  workspaceKey: string;
  services?: RoundtableServiceAccessor | null;
  group: CoordinationGroupPublic;
  view: RoundtableExecutionView;
  /** 当前桌允许写操作（能力可用、未断线、未结束）；只读时只展示状态不显示批准按钮。 */
  canManage: boolean;
}) {
  const { intl } = useZCodeIntl();
  const [approving, setApproving] = useState(false);
  const [approveError, setApproveError] = useState<string | null>(null);
  // 同一事件循环内的连点早于 setState 提交，用 ref 保证批准只提交一次。
  const approvingRef = useRef(false);
  const executionService = getRoundtableExecutionControlService(services);
  const availabilityLabelId = view.degradationReasonId ?? "roundtable.execution.available";
  const checkConfigTone = resolveRoundtableCheckConfigStateTone(view.checkConfig.state);
  const showApproveButton = view.checkConfig.canApprove && canManage && executionService !== null;

  const handleApprove = async () => {
    if (approvingRef.current) return;
    const version = view.checkConfig.currentVersion;
    if (!version) return;
    if (!executionService) {
      setApproveError(intl.formatMessage({ id: "roundtable.capability.unsupported" }));
      return;
    }
    approvingRef.current = true;
    setApproving(true);
    setApproveError(null);
    try {
      await approveRoundtableCheckConfig({
        service: executionService,
        groupId: group.groupId,
        version,
      });
      requestRoundtableRefresh(workspaceKey);
    } catch (error) {
      setApproveError(formatRoundtableCheckConfigError(intl, error));
    } finally {
      approvingRef.current = false;
      setApproving(false);
    }
  };

  return (
    <div
      className="flex flex-col gap-2 rounded-lg border border-border bg-background px-2.5 py-2"
      data-roundtable-execution-panel
      data-execution-available={view.available ? "true" : "false"}
    >
      <div className="flex items-start gap-1.5">
        {view.available ? (
          <CircleCheck className="mt-0.5 size-3.5 shrink-0 text-success" aria-hidden="true" />
        ) : (
          <TriangleAlert className="mt-0.5 size-3.5 shrink-0 text-warning" aria-hidden="true" />
        )}
        <span
          className={cn(
            "min-w-0 flex-1 break-words text-ui-sm",
            view.available ? "text-foreground-subtle" : "text-warning",
          )}
        >
          {intl.formatMessage({ id: availabilityLabelId })}
        </span>
      </div>

      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 flex-wrap items-center gap-1.5">
          <span className="text-ui-sm text-foreground-subtle">
            {intl.formatMessage({ id: "roundtable.checkConfig.label" })}
          </span>
          <span
            className={cn(
              "rounded px-1.5 py-0.5 text-ui-xs font-medium",
              checkConfigToneClass(checkConfigTone),
            )}
          >
            {intl.formatMessage({ id: view.checkConfig.stateLabelId })}
          </span>
        </div>
        {showApproveButton ? (
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={approving}
            aria-busy={approving}
            onClick={() => void handleApprove()}
          >
            {approving
              ? intl.formatMessage({ id: "roundtable.checkConfig.approving" })
              : intl.formatMessage({ id: "roundtable.checkConfig.approve" })}
          </Button>
        ) : null}
      </div>

      {approveError ? (
        <p role="alert" className="break-words text-ui-sm text-danger">
          {approveError}
        </p>
      ) : null}
    </div>
  );
}
