export interface NativeStateBridge {
  getItem?: (key: string) => string | null | undefined;
  setItem?: (key: string, value: string) => void;
  removeItem?: (key: string) => void;
}

export const PERSISTENT_USER_KEYS = [
  'cinema_guest_watchlist_v1',
  'cinema_guest_favorites_v1',
  'cinema_guest_progress_v1',
  'cinema_guest_recommendations_v1',
  'cinema_subtitle_lang_v1',
  'cinema_subtitle_size_v1',
  'cinema_subtitle_style_v1',
  'cinema_audio_lang_v1',
  'cinema_preferred_quality_v1',
  'cinema_autoplay_next_v1',
  'cinema_smart_downloads_v1',
  'cinema_wifi_only_downloads_v1',
  'cinema_download_quality_v1',
  'cinema_download_audio_mode_v1',
  'cinema_profiles_v1',
  'cinema_active_profile_v1',
  'cinema_server_url',
  'cinema_standalone_scrape_meta_v1',
] as const;

export const FIFTEEN_MINUTES_MS = 15 * 60 * 1000;
export const SIX_HOURS_MS = 6 * 60 * 60 * 1000;

function getNativeStateBridge(): NativeStateBridge | null {
  if (typeof window === 'undefined') return null;
  const win = window as Window & { CinemaStateBridge?: NativeStateBridge };
  return win.CinemaStateBridge || null;
}

/**
 * Reads a persisted user state key from localStorage, falling back to Android's
 * native SharedPreferences bridge (`CinemaStateBridge`) if WebView storage was reset
 * across an OS or APK upgrade, and transparently re-hydrates localStorage.
 */
export function readPersistentState(key: string): string | null {
  if (typeof window === 'undefined') return null;
  let localVal: string | null = null;
  try {
    localVal = window.localStorage.getItem(key);
  } catch {
    localVal = null;
  }
  if (localVal !== null && localVal !== '') {
    return localVal;
  }

  const bridge = getNativeStateBridge();
  if (bridge?.getItem) {
    try {
      const nativeVal = bridge.getItem(key);
      if (typeof nativeVal === 'string' && nativeVal.length > 0) {
        try {
          window.localStorage.setItem(key, nativeVal);
        } catch {
          // Best-effort rehydration
        }
        return nativeVal;
      }
    } catch {
      // Ignore bridge errors
    }
  }
  return localVal;
}

/**
 * Writes a persisted user state key to both browser/WebView localStorage and Android's
 * SharedPreferences bridge so My List, watch progress, and preferences persist across APK updates.
 */
export function writePersistentState(key: string, value: string): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(key, value);
  } catch {
    // Ignore localStorage quota error
  }
  const bridge = getNativeStateBridge();
  if (bridge?.setItem) {
    try {
      bridge.setItem(key, value);
    } catch {
      // Ignore bridge error
    }
  }
}

export function removePersistentState(key: string): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.removeItem(key);
  } catch {
    // Ignore
  }
  const bridge = getNativeStateBridge();
  if (bridge?.removeItem) {
    try {
      bridge.removeItem(key);
    } catch {
      // Ignore
    }
  }
}

export function hydratePersistentUserState(): number {
  let restored = 0;
  for (const key of PERSISTENT_USER_KEYS) {
    const existingLocal = (() => {
      try {
        return typeof window !== 'undefined' ? window.localStorage.getItem(key) : null;
      } catch {
        return null;
      }
    })();
    if (existingLocal === null) {
      const val = readPersistentState(key);
      if (val !== null) restored += 1;
    }
  }
  return restored;
}

export function isCatalogCacheStale(
  updatedAtIso: string | null | undefined,
  ttlMs = FIFTEEN_MINUTES_MS,
  nowMs = Date.now(),
): boolean {
  if (!updatedAtIso) return true;
  const ts = Date.parse(updatedAtIso);
  if (!Number.isFinite(ts)) return true;
  return nowMs - ts >= ttlMs;
}
