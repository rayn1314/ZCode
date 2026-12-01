import { useCallback, useEffect, useRef, useState } from "react";
import type {
  LedgerPriceSyncResult,
  LedgerSnapshot,
  LedgerSnapshotRequest,
  LedgerSource,
} from "@zcode/shared";
import type { IUsageLedgerService } from "@zcode/services";
import { logger } from "@/logger.js";

export interface LedgerStatsState {
  snapshot: LedgerSnapshot | null;
  loading: boolean;
  error: string | null;
  /** 当前目标没有账本服务（Web / 无本机 Host / 旧远端），显示降级说明而不是报错。 */
  unavailable: boolean;
}

function getErrorMessage(error: unknown): string {
  if (error instanceof Error) {
    return error.message || error.name || String(error);
  }
  return String(error);
}

export interface LedgerStatsOptions {
  enabled?: boolean;
  /**
   * 目标设备的账本服务。必须由调用方显式传入，不允许隐式回退到本机 base host——
   * 否则「切到远端却读了本机」不会报错，只会静默展示错数据。
   */
  usageLedgerService?: IUsageLedgerService;
  /** 换代复核：结果落地前确认目标仍是同一代 attachment/service。 */
  isCurrent?: () => boolean;
}

/**
 * 用量账本快照：请求状态 + 竞态防护。请求参数变化（筛选/范围/来源）时自动重拉。
 * 轮询与可见性判断由面板层负责，这里只负责单次拉取语义。
 *
 * `enabled=false` 时不自动读，供「先探测来源、勾选确认后再读取」的第一步使用；
 * 手动 refresh 同样受该开关约束。
 */
export function useLedgerStats(
  request: LedgerSnapshotRequest,
  options: LedgerStatsOptions = {},
): {
  snapshot: LedgerSnapshot | null;
  loading: boolean;
  error: string | null;
  unavailable: boolean;
  refresh: () => Promise<void>;
  /** 手动同步价格基准；环境不支持时返回 null，由调用方降级提示。 */
  syncPrices: () => Promise<LedgerPriceSyncResult | null>;
} {
  const { usageLedgerService } = options;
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
  // 异步回包到达时读最新服务身份，判断是否仍是发起请求的那台设备。
  const serviceRef = useRef(usageLedgerService);
  serviceRef.current = usageLedgerService;
  const isCurrentRef = useRef(options.isCurrent);
  isCurrentRef.current = options.isCurrent;
  const serviceInitializedRef = useRef(false);

  // 设备换代：同一挂载点换了服务实例（远端重连）时立即作废旧请求并清空旧快照，
  // 防止上一代的结果或上一台设备的数据短暂出现在新页面。
  useEffect(() => {
    if (!serviceInitializedRef.current) {
      serviceInitializedRef.current = true;
      return;
    }
    versionRef.current += 1;
    setState({ snapshot: null, loading: false, error: null, unavailable: false });
  }, [usageLedgerService]);

  const fetchInternal = useCallback(async () => {
    if (!enabled) {
      return;
    }
    if (!usageLedgerService) {
      setState({ snapshot: null, loading: false, error: null, unavailable: true });
      return;
    }
    const service = usageLedgerService;
    const version = versionRef.current + 1;
    versionRef.current = version;
    setState((current) => ({ ...current, loading: true, error: null }));
    try {
      const snapshot = await service.getLedgerSnapshot(requestRef.current);
      if (
        versionRef.current !== version ||
        serviceRef.current !== service ||
        isCurrentRef.current?.() === false
      ) {
        return;
      }
      setState({ snapshot, loading: false, error: null, unavailable: false });
    } catch (error) {
      if (
        versionRef.current !== version ||
        serviceRef.current !== service ||
        isCurrentRef.current?.() === false
      ) {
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
  /** 当前目标没有账本服务，无法探测。 */
  unavailable: boolean;
  discover: () => Promise<LedgerSource[] | null>;
}

/**
 * 手动探测账本来源：只列数据根元数据，不读库。面板打开时不自动调用，
 * 用户点「探测来源」才发起；探测结果不做持久化，读取由用户下一步确认。
 *
 * 服务由调用方显式传入，随目标设备切换；不隐式回退到本机 base host。
 */
export function useLedgerSources(usageLedgerService?: IUsageLedgerService): LedgerSourcesState {
  const [state, setState] = useState<Omit<LedgerSourcesState, "discover">>({
    sources: null,
    loading: false,
    error: null,
    unavailable: false,
  });
  const versionRef = useRef(0);
  const serviceRef = useRef(usageLedgerService);
  serviceRef.current = usageLedgerService;
  const serviceInitializedRef = useRef(false);

  // 服务换代后旧探测结果不再可信，清空并让页面重新探测。
  useEffect(() => {
    if (!serviceInitializedRef.current) {
      serviceInitializedRef.current = true;
      return;
    }
    versionRef.current += 1;
    setState({
      sources: null,
      loading: false,
      error: null,
      unavailable: !usageLedgerService,
    });
  }, [usageLedgerService]);

  const discover = useCallback(async (): Promise<LedgerSource[] | null> => {
    if (!usageLedgerService) {
      setState({ sources: null, loading: false, error: null, unavailable: true });
      return null;
    }
    const service = usageLedgerService;
    const version = versionRef.current + 1;
    versionRef.current = version;
    setState((current) => ({ ...current, loading: true, error: null, unavailable: false }));
    try {
      const sources = await service.listLedgerSources();
      if (versionRef.current !== version || serviceRef.current !== service) {
        return null;
      }
      setState({ sources, loading: false, error: null, unavailable: false });
      return sources;
    } catch (error) {
      if (versionRef.current !== version || serviceRef.current !== service) {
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
