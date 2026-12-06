// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  TID_CHAT_CONTEXT_WINDOW_INPUT,
  TID_CHAT_CONTEXT_WINDOW_PERSIST,
} from "@zcode/shared/test-ids";
import { ContextWindowOverrideControl } from "@/chat-input-toolbar/ContextWindowOverrideControl.js";
import { ZCodeIntlProvider } from "@/i18n/IntlProvider.js";
import { useAlertDialogStore } from "@/store/alertDialogStore.js";

const originalRequestAlert = useAlertDialogStore.getState().requestAlert;

afterEach(() => {
  cleanup();
  useAlertDialogStore.setState({ requestAlert: originalRequestAlert });
});

function renderControl(
  onPersist?: (windowTokens: number) => Promise<void>,
  onApply: (windowTokens: number | null) => void = () => undefined,
) {
  return render(
    <ZCodeIntlProvider initialLocale="zh-CN">
      <ContextWindowOverrideControl
        effectiveWindow={200_000}
        overridden={false}
        onApply={onApply}
        onPersist={onPersist}
      />
    </ZCodeIntlProvider>,
  );
}

function stubConfirm(confirmed: boolean) {
  const requestAlert = vi.fn(
    async (_payload: { title: string; description?: string; actionLabel?: string }) => confirmed,
  );
  useAlertDialogStore.setState({ requestAlert });
  return requestAlert;
}

function getInput() {
  return screen.getByTestId(TID_CHAT_CONTEXT_WINDOW_INPUT);
}

describe("context window persist control", () => {
  it("does not render the persist button when the host has not wired it", () => {
    renderControl();
    expect(screen.queryByTestId(TID_CHAT_CONTEXT_WINDOW_PERSIST)).toBeNull();
  });

  it("asks for confirmation before persisting the input value", async () => {
    const onPersist = vi.fn(async () => undefined);
    const requestAlert = stubConfirm(true);
    renderControl(onPersist);

    fireEvent.click(screen.getByTestId(TID_CHAT_CONTEXT_WINDOW_PERSIST));

    expect(requestAlert).toHaveBeenCalledTimes(1);
    expect(requestAlert.mock.calls[0][0]).toMatchObject({
      title: expect.any(String),
      description: expect.stringContaining("20万"),
    });
    await vi.waitFor(() => expect(onPersist).toHaveBeenCalledWith(200_000));
  });

  it("does not persist when confirmation is cancelled", async () => {
    const onPersist = vi.fn(async () => undefined);
    stubConfirm(false);
    renderControl(onPersist);

    fireEvent.click(screen.getByTestId(TID_CHAT_CONTEXT_WINDOW_PERSIST));
    await vi.waitFor(() => expect(onPersist).not.toHaveBeenCalled());
  });

  it("keeps an unconfirmed draft out of the live window", async () => {
    const onApply = vi.fn();
    const requestAlert = stubConfirm(false);
    renderControl(
      vi.fn(async () => undefined),
      onApply,
    );

    fireEvent.change(getInput(), { target: { value: "250" } });
    // 点写入按钮时输入框失焦，但不能把草稿提交成临时覆盖。
    fireEvent.blur(getInput(), {
      relatedTarget: screen.getByTestId(TID_CHAT_CONTEXT_WINDOW_PERSIST),
    });
    expect(onApply).not.toHaveBeenCalled();

    fireEvent.click(screen.getByTestId(TID_CHAT_CONTEXT_WINDOW_PERSIST));
    await vi.waitFor(() => expect(requestAlert).toHaveBeenCalledTimes(1));
    expect(onApply).not.toHaveBeenCalled();
  });

  it("shows the draft in the same unit as the gauge", () => {
    renderControl();
    fireEvent.change(getInput(), { target: { value: "250" } });
    expect(screen.getByText("= 25万")).toBeDefined();
  });

  it("shows a saving label while the write is in flight", async () => {
    let releaseWrite: () => void = () => undefined;
    const onPersist = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          releaseWrite = resolve;
        }),
    );
    stubConfirm(true);
    renderControl(onPersist);

    fireEvent.click(screen.getByTestId(TID_CHAT_CONTEXT_WINDOW_PERSIST));

    expect(await screen.findByText("写入中…")).toBeDefined();
    releaseWrite();
    await vi.waitFor(() =>
      expect(screen.getByTestId(TID_CHAT_CONTEXT_WINDOW_PERSIST).textContent).toBe("写入模型设置"),
    );
  });
});
