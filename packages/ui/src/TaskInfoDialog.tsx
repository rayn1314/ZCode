// 「会话信息」弹窗：会话菜单里四条复制项的合并落点。
//
// 路径类字段依赖按会话解析的 RPC，不能复用菜单瞬间的快照——菜单一关原列表就停止探测，
// 因此弹窗按请求自行读取（spec: packages/ui/spec/task-info-dialog.md）。
import { useCallback, useEffect, useRef, useState } from "react";
import { CheckIcon, CopyIcon } from "lucide-react";
import { Button } from "@/components/ui/button.js";
import { cn } from "@/components/lib/utils.js";
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog.js";
import { toast } from "@/components/ui/toast.js";
import { useTaskNativeSessionLogFile } from "@/hooks/useTaskNativeSessionLogFile.js";
import { useTaskSessionFilePath } from "@/hooks/useTaskSessionFilePath.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import { logger } from "@/logger.js";
import { useTaskInfoDialogStore, type TaskInfoDialogRequest } from "@/store/taskInfoDialogStore.js";

type InfoRowState =
  | { status: "ready"; value: string }
  | { status: "loading" }
  | { status: "unavailable" }
  | { status: "error" };

/** 路径读取状态 → 弹窗行状态：加载中不报错，失败优先于空值，空值才叫不可用。 */
export function toInfoRowState(state: {
  loading: boolean;
  path: string | null;
  error: string | null;
}): InfoRowState {
  if (state.loading) return { status: "loading" };
  if (state.error) return { status: "error" };
  if (!state.path) return { status: "unavailable" };
  return { status: "ready", value: state.path };
}

function CopyValueButton({ value, label }: { value: string | null; label: string }) {
  const { intl } = useZCodeIntl();
  const [copied, setCopied] = useState(false);
  const timeoutRef = useRef<number | undefined>(undefined);

  useEffect(
    () => () => {
      window.clearTimeout(timeoutRef.current);
    },
    [],
  );

  const handleCopy = useCallback(async () => {
    if (!value) return;
    try {
      await navigator.clipboard.writeText(value);
      setCopied(true);
      window.clearTimeout(timeoutRef.current);
      timeoutRef.current = window.setTimeout(() => setCopied(false), 1500);
      toast(intl.formatMessage({ id: "taskInfo.copied" }, { label }));
    } catch (error) {
      logger.warn("[TaskInfoDialog] 复制文本失败", {
        label,
        error: error instanceof Error ? error.message : String(error),
      });
      toast(intl.formatMessage({ id: "taskInfo.copyFailed" }));
    }
  }, [intl, label, value]);

  const Icon = copied ? CheckIcon : CopyIcon;
  const copyLabel = intl.formatMessage({ id: "taskInfo.copy" });

  return (
    <Button
      aria-label={`${copyLabel}${label}`}
      className="size-6 shrink-0"
      disabled={!value}
      onClick={() => void handleCopy()}
      size="icon-sm"
      title={copyLabel}
      type="button"
      variant="ghost"
    >
      <Icon />
    </Button>
  );
}

/**
 * 全局宿主：挂在 RootShell，三处任务菜单共用一个弹窗实例。
 * 多窗口各自持有自己的 RootShell，因此不会互相串开。
 */
export function TaskInfoDialogHost() {
  const pending = useTaskInfoDialogStore((state) => state.pending);
  if (!pending) return null;
  // 换目标会话即重置内部读取状态，避免把上一个会话的路径带到这一次。
  return <TaskInfoDialog key={`${pending.workspacePath}::${pending.taskId}`} request={pending} />;
}

function TaskInfoDialog({ request }: { request: TaskInfoDialogRequest }) {
  const { intl } = useZCodeIntl();
  const close = useTaskInfoDialogStore((state) => state.close);
  const taskSessionFile = useTaskSessionFilePath(
    request.workspacePath,
    request.taskId,
    request.workspaceIdentity,
  );
  const taskNativeSessionLogFile = useTaskNativeSessionLogFile(
    request.workspacePath,
    request.taskId,
    request.provider ?? null,
    request.workspaceIdentity,
  );

  const rows: Array<{ key: string; labelId: string; state: InfoRowState }> = [
    {
      key: "workspacePath",
      labelId: "taskInfo.workspacePath",
      state: { status: "ready", value: request.workspacePath },
    },
    { key: "taskPath", labelId: "taskInfo.taskPath", state: toInfoRowState(taskSessionFile) },
    {
      key: "logPath",
      labelId: "taskInfo.logPath",
      state: toInfoRowState(taskNativeSessionLogFile),
    },
    {
      key: "sessionId",
      labelId: "taskInfo.sessionId",
      state: { status: "ready", value: request.taskId },
    },
  ];

  const rowText = (state: InfoRowState): string => {
    switch (state.status) {
      case "ready":
        return state.value;
      case "loading":
        return intl.formatMessage({ id: "taskInfo.loading" });
      case "unavailable":
        return intl.formatMessage({ id: "taskInfo.unavailable" });
      case "error":
        return intl.formatMessage({ id: "taskInfo.readFailed" });
    }
  };

  return (
    <Dialog
      open
      onOpenChange={(nextOpen) => {
        if (!nextOpen) close();
      }}
    >
      <DialogContent className="max-w-lg" data-testid="task-info-dialog">
        <DialogHeader>
          <DialogTitle>{intl.formatMessage({ id: "taskInfo.title" })}</DialogTitle>
          <DialogDescription className="truncate">
            {request.title ?? intl.formatMessage({ id: "taskInfo.subtitleFallback" })}
          </DialogDescription>
        </DialogHeader>
        <div className="flex flex-col gap-3">
          {rows.map((row) => {
            const label = intl.formatMessage({ id: row.labelId });
            const ready = row.state.status === "ready";
            return (
              <div className="flex flex-col gap-1.5" key={row.key}>
                <div className="flex items-center justify-between gap-2">
                  <span className="font-medium text-ui-xs text-foreground-subtle">{label}</span>
                  <CopyValueButton
                    label={label}
                    value={row.state.status === "ready" ? row.state.value : null}
                  />
                </div>
                <div className="rounded-md border border-border bg-muted/40 px-2 py-1.5">
                  <span
                    className={cn(
                      "block break-all font-mono text-ui-xs leading-5",
                      ready ? "text-foreground" : "text-muted-foreground",
                    )}
                  >
                    {rowText(row.state)}
                  </span>
                </div>
              </div>
            );
          })}
        </div>
        <DialogFooter>
          <DialogClose asChild>
            <Button size="lg" variant="outline">
              {intl.formatMessage({ id: "common.close" })}
            </Button>
          </DialogClose>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
