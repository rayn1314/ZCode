import { useMemo, useState } from "react";
import { createRoot } from "react-dom/client";
import { ModelConfigSelect, type ModelSelectGroup } from "@/ModelConfigSelect.js";
import { TooltipProvider } from "@/components/ui/tooltip.js";
import { ZCodeIntlProvider, useZCodeIntl } from "@/i18n/IntlProvider.js";
import {
  FAVORITE_MODEL_GROUP_KEY,
  buildFavoriteModelSelectGroup,
  useFavoriteModels,
} from "@/lib/modelSelectionGroups.js";
import type { ProviderSettingsFormModel } from "@/lib/providerSettingsFormTypes.js";
import { ModelRowInput } from "@/settings/model-provider-section/ProviderFormControls.js";
import "@/styles.css";

const params = new URLSearchParams(location.search);
const locale = params.get("locale") === "zh-CN" ? "zh-CN" : "en-US";
document.documentElement.className = `theme-zai-${params.get("theme") ?? "light"}`;

const providerAValue = "custom:provider-a:shared";
const providerBValue = "custom:provider-b:shared";
const groups: ModelSelectGroup[] = [
  {
    key: "provider-a",
    label: "Provider A",
    directItems: true,
    items: [
      { key: "a/shared", value: providerAValue, name: "shared" },
      { key: "a/other", value: "custom:provider-a:other", name: "other" },
    ],
  },
  {
    key: "provider-b",
    label: "Provider B",
    directItems: true,
    items: [{ key: "b/shared", value: providerBValue, name: "shared" }],
  },
];

function createModel(modelId: string): ProviderSettingsFormModel {
  const config = {
    enabled: true,
    properties: {
      contextWindow: 200_000,
      inputFormat: {
        supportsText: true,
        supportsImage: false,
        supportsVideo: false,
        supportsAudio: false,
        supportsPdf: false,
      },
      outputFormat: { supportsText: true },
      supportsToolCall: true,
    },
  };
  return {
    kind: "candidate",
    modelId,
    builtin: false,
    personalConfig: structuredClone(config),
    hasPersonalConfig: true,
    executable: true,
    selectable: true,
    config,
  };
}

function Fixture() {
  const { intl } = useZCodeIntl();
  const { favoriteIds, toggleFavorite } = useFavoriteModels();
  const [model, setModel] = useState(providerAValue);
  const [selectedProviderKey, setSelectedProviderKey] = useState("provider-a");
  const [commits, setCommits] = useState(0);
  const favoriteGroupLabel = intl.formatMessage({ id: "chat.toolbar.model.favoriteGroup" });
  const favoriteLabels = useMemo(
    () => ({
      add: intl.formatMessage({ id: "chat.toolbar.model.favoriteAction" }),
      remove: intl.formatMessage({ id: "chat.toolbar.model.unfavoriteAction" }),
    }),
    [intl],
  );
  const favoriteGroup = useMemo(
    () => buildFavoriteModelSelectGroup(groups, favoriteIds, favoriteGroupLabel),
    [favoriteGroupLabel, favoriteIds],
  );
  const providerGroups = favoriteGroup ? [favoriteGroup, ...groups] : groups;
  const triggerLabel =
    groups.flatMap((group) => group.items).find((item) => item.value === model)?.name ?? model;

  return (
    <main className="min-h-screen bg-background p-4 text-foreground">
      <section className="mx-auto max-w-xl space-y-6">
        <div className="rounded-lg border border-border p-3">
          <h1 className="mb-2 text-ui-sm text-foreground-subtle">
            {intl.formatMessage({ id: "settings.modelProvider.models" })}
          </h1>
          {(["a", "b"] as const).map((suffix) => {
            const providerId = `provider-${suffix}`;
            const value = suffix === "a" ? providerAValue : providerBValue;
            return (
              <div key={providerId} data-testid={`provider-row-${suffix}`}>
                <ModelRowInput
                  model={createModel("shared")}
                  providerId={providerId}
                  onCommit={() => setCommits((count) => count + 1)}
                  favorite={favoriteIds.has(value)}
                  onToggleFavorite={() => toggleFavorite(value)}
                />
              </div>
            );
          })}
        </div>
        <div className="flex justify-end rounded-lg border border-border p-3">
          <ModelConfigSelect
            modelGroups={groups}
            normalizedValue={model}
            triggerLabel={triggerLabel}
            showManageModelsAction={false}
            lockReasonMessage="Unavailable"
            isItemLocked={() => false}
            onValueChange={setModel}
            favoriteIds={favoriteIds}
            onToggleFavorite={toggleFavorite}
            favoriteLabels={favoriteLabels}
            composerOptions={{
              providerMenu: {
                groups: providerGroups,
                selectedKey: selectedProviderKey,
                pending: false,
                error: null,
                onSelect: (group) => {
                  if (group.key !== FAVORITE_MODEL_GROUP_KEY) setSelectedProviderKey(group.key);
                },
              },
              providerLabel: "Provider",
              modelsLabel: intl.formatMessage({ id: "chat.toolbar.model.label" }),
              effortLabel: "Effort",
              selectModelLabel: intl.formatMessage({ id: "chat.toolbar.model.label" }),
              levels: [],
              value: "",
              onValueChange: () => {},
              favoriteGroupKey: favoriteGroup ? FAVORITE_MODEL_GROUP_KEY : undefined,
            }}
          />
        </div>
      </section>
      <output data-testid="selection" hidden>
        {model}
      </output>
      <output data-testid="commits" hidden>
        {commits}
      </output>
    </main>
  );
}

createRoot(document.getElementById("root")!).render(
  <ZCodeIntlProvider initialLocale={locale}>
    <TooltipProvider>
      <Fixture />
    </TooltipProvider>
  </ZCodeIntlProvider>,
);
