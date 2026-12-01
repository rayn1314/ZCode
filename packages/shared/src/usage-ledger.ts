import { z } from "zod";

// ── 用量账本（Usage Ledger）─────────────────────────────────────────
// 多数据根只读聚合协议：一台机器可同时存在官方版与自建版（~/.zcode-<身份>）数据根，
// 原生环境（Windows / Linux / macOS）与 WSL 里各有一份 SQLite 账本。读取层在 host
// 进程内聚合后合并成一份快照。
// 口径不变式（与 packages/services/spec/usage-ledger.md 对应）：
//   1. cacheRead ⊂ input、reasoning ⊂ output，任何 token 合计只用 input + output。
//   2. 费用逐模型计价再汇总；未定价模型的调用显式记入 unpricedCalls，不静默按 0 算。
//   3. 均值（耗时/首字延迟）跨源合并时按调用数加权。

export const LEDGER_RANGES = ["today", "7d", "30d", "all", "custom"] as const;
export type LedgerRange = (typeof LEDGER_RANGES)[number];

export const ledgerSnapshotRequestSchema = z.object({
  range: z.enum(LEDGER_RANGES),
  /** range=custom 时的起止日期（YYYY-MM-DD，按 host 本机时区解释）。 */
  customStart: z.string().nullish(),
  customEnd: z.string().nullish(),
  /** 供应商按显示名筛选：不同数据根里同一名字对应的 provider_id 不同，按名才能全源同筛。 */
  providerLabel: z.string().nullish(),
  modelId: z.string().nullish(),
  /** 选中的来源 key 子集；null/缺省表示全部可用来源，空数组表示不读任何来源。 */
  sourceKeys: z.array(z.string()).nullish(),
});
export type LedgerSnapshotRequest = z.infer<typeof ledgerSnapshotRequestSchema>;

/** 原生来源按宿主平台区分：Windows 记 windows，Linux/macOS 统一记 unix；WSL 独立一类。 */
export const ledgerSourceKindSchema = z.enum(["windows", "wsl", "unix"]);
export type LedgerSourceKind = z.infer<typeof ledgerSourceKindSchema>;

export const ledgerSourceVariantSchema = z.enum(["official", "self"]);
export type LedgerSourceVariant = z.infer<typeof ledgerSourceVariantSchema>;

export const ledgerSourceSchema = z.object({
  /** 来源 key：`windows`、`windows@<身份>`、`unix`、`unix@<身份>`、`wsl:<发行版>`、`wsl:<发行版>@<身份>`。 */
  key: z.string(),
  label: z.string(),
  kind: ledgerSourceKindSchema,
  variant: ledgerSourceVariantSchema,
  /** 自建版身份后缀；官方版为空串。 */
  identity: z.string(),
  calls: z.number(),
  ok: z.boolean(),
  error: z.string().nullish(),
  included: z.boolean(),
  /** 该来源的数据根绝对路径，用于界面展示数据位置。 */
  rootPath: z.string(),
});
export type LedgerSource = z.infer<typeof ledgerSourceSchema>;

export const ledgerHourlyBucketSchema = z.object({
  /** 0–23 小时；展示文案由 UI 按语言生成，协议不携带。 */
  hour: z.number(),
  calls: z.number(),
});
export type LedgerHourlyBucket = z.infer<typeof ledgerHourlyBucketSchema>;

// ── 响应速度序列 ────────────────────────────────────────────────────
// 按小时（超长跨度退化为按天）分桶的耗时 / 首字延迟均值，供趋势图「速度」视图。
// 桶键是绝对 epoch ms，多源合并天然对齐；展示按本地时区格式化。
// 上限与桶宽判据见 spec/usage-ledger.md「响应速度序列」；WSL Python 侧有同名常量，改动须两侧同步。

export const LEDGER_SPEED_MAX_BUCKETS = 2208;
/** 超过这个跨度就退化为按天分桶（≈92 天的小时数 = 上述上限）。 */
export const LEDGER_SPEED_HOUR_MAX_SPAN_MS = LEDGER_SPEED_MAX_BUCKETS * 3_600_000;

