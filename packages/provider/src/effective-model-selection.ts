import type { AccountProviderStates } from "./account-provider-state.js";
import type { EffectiveModelSelectionResult } from "@zcode/shared/model-selection";
export type { EffectiveModelSelectionResult } from "@zcode/shared/model-selection";
import {
  validateModelSelectionOptions,
  type ModelSelection,
  type ProviderRegistryView,
} from "./registry.js";

export type ModelSelectionProviderKind =
  | "ordinary"
  | "account-plan"
  | "account-offpeak"
  | "start-plan";
export type ModelSelectionProviderClassifier = (providerId: string) => ModelSelectionProviderKind;

/**
 * 只解析未来执行的意图，不改原选择、持久记录或已固定请求。
 * 原因：读取时清库会让临时失效永久丢失；账号对应也不能退化为同名模型跨任意供应商匹配。
 */
export function resolveEffectiveModelSelection(input: {
  readonly selection: ModelSelection | null;
  readonly registry: ProviderRegistryView;
  readonly accountStates?: AccountProviderStates;
  readonly classifyProvider: ModelSelectionProviderClassifier;
  readonly resolveLegacyReasoningLevel?: (selection: ModelSelection) => string | undefined;
  /**
   * Start Plan 预约期模型目录（静态 built-in 候选）。提供时目录是 pending 窗口内的
   * 模型存在性权威；不提供则只返回「待生效」，不做模型存在性校验。
   */
  readonly startPlanReservationModels?: (providerId: string) => readonly string[] | undefined;
}): EffectiveModelSelectionResult {
  const original = input.selection;
  if (!original)
    return Object.freeze({ effectiveSelection: null, selectionIssue: "selection-missing" });
  const kind = input.classifyProvider(original.providerId);
  let providerId = original.providerId;
  if (kind === "start-plan") {
    // Start Plan 在 effective_at 之前只返回 pending，Registry 不会发布该 provider；
    // 必须在 Registry 查找之前按原始 providerId 读取账号状态，否则会被误判成 provider-not-found。
    const state = input.accountStates?.[original.providerId];
    if (state?.availability === "pending") {
      const catalog = input.startPlanReservationModels?.(original.providerId);
      if (catalog && !catalog.includes(original.modelId)) {
        // 调用方显式提供了预约目录：目录即存在性权威，模型不在目录时不进入等待。
        return Object.freeze({ effectiveSelection: null, selectionIssue: "model-not-found" });
      }
      if (
        state.effectiveAt !== undefined &&
        Number.isFinite(state.effectiveAt) &&
        state.effectiveAt > 0
      ) {
        return Object.freeze({
          effectiveSelection: null,
          selectionIssue: "start-plan-effective-later",
          effectiveAt: state.effectiveAt,
        });
      }
      // pending 但缺可信 effectiveAt：不返回新码，继续走 Registry 校验给出原始错误；
      // 不得把「读不到时间」伪装成「等到某时就好」。
    }
    // available / unavailable / unknown 维持原 Registry 校验。
  }
  if (kind === "account-plan") {
    const current = Object.entries(input.accountStates ?? {}).filter(
      ([id, state]) => state.current === true && input.classifyProvider(id) === "account-plan",
    );
    if (current.length !== 1) {
      return Object.freeze({
        effectiveSelection: null,
        selectionIssue: "account-connection-unavailable",
      });
    }
    providerId = current[0]![0];
  }
  const provider = input.registry.providers.find(
    (candidate) => candidate.providerId === providerId,
  );
  if (!provider || (provider.config.visibility === "hidden" && kind !== "account-offpeak")) {
    return Object.freeze({ effectiveSelection: null, selectionIssue: "provider-not-found" });
  }
  const model = provider.models.find((candidate) => candidate.modelId === original.modelId);
  if (!model) return Object.freeze({ effectiveSelection: null, selectionIssue: "model-not-found" });
  let normalized = original;
  let validation = validateModelSelectionOptions(model, normalized);
  if (!validation.ok && validation.code === "reasoning-level-not-supported") {
    const reasoningLevel = input.resolveLegacyReasoningLevel?.({ ...original, providerId });
    if (reasoningLevel !== undefined) {
      const candidate = { ...original, options: { ...original.options, reasoningLevel } };
      const checked = validateModelSelectionOptions(model, candidate);
      if (checked.ok) {
        normalized = candidate;
        validation = checked;
      }
    }
  }
  const selection = Object.freeze({
    providerId,
    modelId: original.modelId,
    ...(validation.ok && normalized.options
      ? { options: Object.freeze({ ...normalized.options }) }
      : {}),
  });
  return Object.freeze({
    effectiveSelection: selection,
    ...(!validation.ok &&
    (validation.code === "reasoning-level-missing" ||
      validation.code === "reasoning-level-not-supported")
      ? { selectionIssue: validation.code }
      : {}),
  });
}
