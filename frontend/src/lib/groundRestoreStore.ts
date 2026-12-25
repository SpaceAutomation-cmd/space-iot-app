/**
 * Ground Monitoring restore storage: where the SCADA wrapper (app/scada/ground-monitoring) keeps the
 * dashboard's last known view across page reloads (lib/groundCalibrationBridge.ts `restore`).
 *
 *   spaceiot.gm.site     localStorage    the selected site topic (kept across tabs and sessions)
 *   spaceiot.gm.restore  sessionStorage  site list, broker state, last reading / status, calibration
 *                                        (this tab only, gone when it closes)
 *
 * Both entries carry the signed-in user's id and are ignored for anyone else, so another account in
 * the same browser never sees them. They hold Ground Monitoring readings only: this module reads and
 * writes these two keys and nothing else (never the session token). The sandboxed dashboard itself has
 * no access to this storage; the bridge sanitises what it hands over (sanitizeRestoreState).
 * Storage errors (private mode, quota, disabled storage) are ignored: the page then simply starts empty.
 */
import { isPlainObject, type GroundRestoreState, type RestoreStore } from './groundCalibrationBridge';

export const RESTORE_SITE_KEY = 'spaceiot.gm.site';
export const RESTORE_STATE_KEY = 'spaceiot.gm.restore';

export interface StorageLike { getItem(k: string): string | null; setItem(k: string, v: string): void }

type Lazy<T> = T | (() => T);
const lazyValue = <T>(v: Lazy<T>): T => (typeof v === 'function' ? (v as () => T)() : v);

export function createGroundRestoreStore(opts: {
  /** Read on every call: the user may load after the store is created. */
  userId: Lazy<string | null | undefined>;
  local?: Lazy<StorageLike | null | undefined>;
  session?: Lazy<StorageLike | null | undefined>;
}): RestoreStore {
  const storage = (v: Lazy<StorageLike | null | undefined> | undefined): StorageLike | null => {
    try { return v === undefined ? null : lazyValue(v) ?? null; } catch { return null; }
  };
  const read = (where: Lazy<StorageLike | null | undefined> | undefined, key: string): Record<string, unknown> | null => {
    const s = storage(where);
    const userId = lazyValue(opts.userId);
    if (!s || !userId) return null;
    try {
      const v: unknown = JSON.parse(s.getItem(key) ?? 'null');
      return isPlainObject(v) && v.userId === userId ? v : null;
    } catch {
      return null;
    }
  };
  const write = (where: Lazy<StorageLike | null | undefined> | undefined, key: string, v: Record<string, unknown>) => {
    const s = storage(where);
    const userId = lazyValue(opts.userId);
    if (!s || !userId) return;
    try { s.setItem(key, JSON.stringify({ userId, ...v })); } catch { /* storage full or disabled */ }
  };
  return {
    load: () => {
      const state = read(opts.session, RESTORE_STATE_KEY);
      if (state) return state;
      const site = read(opts.local, RESTORE_SITE_KEY);
      return site ? { siteTopic: site.siteTopic } : null;
    },
    save: (state: GroundRestoreState) => {
      write(opts.local, RESTORE_SITE_KEY, { siteTopic: state.siteTopic });
      write(opts.session, RESTORE_STATE_KEY, { ...state });
    },
  };
}

/** The browser's storage (null while rendering on the server). */
export function browserGroundRestoreStore(userId: () => string | null | undefined): RestoreStore {
  return createGroundRestoreStore({
    userId,
    local: () => (typeof window === 'undefined' ? null : window.localStorage),
    session: () => (typeof window === 'undefined' ? null : window.sessionStorage),
  });
}