export const ledgerSpeedBucketSchema = z.object({
  /** 桶起点（epoch ms）。 */
  bucketStartMs: z.number(),
  calls: z.number(),
  /** 有首字延迟值的调用数——TTFT 合并加权与覆盖率都用它，不能拿 calls 代替。 */
  ttftCalls: z.number(),
  avgDurationMs: z.number().nullable(),
  avgTtftMs: z.number().nullable(),
});
export type LedgerSpeedBucket = z.infer<typeof ledgerSpeedBucketSchema>;

export const ledgerSpeedSeriesSchema = z.object({
  granularity: z.enum(["hour", "day"]),
  /** 桶数超过上限时只保留最近的部分；UI 必须显式提示，不静默截断。 */
  truncated: z.boolean(),
  buckets: z.array(ledgerSpeedBucketSchema),
});
export type LedgerSpeedSeries = z.infer<typeof ledgerSpeedSeriesSchema>;

export const ledgerDailyRowSchema = z.object({
  date: z.string(),
  calls: z.number(),
  errors: z.number(),
  inputTokens: z.number(),
  outputTokens: z.number(),
  cacheReadTokens: z.number(),
  reasoningTokens: z.number(),
  avgDurationMs: z.number().nullable(),
  cost: z.number().nullable(),
});
export type LedgerDailyRow = z.infer<typeof ledgerDailyRowSchema>;

export const ledgerModelRowSchema = z.object({
  model: z.string().nullable(),
  provider: z.string(),
  calls: z.number(),
  inputTokens: z.number(),
  outputTokens: z.number(),
  cacheReadTokens: z.number(),
  avgDurationMs: z.number().nullable(),
  cost: z.number().nullable(),
});
export type LedgerModelRow = z.infer<typeof ledgerModelRowSchema>;

export const ledgerAgentRowSchema = z.object({
  agent: z.string(),
  calls: z.number(),
  inputTokens: z.number(),
  outputTokens: z.number(),
  cacheReadTokens: z.number(),
  cost: z.number().nullable(),
});
export type LedgerAgentRow = z.infer<typeof ledgerAgentRowSchema>;

export const ledgerSessionRowSchema = z.object({
  sessionId: z.string(),
  title: z.string().nullable(),
  directory: z.string().nullable(),
  // 数值字段语义 = 该会话「自身 + 全部后代」的子树合计（见 spec/usage-ledger.md「会话层级」）。
  // 因此顶层行（parentSessionId 为 null）的合计相加 = 全集合计，不双计。
  calls: z.number(),
  inputTokens: z.number(),
  outputTokens: z.number(),
  /** 子树内最大值。 */
  lastActiveMs: z.number().nullable(),
  /** 只累加非 null（自身与所有后代都没价时保持 null）。 */
  cost: z.number().nullable(),
  /** 层级父会话 id；fork 会话恒为 null（fork 不属于层级）。 */
  parentSessionId: z.string().nullish(),
  /** 会话类型（interactive / subagent_child / selection_side_chat / fork / workflow_child），供 UI 打标签。 */
  taskType: z.string().nullish(),
  /** 直接子会话数（已断 fork 边）。 */
  childCount: z.number(),
  /** 多源合并时标注该行来自哪个来源（单源时省略）。 */
  src: z.string().optional(),
});
export type LedgerSessionRow = z.infer<typeof ledgerSessionRowSchema>;

export const ledgerRecentCallSchema = z.object({
  timeMs: z.number().nullable(),
  model: z.string().nullable(),
  provider: z.string(),
  agent: z.string().nullable(),
  status: z.string().nullable(),
  errorType: z.string().nullable(),
  inputTokens: z.number(),
  outputTokens: z.number(),
  cacheReadTokens: z.number(),
  durationMs: z.number().nullable(),
  ttftMs: z.number().nullable(),
  cost: z.number().nullable(),
  src: z.string().optional(),
});
export type LedgerRecentCall = z.infer<typeof ledgerRecentCallSchema>;

