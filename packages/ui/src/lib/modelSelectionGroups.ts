import { useSyncExternalStore } from "react";
import {
  BUILTIN_MODEL_PROVIDER_IDS,
  isZCodeAgentProvider,
  resolveModelProviderFamilySpecByProviderId,
  zcodeProviderAccountAccessSchema,
  type ZCodeProviderAccountAccess,
  type ZCodeProvider,
} from "@zcode/shared";
import type { ModelSelectionView } from "@zcode/services";
import type { ModelSelectGroup, ModelSelectGroupItem } from "@/ModelConfigSelect.js";
import type { BrowserStorageLike } from "@/lib/browserEnvironment.js";
import { getSafeLocalStorage } from "@/lib/browserEnvironment.js";
import { decodeCustomModelValue, encodeCustomModelValue } from "@/lib/zcodeCustomModelValue.js";
import { shouldShowModelVisionBadge } from "@/lib/modelVisionBadge.js";

export const FAVORITE_MODELS_STORAGE_KEY = "zcode-favorite-models";
export const FAVORITE_MODEL_GROUP_KEY = "favorite-models";

function normalizeFavoriteModelIds(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return [
    ...new Set(
      value
        .filter((entry): entry is string => typeof entry === "string")
        .map((entry) => entry.trim())
        .filter((entry) => entry.length > 0),
    ),
  ];
}

export function readFavoriteModelIds(
  storage: BrowserStorageLike | null = getSafeLocalStorage(),
): ReadonlySet<string> {
  let rawValue: string | null = null;
  try {
    rawValue = storage?.getItem(FAVORITE_MODELS_STORAGE_KEY) ?? null;
  } catch {
    rawValue = null;
  }
  if (!rawValue) return new Set();

  try {
    return new Set(normalizeFavoriteModelIds(JSON.parse(rawValue)));
  } catch {
    return new Set();
  }
}

export function persistFavoriteModelIds(
  favoriteModelIds: ReadonlySet<string>,
  storage: BrowserStorageLike | null = getSafeLocalStorage(),
): void {
  try {
    storage?.setItem(
      FAVORITE_MODELS_STORAGE_KEY,
      JSON.stringify(normalizeFavoriteModelIds([...favoriteModelIds])),
    );
  } catch {
    // 受限浏览器或 SSR 测试里 storage 可能不可写；收藏仍保留到当前页面结束。
  }
}

const EMPTY_FAVORITE_MODEL_IDS: ReadonlySet<string> = new Set();
let favoriteModelIdsSnapshot: ReadonlySet<string> | null = null;
const favoriteModelListeners = new Set<() => void>();
let storageListenerAttached = false;

function getFavoriteModelIdsSnapshot(): ReadonlySet<string> {
  favoriteModelIdsSnapshot ??= readFavoriteModelIds();
  return favoriteModelIdsSnapshot;
}

function notifyFavoriteModelListeners(): void {
  for (const listener of favoriteModelListeners) listener();
}

function handleFavoriteModelsStorage(event: StorageEvent): void {
  if (event.key !== null && event.key !== FAVORITE_MODELS_STORAGE_KEY) return;
  favoriteModelIdsSnapshot = readFavoriteModelIds();
  notifyFavoriteModelListeners();
}

export function subscribeFavoriteModels(listener: () => void): () => void {
  favoriteModelListeners.add(listener);
  if (!storageListenerAttached && typeof window !== "undefined") {
    window.addEventListener("storage", handleFavoriteModelsStorage);
    storageListenerAttached = true;
  }
  return () => {
    favoriteModelListeners.delete(listener);
    if (
      favoriteModelListeners.size === 0 &&
      storageListenerAttached &&
      typeof window !== "undefined"
    ) {
      window.removeEventListener("storage", handleFavoriteModelsStorage);
      storageListenerAttached = false;
    }
  };
}

export function toggleFavoriteModel(value: string): void {
  const normalizedValue = value.trim();
  if (!normalizedValue) return;
  const current = getFavoriteModelIdsSnapshot();
  const next = new Set(current);
  if (next.has(normalizedValue)) next.delete(normalizedValue);
  else next.add(normalizedValue);
  persistFavoriteModelIds(next);
  favoriteModelIdsSnapshot = next;
  notifyFavoriteModelListeners();
}

