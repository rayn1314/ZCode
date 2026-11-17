// 「复制到环境…」：全局档按环境（host 数据根）各存一份，所以跨环境复用只有显式复制这一条路。
// 复制的正文从**源环境**的 `workflows/get` 逐字节搬来（不经模型重写，避免语义漂移），到目标环境
// 走 `workflows/save` 的 `script` 变体：名字/覆盖/类型检查仍是 agent 侧那一套，GUI 不重复实现。
//
// 目标环境在这一个组件里解析服务：一次只有一个选中项，正好是一条 `useWorkspaceServicesResolution`
// （组件里的 hook 不能按环境循环调用，组列表里的每环境解析则各自在自己组里做）。
import { useEffect, useMemo, useState } from "react";
import type { IZCodeAgentService, ZCodeAgentSavedWorkflowTarget } from "@zcode/services";
import {
  TID_WORKFLOW_COPY_DIALOG,
  TID_WORKFLOW_COPY_DIALOG_ERROR,
  TID_WORKFLOW_COPY_DIALOG_SUBMIT,
  TID_WORKFLOW_COPY_DIALOG_TARGET,
} from "@zcode/shared";
import { Button } from "@/components/ui/button.js";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog.js";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select.js";
import { Spinner } from "@/components/ui/spinner.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import { logger } from "@/logger.js";
import { useWorkspaceServicesResolution } from "@/hooks/useWorkspaceServices.js";
import {
  savedWorkflowEnvRouteProject,
  type SavedWorkflowEnvironment,
} from "@/settings/saved-workflows/savedWorkflowEnvironments.js";

/** 源环境：正文与元数据从这一侧读（组自己的 target 与 service）。 */
export interface SavedWorkflowCopySource {
  agentService: IZCodeAgentService;
  target: ZCodeAgentSavedWorkflowTarget;
}

interface SavedWorkflowCopyDialogProps {
  open: boolean;
  /** 被复制的工作流名；null 时窗口内容不成立（调用方同时把 open 置 false）。 */
  entryName: string | null;
  source: SavedWorkflowCopySource | null;
  /** 其它环境（已排除源环境；每项都至少有可路由的项目）。 */
  environments: readonly SavedWorkflowEnvironment[];
  onOpenChange: (open: boolean) => void;
  onCopied: (envLabel: string) => void;
}

