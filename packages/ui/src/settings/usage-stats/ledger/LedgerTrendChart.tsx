import { useCallback, useMemo } from "react";
import { Bar, CartesianGrid, ComposedChart, Line, XAxis, YAxis } from "recharts";
import type { LedgerSnapshot, LedgerSpeedSeries } from "@zcode/shared";
import {
  ChartContainer,
  ChartTooltip,
  ChartTooltipContent,
  ChartLegend,
  ChartLegendContent,
  type ChartConfig,
} from "@/components/ui/chart.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs.js";
import {
  USAGE_STATS_TABS_LIST_CLASS,
  USAGE_STATS_TABS_TRIGGER_CLASS,
  UsageEmptyState,
  formatCompactNumber,
  formatCompactTokenUsage,
  formatDay,
} from "@/settings/usage-stats/usageStatsUiParts.js";
import { formatLedgerClock, formatLedgerDuration, formatLedgerSpeedAxis } from "./ledgerFormat.js";
import type { LedgerDailyMetric } from "./ledgerPrefs.js";

// 每日趋势四种维度（与账本工具一致）：
//   tokens：输入/缓存读（左轴）+ 输出/思考（右轴），非堆叠各自从底边起；
//   calls：调用柱 + 错误线；cost：费用柱；
//   speed：平均耗时 / 平均首字延迟两条线（同一个毫秒轴）。

const TOKEN_SERIES = [
  { key: "inputTokens", color: "var(--color-usage-chart-1)", axis: "left" },
  { key: "cacheReadTokens", color: "var(--color-usage-chart-2)", axis: "left" },
  { key: "outputTokens", color: "var(--color-usage-chart-3)", axis: "right" },
  { key: "reasoningTokens", color: "var(--color-usage-chart-4)", axis: "right" },
] as const;

const chartConfig = {
  inputTokens: { label: "inputTokens", color: "var(--color-usage-chart-1)" },
  cacheReadTokens: { label: "cacheReadTokens", color: "var(--color-usage-chart-2)" },
  outputTokens: { label: "outputTokens", color: "var(--color-usage-chart-3)" },
  reasoningTokens: { label: "reasoningTokens", color: "var(--color-usage-chart-4)" },
  calls: { label: "calls", color: "var(--color-usage-chart-1)" },
  errors: { label: "errors", color: "var(--color-usage-chart-5)" },
  cost: { label: "cost", color: "var(--color-usage-chart-6)" },
  avgDurationMs: { label: "avgDurationMs", color: "var(--color-usage-chart-1)" },
  avgTtftMs: { label: "avgTtftMs", color: "var(--color-usage-chart-5)" },
} satisfies ChartConfig;

export type LedgerSpeedChartRow = {
  label: string;
  avgDurationMs: number | null;
  avgTtftMs: number | null;
  calls: number;
  ttftCalls: number;
};