export function useFavoriteModels(): {
  favoriteIds: ReadonlySet<string>;
  toggleFavorite: (value: string) => void;
} {
  const favoriteIds = useSyncExternalStore(
    subscribeFavoriteModels,
    getFavoriteModelIdsSnapshot,
    () => EMPTY_FAVORITE_MODEL_IDS,
  );
  return { favoriteIds, toggleFavorite: toggleFavoriteModel };
}

export function buildFavoriteModelSelectGroup(
  groups: readonly ModelSelectGroup[],
  favoriteIds: ReadonlySet<string>,
  label: string,
): ModelSelectGroup | null {
  const seen = new Set<string>();
  const collected: {
    group: ModelSelectGroup;
    item: ModelSelectGroupItem;
    providerId: string;
  }[] = [];
  for (const group of groups) {
    for (const item of group.items) {
      if (!favoriteIds.has(item.value) || seen.has(item.value)) continue;
      seen.add(item.value);
      collected.push({
        group,
        item,
        // 同名供应商也可能来自不同 provider；来源消歧必须以 provider 身份为准，不能只看分组标签。
        providerId: decodeCustomModelValue(item.value)?.providerId ?? group.key,
      });
    }
  }
  if (collected.length === 0) return null;

  // 只收藏一个供应商时来源标签全是冗余噪音；跨供应商时同名模型必须能分辨。
  const annotateSource = new Set(collected.map((entry) => entry.providerId)).size > 1;
  const sourceLabelCounts = new Map<string, number>();
  if (annotateSource) {
    for (const entry of collected) {
      const sourceLabel = entry.group.label.trim() || entry.providerId;
      sourceLabelCounts.set(sourceLabel, (sourceLabelCounts.get(sourceLabel) ?? 0) + 1);
    }
  }

  const items = collected.map(({ group, item, providerId }): ModelSelectGroupItem => {
    if (!annotateSource) return item;
    const sourceLabel = group.label.trim() || providerId;
    return {
      ...item,
      // 分组标签本身重复（例如两个 Start Plan）时标签无法区分来源，退回 provider 身份。
      sourceLabel:
        (sourceLabelCounts.get(sourceLabel) ?? 0) > 1
          ? `${sourceLabel} (${providerId})`
          : sourceLabel,
    };
  });

  return {
    key: FAVORITE_MODEL_GROUP_KEY,
    label,
    directItems: true,
    items,
  };
}

export interface ModelProviderGroupLabelOptions {
  apiKeyLabel?: string;
  apiKeyBadgeLabel?: string;
  codingPlanLabel?: string;
  codingPlanBadgeLabel?: string;
  startPlanLabel?: string;
  startPlanBadgeLabel?: string;
  teamPlanBadgeLabel?: string;
  teamPlanFallbackLabel?: string;
  /** 每个预约计划生成「将于 X 生效」徽标文案；时间格式化由调用方注入，计划间生效时刻可能不同。 */
  startPlanEffectiveLaterBadge?: (plan: { readonly effectiveAt: number }) => string;
}

function supportsRegistryApiFormat(
  selectedProvider: ZCodeProvider,
  apiFormat: string | null | undefined,
): boolean {
  if (!apiFormat) return false;
  // 仅剩 glm（ZCode Agent）provider；三方 CLI 的 api format 差异已随 provider 下线。
  return isZCodeAgentProvider(selectedProvider);
}

