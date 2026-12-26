import { memo, useState } from "react";
import {
  TID_CHAT_REASONING_TRANSLATION_ACTION,
  TID_CHAT_REASONING_TRANSLATION_TOOLBAR,
  testId,
} from "@zcode/shared";
import { cn } from "@/components/lib/utils.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import { ReasoningContent, useReasoning } from "@/components/ai-elements/reasoning.js";
import {
  useReasoningTranslation,
  type ReasoningTranslationConfig,
} from "./useReasoningTranslation.js";

/**
 * 思考块正文（规格：packages/ui/spec/reasoning-translation.md §行内交互）。
 *
 * 原文永远是默认视图；译文只是同一区域的可选视图，切换不触发新请求。
 * 工具栏与视图选择都是行级 renderer 局部状态，不进 store、不落盘。
 */
export const ReasoningTranslatedBody = memo(function ReasoningTranslatedBody({
  text,
  streaming,
  sessionKey,
  config,
  contentVariant,
}: {
  text: string;
  streaming: boolean;
  sessionKey: string;
  config: ReasoningTranslationConfig | undefined;
  contentVariant?: "default" | "nested";
}) {
  const { intl } = useZCodeIntl();
  const { isOpen } = useReasoning();
  const [view, setView] = useState<"original" | "translation">("original");
  const translation = useReasoningTranslation({
    text,
    streaming,
    sessionKey,
    config,
    active: isOpen,
  });

  const hasTranslation = translation.translatedCount > 0;
  const showToolbar =
    isOpen &&
    (hasTranslation || translation.state === "translating" || translation.state === "failed");
  const showProgress =
    translation.state !== "failed" && translation.translatedCount < translation.totalCount;
  // 视图选择是粘性的：一旦用户切到译文，后续流式新增的段落以原文形态临时出现，翻好即替换。
  // 没有译文可显示、或开关被关闭时仍按原文渲染，避免出现空内容或"关了还在显示译文"。
  const displayText =
    config?.enabled && view === "translation" && hasTranslation ? translation.translatedText : text;

  return (
    <>
      {showToolbar ? (
        <div
          data-testid={TID_CHAT_REASONING_TRANSLATION_TOOLBAR}
          className="mt-2 flex flex-wrap items-center gap-2 text-ui-sm text-foreground-subtle"
        >
          {hasTranslation ? (
            <div className="flex items-center gap-1">
              <TranslationActionButton
                action="original"
                label={intl.formatMessage({ id: "chat.reasoning.translationOriginal" })}
                active={view === "original"}
                onClick={() => setView("original")}
              />
              <TranslationActionButton
                action="translation"
                label={intl.formatMessage({ id: "chat.reasoning.translationView" })}
                active={view === "translation"}
                onClick={() => setView("translation")}
              />
            </div>
          ) : null}
          {showProgress && translation.totalCount > 0 ? (
            <span>
              {intl.formatMessage(
                { id: "chat.reasoning.translationProgress" },
                {
                  done: String(translation.translatedCount),
                  total: String(translation.totalCount),
                },
              )}
            </span>
          ) : null}
          {translation.state === "failed" ? (
            <>
              <span>
                {intl.formatMessage({
                  id:
                    translation.failureCode === "configuration_required"
                      ? "chat.reasoning.translationProviderNotConfigured"
                      : "chat.reasoning.translationFailed",
                })}
              </span>
              <TranslationActionButton
                action="retry"
                label={intl.formatMessage({ id: "chat.reasoning.translationRetry" })}
                onClick={translation.retry}
              />
            </>
          ) : null}
        </div>
      ) : null}
      <ReasoningContent variant={contentVariant}>{displayText}</ReasoningContent>
    </>
  );
});

function TranslationActionButton({
  action,
  label,
  active = false,
  onClick,
}: {
  action: "original" | "translation" | "retry";
  label: string;
  active?: boolean;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      data-testid={testId(TID_CHAT_REASONING_TRANSLATION_ACTION, action)}
      aria-pressed={action === "retry" ? undefined : active}
      className={cn(
        "rounded px-1.5 py-0.5 transition-colors hover:text-foreground",
        active ? "bg-surface-hover text-foreground" : "text-foreground-subtle",
      )}
      onClick={onClick}
    >
      {label}
    </button>
  );
}
