import { useCallback, useEffect, useRef, useState } from "react";
import type {
  LedgerPriceSyncResult,
  LedgerSnapshot,
  LedgerSnapshotRequest,
  LedgerSource,
} from "@zcode/shared";
import { logger } from "@/logger.js";
import { useBaseWorkspaceServices } from "@/hooks/useWorkspaceServices.js";

export interface LedgerStatsState {
  snapshot: LedgerSnapshot | null;
  loading: boolean;
  error: string | null;
  /** 当前环境没有账本服务（Web / 无本机 Host），显示降级说明而不是报错。 */
  unavailable: boolean;
}

function getErrorMessage(error: unknown): string {
  if (error instanceof Error) {
    return error.message || error.name || String(error);
  }
  return String(error);
}

/**
 * 用量账本快照：请求状态 + 竞态防护。请求参数变化（筛选/范围/来源）时自动重拉。
 * 轮询与可见性判断由面板层负责，这里只负责单次拉取语义。
 *
 * `enabled=false` 时不自动读，供「先探测来源、勾选确认后再读取」的第一步使用；
 * 手动 refresh 同样受该开关约束。账本固定走本机 base host，不跟当前 workspace 漂移。
 */
export function useLedgerStats(
  request: LedgerSnapshotRequest,
  options: { enabled?: boolean } = {},
): {
  snapshot: LedgerSnapshot | null;
  loading: boolean;
  error: string | null;
  unavailable: boolean;
  refresh: () => Promise<void>;
  /** 手动同步价格基准；环境不支持时返回 null，由调用方降级提示。 */
  syncPrices: () => Promise<LedgerPriceSyncResult | null>;
} {
  const { usageLedgerService } = useBaseWorkspaceServices();
  const enabled = options.enabled ?? true;
  const [state, setState] = useState<LedgerStatsState>({
    snapshot: null,
    loading: false,
    error: null,
    unavailable: false,
  });
  const versionRef = useRef(0);
  const requestRef = useRef(request);
  requestRef.current = request;

  const fetchInternal = useCallback(async () => {
    if (!enabled) {
      return;
    }
    if (!usageLedgerService) {
      setState({ snapshot: null, loading: false, error: null, unavailable: true });
      return;
    }
    const version = versionRef.current + 1;
    versionRef.current = version;
    setState((current) => ({ ...current, loading: true, error: null }));
    try {
      const snapshot = await usageLedgerService.getLedgerSnapshot(requestRef.current);
      if (versionRef.current === version) {
        setState({ snapshot, loading: false, error: null, unavailable: false });
      }
    } catch (error) {
      if (versionRef.current !== version) {
        return;
      }
      logger.warn("[ledger] snapshot failed:", getErrorMessage(error));
      setState((current) => ({
        snapshot: current.snapshot,
        loading: false,
        error: getErrorMessage(error),
        unavailable: false,
      }));
    }
  }, [enabled, usageLedgerService]);

  const requestKey = JSON.stringify(request);
  useEffect(() => {
    if (!enabled) {
      return;
    }
    void fetchInternal();
  }, [enabled, fetchInternal, requestKey]);

  const syncPrices = useCallback(async (): Promise<LedgerPriceSyncResult | null> => {
    if (!usageLedgerService) {
      return null;
    }
    try {
      return await usageLedgerService.syncLedgerPrices();
    } catch (error) {
      logger.warn("[ledger] price sync failed:", getErrorMessage(error));
      return { ok: false, error: getErrorMessage(error) };
    }
  }, [usageLedgerService]);

  return {
    snapshot: state.snapshot,
    loading: state.loading,
    error: state.error,
    unavailable: state.unavailable,
    refresh: fetchInternal,
    syncPrices,
  };
}

export interface LedgerSourcesState {
  /** null = 尚未探测；数组 = 本次探测结果（可能为空）。 */
  sources: LedgerSource[] | null;
  loading: boolean;
  error: string | null;
  /** 当前环境没有账本服务，无法探测。 */
  unavailable: boolean;
  discover: () => Promise<LedgerSource[] | null>;
}

/**
 * 手动探测账本来源：只列数据根元数据，不读库。面板打开时不自动调用，
 * 用户点「探测来源」才发起；探测结果不做持久化，读取由用户下一步确认。
 */
export function useLedgerSources(): LedgerSourcesState {
  const { usageLedgerService } = useBaseWorkspaceServices();
  const [state, setState] = useState<Omit<LedgerSourcesState, "discover">>({
    sources: null,
    loading: false,
    error: null,
    unavailable: false,
  });
  const versionRef = useRef(0);

  const discover = useCallback(async (): Promise<LedgerSource[] | null> => {
    if (!usageLedgerService) {
      setState({ sources: null, loading: false, error: null, unavailable: true });
      return null;
    }
    const version = versionRef.current + 1;
    versionRef.current = version;
    setState((current) => ({ ...current, loading: true, error: null, unavailable: false }));
    try {
      const sources = await usageLedgerService.listLedgerSources();
      if (versionRef.current === version) {
        setState({ sources, loading: false, error: null, unavailable: false });
      }
      return versionRef.current === version ? sources : null;
    } catch (error) {
      if (versionRef.current !== version) {
        return null;
      }
      logger.warn("[ledger] source discovery failed:", getErrorMessage(error));
      setState({
        sources: null,
        loading: false,
        error: getErrorMessage(error),
        unavailable: false,
      });
      return null;
    }
  }, [usageLedgerService]);

  return {
    ...state,
    unavailable: state.unavailable || !usageLedgerService,
    discover,
  };
}
