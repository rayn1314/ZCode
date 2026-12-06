// 光说不做自动继续的设置页契约：默认开启、词表编辑保存、恢复默认、关闭开关后编辑行消失。
import { DEFAULT_INTENT_CONTINUATION_PREFERENCES } from "@zcode/shared";
import {
  TID_SETTINGS_INTENT_CONTINUATION_DIALOG,
  TID_SETTINGS_INTENT_CONTINUATION_EDIT_BUTTON,
  TID_SETTINGS_INTENT_CONTINUATION_EDITOR_FIELD,
  TID_SETTINGS_INTENT_CONTINUATION_EDITOR_PARAM,
  TID_SETTINGS_INTENT_CONTINUATION_RESTORE_BUTTON,
  TID_SETTINGS_INTENT_CONTINUATION_SAVE_BUTTON,
  TID_SETTINGS_INTENT_CONTINUATION_SWITCH,
  TID_SETTINGS_PAGE,
  TID_SETTINGS_SECTION_NAV,
  TID_TASK_SETTINGS_BUTTON,
  testId,
} from "@zcode/shared/test-ids";
import {
  clearAppData,
  clickTestIdByDom,
  readSettings,
  waitForTestIdByDom,
} from "#e2e/helpers/desktop-app";
import { prepareConversationE2E } from "#e2e/helpers/conversation-session";

const ADDED_MARKER = "E2E_INTENT_MARKER";

const WORD_GROUPS = ["planMarkers", "probeVerbs", "doneRoots", "handoffMarkers", "secondPerson"];
const PARAMS = ["maxTextLength", "minToolCalls", "maxContinuations"];

describe("光说不做自动继续设置", () => {
  after(async () => {
    await clearAppData();
  });

  it("开关默认开启，词表可编辑保存、可恢复默认，关闭后编辑入口消失", async function () {
    this.timeout(180_000);
    await prepareConversationE2E({ skipProvider: true });
    await openAgentBehaviorSettings();

    // 1. 默认开启
    expect(await readSwitch()).toBe(true);

    // 2. 对话框字段齐全
    await openEditorDialog();
    for (const field of WORD_GROUPS) {
      expect(
        await $(
          `[data-testid="${testId(TID_SETTINGS_INTENT_CONTINUATION_EDITOR_FIELD, field)}"]`,
        ).isExisting(),
      ).toBe(true);
    }
    for (const param of PARAMS) {
      expect(
        await $(
          `[data-testid="${testId(TID_SETTINGS_INTENT_CONTINUATION_EDITOR_PARAM, param)}"]`,
        ).isExisting(),
      ).toBe(true);
    }

    // 3. 计划标记词加一行并保存
    const planMarkersId = testId(TID_SETTINGS_INTENT_CONTINUATION_EDITOR_FIELD, "planMarkers");
    const before = await readTextarea(planMarkersId);
    await writeTextarea(planMarkersId, `${before}\n${ADDED_MARKER}`);
    await clickTestIdByDom(TID_SETTINGS_INTENT_CONTINUATION_SAVE_BUTTON, {
      timeout: 15_000,
      timeoutMsg: "词表保存按钮不可点击",
    });
    await waitForDialogClosed();
    await browser.waitUntil(
      async () =>
        (await readSettings()).intentContinuation?.planMarkers.includes(ADDED_MARKER) === true,
      { timeout: 15_000, timeoutMsg: "新增的计划标记词没有持久化" },
    );
    const saved = (await readSettings()).intentContinuation;
    expect(saved?.maxTextLength).toBe(DEFAULT_INTENT_CONTINUATION_PREFERENCES.maxTextLength);
    expect(saved?.probeVerbs).toEqual(DEFAULT_INTENT_CONTINUATION_PREFERENCES.probeVerbs);

    // 4. 重新打开回显
    await openEditorDialog();
    expect(await readTextarea(planMarkersId)).toContain(ADDED_MARKER);

    // 5. 恢复默认再保存
    await clickTestIdByDom(TID_SETTINGS_INTENT_CONTINUATION_RESTORE_BUTTON, {
      timeout: 15_000,
      timeoutMsg: "恢复默认按钮不可点击",
    });
    await clickTestIdByDom(TID_SETTINGS_INTENT_CONTINUATION_SAVE_BUTTON, {
      timeout: 15_000,
      timeoutMsg: "恢复默认后的保存按钮不可点击",
    });
    await waitForDialogClosed();
    await browser.waitUntil(
      async () =>
        JSON.stringify((await readSettings()).intentContinuation) ===
        JSON.stringify(DEFAULT_INTENT_CONTINUATION_PREFERENCES),
      { timeout: 15_000, timeoutMsg: "恢复默认没有写回设置" },
    );

    // 6. 关闭开关：enabled false、词表不变、编辑入口消失
    await clickTestIdByDom(TID_SETTINGS_INTENT_CONTINUATION_SWITCH, {
      timeout: 15_000,
      timeoutMsg: "光说不做开关不可点击",
    });
    await browser.waitUntil(
      async () => (await readSettings()).intentContinuation?.enabled === false,
      { timeout: 15_000, timeoutMsg: "关闭开关没有持久化" },
    );
    expect((await readSettings()).intentContinuation?.planMarkers).toEqual(
      DEFAULT_INTENT_CONTINUATION_PREFERENCES.planMarkers,
    );
    expect(
      await $(`[data-testid="${TID_SETTINGS_INTENT_CONTINUATION_EDIT_BUTTON}"]`).isExisting(),
    ).toBe(false);
  });
});