export function SavedWorkflowCopyDialog({
  open,
  entryName,
  source,
  environments,
  onOpenChange,
  onCopied,
}: SavedWorkflowCopyDialogProps) {
  const { intl } = useZCodeIntl();
  const [hostId, setHostId] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // 选择保留策略与移动窗一致：仍有效的选择留着，否则回落到首个候选。
  useEffect(() => {
    setHostId((current) =>
      environments.some((env) => env.hostId === current)
        ? current
        : (environments[0]?.hostId ?? null),
    );
  }, [environments]);

  // 换目标就是换一次落点：上一次的失败文案不再成立。
  useEffect(() => {
    if (open) setError(null);
  }, [hostId, open]);

  const selected = useMemo(
    () => environments.find((env) => env.hostId === hostId) ?? null,
    [environments, hostId],
  );
  const route = selected ? savedWorkflowEnvRouteProject(selected) : null;
  const resolution = useWorkspaceServicesResolution(
    route?.workspacePath ?? null,
    route?.remoteSessionId ?? null,
    route?.workspaceIdentity ?? null,
  );

  const noTargets = environments.length === 0;
  const targetReady = selected !== null && route !== null && resolution.rpcReady;
  const canSubmit = !noTargets && targetReady && !busy && entryName !== null && source !== null;

  const handleSubmit = async () => {
    if (!canSubmit || !selected || !route || !source || entryName === null) return;
    setBusy(true);
    setError(null);
    try {
      const detail = await source.agentService.getSavedWorkflow({
        ...source.target,
        name: entryName,
      });
      if (!detail.ok) {
        setError(
          intl.formatMessage(
            { id: "workflows.hub.copy.readFailed" },
            { reason: intl.formatMessage({ id: `workflows.hub.reason.${detail.reason}` }) },
          ),
        );
        return;
      }
      // 目标环境：workspace 坐标既是路由载体也是落点（CLI 对 `global` 固定写自己数据根）。
      const written = await resolution.services.zcodeAgentService.saveSavedWorkflowFromRun({
        scope: "global",
        workspacePath: route.workspacePath,
        ...(route.workspaceIdentity ? { workspaceIdentity: route.workspaceIdentity } : {}),
        ...(route.remoteSessionId ? { remoteSessionId: route.remoteSessionId } : {}),
        script: detail.script,
        meta: detail.meta,
        name: entryName,
      });
      if (!written.ok) {
        setError(
          intl.formatMessage(
            {
              id:
                written.reason === "target_exists"
                  ? "workflows.hub.copy.targetExists"
                  : "workflows.hub.copy.failed",
            },
            { reason: intl.formatMessage({ id: `workflows.hub.reason.${written.reason}` }) },
          ),
        );
        return;
      }
      onCopied(selected.label);
    } catch (caught) {
      const message = caught instanceof Error ? caught.message : String(caught);
      logger.warn("[SavedWorkflows] 复制工作流失败", { name: entryName, error: message });
      setError(intl.formatMessage({ id: "workflows.hub.copy.failed" }, { reason: message }));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-[480px]" data-testid={TID_WORKFLOW_COPY_DIALOG}>
        <DialogHeader>
          <DialogTitle>{intl.formatMessage({ id: "workflows.hub.copy.title" })}</DialogTitle>
          {entryName ? (
            <DialogDescription>
              {intl.formatMessage({ id: "workflows.hub.launch.title" }, { name: entryName })}
            </DialogDescription>
          ) : null}
        </DialogHeader>
        <form
          className="flex flex-col gap-4"
          onSubmit={(event) => {
            event.preventDefault();
            void handleSubmit();
          }}
        >
          <div className="flex flex-col gap-1.5">
            <span className="text-ui-base font-medium text-foreground">
              {intl.formatMessage({ id: "workflows.hub.copy.targetLabel" })}
            </span>
            {noTargets ? (
              <p className="text-ui-sm text-foreground-subtle">
                {intl.formatMessage({ id: "workflows.hub.copy.noTarget" })}
              </p>
            ) : (
              <Select value={hostId ?? undefined} onValueChange={setHostId}>
                <SelectTrigger data-testid={TID_WORKFLOW_COPY_DIALOG_TARGET}>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {environments.map((env) => {
                    const disabled = savedWorkflowEnvRouteProject(env) === null;
                    return (
                      <SelectItem key={env.hostId} value={env.hostId} disabled={disabled}>
                        {disabled
                          ? `${env.label} · ${intl.formatMessage({ id: "workflows.hub.launch.targetOffline" })}`
                          : env.label}
                      </SelectItem>
                    );
                  })}
                </SelectContent>
              </Select>
            )}
            <p className="text-ui-sm text-foreground-subtle">
              {intl.formatMessage({ id: "workflows.hub.copy.hint" })}
            </p>
            {!noTargets && selected && route && !resolution.rpcReady ? (
              <p className="text-ui-sm text-foreground-subtle">
                {intl.formatMessage({ id: "workflows.hub.global.env.offlineHint" })}
              </p>
            ) : null}
          </div>
          {error ? (
            <p className="text-ui-sm text-destructive" data-testid={TID_WORKFLOW_COPY_DIALOG_ERROR}>
              {error}
            </p>
          ) : null}
          <DialogFooter>
            <Button type="button" variant="outline" size="lg" onClick={() => onOpenChange(false)}>
              {intl.formatMessage({ id: "workflows.hub.launch.cancel" })}
            </Button>
            <Button
              type="submit"
              size="lg"
              data-icon="inline-start"
              data-testid={TID_WORKFLOW_COPY_DIALOG_SUBMIT}
              disabled={!canSubmit}
            >
              {busy ? <Spinner className="size-4" /> : null}
              {intl.formatMessage({
                id: busy ? "workflows.hub.copy.copying" : "workflows.hub.copy.submit",
              })}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
