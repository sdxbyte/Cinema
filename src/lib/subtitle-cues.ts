import { srtToVtt } from '../../services/metadata/src/language-utils.ts';

export interface SubtitleCue {
  start: number;
  end: number;
  text: string;
}

function parseTimestamp(raw: string): number | null {
  const cleaned = raw.trim().replace(',', '.');
  const parts = cleaned.split(':');
  if (parts.length === 3) {
    const h = Number.parseFloat(parts[0]);
    const m = Number.parseFloat(parts[1]);
    const s = Number.parseFloat(parts[2]);
    if (Number.isFinite(h) && Number.isFinite(m) && Number.isFinite(s)) {
      return h * 3600 + m * 60 + s;
    }
  } else if (parts.length === 2) {
    const m = Number.parseFloat(parts[0]);
    const s = Number.parseFloat(parts[1]);
    if (Number.isFinite(m) && Number.isFinite(s)) {
      return m * 60 + s;
    }
  }
  return null;
}

function stripCueMarkup(raw: string): string {
  return raw
    .replace(/<[^>]+>/g, '')
    .replace(/\{\\[^}]+\}/g, '')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .trim();
}

export function parseVttCues(rawSubtitleText: string): SubtitleCue[] {
  if (!rawSubtitleText || !rawSubtitleText.trim()) return [];
  const normalized = /^WEBVTT/i.test(rawSubtitleText.trim())
    ? rawSubtitleText.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n')
    : srtToVtt(rawSubtitleText);

  const blocks = normalized.split(/\n{2,}/);
  const cues: SubtitleCue[] = [];

  for (const block of blocks) {
    const lines = block
      .split('\n')
      .map((l) => l.trimEnd())
      .filter(Boolean);
    if (lines.length === 0) continue;

    const timingIdx = lines.findIndex((line) => line.includes('-->'));
    if (timingIdx === -1) continue;

    const timingLine = lines[timingIdx];
    const [leftRaw, rightRaw] = timingLine.split('-->');
    if (!leftRaw || !rightRaw) continue;

    const start = parseTimestamp(leftRaw);
    // Right side may carry WebVTT cue settings like "00:01:05.000 align:center line:85%"
    const endToken = rightRaw.trim().split(/\s+/)[0] || '';
    const end = parseTimestamp(endToken);

    if (start === null || end === null || end <= start) continue;

    const text = stripCueMarkup(lines.slice(timingIdx + 1).join('\n'));
    if (!text) continue;

    cues.push({ start, end, text });
  }

  cues.sort((a, b) => a.start - b.start);
  return cues;
}

export function findActiveCues(
  cues: SubtitleCue[],
  currentTime: number,
  offsetSeconds = 0,
): string[] {
  if (cues.length === 0) return [];
  const adjustedTime = currentTime - offsetSeconds;
  const active: string[] = [];
  for (let i = 0; i < cues.length; i += 1) {
    const cue = cues[i];
    if (cue.start <= adjustedTime && cue.end >= adjustedTime) {
      active.push(cue.text);
    } else if (cue.start > adjustedTime) {
      break;
    }
  }
  return active;
}