export function buildRegistryModelSelectGroups(
  selectedProvider: ZCodeProvider,
  view: ModelSelectionView,
  labels: ModelProviderGroupLabelOptions = {},
): ModelSelectGroup[] {
  return view.providers.flatMap((provider) => {
    if (!supportsRegistryApiFormat(selectedProvider, provider.config.api?.type)) {
      return [];
    }

    const accountAccess = zcodeProviderAccountAccessSchema.safeParse(provider.config.access);
    const accountPresentation = accountAccess.success
      ? getRegistryAccountProviderGroupPresentation(provider.providerId, accountAccess.data, labels)
      : null;

    // 合并菜单仍需区分同名供应商的接入方式；API 标识直接来自 access，不能从名称猜测。
    const labelBadge =
      accountPresentation?.labelBadge ??
      (provider.config.access?.type === "api-key" ||
      provider.config.access?.type === "zhipu-coding-plan-api-key"
        ? (labels.apiKeyBadgeLabel ?? "API")
        : undefined);

    return [
      {
        key: `registry-provider:${provider.providerId}`,
        label: accountPresentation?.label || provider.providerName?.trim() || provider.providerId,
        ...(provider.config.logo ? { logo: provider.config.logo } : {}),
        ...(labelBadge ? { labelBadge } : {}),
        ...(accountPresentation ? { directItems: true } : {}),
        items: provider.models.map(({ modelId, config }) => ({
          key: `registry-provider:${provider.providerId}:${modelId}`,
          value: encodeCustomModelValue(provider.providerId, modelId),
          name: modelId,
          ...(shouldShowModelVisionBadge(
            modelId,
            config.properties?.inputFormat?.supportsImage,
            provider.config.access,
          )
            ? { supportsVisionInput: true }
            : {}),
        })),
      },
    ];
  });
}

/**
 * 预约期 Start Plan 分组：与 Registry 分组同一呈现（Start Plan + Free 徽标），
 * 项徽标显示「将于 X 生效」。这些 provider 不在 Registry 里，不能走 buildRegistryModelSelectGroups。
 */
export function buildReservableStartPlanSelectGroups(
  view: Pick<ModelSelectionView, "reservableStartPlans">,
  labels: ModelProviderGroupLabelOptions = {},
): ModelSelectGroup[] {
  return (view.reservableStartPlans ?? []).map((plan) => ({
    key: `reservable-start-plan:${plan.providerId}`,
    label: "Start Plan",
    ...(labels.startPlanBadgeLabel ? { labelBadge: labels.startPlanBadgeLabel } : {}),
    items: plan.models.map(({ modelId, config }) => ({
      key: `reservable-start-plan:${plan.providerId}:${modelId}`,
      value: encodeCustomModelValue(plan.providerId, modelId),
      name: modelId,
      ...(labels.startPlanEffectiveLaterBadge
        ? { badgeLabel: labels.startPlanEffectiveLaterBadge(plan) }
        : {}),
      ...(shouldShowModelVisionBadge(
        modelId,
        config.properties?.inputFormat?.supportsImage,
        startPlanAccessForBadge(plan.providerId),
      )
        ? { supportsVisionInput: true }
        : {}),
    })),
  }));
}

/** 预约投影不携带 Provider Config；视觉徽标的展示例外需要 Start Plan 的账号访问身份。 */
function startPlanAccessForBadge(providerId: string): ZCodeProviderAccountAccess | undefined {
  if (providerId === BUILTIN_MODEL_PROVIDER_IDS.zaiStartPlan) {
    return { type: "zhipu-account", accountType: "zai", mode: "start-plan", entitled: false };
  }
  if (providerId === BUILTIN_MODEL_PROVIDER_IDS.bigmodelStartPlan) {
    return { type: "zhipu-account", accountType: "bigmodel", mode: "start-plan", entitled: false };
  }
  return undefined;
}

function getRegistryAccountProviderGroupPresentation(
  providerId: string,
  access: ZCodeProviderAccountAccess,
  labels: ModelProviderGroupLabelOptions,
): Pick<ModelSelectGroup, "label" | "labelBadge"> {
  const familySpec = resolveModelProviderFamilySpecByProviderId(providerId);
  const label = familySpec?.label ?? providerId;
  if (access.mode === "start-plan") {
    return { label: "Start Plan", labelBadge: labels.startPlanBadgeLabel ?? "Free" };
  }
  if (access.mode === "team-coding-plan") {
    return { label, labelBadge: labels.teamPlanBadgeLabel ?? "Team" };
  }
  return { label, labelBadge: labels.codingPlanBadgeLabel ?? "Individual" };
}

export function resolveModelDisplayName(
  modelGroups: readonly ModelSelectGroup[],
  value: string,
): string | null {
  for (const group of modelGroups) {
    const matched = group.items.find((item) => item.value === value);
    if (matched) return matched.name;
  }

  return decodeCustomModelValue(value)?.modelName ?? null;
}