async function openAgentBehaviorSettings(): Promise<void> {
  await clickTestIdByDom(TID_TASK_SETTINGS_BUTTON, {
    timeout: 15_000,
    timeoutMsg: "没有找到设置入口按钮",
  });
  await waitForTestIdByDom(TID_SETTINGS_PAGE, { timeout: 15_000 });
  await clickTestIdByDom(testId(TID_SETTINGS_SECTION_NAV, "agentBehavior"), {
    timeout: 15_000,
    timeoutMsg: "设置页没有行为与工具分区入口",
  });
  await waitForTestIdByDom(TID_SETTINGS_INTENT_CONTINUATION_SWITCH, { timeout: 15_000 });
}

async function openEditorDialog(): Promise<void> {
  await clickTestIdByDom(TID_SETTINGS_INTENT_CONTINUATION_EDIT_BUTTON, {
    timeout: 15_000,
    timeoutMsg: "关键词表编辑按钮不可点击",
  });
  await waitForTestIdByDom(TID_SETTINGS_INTENT_CONTINUATION_DIALOG, { timeout: 15_000 });
}

async function waitForDialogClosed(): Promise<void> {
  await browser.waitUntil(
    async () =>
      !(await $(`[data-testid="${TID_SETTINGS_INTENT_CONTINUATION_DIALOG}"]`).isExisting()),
    { timeout: 15_000, timeoutMsg: "词表对话框没有关闭" },
  );
}

function readSwitch(): Promise<boolean | null> {
  return browser.execute((switchTestId) => {
    const control = document.querySelector<HTMLElement>(`[data-testid="${switchTestId}"]`);
    if (!control) return null;
    return (
      control.getAttribute("aria-checked") === "true" ||
      control.getAttribute("data-state") === "checked"
    );
  }, TID_SETTINGS_INTENT_CONTINUATION_SWITCH);
}

function readTextarea(testIdValue: string): Promise<string> {
  return browser.execute((id) => {
    const element = document.querySelector<HTMLTextAreaElement>(`[data-testid="${id}"]`);
    return element?.value ?? "";
  }, testIdValue);
}

async function writeTextarea(testIdValue: string, value: string): Promise<void> {
  const written = await browser.execute(
    (id, next) => {
      const element = document.querySelector<HTMLTextAreaElement>(`[data-testid="${id}"]`);
      if (!element) return false;
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
      setter?.call(element, next);
      element.dispatchEvent(new Event("input", { bubbles: true }));
      return true;
    },
    testIdValue,
    value,
  );
  expect(written).toBe(true);
}
