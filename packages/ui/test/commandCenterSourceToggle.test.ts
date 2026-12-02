// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { createElement } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CommandCenterSourceToggle } from "@/command-center/CommandCenterDialog.js";

// Ctrl+K 会话搜索来源筛选器（本机 / 各云机设备）的交互契约：
// 它是可勾选项，aria-checked 必须反映当前是否纳入搜索，点击触发切换。
afterEach(() => {
  cleanup();
});

describe("CommandCenterSourceToggle", () => {
  it("勾选状态反映在 aria-checked", () => {
    const { rerender } = render(
      createElement(CommandCenterSourceToggle, {
        active: true,
        label: "本机",
        onClick: vi.fn(),
      }),
    );

    const toggle = screen.getByRole("checkbox", { name: "本机" });
    expect(toggle.getAttribute("aria-checked")).toBe("true");

    rerender(
      createElement(CommandCenterSourceToggle, {
        active: false,
        label: "本机",
        onClick: vi.fn(),
      }),
    );
    expect(toggle.getAttribute("aria-checked")).toBe("false");
  });

  it("点击时触发 onClick", () => {
    const onClick = vi.fn();
    render(createElement(CommandCenterSourceToggle, { active: false, label: "云机 A", onClick }));

    fireEvent.click(screen.getByRole("checkbox", { name: "云机 A" }));
    expect(onClick).toHaveBeenCalledOnce();
  });
});
