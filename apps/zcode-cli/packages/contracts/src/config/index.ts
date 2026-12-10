// Config Port - Scoped configuration with change notification

import { join } from "node:path";
import type { CollaborationMode } from "../interfaces/session.port.js";
import type { McpServerConfig } from "../interfaces/mcp.port.js";
import type { HooksRuntimeConfig, HooksRuntimeConfigPatch } from "../hooks/index.js";
import type { PluginConfig, PluginOptionValues } from "../plugins/index.js";
import { resolveZCodeDataRoot } from "../path/userDataRoot.js";

/**
 * 用户级数据根：宿主进程可按产品身份重定向（并排安装的客户端各用各的会话库、凭据与设置）。
 * 在模块加载时解析一次，进程内所有默认路径必须收敛到同一个根，否则会出现
 * 「桌面读新根、Agent 写旧根」的分裂。
 */
const defaultDataRoot = resolveZCodeDataRoot();

// ============================================================
// Config Key Types
// ============================================================

export const ConfigKey = {
  ModelStreamIdleTimeout: "modelStream.idleTimeoutMs",

  // Permission
  PermissionMode: "permission.mode",
  PermissionAllowedTools: "permission.allowedTools",
  PermissionDisallowedTools: "permission.disallowedTools",
  PermissionAutoApproveHighRisk: "permission.autoApproveHighRisk",
  PermissionAllowMediumRiskInAuto: "permission.allowMediumRiskInAuto",

  // Storage
  StorageDir: "storage.dir",
  StorageSessionDbPath: "storage.sessionDbPath",

  // Network
  HttpProxy: "network.httpProxy",
  NoProxy: "network.noProxy",
  CaCertFile: "network.caCertFile",
  HttpTimeout: "network.timeout",

  // Features
  FeatureCompact: "features.compact",
  FeatureRewind: "features.rewind",
  FeatureSubagent: "features.subagent",
  FeatureMemory: "features.memory",
  FeatureSkill: "features.skill",
  FeatureMcp: "features.mcp",

  // Memory
  MemoryUse: "memory.use",

  // MCP
  McpServers: "mcp.servers",

  // Plugins
  PluginsEnabled: "plugins.enabled",
  PluginsDirs: "plugins.dirs",
  PluginsEnabledPlugins: "plugins.enabledPlugins",
  PluginsExtraKnownMarketplaces: "plugins.extraKnownMarketplaces",
  PluginsOptions: "plugins.options",
  PluginsSuppressedBuiltins: "plugins.suppressedBuiltins",

  // Skills
  SkillsEnabled: "skills.enabled",
  SkillsIncludeInstructions: "skills.includeInstructions",
  SkillsMetadataBudget: "skills.metadataBudget",
  SkillsRoots: "skills.roots",

  // Skill / Command 可用性覆盖（按 SKILL.md / 命令 .md 的绝对路径过滤）
  SkillOverrides: "skill",
  CommandOverrides: "command",

  // Logging
  LogLevel: "logging.level",
  LogFormat: "logging.format",

  // Tool Concurrency
  ToolConcurrencyMax: "toolConcurrency.maxConcurrency",

  // Subagent dispatch（进程级驻留座位闸门的上界）
  SubagentsMaxConcurrent: "subagents.maxConcurrent",

  // Model anomaly guards
  ModelAnomalyGuard: "modelAnomalyGuard",

  // Context compaction controls（用户可配置的压缩开关；窗口/预算仍由模型推导）
  Compact: "compact",

  // Hooks
  Hooks: "hooks",

  // UI
  UiLocale: "ui.locale",
  UiTheme: "ui.theme",
} as const;

export type ConfigKey = (typeof ConfigKey)[keyof typeof ConfigKey];

// ============================================================
// Config Value Types
// ============================================================

