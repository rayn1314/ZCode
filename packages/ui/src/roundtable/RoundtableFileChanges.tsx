import { Button } from "@/components/ui/button.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import type { CoordinationWorktreeFile, RoundtableFileChangesState } from "./contract.js";

function getWorktreeLeaf(worktreePath: string): string {
  return worktreePath.split(/[\\/]/u).filter(Boolean).pop() ?? worktreePath;
}

export function RoundtableFileChanges({
  state,
  retry,
  sessionTitleById,
  onOpenFile,
}: {
  state: RoundtableFileChangesState;
  retry: () => void;
  sessionTitleById: ReadonlyMap<string, string>;
  onOpenFile: (worktreePath: string, file: CoordinationWorktreeFile) => void;
}) {
  const { intl } = useZCodeIntl();

  if (state.status === "loading" || state.status === "idle") {
    return (
      <div className="flex flex-col gap-2 px-1 py-1" aria-hidden="true">
        <div className="h-4 w-2/3 animate-pulse rounded bg-surface" />
        <div className="h-4 w-1/2 animate-pulse rounded bg-surface" />
        <div className="h-4 w-3/4 animate-pulse rounded bg-surface" />
      </div>
    );
  }

  if (state.status === "error" && state.worktrees.length === 0) {
    return (
      <div className="flex items-center justify-between gap-2 rounded-lg border border-border px-2.5 py-2">
        <span className="text-ui-sm text-danger">
          {intl.formatMessage({ id: "roundtable.files.error" })}
        </span>
        <Button type="button" size="sm" variant="outline" onClick={retry}>
          {intl.formatMessage({ id: "roundtable.action.retry" })}
        </Button>
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-2">
      {state.status === "error" ? (
        <div className="flex items-center justify-between gap-2 rounded-lg border border-border px-2.5 py-1.5">
          <span className="text-ui-sm text-danger">
            {intl.formatMessage({ id: "roundtable.files.error" })}
          </span>
          <Button type="button" size="sm" variant="outline" onClick={retry}>
            {intl.formatMessage({ id: "roundtable.action.retry" })}
          </Button>
        </div>
      ) : null}

      {state.worktrees.length === 0 ? (
        <p className="px-1 py-1 text-ui-sm text-foreground-subtle">
          {intl.formatMessage({ id: "roundtable.files.empty" })}
        </p>
      ) : (
        state.worktrees.map((worktree) => {
          const memberNames = worktree.sessionIds.map(
            (sessionId) => sessionTitleById.get(sessionId) ?? sessionId.slice(0, 8),
          );
          const label = worktree.shared
            ? intl.formatMessage({ id: "roundtable.files.sharedWorktree" })
            : getWorktreeLeaf(worktree.worktreePath);
          return (
            <div
              key={worktree.worktreePath}
              className="rounded-lg border border-border bg-background"
            >
              <div className="flex min-w-0 items-center gap-1.5 border-b border-border px-2.5 py-1.5">
                <span
                  className="min-w-0 truncate text-ui-sm font-medium text-foreground"
                  title={worktree.worktreePath}
                >
                  {label}
                </span>
                {worktree.shared ? (
                  <span className="shrink-0 rounded bg-surface px-1.5 py-0.5 text-ui-xs text-foreground-subtle">
                    {intl.formatMessage({ id: "roundtable.files.sharedTag" })}
                  </span>
                ) : memberNames.length > 0 ? (
                  <span className="min-w-0 flex-1 truncate text-ui-xs text-foreground-subtle">
                    {memberNames.join("、")}
                  </span>
                ) : null}
              </div>
              {!worktree.available ? (
                <div className="flex items-center justify-between gap-2 px-2.5 py-2">
                  <span className="text-ui-sm text-foreground-subtle">
                    {worktree.unavailableReason === "not_git"
                      ? intl.formatMessage({ id: "roundtable.files.notGit" })
                      : intl.formatMessage({ id: "roundtable.files.error" })}
                  </span>
                  {worktree.unavailableReason !== "not_git" ? (
                    <Button type="button" size="sm" variant="outline" onClick={retry}>
                      {intl.formatMessage({ id: "roundtable.action.retry" })}
                    </Button>
                  ) : null}
                </div>
              ) : worktree.files.length === 0 ? (
                <p className="px-2.5 py-2 text-ui-sm text-foreground-subtle">
                  {intl.formatMessage({ id: "roundtable.files.worktreeEmpty" })}
                </p>
              ) : (
                <ul className="flex flex-col p-1">
                  {worktree.files.map((file) => {
                    const conflict = worktree.conflictPaths.includes(file.path);
                    return (
                      <li key={`${file.path}:${file.status}`}>
                        <button
                          type="button"
                          onClick={() => onOpenFile(worktree.worktreePath, file)}
                          className="flex w-full min-w-0 items-center gap-1.5 rounded-md px-1.5 py-1 text-left transition-colors hover:bg-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-input-border-focused"
                          title={file.path}
                        >
                          <span className="min-w-0 flex-1 truncate text-ui-sm text-foreground">
                            {file.path}
                          </span>
                          {conflict ? (
                            <span className="shrink-0 rounded bg-warning/15 px-1.5 py-0.5 text-ui-xs text-warning">
                              {intl.formatMessage({ id: "roundtable.files.possibleConflict" })}
                            </span>
                          ) : null}
                          <span className="shrink-0 rounded bg-surface px-1.5 py-0.5 text-ui-xs text-foreground-subtle">
                            {file.status}
                          </span>
                          {(file.added ?? 0) > 0 || (file.removed ?? 0) > 0 ? (
                            <span className="shrink-0 font-mono text-ui-xs text-foreground-subtle">
                              <span className="text-success">+{file.added ?? 0}</span>{" "}
                              <span className="text-danger">-{file.removed ?? 0}</span>
                            </span>
                          ) : null}
                        </button>
                      </li>
                    );
                  })}
                </ul>
              )}
            </div>
          );
        })
      )}
    </div>
  );
}
