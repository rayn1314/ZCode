import { afterEach, describe, expect, it, vi } from "vitest";
import type { ModelSelectGroup } from "@/ModelConfigSelect.js";
import {
  FAVORITE_MODELS_STORAGE_KEY,
  FAVORITE_MODEL_GROUP_KEY,
  buildFavoriteModelSelectGroup,
  persistFavoriteModelIds,
  readFavoriteModelIds,
} from "@/lib/modelSelectionGroups.js";

function createMemoryStorage(initial: Record<string, string> = {}) {
  const values = new Map(Object.entries(initial));
  return {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => {
      values.set(key, value);
    },
  };
}

const groups: ModelSelectGroup[] = [
  {
    key: "provider-a",
    label: "Provider A",
    items: [
      { key: "a/shared", value: "provider-a/shared", name: "shared" },
      { key: "a/other", value: "provider-a/other", name: "other" },
    ],
  },
  {
    key: "provider-b",
    label: "Provider B",
    items: [
      { key: "b/shared", value: "provider-b/shared", name: "shared" },
      { key: "b/duplicate", value: "provider-a/shared", name: "shared" },
    ],
  },
];

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("favorite model preference", () => {
  it("persists normalized unique model values", () => {
    const storage = createMemoryStorage();

    persistFavoriteModelIds(new Set(["provider-a/shared", "provider-a/shared", ""]), storage);

    expect(storage.getItem(FAVORITE_MODELS_STORAGE_KEY)).toBe(
      JSON.stringify(["provider-a/shared"]),
    );
    expect([...readFavoriteModelIds(storage)]).toEqual(["provider-a/shared"]);
  });

  it("ignores malformed json and invalid entry shapes", () => {
    expect([
      ...readFavoriteModelIds(createMemoryStorage({ [FAVORITE_MODELS_STORAGE_KEY]: "{" })),
    ]).toEqual([]);
    expect([
      ...readFavoriteModelIds(
        createMemoryStorage({
          [FAVORITE_MODELS_STORAGE_KEY]: JSON.stringify(["valid", " valid ", "", 3, null, "valid"]),
        }),
      ),
    ]).toEqual(["valid"]);
  });

  it("does not throw when storage is unavailable", () => {
    const storage = {
      getItem: () => {
        throw new Error("SecurityError");
      },
      setItem: () => {
        throw new Error("QuotaExceededError");
      },
    };

    expect([...readFavoriteModelIds(storage)]).toEqual([]);
    expect(() => persistFavoriteModelIds(new Set(["model"]), storage)).not.toThrow();
  });

  it("builds one ordered group and removes stale or duplicate values", () => {
    const group = buildFavoriteModelSelectGroup(
      groups,
      new Set(["provider-b/shared", "missing/model", "provider-a/shared"]),
      "Favorite models",
    );

    expect(group).toEqual({
      key: FAVORITE_MODEL_GROUP_KEY,
      label: "Favorite models",
      directItems: true,
      items: [
        { ...groups[0]!.items[0], sourceLabel: "Provider A" },
        { ...groups[1]!.items[0], sourceLabel: "Provider B" },
      ],
    });
    expect(buildFavoriteModelSelectGroup(groups, new Set(), "Favorite models")).toBeNull();
  });

  it("labels the source only when favorites span multiple providers", () => {
    const singleProvider = buildFavoriteModelSelectGroup(
      groups,
      new Set(["provider-a/shared", "provider-a/other"]),
      "Favorite models",
    );
    expect(singleProvider?.items.map((item) => item.sourceLabel)).toEqual([undefined, undefined]);

    const mixedProviders = buildFavoriteModelSelectGroup(
      groups,
      new Set(["provider-a/shared", "provider-b/shared"]),
      "Favorite models",
    );
    expect(mixedProviders?.items.map((item) => item.sourceLabel)).toEqual([
      "Provider A",
      "Provider B",
    ]);
  });

  it("disambiguates identical provider labels by provider identity", () => {
    const duplicateLabels: ModelSelectGroup[] = [
      {
        key: "zai-start-plan",
        label: "Start Plan",
        items: [{ key: "zai/glm", value: "custom:zai-start-plan:glm", name: "glm" }],
      },
      {
        key: "bigmodel-start-plan",
        label: "Start Plan",
        items: [{ key: "bigmodel/glm", value: "custom:bigmodel-start-plan:glm", name: "glm" }],
      },
    ];

    const group = buildFavoriteModelSelectGroup(
      duplicateLabels,
      new Set(["custom:zai-start-plan:glm", "custom:bigmodel-start-plan:glm"]),
      "Favorite models",
    );

    expect(group?.items.map((item) => item.sourceLabel)).toEqual([
      "Start Plan (zai-start-plan)",
      "Start Plan (bigmodel-start-plan)",
    ]);
  });

  it("toggles the shared snapshot and notifies subscribers", async () => {
    vi.resetModules();
    const storage = createMemoryStorage();
    vi.stubGlobal("localStorage", storage);
    const favoriteModels = await import("@/lib/modelSelectionGroups.js");
    const listener = vi.fn();
    const unsubscribe = favoriteModels.subscribeFavoriteModels(listener);

    favoriteModels.toggleFavoriteModel("provider-a/shared");
    expect([...favoriteModels.readFavoriteModelIds(storage)]).toEqual(["provider-a/shared"]);
    expect(listener).toHaveBeenCalledTimes(1);

    favoriteModels.toggleFavoriteModel("provider-a/shared");
    expect([...favoriteModels.readFavoriteModelIds(storage)]).toEqual([]);
    expect(listener).toHaveBeenCalledTimes(2);
    unsubscribe();
  });
});
