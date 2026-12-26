import { useCallback, useEffect, useState } from "react";
import { SlidersHorizontal } from "lucide-react";
import {
  DEFAULT_REASONING_TRANSLATION_PROVIDER,
  REASONING_TRANSLATION_AUTO_LANGUAGE,
  REASONING_TRANSLATION_PROVIDERS,
  getReasoningTranslationProviderSpec,
} from "@zcode/shared";
import type {
  ReasoningTranslationConfigFieldKey,
  ReasoningTranslationProviderId,
} from "@zcode/shared";
import type { ReasoningTranslationProviderState } from "@zcode/services";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover.js";
import { Switch } from "@/components/ui/switch.js";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select.js";
import { toast } from "@/components/ui/toast.js";
import { useSettings } from "@/hooks/useSettingService.js";
import { useBaseWorkspaceServices } from "@/hooks/useWorkspaceServices.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import { logger } from "@/logger.js";
import { SettingsRow } from "@/settings/SettingsPageParts.js";

/**
 * 思考过程机器翻译（规格：packages/ui/spec/reasoning-translation.md §设置项）。
 *
 * 一级只放一个开关；目标语言、服务与凭据收进行尾的二级弹层，默认界面保持一行。
 * 读写设置走本机权威（useBaseWorkspaceServices）：译文是读者偏好，不属于远端执行环境；
 * 凭据写入也走同一台 Host 的 credentialService，renderer 只写不读。
 */

/** 目标语言候选：值是端点 tag，标签用各语言自己的写法，避免为纯语言名再翻 10 份文案。 */
const TARGET_LANGUAGE_OPTIONS: readonly { value: string; nativeLabel: string }[] = [
  { value: "zh-Hans", nativeLabel: "简体中文" },
  { value: "zh-Hant", nativeLabel: "繁體中文" },
  { value: "en", nativeLabel: "English" },
  { value: "ja", nativeLabel: "日本語" },
  { value: "ko", nativeLabel: "한국어" },
  { value: "de", nativeLabel: "Deutsch" },
  { value: "fr", nativeLabel: "Français" },
  { value: "es", nativeLabel: "Español" },
  { value: "pt", nativeLabel: "Português" },
  { value: "ru", nativeLabel: "Русский" },
];

type ConfigDraft = Partial<Record<ReasoningTranslationConfigFieldKey, string>>;

