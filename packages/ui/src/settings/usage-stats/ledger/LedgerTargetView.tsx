import { lazy, useEffect, useMemo, useState } from "react";
import type { LedgerSnapshotRequest, LedgerSource } from "@zcode/shared";
import type { IUsageLedgerService } from "@zcode/services";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import { useLedgerSources, useLedgerStats } from "@/hooks/useLedgerStats.js";
import { Button } from "@/components/ui/button.js";
import { Checkbox } from "@/components/ui/checkbox.js";
import { UsageChartLoadBoundary } from "@/settings/usage-stats/UsageChartLoadBoundary.js";
import { UsageStatsErrorNotice } from "@/settings/usage-stats/UsageStatsErrorNotice.js";
import { UsageEmptyState } from "@/settings/usage-stats/usageStatsUiParts.js";
import type { LedgerDailyMetric, LedgerDonutMetric, LedgerPrefs } from "./ledgerPrefs.js";
import {
  getLedgerTargetSourcePrefs,
  loadLedgerDevicePrefs,
  saveLedgerTargetSourcePrefs,
  type LedgerTargetSourcePrefs,
} from "./ledgerDevicePrefs.js";
import { formatLedgerClock, formatLedgerDuration } from "./ledgerFormat.js";
import { LedgerToolbar } from "./LedgerToolbar.js";
import { LedgerFixedKpiStrip, LedgerHourlyStrip, LedgerKpiCards } from "./LedgerKpiCards.js";
import { LedgerRecentTable, LedgerErrorSummary } from "./LedgerTables.js";
import { LedgerSessionsTable } from "./LedgerSessionsTable.js";
import { LedgerModelsTable } from "./LedgerModelsTable.js";
import { LedgerPriceDialog } from "./LedgerPriceDialog.js";

// Recharts 初始化会在 Linux 容器阻断 renderer 启动（与 App Usage 相同的按需加载边界）。
const LedgerTrendChart = lazy(() =>
  import("./LedgerTrendChart.js").then((m) => ({ default: m.LedgerTrendChart })),
);
const LedgerModelDonutChart = lazy(() =>
  import("./LedgerModelDonutChart.js").then((m) => ({ default: m.LedgerModelDonutChart })),
);
const LedgerAgentBarChart = lazy(() =>
  import("./LedgerAgentBarChart.js").then((m) => ({ default: m.LedgerAgentBarChart })),
);

const SOURCE_GROUPS: LedgerSource["variant"][] = ["official", "self"];

function sourceGroupLabelId(variant: LedgerSource["variant"]): string {
  return variant === "self"
    ? "settings.usage.ledger.sourceGroup.self"
    : "settings.usage.ledger.sourceGroup.official";
}

/**
 * 旧版 Server 没有账本 channel 时，RPC 层只会抛出这条超时文案（channelServer 只对未注册
 * channel 起这个定时器）。识别后展示版本降级说明，而不是让用户对着"网络错误"反复重试。
 */
function isLedgerChannelUnavailableError(message: string): boolean {
  return /unknown channel|Channel name '[^']+' timed out after/i.test(message);
}

export interface LedgerTargetViewProps {
  /** 与设备偏好存储一致的目标 key（local / remote:<id>）。 */
  targetKey: string;
  isRemote: boolean;
  usageLedgerService?: IUsageLedgerService;
  /** 换代复核：远端 attachment 被替换后，旧请求结果不能落到当前页面。 */
  isCurrent?: () => boolean;
  prefs: LedgerPrefs;
  onPrefs: (patch: Partial<LedgerPrefs>) => void;
}

/**
 * 单台设备的账本视图。外层按目标 key 重挂载组件，因此切换设备时
 * snapshot / 探测结果 / 错误都天然清空，不会短暂显示上一台设备的数据。
 */
