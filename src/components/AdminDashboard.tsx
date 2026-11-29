import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  Activity,
  ArrowLeft,
  Copy,
  Edit3,
  Film,
  Layers,
  Link2,
  Plus,
  RefreshCw,
  ShieldAlert,
  Trash2,
  Tv,
  Users,
} from 'lucide-react';
import type { LicenseType, MediaFormat, MediaSource, SubtitleTrack } from '../../packages/shared/src/types.ts';
import { cinemaApi, type AdminOverviewPayload } from '../lib/api.ts';

interface AdminDashboardProps {
  onBack: () => void;
  onCatalogChanged: () => void;
}

type ContentFormMode = 'movie' | 'series' | 'episode' | 'sources';

function formatBytes(bytes: number): string {
  if (!bytes) return '0 B';
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

function adapterIdForLicense(licenseType: LicenseType): string {
  if (licenseType === 'metadata_only') return 'adapter-metadata';
  if (licenseType === 'public_domain') return 'adapter-pd';
  if (licenseType === 'licensed') return 'adapter-licensed';
  return 'adapter-personal';
}

export const AdminDashboard: React.FC<AdminDashboardProps> = ({ onBack, onCatalogChanged }) => {
  const [data, setData] = useState<AdminOverviewPayload | null>(null);
  const [tab, setTab] = useState<'content' | 'users' | 'sources'>('content');
  const [contentMode, setContentMode] = useState<ContentFormMode>('movie');
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  // Invite form state
  const [inviteLabel, setInviteLabel] = useState('');
  const [inviteRole, setInviteRole] = useState<'member' | 'admin'>('member');
  const [inviteUses, setInviteUses] = useState(1);
  const [inviteHours, setInviteHours] = useState(72);
  const [generatedToken, setGeneratedToken] = useState<string | null>(null);

  // Movie create / edit state
  const [editingMovieId, setEditingMovieId] = useState<string | null>(null);
  const [title, setTitle] = useState('');
  const [overview, setOverview] = useState('');
  const [year, setYear] = useState('2025');
  const [runtime, setRuntime] = useState('90');
  const [isFeatured, setIsFeatured] = useState(false);
  const [isPublished, setIsPublished] = useState(true);
  const [licenseType, setLicenseType] = useState<LicenseType>('personal_owned');
  const [format, setFormat] = useState<MediaFormat>('mp4');
  const [mediaUrl, setMediaUrl] = useState('');
  const [posterUrl, setPosterUrl] = useState('');
  const [sourceExpiresAt, setSourceExpiresAt] = useState('');
  const [tmdbQuery, setTmdbQuery] = useState('');
  const [tmdbResults, setTmdbResults] = useState<Array<Record<string, unknown>>>([]);
  const [freeResults, setFreeResults] = useState<Array<Record<string, unknown>>>([]);

  // Series create state
  const [seriesTitle, setSeriesTitle] = useState('');
  const [seriesOverview, setSeriesOverview] = useState('');
  const [seriesYear, setSeriesYear] = useState('2025');
  const [seriesPosterUrl, setSeriesPosterUrl] = useState('');

  // Season & Episode state
  const [selectedSeriesId, setSelectedSeriesId] = useState('');
  const [seasonNumber, setSeasonNumber] = useState('1');
  const [seasonTitle, setSeasonTitle] = useState('Season 1');
  const [selectedSeasonId, setSelectedSeasonId] = useState('');
  const [episodeNumber, setEpisodeNumber] = useState('1');
  const [episodeTitle, setEpisodeTitle] = useState('');
  const [episodeOverview, setEpisodeOverview] = useState('');
  const [episodeRuntime, setEpisodeRuntime] = useState('45');
  const [episodeLicense, setEpisodeLicense] = useState<LicenseType>('personal_owned');
  const [episodeFormat, setEpisodeFormat] = useState<MediaFormat>('mp4');
  const [episodeUrl, setEpisodeUrl] = useState('');

  // Sources & Subtitles state
  const [targetType, setTargetType] = useState<'movie' | 'episode'>('movie');
  const [targetContentId, setTargetContentId] = useState('');
  const [inspectedSources, setInspectedSources] = useState<MediaSource[]>([]);
  const [inspectedSubtitles, setInspectedSubtitles] = useState<SubtitleTrack[]>([]);
  const [extraSourceLicense, setExtraSourceLicense] = useState<LicenseType>('personal_owned');
  const [extraSourceFormat, setExtraSourceFormat] = useState<MediaFormat>('mp4');
  const [extraSourceQuality, setExtraSourceQuality] = useState('1080p');
  const [extraSourceUrl, setExtraSourceUrl] = useState('');
  const [extraSourceExpiresAt, setExtraSourceExpiresAt] = useState('');
  const [subLang, setSubLang] = useState('en');
  const [subLabel, setSubLabel] = useState('English');
  const [subFormat, setSubFormat] = useState<'vtt' | 'srt'>('vtt');
  const [subUrl, setSubUrl] = useState('');

  const loadOverview = useCallback(async () => {
    setError(null);
    try {
      const res = await cinemaApi.getAdminOverview();
      setData(res);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to load admin console.');
    }
  }, []);

  useEffect(() => {
    loadOverview();
  }, [loadOverview]);

  const allEpisodes = useMemo(() => {
    if (!data) return [];
    return data.series.flatMap((s) =>
      s.seasons.flatMap((sea) =>
        sea.episodes.map((ep) => ({
          id: ep.id,
          label: `${s.title} · S${sea.seasonNumber}E${ep.episodeNumber} — ${ep.title}`,
        })),
      ),
    );
  }, [data]);

  const selectedSeries = useMemo(
    () => data?.series.find((s) => s.id === selectedSeriesId) || data?.series[0] || null,
    [data, selectedSeriesId],
  );

  useEffect(() => {
    if (selectedSeries && !selectedSeriesId) {
      setSelectedSeriesId(selectedSeries.id);
    }
  }, [selectedSeries, selectedSeriesId]);

  useEffect(() => {
    if (selectedSeries) {
      const hasSeason = selectedSeries.seasons.some((sea) => sea.id === selectedSeasonId);
      if (!hasSeason) {
        setSelectedSeasonId(selectedSeries.seasons[0]?.id || '');
      }
    }
  }, [selectedSeries, selectedSeasonId]);

  useEffect(() => {
    if (!data) return;
    if (targetType === 'movie' && data.movies.length > 0 && !data.movies.some((m) => m.id === targetContentId)) {
      setTargetContentId(data.movies[0].id);
    } else if (targetType === 'episode' && allEpisodes.length > 0 && !allEpisodes.some((e) => e.id === targetContentId)) {
      setTargetContentId(allEpisodes[0].id);
    }
  }, [data, targetType, targetContentId, allEpisodes]);

  const loadTargetSources = useCallback(async () => {
    if (!targetContentId) {
      setInspectedSources([]);
      setInspectedSubtitles([]);
      return;
    }
    try {
      const res = await cinemaApi.getContentSources(targetType, targetContentId);
      setInspectedSources(res.sources);
      setInspectedSubtitles(res.subtitles);
    } catch {
      setInspectedSources([]);
      setInspectedSubtitles([]);
    }
  }, [targetType, targetContentId]);

  useEffect(() => {
    if (contentMode === 'sources') {
      loadTargetSources();
    }
  }, [contentMode, loadTargetSources]);

  const resetMovieForm = () => {
    setEditingMovieId(null);
    setTitle('');
    setOverview('');
    setYear('2025');
    setRuntime('90');
    setIsFeatured(false);
    setIsPublished(true);
    setMediaUrl('');
    setPosterUrl('');
    setSourceExpiresAt('');
  };

  const handleCreateInvite = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    try {
      const res = await cinemaApi.createInvitation({
        label: inviteLabel || undefined,
        role: inviteRole,
        maxUses: inviteUses,
        expiresInHours: inviteHours,
      });
      setGeneratedToken(res.rawToken);
      setInviteLabel('');
      await loadOverview();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to create invitation.');
    }
  };

  const handleSaveMovie = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setNotice(null);
    try {
      if (editingMovieId) {
        await cinemaApi.updateMovie(editingMovieId, {
          title,
          overview,
          releaseYear: Number.parseInt(year, 10) || null,
          runtimeMinutes: Number.parseInt(runtime, 10) || null,
          isFeatured,
          isPublished,
        });
        setNotice('Movie record updated.');
        resetMovieForm();
      } else {
        const expiresIso = sourceExpiresAt ? new Date(sourceExpiresAt).toISOString() : null;
        await cinemaApi.createMovie({
          title,
          overview,
          releaseYear: Number.parseInt(year, 10) || null,
          runtimeMinutes: Number.parseInt(runtime, 10) || null,
          posterUrl: posterUrl.trim() || null,
          genres: ['Drama'],
          isFeatured,
          source: {
            adapterId: adapterIdForLicense(licenseType),
            licenseType,
            streamAllowed: licenseType !== 'metadata_only',
            downloadAllowed: licenseType === 'public_domain' || licenseType === 'personal_owned',
            storageKeyOrUrl: licenseType === 'metadata_only' ? 'metadata://catalog' : mediaUrl.trim(),
            format,
            qualityLabel: '1080p',
            attributionText: `${licenseType} entry added by admin`,
            expiresAt: expiresIso,
          },
        });
        resetMovieForm();
        setNotice('Movie added to catalogue.');
      }
      await loadOverview();
      onCatalogChanged();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to save movie.');
    }
  };

  const handleCreateSeries = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setNotice(null);
    try {
      const res = await cinemaApi.createSeries({
        title: seriesTitle,
        overview: seriesOverview,
        firstAirYear: Number.parseInt(seriesYear, 10) || null,
        posterUrl: seriesPosterUrl.trim() || null,
        genres: ['Drama'],
      });
      setSeriesTitle('');
      setSeriesOverview('');
      setSeriesPosterUrl('');
      setSelectedSeriesId(res.series.id);
      setNotice(`Series "${res.series.title}" created.`);
      await loadOverview();
      onCatalogChanged();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to create series.');
    }
  };

  const handleAddSeason = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedSeries) return;
    setError(null);
    setNotice(null);
    try {
      const res = await cinemaApi.addSeason(selectedSeries.id, {
        seasonNumber: Number.parseInt(seasonNumber, 10) || 1,
        title: seasonTitle.trim() || `Season ${seasonNumber}`,
      });
      setSelectedSeasonId(res.season.id);
      setNotice(`Added ${res.season.title} to ${selectedSeries.title}.`);
      await loadOverview();
      onCatalogChanged();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to add season.');
    }
  };

  const handleAddEpisode = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedSeasonId) return;
    setError(null);
    setNotice(null);
    try {
      await cinemaApi.addEpisode(selectedSeasonId, {
        episodeNumber: Number.parseInt(episodeNumber, 10) || 1,
        title: episodeTitle,
        overview: episodeOverview,
        runtimeMinutes: Number.parseInt(episodeRuntime, 10) || null,
        source: {
          adapterId: adapterIdForLicense(episodeLicense),
          licenseType: episodeLicense,
          streamAllowed: episodeLicense !== 'metadata_only',
          downloadAllowed: episodeLicense === 'public_domain' || episodeLicense === 'personal_owned',
          storageKeyOrUrl: episodeLicense === 'metadata_only' ? 'metadata://catalog' : episodeUrl.trim(),
          format: episodeFormat,
          qualityLabel: '1080p',
        },
      });
      setEpisodeTitle('');
      setEpisodeOverview('');
      setEpisodeUrl('');
      setNotice('Episode added to season.');
      await loadOverview();
      onCatalogChanged();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to add episode.');
    }
  };

  const handleAddExtraSource = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!targetContentId) return;
    setError(null);
    setNotice(null);
    try {
      await cinemaApi.addMediaSource({
        contentType: targetType,
        contentId: targetContentId,
        adapterId: adapterIdForLicense(extraSourceLicense),
        licenseType: extraSourceLicense,
        streamAllowed: extraSourceLicense !== 'metadata_only',
        downloadAllowed: extraSourceLicense === 'public_domain' || extraSourceLicense === 'personal_owned',
        storageKeyOrUrl: extraSourceLicense === 'metadata_only' ? 'metadata://catalog' : extraSourceUrl.trim(),
        format: extraSourceFormat,
        qualityLabel: extraSourceQuality,
        expiresAt: extraSourceExpiresAt ? new Date(extraSourceExpiresAt).toISOString() : null,
      });
      setExtraSourceUrl('');
      setExtraSourceExpiresAt('');
      setNotice('Media source attached.');
      await loadTargetSources();
      await loadOverview();
      onCatalogChanged();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to add media source.');
    }
  };

  const handleAddSubtitle = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!targetContentId) return;
    setError(null);
    setNotice(null);
    try {
      await cinemaApi.addSubtitle({
        contentType: targetType,
        contentId: targetContentId,
        languageCode: subLang,
        label: subLabel,
        format: subFormat,
        urlOrKey: subUrl.trim(),
        isDefault: inspectedSubtitles.length === 0,
      });
      setSubUrl('');
      setNotice('Subtitle track attached.');
      await loadTargetSources();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to attach subtitle.');
    }
  };

  const handleTmdbSearch = async (kind: 'movie' | 'tv') => {
    setNotice(null);
    setError(null);
    setFreeResults([]);
    if (!tmdbQuery.trim()) return;
    try {
      const res = await cinemaApi.searchTmdb(tmdbQuery.trim(), kind);
      if (!res.configured) {
        setNotice(res.error || 'TMDB_API_KEY is not configured. Use Free Archive / TVmaze (no API key needed).');
        setTmdbResults([]);
        return;
      }
      setTmdbResults(res.results);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'TMDB search failed.');
    }
  };

  const handleFreeSearch = async (kind: 'movie' | 'tv') => {
    setNotice(null);
    setError(null);
    setTmdbResults([]);
    if (!tmdbQuery.trim()) return;
    try {
      const res = await cinemaApi.searchFreeCatalog(tmdbQuery.trim(), kind);
      if (res.error) {
        setError(res.error);
        setFreeResults([]);
        return;
      }
      setFreeResults(res.results);
      if (res.results.length === 0) {
        setNotice('No free public-domain results matched that query.');
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Free catalog lookup failed.');
    }
  };

  if (!data) {
    return (
      <div className="space-y-4">
        <button type="button" onClick={onBack} className="inline-flex items-center gap-2 text-xs text-zinc-400 hover:text-white">
          <ArrowLeft className="h-4 w-4" />
          Back to Archive
        </button>
        {error ? <p className="text-sm text-rose-400">{error}</p> : <p className="text-sm text-zinc-400">Loading administrator console...</p>}
      </div>
    );
  }

  return (
    <section className="space-y-8">
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 border-b border-white/[0.08] pb-6">
        <div>
          <button
            type="button"
            onClick={onBack}
            className="inline-flex items-center gap-1.5 text-xs text-zinc-400 hover:text-white mb-2"
          >
            <ArrowLeft className="h-3.5 w-3.5" />
            Return to Library
          </button>
          <h1 className="font-display text-2xl sm:text-3xl font-bold tracking-tight text-white">Administrator Console</h1>
        </div>

        <div className="flex items-center gap-1 rounded-lg bg-[#111319] p-1 border border-white/10 self-start">
          {[
            { id: 'content', label: 'Content', icon: Film },
            { id: 'users', label: 'Users & Invites', icon: Users },
            { id: 'sources', label: 'Sources & Logs', icon: Activity },
          ].map((item) => {
            const Icon = item.icon;
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => setTab(item.id as typeof tab)}
                className={`inline-flex items-center gap-1.5 rounded-md px-3 py-1.5 text-xs font-medium transition-colors whitespace-nowrap ${
                  tab === item.id ? 'bg-rose-600 text-white' : 'text-zinc-400 hover:text-white'
                }`}
              >
                <Icon className="h-3.5 w-3.5" />
                {item.label}
              </button>
            );
          })}
        </div>
      </div>

      {/* Real Database Metrics */}
      <div className="grid grid-cols-2 sm:grid-cols-4 gap-4">
        <div className="rounded-xl border border-white/[0.08] bg-[#111319] p-4">
          <p className="text-xs text-zinc-400">Users (Active / Total)</p>
          <p className="mt-1 font-mono text-xl font-semibold text-white tabular-nums">
            {data.stats.activeUsers} / {data.stats.totalUsers}
          </p>
        </div>
        <div className="rounded-xl border border-white/[0.08] bg-[#111319] p-4">
          <p className="text-xs text-zinc-400">Catalogue (Movies / Series / Ep)</p>
          <p className="mt-1 font-mono text-xl font-semibold text-white tabular-nums">
            {data.stats.totalMovies} / {data.stats.totalSeries} / {data.stats.totalEpisodes}
          </p>
        </div>
        <div className="rounded-xl border border-white/[0.08] bg-[#111319] p-4">
          <p className="text-xs text-zinc-400">Sources (Healthy / Failed)</p>
          <p className="mt-1 font-mono text-xl font-semibold text-white tabular-nums">
            {data.stats.availableSources} / {data.stats.failedSources}
          </p>
        </div>
        <div className="rounded-xl border border-white/[0.08] bg-[#111319] p-4">
          <p className="text-xs text-zinc-400">Tracked Assets / Downloads</p>
          <p className="mt-1 font-mono text-xl font-semibold text-white tabular-nums">
            {formatBytes(data.stats.storageBytes)} · {data.stats.totalDownloads}
          </p>
        </div>
      </div>

      {error && (
        <div role="alert" className="rounded-lg border border-rose-500/30 bg-rose-500/10 px-4 py-2.5 text-xs text-rose-200">
          {error}
        </div>
      )}
      {notice && (
        <div role="status" className="rounded-lg border border-white/15 bg-[#111319] px-4 py-2.5 text-xs text-zinc-200">
          {notice}
        </div>
      )}

      {tab === 'content' && (
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
          <div className="lg:col-span-5 space-y-4">
            <div className="grid grid-cols-4 gap-1 rounded-lg bg-[#111319] p-1 border border-white/10">
              {[
                { id: 'movie', label: 'Movie', icon: Film },
                { id: 'series', label: 'Series', icon: Tv },
                { id: 'episode', label: 'Episodes', icon: Layers },
                { id: 'sources', label: 'Sources', icon: Link2 },
              ].map((m) => {
                const Icon = m.icon;
                return (
                  <button
                    key={m.id}
                    type="button"
                    onClick={() => {
                      setContentMode(m.id as ContentFormMode);
                      setTmdbResults([]);
                    }}
                    className={`inline-flex items-center justify-center gap-1 rounded-md px-2 py-1.5 text-xs font-medium transition-colors ${
                      contentMode === m.id ? 'bg-white/15 text-white' : 'text-zinc-400 hover:text-white'
                    }`}
                  >
                    <Icon className="h-3.5 w-3.5" />
                    {m.label}
                  </button>
                );
              })}
            </div>

            {contentMode === 'movie' && (
              <form onSubmit={handleSaveMovie} className="rounded-xl border border-white/[0.08] bg-[#111319] p-6 space-y-4">
                <div className="flex items-center justify-between">
                  <h2 className="font-display text-lg font-semibold text-white">
                    {editingMovieId ? 'Edit Movie' : 'Add Authorized Movie'}
                  </h2>
                  {editingMovieId && (
                    <button
                      type="button"
                      onClick={resetMovieForm}
                      className="text-xs text-zinc-400 hover:text-white"
                    >
                      Cancel Edit
                    </button>
                  )}
                </div>

                {!editingMovieId && (
                  <div className="space-y-2">
                    <div className="flex gap-2">
                      <input
                        type="text"
                        value={tmdbQuery}
                        onChange={(e) => setTmdbQuery(e.target.value)}
                        placeholder="Search Free Archive or TMDB..."
                        className="flex-1 rounded-lg border border-white/10 bg-[#08090c] px-3 py-2 text-xs text-white placeholder:text-zinc-600"
                      />
                      <button
                        type="button"
                        onClick={() => handleFreeSearch('movie')}
                        className="rounded-lg border border-emerald-500/30 bg-emerald-500/10 px-3 py-2 text-xs font-medium text-emerald-200 hover:bg-emerald-500/20 whitespace-nowrap"
                      >
                        Free Archive
                      </button>
                      <button
                        type="button"
                        onClick={() => handleTmdbSearch('movie')}
                        className="rounded-lg border border-white/15 bg-white/5 px-3 py-2 text-xs font-medium text-zinc-200 hover:bg-white/10 whitespace-nowrap"
                      >
                        TMDB
                      </button>
                    </div>
                  </div>
                )}

                {freeResults.length > 0 && (
                  <div className="max-h-40 overflow-y-auto rounded-lg border border-emerald-500/25 bg-[#08090c] divide-y divide-white/[0.06]">
                    {freeResults.map((r) => (
                      <button
                        key={String(r.externalId)}
                        type="button"
                        onClick={() => {
                          setTitle(String(r.title || ''));
                          setOverview(String(r.overview || ''));
                          if (r.releaseYear) setYear(String(r.releaseYear));
                          if (r.runtimeMinutes) setRuntime(String(r.runtimeMinutes));
                          if (r.posterUrl) setPosterUrl(String(r.posterUrl));
                          if (r.streamUrl) {
                            setLicenseType('public_domain');
                            setFormat('mp4');
                            setMediaUrl(String(r.streamUrl));
                          }
                          setFreeResults([]);
                        }}
                        className="w-full px-3 py-2 text-left text-xs text-zinc-200 hover:bg-white/5"
                      >
                        <span className="font-medium">{String(r.title)}</span> ({String(r.releaseYear || 'N/A')}) ·{' '}
                        <span className="text-emerald-300">Public Domain MP4</span>
                      </button>
                    ))}
                  </div>
                )}

                {tmdbResults.length > 0 && (
                  <div className="max-h-36 overflow-y-auto rounded-lg border border-white/10 bg-[#08090c] divide-y divide-white/[0.06]">
                    {tmdbResults.map((r) => (
                      <button
                        key={String(r.tmdbId)}
                        type="button"
                        onClick={() => {
                          setTitle(String(r.title || ''));
                          setOverview(String(r.overview || ''));
                          if (r.releaseYear) setYear(String(r.releaseYear));
                          if (r.posterUrl) setPosterUrl(String(r.posterUrl));
                          setTmdbResults([]);
                        }}
                        className="w-full px-3 py-2 text-left text-xs text-zinc-300 hover:bg-white/5"
                      >
                        {String(r.title)} ({String(r.releaseYear || 'N/A')})
                      </button>
                    ))}
                  </div>
                )}

                <input
                  type="text"
                  required
                  value={title}
                  onChange={(e) => setTitle(e.target.value)}
                  placeholder="Title"
                  className="w-full rounded-lg border border-white/10 bg-[#08090c] px-3.5 py-2 text-sm text-white placeholder:text-zinc-600"
                />
                <textarea
                  rows={3}
                  value={overview}
                  onChange={(e) => setOverview(e.target.value)}
                  placeholder="Synopsis"
                  className="w-full rounded-lg border border-white/10 bg-[#08090c] px-3.5 py-2 text-sm text-white placeholder:text-zinc-600"
                />
                <div className="grid grid-cols-2 gap-3">
                  <input
                    type="number"
                    value={year}
                    onChange={(e) => setYear(e.target.value)}
                    placeholder="Year"
                    className="rounded-lg border border-white/10 bg-[#08090c] px-3 py-2 text-sm text-white font-mono"
                  />
                  <input
                    type="number"
                    value={runtime}
                    onChange={(e) => setRuntime(e.target.value)}
                    placeholder="Minutes"
                    className="rounded-lg border border-white/10 bg-[#08090c] px-3 py-2 text-sm text-white font-mono"
                  />
                </div>

                <div className="flex items-center gap-6 text-xs text-zinc-300">
                  <label className="inline-flex items-center gap-2 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={isFeatured}
                      onChange={(e) => setIsFeatured(e.target.checked)}
                      className="rounded border-white/20 bg-[#08090c]"
                    />
                    Featured hero
                  </label>
                  {editingMovieId && (
                    <label className="inline-flex items-center gap-2 cursor-pointer">
                      <input
                        type="checkbox"
                        checked={isPublished}
                        onChange={(e) => setIsPublished(e.target.checked)}
                        className="rounded border-white/20 bg-[#08090c]"
                      />
                      Published
                    </label>
                  )}
                </div>

                {!editingMovieId && (
                  <>
                    <div className="grid grid-cols-2 gap-3">
                      <select
                        value={licenseType}
                        onChange={(e) => setLicenseType(e.target.value as LicenseType)}
                        className="rounded-lg border border-white/10 bg-[#08090c] px-3 py-2 text-xs text-white"
                      >
                        <option value="personal_owned">Personal Owned Media</option>
                        <option value="public_domain">Public Domain</option>
                        <option value="licensed">Licensed Stream</option>
                        <option value="metadata_only">Metadata Only (No Stream)</option>
                      </select>

                      <select
                        value={format}
                        onChange={(e) => setFormat(e.target.value as MediaFormat)}
                        className="rounded-lg border border-white/10 bg-[#08090c] px-3 py-2 text-xs text-white"
                      >
                        <option value="mp4">MP4</option>
                        <option value="hls">HLS (.m3u8)</option>
                        <option value="dash">DASH (.mpd)</option>
                        <option value="webm">WebM</option>
                      </select>
                    </div>

                    {licenseType !== 'metadata_only' && (
                      <>
                        <input
                          type="url"
                          required
                          value={mediaUrl}
                          onChange={(e) => setMediaUrl(e.target.value)}
                          placeholder="https://cdn.example.com/media/stream.mp4"
                          className="w-full rounded-lg border border-white/10 bg-[#08090c] px-3.5 py-2 text-sm text-white placeholder:text-zinc-600"
                        />
                        <div>
                          <label className="block text-[11px] text-zinc-400 mb-1">Rights Expiration (optional)</label>
                          <input
                            type="datetime-local"
                            value={sourceExpiresAt}
                            onChange={(e) => setSourceExpiresAt(e.target.value)}
                            className="w-full rounded-lg border border-white/10 bg-[#08090c] px-3 py-1.5 text-xs text-white font-mono"
                          />
                        </div>
                      </>
                    )}
                  </>
                )}

                <button
                  type="submit"
                  className="w-full inline-flex items-center justify-center gap-2 rounded-lg bg-rose-600 py-2.5 text-sm font-semibold text-white hover:bg-rose-500"
                >
                  <Plus className="h-4 w-4" />
                  {editingMovieId ? 'Save Movie Changes' : 'Add Movie to Catalogue'}
                </button>
              </form>
            )}

            {contentMode === 'series' && (
              <form onSubmit={handleCreateSeries} className="rounded-xl border border-white/[0.08] bg-[#111319] p-6 space-y-4">
                <h2 className="font-display text-lg font-semibold text-white">Create Series</h2>

                <div className="flex gap-2">
                  <input
                    type="text"
                    value={tmdbQuery}
                    onChange={(e) => setTmdbQuery(e.target.value)}
                    placeholder="Search Free TVmaze or TMDB..."
                    className="flex-1 rounded-lg border border-white/10 bg-[#08090c] px-3 py-2 text-xs text-white placeholder:text-zinc-600"
                  />
                  <button
                    type="button"
                    onClick={() => handleFreeSearch('tv')}
                    className="rounded-lg border border-emerald-500/30 bg-emerald-500/10 px-3 py-2 text-xs font-medium text-emerald-200 hover:bg-emerald-500/20 whitespace-nowrap"
                  >
                    Free TVmaze
                  </button>
                  <button
                    type="button"
                    onClick={() => handleTmdbSearch('tv')}
                    className="rounded-lg border border-white/15 bg-white/5 px-3 py-2 text-xs font-medium text-zinc-200 hover:bg-white/10 whitespace-nowrap"
                  >
                    TMDB TV
                  </button>
                </div>

                {freeResults.length > 0 && (
                  <div className="max-h-36 overflow-y-auto rounded-lg border border-emerald-500/25 bg-[#08090c] divide-y divide-white/[0.06]">
                    {freeResults.map((r) => (
                      <button
                        key={String(r.externalId)}
                        type="button"
                        onClick={() => {
                          setSeriesTitle(String(r.title || ''));
                          setSeriesOverview(String(r.overview || ''));
                          if (r.releaseYear) setSeriesYear(String(r.releaseYear));
                          if (r.posterUrl) setSeriesPosterUrl(String(r.posterUrl));
                          setFreeResults([]);
                        }}
                        className="w-full px-3 py-2 text-left text-xs text-zinc-200 hover:bg-white/5"
                      >
                        {String(r.title)} ({String(r.releaseYear || 'N/A')}) · TVmaze
                      </button>
                    ))}
                  </div>
                )}

                {tmdbResults.length > 0 && (
                  <div className="max-h-36 overflow-y-auto rounded-lg border border-white/10 bg-[#08090c] divide-y divide-white/[0.06]">
                    {tmdbResults.map((r) => (
                      <button
                        key={String(r.tmdbId)}
                        type="button"
                        onClick={() => {
                          setSeriesTitle(String(r.title || ''));
                          setSeriesOverview(String(r.overview || ''));
                          if (r.releaseYear) setSeriesYear(String(r.releaseYear));
                          if (r.posterUrl) setSeriesPosterUrl(String(r.posterUrl));
                          setTmdbResults([]);
                        }}
                        className="w-full px-3 py-2 text-left text-xs text-zinc-300 hover:bg-white/5"
                      >
                        {String(r.title)} ({String(r.releaseYear || 'N/A')})
                      </button>
                    ))}
                  </div>
                )}

                <input
                  type="text"
                  required
                  value={seriesTitle}
                  onChange={(e) => setSeriesTitle(e.target.value)}
                  placeholder="Series Title"
                  className="w-full rounded-lg border border-white/10 bg-[#08090c] px-3.5 py-2 text-sm text-white placeholder:text-zinc-600"
                />
                <textarea
                  rows={3}
                  value={seriesOverview}
                  onChange={(e) => setSeriesOverview(e.target.value)}
                  placeholder="Series Overview"
                  className="w-full rounded-lg border border-white/10 bg-[#08090c] px-3.5 py-2 text-sm text-white placeholder:text-zinc-600"
                />
                <input
                  type="number"
                  value={seriesYear}
                  onChange={(e) => setSeriesYear(e.target.value)}
                  placeholder="First Air Year"
                  className="w-full rounded-lg border border-white/10 bg-[#08090c] px-3 py-2 text-sm text-white font-mono"
                />
                <button
                  type="submit"
                  className="w-full inline-flex items-center justify-center gap-2 rounded-lg bg-rose-600 py-2.5 text-sm font-semibold text-white hover:bg-rose-500"
                >
                  <Plus className="h-4 w-4" />
                  Create Series
                </button>
              </form>
            )}

            {contentMode === 'episode' && (
              <div className="rounded-xl border border-white/[0.08] bg-[#111319] p-6 space-y-5">
                <h2 className="font-display text-lg font-semibold text-white">Seasons & Episodes</h2>

                {data.series.length === 0 ? (
                  <p className="text-xs text-zinc-400">Create a series first before adding seasons or episodes.</p>
                ) : (
                  <>
                    <div>
                      <label className="block text-[11px] text-zinc-400 mb-1">Series</label>
                      <select
                        value={selectedSeries?.id || ''}
                        onChange={(e) => setSelectedSeriesId(e.target.value)}
                        className="w-full rounded-lg border border-white/10 bg-[#08090c] px-3 py-2 text-xs text-white"
                      >
                        {data.series.map((s) => (
                          <option key={s.id} value={s.id}>
                            {s.title}
                          </option>
                        ))}
                      </select>
                    </div>

                    <form onSubmit={handleAddSeason} className="rounded-lg border border-white/[0.06] bg-[#08090c] p-3.5 space-y-3">
                      <p className="text-xs font-semibold text-zinc-200">Add Season</p>
                      <div className="grid grid-cols-3 gap-2">
                        <input
                          type="number"
                          min={0}
                          value={seasonNumber}
                          onChange={(e) => setSeasonNumber(e.target.value)}
                          placeholder="#"
                          className="rounded-lg border border-white/10 bg-[#111319] px-2.5 py-1.5 text-xs text-white font-mono"
                        />
                        <input
                          type="text"
                          required
                          value={seasonTitle}
                          onChange={(e) => setSeasonTitle(e.target.value)}
                          placeholder="Season Title"
                          className="col-span-2 rounded-lg border border-white/10 bg-[#111319] px-2.5 py-1.5 text-xs text-white"
                        />
                      </div>
                      <button
                        type="submit"
                        className="w-full rounded-lg border border-white/15 bg-white/5 py-1.5 text-xs font-medium text-white hover:bg-white/10"
                      >
                        Add Season
                      </button>
                    </form>

                    {selectedSeries && selectedSeries.seasons.length > 0 && (
                      <form onSubmit={handleAddEpisode} className="space-y-3 pt-2 border-t border-white/[0.06]">
                        <p className="text-xs font-semibold text-zinc-200">Add Episode</p>
                        <select
                          value={selectedSeasonId}
                          onChange={(e) => setSelectedSeasonId(e.target.value)}
                          className="w-full rounded-lg border border-white/10 bg-[#08090c] px-3 py-2 text-xs text-white"
                        >
                          {selectedSeries.seasons.map((sea) => (
                            <option key={sea.id} value={sea.id}>
                              S{sea.seasonNumber} · {sea.title}
                            </option>
                          ))}
                        </select>

                        <div className="grid grid-cols-4 gap-2">
                          <input
                            type="number"
                            min={1}
                            value={episodeNumber}
                            onChange={(e) => setEpisodeNumber(e.target.value)}
                            placeholder="Ep #"
                            className="rounded-lg border border-white/10 bg-[#08090c] px-2.5 py-2 text-xs text-white font-mono"
                          />
                          <input
                            type="text"
                            required
                            value={episodeTitle}
                            onChange={(e) => setEpisodeTitle(e.target.value)}
                            placeholder="Episode Title"
                            className="col-span-2 rounded-lg border border-white/10 bg-[#08090c] px-3 py-2 text-xs text-white"
                          />
                          <input
                            type="number"
                            value={episodeRuntime}
                            onChange={(e) => setEpisodeRuntime(e.target.value)}
                            placeholder="Min"
                            className="rounded-lg border border-white/10 bg-[#08090c] px-2.5 py-2 text-xs text-white font-mono"
                          />
                        </div>

                        <textarea
                          rows={2}
                          value={episodeOverview}
                          onChange={(e) => setEpisodeOverview(e.target.value)}
                          placeholder="Episode synopsis"
                          className="w-full rounded-lg border border-white/10 bg-[#08090c] px-3 py-2 text-xs text-white placeholder:text-zinc-600"
                        />

                        <div className="grid grid-cols-2 gap-2">
                          <select
                            value={episodeLicense}
                            onChange={(e) => setEpisodeLicense(e.target.value as LicenseType)}
                            className="rounded-lg border border-white/10 bg-[#08090c] px-2.5 py-2 text-xs text-white"
                          >
                            <option value="personal_owned">Personal Owned</option>
                            <option value="public_domain">Public Domain</option>
                            <option value="licensed">Licensed</option>
                            <option value="metadata_only">Metadata Only</option>
                          </select>
                          <select
                            value={episodeFormat}
                            onChange={(e) => setEpisodeFormat(e.target.value as MediaFormat)}
                            className="rounded-lg border border-white/10 bg-[#08090c] px-2.5 py-2 text-xs text-white"
                          >
                            <option value="mp4">MP4</option>
                            <option value="hls">HLS</option>
                            <option value="dash">DASH</option>
                            <option value="webm">WebM</option>
                          </select>
                        </div>

                        {episodeLicense !== 'metadata_only' && (
                          <input
                            type="url"
                            required
                            value={episodeUrl}
                            onChange={(e) => setEpisodeUrl(e.target.value)}
                            placeholder="https://cdn.example.com/series/s01e01.mp4"
                            className="w-full rounded-lg border border-white/10 bg-[#08090c] px-3 py-2 text-xs text-white placeholder:text-zinc-600"
                          />
                        )}

                        <button
                          type="submit"
                          className="w-full rounded-lg bg-rose-600 py-2 text-xs font-semibold text-white hover:bg-rose-500"
                        >
                          Add Episode
                        </button>
                      </form>
                    )}
                  </>
                )}
              </div>
            )}

            {contentMode === 'sources' && (
              <div className="rounded-xl border border-white/[0.08] bg-[#111319] p-6 space-y-5">
                <h2 className="font-display text-lg font-semibold text-white">Attach Sources & Subtitles</h2>

                <div className="grid grid-cols-3 gap-2">
                  <select
                    value={targetType}
                    onChange={(e) => setTargetType(e.target.value as 'movie' | 'episode')}
                    className="rounded-lg border border-white/10 bg-[#08090c] px-2.5 py-2 text-xs text-white"
                  >
                    <option value="movie">Movie</option>
                    <option value="episode">Episode</option>
                  </select>
                  <select
                    value={targetContentId}
                    onChange={(e) => setTargetContentId(e.target.value)}
                    className="col-span-2 rounded-lg border border-white/10 bg-[#08090c] px-2.5 py-2 text-xs text-white"
                  >
                    {targetType === 'movie'
                      ? data.movies.map((m) => (
                          <option key={m.id} value={m.id}>
                            {m.title}
                          </option>
                        ))
                      : allEpisodes.map((ep) => (
                          <option key={ep.id} value={ep.id}>
                            {ep.label}
                          </option>
                        ))}
                  </select>
                </div>

                {inspectedSources.length > 0 && (
                  <div className="space-y-2">
                    <p className="text-[11px] font-semibold text-zinc-400">Existing Sources ({inspectedSources.length})</p>
                    <div className="divide-y divide-white/[0.06] rounded-lg border border-white/[0.06] bg-[#08090c]">
                      {inspectedSources.map((src) => (
                        <div key={src.id} className="px-3 py-2 flex items-center justify-between gap-2 text-xs">
                          <div className="min-w-0">
                            <p className="text-zinc-200 truncate">
                              {src.rights.licenseType} · {src.assets[0]?.qualityLabel || 'N/A'} ({src.assets[0]?.format || 'N/A'})
                            </p>
                            <p className="text-zinc-500 font-mono truncate">
                              {src.healthStatus}
                              {src.rights.expiresAt ? ` · exp ${new Date(src.rights.expiresAt).toLocaleDateString()}` : ''}
                            </p>
                          </div>
                          <button
                            type="button"
                            onClick={async () => {
                              await cinemaApi.deleteMediaSource(src.id);
                              await loadTargetSources();
                              await loadOverview();
                              onCatalogChanged();
                            }}
                            aria-label="Delete media source"
                            className="p-1.5 text-zinc-400 hover:text-rose-400"
                          >
                            <Trash2 className="h-3.5 w-3.5" />
                          </button>
                        </div>
                      ))}
                    </div>
                  </div>
                )}

                <form onSubmit={handleAddExtraSource} className="space-y-3 pt-2 border-t border-white/[0.06]">
                  <p className="text-xs font-semibold text-zinc-200">Add Media Source</p>
                  <div className="grid grid-cols-3 gap-2">
                    <select
                      value={extraSourceLicense}
                      onChange={(e) => setExtraSourceLicense(e.target.value as LicenseType)}
                      className="rounded-lg border border-white/10 bg-[#08090c] px-2 py-1.5 text-xs text-white"
                    >
                      <option value="personal_owned">Personal</option>
                      <option value="public_domain">Public Domain</option>
                      <option value="licensed">Licensed</option>
                    </select>
                    <select
                      value={extraSourceFormat}
                      onChange={(e) => setExtraSourceFormat(e.target.value as MediaFormat)}
                      className="rounded-lg border border-white/10 bg-[#08090c] px-2 py-1.5 text-xs text-white"
                    >
                      <option value="mp4">MP4</option>
                      <option value="hls">HLS</option>
                      <option value="dash">DASH</option>
                      <option value="webm">WebM</option>
                    </select>
                    <input
                      type="text"
                      value={extraSourceQuality}
                      onChange={(e) => setExtraSourceQuality(e.target.value)}
                      placeholder="1080p"
                      className="rounded-lg border border-white/10 bg-[#08090c] px-2 py-1.5 text-xs text-white font-mono"
                    />
                  </div>
                  <input
                    type="url"
                    required
                    value={extraSourceUrl}
                    onChange={(e) => setExtraSourceUrl(e.target.value)}
                    placeholder="https://cdn.example.com/media/alt-1080p.mp4"
                    className="w-full rounded-lg border border-white/10 bg-[#08090c] px-3 py-1.5 text-xs text-white"
                  />
                  <input
                    type="datetime-local"
                    value={extraSourceExpiresAt}
                    onChange={(e) => setExtraSourceExpiresAt(e.target.value)}
                    className="w-full rounded-lg border border-white/10 bg-[#08090c] px-3 py-1.5 text-xs text-white font-mono"
                  />
                  <button
                    type="submit"
                    className="w-full rounded-lg bg-rose-600 py-2 text-xs font-semibold text-white hover:bg-rose-500"
                  >
                    Attach Source
                  </button>
                </form>

                <form onSubmit={handleAddSubtitle} className="space-y-3 pt-2 border-t border-white/[0.06]">
                  <p className="text-xs font-semibold text-zinc-200">
                    Add Subtitle Track ({inspectedSubtitles.length} existing)
                  </p>
                  <div className="grid grid-cols-3 gap-2">
                    <input
                      type="text"
                      required
                      value={subLang}
                      onChange={(e) => setSubLang(e.target.value)}
                      placeholder="en"
                      className="rounded-lg border border-white/10 bg-[#08090c] px-2.5 py-1.5 text-xs text-white font-mono"
                    />
                    <input
                      type="text"
                      required
                      value={subLabel}
                      onChange={(e) => setSubLabel(e.target.value)}
                      placeholder="English"
                      className="rounded-lg border border-white/10 bg-[#08090c] px-2.5 py-1.5 text-xs text-white"
                    />
                    <select
                      value={subFormat}
                      onChange={(e) => setSubFormat(e.target.value as 'vtt' | 'srt')}
                      className="rounded-lg border border-white/10 bg-[#08090c] px-2 py-1.5 text-xs text-white"
                    >
                      <option value="vtt">VTT</option>
                      <option value="srt">SRT</option>
                    </select>
                  </div>
                  <input
                    type="url"
                    required
                    value={subUrl}
                    onChange={(e) => setSubUrl(e.target.value)}
                    placeholder="https://cdn.example.com/subtitles/en.vtt"
                    className="w-full rounded-lg border border-white/10 bg-[#08090c] px-3 py-1.5 text-xs text-white"
                  />
                  <button
                    type="submit"
                    className="w-full rounded-lg border border-white/15 bg-white/5 py-2 text-xs font-medium text-white hover:bg-white/10"
                  >
                    Attach Subtitle
                  </button>
                </form>
              </div>
            )}
          </div>

          <div className="lg:col-span-7 space-y-6">
            <div className="rounded-xl border border-white/[0.08] bg-[#111319] p-6 space-y-4">
              <h2 className="font-display text-lg font-semibold text-white">Movies ({data.movies.length})</h2>
              <div className="divide-y divide-white/[0.06]">
                {data.movies.map((m) => (
                  <div key={m.id} className="py-3 flex items-center justify-between gap-4">
                    <div className="min-w-0">
                      <p className="text-sm font-medium text-white truncate">
                        {m.title}
                        {m.isFeatured ? <span className="ml-2 text-[11px] text-rose-400">Featured</span> : null}
                      </p>
                      <p className="text-xs text-zinc-400">
                        {m.releaseYear || 'N/A'} · {m.availability.licenseType || 'metadata'}
                        {m.isTestFixture ? ' · Test Fixture' : ''}
                      </p>
                    </div>
                    <div className="flex items-center gap-2 shrink-0">
                      <button
                        type="button"
                        onClick={() => {
                          setContentMode('movie');
                          setEditingMovieId(m.id);
                          setTitle(m.title);
                          setOverview(m.overview);
                          setYear(m.releaseYear ? String(m.releaseYear) : '');
                          setRuntime(m.runtimeMinutes ? String(m.runtimeMinutes) : '');
                          setIsFeatured(m.isFeatured);
                          setIsPublished(m.isPublished);
                        }}
                        aria-label={`Edit ${m.title}`}
                        className="rounded-lg border border-white/10 p-2 text-zinc-400 hover:text-white"
                      >
                        <Edit3 className="h-4 w-4" />
                      </button>
                      <button
                        type="button"
                        onClick={async () => {
                          await cinemaApi.deleteMovie(m.id);
                          if (editingMovieId === m.id) resetMovieForm();
                          await loadOverview();
                          onCatalogChanged();
                        }}
                        aria-label={`Delete ${m.title}`}
                        className="rounded-lg border border-white/10 p-2 text-zinc-400 hover:text-rose-400 hover:border-rose-500/30"
                      >
                        <Trash2 className="h-4 w-4" />
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            </div>

            <div className="rounded-xl border border-white/[0.08] bg-[#111319] p-6 space-y-4">
              <h2 className="font-display text-lg font-semibold text-white">Series ({data.series.length})</h2>
              <div className="divide-y divide-white/[0.06]">
                {data.series.map((s) => {
                  const epCount = s.seasons.reduce((acc, sea) => acc + sea.episodes.length, 0);
                  return (
                    <div key={s.id} className="py-3 flex items-center justify-between gap-4">
                      <div className="min-w-0">
                        <p className="text-sm font-medium text-white truncate">{s.title}</p>
                        <p className="text-xs text-zinc-400">
                          {s.firstAirYear || 'N/A'} · {s.seasons.length} season{s.seasons.length === 1 ? '' : 's'} · {epCount} episode
                          {epCount === 1 ? '' : 's'}
                          {s.isTestFixture ? ' · Test Fixture' : ''}
                        </p>
                      </div>
                      <div className="flex items-center gap-2 shrink-0">
                        <button
                          type="button"
                          onClick={() => {
                            setSelectedSeriesId(s.id);
                            setContentMode('episode');
                          }}
                          className="rounded-lg border border-white/10 px-2.5 py-1.5 text-xs text-zinc-300 hover:text-white"
                        >
                          Manage Episodes
                        </button>
                        <button
                          type="button"
                          onClick={async () => {
                            await cinemaApi.deleteSeries(s.id);
                            await loadOverview();
                            onCatalogChanged();
                          }}
                          aria-label={`Delete ${s.title}`}
                          className="rounded-lg border border-white/10 p-2 text-zinc-400 hover:text-rose-400 hover:border-rose-500/30"
                        >
                          <Trash2 className="h-4 w-4" />
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          </div>
        </div>
      )}

      {tab === 'users' && (
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
          <form onSubmit={handleCreateInvite} className="lg:col-span-5 rounded-xl border border-white/[0.08] bg-[#111319] p-6 space-y-4">
            <h2 className="font-display text-lg font-semibold text-white">Generate Invitation</h2>
            <input
              type="text"
              value={inviteLabel}
              onChange={(e) => setInviteLabel(e.target.value)}
              placeholder="Label (e.g. Family Member)"
              className="w-full rounded-lg border border-white/10 bg-[#08090c] px-3.5 py-2 text-sm text-white placeholder:text-zinc-600"
            />
            <div className="grid grid-cols-3 gap-2">
              <select
                value={inviteRole}
                onChange={(e) => setInviteRole(e.target.value as 'member' | 'admin')}
                className="rounded-lg border border-white/10 bg-[#08090c] px-2.5 py-2 text-xs text-white"
              >
                <option value="member">Member</option>
                <option value="admin">Admin</option>
              </select>
              <input
                type="number"
                min={1}
                max={100}
                value={inviteUses}
                onChange={(e) => setInviteUses(Number(e.target.value))}
                title="Max uses"
                className="rounded-lg border border-white/10 bg-[#08090c] px-2.5 py-2 text-xs text-white font-mono"
              />
              <input
                type="number"
                min={1}
                max={720}
                value={inviteHours}
                onChange={(e) => setInviteHours(Number(e.target.value))}
                title="Expires in hours"
                className="rounded-lg border border-white/10 bg-[#08090c] px-2.5 py-2 text-xs text-white font-mono"
              />
            </div>

            <button
              type="submit"
              className="w-full rounded-lg bg-rose-600 py-2.5 text-sm font-semibold text-white hover:bg-rose-500"
            >
              Create Invitation Token
            </button>

            {generatedToken && (
              <div className="rounded-lg border border-emerald-500/30 bg-emerald-500/10 p-3 space-y-2">
                <p className="text-xs text-emerald-300">Copy this token now (it is only hashed in the database):</p>
                <div className="flex items-center justify-between gap-2">
                  <code className="text-xs font-mono text-white break-all">{generatedToken}</code>
                  <button
                    type="button"
                    onClick={() => navigator.clipboard?.writeText(generatedToken)}
                    className="rounded bg-white/10 p-1.5 text-white hover:bg-white/20 shrink-0"
                    aria-label="Copy token"
                  >
                    <Copy className="h-3.5 w-3.5" />
                  </button>
                </div>
              </div>
            )}

            <div className="pt-2 space-y-2">
              <h3 className="text-xs font-semibold text-zinc-400">Issued Invitations</h3>
              <div className="divide-y divide-white/[0.06] max-h-56 overflow-y-auto">
                {data.invitations.map((inv) => (
                  <div key={inv.id} className="py-2 flex items-center justify-between gap-3 text-xs">
                    <div className="min-w-0">
                      <p className="text-zinc-200 truncate">{inv.label || inv.role}</p>
                      <p className="text-zinc-500 font-mono tabular-nums">
                        {inv.currentUses}/{inv.maxUses} used · {inv.revokedAt ? 'Revoked' : 'Active'}
                      </p>
                    </div>
                    {!inv.revokedAt && (
                      <button
                        type="button"
                        onClick={async () => {
                          await cinemaApi.revokeInvitation(inv.id);
                          await loadOverview();
                        }}
                        className="text-rose-400 hover:text-rose-300 whitespace-nowrap"
                      >
                        Revoke
                      </button>
                    )}
                  </div>
                ))}
              </div>
            </div>
          </form>

          <div className="lg:col-span-7 rounded-xl border border-white/[0.08] bg-[#111319] p-6 space-y-4">
            <h2 className="font-display text-lg font-semibold text-white">Accounts</h2>
            <div className="divide-y divide-white/[0.06]">
              {data.users.map((u) => (
                <div key={u.id} className="py-3 flex items-center justify-between gap-4">
                  <div className="min-w-0">
                    <p className="text-sm font-medium text-white truncate">
                      {u.displayName} <span className="text-xs text-zinc-500">({u.role})</span>
                    </p>
                    <p className="text-xs text-zinc-400 truncate">
                      {u.email} · {u.status}
                    </p>
                  </div>
                  <button
                    type="button"
                    onClick={async () => {
                      await cinemaApi.updateUserStatus(u.id, u.status === 'active' ? 'suspended' : 'active');
                      await loadOverview();
                    }}
                    className={`rounded-lg border px-3 py-1.5 text-xs font-medium whitespace-nowrap ${
                      u.status === 'active'
                        ? 'border-rose-500/30 text-rose-300 hover:bg-rose-500/10'
                        : 'border-emerald-500/30 text-emerald-300 hover:bg-emerald-500/10'
                    }`}
                  >
                    {u.status === 'active' ? 'Suspend' : 'Reactivate'}
                  </button>
                </div>
              ))}
            </div>
          </div>
        </div>
      )}

      {tab === 'sources' && (
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
          <div className="lg:col-span-5 rounded-xl border border-white/[0.08] bg-[#111319] p-6 space-y-4">
            <div className="flex items-center justify-between">
              <h2 className="font-display text-lg font-semibold text-white">Source Adapters</h2>
              <button
                type="button"
                onClick={async () => {
                  const res = await cinemaApi.runSourceHealthCheck();
                  setNotice(`Checked ${res.checkedSources} sources (${res.healthy} healthy, ${res.unavailable} unavailable).`);
                  await loadOverview();
                }}
                className="inline-flex items-center gap-1.5 rounded-lg border border-white/15 bg-white/5 px-3 py-1.5 text-xs font-medium text-white hover:bg-white/10"
              >
                <RefreshCw className="h-3.5 w-3.5" />
                Health Check
              </button>
            </div>

            <div className="divide-y divide-white/[0.06]">
              {data.adapters.map((a) => (
                <div key={a.id} className="py-3 flex items-center justify-between gap-3">
                  <div>
                    <p className="text-sm font-medium text-white">{a.name}</p>
                    <p className="text-xs text-zinc-400">
                      Priority {a.priority} · {a.healthStatus}
                    </p>
                  </div>
                  <button
                    type="button"
                    onClick={async () => {
                      await cinemaApi.toggleAdapter(a.id, !a.isEnabled);
                      await loadOverview();
                    }}
                    className={`rounded-lg px-3 py-1.5 text-xs font-medium ${
                      a.isEnabled ? 'bg-emerald-600/20 text-emerald-300' : 'bg-white/5 text-zinc-400'
                    }`}
                  >
                    {a.isEnabled ? 'Enabled' : 'Disabled'}
                  </button>
                </div>
              ))}
            </div>

            {!data.tmdbConfigured && (
              <div className="rounded-lg border border-emerald-500/25 bg-emerald-500/10 p-3 flex items-start gap-2.5 text-xs text-emerald-200">
                <ShieldAlert className="h-4 w-4 text-emerald-400 shrink-0 mt-0.5" />
                <span>
                  Free keyless catalog lookup (Internet Archive public-domain films & TVmaze series) is active. Optional TMDB_API_KEY is not set.
                </span>
              </div>
            )}
          </div>

          <div className="lg:col-span-7 rounded-xl border border-white/[0.08] bg-[#111319] p-6 space-y-4">
            <h2 className="font-display text-lg font-semibold text-white">Audit Logs</h2>
            <div className="divide-y divide-white/[0.06] max-h-96 overflow-y-auto">
              {data.logs.map((l) => (
                <div key={l.id} className="py-2.5 flex items-center justify-between gap-4 text-xs">
                  <div className="min-w-0">
                    <p className="font-mono text-zinc-200 truncate">{l.action}</p>
                    <p className="text-zinc-500 truncate">{l.actorEmail || 'system'}</p>
                  </div>
                  <span className="font-mono text-zinc-500 tabular-nums shrink-0">
                    {new Date(l.createdAt).toLocaleTimeString()}
                  </span>
                </div>
              ))}
            </div>
          </div>
        </div>
      )}
    </section>
  );
};
