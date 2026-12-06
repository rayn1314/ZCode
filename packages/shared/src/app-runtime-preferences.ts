import { z } from "zod";
import type { AppSettings } from "./protocol.js";
import {
  DEFAULT_ZCODE_COMPACTION_PREFERENCES,
  zcodeCompactionPreferencesSchema,
} from "./compaction-preferences.js";
import { resolveIntentContinuationPreferences } from "./intent-continuation-preferences.js";

export const appToolSearchModeSchema = z.enum(["auto", "local", "off"]);
export type AppToolSearchMode = z.infer<typeof appToolSearchModeSchema>;
/**
 * App 设置缺省的 ToolSearch 模式：设置 schema、Host 偏好响应与设置页初始显示都读这一处。
 * 独立 CLI 不读 App 设置，默认值另行定义；旧 Host 协议响应缺字段时仍按 off 解析。
 */
export const DEFAULT_APP_TOOL_SEARCH_MODE: AppToolSearchMode = "off";

export const APP_RUNTIME_PREFERENCES_CHANGED_BROADCAST_CHANNEL = "settings:app-runtime-preferences";
export const ASK_USER_QUESTION_E2E_CLOCK_SCALE_ENV = "ZCODE_E2E_ASK_USER_QUESTION_CLOCK_SCALE";

export const appRuntimePreferencesChangedBroadcastPayloadSchema = z
  .object({
    askUserQuestionAutoResolutionEnabled: z.boolean(),
    // 缺失（旧 sender）按「未设置即开启」处理，避免旧 Host 广播把新窗口的开关误关。
    permissionRequestAutoDenyEnabled: z.boolean().default(true),
    modelIoFullRetentionEnabled: z.boolean().default(false),
    // 压缩偏好随广播跨窗口同步；缺失（旧 sender）按「维持现状」默认值处理。
    compaction: zcodeCompactionPreferencesSchema.default(DEFAULT_ZCODE_COMPACTION_PREFERENCES),
    pluginAutoRecommendationEnabled: z.boolean().default(false),
  })
  .strict();

export type AppRuntimePreferencesChangedBroadcastPayload = z.infer<
  typeof appRuntimePreferencesChangedBroadcastPayloadSchema
>;

/**
 * 全局执行偏好：描述「我这个人的使用习惯与成本偏好」，换一台机器执行也应一样。
 * 本机 setting.json 是唯一权威，比对后下发到每台在线执行环境的 setting.json 副本。
 * 分类判据见 packages/ui/spec/settings-scope-model.md（三类归属模型）。
 *
 * 新增字段只改这里：Host 热更新订阅与跨设备下发都读这份清单，避免逐页漏字段。
 */
export const GLOBAL_EXECUTION_SETTING_KEYS = [
  "askUserQuestionAutoResolutionEnabled",
  "permissionRequestAutoDenyEnabled",
  "modelIoFullRetentionEnabled",
  "pluginAutoRecommendationEnabled",
  "toolSearchMode",
  "nativeSearchEnhancementsEnabled",
  "compactionBufferTokens",
  "compactionMicrocompactEnabled",
  "compactionMicrocompactKeepRecentToolResults",
  "compactionMicrocompactClearErrorResults",
  "compactionPostTurnEnabled",
  "compactionPostTurnThresholdOffsetTokens",
  "compactionModelDownshiftEnabled",
  "intentContinuation",
] as const satisfies readonly (keyof AppSettings)[];

export type GlobalExecutionSettingKey = (typeof GLOBAL_EXECUTION_SETTING_KEYS)[number];

export function isGlobalExecutionSettingKey(key: string): key is GlobalExecutionSettingKey {
  return (GLOBAL_EXECUTION_SETTING_KEYS as readonly string[]).includes(key);
}

/**
 * 本机 AppSettings → 下发到设备 setting 的补丁：13 键完整显式值。
 *
 * 这是 setting→setting 的原样复制，**不走** resolveCompactionPreferencesFromSettings 的
 * 协议层归一——那是 setting→协议偏好用的，会把 bufferTokens 的「自动」(null/undefined) 改写成
 * 默认 13000，破坏原语义。缺省布尔按产品默认补齐，枚举与数字原值透传。
 */
export function resolveGlobalExecutionSettingsPatch(
  settings: AppSettings,
): Pick<AppSettings, GlobalExecutionSettingKey> {
  return {
    askUserQuestionAutoResolutionEnabled: settings.askUserQuestionAutoResolutionEnabled !== false,
    permissionRequestAutoDenyEnabled: settings.permissionRequestAutoDenyEnabled !== false,
    modelIoFullRetentionEnabled: settings.modelIoFullRetentionEnabled === true,
    pluginAutoRecommendationEnabled: settings.pluginAutoRecommendationEnabled === true,
    toolSearchMode: settings.toolSearchMode ?? DEFAULT_APP_TOOL_SEARCH_MODE,
    nativeSearchEnhancementsEnabled: settings.nativeSearchEnhancementsEnabled !== false,
    compactionBufferTokens: settings.compactionBufferTokens ?? null,
    compactionMicrocompactEnabled: settings.compactionMicrocompactEnabled === true,
    compactionMicrocompactKeepRecentToolResults:
      settings.compactionMicrocompactKeepRecentToolResults ?? 5,
    compactionMicrocompactClearErrorResults:
      settings.compactionMicrocompactClearErrorResults === true,
    compactionPostTurnEnabled: settings.compactionPostTurnEnabled === true,
    compactionPostTurnThresholdOffsetTokens: settings.compactionPostTurnThresholdOffsetTokens ?? 0,
    compactionModelDownshiftEnabled: settings.compactionModelDownshiftEnabled === true,
    intentContinuation: resolveIntentContinuationPreferences(settings.intentContinuation),
  };
}
