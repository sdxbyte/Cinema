import { execFile, execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { promisify } from 'node:util';
import {
  extractArchiveSubtitleTracks,
  getLanguageLabel,
  normalizeLanguageCode,
  parseAudioLanguagesFromText,
  type ExtractedSubtitleTrack,
} from '../services/metadata/src/language-utils.ts';

const execFileAsync = promisify(execFile);

const CACHE_TTL_MS = 30 * 60 * 1000;
const TEXT_SUBTITLE_CODECS = new Set(['subrip', 'srt', 'ass', 'ssa', 'webvtt', 'mov_text', 'text']);

export interface ProbedAudioStream {
  index: number;
  languageCode: string;
  label: string;
  codec: string;
  channels: number;
}

export interface ProbedSubtitleStream {
  index: number;
  languageCode: string;
  label: string;
  codec: string;
}

export interface RemoteStreamProbeResult {
  audioStreams: ProbedAudioStream[];
  subtitleStreams: ProbedSubtitleStream[];
}

export interface ArchiveDiscoveredFiles {
  mkvFile?: {
    url: string;
    name: string;
    qualityLabel: string;
    fileSizeBytes: number;
    durationSeconds: number;
    audioTracks: string[];
  };
  subtitleTracks: ExtractedSubtitleTrack[];
}

let cachedFfmpegSupport: boolean | null = null;

export function hasFfmpegBinaries(): boolean {
  if (cachedFfmpegSupport !== null) return cachedFfmpegSupport;
  try {
    execFileSync('ffprobe', ['-version'], { stdio: 'ignore', timeout: 1500 });
    execFileSync('ffmpeg', ['-version'], { stdio: 'ignore', timeout: 1500 });
    cachedFfmpegSupport = true;
  } catch {
    cachedFfmpegSupport = false;
  }
  return cachedFfmpegSupport;
}

export function isAllowedRemoteMediaHost(urlStr: string): boolean {
  try {
    const parsed = new URL(urlStr);
    if (parsed.protocol !== 'https:') return false;
    const host = parsed.hostname.toLowerCase();
    return (
      host === 'archive.org' ||
      host.endsWith('.archive.org') ||
      host === 'commons.wikimedia.org' ||
      host === 'upload.wikimedia.org' ||
      host === 'cinemata.org' ||
      host.endsWith('.cinemata.org')
    );
  } catch {
    return false;
  }
}

export function extractArchiveIdentifierFromUrl(urlStr: string): string | null {
  try {
    const parsed = new URL(urlStr);
    const host = parsed.hostname.toLowerCase();
    if (host !== 'archive.org' && !host.endsWith('.archive.org')) return null;
    const match = /^\/(?:download|\d+\/items)\/([^/]+)\//i.exec(parsed.pathname);
    return match ? decodeURIComponent(match[1]) : null;
  } catch {
    return null;
  }
}

const archiveFilesCache = new Map<string, { expiresAt: number; data: ArchiveDiscoveredFiles }>();

export async function fetchArchiveFilesMetadata(
  identifier: string,
  fallbackLang = 'en',
  videoFileName?: string,
): Promise<ArchiveDiscoveredFiles> {
  const cacheKey = `${identifier}:${fallbackLang}:${videoFileName || ''}`;
  const cached = archiveFilesCache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) {
    return cached.data;
  }

  try {
    const res = await fetch(`https://archive.org/metadata/${encodeURIComponent(identifier)}/files`, {
      headers: { 'User-Agent': 'CINEMA/1.0' },
      signal: AbortSignal.timeout(2500),
    });
    if (!res.ok) {
      return { subtitleTracks: [] };
    }
    const json = (await res.json()) as {
      result?: Array<{ name: string; format?: string; size?: string | number; length?: string | number; height?: string | number }>;
    };
    const files = Array.isArray(json.result) ? json.result : [];

    const mkvCandidates = files
      .filter((f) => typeof f.name === 'string' && f.name.toLowerCase().endsWith('.mkv'))
      .sort((a, b) => Number(b.size || 0) - Number(a.size || 0));

    const bestMkv = mkvCandidates[0];
    const mkvFile = bestMkv
      ? {
          url: `https://archive.org/download/${encodeURIComponent(identifier)}/${bestMkv.name
            .split('/')
            .map(encodeURIComponent)
            .join('/')}`,
          name: bestMkv.name,
          qualityLabel: Number(bestMkv.height || 0) >= 1080 || /1080/i.test(bestMkv.name) ? '1080p' : '720p',
          fileSizeBytes: Math.max(0, Number(bestMkv.size || 0) || 0),
          durationSeconds: Math.max(0, Math.round(Number(bestMkv.length || 0) || 0)),
          audioTracks: parseAudioLanguagesFromText([fallbackLang, identifier, bestMkv.name], fallbackLang),
        }
      : undefined;

    const subtitleTracks = extractArchiveSubtitleTracks(files, identifier, fallbackLang, videoFileName);
    const data: ArchiveDiscoveredFiles = { mkvFile, subtitleTracks };
    archiveFilesCache.set(cacheKey, { expiresAt: Date.now() + CACHE_TTL_MS, data });
    return data;
  } catch {
    return { subtitleTracks: [] };
  }
}

const probeCache = new Map<string, { expiresAt: number; data: RemoteStreamProbeResult }>();

