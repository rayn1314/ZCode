import { useEffect, useRef, useState } from "react";
import {
  TID_SETTINGS_INTENT_CONTINUATION_CANCEL_BUTTON,
  TID_SETTINGS_INTENT_CONTINUATION_DIALOG,
  TID_SETTINGS_INTENT_CONTINUATION_EDITOR_FIELD,
  TID_SETTINGS_INTENT_CONTINUATION_EDITOR_PARAM,
  TID_SETTINGS_INTENT_CONTINUATION_ERROR,
  TID_SETTINGS_INTENT_CONTINUATION_RESTORE_BUTTON,
  TID_SETTINGS_INTENT_CONTINUATION_SAVE_BUTTON,
  testId,
} from "@zcode/shared/test-ids";
import type { IntentContinuationPreferences } from "@zcode/shared";
import {
  INTENT_CONTINUATION_WORD_GROUP_MAX,
  parseIntentContinuationWordListDraft,
} from "@zcode/shared";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert.js";
import { Button } from "@/components/ui/button.js";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog.js";
import { Input } from "@/components/ui/input.js";
import { Textarea } from "@/components/ui/textarea.js";
import { toast } from "@/components/ui/toast.js";
import { useConfirmDialog } from "@/hooks/useConfirmDialog.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import { logger } from "@/logger.js";
import {
  createIntentContinuationDraft,
  draftToIntentContinuationPreferences,
  hasIntentContinuationDraftErrors,
  isIntentContinuationDraftAtDefaults,
  isIntentContinuationDraftDirty,
  validateIntentContinuationDraft,
  type IntentContinuationDraft,
  type IntentContinuationDraftField,
} from "@/settings/intentContinuationEditorModel.js";

const WORD_GROUPS = [
  "planMarkers",
  "probeVerbs",
  "doneRoots",
  "handoffMarkers",
  "secondPerson",
] as const satisfies readonly IntentContinuationDraftField[];

const WORD_GROUP_LABEL_KEYS = {
  planMarkers: "settings.intentContinuationGroup.planMarkers",
  probeVerbs: "settings.intentContinuationGroup.probeVerbs",
  doneRoots: "settings.intentContinuationGroup.doneRoots",
  handoffMarkers: "settings.intentContinuationGroup.handoffMarkers",
  secondPerson: "settings.intentContinuationGroup.secondPerson",
} as const;

const WORD_GROUP_HINT_KEYS = {
  planMarkers: "settings.intentContinuationGroupHint.planMarkers",
  probeVerbs: "settings.intentContinuationGroupHint.probeVerbs",
  doneRoots: "settings.intentContinuationGroupHint.doneRoots",
  handoffMarkers: "settings.intentContinuationGroupHint.handoffMarkers",
  secondPerson: "settings.intentContinuationGroupHint.secondPerson",
} as const;

const PARAMS = ["maxTextLength", "minToolCalls", "maxContinuations"] as const;

const PARAM_LABEL_KEYS = {
  maxTextLength: "settings.intentContinuationParam.maxTextLength",
  minToolCalls: "settings.intentContinuationParam.minToolCalls",
  maxContinuations: "settings.intentContinuationParam.maxContinuations",
} as const;

const PARAM_HINT_KEYS = {
  maxTextLength: "settings.intentContinuationParamHint.maxTextLength",
  minToolCalls: "settings.intentContinuationParamHint.minToolCalls",
  maxContinuations: "settings.intentContinuationParamHint.maxContinuations",
} as const;

