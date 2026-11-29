import {
  BUILTIN_MODEL_PROVIDER_IDS,
  isZCodeAgentProvider,
  resolveModelProviderFamilySpecByProviderId,
  zcodeProviderAccountAccessSchema,
  type ZCodeProviderAccountAccess,
  type ZCodeProvider,
} from "@zcode/shared";
import type { ModelSelectionView } from "@zcode/services";
import type { ModelSelectGroup } from "@/ModelConfigSelect.js";
import { decodeCustomModelValue, encodeCustomModelValue } from "@/lib/zcodeCustomModelValue.js";
import { shouldShowModelVisionBadge } from "@/lib/modelVisionBadge.js";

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
