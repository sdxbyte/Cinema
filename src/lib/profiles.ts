import type { MovieItem, SeriesItem } from '../../packages/shared/src/types.ts';
import { readPersistentState, writePersistentState } from './persistent-state.ts';

export interface HouseholdProfile {
  id: string;
  name: string;
  isKids: boolean;
  color: string;
  createdAt: string;
}

export const PROFILES_STORAGE_KEY = 'cinema_profiles_v1';
export const ACTIVE_PROFILE_STORAGE_KEY = 'cinema_active_profile_v1';

const PROFILE_COLORS = ['#e50914', '#2563eb', '#059669', '#d97706', '#7c3aed', '#0891b2'];

export function getDefaultHouseholdProfiles(): HouseholdProfile[] {
  return [
    {
      id: 'primary',
      name: 'Primary',
      isKids: false,
      color: '#e50914',
      createdAt: '2025-01-01T00:00:00.000Z',
    },
    {
      id: 'kids',
      name: 'Kids',
      isKids: true,
      color: '#2563eb',
      createdAt: '2025-01-01T00:00:00.000Z',
    },
  ];
}

export function loadHouseholdProfiles(): HouseholdProfile[] {
  try {
    const raw = readPersistentState(PROFILES_STORAGE_KEY);
    if (!raw) return getDefaultHouseholdProfiles();
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed) || parsed.length === 0) return getDefaultHouseholdProfiles();
    const valid = parsed.filter(
      (p): p is HouseholdProfile =>
        Boolean(p && typeof p === 'object' && typeof (p as HouseholdProfile).id === 'string' && typeof (p as HouseholdProfile).name === 'string'),
    );
    return valid.length > 0 ? valid : getDefaultHouseholdProfiles();
  } catch {
    return getDefaultHouseholdProfiles();
  }
}

export function saveHouseholdProfiles(profiles: HouseholdProfile[]): HouseholdProfile[] {
  const normalized = profiles.length > 0 ? profiles : getDefaultHouseholdProfiles();
  writePersistentState(PROFILES_STORAGE_KEY, JSON.stringify(normalized));
  return normalized;
}

export function getActiveProfileId(): string {
  const raw = readPersistentState(ACTIVE_PROFILE_STORAGE_KEY)?.trim();
  if (!raw) return 'primary';
  const profiles = loadHouseholdProfiles();
  return profiles.some((p) => p.id === raw) ? raw : profiles[0].id;
}

export function setActiveProfileId(profileId: string): string {
  const profiles = loadHouseholdProfiles();
  const validId = profiles.some((p) => p.id === profileId) ? profileId : profiles[0].id;
  writePersistentState(ACTIVE_PROFILE_STORAGE_KEY, validId);
  return validId;
}

export function getActiveHouseholdProfile(): HouseholdProfile {
  const profiles = loadHouseholdProfiles();
  const activeId = getActiveProfileId();
  return profiles.find((p) => p.id === activeId) || profiles[0];
}

export function createHouseholdProfile(name: string, isKids: boolean): {
  profiles: HouseholdProfile[];
  created: HouseholdProfile;
} {
  const cleanName = name.trim().slice(0, 24) || 'Viewer';
  const existing = loadHouseholdProfiles();
  const baseSlug = cleanName.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'viewer';
  let candidateId = baseSlug;
  let n = 2;
  while (existing.some((p) => p.id === candidateId)) {
    candidateId = `${baseSlug}-${n}`;
    n += 1;
  }
  const created: HouseholdProfile = {
    id: candidateId,
    name: cleanName,
    isKids,
    color: PROFILE_COLORS[existing.length % PROFILE_COLORS.length],
    createdAt: new Date().toISOString(),
  };
  const profiles = saveHouseholdProfiles([...existing, created]);
  return { profiles, created };
}

export function toggleHouseholdProfileKidsMode(profileId: string): HouseholdProfile[] {
  const existing = loadHouseholdProfiles();
  const next = existing.map((p) => (p.id === profileId ? { ...p, isKids: !p.isKids } : p));
  return saveHouseholdProfiles(next);
}

export function deleteHouseholdProfile(profileId: string): {
  profiles: HouseholdProfile[];
  activeId: string;
} {
  if (profileId === 'primary') {
    const existing = loadHouseholdProfiles();
    return { profiles: existing, activeId: getActiveProfileId() };
  }
  const remaining = loadHouseholdProfiles().filter((p) => p.id !== profileId);
  const profiles = saveHouseholdProfiles(remaining);
  const currentActive = getActiveProfileId();
  const activeId = profiles.some((p) => p.id === currentActive)
    ? currentActive
    : setActiveProfileId(profiles[0].id);
  return { profiles, activeId };
}

export function getScopedGuestKey(baseKey: string, profileId?: string): string {
  const id = profileId || (typeof window !== 'undefined' ? getActiveProfileId() : 'primary');
  if (!id || id === 'primary') return baseKey;
  return `${baseKey}__${id}`;
}

const KIDS_BLOCKED_GENRES = new Set(['horror', 'crime', 'thriller', 'erotic', 'adult', 'slasher', 'noir']);
const KIDS_FRIENDLY_GENRES = new Set(['animation', 'family', 'kids', 'comedy', 'adventure', 'fantasy', 'musical', 'documentary']);
const KIDS_BLOCKED_PATTERN = /\b(murder|serial killer|bloodbath|gore|slasher|erotic|porn|xxx|rape|torture|stripper|cartel)\b/i;

export function isKidsSafeGenresAndText(title: string, overview: string, genres: string[]): boolean {
  const lowerGenres = genres.map((g) => g.trim().toLowerCase()).filter(Boolean);
  if (lowerGenres.some((g) => KIDS_BLOCKED_GENRES.has(g))) {
    if (!lowerGenres.some((g) => g === 'animation' || g === 'family' || g === 'kids')) {
      return false;
    }
  }
  if (KIDS_BLOCKED_PATTERN.test(`${title} ${overview}`)) {
    return false;
  }
  if (lowerGenres.length > 0 && lowerGenres.some((g) => KIDS_FRIENDLY_GENRES.has(g))) {
    return true;
  }
  return lowerGenres.length === 0 || !lowerGenres.some((g) => KIDS_BLOCKED_GENRES.has(g));
}

export function isKidsSafeMovie(m: Pick<MovieItem, 'title' | 'overview' | 'genres'>): boolean {
  return isKidsSafeGenresAndText(m.title, m.overview, m.genres);
}

export function isKidsSafeSeries(s: Pick<SeriesItem, 'title' | 'overview' | 'genres'>): boolean {
  return isKidsSafeGenresAndText(s.title, s.overview, s.genres);
}