export function IntentContinuationEditorDialog({
  open,
  onOpenChange,
  preferences,
  enabled,
  saving,
  onSave,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  preferences: unknown;
  enabled: boolean;
  saving: boolean;
  onSave: (preferences: IntentContinuationPreferences) => Promise<void>;
}) {
  const { intl } = useZCodeIntl();
  const confirmDialog = useConfirmDialog();
  const [draft, setDraft] = useState<IntentContinuationDraft>(() =>
    createIntentContinuationDraft(preferences),
  );
  const [savingDraft, setSavingDraft] = useState(false);
  const previousOpen = useRef(false);

  useEffect(() => {
    // 只在对话框打开的那一刻重置草稿；用户在编辑时设置或父级重渲染都不应覆盖输入。
    if (open && !previousOpen.current) setDraft(createIntentContinuationDraft(preferences));
    previousOpen.current = open;
  }, [open, preferences]);

  const errors = validateIntentContinuationDraft(draft);
  const hasErrors = hasIntentContinuationDraftErrors(errors);
  const dirty = isIntentContinuationDraftDirty(draft, preferences);
  const atDefaults = isIntentContinuationDraftAtDefaults(draft);
  const busy = saving || savingDraft;

  const requestClose = async () => {
    if (busy) return;
    if (!dirty) {
      onOpenChange(false);
      return;
    }
    const confirmed = await confirmDialog({
      confirmVariant: "destructive",
      title: intl.formatMessage({ id: "settings.intentContinuationDiscardTitle" }),
      description: intl.formatMessage({ id: "settings.intentContinuationDiscardDescription" }),
      confirmLabel: intl.formatMessage({ id: "settings.intentContinuationDiscardConfirm" }),
    });
    if (confirmed) onOpenChange(false);
  };

  const handleSave = async () => {
    if (hasErrors || busy) return;
    setSavingDraft(true);
    try {
      await onSave(draftToIntentContinuationPreferences(draft, enabled));
      onOpenChange(false);
    } catch (error) {
      logger.warn("[settings] 保存光说不做词表失败", { error: String(error) });
      toast(intl.formatMessage({ id: "settings.intentContinuationSaveError" }));
    } finally {
      setSavingDraft(false);
    }
  };

  const updateField = (field: IntentContinuationDraftField, value: string) => {
    setDraft((current) => ({ ...current, [field]: value }));
  };

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next) void requestClose();
      }}
    >
      <DialogContent
        data-testid={TID_SETTINGS_INTENT_CONTINUATION_DIALOG}
        className="flex max-h-[85vh] flex-col sm:max-w-[640px]"
      >
        <DialogHeader>
          <DialogTitle>
            {intl.formatMessage({ id: "settings.intentContinuationDialogTitle" })}
          </DialogTitle>
          <DialogDescription>
            {intl.formatMessage({ id: "settings.intentContinuationDialogDescription" })}
          </DialogDescription>
        </DialogHeader>
        <Alert variant="warning">
          <AlertTitle>
            {intl.formatMessage({ id: "settings.intentContinuationWarningTitle" })}
          </AlertTitle>
          <AlertDescription>
            {intl.formatMessage({ id: "settings.intentContinuationWarning" })}
          </AlertDescription>
        </Alert>
        <div className="flex-1 space-y-4 overflow-y-auto pr-1">
          {WORD_GROUPS.map((field) => {
            const words = parseIntentContinuationWordListDraft(draft[field]);
            const error = errors[field];
            return (
              <div key={field} className="space-y-1.5">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-ui-base font-medium text-foreground">
                    {intl.formatMessage({ id: WORD_GROUP_LABEL_KEYS[field] })}
                  </span>
                  <span
                    className={
                      words.length > INTENT_CONTINUATION_WORD_GROUP_MAX
                        ? "text-ui-sm text-destructive"
                        : "text-ui-sm text-foreground-subtle"
                    }
                  >
                    {intl.formatMessage(
                      { id: "settings.intentContinuationWordCount" },
                      { count: words.length, max: INTENT_CONTINUATION_WORD_GROUP_MAX },
                    )}
                  </span>
                </div>
                <p className="text-ui-sm leading-5 text-foreground-subtle">
                  {intl.formatMessage({ id: WORD_GROUP_HINT_KEYS[field] })}
                </p>
                <Textarea
                  data-testid={testId(TID_SETTINGS_INTENT_CONTINUATION_EDITOR_FIELD, field)}
                  aria-label={intl.formatMessage({ id: WORD_GROUP_LABEL_KEYS[field] })}
                  aria-invalid={error ? true : undefined}
                  aria-describedby={
                    error ? testId(TID_SETTINGS_INTENT_CONTINUATION_ERROR, field) : undefined
                  }
                  autoFocus={field === WORD_GROUPS[0]}
                  disabled={busy}
                  className="min-h-[96px] max-h-[200px] font-mono"
                  value={draft[field]}
                  onChange={(event) => updateField(field, event.target.value)}
                />
                {error ? (
                  <p
                    id={testId(TID_SETTINGS_INTENT_CONTINUATION_ERROR, field)}
                    className="text-ui-sm text-destructive"
                  >
                    {intl.formatMessage({ id: error.key }, error.values)}
                  </p>
                ) : null}
              </div>
            );
          })}
          <div className="space-y-2">
            <span className="text-ui-base font-medium text-foreground">
              {intl.formatMessage({ id: "settings.intentContinuationParamsTitle" })}
            </span>
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
              {PARAMS.map((field) => {
                const error = errors[field];
                return (
                  <div key={field} className="space-y-1">
                    <label
                      htmlFor={testId(TID_SETTINGS_INTENT_CONTINUATION_EDITOR_PARAM, field)}
                      className="text-ui-sm font-medium text-foreground"
                    >
                      {intl.formatMessage({ id: PARAM_LABEL_KEYS[field] })}
                    </label>
                    <Input
                      id={testId(TID_SETTINGS_INTENT_CONTINUATION_EDITOR_PARAM, field)}
                      data-testid={testId(TID_SETTINGS_INTENT_CONTINUATION_EDITOR_PARAM, field)}
                      inputMode="numeric"
                      aria-invalid={error ? true : undefined}
                      aria-describedby={
                        error ? testId(TID_SETTINGS_INTENT_CONTINUATION_ERROR, field) : undefined
                      }
                      disabled={busy}
                      value={draft[field]}
                      onChange={(event) => updateField(field, event.target.value)}
                    />
                    <p className="text-ui-sm leading-5 text-foreground-subtle">
                      {intl.formatMessage({ id: PARAM_HINT_KEYS[field] })}
                    </p>
                    {error ? (
                      <p
                        id={testId(TID_SETTINGS_INTENT_CONTINUATION_ERROR, field)}
                        className="text-ui-sm text-destructive"
                      >
                        {intl.formatMessage({ id: error.key }, error.values)}
                      </p>
                    ) : null}
                  </div>
                );
              })}
            </div>
          </div>
        </div>
        <DialogFooter className="flex-col gap-2 sm:flex-row sm:justify-between">
          <span className="text-ui-sm text-foreground-subtle">
            {intl.formatMessage({ id: "settings.intentContinuationEffectiveNote" })}
          </span>
          <div className="flex shrink-0 gap-2">
            <Button
              type="button"
              variant="ghost"
              data-testid={TID_SETTINGS_INTENT_CONTINUATION_RESTORE_BUTTON}
              disabled={busy || atDefaults}
              onClick={() => setDraft(createIntentContinuationDraft(undefined))}
            >
              {intl.formatMessage({ id: "settings.intentContinuationRestoreDefaults" })}
            </Button>
            <Button
              type="button"
              variant="outline"
              data-testid={TID_SETTINGS_INTENT_CONTINUATION_CANCEL_BUTTON}
              disabled={busy}
              onClick={() => void requestClose()}
            >
              {intl.formatMessage({ id: "settings.intentContinuationCancel" })}
            </Button>
            <Button
              type="button"
              data-testid={TID_SETTINGS_INTENT_CONTINUATION_SAVE_BUTTON}
              disabled={busy || hasErrors || !dirty}
              onClick={() => void handleSave()}
            >
              {busy
                ? intl.formatMessage({ id: "settings.intentContinuationSaving" })
                : intl.formatMessage({ id: "settings.intentContinuationSave" })}
            </Button>
          </div>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
