import { describe, expect, it } from "vitest";
import type { ModelSelectionView } from "@zcode/services";
import {
  readAutomationRecentChoice,
  rememberAutomationRecentChoice,
} from "../src/settings/automationComposerRecent.js";
import { decodeCustomModelValue } from "../src/lib/zcodeCustomModelValue.js";
import { composerScopeKey, resolveComposerScope } from "../src/v4/composer/composerDraftStore.js";

class MemoryStorage {
  private readonly map = new Map<string, string>();
  getItem(key: string): string | null {
    return this.map.get(key) ?? null;
  }
  setItem(key: string, value: string): void {
    this.map.set(key, value);
  }
  seed(key: string, value: unknown): void {
    this.map.set(key, JSON.stringify(value));
  }
  read(key: string): Record<string, unknown> | null {
    const raw = this.map.get(key);
    return raw ? (JSON.parse(raw) as Record<string, unknown>) : null;
  }
}

const scope = resolveComposerScope("proj-1", undefined, "desktop");
const scopeKey = `zcode-composer-recent:v2:${composerScopeKey(scope)}`;

function buildView(): ModelSelectionView {
  return {
    preferredSelection: {
      providerId: "p1",
      modelId: "m1",
      options: { reasoningLevel: "medium" },
    },
    providers: [
      {
        providerId: "p1",
        providerName: "P1",
        models: [
          {
            modelId: "m1",
            config: { optionSpecs: { reasoningLevel: { values: ["low", "medium", "high"] } } },
          },
        ],
      },
    ],
  } as unknown as ModelSelectionView;
}

describe("readAutomationRecentChoice", () => {
  it("没有记忆时返回空，由表单回落默认", () => {
    expect(
      readAutomationRecentChoice({
        workspacePath: "/w",
        scope,
        view: buildView(),
        storage: new MemoryStorage(),
      }),
    ).toEqual({});
  });

  it("读回上次对话的权限与模型", () => {
    const storage = new MemoryStorage();
    storage.seed(scopeKey, {
      mode: "yolo",
      modelSelection: {
        providerId: "p1",
        modelId: "m1",
        options: { reasoningLevel: "high" },
      },
    });
    const choice = readAutomationRecentChoice({
      workspacePath: "/w",
      scope,
      view: buildView(),
      storage,
    });
    expect(choice.mode).toBe("yolo");
    expect(decodeCustomModelValue(choice.modelValue ?? "")).toMatchObject({
      providerId: "p1",
      modelName: "m1",
    });
    expect(choice.reasoningLevel).toBe("high");
  });

  it("plan 模式回落 build，定时任务无人值守", () => {
    const storage = new MemoryStorage();
    storage.seed(scopeKey, { mode: "plan" });
    expect(
      readAutomationRecentChoice({
        workspacePath: "/w",
        scope,
        view: null,
        storage,
      }).mode,
    ).toBe("build");
  });

  it("目标项目没有记录时回退未归属项目 scope", () => {
    const storage = new MemoryStorage();
    const fallbackKey = `zcode-composer-recent:v2:${composerScopeKey({ ...scope, projectId: null })}`;
    storage.seed(fallbackKey, { mode: "guarded" });
    expect(
      readAutomationRecentChoice({
        workspacePath: "/w",
        scope,
        view: null,
        storage,
      }).mode,
    ).toBe("guarded");
  });

  it("模型思考档已下架时补同模型最高档", () => {
    const storage = new MemoryStorage();
    storage.seed(scopeKey, {
      mode: "yolo",
      modelSelection: {
        providerId: "p1",
        modelId: "m1",
        options: { reasoningLevel: "obsolete" },
      },
    });
    expect(
      readAutomationRecentChoice({
        workspacePath: "/w",
        scope,
        view: buildView(),
        storage,
      }).reasoningLevel,
    ).toBe("high");
  });
});

describe("rememberAutomationRecentChoice", () => {
  it("创建成功后成对写入权限与模型", () => {
    const storage = new MemoryStorage();
    rememberAutomationRecentChoice({
      scope,
      mode: "yolo",
      modelSelection: {
        providerId: "p1",
        modelId: "m1",
        options: { reasoningLevel: "high" },
      },
      storage,
    });
    const record = storage.read(scopeKey);
    expect(record?.mode).toBe("yolo");
    expect(record?.modelSelection).toMatchObject({ providerId: "p1", modelId: "m1" });
  });

  it("模型缺失时不写入半条记忆", () => {
    const storage = new MemoryStorage();
    rememberAutomationRecentChoice({ scope, mode: "yolo", modelSelection: null, storage });
    expect(storage.read(scopeKey)).toBeNull();
  });
});
