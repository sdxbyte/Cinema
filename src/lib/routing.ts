import { isNativeApp } from './api.ts';

export const DEFAULT_PUBLIC_WEB_URL = 'https://cinema-black-zeta.vercel.app';

export type MainTab = 'home' | 'series' | 'movies' | 'mylist' | 'search' | 'downloads' | 'profile';

export interface ParsedCinemaRoute {
  tab?: MainTab;
  watch?: { contentType: 'movie' | 'series'; contentId: string };
  recCode?: string;
}

function safeDecode(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

export function isLocalOrNativeOrigin(origin: string): boolean {
  if (!origin) return true;
  try {
    const parsed = new URL(origin);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return true;
    }
    const host = parsed.hostname.toLowerCase();
    return (
      host === 'localhost' ||
      host === '127.0.0.1' ||
      host === '0.0.0.0' ||
      host === '::1' ||
      host === '[::1]' ||
      host.endsWith('.local')
    );
  } catch {
    return true;
  }
}

export function getPublicShareOrigin(options?: {
  currentOrigin?: string;
  configuredUrl?: string;
  native?: boolean;
}): string {
  const native = options?.native ?? isNativeApp();
  const envConfigured =
    options?.configuredUrl ??
    ((import.meta as ImportMeta & { env?: Record<string, string | undefined> }).env?.VITE_PUBLIC_APP_URL || '');
  const trimmedConfigured = envConfigured.trim().replace(/\/$/, '');
  const configuredValid = trimmedConfigured && !isLocalOrNativeOrigin(trimmedConfigured) ? trimmedConfigured : '';

  const runtimeOrigin = (
    options?.currentOrigin ?? (typeof window !== 'undefined' ? window.location.origin : '')
  )
    .trim()
    .replace(/\/$/, '');

  if (!native && runtimeOrigin && !isLocalOrNativeOrigin(runtimeOrigin)) {
    return runtimeOrigin;
  }

  return configuredValid || DEFAULT_PUBLIC_WEB_URL;
}

export function getDirectoryPathForState(state: {
  activeTab: MainTab;
  selectedMovieId?: string | null;
  selectedSeriesId?: string | null;
}): string {
  if (state.selectedMovieId) {
    return `/movies/${encodeURIComponent(state.selectedMovieId)}`;
  }
  if (state.selectedSeriesId) {
    return `/series/${encodeURIComponent(state.selectedSeriesId)}`;
  }
  switch (state.activeTab) {
    case 'movies':
      return '/movies';
    case 'series':
      return '/series';
    case 'mylist':
      return '/my-list';
    case 'search':
      return '/search';
    case 'downloads':
      return '/downloads';
    case 'profile':
      return '/profile';
    case 'home':
    default:
      return '/';
  }
}

export function buildContentShareUrl(
  contentType: 'movie' | 'series',
  contentId: string,
  originOptions?: Parameters<typeof getPublicShareOrigin>[0],
): string {
  const origin = getPublicShareOrigin(originOptions);
  const directory = contentType === 'movie' ? 'movies' : 'series';
  return `${origin}/${directory}/${encodeURIComponent(contentId)}`;
}

export function buildRecommendationShareUrl(
  shareCode: string,
  contentType: 'movie' | 'series',
  contentId: string,
  originOptions?: Parameters<typeof getPublicShareOrigin>[0],
): string {
  const origin = getPublicShareOrigin(originOptions);
  const watch = encodeURIComponent(`${contentType}:${contentId}`);
  return `${origin}/share/${encodeURIComponent(shareCode)}?watch=${watch}`;
}

export function parseCinemaRoute(pathname: string, search = ''): ParsedCinemaRoute {
  const params = new URLSearchParams(search.startsWith('?') ? search.slice(1) : search);
  const recQuery = params.get('rec')?.trim() || undefined;
  const watchQuery = params.get('watch')?.trim() || undefined;

  let watch: ParsedCinemaRoute['watch'];
  if (watchQuery && watchQuery.includes(':')) {
    const [cType, ...rest] = watchQuery.split(':');
    const cId = safeDecode(rest.join(':')).trim();
    if ((cType === 'movie' || cType === 'series') && cId) {
      watch = { contentType: cType, contentId: cId };
    }
  }

  let recCode = recQuery;
  let tab: MainTab | undefined;

  const segments = pathname
    .replace(/\/+$/, '')
    .split('/')
    .filter(Boolean);

  if (segments.length > 0) {
    const head = segments[0].toLowerCase();
    const tail = segments.length > 1 ? safeDecode(segments.slice(1).join('/')).trim() : '';

    if (head === 'movies' || head === 'movie') {
      tab = 'movies';
      if (tail && !watch) {
        watch = { contentType: 'movie', contentId: tail };
      }
    } else if (head === 'series' || head === 'tv') {
      tab = 'series';
      if (tail && !watch) {
        watch = { contentType: 'series', contentId: tail };
      }
    } else if (head === 'my-list' || head === 'mylist') {
      tab = 'mylist';
    } else if (head === 'search') {
      tab = 'search';
    } else if (head === 'downloads') {
      tab = 'downloads';
    } else if (head === 'profile') {
      tab = 'profile';
    } else if (head === 'share' && tail) {
      recCode = recCode || tail;
    } else if (head === 'watch' && tail && tail.includes(':') && !watch) {
      const [cType, ...rest] = tail.split(':');
      const cId = rest.join(':').trim();
      if ((cType === 'movie' || cType === 'series') && cId) {
        watch = { contentType: cType, contentId: cId };
      }
    }
  }

  return { tab, watch, recCode };
}
