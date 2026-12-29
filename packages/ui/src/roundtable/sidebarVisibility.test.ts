import { describe, expect, it } from "vitest";

import {
  persistRoundtableSidebarVisible,
  readRoundtableSidebarVisible,
  ROUNDTABLE_SIDEBAR_VISIBILITY_STORAGE_KEY,
} from "./sidebarVisibility.js";

describe("圆桌侧栏显隐偏好", () => {
  it("默认显示，持久化后按开关读回且非法值回退显示", () => {
    const values = new Map<string, string>();
    const storage = {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => values.set(key, value),
    };
    expect(readRoundtableSidebarVisible(storage)).toBe(true);
    persistRoundtableSidebarVisible(false, storage);
    expect(readRoundtableSidebarVisible(storage)).toBe(false);
    persistRoundtableSidebarVisible(true, storage);
    expect(readRoundtableSidebarVisible(storage)).toBe(true);
    values.set(ROUNDTABLE_SIDEBAR_VISIBILITY_STORAGE_KEY, "broken");
    expect(readRoundtableSidebarVisible(storage)).toBe(true);
  });
});