export type ConfigValue<K extends ConfigKey> = K extends "modelStream.idleTimeoutMs"
  ? number
  : K extends "permission.mode"
    ? CollaborationMode
    : K extends "permission.allowedTools" | "permission.disallowedTools"
      ? string[]
      : K extends "permission.autoApproveHighRisk" | "permission.allowMediumRiskInAuto"
        ? boolean
        : K extends
              | "storage.dir"
              | "storage.sessionDbPath"
              | "network.httpProxy"
              | "network.noProxy"
              | "network.caCertFile"
          ? string | undefined
          : K extends "network.timeout"
            ? number
            : K extends
                  | "features.compact"
                  | "features.rewind"
                  | "features.subagent"
                  | "features.memory"
                  | "features.skill"
                  | "features.mcp"
                  | "skills.enabled"
                  | "skills.includeInstructions"
              ? boolean
              : K extends "memory.use"
                ? boolean
                : K extends "skills.metadataBudget"
                  ? number
                  : K extends "skills.roots"
                    ? string[]
                    : K extends "skill" | "command"
                      ? Record<string, SkillCommandOverride>
                      : K extends "mcp.servers"
                        ? Record<string, McpServerConfig>
                        : K extends "plugins.enabled"
                          ? boolean
                          : K extends "plugins.dirs"
                            ? string[]
                            : K extends "plugins.enabledPlugins"
                              ? Record<string, boolean>
                              : K extends "plugins.extraKnownMarketplaces"
                                ? PluginConfig["extraKnownMarketplaces"]
                                : K extends "plugins.options"
                                  ? Record<string, PluginOptionValues>
                                  : K extends "plugins.suppressedBuiltins"
                                    ? string[]
                                    : K extends "logging.level"
                                      ? "debug" | "info" | "warn" | "error"
                                      : K extends "logging.format"
                                        ? "text" | "json"
                                        : K extends
                                              | "toolConcurrency.maxConcurrency"
                                              | "subagents.maxConcurrent"
                                          ? number
                                          : K extends "modelAnomalyGuard"
                                            ? ModelAnomalyGuardConfig
                                            : K extends "compact"
                                              ? CompactConfig
                                              : K extends "hooks"
                                                ? HooksRuntimeConfig
                                                : K extends "ui.locale"
                                                  ? UiLocale
                                                  : K extends "ui.theme"
                                                    ? UiThemePreference
                                                    : unknown;

// ============================================================
// Config Scope
// ============================================================

export const ConfigScope = {
  System: "system",
  User: "user",
  Project: "project",
  Session: "session",
  Env: "env",
  Cli: "cli",
} as const;

export type ConfigScope = (typeof ConfigScope)[keyof typeof ConfigScope];

export const ConfigScopePriority: Record<ConfigScope, number> = {
  [ConfigScope.System]: 0,
  [ConfigScope.User]: 10,
  [ConfigScope.Project]: 20,
  [ConfigScope.Session]: 30,
  [ConfigScope.Env]: 40,
  [ConfigScope.Cli]: 50,
};

// ============================================================
// Config Source
// ============================================================

export interface ConfigSource {
  scope: ConfigScope;
  key: ConfigKey;
  value: unknown;
  path?: string; // For file-based configs, the file path
}

// ============================================================
// Skill / Command 可用性覆盖
// ============================================================

// 按绝对路径覆盖单个 skill / 命令是否可用。未列出的条目默认可用，
// 只有显式 enable:false 才会在发现阶段被过滤掉。
export interface SkillCommandOverride {
  enable?: boolean;
}

// ============================================================
// Runtime Config
// ============================================================

export interface RuntimeConfig {
  modelStream: ModelStreamConfig;
  permission: {
    mode: CollaborationMode;
    allowedTools: string[];
    disallowedTools: string[];
    autoApproveHighRisk: boolean;
    allowMediumRiskInAuto: boolean;
  };
  storage: {
    dir: string;
    sessionDbPath: string;
  };
  network: {
    httpProxy?: string;
    noProxy?: string;
    caCertFile?: string;
    timeout: number;
  };
  features: {
    compact: boolean;
    rewind: boolean;
    subagent: boolean;
    memory: boolean;
    skill: boolean;
    mcp: boolean;
  };
  memory: {
    use: boolean;
  };
  mcp: {
    servers: Record<string, McpServerConfig>;
  };
  plugins: PluginConfig;
  skills: {
    enabled: boolean;
    includeInstructions: boolean;
    metadataBudget: number;
    roots: string[];
    [skillPath: string]: boolean | number | string[] | { enable?: boolean };
  };
  // key 为 SKILL.md 绝对路径，value.enable=false 表示禁用该 skill
  skillOverrides: Record<string, SkillCommandOverride>;
  // key 为命令 .md 绝对路径，value.enable=false 表示禁用该命令
  commandOverrides: Record<string, SkillCommandOverride>;
  logging: {
    level: "debug" | "info" | "warn" | "error";
    format: "text" | "json";
  };
  toolConcurrency: ToolConcurrencyConfig;
  subagents: SubagentsConfig;
  modelAnomalyGuard: ModelAnomalyGuardConfig;
  compact: CompactConfig;
  hooks: HooksRuntimeConfig;
  ui: {
    locale: UiLocale;
    theme: UiThemePreference;
  };
}

