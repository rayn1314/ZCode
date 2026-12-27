import { useCallback, useSyncExternalStore } from "react";

function getMatchMedia(query: string): MediaQueryList | null {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return null;
  return window.matchMedia(query);
}

/** 订阅媒体查询；SSR / 无 matchMedia 环境按 false 处理。 */
export function useMediaQuery(query: string): boolean {
  const subscribe = useCallback(
    (onStoreChange: () => void) => {
      const media = getMatchMedia(query);
      if (!media) return () => {};
      media.addEventListener("change", onStoreChange);
      return () => media.removeEventListener("change", onStoreChange);
    },
    [query],
  );
  const getSnapshot = useCallback(() => getMatchMedia(query)?.matches ?? false, [query]);
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}
