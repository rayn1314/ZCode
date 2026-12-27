import { useEffect, useState } from "react";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog.js";
import { DiffViewer } from "@/components/ui/diff-viewer.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import { useZCodeStoreWithDefault } from "@/store/StoreProvider.js";
import { useResolvedTheme } from "@/useTheme.js";
import type { CoordinationWorktreeFile, RoundtableServiceAccessor } from "./contract.js";

type DiffPayload = {
  availability: string;
  patch: string | null;
  beforeContent: string | null;
  afterContent: string | null;
};

async function loadFileDiff(
  services: RoundtableServiceAccessor | null | undefined,
  worktreePath: string,
  file: CoordinationWorktreeFile,
): Promise<DiffPayload> {
  const gitService = services?.gitService;
  if (!gitService) throw new Error("git service unavailable");
  const unstaged = await gitService.getDiff({
    workspacePath: worktreePath,
    path: file.path,
    sourceId: "unstaged",
  });
  if (unstaged.availability !== "unavailable" || unstaged.patch || unstaged.afterContent) {
    return unstaged;
  }
  const staged = await gitService.getDiff({
    workspacePath: worktreePath,
    path: file.path,
    staged: true,
    sourceId: "staged",
  });
  if (staged.availability !== "unavailable" || staged.patch || staged.afterContent) {
    return staged;
  }
  return unstaged;
}

/** 按工作树目录查询只读 diff（不切换全局 Git 侧栏，不修改工作区）。 */
export function RoundtableFileDiffDialog({
  services,
  worktreePath,
  file,
  onClose,
}: {
  services?: RoundtableServiceAccessor | null;
  worktreePath: string;
  file: CoordinationWorktreeFile;
  onClose: () => void;
}) {
  const { intl } = useZCodeIntl();
  const theme = useZCodeStoreWithDefault((state) => state.theme, "system");
  const resolvedTheme = useResolvedTheme(theme);
  const [status, setStatus] = useState<"loading" | "ready" | "error">("loading");
  const [diff, setDiff] = useState<DiffPayload | null>(null);

  useEffect(() => {
    let cancelled = false;
    setStatus("loading");
    setDiff(null);
    void loadFileDiff(services, worktreePath, file)
      .then((result) => {
        if (cancelled) return;
        setDiff(result);
        setStatus("ready");
      })
      .catch(() => {
        if (!cancelled) setStatus("error");
      });
    return () => {
      cancelled = true;
    };
  }, [file, services, worktreePath]);

  const hasPatch = Boolean(diff?.patch);
  const hasContents =
    diff &&
    (diff.beforeContent !== null || diff.afterContent !== null) &&
    diff.availability !== "binary";

  return (
    <Dialog
      open
      onOpenChange={(next) => {
        if (!next) onClose();
      }}
    >
      <DialogContent className="flex max-h-[86dvh] w-[min(92vw,960px)] max-w-4xl flex-col gap-2 overflow-hidden p-4">
        <DialogHeader>
          <DialogTitle className="truncate" title={file.path}>
            {file.path}
          </DialogTitle>
          <DialogDescription className="truncate" title={worktreePath}>
            {intl.formatMessage(
              { id: "roundtable.files.diffSubtitle" },
              { worktree: worktreePath },
            )}
          </DialogDescription>
        </DialogHeader>
        <div className="min-h-0 flex-1 overflow-auto rounded-lg border border-border bg-background">
          {status === "loading" ? (
            <div className="flex flex-col gap-2 p-4" aria-hidden="true">
              <div className="h-4 w-1/2 animate-pulse rounded bg-surface" />
              <div className="h-4 w-4/5 animate-pulse rounded bg-surface" />
              <div className="h-4 w-2/3 animate-pulse rounded bg-surface" />
            </div>
          ) : status === "error" ? (
            <p role="alert" className="p-4 text-ui-sm text-danger">
              {intl.formatMessage({ id: "roundtable.files.diffError" })}
            </p>
          ) : hasPatch && diff?.patch ? (
            <DiffViewer
              patch={diff.patch}
              themeType={resolvedTheme}
              fontSizePx={12}
              className="max-h-[68dvh] overflow-auto"
            />
          ) : hasContents && diff ? (
            <DiffViewer
              oldFile={{ name: file.path, contents: diff.beforeContent ?? "" }}
              newFile={{ name: file.path, contents: diff.afterContent ?? "" }}
              themeType={resolvedTheme}
              fontSizePx={12}
              className="max-h-[68dvh] overflow-auto"
            />
          ) : (
            <p role="status" className="p-4 text-ui-sm text-foreground-subtle">
              {intl.formatMessage({ id: "roundtable.files.diffUnavailable" })}
            </p>
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}
