import { execFile } from 'node:child_process';
import path from 'node:path';
import { promisify } from 'node:util';
import type { MediaFormat } from '../../../packages/shared/src/types.ts';
import { isSafeHttpUrl, scraplingFetch } from './scrapling-engine.ts';

const execFileAsync = promisify(execFile);

const EXA_MCP_ENDPOINT = 'https://mcp.exa.ai/mcp';
const JINA_READER_BASE = 'https://r.jina.ai/';

export interface AgentReachSearchItem {
  title: string;
  url: string;
  publishedAt: string | null;
  text: string;
}

export interface AgentReachDiscoveredSource {
  archiveIds: string[];
  directMediaUrls: Array<{ url: string; format: MediaFormat }>;
}

/**
 * Ported from Panniantong/Agent-Reach (`agent_reach/channels/web.py` + `public_web.py`):
 * Detects Cloudflare / CAPTCHA / interstitial verification shells so challenge pages
 * are never treated as valid media listings or descriptions.
 */
export function isAntibotChallengePage(body: string): boolean {
  const sample = body.slice(0, 4096).toLowerCase();
  const jinaCaptchaWarning = sample.includes('warning:') && sample.includes('requiring captcha');
  const challengeStructure =
    sample.includes('title: just a moment...') ||
    sample.includes('## performing security verification') ||
    sample.includes('title: attention required! | cloudflare') ||
    sample.includes('prove your humanity');
  const cloudflareBlock =
    sample.includes('title: attention required! | cloudflare') &&
    (sample.includes('ray id') || sample.includes('/cdn-cgi/challenge-platform/'));
  return (jinaCaptchaWarning && challengeStructure) || cloudflareBlock;
}

/**
 * Ported from Panniantong/Agent-Reach (`agent_reach/channels/youtube.py` `vtt_to_text`):
 * Strips WebVTT headers, cue timings, HTML tags, and repeated lines cleanly.
 */
export function cleanVttToText(vtt: string): string {
  const out: string[] = [];
  let inCue = false;
  let blockStart = true;
  let metadata = false;

  for (const rawLine of vtt.split(/\r?\n/)) {
    const s = rawLine.trim();
    if (!s) {
      inCue = false;
      blockStart = true;
      metadata = false;
      continue;
    }
    if (blockStart) {
      blockStart = false;
      metadata =
        s === 'WEBVTT' ||
        s === 'NOTE' ||
        s === 'STYLE' ||
        s === 'REGION' ||
        s.startsWith('NOTE ') ||
        s.startsWith('NOTE\t');
    }
    if (metadata) continue;
    if (/^(?:\d{2,}:)?\d{2}:\d{2}\.\d{3}[ \t]+-->[ \t]+(?:\d{2,}:)?\d{2}:\d{2}\.\d{3}/.test(s)) {
      inCue = true;
      continue;
    }
    if (!inCue) continue;
    const cleaned = s
      .replace(/<[^>]+>/g, '')
      .replace(/&amp;/g, '&')
      .replace(/&quot;/g, '"')
      .replace(/&#39;/g, "'")
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .trim();
    if (cleaned && out[out.length - 1] !== cleaned) {
      out.push(cleaned);
    }
  }

  return out.join('\n');
}

/**
 * Parses Exa MCP plain-text / Markdown blocks (`Title:`, `URL:`, `Published:`, `Text:`/`Highlights:`)
 * into structured Agent-Reach items.
 */
export function parseExaSearchText(rawText: string): AgentReachSearchItem[] {
  const items: AgentReachSearchItem[] = [];
  let title = '';
  let url = '';
  let publishedAt: string | null = null;
  let bodyLines: string[] = [];

  const flush = () => {
    const text = bodyLines.join('\n').trim();
    if (url && isSafeHttpUrl(url)) {
      items.push({
        title: title || url,
        url,
        publishedAt,
        text,
      });
    }
    title = '';
    url = '';
    publishedAt = null;
    bodyLines = [];
  };

  for (const line of rawText.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed === '---' && (url || title)) {
      flush();
      continue;
    }
    const header = /^(Title|URL|Published|Author):\s*(.*)$/i.exec(trimmed);
    if (header) {
      const key = header[1].toLowerCase();
      const val = header[2].trim();
      if (key === 'title' && url) {
        flush();
      }
      if (key === 'title') title = val;
      else if (key === 'url') url = val;
      else if (key === 'published') publishedAt = val && val !== 'N/A' ? val : null;
      continue;
    }
    bodyLines.push(line);
  }
  if (url || title) flush();
  return items;
}

/**
 * Queries Panniantong/Agent-Reach's keyless Exa MCP endpoint (`web_search_exa`)
 * to semantically discover public-domain movies, series, and video pages.
 */
