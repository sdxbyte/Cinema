import React, { useState } from 'react';
import { LogOut, Server, SlidersHorizontal } from 'lucide-react';
import type {
  MovieItem,
  SeriesItem,
  UserPreferences,
  UserProfile,
  WatchProgressRecord,
} from '../../packages/shared/src/types.ts';
import { cinemaApi, getApiBaseUrl, isNativeApp, setApiBaseUrl, setAuthToken } from '../lib/api.ts';

interface ProfileViewProps {
  profile: UserProfile;
  preferences: UserPreferences;
  movies: MovieItem[];
  series: SeriesItem[];
  recentlyWatched: WatchProgressRecord[];
  watchlist: Array<{ contentType: 'movie' | 'series'; contentId: string }>;
  onUpdatePreferences: (prefs: UserPreferences) => void;
  onSelectMovie: (movie: MovieItem) => void;
  onSelectSeries: (series: SeriesItem) => void;
  onLogout: () => void;
}

export const ProfileView: React.FC<ProfileViewProps> = ({
  profile,
  preferences,
  movies,
  series,
  recentlyWatched,
  watchlist,
  onUpdatePreferences,
  onSelectMovie,
  onSelectSeries,
  onLogout,
}) => {
  const [newPassword, setNewPassword] = useState('');
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [savingPrefs, setSavingPrefs] = useState(false);
  const nativeApp = isNativeApp();
  const [serverUrl, setServerUrl] = useState(() => getApiBaseUrl());

  const handlePrefChange = async (patch: Partial<Omit<UserPreferences, 'userId'>>) => {
    setSavingPrefs(true);
    setStatusMessage(null);
    try {
      const res = await cinemaApi.updatePreferences(patch);
      onUpdatePreferences(res.preferences);
      setStatusMessage('Preferences saved.');
    } catch (err) {
      setStatusMessage(err instanceof Error ? err.message : 'Unable to save preferences.');
    } finally {
      setSavingPrefs(false);
    }
  };

  const handlePasswordReset = async (e: React.FormEvent) => {
    e.preventDefault();
    setStatusMessage(null);
    try {
      const res = await cinemaApi.resetPassword(newPassword);
      setAuthToken(res.token);
      setNewPassword('');
      setStatusMessage('Password updated and previous sessions invalidated.');
    } catch (err) {
      setStatusMessage(err instanceof Error ? err.message : 'Unable to update password.');
    }
  };

  const handleRevokeAll = async () => {
    await cinemaApi.revokeAllSessions();
    onLogout();
  };

  return (
    <section className="space-y-8">
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 border-b border-white/[0.08] pb-6">
        <div>
          <h1 className="font-display text-2xl sm:text-3xl font-bold tracking-tight text-white">{profile.displayName}</h1>
          <p className="mt-1 text-sm text-zinc-400">
            {profile.email} · Synced Account
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2.5">
          <button
            type="button"
            onClick={handleRevokeAll}
            className="inline-flex items-center gap-2 rounded-lg border border-white/15 bg-white/5 px-4 py-2 text-xs font-medium text-zinc-200 hover:bg-white/10 whitespace-nowrap"
          >
            <LogOut className="h-4 w-4" />
            Sign Out All Devices
          </button>
          <button
            type="button"
            onClick={onLogout}
            className="rounded-lg border border-white/15 bg-white/5 px-4 py-2 text-xs font-medium text-zinc-300 hover:text-white whitespace-nowrap"
          >
            Sign Out
          </button>
        </div>
      </div>

      {statusMessage && (
        <div role="status" className="rounded-lg border border-white/15 bg-[#111319] px-4 py-2.5 text-xs text-zinc-200">
          {statusMessage}
        </div>
      )}

      {nativeApp && (
        <div className="rounded-xl border border-white/[0.08] bg-[#111319] p-6 space-y-3">
          <div className="flex items-center gap-2 text-white">
            <Server className="h-4 w-4 text-rose-500" aria-hidden="true" />
            <h2 className="font-display text-lg font-semibold">Vercel Sync Server (Optional)</h2>
          </div>
          <p className="text-xs text-zinc-400">
            Point the Android app to your Vercel CINEMA URL for cross-device watch sync, or leave empty to stream directly on-device.
          </p>
          <input
            type="url"
            value={serverUrl}
            onChange={(e) => {
              setServerUrl(e.target.value);
              setApiBaseUrl(e.target.value);
            }}
            placeholder="https://your-cinema-app.vercel.app"
            className="w-full rounded-lg border border-white/10 bg-[#08090c] px-3.5 py-2 text-xs text-white placeholder:text-zinc-600 font-mono focus:border-rose-500 focus:outline-none"
          />
        </div>
      )}

      <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
        {/* Playback & Subtitle Preferences */}
        <div className="rounded-xl border border-white/[0.08] bg-[#111319] p-6 space-y-4">
          <div className="flex items-center gap-2 text-white">
            <SlidersHorizontal className="h-4 w-4 text-rose-500" aria-hidden="true" />
            <h2 className="font-display text-lg font-semibold">Playback & Subtitle Preferences</h2>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <label className="block space-y-1.5 text-xs text-zinc-400">
              <span>Preferred Quality</span>
              <select
                disabled={savingPrefs}
                value={preferences.preferredQuality}
                onChange={(e) => handlePrefChange({ preferredQuality: e.target.value })}
                className="w-full rounded-lg border border-white/10 bg-[#08090c] px-3 py-2 text-sm text-white"
              >
                <option value="auto">Auto (Adaptive)</option>
                <option value="1080p">1080p HD</option>
                <option value="720p">720p</option>
                <option value="480p">480p Data Saver</option>
              </select>
            </label>

            <label className="block space-y-1.5 text-xs text-zinc-400">
              <span>Default Subtitles</span>
              <select
                disabled={savingPrefs}
                value={preferences.subtitleLanguage}
                onChange={(e) => handlePrefChange({ subtitleLanguage: e.target.value })}
                className="w-full rounded-lg border border-white/10 bg-[#08090c] px-3 py-2 text-sm text-white"
              >
                <option value="off">Off</option>
                <option value="en">English</option>
                <option value="es">Español</option>
              </select>
            </label>

            <label className="block space-y-1.5 text-xs text-zinc-400">
              <span>Subtitle Size</span>
              <select
                disabled={savingPrefs}
                value={preferences.subtitleSize}
                onChange={(e) => handlePrefChange({ subtitleSize: e.target.value as UserPreferences['subtitleSize'] })}
                className="w-full rounded-lg border border-white/10 bg-[#08090c] px-3 py-2 text-sm text-white"
              >
                <option value="small">Small</option>
                <option value="medium">Medium</option>
                <option value="large">Large</option>
              </select>
            </label>

            <label className="flex items-center gap-3 pt-5 text-sm text-zinc-200 cursor-pointer">
              <input
                type="checkbox"
                checked={preferences.autoplayNext}
                onChange={(e) => handlePrefChange({ autoplayNext: e.target.checked })}
                className="h-4 w-4 accent-rose-500"
              />
              <span>Auto-play next episode</span>
            </label>
          </div>
        </div>

        {/* Account Security */}
        <form onSubmit={handlePasswordReset} className="rounded-xl border border-white/[0.08] bg-[#111319] p-6 space-y-4">
          <h2 className="font-display text-lg font-semibold text-white">Account Security</h2>
          <p className="text-xs text-zinc-400">
            Update your password below. Changing your password invalidates active tokens across other devices.
          </p>
          <div className="flex flex-col sm:flex-row gap-3">
            <input
              type="password"
              required
              minLength={8}
              value={newPassword}
              onChange={(e) => setNewPassword(e.target.value)}
              placeholder="New password (min 8 chars)"
              className="flex-1 rounded-lg border border-white/10 bg-[#08090c] px-3.5 py-2 text-sm text-white placeholder:text-zinc-600 focus:border-rose-500 focus:outline-none"
            />
            <button
              type="submit"
              className="rounded-lg bg-white/10 px-4 py-2 text-xs font-semibold text-white hover:bg-white/20 whitespace-nowrap"
            >
              Update Password
            </button>
          </div>
        </form>
      </div>

      {/* Watchlist */}
      <div className="space-y-3">
        <h2 className="font-display text-lg font-semibold text-white">My Watchlist</h2>
        {watchlist.length === 0 ? (
          <p className="text-sm text-zinc-500">Your watchlist is empty. Bookmark titles from their details page.</p>
        ) : (
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3">
            {watchlist.map((w) => {
              const mov = w.contentType === 'movie' ? movies.find((m) => m.id === w.contentId) : null;
              const ser = w.contentType === 'series' ? series.find((s) => s.id === w.contentId) : null;
              const item = mov || ser;
              if (!item) return null;
              return (
                <button
                  key={`${w.contentType}:${w.contentId}`}
                  type="button"
                  onClick={() => (mov ? onSelectMovie(mov) : ser ? onSelectSeries(ser) : undefined)}
                  className="flex items-center gap-3 rounded-xl border border-white/[0.08] bg-[#111319] p-3 text-left hover:bg-white/[0.06] transition-colors"
                >
                  {item.posterUrl && (
                    <img
                      src={item.posterUrl}
                      alt={item.title}
                      referrerPolicy="no-referrer"
                      className="h-14 w-10 rounded object-cover shrink-0"
                    />
                  )}
                  <div className="min-w-0">
                    <p className="text-sm font-medium text-white truncate">{item.title}</p>
                    <p className="text-xs text-zinc-400 capitalize">{w.contentType}</p>
                  </div>
                </button>
              );
            })}
          </div>
        )}
      </div>

      {/* Watch History */}
      <div className="space-y-3">
        <h2 className="font-display text-lg font-semibold text-white">Watch History</h2>
        {recentlyWatched.length === 0 ? (
          <p className="text-sm text-zinc-500">No playback activity recorded yet.</p>
        ) : (
          <div className="divide-y divide-white/[0.06] rounded-xl border border-white/[0.08] bg-[#111319]">
            {recentlyWatched.map((p) => {
              const mov = p.contentType === 'movie' ? movies.find((m) => m.id === p.contentId) : null;
              const ep =
                p.contentType === 'episode'
                  ? series.flatMap((s) => s.seasons.flatMap((sea) => sea.episodes)).find((e) => e.id === p.contentId)
                  : null;
              const label = mov?.title || (ep ? `${ep.title} (S${ep.seasonNumber}E${ep.episodeNumber})` : p.contentId);
              const pct = p.durationSeconds > 0 ? Math.round((p.positionSeconds / p.durationSeconds) * 100) : 0;

              return (
                <div key={p.id} className="flex items-center justify-between gap-4 px-4 py-3 text-sm">
                  <span className="text-zinc-200 truncate">{label}</span>
                  <span className="font-mono text-xs text-zinc-400 tabular-nums shrink-0">
                    {p.completed ? 'Completed' : `${pct}%`} · {new Date(p.lastPlaybackAt).toLocaleDateString()}
                  </span>
                </div>
              );
            })}
          </div>
        )}
      </div>
    </section>
  );
};
