// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { AlertDialogHost } from "@/AlertDialogHost.js";
import { ZCodeIntlProvider } from "@/i18n/IntlProvider.js";
import { useAlertDialogStore } from "@/store/alertDialogStore.js";

afterEach(() => {
  cleanup();
  useAlertDialogStore.setState({ pendingRequest: undefined });
});

function renderHost() {
  return render(
    <ZCodeIntlProvider initialLocale="zh-CN">
      <AlertDialogHost />
    </ZCodeIntlProvider>,
  );
}

function requestWriteConfirm() {
  return useAlertDialogStore.getState().requestAlert({
    title: "写入测试",
    description: "说明",
    actionLabel: "确认写入",
  });
}

describe("alert dialog host", () => {
  it("renders a visible cancel button that resolves unconfirmed", async () => {
    renderHost();
    const result = requestWriteConfirm();

    fireEvent.click(await screen.findByRole("button", { name: "取消" }));

    await expect(result).resolves.toBe(false);
  });

  it("resolves confirmed when the action button is pressed", async () => {
    renderHost();
    const result = requestWriteConfirm();

    fireEvent.click(await screen.findByRole("button", { name: /确认写入/u }));

    await expect(result).resolves.toBe(true);
  });
});