export function LedgerTargetView({
  targetKey,
  isRemote,
  usageLedgerService,
  isCurrent,
  prefs,
  onPrefs,
}: LedgerTargetViewProps) {
  const { intl, locale } = useZCodeIntl();
  const [nowTick, setNowTick] = useState(() => Date.now());
  const [sourcePrefs, setSourcePrefs] = useState<LedgerTargetSourcePrefs>(() =>
    getLedgerTargetSourcePrefs(loadLedgerDevicePrefs(), targetKey),
  );
  const discovery = useLedgerSources(usageLedgerService);
  const [pendingSourceKeys, setPendingSourceKeys] = useState<string[]>([]);
  // 已确认过来源就直接读，避免每次进页面都重新勾选；未确认前先走探测卡片。
  const [readEnabled, setReadEnabled] = useState(() => sourcePrefs.sourcesConfirmed);

  const updateSourcePrefs = (patch: Partial<LedgerTargetSourcePrefs>) => {
    setSourcePrefs((current) => ({ ...current, ...patch }));
    saveLedgerTargetSourcePrefs(targetKey, patch);
  };

  const handleDiscover = () => {
    void discovery.discover().then((found) => {
      if (!found) {
        return;
      }
      const available = found.filter((source) => source.ok);
      const preferred = (sourcePrefs.sourceKeys ?? []).filter((key) =>
        available.some((source) => source.key === key),
      );
      setPendingSourceKeys(
        preferred.length > 0 ? preferred : available.map((source) => source.key),
      );
    });
  };

  const togglePendingSource = (key: string) => {
    setPendingSourceKeys((current) =>
      current.includes(key) ? current.filter((item) => item !== key) : [...current, key],
    );
  };

  const selectAllPendingSources = () => {
    setPendingSourceKeys(
      (discovery.sources ?? []).filter((source) => source.ok).map((source) => source.key),
    );
  };

  const handleReadSources = () => {
    if (pendingSourceKeys.length === 0) {
      return;
    }
    // 显式存数组而非 null：后续新增数据根不自动纳入，读取范围始终是用户确认过的那批。
    updateSourcePrefs({ sourceKeys: pendingSourceKeys, sourcesConfirmed: true });
    setReadEnabled(true);
  };

  // 读取失败且没有快照时回到探测步骤，避免停在一个读不出数据的工具栏里。
  const handleReopenDiscovery = () => {
    updateSourcePrefs({ sourcesConfirmed: false });
    setReadEnabled(false);
    handleDiscover();
  };

  const request = useMemo<LedgerSnapshotRequest>(
    () => ({
      range: prefs.range,
      customStart: prefs.range === "custom" ? prefs.customStart || null : null,
      customEnd: prefs.range === "custom" ? prefs.customEnd || null : null,
      providerLabel: prefs.providerLabel || null,
      modelId: prefs.modelId || null,
      sourceKeys:
        sourcePrefs.sourceKeys && sourcePrefs.sourceKeys.length > 0 ? sourcePrefs.sourceKeys : null,
    }),
    [
      prefs.range,
      prefs.customStart,
      prefs.customEnd,
      prefs.providerLabel,
      prefs.modelId,
      sourcePrefs.sourceKeys,
    ],
  );

  const { snapshot, loading, error, unavailable, refresh, syncPrices } = useLedgerStats(request, {
    enabled: readEnabled,
    usageLedgerService,
    isCurrent,
  });

  // 价格基准手动同步：按钮 → 服务拉 models.dev 写同步层 → 刷新快照用新价。
  const [priceSyncState, setPriceSyncState] = useState<"idle" | "syncing" | "success" | "error">(
    "idle",
  );
  const [priceSyncError, setPriceSyncError] = useState<string | null>(null);
  const [priceDialogOpen, setPriceDialogOpen] = useState(false);
  const handleSyncPrices = () => {
    if (priceSyncState === "syncing") {
      return;
    }
    setPriceSyncState("syncing");
    setPriceSyncError(null);
    void syncPrices().then((result) => {
      if (!result) {
        setPriceSyncState("error");
        setPriceSyncError(intl.formatMessage({ id: "settings.usage.ledger.unavailableTitle" }));
        return;
      }
      if (result.ok) {
        setPriceSyncState("success");
        void refresh();
        // 成功态短暂展示后回到普通按钮；失败态保留到下次操作，让用户能读到原因
        window.setTimeout(
          () => setPriceSyncState((current) => (current === "success" ? "idle" : current)),
          3_000,
        );
      } else {
        setPriceSyncState("error");
        setPriceSyncError(result.error ?? null);
      }
    });
  };

  // 自动刷新：仅本机、页面可见时轮询，切回可见立即刷新一次；远端只保留手动刷新。
  useEffect(() => {
    const intervalMs = prefs.refreshIntervalMs;
    if (isRemote || !readEnabled || !intervalMs) {
      return;
    }
    const tick = () => {
      if (document.visibilityState === "visible") {
        setNowTick(Date.now());
        void refresh();
      }
    };
    const timer = window.setInterval(tick, intervalMs);
    const onVisible = () => {
      if (document.visibilityState === "visible") {
        tick();
      }
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [isRemote, prefs.refreshIntervalMs, readEnabled, refresh]);

  const sources = snapshot?.sources ?? [];
  const availableSources = sources.filter((s) => s.ok);
  const selectedKeys = sourcePrefs.sourceKeys;
  const includedCount = sources.filter(
    (s) => s.ok && (!selectedKeys || selectedKeys.includes(s.key)),
  ).length;

  const sourceButtonLabel = useMemo(() => {
    if (!selectedKeys) {
      return intl.formatMessage({ id: "settings.usage.ledger.sourceAll" });
    }
    if (selectedKeys.length === 0 || includedCount === 0) {
      return intl.formatMessage({ id: "settings.usage.ledger.sourceNone" });
    }
    if (availableSources.length > 0 && selectedKeys.length === availableSources.length) {
      return intl.formatMessage({ id: "settings.usage.ledger.sourceAll" });
    }
    return intl.formatMessage(
      { id: "settings.usage.ledger.sourceCount" },
      { count: includedCount },
    );
  }, [intl, selectedKeys, includedCount, availableSources.length]);

  const toggleSource = (key: string) => {
    const base = selectedKeys ?? availableSources.map((s) => s.key);
    const next = base.includes(key) ? base.filter((k) => k !== key) : [...base, key];
    // 回到全选时存 null，让以后新增的数据源自动纳入
    const isAll =
      availableSources.length > 0 && availableSources.every((s) => next.includes(s.key));
    updateSourcePrefs({
      sourceKeys: isAll ? null : next.filter((k) => availableSources.some((s) => s.key === k)),
    });
  };

  const selectSourceGroup = (variant: LedgerSource["variant"] | "all") => {
    if (variant === "all") {
      updateSourcePrefs({ sourceKeys: null });
      return;
    }
    updateSourcePrefs({
      sourceKeys: availableSources.filter((s) => s.variant === variant).map((s) => s.key),
    });
  };

  const currency = snapshot?.priceMeta?.currency === "CNY" ? "CNY" : "USD";
  const customRangeInvalid = prefs.range === "custom" && (!prefs.customStart || !prefs.customEnd);
  const discoveredSources = discovery.sources;
  const channelUnavailable =
    isRemote &&
    [discovery.error, error].some(
      (message) => message !== null && isLedgerChannelUnavailableError(message),
    );

  if (channelUnavailable) {
    return (
      <UsageEmptyState
        title={intl.formatMessage({ id: "settings.usage.ledger.device.unsupported" })}
        description={intl.formatMessage({
          id: "settings.usage.ledger.device.unsupportedDescription",
        })}
      />
    );
  }

  if (discovery.unavailable) {
    return (
      <UsageEmptyState
        title={intl.formatMessage({ id: "settings.usage.ledger.unavailableTitle" })}
        description={intl.formatMessage({ id: "settings.usage.ledger.unavailableDescription" })}
      />
    );
  }

  // 首次进入不自动读：先让用户手动探测来源，再勾选并确认读取。
  if (!readEnabled) {
    if (discovery.loading) {
      return (
        <UsageEmptyState
          title={intl.formatMessage({ id: "settings.usage.loadingTitle" })}
          description={intl.formatMessage({ id: "settings.usage.ledger.discover.loading" })}
        />
      );
    }

    if (discoveredSources === null) {
      return (
        <div className="space-y-4">
          {discovery.error ? <UsageStatsErrorNotice error={discovery.error} /> : null}
          <div className="rounded-xl border border-dashed border-border px-4 py-10 text-center">
            <div className="text-ui-base font-medium text-foreground">
              {intl.formatMessage({ id: "settings.usage.ledger.discover.title" })}
            </div>
            <div className="mt-2 text-ui-base text-foreground-subtle">
              {intl.formatMessage({
                id: isRemote
                  ? "settings.usage.ledger.discover.descriptionRemote"
                  : "settings.usage.ledger.discover.description",
              })}
            </div>
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="mt-4"
              onClick={handleDiscover}
            >
              {intl.formatMessage({ id: "settings.usage.ledger.discover.button" })}
            </Button>
          </div>
        </div>
      );
    }

    return (
      <div className="space-y-4">
        {discovery.error ? <UsageStatsErrorNotice error={discovery.error} /> : null}
        <div className="rounded-xl border border-border p-4">
          <div className="text-ui-base font-medium text-foreground">
            {intl.formatMessage({ id: "settings.usage.ledger.discover.title" })}
          </div>
          <div className="mt-1 text-ui-sm text-foreground-subtle">
            {intl.formatMessage({
              id: isRemote
                ? "settings.usage.ledger.discover.descriptionRemote"
                : "settings.usage.ledger.discover.description",
            })}
          </div>

          {discoveredSources.length === 0 ? (
            <div className="mt-4 text-ui-sm text-foreground-subtle">
              {intl.formatMessage({ id: "settings.usage.ledger.discover.empty" })}
            </div>
          ) : (
            <div className="mt-3 max-h-80 space-y-3 overflow-y-auto">
              {SOURCE_GROUPS.map((variant) => {
                const items = discoveredSources.filter((source) => source.variant === variant);
                if (items.length === 0) {
                  return null;
                }
                return (
                  <div key={variant} className="space-y-0.5">
                    <div className="px-2 text-ui-sm font-medium text-foreground-subtle">
                      {intl.formatMessage({ id: sourceGroupLabelId(variant) })}
                    </div>
                    {items.map((source) => (
                      <label
                        key={source.key}
                        className={`flex items-center gap-2 rounded-md px-2 py-1.5 text-ui-sm ${
                          source.ok ? "hover:bg-surface" : "opacity-50"
                        }`}
                        title={source.error ?? source.rootPath}
                      >
                        <Checkbox
                          checked={source.ok && pendingSourceKeys.includes(source.key)}
                          disabled={!source.ok}
                          onCheckedChange={() => togglePendingSource(source.key)}
                        />
                        <span className="min-w-0 flex-1 truncate">{source.label}</span>
                        <span className="shrink-0 text-foreground-subtle">
                          {source.ok
                            ? source.rootPath
                            : intl.formatMessage({
                                id: "settings.usage.ledger.sourceUnavailable",
                              })}
                        </span>
                      </label>
                    ))}
                  </div>
                );
              })}
            </div>
          )}

          <div className="mt-4 flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-2">
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={selectAllPendingSources}
                disabled={discoveredSources.every((source) => !source.ok)}
              >
                {intl.formatMessage({ id: "settings.usage.ledger.discover.selectAll" })}
              </Button>
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => setPendingSourceKeys([])}
              >
                {intl.formatMessage({ id: "settings.usage.ledger.discover.clear" })}
              </Button>
              <Button type="button" variant="ghost" size="sm" onClick={handleDiscover}>
                {intl.formatMessage({ id: "settings.usage.ledger.discover.rediscover" })}
              </Button>
            </div>
            <Button
              type="button"
              size="sm"
              onClick={handleReadSources}
              disabled={pendingSourceKeys.length === 0}
            >
              {intl.formatMessage(
                { id: "settings.usage.ledger.discover.read" },
                { count: pendingSourceKeys.length },
              )}
            </Button>
          </div>
        </div>
      </div>
    );
  }

  if (unavailable) {
    return (
      <UsageEmptyState
        title={intl.formatMessage({ id: "settings.usage.ledger.unavailableTitle" })}
        description={intl.formatMessage({ id: "settings.usage.ledger.unavailableDescription" })}
      />
    );
  }

  if (loading && !snapshot) {
    return (
      <div className="space-y-5">
        <LedgerToolbar
          prefs={prefs}
          snapshot={null}
          onPrefs={onPrefs}
          onRefresh={() => {}}
          sourceButtonLabel={sourceButtonLabel}
          selectedSourceKeys={selectedKeys}
          toggleSource={toggleSource}
          selectSourceGroup={selectSourceGroup}
          showAutoRefresh={!isRemote}
        />
        <UsageEmptyState
          title={intl.formatMessage({ id: "settings.usage.loadingTitle" })}
          description={intl.formatMessage({ id: "settings.usage.ledger.loadingDescription" })}
        />
      </div>
    );
  }

  if (!snapshot) {
    // 远端失败只影响当前设备页：给出明确文案和重试，不把本机拖下水，也不自动反复重试。
    if (isRemote && error) {
      return (
        <div className="space-y-4">
          <div className="rounded-xl border border-dashed border-border px-4 py-10 text-center">
            <div className="text-ui-base font-medium text-foreground">
              {intl.formatMessage({ id: "settings.usage.ledger.device.loadFailed" })}
            </div>
            <div className="mt-2 break-words text-ui-sm text-foreground-subtle" title={error}>
              {intl.formatMessage({ id: "settings.usage.ledger.device.loadFailedDescription" })}
            </div>
            <div className="mt-4 flex items-center justify-center gap-2">
              <Button type="button" size="sm" onClick={() => void refresh()}>
                {intl.formatMessage({ id: "common.retry" })}
              </Button>
              <Button type="button" variant="ghost" size="sm" onClick={handleReopenDiscovery}>
                {intl.formatMessage({ id: "settings.usage.ledger.discover.rediscover" })}
              </Button>
            </div>
          </div>
        </div>
      );
    }
    return (
      <div className="space-y-5">
        <LedgerToolbar
          prefs={prefs}
          snapshot={null}
          onPrefs={onPrefs}
          onRefresh={() => {
            void refresh();
          }}
          sourceButtonLabel={sourceButtonLabel}
          selectedSourceKeys={selectedKeys}
          toggleSource={toggleSource}
          selectSourceGroup={selectSourceGroup}
          showAutoRefresh={!isRemote}
        />
        {error ? <UsageStatsErrorNotice error={error} /> : null}
        <UsageEmptyState
          title={intl.formatMessage({ id: "settings.usage.emptyTitle" })}
          description={intl.formatMessage({ id: "settings.usage.ledger.emptyDescription" })}
        />
        <div className="text-center">
          <Button type="button" variant="outline" size="sm" onClick={handleReopenDiscovery}>
            {intl.formatMessage({ id: "settings.usage.ledger.discover.rediscover" })}
          </Button>
        </div>
      </div>
    );
  }

  const overview = snapshot.overview;
  const units = {
    second: intl.formatMessage({ id: "settings.usage.ledger.unit.second" }),
    minute: intl.formatMessage({ id: "settings.usage.duration.minute" }),
    hour: intl.formatMessage({ id: "settings.usage.duration.hour" }),
  };
  const unpricedCalls = overview.unpricedCalls ?? 0;

  return (
    <div className="space-y-5">
      <LedgerToolbar
        prefs={prefs}
        snapshot={snapshot}
        onPrefs={onPrefs}
        onRefresh={() => {
          void refresh();
          setNowTick(Date.now());
        }}
        sourceButtonLabel={sourceButtonLabel}
        selectedSourceKeys={selectedKeys}
        toggleSource={toggleSource}
        selectSourceGroup={selectSourceGroup}
        showAutoRefresh={!isRemote}
        customRangeInvalid={customRangeInvalid}
      />

      {error ? <UsageStatsErrorNotice error={error} /> : null}
      {sources.some((s) => !s.ok) ? (
        <div className="rounded-lg bg-surface px-4 py-2 text-ui-sm text-foreground-subtle">
          {intl.formatMessage(
            { id: "settings.usage.ledger.unavailableSources" },
            {
              names: sources
                .filter((s) => !s.ok)
                .map((s) => s.label)
                .join("、"),
            },
          )}
        </div>
      ) : null}

      <LedgerKpiCards
        overview={overview}
        currency={currency}
        locale={locale}
        formatDuration={(ms) => formatLedgerDuration(locale, ms, units)}
      />

      <LedgerFixedKpiStrip snapshot={snapshot} locale={locale} currency={currency} />

      <LedgerHourlyStrip snapshot={snapshot} />

      <UsageChartLoadBoundary
        scope="settings.usage.ledger-trend"
        resetKeys={[snapshot.generatedAt, prefs.dailyMetric]}
        loadingDescription={intl.formatMessage({ id: "settings.usage.ledger.loadingDescription" })}
      >
        <LedgerTrendChart
          snapshot={snapshot}
          metric={prefs.dailyMetric}
          onMetricChange={(metric: LedgerDailyMetric) => onPrefs({ dailyMetric: metric })}
        />
      </UsageChartLoadBoundary>

      <div className="grid grid-cols-1 gap-5 lg:grid-cols-2 [&>*]:min-w-0">
        <UsageChartLoadBoundary
          scope="settings.usage.ledger-donut"
          resetKeys={[snapshot.generatedAt, prefs.donutMetric]}
          loadingDescription={intl.formatMessage({
            id: "settings.usage.ledger.loadingDescription",
          })}
        >
          <LedgerModelDonutChart
            snapshot={snapshot}
            metric={prefs.donutMetric}
            onMetricChange={(metric: LedgerDonutMetric) => onPrefs({ donutMetric: metric })}
          />
        </UsageChartLoadBoundary>
        <UsageChartLoadBoundary
          scope="settings.usage.ledger-agents"
          resetKeys={[snapshot.generatedAt]}
          loadingDescription={intl.formatMessage({
            id: "settings.usage.ledger.loadingDescription",
          })}
        >
          <LedgerAgentBarChart snapshot={snapshot} currency={currency} />
        </UsageChartLoadBoundary>
      </div>

      <LedgerModelsTable
        snapshot={snapshot}
        locale={locale}
        currency={currency}
        pageSize={prefs.tablePageSize}
        onPageSizeChange={(size) => onPrefs({ tablePageSize: size })}
      />
      <LedgerSessionsTable
        snapshot={snapshot}
        locale={locale}
        currency={currency}
        nowTick={nowTick}
        pageSize={prefs.tablePageSize}
        onPageSizeChange={(size) => onPrefs({ tablePageSize: size })}
      />
      <LedgerErrorSummary snapshot={snapshot} />
      <LedgerRecentTable
        snapshot={snapshot}
        locale={locale}
        currency={currency}
        pageSize={prefs.tablePageSize}
        onPageSizeChange={(size) => onPrefs({ tablePageSize: size })}
      />

      <div className="flex flex-wrap items-center justify-between gap-2 text-ui-sm text-foreground-subtle">
        <span title={sources.map((s) => `${s.label} · ${s.rootPath}`).join("\n")}>
          {intl.formatMessage(
            { id: "settings.usage.ledger.footerSources" },
            { count: availableSources.length },
          )}
        </span>
        <span className="flex items-center gap-1.5">
          {intl.formatMessage(
            { id: "settings.usage.ledger.footerPriceBaseline" },
            { date: snapshot.priceMeta?.date ?? "—" },
          )}
          {/* 远端账本只读：价格同步与价格管理都属于写操作，不在远端入口暴露。 */}
          {isRemote ? null : (
            <>
              <Button
                type="button"
                variant="ghost"
                size="xs"
                disabled={priceSyncState === "syncing"}
                onClick={handleSyncPrices}
              >
                {priceSyncState === "syncing"
                  ? intl.formatMessage({ id: "settings.usage.ledger.pricesSync.syncing" })
                  : priceSyncState === "success"
                    ? intl.formatMessage({ id: "settings.usage.ledger.pricesSync.success" })
                    : intl.formatMessage({ id: "settings.usage.ledger.pricesSync.button" })}
              </Button>
              <Button
                type="button"
                variant="ghost"
                size="xs"
                onClick={() => setPriceDialogOpen(true)}
              >
                {intl.formatMessage({ id: "settings.usage.ledger.prices.button" })}
              </Button>
              {priceSyncState === "error" ? (
                <span className="text-destructive" title={priceSyncError ?? undefined}>
                  {intl.formatMessage({ id: "settings.usage.ledger.pricesSync.failed" })}
                </span>
              ) : null}
            </>
          )}
        </span>
        <span>
          {intl.formatMessage(
            { id: "settings.usage.ledger.footerRefreshedAt" },
            { time: formatLedgerClock(locale, snapshot.generatedAt) },
          )}
        </span>
      </div>
      {loading ? (
        <div
          className="h-0.5 overflow-hidden rounded-full bg-border"
          role="status"
          aria-label={intl.formatMessage({ id: "settings.usage.loadingTitle" })}
        >
          <div className="h-full w-1/3 animate-pulse rounded-full bg-primary/60" />
        </div>
      ) : null}
      {unpricedCalls > 0 ? (
        <div className="text-ui-sm text-foreground-subtle">
          {intl.formatMessage(
            { id: "settings.usage.ledger.unpricedNotice" },
            { count: unpricedCalls },
          )}
        </div>
      ) : null}
      {isRemote ? null : (
        <LedgerPriceDialog
          open={priceDialogOpen}
          onOpenChange={setPriceDialogOpen}
          unpricedModelIds={overview.unpricedModelIds ?? []}
          onChanged={() => {
            void refresh();
          }}
        />
      )}
    </div>
  );
}
