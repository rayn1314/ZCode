import { useSyncExternalStore } from "react";

interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

export const ROUNDTABLE_SIDEBAR_VISIBILITY_STORAGE_KEY = "zcode-roundtable-sidebar-visible";

const ROUNDTABLE_SIDEBAR_VISIBILITY_CHANGE_EVENT = "zcode-roundtable-sidebar-visibility-change";
const listeners = new Set<() => void>();
let cachedSnapshot: boolean | undefined;

function getBrowserStorage(): StorageLike | null {
  if (typeof window === "undefined") return null;
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

export function readRoundtableSidebarVisible(
  storage: StorageLike | null = getBrowserStorage(),
): boolean {
  try {
    const raw = storage?.getItem(ROUNDTABLE_SIDEBAR_VISIBILITY_STORAGE_KEY);
    return raw !== "0" && raw !== "false";
  } catch {
    return true;
  }
}

function refreshSnapshot(): void {
  cachedSnapshot = readRoundtableSidebarVisible();
  for (const listener of listeners) listener();
}

export function persistRoundtableSidebarVisible(
  visible: boolean,
  storage: StorageLike | null = getBrowserStorage(),
): void {
  try {
    storage?.setItem(ROUNDTABLE_SIDEBAR_VISIBILITY_STORAGE_KEY, visible ? "1" : "0");
  } catch {
    // 隐私模式或受限 WebView 禁止 localStorage 时只影响持久化，不阻断侧栏切换。
  }
  refreshSnapshot();
  if (typeof window !== "undefined") {
    window.dispatchEvent(new Event(ROUNDTABLE_SIDEBAR_VISIBILITY_CHANGE_EVENT));
  }
}

function subscribeRoundtableSidebarVisibility(listener: () => void): () => void {
  listeners.add(listener);
  if (typeof window === "undefined") return () => listeners.delete(listener);
  const handleChange = () => refreshSnapshot();
  const handleStorage = (event: StorageEvent) => {
    if (event.key === ROUNDTABLE_SIDEBAR_VISIBILITY_STORAGE_KEY) refreshSnapshot();
  };
  window.addEventListener(ROUNDTABLE_SIDEBAR_VISIBILITY_CHANGE_EVENT, handleChange);
  window.addEventListener("storage", handleStorage);
  return () => {
    listeners.delete(listener);
    window.removeEventListener(ROUNDTABLE_SIDEBAR_VISIBILITY_CHANGE_EVENT, handleChange);
    window.removeEventListener("storage", handleStorage);
  };
}

function getSnapshot(): boolean {
  cachedSnapshot ??= readRoundtableSidebarVisible();
  return cachedSnapshot;
}

/** 侧栏圆桌区显隐只属于当前客户端；默认显示。 */
export function useRoundtableSidebarVisible(): boolean {
  return useSyncExternalStore(subscribeRoundtableSidebarVisibility, getSnapshot, () => true);
}