export interface RuntimeConfigPatch {
  modelStream?: Partial<ModelStreamConfig>;
  permission?: Partial<RuntimeConfig["permission"]>;
  storage?: Partial<RuntimeConfig["storage"]>;
  network?: Partial<RuntimeConfig["network"]>;
  features?: Partial<RuntimeConfig["features"]>;
  memory?: Partial<RuntimeConfig["memory"]>;
  mcp?: Partial<RuntimeConfig["mcp"]>;
  plugins?: Partial<RuntimeConfig["plugins"]>;
  skills?: Partial<RuntimeConfig["skills"]>;
  skillOverrides?: RuntimeConfig["skillOverrides"];
  commandOverrides?: RuntimeConfig["commandOverrides"];
  logging?: Partial<RuntimeConfig["logging"]>;
  toolConcurrency?: Partial<RuntimeConfig["toolConcurrency"]>;
  subagents?: Partial<RuntimeConfig["subagents"]>;
  modelAnomalyGuard?: Partial<RuntimeConfig["modelAnomalyGuard"]>;
  compact?: Partial<RuntimeConfig["compact"]>;
  hooks?: HooksRuntimeConfigPatch;
  ui?: Partial<RuntimeConfig["ui"]>;
}

export type SupportedLocale = "en-US" | "zh-CN";
export type UiLocale = SupportedLocale | "auto";
export type UiThemeMode = "dark" | "light";
export type UiThemePreference = UiThemeMode | "auto";

export const DEFAULT_MODEL_STREAM_IDLE_TIMEOUT_MS = 600_000;

/**
 * 子代理派发面上限：**进程级**驻留座位闸门的容量（同一 CLI 进程内所有会话共享）。
 * 缺省 10，与业界 Codex/Claude Code 的会话内子代理上界同量级；配置面范围校验 1–64。
 * 定义在 DefaultRuntimeConfig 之前：模块顶层对象字面量直接引用它，受 TDZ 约束。
 */
export const DEFAULT_SUBAGENT_MAX_CONCURRENT = 10;

export interface SubagentsConfig {
  /** 同时驻留（未终态）的子代理数量上限；≥ 1，超出派发按 FIFO 等座。 */
  maxConcurrent: number;
}

export interface ModelStreamConfig {
  idleTimeoutMs: number;
}

export const DefaultRuntimeConfig: RuntimeConfig = {
  modelStream: {
    idleTimeoutMs: DEFAULT_MODEL_STREAM_IDLE_TIMEOUT_MS,
  },
  permission: {
    mode: "build",
    allowedTools: [],
    disallowedTools: [],
    autoApproveHighRisk: false,
    allowMediumRiskInAuto: false,
  },
  storage: {
    dir: defaultDataRoot,
    sessionDbPath: join(defaultDataRoot, "cli", "db", "db.sqlite"),
  },
  network: {
    timeout: 180000,
  },
  features: {
    compact: true,
    rewind: true,
    subagent: true,
    memory: true,
    skill: true,
    mcp: true,
  },
  memory: {
    use: true,
  },
  mcp: {
    servers: {},
  },
  plugins: {
    dirs: [],
    enabled: true,
    enabledPlugins: {},
    extraKnownMarketplaces: {},
    options: {},
    suppressedBuiltins: [],
  },
  skills: {
    enabled: true,
    includeInstructions: true,
    metadataBudget: 20_000,
    roots: [],
  },
  skillOverrides: {},
  commandOverrides: {},
  logging: {
    level: "info",
    format: "text",
  },
  toolConcurrency: {
    maxConcurrency: 10,
  },
  subagents: {
    maxConcurrent: DEFAULT_SUBAGENT_MAX_CONCURRENT,
  },
  modelAnomalyGuard: {
    maxBudgetWarningsPerTurn: 3,
    repeatedToolCallWarningThreshold: 3,
    repeatedToolResultWarningThreshold: 2,
    repetitionLoopMaxResends: 2,
  },
  // 默认空对象 = 不写任何压缩开关，运行时按既有公式与默认门控运行。
  compact: {},
  hooks: {
    enabled: false,
    events: {},
    maxOutputBytes: 32768,
    timeoutMs: 60000,
  },
  ui: {
    locale: "en-US",
    theme: "auto",
  },
};

