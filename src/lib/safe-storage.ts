/**
 * Quota-safe localStorage wrapper for Vitrine Pay.
 *
 * Why this exists:
 * - Browsers cap localStorage at ~5 MB per origin.
 * - Storing product catalogs/orders with base64 images inside localStorage can fill the quota,
 *   causing Firebase Auth (`firebase:authUser:*`) to throw QuotaExceededError on login and
 *   preventing `store_profile` (asaasEnabled / asaasEnvironment) from saving or syncing.
 *
 * How it works:
 * - Maintains an in-memory Map so reads/writes NEVER crash or lose data in the active session.
 * - Prioritizes critical small keys (Firebase Auth, seller session, store_profile, settings)
 *   in real localStorage.
 * - Automatically evicts heavy cache keys (orders, products, clients, drafts, other stores)
 *   from real localStorage whenever space is needed, keeping them in memory (and Firestore).
 * - Also notifies a registered write listener (used by firebase-sync.ts) even when a heavy key
 *   cannot fit into real localStorage, ensuring Firestore sync ALWAYS runs.
 */

type StorageWriteListener = (key: string, value: string) => void;

const HEAVY_KEY_SUFFIXES = [
  '_products',
  '_orders',
  '_clients',
  '_agenda_items',
  '_planned_routes',
];

const CRITICAL_KEY_PATTERNS = [
  'firebase:',
  'vitrine_pay_seller_session',
  '_store_profile',
  '_indicator_settings',
  '_sellers',
  '_coupons',
  '_product_categories',
];

const memoryCache = new Map<string, string>();
let writeListener: StorageWriteListener | null = null;
let installed = false;

let rawGetItem: ((key: string) => string | null) | null = null;
let rawSetItem: ((key: string, value: string) => void) | null = null;
let rawRemoveItem: ((key: string) => void) | null = null;
let rawClear: (() => void) | null = null;
let rawKey: ((index: number) => string | null) | null = null;

function isCriticalKey(key: string): boolean {
  return CRITICAL_KEY_PATTERNS.some((pattern) =>
    pattern.endsWith(':') ? key.startsWith(pattern) : key === pattern || key.endsWith(pattern)
  );
}

function isHeavyKey(key: string): boolean {
  if (key.startsWith('order_draft_') || key.startsWith('abacatepay_session_')) return true;
  if (key.startsWith('vitrine_pay_catalog_logged_in_client_')) return true;
  return HEAVY_KEY_SUFFIXES.some((suffix) => key.endsWith(suffix));
}

function isQuotaError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const e = err as { name?: string; code?: number; message?: string };
  return (
    e.name === 'QuotaExceededError' ||
    e.name === 'NS_ERROR_DOM_QUOTA_REACHED' ||
    e.code === 22 ||
    e.code === 1014 ||
    (typeof e.message === 'string' && e.message.toLowerCase().includes('quota'))
  );
}

function getAllRawKeys(): string[] {
  if (!rawKey) return [];
  const keys: string[] = [];
  for (let i = 0; i < window.localStorage.length; i++) {
    const k = rawKey.call(window.localStorage, i);
    if (k !== null) keys.push(k);
  }
  return keys;
}

/**
 * Evicts heavy/non-critical entries from real localStorage (largest first)
 * while preserving their values in memoryCache so the active session keeps working.
 */
function freeSpaceInLocalStorage(targetKey: string, neededBytes: number): void {
  if (!rawGetItem || !rawRemoveItem) return;

  const allKeys = getAllRawKeys();
  const candidates: Array<{ key: string; size: number; priority: number }> = [];

  for (const k of allKeys) {
    if (k === targetKey) continue;
    // Never evict Firebase Auth keys or seller session unless we have no other choice
    if (k.startsWith('firebase:') || k === 'vitrine_pay_seller_session') continue;

    const val = rawGetItem.call(window.localStorage, k);
    const size = val ? val.length : 0;

    let priority = 3; // lowest importance (evict first)
    if (k.startsWith('order_draft_') || k.startsWith('abacatepay_session_')) {
      priority = 0;
    } else if (isHeavyKey(k)) {
      priority = 1;
    } else if (k.endsWith('_store_profile')) {
      // Keep store profiles as long as possible
      priority = 5;
    } else if (isCriticalKey(k)) {
      priority = 4;
    } else {
      priority = 2;
    }

    if (priority <= 3) {
      candidates.push({ key: k, size, priority });
    }
  }

  // Sort by lowest priority first, then largest size first
  candidates.sort((a, b) => {
    if (a.priority !== b.priority) return a.priority - b.priority;
    return b.size - a.size;
  });

  let freed = 0;
  for (const item of candidates) {
    const existing = rawGetItem.call(window.localStorage, item.key);
    if (existing !== null && !memoryCache.has(item.key)) {
      memoryCache.set(item.key, existing);
    }
    try {
      rawRemoveItem.call(window.localStorage, item.key);
      freed += item.size;
    } catch {
      // Ignore removal errors
    }
    if (neededBytes > 0 && freed >= neededBytes) {
      break;
    }
  }
}

/**
 * Estimates total bytes stored in real localStorage (UTF-16 chars * 2).
 */
export function getLocalStorageUsageChars(): number {
  if (!rawGetItem) return 0;
  let total = 0;
  for (const k of getAllRawKeys()) {
    const v = rawGetItem.call(window.localStorage, k);
    total += k.length + (v ? v.length : 0);
  }
  return total;
}

