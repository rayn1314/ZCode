import { LOCAL_LEDGER_TARGET_KEY } from "./ledgerDeviceTargets.js";

// 按设备记忆账本来源偏好：与全局筛选（ledgerPrefs）分开存，切换设备不串用 sourceKeys。
// 存储全部 try/catch 容错：隐私模式或配额失败时静默退化，不阻塞本机账本。

export const LEDGER_DEVICE_PREFS_KEY = "zcode.ledger.device-prefs.v1";

/** 旧版来源偏好的位置；只读一次做迁移，之后不再写入。 */
const LEGACY_LEDGER_PREFS_KEY = "zcode.ledger.prefs.v1";

export interface LedgerTargetSourcePrefs {
  /** null = 全部来源（跟随新增数据根）；数组 = 用户确认过的来源 key。 */
  sourceKeys: string[] | null;
  sourcesConfirmed: boolean;
}

export interface LedgerDevicePrefs {
  lastTargetKey: string;
  byTarget: Record<string, LedgerTargetSourcePrefs>;
}

export const DEFAULT_LEDGER_TARGET_SOURCE_PREFS: LedgerTargetSourcePrefs = {
  sourceKeys: null,
  sourcesConfirmed: false,
};

type LedgerPrefsStorage = Pick<Storage, "getItem" | "setItem">;

function getDefaultStorage(): LedgerPrefsStorage | null {
  try {
    return typeof localStorage === "undefined" ? null : localStorage;
  } catch {
    // 某些隐私模式下访问 localStorage 本身就会抛错
    return null;
  }
}

function readString(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

function readSourceKeys(value: unknown): string[] | null {
  if (!Array.isArray(value)) return null;
  return value.filter((key): key is string => typeof key === "string");
}

function normalizeTargetSourcePrefs(value: unknown): LedgerTargetSourcePrefs {
  const entry = value && typeof value === "object" ? (value as Record<string, unknown>) : {};
  return {
    sourceKeys: readSourceKeys(entry.sourceKeys),
    sourcesConfirmed: entry.sourcesConfirmed === true,
  };
}

function emptyDevicePrefs(): LedgerDevicePrefs {
  return { lastTargetKey: LOCAL_LEDGER_TARGET_KEY, byTarget: {} };
}

function normalizeDevicePrefs(value: unknown): LedgerDevicePrefs {
  if (!value || typeof value !== "object") return emptyDevicePrefs();
  const parsed = value as Record<string, unknown>;
  const byTarget: Record<string, LedgerTargetSourcePrefs> = {};
  if (parsed.byTarget && typeof parsed.byTarget === "object") {
    for (const [key, entry] of Object.entries(parsed.byTarget)) {
      if (!key) continue;
      byTarget[key] = normalizeTargetSourcePrefs(entry);
    }
  }
  return {
    lastTargetKey: readString(parsed.lastTargetKey) ?? LOCAL_LEDGER_TARGET_KEY,
    byTarget,
  };
}

/** 旧偏好里的来源选择本来只属于本机，迁移到 local 后不再作为第二份事实使用。 */
function readLegacyLocalSourcePrefs(storage: LedgerPrefsStorage): LedgerTargetSourcePrefs | null {
  try {
    const raw = storage.getItem(LEGACY_LEDGER_PREFS_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (!parsed || typeof parsed !== "object") return null;
    if (!Array.isArray(parsed.sourceKeys) && parsed.sourcesConfirmed !== true) return null;
    return normalizeTargetSourcePrefs(parsed);
  } catch {
    return null;
  }
}

export function loadLedgerDevicePrefs(
  storage: LedgerPrefsStorage | null = getDefaultStorage(),
): LedgerDevicePrefs {
  if (!storage) return emptyDevicePrefs();
  try {
    const raw = storage.getItem(LEDGER_DEVICE_PREFS_KEY);
    if (raw === null) {
      // 首次升级：把旧 key 里的来源选择搬到 local，并立即写回 device-prefs，
      // 避免之后任何一次全局偏好保存抹掉旧字段后丢失迁移来源。
      const migrated = emptyDevicePrefs();
      const legacy = readLegacyLocalSourcePrefs(storage);
      if (legacy) {
        migrated.byTarget[LOCAL_LEDGER_TARGET_KEY] = legacy;
        storage.setItem(LEDGER_DEVICE_PREFS_KEY, JSON.stringify(migrated));
      }
      return migrated;
    }
    return normalizeDevicePrefs(JSON.parse(raw));
  } catch {
    return emptyDevicePrefs();
  }
}

function saveLedgerDevicePrefs(
  prefs: LedgerDevicePrefs,
  storage: LedgerPrefsStorage | null = getDefaultStorage(),
): void {
  if (!storage) return;
  try {
    storage.setItem(LEDGER_DEVICE_PREFS_KEY, JSON.stringify(prefs));
  } catch {
    // 存储不可用时静默降级：本次会话仍用内存态
  }
}

export function getLedgerTargetSourcePrefs(
  prefs: LedgerDevicePrefs,
  targetKey: string,
): LedgerTargetSourcePrefs {
  return prefs.byTarget[targetKey] ?? DEFAULT_LEDGER_TARGET_SOURCE_PREFS;
}

export function saveLedgerLastTargetKey(
  targetKey: string,
  storage: LedgerPrefsStorage | null = getDefaultStorage(),
): void {
  const current = loadLedgerDevicePrefs(storage);
  saveLedgerDevicePrefs({ ...current, lastTargetKey: targetKey }, storage);
}

export function saveLedgerTargetSourcePrefs(
  targetKey: string,
  patch: Partial<LedgerTargetSourcePrefs>,
  storage: LedgerPrefsStorage | null = getDefaultStorage(),
): void {
  const current = loadLedgerDevicePrefs(storage);
  const previous = getLedgerTargetSourcePrefs(current, targetKey);
  saveLedgerDevicePrefs(
    {
      ...current,
      byTarget: {
        ...current.byTarget,
        [targetKey]: { ...previous, ...patch },
      },
    },
    storage,
  );
}