// ============================================================
// Tool Concurrency Config
// ============================================================

export interface ToolConcurrencyConfig {
  maxConcurrency: number;
}

export interface ModelAnomalyGuardConfig {
  toolCallWarningThreshold?: number;
  repeatedToolCallWarningThreshold: number;
  maxBudgetWarningsPerTurn: number;
  /**
   * 相同调用在最近 10 个工具批次内拿到相同结果、累计达到该次数时提醒模型；0 关闭。
   * 缺省按 2（第一次重复）处理。见 docs/design/v2/loop/model-anomaly-fallbacks.md §4.3。
   */
  repeatedToolResultWarningThreshold?: number;
  /**
   * 单轮回复陷入重复循环时，同一模型请求最多中断并原样重发的次数；0 关闭检测。
   * 缺省按 2 处理。见 docs/design/v2/loop/model-anomaly-fallbacks.md §5。
   */
  repetitionLoopMaxResends?: number;
}

/**
 * CLI 文件级压缩配置（`compact` 段）。
 *
 * 只含用户可配置开关：`contextWindow` / `maxOutputTokens` / 预算策略由运行时按当前模型
 * 推导并强制覆盖，配置文件写不进来（core 不变式 I3）。字段与 core 的
 * `AutoCompactPolicyConfig` 用户可写面结构兼容，可安全赋给 `AgentRuntimeConfig.compact`。
 */
export interface CompactConfig {
  /** 压缩总开关；false 关闭全部自动/响应式压缩路径。 */
  enabled?: boolean;
  /** 自动压缩的安全余量（tokens，1000–100000）；缺省沿用默认余量 13000。 */
  bufferTokens?: number;
  /** 局部压缩：清理较早的工具结果正文。 */
  microcompact?: {
    enabled?: boolean;
    thresholdTokens?: number;
    idleThresholdMinutes?: number;
    keepRecentToolResults?: number;
    compactableToolNames?: readonly string[];
    clearErrorResults?: boolean;
    minTokenSavings?: number;
  };
  /** 轮末主动压缩。 */
  postTurnEnabled?: boolean;
  /** 轮末压缩阈值的提前量（0–100000 tokens）：轮末阈值 = 自动阈值 − 本值；0 = 相同。 */
  postTurnThresholdOffsetTokens?: number;
  /** 模型降档提前压。 */
  modelDownshiftEnabled?: boolean;
}

/**
 * 压缩配置逐字段合并（`base` 为低优先级来源，`over` 为高优先级来源）。
 *
 * **不能浅展开**：`microcompact` 是嵌套对象，任何一层只表达一个子键时浅展开都会把
 * 另一层的其余子键（`thresholdTokens` / `idleThresholdMinutes` / `minTokenSavings` /
 * `compactableToolNames`）整段抹掉——配置写着但静默不生效。
 * 三处合并（配置源之间、ConfigStore 写入、会话级覆盖文件级）共用这一份实现。
 */
export function mergeCompactConfig(
  base: CompactConfig | undefined,
  over: CompactConfig | undefined,
): CompactConfig {
  return {
    ...base,
    ...over,
    ...(base?.microcompact || over?.microcompact
      ? { microcompact: { ...base?.microcompact, ...over?.microcompact } }
      : {}),
  };
}

// ============================================================
// Config Port Interface
// ============================================================

export interface Unsubscribe {
  (): void;
}

export interface ConfigObserver {
  subscribe<K extends ConfigKey>(
    key: K,
    handler: (value: ConfigValue<K>, prev: ConfigValue<K>) => void,
  ): Unsubscribe;
  subscribeAll(handler: (key: ConfigKey, value: unknown, prev: unknown) => void): Unsubscribe;
}

export interface ConfigPort {
  // Get configuration value
  get<K extends ConfigKey>(key: K): ConfigValue<K>;
  getAll(): RuntimeConfig;

  // Check if key exists
  has(key: ConfigKey): boolean;

  // Set configuration value (runtime only, not persisted by default)
  set<K extends ConfigKey>(key: K, value: ConfigValue<K>): void;

  // Get observer for scoped subscriptions
  observe(): ConfigObserver;

  // Get all sources for a key (for debugging/audit)
  getSources(key: ConfigKey): ConfigSource[];

  // Merge additional config (e.g., from file/env)
  merge(config: RuntimeConfigPatch, scope: ConfigScope): void;
}
