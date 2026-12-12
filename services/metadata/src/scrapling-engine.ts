import { execFile } from 'node:child_process';
import path from 'node:path';
import { promisify } from 'node:util';
import type { MediaFormat } from '../../../packages/shared/src/types.ts';

const execFileAsync = promisify(execFile);

const STEALTH_USER_AGENTS = [
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 14_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15',
  'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36',
];

export interface ScraplingFetchOptions {
  accept?: string;
  timeoutMs?: number;
  retries?: number;
}

export interface StreamHealthResult {
  healthy: boolean;
  finalUrl: string;
  contentType: string;
  contentLength: number;
  supportsRange: boolean;
}

export interface AdaptiveHtmlMediaCandidate {
  title: string;
  overview: string;
  posterUrl: string | null;
  streamUrl: string;
  format: MediaFormat;
}

export function isSafeHttpUrl(rawUrl: string | null | undefined): rawUrl is string {
  if (!rawUrl) return false;
  try {
    const u = new URL(rawUrl);
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return false;
    const host = u.hostname.toLowerCase();
    if (
      host === 'localhost' ||
      host === '127.0.0.1' ||
      host === '::1' ||
      host === '169.254.169.254' ||
      host.startsWith('10.') ||
      host.startsWith('192.168.') ||
      /^172\.(1[6-9]|2\d|3[0-1])\./.test(host)
    ) {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

function getScraperUserAgent(url: string, attempt = 0): string {
  try {
    const host = new URL(url).hostname.toLowerCase();
    if (host.endsWith('wikimedia.org') || host.endsWith('wikipedia.org')) {
      return 'CinemaOpenArchive/1.0 (https://github.com/sdxbyte/Cinema)';
    }
  } catch {
    // Fallback to stealth browser UA
  }
  return STEALTH_USER_AGENTS[(attempt + url.length) % STEALTH_USER_AGENTS.length];
}

/**
 * Scrapling-style stealth HTTP fetcher with rotating realistic browser headers,
 * retries with jittered backoff, and strict timeout guardrails.
 */
export async function scraplingFetch(url: string, options: ScraplingFetchOptions = {}): Promise<Response> {
  if (!isSafeHttpUrl(url)) {
    throw new Error('Blocked unsafe target URL.');
  }
  const retries = options.retries ?? 2;
  const timeoutMs = options.timeoutMs ?? 6000;
  let lastError: unknown = null;

  for (let attempt = 0; attempt <= retries; attempt += 1) {
    const ua = getScraperUserAgent(url, attempt);
    try {
      const resp = await fetch(url, {
        headers: {
          'User-Agent': ua,
          Accept: options.accept || 'application/json, text/html;q=0.9, */*;q=0.8',
          'Accept-Language': 'en-US,en;q=0.9',
          'Sec-Fetch-Mode': 'cors',
          'Sec-Fetch-Site': 'cross-site',
        },
        redirect: 'follow',
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (resp.status === 429 || resp.status >= 500) {
        if (attempt < retries) {
          await new Promise((r) => setTimeout(r, 250 * (attempt + 1)));
          continue;
        }
      }
      return resp;
    } catch (err) {
      lastError = err;
      if (attempt < retries) {
        await new Promise((r) => setTimeout(r, 200 * (attempt + 1)));
      }
    }
  }
  throw lastError instanceof Error ? lastError : new Error('Scrapling fetch failed.');
}

/**
 * Verifies stream & offline download stability using HEAD with Range=bytes=0-1 fallback.
 * Rejects broken links (404/403) and HTML error pages disguised as video files.
 */
export async function verifyStreamStability(rawUrl: string): Promise<StreamHealthResult> {
  const fallback: StreamHealthResult = {
    healthy: false,
    finalUrl: rawUrl,
    contentType: '',
    contentLength: 0,
    supportsRange: false,
  };
  if (!isSafeHttpUrl(rawUrl)) return fallback;

  const inspectResp = (resp: Response): StreamHealthResult => {
    const finalUrl = isSafeHttpUrl(resp.url) ? resp.url : rawUrl;
    const ct = (resp.headers.get('content-type') || '').toLowerCase();
    const isHtmlErrorPage = ct.includes('text/html') || ct.includes('application/xhtml');
    const okStatus = resp.ok || resp.status === 206;
    let totalBytes = 0;
    const contentRange = resp.headers.get('content-range');
    if (contentRange) {
      const match = /\/(\d+)$/.exec(contentRange);
      if (match) totalBytes = Number.parseInt(match[1], 10);
    }
    if (!totalBytes) {
      const len = Number.parseInt(resp.headers.get('content-length') || '0', 10);
      if (Number.isFinite(len) && len > 0) totalBytes = len;
    }
    const supportsRange =
      resp.status === 206 || (resp.headers.get('accept-ranges') || '').toLowerCase().includes('bytes');

    return {
      healthy: okStatus && !isHtmlErrorPage,
      finalUrl,
      contentType: ct,
      contentLength: totalBytes,
      supportsRange,
    };
  };

  const uaHead = getScraperUserAgent(rawUrl, 0);
  const uaRange = getScraperUserAgent(rawUrl, 1);

  try {
    const headResp = await fetch(rawUrl, {
      method: 'HEAD',
      headers: { 'User-Agent': uaHead },
      redirect: 'follow',
      signal: AbortSignal.timeout(3500),
    });
    if (headResp.ok) {
      const checked = inspectResp(headResp);
      if (checked.healthy) return checked;
    }
    // Many CDNs disable HEAD (405/403) or hide sizes unless Range GET is sent
    const rangeResp = await fetch(rawUrl, {
      method: 'GET',
      headers: {
        'User-Agent': uaRange,
        Range: 'bytes=0-1',
      },
      redirect: 'follow',
      signal: AbortSignal.timeout(4000),
    });
    await rangeResp.body?.cancel().catch(() => {});
    return inspectResp(rangeResp);
  } catch {
    return fallback;
  }
}

/**
 * Adaptive HTML/JSON-LD/OpenGraph extractor (Scrapling-compatible pattern matcher)
 * Extracts playable video streams (.mp4, .webm, .m3u8) and metadata from arbitrary public pages.
 */
export function extractVideoCandidatesFromHtml(html: string, baseUrl: string): AdaptiveHtmlMediaCandidate[] {
  const results: AdaptiveHtmlMediaCandidate[] = [];
  const seen = new Set<string>();

  const metaTitle =
    /<meta[^>]+property=["']og:title["'][^>]+content=["']([^"']+)["']/i.exec(html)?.[1] ||
    /<title[^>]*>([^<]+)<\/title>/i.exec(html)?.[1] ||
    'Open Archive Film';
  const metaDesc =
    /<meta[^>]+property=["']og:description["'][^>]+content=["']([^"']+)["']/i.exec(html)?.[1] ||
    /<meta[^>]+name=["']description["'][^>]+content=["']([^"']+)["']/i.exec(html)?.[1] ||
    'Discovered via adaptive web scraper.';
  const rawPoster = /<meta[^>]+property=["']og:image["'][^>]+content=["']([^"']+)["']/i.exec(html)?.[1] || null;
  let posterUrl: string | null = null;
  if (rawPoster) {
    try {
      const resolvedPoster = new URL(rawPoster, baseUrl).toString();
      if (isSafeHttpUrl(resolvedPoster)) posterUrl = resolvedPoster;
    } catch {
      posterUrl = null;
    }
  }

  const candidatePatterns = [
    /<meta[^>]+property=["']og:video(?::url|:secure_url)?["'][^>]+content=["']([^"']+)["']/gi,
    /<source[^>]+src=["']([^"']+\.(?:mp4|webm|m3u8)(?:\?[^"']*)?)["']/gi,
    /<video[^>]+src=["']([^"']+\.(?:mp4|webm|m3u8)(?:\?[^"']*)?)["']/gi,
    /<a[^>]+href=["']([^"']+\.(?:mp4|webm|m3u8)(?:\?[^"']*)?)["']/gi,
    /"contentUrl"\s*:\s*"([^"]+\.(?:mp4|webm|m3u8)(?:\?[^"]*)?)"/gi,
  ];

  for (const regex of candidatePatterns) {
    let match: RegExpExecArray | null;
    while ((match = regex.exec(html)) !== null) {
      try {
        const absUrl = new URL(match[1], baseUrl).toString();
        if (!isSafeHttpUrl(absUrl) || seen.has(absUrl)) continue;
        seen.add(absUrl);
        const lower = absUrl.toLowerCase();
        const format: MediaFormat = lower.includes('.m3u8')
          ? 'hls'
          : lower.includes('.webm')
            ? 'webm'
            : 'mp4';
        results.push({
          title: metaTitle.replace(/\s+/g, ' ').trim().slice(0, 180),
          overview: metaDesc.replace(/\s+/g, ' ').trim().slice(0, 500),
          posterUrl,
          streamUrl: absUrl,
          format,
        });
      } catch {
        // Ignore malformed relative href
      }
    }
  }

  return results;
}

/**
 * Attempts to invoke D4Vinci/Scrapling Python sidecar if Python + `scrapling` package
 * are installed in the runtime (VPS/Docker/self-hosted Linux). Falls back cleanly otherwise.
 */
export async function runPythonScraplingBridge(
  query?: string,
  page = 1,
): Promise<Array<{ externalRef: string; title: string; overview: string; posterUrl: string | null; streamUrl: string; format: MediaFormat; fileSizeBytes: number }>> {
  try {
    const scriptPath = path.resolve(process.cwd(), 'services/metadata/scrapling_spider.py');
    const { stdout } = await execFileAsync('python3', [scriptPath, query || '', String(page)], {
      timeout: 8000,
      maxBuffer: 1024 * 1024,
    });
    const parsed = JSON.parse(stdout) as {
      available?: boolean;
      movies?: Array<{
        externalRef: string;
        title: string;
        overview: string;
        posterUrl: string | null;
        streamUrl: string;
        format: MediaFormat;
        fileSizeBytes: number;
      }>;
    };
    if (!parsed.available || !Array.isArray(parsed.movies)) return [];
    return parsed.movies.filter((m) => isSafeHttpUrl(m.streamUrl));
  } catch {
    return [];
  }
}
