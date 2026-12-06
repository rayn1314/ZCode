import { useState } from "react";
import {
  TID_SETTINGS_INTENT_CONTINUATION_EDIT_BUTTON,
  TID_SETTINGS_INTENT_CONTINUATION_SWITCH,
} from "@zcode/shared";
import {
  resolveIntentContinuationPreferences,
  type IntentContinuationPreferences,
} from "@zcode/shared";
import { Button } from "@/components/ui/button.js";
import { Switch } from "@/components/ui/switch.js";
import { toast } from "@/components/ui/toast.js";
import { useSettings } from "@/hooks/useSettingService.js";
import { useBaseWorkspaceServices } from "@/hooks/useWorkspaceServices.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import { logger } from "@/logger.js";
import { IntentContinuationEditorDialog } from "@/settings/IntentContinuationEditorDialog.js";
import { SettingsRow } from "@/settings/SettingsPageParts.js";

/**
 * 光说不做自动继续：开关 + 词表编辑入口。
 * 读写必须走本机权威（useBaseWorkspaceServices），否则远端标签页会把设置写到云机。
 */
export function IntentContinuationSetting() {
  const { intl } = useZCodeIntl();
  const services = useBaseWorkspaceServices();
  const { settings, loading, update } = useSettings({ services });
  const [saving, setSaving] = useState(false);
  const [dialogOpen, setDialogOpen] = useState(false);

  const current = resolveIntentContinuationPreferences(settings?.intentContinuation);
  const enabled = current.enabled;
  const label = intl.formatMessage({ id: "settings.intentContinuation" });

  const saveEnabled = async (next: boolean) => {
    setSaving(true);
    try {
      await update({ intentContinuation: { ...current, enabled: next } });
    } catch (error) {
      logger.warn("[settings] 保存光说不做自动继续开关失败", { error: String(error) });
      toast(intl.formatMessage({ id: "settings.intentContinuationToggleSaveError" }));
    } finally {
      setSaving(false);
    }
  };

  const savePreferences = async (next: IntentContinuationPreferences) => {
    setSaving(true);
    try {
      await update({ intentContinuation: next });
    } finally {
      setSaving(false);
    }
  };

  return (
    <>
      <SettingsRow
        searchId="settings.intentContinuation"
        label={label}
        description={intl.formatMessage({ id: "settings.intentContinuationDescription" })}
        control={
          <Switch
            data-testid={TID_SETTINGS_INTENT_CONTINUATION_SWITCH}
            aria-label={label}
            checked={enabled}
            disabled={loading || saving}
            onCheckedChange={(checked) => void saveEnabled(checked)}
          />
        }
      />
      {enabled ? (
        <SettingsRow
          label={intl.formatMessage({ id: "settings.intentContinuationWordLists" })}
          description={intl.formatMessage({
            id: "settings.intentContinuationWordListsDescription",
          })}
          control={
            <Button
              type="button"
              variant="secondary"
              size="sm"
              data-testid={TID_SETTINGS_INTENT_CONTINUATION_EDIT_BUTTON}
              disabled={loading}
              onClick={() => setDialogOpen(true)}
            >
              {intl.formatMessage({ id: "settings.intentContinuationEdit" })}
            </Button>
          }
        />
      ) : null}
      <IntentContinuationEditorDialog
        open={dialogOpen}
        onOpenChange={setDialogOpen}
        preferences={current}
        enabled={enabled}
        saving={saving}
        onSave={savePreferences}
      />
    </>
  );
}