export async function probeRemoteStreams(url: string, fallbackLang = 'en'): Promise<RemoteStreamProbeResult | null> {
  if (!hasFfmpegBinaries() || !isAllowedRemoteMediaHost(url)) return null;
  const cached = probeCache.get(url);
  if (cached && cached.expiresAt > Date.now()) {
    return cached.data;
  }

  try {
    const { stdout } = await execFileAsync(
      'ffprobe',
      ['-v', 'quiet', '-print_format', 'json', '-show_streams', url],
      { timeout: 5500, maxBuffer: 2_000_000 },
    );
    const parsed = JSON.parse(stdout) as {
      streams?: Array<{
        index?: number;
        codec_type?: string;
        codec_name?: string;
        channels?: number;
        tags?: Record<string, string>;
      }>;
    };
    const rawStreams = Array.isArray(parsed.streams) ? parsed.streams : [];
    const audioRaw = rawStreams.filter((s) => s.codec_type === 'audio' && typeof s.index === 'number');
    const subRaw = rawStreams.filter((s) => s.codec_type === 'subtitle' && typeof s.index === 'number');

    const seenAudioLangCount = new Map<string, number>();
    const audioStreams: ProbedAudioStream[] = audioRaw.map((s, idx) => {
      const tagLang = s.tags?.language || '';
      const tagTitle = s.tags?.title || '';
      const explicitLangs = parseAudioLanguagesFromText([tagLang, tagTitle], '');
      const resolvedCode =
        explicitLangs[0] ||
        (audioRaw.length === 1 || idx === 0 ? normalizeLanguageCode(fallbackLang, 'en') : 'en');
      const count = (seenAudioLangCount.get(resolvedCode) || 0) + 1;
      seenAudioLangCount.set(resolvedCode, count);

      const baseLabel = getLanguageLabel(resolvedCode);
      const cleanTitle = tagTitle.trim();
      const extraHint =
        cleanTitle && cleanTitle.toLowerCase() !== baseLabel.toLowerCase() && cleanTitle.length <= 24
          ? ` (${cleanTitle})`
          : count > 1
            ? ` #${count}`
            : '';

      return {
        index: Number(s.index),
        languageCode: resolvedCode,
        label: `${baseLabel}${extraHint}`,
        codec: s.codec_name || 'aac',
        channels: Number(s.channels || 2),
      };
    });

    const subtitleStreams: ProbedSubtitleStream[] = [];
    const seenSubIndices = new Set<number>();
    for (const s of subRaw) {
      const codec = (s.codec_name || '').toLowerCase();
      if (!TEXT_SUBTITLE_CODECS.has(codec)) continue;
      const idx = Number(s.index);
      if (seenSubIndices.has(idx)) continue;
      seenSubIndices.add(idx);
      const tagLang = s.tags?.language || '';
      const tagTitle = s.tags?.title || '';
      const explicitLangs = parseAudioLanguagesFromText([tagLang, tagTitle], '');
      const code = explicitLangs[0] || normalizeLanguageCode(tagLang, 'en');
      subtitleStreams.push({
        index: idx,
        languageCode: code,
        label: getLanguageLabel(code),
        codec,
      });
    }

    const data: RemoteStreamProbeResult = { audioStreams, subtitleStreams };
    probeCache.set(url, { expiresAt: Date.now() + CACHE_TTL_MS, data });
    return data;
  } catch {
    return null;
  }
}

const vttExtractCache = new Map<string, { expiresAt: number; vtt: string }>();

export async function extractSubtitleTrackAsVtt(url: string, streamIndex: number): Promise<string | null> {
  if (!hasFfmpegBinaries() || !isAllowedRemoteMediaHost(url)) return null;
  if (!Number.isInteger(streamIndex) || streamIndex < 0 || streamIndex > 64) return null;

  const cacheKey = `${url}::${streamIndex}`;
  const cached = vttExtractCache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) {
    return cached.vtt;
  }

  try {
    const { stdout } = await execFileAsync(
      'ffmpeg',
      ['-v', 'error', '-i', url, '-map', `0:${streamIndex}`, '-f', 'webvtt', 'pipe:1'],
      { timeout: 10000, maxBuffer: 4_000_000 },
    );
    const vtt = stdout && /^WEBVTT/i.test(stdout.trim()) ? stdout : `WEBVTT\n\n${stdout || ''}`;
    vttExtractCache.set(cacheKey, { expiresAt: Date.now() + CACHE_TTL_MS, vtt });
    return vtt;
  } catch {
    return null;
  }
}

export function spawnRemuxStream(url: string, audioStreamIndex: number, startSeconds = 0): ChildProcess | null {
  if (!hasFfmpegBinaries() || !isAllowedRemoteMediaHost(url)) return null;
  if (!Number.isInteger(audioStreamIndex) || audioStreamIndex < 0 || audioStreamIndex > 64) return null;
  const clampedStart = Number.isFinite(startSeconds) ? Math.max(0, Math.min(43200, Math.floor(startSeconds))) : 0;

  const args = [
    '-hide_banner',
    '-loglevel',
    'error',
    '-reconnect',
    '1',
    '-reconnect_streamed',
    '1',
    '-reconnect_delay_max',
    '2',
    ...(clampedStart > 0 ? ['-ss', String(clampedStart)] : []),
    '-i',
    url,
    '-map',
    '0:v:0',
    '-map',
    `0:${audioStreamIndex}`,
    '-c:v',
    'copy',
    '-c:a',
    'aac',
    '-b:a',
    '192k',
    '-ac',
    '2',
    '-movflags',
    'frag_keyframe+empty_moov+default_base_moof',
    '-f',
    'mp4',
    'pipe:1',
  ];

  return spawn('ffmpeg', args, { stdio: ['ignore', 'pipe', 'pipe'], shell: false });
}
