/**
 * 上下文面板「临时窗口」控件（spec: apps/zcode-cli/packages/core/spec/session-context-window-override.md）。
 *
 * 用户痛点在设置页改模型窗口给输出留冗余，但关键任务恰好差一条消息。这里提供一个
 * 会话级临时入口：输入当前生效窗口 + −10K/+10K 快捷按钮，只对本会话后续消息生效，
 * 不写模型设置、不落盘；切模型或重启即恢复默认（由 runtime 状态机保证）。
 *
 * 控件是纯受控件：生效值、覆盖态、在飞与禁用都由宿主传入；`onApply(null)` = 恢复默认。
 */
import { useCallback, useEffect, useRef, useState } from "react";
import {
  TID_CHAT_CONTEXT_WINDOW_INPUT,
  TID_CHAT_CONTEXT_WINDOW_MINUS,
  TID_CHAT_CONTEXT_WINDOW_PERSIST,
  TID_CHAT_CONTEXT_WINDOW_PLUS,
  TID_CHAT_CONTEXT_WINDOW_RESET,
} from "@zcode/shared/test-ids";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";
import { useAlertDialog } from "@/hooks/useAlertDialog.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import { formatCompactTokenNumber } from "@/lib/tokenNumberFormat.js";

/** 快捷 +/- 步长（tokens）。 */
export const CONTEXT_WINDOW_STEP_TOKENS = 10_000;
/** 面板/K 输入的合法下界（tokens）。 */
export const CONTEXT_WINDOW_MIN_TOKENS = 1_000;
/** 面板/K 输入的合法上界（tokens）；只防误输，不声明模型真实上限。 */
export const CONTEXT_WINDOW_MAX_TOKENS = 10_000_000;
/** K 输入的合法上界（千 tokens）。 */
export const CONTEXT_WINDOW_MAX_INPUT_K = 10_000;

export type ContextWindowInputParse = { kind: "value"; tokens: number } | { kind: "invalid" };

/**
 * K 单位输入解析（与设置页「安全余量」同口径）：1–10000 的整数 K → tokens；
 * 其余（小数、越界、非数字、空串）一律 invalid，不静默夹紧。
 */
export function parseContextWindowInputK(raw: string): ContextWindowInputParse {
  const trimmed = raw.trim();
  if (!/^\d+$/u.test(trimmed)) {
    return { kind: "invalid" };
  }
  const thousands = Number(trimmed);
  if (
    !Number.isInteger(thousands) ||
    thousands < CONTEXT_WINDOW_MIN_TOKENS / 1_000 ||
    thousands > CONTEXT_WINDOW_MAX_INPUT_K
  ) {
    return { kind: "invalid" };
  }
  return { kind: "value", tokens: thousands * 1_000 };
}

/** 快捷步进结果夹紧到合法区间：按钮动作永远产出合法值。 */
export function clampContextWindowTokens(tokens: number): number {
  if (!Number.isFinite(tokens)) {
    return CONTEXT_WINDOW_MIN_TOKENS;
  }
  const floored = Math.floor(tokens);
  return Math.min(CONTEXT_WINDOW_MAX_TOKENS, Math.max(CONTEXT_WINDOW_MIN_TOKENS, floored));
}

/** 生效窗口 → 输入框草稿：千 tokens 四舍五入；未知窗口给空串。 */
export function formatContextWindowAsKDraft(tokens: number | null): string {
  if (tokens === null || !Number.isFinite(tokens) || tokens <= 0) {
    return "";
  }
  return String(Math.round(tokens / 1_000));
}

export interface ContextWindowOverrideControlProps {
  /** 当前生效窗口（tokens；null = 未知）。 */
  effectiveWindow: number | null;
  /** 是否已被会话级临时覆盖。 */
  overridden: boolean;
  /** 覆盖命令在飞。 */
  pending?: boolean;
  /** 宿主禁用（composer 恢复中、配额拦截等）。 */
  disabled?: boolean;
  /** 应用覆盖；`null` = 恢复默认。 */
  onApply: (windowTokens: number | null) => void;
  /**
   * 持久应用到模型设置：复用设置页同一条写入路径，只在用户确认后调用。
   * 未提供时不渲染入口（草稿态、旧宿主等）；失败提示由宿主负责。
   */
  onPersist?: (windowTokens: number) => Promise<void>;
}