export const ledgerErrorRowSchema = z.object({
  type: z.string(),
  count: z.number(),
});
export type LedgerErrorRow = z.infer<typeof ledgerErrorRowSchema>;

export const ledgerProviderFacetSchema = z.object({
  id: z.string().nullable(),
  label: z.string(),
  calls: z.number(),
});
export type LedgerProviderFacet = z.infer<typeof ledgerProviderFacetSchema>;

export const ledgerModelFacetSchema = z.object({
  id: z.string().nullable(),
  calls: z.number(),
});
export type LedgerModelFacet = z.infer<typeof ledgerModelFacetSchema>;

export const ledgerPriceMetaSchema = z.object({
  date: z.string().nullish(),
  currency: z.string().nullish(),
  source: z.string().nullish(),
  note: z.string().nullish(),
});
export type LedgerPriceMeta = z.infer<typeof ledgerPriceMetaSchema>;

/** 价格基准手动同步结果；ok=false 时旧基准原样保留，error 只供 UI 展示。 */
export const ledgerPriceSyncResultSchema = z.object({
  ok: z.boolean(),
  error: z.string().nullish(),
  /** 本次写入的有价模型数。 */
  modelCount: z.number().nullish(),
  /** 同步后的基准日期（YYYY-MM-DD）。 */
  date: z.string().nullish(),
});
export type LedgerPriceSyncResult = z.infer<typeof ledgerPriceSyncResultSchema>;

// ── 手动定价（用户覆盖层 + 别名）───────────────────────────────────
// 写操作只动 <数据根>/v2/usage-prices.json；同步层与内置基准不受影响。
// 别名在 LedgerPriceLoader 合并后展开，费用公式与 WSL 侧对拍零改动。

export const LEDGER_PRICE_SOURCES = ["builtin", "synced", "user"] as const;
export type LedgerPriceSource = (typeof LEDGER_PRICE_SOURCES)[number];

export const ledgerPriceEntrySchema = z.object({
  modelId: z.string(),
  input: z.number(),
  output: z.number(),
  cacheRead: z.number(),
  /** 该键的最终来源层：内置基准 / 同步基准 / 用户覆盖（别名展开出来的键记 user）。 */
  source: z.enum(LEDGER_PRICE_SOURCES),
  /** 该键由别名展开得到时，指向最终命中的目标模型；显式定价为 null。 */
  aliasOf: z.string().nullish(),
});
export type LedgerPriceEntry = z.infer<typeof ledgerPriceEntrySchema>;

export const ledgerPriceAliasSchema = z.object({
  alias: z.string(),
  target: z.string(),
  /** 目标当前是否解析到价格；false 时该别名不产生任何计价效果。 */
  resolved: z.boolean(),
});
export type LedgerPriceAlias = z.infer<typeof ledgerPriceAliasSchema>;

export const ledgerPriceListRequestSchema = z.object({
  /** 按模型 id 子串过滤（小写匹配）；空/缺省返回全部。 */
  query: z.string().nullish(),
  /** 返回条数上限，缺省 200；total 始终是过滤后的总数。 */
  limit: z.number().int().positive().max(500).nullish(),
});
export type LedgerPriceListRequest = z.infer<typeof ledgerPriceListRequestSchema>;

export const ledgerPriceListResultSchema = z.object({
  entries: z.array(ledgerPriceEntrySchema),
  /** 过滤后的总条数（entries 可能被 limit 截断）。 */
  total: z.number(),
  aliases: z.array(ledgerPriceAliasSchema),
  meta: ledgerPriceMetaSchema.nullable(),
});
export type LedgerPriceListResult = z.infer<typeof ledgerPriceListResultSchema>;

