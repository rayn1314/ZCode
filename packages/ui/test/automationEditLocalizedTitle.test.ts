import { describe, expect, it } from "vitest";
import {
  resolveAutomationCreateInitialTitle,
  resolveLocalizedAutomationCreateTitle,
} from "@/settings/automationEditLocalizedTitle.js";

describe("resolveAutomationCreateInitialTitle", () => {
  it("会话预填标题优先于界面默认值", () => {
    expect(
      resolveAutomationCreateInitialTitle({
        initialTitle: "修复登录页跳转",
        defaultTitle: "未命名定时任务",
      }),
    ).toBe("修复登录页跳转");
  });

  it("模板草稿标题优先于会话预填标题", () => {
    expect(
      resolveAutomationCreateInitialTitle({
        draftTitle: "夜间重构",
        initialTitle: "修复登录页跳转",
        defaultTitle: "未命名定时任务",
      }),
    ).toBe("夜间重构");
  });

  it("会话无标题时回落界面默认值", () => {
    expect(
      resolveAutomationCreateInitialTitle({
        initialTitle: undefined,
        defaultTitle: "未命名定时任务",
      }),
    ).toBe("未命名定时任务");
    expect(
      resolveAutomationCreateInitialTitle({
        initialTitle: "",
        defaultTitle: "未命名定时任务",
      }),
    ).toBe("未命名定时任务");
  });
});

describe("resolveLocalizedAutomationCreateTitle", () => {
  it("会话预填标题视为业务数据，切界面语言不覆盖", () => {
    expect(
      resolveLocalizedAutomationCreateTitle({
        currentTitle: "修复登录页跳转",
        hasInitialDraft: true,
        isEditing: false,
        nextDefaultTitle: "Untitled Automation",
        previousDefaultTitle: "未命名定时任务",
        titleTouched: false,
      }),
    ).toBe("修复登录页跳转");
  });

  it("用户未触碰的默认标题跟随界面语言更新", () => {
    expect(
      resolveLocalizedAutomationCreateTitle({
        currentTitle: "未命名定时任务",
        hasInitialDraft: false,
        isEditing: false,
        nextDefaultTitle: "Untitled Automation",
        previousDefaultTitle: "未命名定时任务",
        titleTouched: false,
      }),
    ).toBe("Untitled Automation");
  });
});