export async function agentReachExaSearch(query: string, limit = 8): Promise<AgentReachSearchItem[]> {
  try {
    const resp = await fetch(EXA_MCP_ENDPOINT, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        'User-Agent': 'Mozilla/5.0 (compatible; CINEMA-AgentReach/1.0)',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: {
          name: 'web_search_exa',
          arguments: {
            query,
            numResults: Math.max(2, Math.min(16, limit)),
          },
        },
      }),
      signal: AbortSignal.timeout(7000),
    });

    if (!resp.ok) return [];
    const rawBody = await resp.text();
    if (!rawBody.trim() || isAntibotChallengePage(rawBody)) return [];

    let combinedText = '';
    if (rawBody.includes('data:')) {
      for (const line of rawBody.split(/\r?\n/)) {
        if (!line.startsWith('data:')) continue;
        const jsonPart = line.slice(5).trim();
        if (!jsonPart || jsonPart === '[DONE]') continue;
        try {
          const parsed = JSON.parse(jsonPart) as {
            result?: { content?: Array<{ type?: string; text?: string }> };
          };
          for (const chunk of parsed.result?.content || []) {
            if (chunk.text) combinedText += `${chunk.text}\n`;
          }
        } catch {
          // Ignore non-JSON SSE chunks
        }
      }
    } else {
      try {
        const parsed = JSON.parse(rawBody) as {
          result?: { content?: Array<{ type?: string; text?: string }> };
        };
        for (const chunk of parsed.result?.content || []) {
          if (chunk.text) combinedText += `${chunk.text}\n`;
        }
      } catch {
        combinedText = rawBody;
      }
    }

    if (!combinedText.trim()) return [];
    return parseExaSearchText(combinedText).slice(0, limit);
  } catch {
    return [];
  }
}

/**
 * Fetches clean Markdown/text for any public cinema archive page using Agent-Reach's Jina Reader route.
 */
export async function agentReachJinaRead(targetUrl: string): Promise<string | null> {
  if (!isSafeHttpUrl(targetUrl)) return null;
  try {
    const resp = await scraplingFetch(`${JINA_READER_BASE}${targetUrl}`, {
      accept: 'text/plain, text/markdown',
      timeoutMs: 7500,
      retries: 1,
    });
    if (!resp.ok) return null;
    const text = await resp.text();
    if (!text.trim() || isAntibotChallengePage(text)) return null;
    return text.slice(0, 500_000);
  } catch {
    return null;
  }
}

/**
 * Extracts verified Archive.org `/details/<id>` identifiers and direct video URLs
 * from Agent-Reach Exa or Jina Reader Markdown/text payloads.
 */
export function discoverArchiveIdsFromText(text: string): AgentReachDiscoveredSource {
  const archiveIds = new Set<string>();
  const directMediaUrls: Array<{ url: string; format: MediaFormat }> = [];
  const seenDirect = new Set<string>();

  const archiveRx = /https?:\/\/(?:www\.)?archive\.org\/(?:details|embed)\/([a-zA-Z0-9._-]{3,120})/gi;
  let match: RegExpExecArray | null;
  while ((match = archiveRx.exec(text)) !== null) {
    const id = match[1].replace(/[.,;)\]]+$/, '');
    if (id && !['movies', 'texts', 'audio', 'software', 'image', 'web'].includes(id.toLowerCase())) {
      archiveIds.add(id);
    }
  }

  const directRx = /https?:\/\/[^\s"'<>()]+?\.(?:mp4|webm|m3u8)(?:\?[^\s"'<>()]*)?/gi;
  while ((match = directRx.exec(text)) !== null) {
    const candidate = match[0].replace(/[.,;)\]]+$/, '');
    if (!isSafeHttpUrl(candidate) || seenDirect.has(candidate)) continue;
    seenDirect.add(candidate);
    const lower = candidate.toLowerCase();
    const format: MediaFormat = lower.includes('.m3u8') ? 'hls' : lower.includes('.webm') ? 'webm' : 'mp4';
    directMediaUrls.push({ url: candidate, format });
  }

  return {
    archiveIds: Array.from(archiveIds),
    directMediaUrls,
  };
}

/**
 * Optional Python bridge to Panniantong/Agent-Reach (`agent_reach` / `yt-dlp`) on self-hosted Linux/Docker hosts.
 */
export async function runPythonAgentReachBridge(
  query?: string,
  page = 1,
): Promise<Array<{ externalRef: string; title: string; overview: string; posterUrl: string | null; streamUrl: string; format: MediaFormat; fileSizeBytes: number }>> {
  try {
    const scriptPath = path.resolve(process.cwd(), 'services/metadata/agent_reach_bridge.py');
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