export const ledgerPriceSetRequestSchema = z.object({
  modelId: z.string().trim().min(1),
  input: z.number().finite().nonnegative(),
  output: z.number().finite().nonnegative(),
  cacheRead: z.number().finite().nonnegative(),
});
export type LedgerPriceSetRequest = z.infer<typeof ledgerPriceSetRequestSchema>;

export const ledgerPriceDeleteRequestSchema = z.object({
  modelId: z.string().trim().min(1),
});
export type LedgerPriceDeleteRequest = z.infer<typeof ledgerPriceDeleteRequestSchema>;

export const ledgerPriceAliasSetRequestSchema = z.object({
  alias: z.string().trim().min(1),
  /** null/空串表示删除该别名。 */
  target: z.string().trim().min(1).nullish(),
});
export type LedgerPriceAliasSetRequest = z.infer<typeof ledgerPriceAliasSetRequestSchema>;

/** 价格写操作结果；失败时旧文件原样保留。 */
export const ledgerPriceMutationResultSchema = z.object({
  ok: z.boolean(),
  error: z.string().nullish(),
});
export type LedgerPriceMutationResult = z.infer<typeof ledgerPriceMutationResultSchema>;

export const ledgerOverviewSchema = z.object({
  calls: z.number(),
  completed: z.number(),
  errors: z.number(),
  cancelled: z.number(),
  inputTokens: z.number(),
  outputTokens: z.number(),
  reasoningTokens: z.number(),
  cacheReadTokens: z.number(),
  avgDurationMs: z.number().nullable(),
  avgTtftMs: z.number().nullable(),
  /** 范围内有调用的天数（按日序列长度计）。 */
  activeDays: z.number(),
  /** 今日/本月是固定窗口 KPI，不随所选范围变化。 */
  todayCalls: z.number(),
  todayTokens: z.number(),
  todayCost: z.number().nullable(),
  monthCalls: z.number(),
  monthTokens: z.number(),
  monthCost: z.number().nullable(),
  /** 峰值日按所选范围（与每日趋势图同一份合并后的 daily），只在合并层推导；单源/WSL 不产出。 */
  peakDayDate: z.string().nullish(),
  peakDayCalls: z.number().optional(),
  peakDayTokens: z.number().optional(),
  peakDayCost: z.number().nullish(),
  /** 加载到价格表时才有费用字段；否则整体缺省，UI 显示「未启用费用估算」。 */
  cost: z.number().optional(),
  unpricedCalls: z.number().optional(),
  unpricedModelIds: z.array(z.string()).optional(),
});
export type LedgerOverview = z.infer<typeof ledgerOverviewSchema>;

export interface LedgerRangeInfo {
  key: LedgerRange;
  /** all 时 fromMs 为 null。 */
  fromMs: number | null;
  toMs: number | null;
}

export const ledgerSnapshotSchema = z.object({
  range: z.object({
    key: z.enum(LEDGER_RANGES),
    /** all 时 fromMs 为 null。 */
    fromMs: z.number().nullable(),
    toMs: z.number().nullable(),
  }),
  generatedAt: z.number(),
  overview: ledgerOverviewSchema,
  hourlyToday: z.array(ledgerHourlyBucketSchema),
  speedSeries: ledgerSpeedSeriesSchema,
  daily: z.array(ledgerDailyRowSchema),
  models: z.array(ledgerModelRowSchema),
  agents: z.array(ledgerAgentRowSchema),
  sessions: z.array(ledgerSessionRowSchema),
  recent: z.array(ledgerRecentCallSchema),
  errors: z.array(ledgerErrorRowSchema),
  facets: z.object({
    providers: z.array(ledgerProviderFacetSchema),
    models: z.array(ledgerModelFacetSchema),
  }),
  sources: z.array(ledgerSourceSchema),
  pricesLoaded: z.boolean(),
  priceMeta: ledgerPriceMetaSchema.nullable(),
});
export type LedgerSnapshot = z.infer<typeof ledgerSnapshotSchema>;
