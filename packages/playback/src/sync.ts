import type { WatchProgressRecord } from '../../shared/src/types.ts';

export interface IncomingProgressEvent {
  userId: string;
  contentType: 'movie' | 'episode';
  contentId: string;
  positionSeconds: number;
  durationSeconds: number;
  completed?: boolean;
  lastPlaybackAt: string;
}

export interface ConflictResolutionResult {
  accepted: boolean;
  reason: 'newer_event' | 'initial_record' | 'stale_rejected';
  record: {
    positionSeconds: number;
    durationSeconds: number;
    completed: boolean;
    lastPlaybackAt: string;
  };
}

export function computeCompletionStatus(positionSeconds: number, durationSeconds: number, explicitCompleted?: boolean): boolean {
  if (explicitCompleted) return true;
  if (durationSeconds <= 0) return false;
  return positionSeconds / durationSeconds >= 0.92;
}

export function resolveProgressConflict(
  incoming: IncomingProgressEvent,
  existing: Pick<WatchProgressRecord, 'positionSeconds' | 'durationSeconds' | 'completed' | 'lastPlaybackAt'> | null,
): ConflictResolutionResult {
  const safeDuration = Math.max(0, Number.isFinite(incoming.durationSeconds) ? incoming.durationSeconds : 0);
  const safePosition = Math.max(
    0,
    safeDuration > 0 ? Math.min(incoming.positionSeconds, safeDuration) : incoming.positionSeconds,
  );
  const incomingTime = Date.parse(incoming.lastPlaybackAt);
  const normalizedIncomingIso = Number.isFinite(incomingTime)
    ? new Date(incomingTime).toISOString()
    : new Date().toISOString();

  const completed = computeCompletionStatus(safePosition, safeDuration, incoming.completed);

  if (!existing) {
    return {
      accepted: true,
      reason: 'initial_record',
      record: {
        positionSeconds: safePosition,
        durationSeconds: safeDuration,
        completed,
        lastPlaybackAt: normalizedIncomingIso,
      },
    };
  }

  const existingTime = Date.parse(existing.lastPlaybackAt);
  if (Number.isFinite(existingTime) && Date.parse(normalizedIncomingIso) < existingTime) {
    return {
      accepted: false,
      reason: 'stale_rejected',
      record: {
        positionSeconds: existing.positionSeconds,
        durationSeconds: existing.durationSeconds,
        completed: existing.completed,
        lastPlaybackAt: existing.lastPlaybackAt,
      },
    };
  }

  return {
    accepted: true,
    reason: 'newer_event',
    record: {
      positionSeconds: safePosition,
      durationSeconds: safeDuration,
      completed,
      lastPlaybackAt: normalizedIncomingIso,
    },
  };
}

export function calculateProgressMetrics(positionSeconds: number, durationSeconds: number): {
  percent: number;
  remainingSeconds: number;
} {
  if (durationSeconds <= 0) {
    return { percent: 0, remainingSeconds: 0 };
  }
  const clampedPos = Math.max(0, Math.min(positionSeconds, durationSeconds));
  const percent = Math.round((clampedPos / durationSeconds) * 100);
  const remainingSeconds = Math.max(0, Math.round(durationSeconds - clampedPos));
  return { percent, remainingSeconds };
}