export function ReasoningTranslationSetting() {
  const { intl } = useZCodeIntl();
  const services = useBaseWorkspaceServices();
  const { settings, loading, update } = useSettings({ services });
  const [saving, setSaving] = useState(false);
  const [providerStates, setProviderStates] = useState<ReasoningTranslationProviderState[] | null>(
    null,
  );
  const [draft, setDraft] = useState<ConfigDraft>({});
  const [configSaving, setConfigSaving] = useState(false);

  const enabled = settings?.reasoningTranslationEnabled === true;
  const targetLanguage =
    settings?.reasoningTranslationTargetLanguage ?? REASONING_TRANSLATION_AUTO_LANGUAGE;
  const provider = settings?.reasoningTranslationProvider ?? DEFAULT_REASONING_TRANSLATION_PROVIDER;
  const label = intl.formatMessage({ id: "settings.reasoningTranslation" });
  const service = services.reasoningTranslationService;
  const providerSpec = getReasoningTranslationProviderSpec(provider);
  const providerState = providerStates?.find((state) => state.id === provider);

  const refreshProviderStates = useCallback(async () => {
    if (!service) {
      setProviderStates([]);
      return;
    }
    try {
      const capabilities = await service.getCapabilities();
      setProviderStates(capabilities.providers);
    } catch (error) {
      // 旧 Host 没有这个通道：按"全部需配置"降级，不让设置页整体报错。
      logger.warn("[settings] 读取思考翻译服务配置失败", { error: String(error) });
      setProviderStates([]);
    }
  }, [service]);

  useEffect(() => {
    if (!enabled) return;
    void refreshProviderStates();
  }, [enabled, refreshProviderStates]);

  // 换服务时清空输入：不能让 A 服务的 Key 顺手存到 B 服务的键下面。
  useEffect(() => {
    setDraft({});
  }, [provider]);

  const save = async (patch: {
    reasoningTranslationEnabled?: boolean;
    reasoningTranslationTargetLanguage?: string;
    reasoningTranslationProvider?: ReasoningTranslationProviderId;
  }) => {
    setSaving(true);
    try {
      await update(patch);
    } catch (error) {
      logger.warn("[settings] 保存思考翻译设置失败", { error: String(error) });
      toast(intl.formatMessage({ id: "settings.reasoningTranslationSaveError" }));
    } finally {
      setSaving(false);
    }
  };

  const saveConfig = async () => {
    if (!service) return;
    setConfigSaving(true);
    try {
      await service.saveProviderConfiguration({ provider, values: draft });
      setDraft({});
      await refreshProviderStates();
    } catch (error) {
      logger.warn("[settings] 保存思考翻译凭据失败", { error: String(error), provider });
      toast(intl.formatMessage({ id: "settings.reasoningTranslationConfigSaveError" }));
    } finally {
      setConfigSaving(false);
    }
  };

  const clearConfig = async () => {
    if (!service) return;
    setConfigSaving(true);
    try {
      await service.clearProviderConfiguration({ provider });
      setDraft({});
      await refreshProviderStates();
    } catch (error) {
      logger.warn("[settings] 清除思考翻译凭据失败", { error: String(error), provider });
      toast(intl.formatMessage({ id: "settings.reasoningTranslationConfigSaveError" }));
    } finally {
      setConfigSaving(false);
    }
  };

  const disabled = loading || saving || configSaving;
  const draftHasValue = Object.values(draft).some((value) => (value ?? "").trim().length > 0);
  const needsConfigLabel = intl.formatMessage({
    id: "settings.reasoningTranslationProviderNeedsConfig",
  });

  return (
    <SettingsRow
      searchId="settings.reasoningTranslation"
      label={label}
      description={intl.formatMessage(
        { id: "settings.reasoningTranslationDescription" },
        { provider: providerSpec?.label ?? provider },
      )}
      control={
        <div className="flex items-center gap-1.5">
          {enabled ? (
            <Popover>
              <PopoverTrigger asChild>
                <Button
                  variant="ghost"
                  size="icon"
                  aria-label={intl.formatMessage({
                    id: "settings.reasoningTranslationAdvanced",
                  })}
                >
                  <SlidersHorizontal />
                </Button>
              </PopoverTrigger>
              <PopoverContent align="end" className="w-72">
                <div className="flex flex-col gap-1.5">
                  <span className="text-ui-sm text-foreground-subtle">
                    {intl.formatMessage({ id: "settings.reasoningTranslationTargetLanguage" })}
                  </span>
                  <Select
                    value={targetLanguage}
                    disabled={disabled}
                    onValueChange={(value) =>
                      void save({ reasoningTranslationTargetLanguage: value })
                    }
                  >
                    <SelectTrigger size="lg" className="w-full min-w-0 justify-between">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value={REASONING_TRANSLATION_AUTO_LANGUAGE}>
                        {intl.formatMessage({ id: "settings.reasoningTranslationTargetAuto" })}
                      </SelectItem>
                      {TARGET_LANGUAGE_OPTIONS.map((option) => (
                        <SelectItem key={option.value} value={option.value}>
                          {option.nativeLabel}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>
                <div className="flex flex-col gap-1.5">
                  <span className="text-ui-sm text-foreground-subtle">
                    {intl.formatMessage({ id: "settings.reasoningTranslationProvider" })}
                  </span>
                  <Select
                    value={provider}
                    disabled={disabled}
                    onValueChange={(value) =>
                      void save({
                        reasoningTranslationProvider: value as ReasoningTranslationProviderId,
                      })
                    }
                  >
                    <SelectTrigger size="lg" className="w-full min-w-0 justify-between">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      {REASONING_TRANSLATION_PROVIDERS.map((spec) => {
                        const state = providerStates?.find((item) => item.id === spec.id);
                        return (
                          <SelectItem key={spec.id} value={spec.id}>
                            {state && !state.ready
                              ? `${spec.label} · ${needsConfigLabel}`
                              : spec.label}
                          </SelectItem>
                        );
                      })}
                    </SelectContent>
                  </Select>
                  <p className="text-ui-sm text-foreground-subtle">
                    {intl.formatMessage({
                      id: "settings.reasoningTranslationProviderDescription",
                    })}
                  </p>
                  {providerSpec?.needsProxyInChina ? (
                    <p className="text-ui-sm text-foreground-subtle">
                      {intl.formatMessage({
                        id: "settings.reasoningTranslationProviderProxyHint",
                      })}
                    </p>
                  ) : null}
                </div>
                {providerSpec && providerSpec.fields.length > 0 ? (
                  <div className="flex flex-col gap-1.5">
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-ui-sm text-foreground-subtle">
                        {providerSpec.label}
                      </span>
                      <span
                        className={
                          providerState?.ready
                            ? "text-ui-sm text-foreground-subtle"
                            : "text-ui-sm text-warning"
                        }
                      >
                        {providerState?.ready
                          ? intl.formatMessage({
                              id: "settings.reasoningTranslationProviderReady",
                            })
                          : needsConfigLabel}
                      </span>
                    </div>
                    {providerSpec.fields.map((field) => (
                      <Input
                        key={field.key}
                        size="lg"
                        type={field.secret ? "password" : "text"}
                        autoComplete="off"
                        spellCheck={false}
                        aria-label={field.label}
                        placeholder={field.placeholder ?? field.label}
                        disabled={disabled}
                        value={draft[field.key] ?? ""}
                        onChange={(event) =>
                          setDraft((previous) => ({
                            ...previous,
                            [field.key]: event.target.value,
                          }))
                        }
                      />
                    ))}
                    <div className="flex items-center gap-1.5">
                      <Button
                        size="sm"
                        variant="secondary"
                        disabled={disabled || !draftHasValue}
                        onClick={() => void saveConfig()}
                      >
                        {intl.formatMessage({ id: "common.save" })}
                      </Button>
                      <Button
                        size="sm"
                        variant="ghost"
                        disabled={disabled}
                        onClick={() => void clearConfig()}
                      >
                        {intl.formatMessage({ id: "settings.reasoningTranslationConfigClear" })}
                      </Button>
                    </div>
                    <p className="text-ui-sm text-foreground-subtle">
                      {intl.formatMessage({
                        id: "settings.reasoningTranslationProviderFieldsHint",
                      })}
                    </p>
                  </div>
                ) : null}
              </PopoverContent>
            </Popover>
          ) : null}
          <Switch
            aria-label={label}
            checked={enabled}
            disabled={disabled}
            onCheckedChange={(checked) => void save({ reasoningTranslationEnabled: checked })}
          />
        </div>
      }
    />
  );
}
