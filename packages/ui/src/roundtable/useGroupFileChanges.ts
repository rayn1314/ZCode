import { useCallback, useEffect, useRef, useState } from "react";
import type { RoundtableFileChangesState, RoundtableServiceAccessor } from "./contract.js";
import { analyzeWorktreeChanges } from "./pure.js";

const FILE_CHANGES_POLL_MS = 5_000;

/** 读取圆桌文件变更：按工作树分组并检测跨工作树同路径冲突；页面可见时低频刷新。 */
export function useRoundtableGroupFileChanges(params: {
  services?: RoundtableServiceAccessor | null;
  groupId: string;
  enabled?: boolean;
}): RoundtableFileChangesState & { retry: () => void } {
  const { services, groupId, enabled = true } = params;
  const [state, setState] = useState<RoundtableFileChangesState>({
    status: "idle",
    worktrees: [],
    error: null,
  });
  const requestIdRef = useRef(0);
  const hasDataRef = useRef(false);

  const load = useCallback(async () => {
    const service = services?.sessionCoordinationService;
    if (!enabled || !groupId) {
      setState({ status: "idle", worktrees: [], error: null });
      return;
    }
    if (!service || typeof service.getGroupFileChanges !== "function") {
      setState({ status: "error", worktrees: [], error: "roundtable.files.unavailable" });
      return;
    }
    const requestId = ++requestIdRef.current;
    setState((previous) => ({
      ...previous,
      status: hasDataRef.current ? previous.status : "loading",
    }));
    try {
      const result = await service.getGroupFileChanges({ groupId });
      if (requestIdRef.current !== requestId) return;
      hasDataRef.current = true;
      setState({
        status: "ready",
        worktrees: analyzeWorktreeChanges(result.worktrees),
        error: null,
      });
    } catch (error) {
      if (requestIdRef.current !== requestId) return;
      setState((previous) => ({
        status: "error",
        worktrees: previous.worktrees,
        error: error instanceof Error && error.message ? error.message : "roundtable.files.error",
      }));
    }
  }, [enabled, groupId, services]);

  useEffect(() => {
    if (!enabled || !groupId) {
      setState({ status: "idle", worktrees: [], error: null });
      hasDataRef.current = false;
      return;
    }
    hasDataRef.current = false;
    setState({ status: "loading", worktrees: [], error: null });
    void load();
    const timer = setInterval(() => {
      if (typeof document !== "undefined" && document.visibilityState !== "visible") return;
      void load();
    }, FILE_CHANGES_POLL_MS);
    return () => {
      clearInterval(timer);
      requestIdRef.current += 1;
    };
  }, [enabled, groupId, load]);

  return { ...state, retry: () => void load() };
}