function localDateKey(ms: number): string {
  const date = new Date(ms);
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(
    date.getDate(),
  ).padStart(2, "0")}`;
}

/**
 * 速度视图的数据层：按服务端下发的桶步长补齐空洞。
 * 没调用的小时必须是空点、不能被两侧连线抹平——否则「这段时间没流量」会被读成「速度很快」。
 * 桶数上限由服务端截断护栏保证（≤2208），这里的补齐循环同样有界。
 */
export function buildLedgerSpeedChartData(
  series: LedgerSpeedSeries,
  locale: string,
): { rows: LedgerSpeedChartRow[]; coverage: number | null; totalCalls: number } {
  const buckets = series.buckets;
  if (buckets.length === 0) {
    return { rows: [], coverage: null, totalCalls: 0 };
  }
  const step = series.granularity === "day" ? 86_400_000 : 3_600_000;
  const byStart = new Map(buckets.map((b) => [b.bucketStartMs, b]));
  const first = buckets[0]?.bucketStartMs;
  const last = buckets[buckets.length - 1]?.bucketStartMs;
  if (first === undefined || last === undefined) {
    return { rows: [], coverage: null, totalCalls: 0 };
  }
  const rows: LedgerSpeedChartRow[] = [];
  let totalCalls = 0;
  let totalTtftCalls = 0;
  for (let t = first; t <= last; t += step) {
    const bucket = byStart.get(t);
    totalCalls += bucket?.calls ?? 0;
    totalTtftCalls += bucket?.ttftCalls ?? 0;
    rows.push({
      label:
        series.granularity === "day"
          ? formatDay(locale, localDateKey(t))
          : formatLedgerClock(locale, t),
      avgDurationMs: bucket?.avgDurationMs ?? null,
      avgTtftMs: bucket?.avgTtftMs ?? null,
      calls: bucket?.calls ?? 0,
      ttftCalls: bucket?.ttftCalls ?? 0,
    });
  }
  return {
    rows,
    coverage: totalCalls > 0 ? totalTtftCalls / totalCalls : null,
    totalCalls,
  };
}

export function LedgerTrendChart({
  snapshot,
  metric,
  onMetricChange,
}: {
  snapshot: LedgerSnapshot;
  metric: LedgerDailyMetric;
  onMetricChange: (metric: LedgerDailyMetric) => void;
}) {
  const { intl, locale } = useZCodeIntl();
  const daily = snapshot.daily;
  const speedChart = useMemo(
    () => buildLedgerSpeedChartData(snapshot.speedSeries, locale),
    [snapshot.speedSeries, locale],
  );

  const chartData = useMemo(
    () =>
      daily.map((row) => ({
        label: formatDay(locale, row.date),
        inputTokens: row.inputTokens,
        cacheReadTokens: row.cacheReadTokens,
        outputTokens: row.outputTokens,
        reasoningTokens: row.reasoningTokens,
        calls: row.calls,
        errors: row.errors,
        cost: row.cost ?? 0,
      })),
    [daily, locale],
  );

  // 两个视图的行结构不同（token/cost 维度 vs 速度维度），但都只被 recharts 按 dataKey 取值；
  // 统一成宽行类型，避免 ComposedChart 的泛型从其中一支推断后拒绝另一支。
  const chartRows: Record<string, unknown>[] = metric === "speed" ? speedChart.rows : chartData;

  const seriesLabel = useCallback(
    (key: string) => {
      const id = `settings.usage.ledger.series.${key}`;
      const text = intl.formatMessage({ id });
      return text === id ? key : text;
    },
    [intl],
  );

  const formatValue = useCallback(
    (key: string, value: number) => {
      if (metric === "speed") {
        return formatLedgerDuration(locale, value, {
          second: intl.formatMessage({ id: "settings.usage.ledger.unit.second" }),
          minute: intl.formatMessage({ id: "settings.usage.duration.minute" }),
          hour: intl.formatMessage({ id: "settings.usage.duration.hour" }),
        });
      }
      if (key === "cost") {
        return formatCompactNumber(locale, value);
      }
      if (key === "calls" || key === "errors") {
        return formatCompactNumber(locale, value);
      }
      return formatCompactTokenUsage(locale, value);
    },
    [intl, locale, metric],
  );

  const hasData =
    metric === "speed"
      ? speedChart.totalCalls > 0
      : chartData.some((row) =>
          metric === "cost"
            ? row.cost > 0
            : metric === "calls"
              ? row.calls > 0
              : TOKEN_SERIES.some((s) => row[s.key] > 0),
        );

  const maxLeft = useMemo(() => {
    if (metric === "calls") {
      return Math.max(1, ...chartData.map((r) => r.calls));
    }
    if (metric === "cost") {
      return Math.max(1, ...chartData.map((r) => r.cost));
    }
    return Math.max(1, ...chartData.flatMap((r) => [r.inputTokens, r.cacheReadTokens]));
  }, [chartData, metric]);

  const maxRight = useMemo(() => {
    if (metric !== "tokens") {
      return 0;
    }
    return Math.max(1, ...chartData.flatMap((r) => [r.outputTokens, r.reasoningTokens]));
  }, [chartData, metric]);

  return (
    <section className="space-y-3 rounded-xl bg-surface p-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="text-ui-base font-medium text-foreground">
          {intl.formatMessage({
            id:
              metric === "speed"
                ? "settings.usage.ledger.speedTrendTitle"
                : "settings.usage.ledger.trendTitle",
          })}
        </h3>
        <Tabs value={metric} onValueChange={(v) => onMetricChange(v as LedgerDailyMetric)}>
          <TabsList className={USAGE_STATS_TABS_LIST_CLASS}>
            {(["tokens", "calls", "cost", "speed"] as const).map((option) => (
              <TabsTrigger key={option} value={option} className={USAGE_STATS_TABS_TRIGGER_CLASS}>
                {intl.formatMessage({ id: `settings.usage.ledger.metric.${option}` })}
              </TabsTrigger>
            ))}
          </TabsList>
        </Tabs>
      </div>
      {!hasData ? (
        <UsageEmptyState
          title={intl.formatMessage({ id: "settings.usage.emptyTitle" })}
          description={intl.formatMessage({ id: "settings.usage.ledger.chartEmptyDescription" })}
        />
      ) : (
        <ChartContainer config={chartConfig} className="h-64 w-full">
          <ComposedChart
            data={chartRows}
            margin={{ top: 8, right: metric === "tokens" ? 8 : 8, left: 0 }}
          >
            {" "}
            <CartesianGrid vertical={false} strokeDasharray="3 3" />
            <XAxis
              dataKey="label"
              tickLine={false}
              axisLine={false}
              tickMargin={8}
              minTickGap={24}
            />
            {metric === "speed" ? (
              // 速度图必须显示纵轴刻度：两条线的量级（秒级）不标出来读不出含义
              <YAxis
                yAxisId="left"
                width={46}
                tickLine={false}
                axisLine={false}
                tickFormatter={(value: number) => formatLedgerSpeedAxis(value)}
              />
            ) : (
              <YAxis yAxisId="left" hide domain={[0, maxLeft]} allowDataOverflow={false} />
            )}
            {metric === "tokens" ? (
              <YAxis yAxisId="right" orientation="right" hide domain={[0, maxRight]} />
            ) : null}
            <ChartTooltip
              cursor={{ strokeDasharray: "3 3" }}
              content={
                <ChartTooltipContent
                  formatter={(
                    value: unknown,
                    name: unknown,
                    item: { color?: string },
                    _index?: unknown,
                    payload?: unknown,
                  ) => {
                    const key = String(name);
                    const numeric = typeof value === "number" ? value : Number(value);
                    if (!Number.isFinite(numeric) || numeric <= 0) {
                      return null;
                    }
                    // 速度项顺带给出该桶调用数：没有样本量的均值无法判断可信度
                    const speedRow =
                      metric === "speed" && key === "avgDurationMs" && payload
                        ? (payload as LedgerSpeedChartRow)
                        : null;
                    return (
                      <div className="flex w-full items-center justify-between gap-3">
                        <span className="flex items-center gap-1.5">
                          <span
                            className="size-2 shrink-0 rounded-full"
                            style={{ backgroundColor: item.color }}
                          />
                          <span className="text-foreground-subtle">{seriesLabel(key)}</span>
                        </span>
                        <span className="font-mono font-medium tabular-nums">
                          {formatValue(key, numeric)}
                          {speedRow ? (
                            <span className="ml-2 font-sans font-normal text-foreground-subtle">
                              {formatCompactNumber(locale, speedRow.calls)}
                            </span>
                          ) : null}
                        </span>
                      </div>
                    );
                  }}
                />
              }
            />
            <ChartLegend
              content={<ChartLegendContent nameKey="name" />}
              formatter={(value) => seriesLabel(String(value))}
            />
            {metric === "tokens" ? (
              TOKEN_SERIES.map((series) => (
                <Bar
                  key={series.key}
                  yAxisId={series.axis}
                  dataKey={series.key}
                  fill={series.color}
                  fillOpacity={0.85}
                  radius={[2, 2, 0, 0]}
                />
              ))
            ) : metric === "calls" ? (
              <>
                <Bar
                  yAxisId="left"
                  dataKey="calls"
                  fill={chartConfig.calls.color}
                  fillOpacity={0.85}
                  radius={[2, 2, 0, 0]}
                />
                <Line
                  yAxisId="left"
                  dataKey="errors"
                  stroke={chartConfig.errors.color}
                  strokeWidth={2}
                  dot={false}
                />
              </>
            ) : metric === "speed" ? (
              <>
                <Line
                  yAxisId="left"
                  dataKey="avgDurationMs"
                  stroke={chartConfig.avgDurationMs.color}
                  strokeWidth={2}
                  dot={false}
                  connectNulls={false}
                />
                <Line
                  yAxisId="left"
                  dataKey="avgTtftMs"
                  stroke={chartConfig.avgTtftMs.color}
                  strokeWidth={2}
                  dot={false}
                  connectNulls={false}
                />
              </>
            ) : (
              <Bar
                yAxisId="left"
                dataKey="cost"
                fill={chartConfig.cost.color}
                fillOpacity={0.85}
                radius={[2, 2, 0, 0]}
              />
            )}
          </ComposedChart>
        </ChartContainer>
      )}
      {metric === "speed" && (speedChart.coverage !== null || snapshot.speedSeries.truncated) ? (
        <p className="text-ui-xs text-foreground-subtle">
          {speedChart.coverage !== null
            ? intl.formatMessage(
                { id: "settings.usage.ledger.speedCoverage" },
                { percent: Math.round(speedChart.coverage * 100) },
              )
            : null}
          {snapshot.speedSeries.truncated
            ? ` ${intl.formatMessage({ id: "settings.usage.ledger.speedTruncated" })}`
            : null}
        </p>
      ) : null}
    </section>
  );
}