/**
 * Proactively cleans heavy cache keys from real localStorage when usage gets close
 * to the browser quota (e.g. > 2.5M chars ~= 2.5-5MB depending on encoding),
 * ensuring Firebase Auth and store_profile always have room.
 */
export function pruneHeavyLocalStorage(keepEmail?: string): void {
  if (!rawGetItem || !rawRemoveItem) return;
  const normKeep = keepEmail ? keepEmail.trim().toLowerCase() : '';

  const allKeys = getAllRawKeys();
  // Always evict heavy keys from other stores if we know who is logged in
  if (normKeep) {
    for (const k of allKeys) {
      if (k.startsWith('vitrine_pay_') && k !== 'vitrine_pay_seller_session' && !k.startsWith('vitrine_pay_catalog_logged_in_client_')) {
        const belongsToCurrent = k.toLowerCase().startsWith(`vitrine_pay_${normKeep}_`);
        if (!belongsToCurrent && isHeavyKey(k)) {
          memoryCache.delete(k);
          try {
            rawRemoveItem.call(window.localStorage, k);
          } catch {
            // ignore
          }
        }
      }
    }
  }

  // If total usage is still high (> 1.8M chars), evict heavy keys into memoryCache
  if (getLocalStorageUsageChars() > 1_800_000) {
    freeSpaceInLocalStorage('', 1_200_000);
  }
}

export function registerStorageWriteListener(listener: StorageWriteListener | null): void {
  writeListener = listener;
}

export function installSafeStorage(): void {
  if (installed || typeof window === 'undefined' || !window.localStorage) return;
  installed = true;

  const storageProto = Storage.prototype;
  rawGetItem = storageProto.getItem;
  rawSetItem = storageProto.setItem;
  rawRemoveItem = storageProto.removeItem;
  rawClear = storageProto.clear;
  rawKey = storageProto.key;

  // Snapshot existing entries and immediately free space if browser is already near/at quota
  try {
    for (const k of getAllRawKeys()) {
      const v = rawGetItem.call(window.localStorage, k);
      if (v !== null) {
        memoryCache.set(k, v);
      }
    }
    if (getLocalStorageUsageChars() > 1_800_000) {
      freeSpaceInLocalStorage('', 1_500_000);
    }
  } catch {
    // Ignore initial snapshot errors
  }

  window.localStorage.getItem = function (key: string): string | null {
    const k = String(key);
    if (memoryCache.has(k)) {
      return memoryCache.get(k) ?? null;
    }
    try {
      const val = rawGetItem!.call(window.localStorage, k);
      if (val !== null) {
        memoryCache.set(k, val);
      }
      return val;
    } catch {
      return null;
    }
  };

  window.localStorage.setItem = function (key: string, value: string): void {
    const k = String(key);
    const v = String(value);

    // Always keep the latest value in memory first so synchronous reads never lose data
    memoryCache.set(k, v);

    const isCritical = isCriticalKey(k);
    const skipDiskForHugeEntry = !isCritical && isHeavyKey(k) && v.length > 900_000;

    if (!skipDiskForHugeEntry) {
      try {
        rawSetItem!.call(window.localStorage, k, v);
      } catch (err) {
        if (isQuotaError(err)) {
          // Try evicting heavy keys and retrying once (always for critical keys, or medium entries)
          const shouldRetry = isCritical || v.length < 1_500_000;
          if (shouldRetry) {
            freeSpaceInLocalStorage(k, Math.max(v.length * 2, 1_500_000));
            try {
              rawSetItem!.call(window.localStorage, k, v);
            } catch {
              // For heavy non-critical keys, gracefully keep in memory only (Firestore persists it).
              // Also drop from disk if an older copy was sitting there so disk stays clean.
              if (!isCritical) {
                try {
                  rawRemoveItem!.call(window.localStorage, k);
                } catch {
                  // ignore
                }
              } else {
                // Critical key still didn't fit — evict ALL non-critical entries and try one last time
                freeSpaceInLocalStorage(k, 0);
                try {
                  rawSetItem!.call(window.localStorage, k, v);
                } catch {
                  // Keep in memory so the active session can still proceed without crashing
                }
              }
            }
          } else {
            try {
              rawRemoveItem!.call(window.localStorage, k);
            } catch {
              // ignore
            }
          }
        }
      }
    } else {
      // Remove any stale huge copy from disk so Firebase Auth & store_profile stay unobstructed
      try {
        rawRemoveItem!.call(window.localStorage, k);
      } catch {
        // ignore
      }
    }

    // Notify Firestore sync listener even if real localStorage could not hold the value
    if (writeListener) {
      try {
        writeListener(k, v);
      } catch (listenerErr) {
        console.error('Storage write listener error:', listenerErr);
      }
    }
  };

  window.localStorage.removeItem = function (key: string): void {
    const k = String(key);
    memoryCache.delete(k);
    try {
      rawRemoveItem!.call(window.localStorage, k);
    } catch {
      // ignore
    }
  };

  window.localStorage.clear = function (): void {
    memoryCache.clear();
    try {
      rawClear!.call(window.localStorage);
    } catch {
      // ignore
    }
  };
}

// Auto-install on import
installSafeStorage();