export function ContextWindowOverrideControl({
  effectiveWindow,
  overridden,
  pending = false,
  disabled = false,
  onApply,
  onPersist,
}: ContextWindowOverrideControlProps) {
  const { intl, locale } = useZCodeIntl();
  const requestAlert = useAlertDialog();
  const [draft, setDraft] = useState(() => formatContextWindowAsKDraft(effectiveWindow));
  const [invalid, setInvalid] = useState(false);
  const [persisting, setPersisting] = useState(false);
  // 编辑中输入的草稿不能被外部值刷新覆盖；失焦提交或生效值本身变化时再同步。
  const editingRef = useRef(false);
  // 写入按钮抢焦点不能顺带把草稿提交成临时覆盖：取消确认必须什么都不改。
  const persistButtonRef = useRef<HTMLButtonElement | null>(null);

  useEffect(() => {
    if (editingRef.current) {
      return;
    }
    setDraft(formatContextWindowAsKDraft(effectiveWindow));
    setInvalid(false);
  }, [effectiveWindow]);

  const commitDraft = useCallback(() => {
    const parsed = parseContextWindowInputK(draft);
    if (parsed.kind === "invalid") {
      setInvalid(true);
      return;
    }
    setInvalid(false);
    if (parsed.tokens === effectiveWindow) {
      return;
    }
    onApply(parsed.tokens);
  }, [draft, effectiveWindow, onApply]);

  const step = useCallback(
    (delta: number) => {
      const parsed = parseContextWindowInputK(draft);
      const base =
        parsed.kind === "value" ? parsed.tokens : (effectiveWindow ?? CONTEXT_WINDOW_MIN_TOKENS);
      setInvalid(false);
      onApply(clampContextWindowTokens(base + delta));
    },
    [draft, effectiveWindow, onApply],
  );

  const controlsDisabled = disabled || pending || persisting;
  const draftTokens = parseContextWindowInputK(draft);
  // 输入框用 K，表盘用「万」；同屏把草稿换算成紧凑值，免得用户在两套量纲之间心算。
  const draftCompactLabel =
    draftTokens.kind === "value" ? formatCompactTokenNumber(locale, draftTokens.tokens) : null;

  // 持久应用与临时覆盖共用输入框的解析结果，不另造取值规则；确认弹层走全局 Host，
  // 避免嵌在 usage 弹层里被关闭/遮挡。
  const handlePersist = useCallback(async () => {
    if (!onPersist) return;
    const parsed = parseContextWindowInputK(draft);
    if (parsed.kind === "invalid") {
      setInvalid(true);
      return;
    }
    const tokens = parsed.tokens;
    const confirmed = await requestAlert({
      title: intl.formatMessage({ id: "chat.contextUsage.windowOverride.persistTitle" }),
      description: intl.formatMessage(
        { id: "chat.contextUsage.windowOverride.persistDescription" },
        { window: formatCompactTokenNumber(locale, tokens) },
      ),
      actionLabel: intl.formatMessage({ id: "chat.contextUsage.windowOverride.persistConfirm" }),
    });
    if (!confirmed) return;
    setPersisting(true);
    try {
      await onPersist(tokens);
    } finally {
      setPersisting(false);
    }
  }, [draft, intl, locale, onPersist, requestAlert]);

  const valueLabel =
    effectiveWindow !== null
      ? intl.formatMessage(
          { id: "chat.contextUsage.windowOverride.current" },
          { window: formatCompactTokenNumber(locale, effectiveWindow) },
        )
      : intl.formatMessage({ id: "chat.contextUsage.windowOverride.unknown" });
  const persistLabel = intl.formatMessage({
    id: persisting
      ? "chat.contextUsage.windowOverride.persistBusy"
      : "chat.contextUsage.windowOverride.persist",
  });

  return (
    <div className="space-y-2 border-t border-border pt-3">
      <div className="flex min-w-0 items-center gap-2">
        <span className="shrink-0 text-ui-base font-medium text-foreground">
          {intl.formatMessage({ id: "chat.contextUsage.windowOverride.title" })}
        </span>
        <span className="ml-auto shrink-0 font-mono text-ui-sm tabular-nums text-foreground-subtle">
          {valueLabel}
        </span>
      </div>
      <div className="flex flex-wrap items-center gap-1.5">
        <div className="flex items-center gap-1">
          <Input
            aria-label={intl.formatMessage({ id: "chat.contextUsage.windowOverride.title" })}
            className="w-16 text-right font-mono tabular-nums"
            data-testid={TID_CHAT_CONTEXT_WINDOW_INPUT}
            disabled={controlsDisabled}
            inputMode="numeric"
            max={CONTEXT_WINDOW_MAX_INPUT_K}
            min={1}
            step={1}
            type="number"
            value={draft}
            aria-invalid={invalid || undefined}
            onBlur={(event) => {
              // 写入按钮要读草稿：让它拿到焦点，不能顺带触发「失焦即应用」。
              if (event.relatedTarget === persistButtonRef.current) {
                return;
              }
              editingRef.current = false;
              commitDraft();
            }}
            onChange={(event) => {
              editingRef.current = true;
              setInvalid(false);
              setDraft(event.target.value);
            }}
            onFocus={() => {
              editingRef.current = true;
            }}
            onKeyDown={(event) => {
              if (event.key === "Enter") {
                event.preventDefault();
                commitDraft();
              } else if (event.key === "Escape") {
                editingRef.current = false;
                setDraft(formatContextWindowAsKDraft(effectiveWindow));
                setInvalid(false);
              }
            }}
          />
          <span className="text-ui-sm text-foreground-subtle">K</span>
          {draftCompactLabel ? (
            <span className="font-mono text-ui-sm tabular-nums text-foreground-subtle">
              = {draftCompactLabel}
            </span>
          ) : null}
        </div>
        <Button
          aria-label={intl.formatMessage({ id: "chat.contextUsage.windowOverride.minus" })}
          className="px-2 font-mono"
          data-testid={TID_CHAT_CONTEXT_WINDOW_MINUS}
          disabled={controlsDisabled}
          size="sm"
          type="button"
          variant="secondary"
          onClick={() => step(-CONTEXT_WINDOW_STEP_TOKENS)}
        >
          −10K
        </Button>
        <Button
          aria-label={intl.formatMessage({ id: "chat.contextUsage.windowOverride.plus" })}
          className="px-2 font-mono"
          data-testid={TID_CHAT_CONTEXT_WINDOW_PLUS}
          disabled={controlsDisabled}
          size="sm"
          type="button"
          variant="secondary"
          onClick={() => step(CONTEXT_WINDOW_STEP_TOKENS)}
        >
          +10K
        </Button>
      </div>
      {onPersist || overridden ? (
        // 写模型设置与恢复默认都是有副作用的动作，和步进分开一行，避免误点。
        <div className="flex items-center gap-1.5">
          {onPersist ? (
            <Button
              ref={persistButtonRef}
              aria-label={persistLabel}
              className="px-2"
              data-testid={TID_CHAT_CONTEXT_WINDOW_PERSIST}
              disabled={controlsDisabled || draftTokens.kind === "invalid"}
              size="sm"
              type="button"
              variant="outline"
              onClick={() => void handlePersist()}
            >
              {persistLabel}
            </Button>
          ) : null}
          {overridden ? (
            <Button
              className="ml-auto px-2"
              data-testid={TID_CHAT_CONTEXT_WINDOW_RESET}
              disabled={controlsDisabled}
              size="sm"
              type="button"
              variant="ghost"
              onClick={() => onApply(null)}
            >
              {intl.formatMessage({ id: "chat.contextUsage.windowOverride.reset" })}
            </Button>
          ) : null}
        </div>
      ) : null}
      {invalid ? (
        <p className="text-ui-sm text-destructive" role="alert">
          {intl.formatMessage({ id: "chat.contextUsage.windowOverride.invalid" })}
        </p>
      ) : (
        <p className="text-ui-sm text-foreground-subtle">
          {intl.formatMessage({
            id: overridden
              ? "chat.contextUsage.windowOverride.active"
              : "chat.contextUsage.windowOverride.description",
          })}
        </p>
      )}
    </div>
  );
}
