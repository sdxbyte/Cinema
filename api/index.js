// packages/database/src/sqlite-store.ts
import crypto2 from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

// packages/auth/src/crypto.ts
import crypto from "node:crypto";
var EPHEMERAL_FALLBACK_SECRET = crypto.randomBytes(32).toString("hex");
function getSessionSecret() {
  return process.env.MEDIA_SIGNING_SECRET || process.env.ADMIN_BOOTSTRAP_SECRET || EPHEMERAL_FALLBACK_SECRET;
}
function getMediaSigningSecret() {
  return process.env.MEDIA_SIGNING_SECRET || EPHEMERAL_FALLBACK_SECRET;
}
function hashPasswordSync(password) {
  const salt = crypto.randomBytes(16).toString("hex");
  const derived = crypto.scryptSync(password, salt, 64, { N: 16384, r: 8, p: 1 });
  return `scrypt$${salt}$${derived.toString("hex")}`;
}
async function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString("hex");
  const derived = await new Promise((resolve, reject) => {
    crypto.scrypt(password, salt, 64, { N: 16384, r: 8, p: 1 }, (err, key) => {
      if (err) reject(err);
      else resolve(key);
    });
  });
  return `scrypt$${salt}$${derived.toString("hex")}`;
}
async function verifyPassword(password, storedHash) {
  const parts = storedHash.split("$");
  if (parts.length !== 3 || parts[0] !== "scrypt") return false;
  const [, salt, hexKey] = parts;
  const expected = Buffer.from(hexKey, "hex");
  const derived = await new Promise((resolve, reject) => {
    crypto.scrypt(password, salt, 64, { N: 16384, r: 8, p: 1 }, (err, key) => {
      if (err) reject(err);
      else resolve(key);
    });
  });
  if (expected.length !== derived.length) return false;
  return crypto.timingSafeEqual(expected, derived);
}
function generateInvitationToken() {
  const rawToken = `cin_${crypto.randomBytes(24).toString("base64url")}`;
  const tokenHash = hashInvitationToken(rawToken);
  return { rawToken, tokenHash };
}
function hashInvitationToken(rawToken) {
  return crypto.createHash("sha256").update(rawToken.trim()).digest("hex");
}
function signSessionToken(payload, ttlSeconds = 60 * 60 * 12) {
  const now = Math.floor(Date.now() / 1e3);
  const fullPayload = {
    ...payload,
    iat: now,
    exp: now + ttlSeconds
  };
  const encoded = Buffer.from(JSON.stringify(fullPayload), "utf8").toString("base64url");
  const sig = crypto.createHmac("sha256", getSessionSecret()).update(encoded).digest("base64url");
  return `${encoded}.${sig}`;
}
function verifySessionToken(token) {
  const parts = token.split(".");
  if (parts.length !== 2) return null;
  const [encoded, sig] = parts;
  const expectedSig = crypto.createHmac("sha256", getSessionSecret()).update(encoded).digest("base64url");
  const sigBuf = Buffer.from(sig);
  const expBuf = Buffer.from(expectedSig);
  if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) {
    return null;
  }
  try {
    const parsed = JSON.parse(Buffer.from(encoded, "base64url").toString("utf8"));
    if (!parsed.sub || !parsed.exp || parsed.exp < Math.floor(Date.now() / 1e3)) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}
function signMediaAccessToken(assetId, userId, action, ttlSeconds = 900) {
  const exp = Math.floor(Date.now() / 1e3) + ttlSeconds;
  const payload = { assetId, userId, action, exp };
  const encoded = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
  const sig = crypto.createHmac("sha256", getMediaSigningSecret()).update(encoded).digest("base64url");
  return {
    token: `${encoded}.${sig}`,
    expiresAt: new Date(exp * 1e3).toISOString()
  };
}
function verifyMediaAccessToken(token) {
  const parts = token.split(".");
  if (parts.length !== 2) return null;
  const [encoded, sig] = parts;
  const expectedSig = crypto.createHmac("sha256", getMediaSigningSecret()).update(encoded).digest("base64url");
  const sigBuf = Buffer.from(sig);
  const expBuf = Buffer.from(expectedSig);
  if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) {
    return null;
  }
  try {
    const parsed = JSON.parse(Buffer.from(encoded, "base64url").toString("utf8"));
    if (!parsed.assetId || !parsed.userId || parsed.exp < Math.floor(Date.now() / 1e3)) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

// packages/playback/src/sync.ts
function computeCompletionStatus(positionSeconds, durationSeconds, explicitCompleted) {
  if (explicitCompleted) return true;
  if (durationSeconds <= 0) return false;
  return positionSeconds / durationSeconds >= 0.92;
}
function resolveProgressConflict(incoming, existing) {
  const safeDuration = Math.max(0, Number.isFinite(incoming.durationSeconds) ? incoming.durationSeconds : 0);
  const safePosition = Math.max(
    0,
    safeDuration > 0 ? Math.min(incoming.positionSeconds, safeDuration) : incoming.positionSeconds
  );
  const incomingTime = Date.parse(incoming.lastPlaybackAt);
  const normalizedIncomingIso = Number.isFinite(incomingTime) ? new Date(incomingTime).toISOString() : (/* @__PURE__ */ new Date()).toISOString();
  const completed = computeCompletionStatus(safePosition, safeDuration, incoming.completed);
  if (!existing) {
    return {
      accepted: true,
      reason: "initial_record",
      record: {
        positionSeconds: safePosition,
        durationSeconds: safeDuration,
        completed,
        lastPlaybackAt: normalizedIncomingIso
      }
    };
  }
  const existingTime = Date.parse(existing.lastPlaybackAt);
  if (Number.isFinite(existingTime) && Date.parse(normalizedIncomingIso) < existingTime) {
    return {
      accepted: false,
      reason: "stale_rejected",
      record: {
        positionSeconds: existing.positionSeconds,
        durationSeconds: existing.durationSeconds,
        completed: existing.completed,
        lastPlaybackAt: existing.lastPlaybackAt
      }
    };
  }
  return {
    accepted: true,
    reason: "newer_event",
    record: {
      positionSeconds: safePosition,
      durationSeconds: safeDuration,
      completed,
      lastPlaybackAt: normalizedIncomingIso
    }
  };
}

// supabase/seed/fixtures.ts
var SAMPLE_GENRES = [
  { id: "genre-scifi", slug: "sci-fi", name: "Sci-Fi" },
  { id: "genre-fantasy", slug: "fantasy", name: "Fantasy" },
  { id: "genre-thriller", slug: "thriller", name: "Thriller" },
  { id: "genre-animation", slug: "animation", name: "Animation" },
  { id: "genre-drama", slug: "drama", name: "Drama" }
];
var SAMPLE_CATEGORIES = [
  { id: "cat-featured", slug: "featured-archive", name: "Featured Archive", sortOrder: 1 },
  { id: "cat-trending", slug: "trending-now", name: "Trending Now", sortOrder: 2 },
  { id: "cat-classics", slug: "public-domain-classics", name: "Public-Domain Classics", sortOrder: 3 }
];
var SAMPLE_ADAPTERS = [
  {
    id: "adapter-pd",
    name: "Public Domain & CC-BY Archive",
    adapterType: "public_domain",
    isEnabled: true,
    priority: 10,
    healthStatus: "healthy"
  },
  {
    id: "adapter-personal",
    name: "Personal Media Vault",
    adapterType: "personal",
    isEnabled: true,
    priority: 20,
    healthStatus: "healthy"
  },
  {
    id: "adapter-licensed",
    name: "Licensed HLS/DASH Partner",
    adapterType: "licensed",
    isEnabled: true,
    priority: 30,
    healthStatus: "healthy"
  },
  {
    id: "adapter-metadata",
    name: "TMDB Discovery (Metadata Only)",
    adapterType: "metadata_only",
    isEnabled: true,
    priority: 90,
    healthStatus: "healthy"
  }
];
var SAMPLE_MOVIES = [
  {
    id: "mov-tears-of-steel",
    tmdbId: 121986,
    title: "Tears of Steel (Open Edition)",
    originalTitle: "Tears of Steel",
    overview: "In a rain-drenched future Amsterdam, a small crew of scientists and warriors confronts a biomechanical memory crisis inside a towering observatory.",
    releaseYear: 2012,
    runtimeMinutes: 12,
    language: "en",
    posterUrl: "/src/assets/images/poster_sci_fi_steel_1795879782262.jpg",
    backdropUrl: "/src/assets/images/hero_cinema_backdrop_1795879781425.jpg",
    rating: 7.4,
    cast: [
      { name: "Derek de Lint", character: "Old Thom" },
      { name: "Sergio Hasselbaink", character: "Barley" },
      { name: "Vanja Rukavina", character: "Thom" }
    ],
    genres: ["genre-scifi", "genre-drama"],
    categories: ["cat-featured", "cat-trending"],
    isFeatured: true,
    isTestFixture: true,
    source: {
      id: "src-mov-tos",
      adapterId: "adapter-pd",
      licenseType: "public_domain",
      streamAllowed: true,
      downloadAllowed: true,
      attributionText: "CC-BY 3.0 Blender Foundation (Test Fixture Stream)",
      assetId: "asset-mov-tos-1080",
      storageKeyOrUrl: "local://fixtures/media/sample-feature.mp4",
      format: "mp4",
      qualityLabel: "1080p",
      fileSizeBytes: 60416,
      durationSeconds: 6
    }
  },
  {
    id: "mov-sintel",
    tmdbId: 45745,
    title: "Sintel (Open Edition)",
    originalTitle: "Sintel",
    overview: "A solitary wanderer crosses frozen ridges and windswept stone bridges in search of a young dragon she once rescued.",
    releaseYear: 2010,
    runtimeMinutes: 15,
    language: "en",
    posterUrl: "/src/assets/images/poster_fantasy_dragon_1795879782306.jpg",
    backdropUrl: "/src/assets/images/hero_cinema_backdrop_1795879781425.jpg",
    rating: 7.9,
    cast: [
      { name: "Halina Reijn", character: "Sintel" },
      { name: "Thom Hoffman", character: "Shaman" }
    ],
    genres: ["genre-fantasy", "genre-animation"],
    categories: ["cat-trending", "cat-classics"],
    isFeatured: false,
    isTestFixture: true,
    source: {
      id: "src-mov-sintel",
      adapterId: "adapter-pd",
      licenseType: "public_domain",
      streamAllowed: true,
      downloadAllowed: true,
      attributionText: "CC-BY 3.0 Blender Foundation (Test Fixture Stream)",
      assetId: "asset-mov-sintel-1080",
      storageKeyOrUrl: "local://fixtures/media/sample-feature.mp4",
      format: "mp4",
      qualityLabel: "1080p",
      fileSizeBytes: 60416,
      durationSeconds: 6
    }
  },
  {
    id: "mov-night-living-dead",
    tmdbId: 10331,
    title: "Night of the Living Dead (1968 Restored)",
    originalTitle: "Night of the Living Dead",
    overview: "Stranded travelers barricade an isolated Pennsylvania farmhouse as an inexplicable crisis unfolds across the countryside.",
    releaseYear: 1968,
    runtimeMinutes: 96,
    language: "en",
    posterUrl: "/src/assets/images/poster_classic_noir_1795879781522.jpg",
    backdropUrl: "/src/assets/images/poster_classic_noir_1795879781522.jpg",
    rating: 7.8,
    cast: [
      { name: "Duane Jones", character: "Ben" },
      { name: "Judith O\u2019Dea", character: "Barbra" }
    ],
    genres: ["genre-thriller", "genre-drama"],
    categories: ["cat-classics"],
    isFeatured: false,
    isTestFixture: true,
    source: {
      id: "src-mov-nld",
      adapterId: "adapter-pd",
      licenseType: "public_domain",
      streamAllowed: true,
      downloadAllowed: true,
      attributionText: "Public Domain (1968) \u2014 Test Fixture Stream",
      assetId: "asset-mov-nld-720",
      storageKeyOrUrl: "local://fixtures/media/sample-feature.mp4",
      format: "mp4",
      qualityLabel: "720p",
      fileSizeBytes: 60416,
      durationSeconds: 6
    }
  },
  {
    id: "mov-big-buck-bunny",
    tmdbId: 10378,
    title: "Big Buck Bunny (Open Edition)",
    originalTitle: "Big Buck Bunny",
    overview: "A peaceful woodland giant defends his quiet forest clearing when three mischievous rodents disrupt the morning calm.",
    releaseYear: 2008,
    runtimeMinutes: 10,
    language: "en",
    posterUrl: "/src/assets/images/poster_woodland_tale_1795879783477.jpg",
    backdropUrl: "/src/assets/images/poster_woodland_tale_1795879783477.jpg",
    rating: 7.2,
    cast: [{ name: "Jan Morgenstern", character: "Original Score" }],
    genres: ["genre-animation"],
    categories: ["cat-classics", "cat-trending"],
    isFeatured: false,
    isTestFixture: true,
    source: {
      id: "src-mov-bbb",
      adapterId: "adapter-pd",
      licenseType: "public_domain",
      streamAllowed: true,
      downloadAllowed: true,
      attributionText: "CC-BY 3.0 Blender Foundation (Test Fixture Stream)",
      assetId: "asset-mov-bbb-1080",
      storageKeyOrUrl: "local://fixtures/media/sample-feature.mp4",
      format: "mp4",
      qualityLabel: "1080p",
      fileSizeBytes: 60416,
      durationSeconds: 6
    }
  },
  {
    id: "mov-metadata-only-example",
    tmdbId: 999901,
    title: "Solaris Horizon (Metadata Discovery)",
    originalTitle: "Solaris Horizon",
    overview: "Catalogue metadata record demonstrating rights enforcement: no licensed media stream is attached yet, so playback and downloads remain disabled.",
    releaseYear: 2024,
    runtimeMinutes: 118,
    language: "en",
    posterUrl: "/src/assets/images/poster_deep_space_1795879783048.jpg",
    backdropUrl: "/src/assets/images/hero_cinema_backdrop_1795879781425.jpg",
    rating: 8.1,
    cast: [{ name: "Elena Rostova", character: "Dr. Vance" }],
    genres: ["genre-scifi", "genre-drama"],
    categories: ["cat-trending"],
    isFeatured: false,
    isTestFixture: true,
    source: {
      id: "src-mov-meta",
      adapterId: "adapter-metadata",
      licenseType: "metadata_only",
      streamAllowed: false,
      downloadAllowed: false,
      attributionText: "Metadata-only record \u2014 no playable source attached",
      assetId: "asset-mov-meta",
      storageKeyOrUrl: "metadata://tmdb/999901",
      format: "mp4",
      qualityLabel: "N/A",
      fileSizeBytes: 0,
      durationSeconds: 0
    }
  }
];
var SAMPLE_SERIES = [
  {
    id: "ser-orbital-station",
    tmdbId: 999902,
    title: "Orbital Nine (Open Anthology)",
    overview: "An independent science-fiction anthology chronicling deep-space relay crews maintaining humanity\u2019s outermost beacon.",
    firstAirYear: 2023,
    language: "en",
    posterUrl: "/src/assets/images/poster_deep_space_1795879783048.jpg",
    backdropUrl: "/src/assets/images/hero_cinema_backdrop_1795879781425.jpg",
    rating: 8.4,
    cast: [
      { name: "Marcus Chen", character: "Commander Sato" },
      { name: "Nadia Lindqvist", character: "Flight Engineer" }
    ],
    genres: ["genre-scifi", "genre-drama"],
    categories: ["cat-featured", "cat-trending"],
    isFeatured: true,
    isTestFixture: true,
    seasons: [
      {
        id: "sea-orbital-s1",
        seasonNumber: 1,
        title: "Season 1: Outer Relay",
        overview: "First orbit telemetry cycles and unexpected signal anomalies.",
        episodes: [
          {
            id: "ep-orbital-s1e1",
            episodeNumber: 1,
            title: "Signal at Twilight",
            overview: "A routine thruster calibration uncovers a repeating beacon from the outer rings.",
            runtimeMinutes: 42,
            stillUrl: "/src/assets/images/hero_cinema_backdrop_1795879781425.jpg",
            airDate: "2023-10-01",
            sourceId: "src-ep-1",
            assetId: "asset-ep-1",
            storageKeyOrUrl: "local://fixtures/media/sample-episode-1.mp4",
            fileSizeBytes: 51200,
            durationSeconds: 5
          },
          {
            id: "ep-orbital-s1e2",
            episodeNumber: 2,
            title: "Cold Observatory",
            overview: "The relay crew reroutes power during a magnetosphere storm to preserve archived logs.",
            runtimeMinutes: 45,
            stillUrl: "/src/assets/images/poster_sci_fi_steel_1795879782262.jpg",
            airDate: "2023-10-08",
            sourceId: "src-ep-2",
            assetId: "asset-ep-2",
            storageKeyOrUrl: "local://fixtures/media/sample-episode-2.mp4",
            fileSizeBytes: 51200,
            durationSeconds: 5
          }
        ]
      }
    ]
  }
];

// packages/database/src/scraped-seed.ts
var SCRAPED_SEED = {
  "movies": [
    {
      "externalRef": "peertube:video.blender.org:3d95fb3d-c866-42c8-9db1-fe82f48ccb95",
      "sourceSite": "PeerTube Cinema",
      "title": "Spring - Blender Open Movie",
      "overview": "Spring is the latest short film produced by Blender Animation Studio. Made in Blender 2.8. Get the production files, assets and exclusive making-of videos by joining Blender Cloud at https://cloud.blender.org -- Spring is the story of a shepherd girl and her dog, who face ancient spirits in order to continue the cycle of life. This poetic and visually stunning short film was written and directed by Andy Goralczyk, inspired by his childhood in the mountains of Germany. The Spring team used the development version of Blender 2.80 for the entire production, before the software was in official Bet",
      "releaseYear": 2019,
      "runtimeMinutes": 8,
      "language": "en",
      "posterUrl": "https://sepiasearch.org/images-proxy/7UtiMlHWizBiUhHhpxNHng/aHR0cHM6Ly92aWRlby5ibGVuZGVyLm9yZy9sYXp5LXN0YXRpYy90aHVtYm5haWxzLzNkOTVmYjNkLWM4NjYtNDJjOC05ZGIxLWZlODJmNDhjY2I5NS5qcGc",
      "backdropUrl": "https://sepiasearch.org/images-proxy/7UtiMlHWizBiUhHhpxNHng/aHR0cHM6Ly92aWRlby5ibGVuZGVyLm9yZy9sYXp5LXN0YXRpYy90aHVtYm5haWxzLzNkOTVmYjNkLWM4NjYtNDJjOC05ZGIxLWZlODJmNDhjY2I5NS5qcGc",
      "rating": 7.5,
      "genres": [
        "Animation"
      ],
      "streamUrl": "https://video.blender.org/object-storage/web_videos/3d95fb3d-c866-42c8-9db1-fe82f48ccb95-804.mp4",
      "format": "mp4",
      "qualityLabel": "720p",
      "fileSizeBytes": 110388897,
      "durationSeconds": 464,
      "subtitleUrl": null,
      "attributionText": "PeerTube (video.blender.org) Open Stream"
    },
    {
      "externalRef": "peertube:video.blender.org:bd0084a5-1d26-4816-ab5e-1bad9e2fb990",
      "sourceSite": "PeerTube Cinema",
      "title": "WING IT! - Blender Open Movie",
      "overview": "WING IT! is an open movie, made entirely with Blender. Get the production files, assets and exclusive making-of videos by joining Blender Studio at https://studio.blender.org/wing-it -- An uptight engineer gets an unwelcome visit from a enthusiastic wannabe-pilot, causing both of them to be launched into the air inside an out-of-control space shuttle. Blender Studio is the creative part of the Blender. A dedicated team of artists and developers challenge themselves with creative-technical targets to help Blender users and to drive Blender development forward. This happens in an open source pro",
      "releaseYear": 2026,
      "runtimeMinutes": 4,
      "language": "en",
      "posterUrl": "https://sepiasearch.org/images-proxy/DIj-4SLO_RViPl6aWtLxAg/aHR0cHM6Ly92aWRlby5ibGVuZGVyLm9yZy9sYXp5LXN0YXRpYy90aHVtYm5haWxzLzRlZmEwYTE2LTgzYjAtNGM2Mi1hNGJjLTRkY2QzMGMwNTc0OS5qcGc",
      "backdropUrl": "https://sepiasearch.org/images-proxy/DIj-4SLO_RViPl6aWtLxAg/aHR0cHM6Ly92aWRlby5ibGVuZGVyLm9yZy9sYXp5LXN0YXRpYy90aHVtYm5haWxzLzRlZmEwYTE2LTgzYjAtNGM2Mi1hNGJjLTRkY2QzMGMwNTc0OS5qcGc",
      "rating": 7.5,
      "genres": [
        "Sci-Fi",
        "Animation"
      ],
      "streamUrl": "https://video.blender.org/object-storage/web_videos/9178581e-4d24-4a67-adf2-a30eadfaf32f-1080.mp4",
      "format": "mp4",
      "qualityLabel": "720p",
      "fileSizeBytes": 226484097,
      "durationSeconds": 238,
      "subtitleUrl": null,
      "attributionText": "PeerTube (video.blender.org) Open Stream"
    },
    {
      "externalRef": "peertube:video.blender.org:04da454b-9893-4184-98f3-248d00625efe",
      "sourceSite": "PeerTube Cinema",
      "title": "Charge - Blender Open Movie",
      "overview": "CHARGE is an open movie, made entire with Blender. Get the production files, assets and exclusive making-of videos by joining Blender Studio at https://studio.blender.org/films/charge -- In an energy-scarce dystopia, an old destitute man breaks into a battery factory but soon finds himself confronted by a deadly security droid and no way out. Blender Studio is the creative part of the Blender HQ. A dedicated team of artists and developers challenge themselves with creative-technical targets to help Blender users and to drive Blender development forward. This happens in an open source productio",
      "releaseYear": 2022,
      "runtimeMinutes": 4,
      "language": "en",
      "posterUrl": "https://sepiasearch.org/images-proxy/RitozfwcBq0o711SKn2H0g/aHR0cHM6Ly92aWRlby5ibGVuZGVyLm9yZy9sYXp5LXN0YXRpYy90aHVtYm5haWxzLzBkZDU0ZTYyLTJhZTctNGRiOS04MTQ0LTRkYTgwNWZiZTRiYS5qcGc",
      "backdropUrl": "https://sepiasearch.org/images-proxy/RitozfwcBq0o711SKn2H0g/aHR0cHM6Ly92aWRlby5ibGVuZGVyLm9yZy9sYXp5LXN0YXRpYy90aHVtYm5haWxzLzBkZDU0ZTYyLTJhZTctNGRiOS04MTQ0LTRkYTgwNWZiZTRiYS5qcGc",
      "rating": 7.5,
      "genres": [
        "Animation"
      ],
      "streamUrl": "https://video.blender.org/object-storage/web_videos/020223f7-9721-4288-afab-71594f8d2411-1608.mp4",
      "format": "mp4",
      "qualityLabel": "720p",
      "fileSizeBytes": 191560304,
      "durationSeconds": 263,
      "subtitleUrl": null,
      "attributionText": "PeerTube (video.blender.org) Open Stream"
    },
    {
      "externalRef": "peertube:video.blender.org:a69d68a5-a0e0-4a80-9d66-49f093c97aaf",
      "sourceSite": "PeerTube Cinema",
      "title": "Sprite Fright - Open Movie by Blender Studio",
      "overview": "Produced by Blender Studio. Made in Blender. Rated PG-13. Get the production files, assets and exclusive making-of videos by joining Blender Studio at https://studio.blender.org/films/sprite-fright",
      "releaseYear": 2021,
      "runtimeMinutes": 11,
      "language": "en",
      "posterUrl": "https://sepiasearch.org/images-proxy/bHhY_KHzERagC3yID_PKSw/aHR0cHM6Ly92aWRlby5ibGVuZGVyLm9yZy9sYXp5LXN0YXRpYy90aHVtYm5haWxzLzJkMzJmZjM2LWE1NmEtNDQ5My04NzJiLTVkZWE3MGZjNTlhZS5qcGc",
      "backdropUrl": "https://sepiasearch.org/images-proxy/bHhY_KHzERagC3yID_PKSw/aHR0cHM6Ly92aWRlby5ibGVuZGVyLm9yZy9sYXp5LXN0YXRpYy90aHVtYm5haWxzLzJkMzJmZjM2LWE1NmEtNDQ5My04NzJiLTVkZWE3MGZjNTlhZS5qcGc",
      "rating": 7.5,
      "genres": [
        "Animation"
      ],
      "streamUrl": "https://video.blender.org/object-storage/web_videos/a69d68a5-a0e0-4a80-9d66-49f093c97aaf-804.mp4",
      "format": "mp4",
      "qualityLabel": "720p",
      "fileSizeBytes": 110581245,
      "durationSeconds": 630,
      "subtitleUrl": null,
      "attributionText": "PeerTube (video.blender.org) Open Stream"
    },
    {
      "externalRef": "peertube:video.blender.org:8533ea43-4271-4a57-9694-e9d0b35e1aa1",
      "sourceSite": "PeerTube Cinema",
      "title": "Tears of Steel - Blender VFX Open Movie",
      "overview": 'New 4k re-rendered version available! http://youtu.be/41hv2tW5Lc4 "Tears of Steel" was realized with crowd-funding by users of the open source 3D creation tool Blender. Target was to improve and test a complete open and free pipeline for visual effects in film - and to make a compelling sci-fi film in Amsterdam, the Netherlands. The film itself, and all raw material used for making it, have been released under the Creatieve Commons 3.0 Attribution license. Visit the tearsofsteel.org website to find out more about this, or to purchase the 4-DVD box with a lot of extras. (CC) Blender Foundation ',
      "releaseYear": 2018,
      "runtimeMinutes": 12,
      "language": "en",
      "posterUrl": "https://sepiasearch.org/images-proxy/8lvDNhh-oBsOHjf8AfanDA/aHR0cHM6Ly92aWRlby5ibGVuZGVyLm9yZy9sYXp5LXN0YXRpYy90aHVtYm5haWxzLzg1MzNlYTQzLTQyNzEtNGE1Ny05Njk0LWU5ZDBiMzVlMWFhMS5qcGc",
      "backdropUrl": "https://sepiasearch.org/images-proxy/8lvDNhh-oBsOHjf8AfanDA/aHR0cHM6Ly92aWRlby5ibGVuZGVyLm9yZy9sYXp5LXN0YXRpYy90aHVtYm5haWxzLzg1MzNlYTQzLTQyNzEtNGE1Ny05Njk0LWU5ZDBiMzVlMWFhMS5qcGc",
      "rating": 7.5,
      "genres": [
        "Sci-Fi",
        "Animation"
      ],
      "streamUrl": "https://video.blender.org/object-storage/web_videos/8533ea43-4271-4a57-9694-e9d0b35e1aa1-800.mp4",
      "format": "mp4",
      "qualityLabel": "720p",
      "fileSizeBytes": 247686928,
      "durationSeconds": 734,
      "subtitleUrl": null,
      "attributionText": "PeerTube (video.blender.org) Open Stream"
    },
    {
      "externalRef": "ia-movie:Nosferatu_DVD_quality",
      "sourceSite": "Internet Archive",
      "title": "Nosferatu: A Symphony of Horror",
      "overview": "NOTE: THIS FILM IS SEPARATED INTO FOUR FILES Nosferatu, up elsewhere on archive.org, this is the highest resolution version up so far, a direct DVD rip, '.vob' files renamed '.mpg', no reformatting has taken place. This version is the Alpha Video (ALP 3151D) rip. For information on specific DVD versions and quality, see: http://www.silentera.com/DVD/nosferatuDVD.html For more information on public domain films, where to watch them, where to download them, and legal status info, visit http://www.publicdomainmotionpictures.com",
      "releaseYear": 1922,
      "runtimeMinutes": 20,
      "language": "English",
      "posterUrl": "https://archive.org/services/img/Nosferatu_DVD_quality",
      "backdropUrl": "https://archive.org/services/img/Nosferatu_DVD_quality",
      "rating": 7.8,
      "genres": [
        "Drama"
      ],
      "streamUrl": "https://dn600209.us.archive.org/0/items/Nosferatu_DVD_quality/nosferatu-1of5_512kb.mp4",
      "format": "mp4",
      "qualityLabel": "720p",
      "fileSizeBytes": 86457002,
      "durationSeconds": 1190,
      "subtitleUrl": null,
      "attributionText": "Internet Archive (Public Domain / Open License)"
    },
    {
      "externalRef": "ia-movie:CarnivalOfSouls1962",
      "sourceSite": "Internet Archive",
      "title": "Carnival of Souls (1962)",
      "overview": "A car crashes through the railings of a bridge and down into the cold waters below. Of the three girls in the car only Mary survives, but from that moment on she is haunted by a strange and sinister looking apparition. You can find out more about Carnival of Souls at A Passion For Horror .",
      "releaseYear": null,
      "runtimeMinutes": 82,
      "language": "en",
      "posterUrl": "https://archive.org/services/img/CarnivalOfSouls1962",
      "backdropUrl": "https://archive.org/services/img/CarnivalOfSouls1962",
      "rating": 7.8,
      "genres": [
        "Thriller"
      ],
      "streamUrl": "https://dn710702.ca.archive.org/0/items/CarnivalOfSouls1962/Carnival_of_Souls.mp4",
      "format": "mp4",
      "qualityLabel": "720p",
      "fileSizeBytes": 285524838,
      "durationSeconds": 4941,
      "subtitleUrl": null,
      "attributionText": "Internet Archive (Public Domain / Open License)"
    },
    {
      "externalRef": "ia-movie:tarzans_revenge",
      "sourceSite": "Internet Archive",
      "title": "Tarzan's Revenge",
      "overview": "You can find more information regarding this film on its IMDb page .",
      "releaseYear": 1938,
      "runtimeMinutes": 70,
      "language": "en",
      "posterUrl": "https://archive.org/services/img/tarzans_revenge",
      "backdropUrl": "https://archive.org/services/img/tarzans_revenge",
      "rating": 7.8,
      "genres": [
        "Drama"
      ],
      "streamUrl": "https://dn720205.ca.archive.org/0/items/tarzans_revenge/tarzans_revenge.mp4",
      "format": "mp4",
      "qualityLabel": "720p",
      "fileSizeBytes": 436898129,
      "durationSeconds": 4201,
      "subtitleUrl": null,
      "attributionText": "Internet Archive (Public Domain / Open License)"
    },
    {
      "externalRef": "ia-movie:Mclintock.avi",
      "sourceSite": "Internet Archive",
      "title": "McLintock!",
      "overview": "This great comedy western stars John Wayne,Maureen O'Hara,Patrick Wayne, Stefanie Powers,Chill Wills, and Strother Marten. There is a hilarious mudhole fight scene at the end.",
      "releaseYear": 1963,
      "runtimeMinutes": 127,
      "language": "en",
      "posterUrl": "https://archive.org/services/img/Mclintock.avi",
      "backdropUrl": "https://archive.org/services/img/Mclintock.avi",
      "rating": 7.8,
      "genres": [
        "Comedy"
      ],
      "streamUrl": "https://dn710705.ca.archive.org/0/items/Mclintock.avi/Mclintock.mp4",
      "format": "mp4",
      "qualityLabel": "720p",
      "fileSizeBytes": 787933037,
      "durationSeconds": 7595,
      "subtitleUrl": null,
      "attributionText": "Internet Archive (Public Domain / Open License)"
    },
    {
      "externalRef": "ia-movie:The_General_Buster_Keaton",
      "sourceSite": "Internet Archive",
      "title": "The General",
      "overview": 'A great Buster Keaton silent movie. In 1862, after spies steal his locomotive, "The General", he wages a one-man battle to recover it. The copies previously uploaded here were either incomplete or too blurry. I hope that this copy will be more satisfactory.',
      "releaseYear": 1926,
      "runtimeMinutes": 79,
      "language": "en",
      "posterUrl": "https://archive.org/services/img/The_General_Buster_Keaton",
      "backdropUrl": "https://archive.org/services/img/The_General_Buster_Keaton",
      "rating": 7.8,
      "genres": [
        "Comedy"
      ],
      "streamUrl": "https://dn721803.ca.archive.org/0/items/The_General_Buster_Keaton/The_General.mp4",
      "format": "mp4",
      "qualityLabel": "720p",
      "fileSizeBytes": 412400222,
      "durationSeconds": 4724,
      "subtitleUrl": null,
      "attributionText": "Internet Archive (Public Domain / Open License)"
    },
    {
      "externalRef": "ia-movie:his_girl_friday",
      "sourceSite": "Internet Archive",
      "title": "His Girl Friday",
      "overview": "Hilarious romantic comedy starring Cary Grant and Rosalind Russell. Russell is rough and tumble reporter looking to get out of the news racket by marrying and becoming a house wife after her divorce from newspaper publisher Grant. Just when she is about to leave town with her husband-to-be the still lovesick Grant drafts her to cover one final breaking news sensation. Along with plenty of laughs and fast paced dialog this film provides a witty and cynical look at news business. There is a slight audio sync problem in the first couple minutes of the film. It is present on the source medium and ",
      "releaseYear": 1940,
      "runtimeMinutes": 92,
      "language": "en",
      "posterUrl": "https://archive.org/services/img/his_girl_friday",
      "backdropUrl": "https://archive.org/services/img/his_girl_friday",
      "rating": 7.8,
      "genres": [
        "Comedy"
      ],
      "streamUrl": "https://dn721306.ca.archive.org/0/items/his_girl_friday/his_girl_friday.mp4",
      "format": "mp4",
      "qualityLabel": "720p",
      "fileSizeBytes": 575274912,
      "durationSeconds": 5505,
      "subtitleUrl": null,
      "attributionText": "Internet Archive (Public Domain / Open License)"
    },
    {
      "externalRef": "ia-movie:doa_ipod",
      "sourceSite": "Internet Archive",
      "title": "D.O.A.",
      "overview": "Acclaimed film noir story of man trying desperately to find who has given him a slow-acting fatal dose of radium.",
      "releaseYear": 1955,
      "runtimeMinutes": 83,
      "language": "en",
      "posterUrl": "https://archive.org/services/img/doa_ipod",
      "backdropUrl": "https://archive.org/services/img/doa_ipod",
      "rating": 7.8,
      "genres": [
        "Drama"
      ],
      "streamUrl": "https://dn711206.ca.archive.org/0/items/doa_ipod/doa.mp4",
      "format": "mp4",
      "qualityLabel": "720p",
      "fileSizeBytes": 420238760,
      "durationSeconds": 4990,
      "subtitleUrl": null,
      "attributionText": "Internet Archive (Public Domain / Open License)"
    },
    {
      "externalRef": "ia-movie:TheTerror",
      "sourceSite": "Internet Archive",
      "title": "The Terror",
      "overview": "A young officer in Napoleon's army pursues a mysterious woman to the castle of an elderly Baron where he discovers that she is the pawn of an old witch bent on driving the Baron to suicide.",
      "releaseYear": 1963,
      "runtimeMinutes": 79,
      "language": "en",
      "posterUrl": "https://archive.org/services/img/TheTerror",
      "backdropUrl": "https://archive.org/services/img/TheTerror",
      "rating": 7.8,
      "genres": [
        "Drama"
      ],
      "streamUrl": "https://dn710903.ca.archive.org/0/items/TheTerror/TheTerror.mp4",
      "format": "mp4",
      "qualityLabel": "720p",
      "fileSizeBytes": 494278662,
      "durationSeconds": 4743,
      "subtitleUrl": null,
      "attributionText": "Internet Archive (Public Domain / Open License)"
    },
    {
      "externalRef": "ia-movie:TheStranger_0",
      "sourceSite": "Internet Archive",
      "title": "The Stranger",
      "overview": "Set Connecticut after World War II, The Stranger is a cat and mouse game between Wilson (Edward G. Robinson), a member of the Allied War Crimes Commission and Franz Kindler (Orson Welles), a Nazi who has assumed the false identity of Dr. Charles Rankin. To complete his new intelligentsia disguise, Kindler marries Mary Longstreet, daughter of a Supreme Court justice.",
      "releaseYear": 1946,
      "runtimeMinutes": 91,
      "language": "en",
      "posterUrl": "https://archive.org/services/img/TheStranger_0",
      "backdropUrl": "https://archive.org/services/img/TheStranger_0",
      "rating": 7.8,
      "genres": [
        "Drama"
      ],
      "streamUrl": "https://dn720004.ca.archive.org/0/items/TheStranger_0/The_Stranger.mp4",
      "format": "mp4",
      "qualityLabel": "720p",
      "fileSizeBytes": 570456474,
      "durationSeconds": 5473,
      "subtitleUrl": null,
      "attributionText": "Internet Archive (Public Domain / Open License)"
    },
    {
      "externalRef": "ia-movie:Cyrano_DeBergerac",
      "sourceSite": "Internet Archive",
      "title": "Cyrano De Bergerac",
      "overview": "From: IMDb : France, 1640: Cyrano, the charismatic swordsman-poet with the absurd nose, hopelessly loves the beauteous Roxane; she, in turn, confesses to Cyrano her love for the handsome but tongue-tied Christian. The chivalrous Cyrano sets up with Christian an innocent deception, with tragic results. Much cut from the play, but dialogue not rewritten.",
      "releaseYear": 1950,
      "runtimeMinutes": 113,
      "language": "English",
      "posterUrl": "https://archive.org/services/img/Cyrano_DeBergerac",
      "backdropUrl": "https://archive.org/services/img/Cyrano_DeBergerac",
      "rating": 7.8,
      "genres": [
        "Drama"
      ],
      "streamUrl": "https://dn710306.ca.archive.org/0/items/Cyrano_DeBergerac/Cyrano_De_Bergerac.mp4",
      "format": "mp4",
      "qualityLabel": "720p",
      "fileSizeBytes": 703840279,
      "durationSeconds": 6773,
      "subtitleUrl": null,
      "attributionText": "Internet Archive (Public Domain / Open License)"
    },
    {
      "externalRef": "ia-movie:dressed_to_kill",
      "sourceSite": "Internet Archive",
      "title": "Dressed To Kill",
      "overview": "Aka 'Sherlock Holmes in Dressed To Kill' - features Basil Rathbone as Sherlock Holmes. You can find more information regarding this film on its IMDb page .",
      "releaseYear": 1946,
      "runtimeMinutes": 72,
      "language": "en",
      "posterUrl": "https://archive.org/services/img/dressed_to_kill",
      "backdropUrl": "https://archive.org/services/img/dressed_to_kill",
      "rating": 7.8,
      "genres": [
        "Drama"
      ],
      "streamUrl": "https://dn801201.us.archive.org/0/items/dressed_to_kill/dressed_to_kill.mp4",
      "format": "mp4",
      "qualityLabel": "720p",
      "fileSizeBytes": 447136720,
      "durationSeconds": 4291,
      "subtitleUrl": null,
      "attributionText": "Internet Archive (Public Domain / Open License)"
    },
    {
      "externalRef": "ia-movie:The_House_On_Haunted_Hill",
      "sourceSite": "Internet Archive",
      "title": "House on Haunted Hill",
      "overview": "An eccentric millionaire throws a party for his wife in a haunted house offering each guest $10,000 if they can make it through the night. Only there seem to be schemes at work beyond what the ghosts have planned. You can find out more about this movie on its IMDB page . You can download an AVI of this movie here . And this movie was featured on an episode of Frightmares the Series hosted on the Internet Archive here .",
      "releaseYear": 1959,
      "runtimeMinutes": 75,
      "language": "English",
      "posterUrl": "https://archive.org/services/img/The_House_On_Haunted_Hill",
      "backdropUrl": "https://archive.org/services/img/The_House_On_Haunted_Hill",
      "rating": 7.8,
      "genres": [
        "Thriller"
      ],
      "streamUrl": "https://dn711008.ca.archive.org/0/items/The_House_On_Haunted_Hill/The_House_On_Haunted_Hill.mp4",
      "format": "mp4",
      "qualityLabel": "720p",
      "fileSizeBytes": 467201749,
      "durationSeconds": 4483,
      "subtitleUrl": null,
      "attributionText": "Internet Archive (Public Domain / Open License)"
    },
    {
      "externalRef": "ia-movie:suddenly",
      "sourceSite": "Internet Archive",
      "title": "Suddenly",
      "overview": '"Three gunmen, who have been hired to assassinate the President, hold a family hostage while waiting for their target. Interesting B film which focuses on psychopathic killer well-portrayed against type by Frank Sinatra." - noir expert Spencer Selby | Cast: Frank Sinatra, Sterling Hayden, James Gleason, Nancy Gates. 77 min.',
      "releaseYear": 1954,
      "runtimeMinutes": 76,
      "language": "en",
      "posterUrl": "https://archive.org/services/img/suddenly",
      "backdropUrl": "https://archive.org/services/img/suddenly",
      "rating": 7.8,
      "genres": [
        "Drama"
      ],
      "streamUrl": "https://dn710705.ca.archive.org/0/items/suddenly/suddenly.mp4",
      "format": "mp4",
      "qualityLabel": "720p",
      "fileSizeBytes": 472229483,
      "durationSeconds": 4534,
      "subtitleUrl": null,
      "attributionText": "Internet Archive (Public Domain / Open License)"
    },
    {
      "externalRef": "ia-movie:vietnam-travel-guide-hanoi-ha-long-bay-ho-chi-minh-1_202101",
      "sourceSite": "Internet Archive",
      "title": "Vietnam Travel Guide: Hanoi & Ha Long Bay",
      "overview": "ucontent player - halong- no sound",
      "releaseYear": null,
      "runtimeMinutes": 12,
      "language": "en",
      "posterUrl": "https://archive.org/services/img/vietnam-travel-guide-hanoi-ha-long-bay-ho-chi-minh-1_202101",
      "backdropUrl": "https://archive.org/services/img/vietnam-travel-guide-hanoi-ha-long-bay-ho-chi-minh-1_202101",
      "rating": 7.4,
      "genres": [
        "Drama"
      ],
      "streamUrl": "https://dn801202.us.archive.org/0/items/vietnam-travel-guide-hanoi-ha-long-bay-ho-chi-minh-1_202101/Vietnam%20Travel%20Guide_%20Hanoi%2C%20Ha%20Long%20Bay%2C%20Ho%20Chi%20Minh1.mp4",
      "format": "mp4",
      "qualityLabel": "720p",
      "fileSizeBytes": 28848351,
      "durationSeconds": 708,
      "subtitleUrl": null,
      "attributionText": "Internet Archive (Public Domain / Open License)"
    },
    {
      "externalRef": "ia-movie:vietnam-travel-guide-hanoi-ha-long-bay-ho-chi-minh_202012",
      "sourceSite": "Internet Archive",
      "title": "Vietnam Travel Guide: Ho Chi Minh & Coast",
      "overview": "content player 01",
      "releaseYear": null,
      "runtimeMinutes": 12,
      "language": "en",
      "posterUrl": "https://archive.org/services/img/vietnam-travel-guide-hanoi-ha-long-bay-ho-chi-minh_202012",
      "backdropUrl": "https://archive.org/services/img/vietnam-travel-guide-hanoi-ha-long-bay-ho-chi-minh_202012",
      "rating": 7.4,
      "genres": [
        "Drama"
      ],
      "streamUrl": "https://dn600202.us.archive.org/0/items/vietnam-travel-guide-hanoi-ha-long-bay-ho-chi-minh_202012/Vietnam%20Travel%20Guide_%20Hanoi%2C%20Ha%20Long%20Bay%2C%20Ho%20Chi%20Minh.mp4",
      "format": "mp4",
      "qualityLabel": "720p",
      "fileSizeBytes": 65458128,
      "durationSeconds": 708,
      "subtitleUrl": null,
      "attributionText": "Internet Archive (Public Domain / Open License)"
    },
    {
      "externalRef": "ia-movie:ElephantsDream",
      "sourceSite": "Internet Archive",
      "title": "Elephants Dream",
      "overview": 'From the official website : "Elephants Dream is the story of two strange characters exploring a capricious and seemingly infinite machine. The elder, Proog, acts as a tour-guide and protector, happily showing off the sights and dangers of the machine to his initially curious but increasingly skeptical protege Emo. As their journey unfolds we discover signs that the machine is not all Proog thinks it is, and his guiding takes on a more desperate aspect. Elephants Dream is the world\u2019s first open movie, made entirely with open source graphics software such as Blender, and with all production file',
      "releaseYear": 2006,
      "runtimeMinutes": 11,
      "language": "English",
      "posterUrl": "https://archive.org/services/img/ElephantsDream",
      "backdropUrl": "https://archive.org/services/img/ElephantsDream",
      "rating": 7.4,
      "genres": [
        "Animation"
      ],
      "streamUrl": "https://dn600306.us.archive.org/0/items/ElephantsDream/ed_1024_512kb.mp4",
      "format": "mp4",
      "qualityLabel": "720p",
      "fileSizeBytes": 47065346,
      "durationSeconds": 654,
      "subtitleUrl": null,
      "attributionText": "Internet Archive (Public Domain / Open License)"
    },
    {
      "externalRef": "nasa:GSFC_20170515_Sunglints_m12600",
      "sourceSite": "NASA Archive",
      "title": "EPIC Observations of Ice in Earth's Atmosphere, from a Million Miles Away",
      "overview": "Parked in space a million miles from Earth, the Earth Polychromatic Imaging Camera (EPIC) onboard the Deep Space Climate Observatory (DSCOVR) captures glimmers of reflected sunlight, evidence of ice crystals in the atmosphere.",
      "releaseYear": 2017,
      "runtimeMinutes": 12,
      "language": "en",
      "posterUrl": "https://images-assets.nasa.gov/video/GSFC_20170515_Sunglints_m12600/GSFC_20170515_Sunglints_m12600~large.jpg",
      "backdropUrl": "https://images-assets.nasa.gov/video/GSFC_20170515_Sunglints_m12600/GSFC_20170515_Sunglints_m12600~large.jpg",
      "rating": 8,
      "genres": [
        "Documentary",
        "Sci-Fi"
      ],
      "streamUrl": "https://images-assets.nasa.gov/video/GSFC_20170515_Sunglints_m12600/GSFC_20170515_Sunglints_m12600~medium.mp4",
      "format": "mp4",
      "qualityLabel": "720p",
      "fileSizeBytes": 18662225,
      "durationSeconds": 720,
      "subtitleUrl": null,
      "attributionText": "NASA Image & Video Library (Public Domain)"
    },
    {
      "externalRef": "nasa:jsc2021m000225-VF_Russian_Trio_Returns_To_Earth_From_The_International_Space_Station",
      "sourceSite": "NASA Archive",
      "title": "Video File Russian Trio Returns To Earth From The International Space Station",
      "overview": "NASA public-domain documentary footage.",
      "releaseYear": 2021,
      "runtimeMinutes": 12,
      "language": "en",
      "posterUrl": "https://images-assets.nasa.gov/video/jsc2021m000225-VF_Russian_Trio_Returns_To_Earth_From_The_International_Space_Station/jsc2021m000225-VF_Russian_Trio_Returns_To_Earth_From_The_International_Space_Station~large.jpg",
      "backdropUrl": "https://images-assets.nasa.gov/video/jsc2021m000225-VF_Russian_Trio_Returns_To_Earth_From_The_International_Space_Station/jsc2021m000225-VF_Russian_Trio_Returns_To_Earth_From_The_International_Space_Station~large.jpg",
      "rating": 8,
      "genres": [
        "Documentary",
        "Sci-Fi"
      ],
      "streamUrl": "https://images-assets.nasa.gov/video/jsc2021m000225-VF_Russian_Trio_Returns_To_Earth_From_The_International_Space_Station/jsc2021m000225-VF_Russian_Trio_Returns_To_Earth_From_The_International_Space_Station~medium.mp4",
      "format": "mp4",
      "qualityLabel": "720p",
      "fileSizeBytes": 183401069,
      "durationSeconds": 720,
      "subtitleUrl": null,
      "attributionText": "NASA Image & Video Library (Public Domain)"
    },
    {
      "externalRef": "nasa:JPL-20201217-NISARs-0001-NISAR Mission Video",
      "sourceSite": "NASA Archive",
      "title": "NISAR Mission Video",
      "overview": "The joint U.S.-Indian NISAR satellite mission will use radar to observe a wide range of Earth processes, from the flow rates of glaciers and ice sheets to the dynamics of earthquakes and volcanos. NISAR can image Earth\u2019s land masses at night and through clouds and will allow scientists to see places that have otherwise been obscured. Despite the challenges of working during the Coronavirus pandemic, the science and engineering teams on both sides of the pond are determined to meet their mission objectives. The NASA-ISRO Synthetic Aperture Radar (NISAR) satellite mission NISAR is slated to laun",
      "releaseYear": 2020,
      "runtimeMinutes": 12,
      "language": "en",
      "posterUrl": "https://images-assets.nasa.gov/video/JPL-20201217-NISARs-0001-NISAR Mission Video/JPL-20201217-NISARs-0001-NISAR Mission Video~large.jpg",
      "backdropUrl": "https://images-assets.nasa.gov/video/JPL-20201217-NISARs-0001-NISAR Mission Video/JPL-20201217-NISARs-0001-NISAR Mission Video~large.jpg",
      "rating": 8,
      "genres": [
        "Documentary",
        "Sci-Fi"
      ],
      "streamUrl": "https://images-assets.nasa.gov/video/JPL-20201217-NISARs-0001-NISAR%20Mission%20Video/JPL-20201217-NISARs-0001-NISAR%20Mission%20Video~medium.mp4",
      "format": "mp4",
      "qualityLabel": "720p",
      "fileSizeBytes": 70812980,
      "durationSeconds": 720,
      "subtitleUrl": null,
      "attributionText": "NASA Image & Video Library (Public Domain)"
    },
    {
      "externalRef": "peertube:tube-langues-vivantes.apps.education.fr:7c1051f8-6066-4834-a5de-5839b445e8af",
      "sourceSite": "PeerTube Cinema",
      "title": "Short film : premi\xE8re Euro",
      "overview": "Short film from euro section.",
      "releaseYear": 2024,
      "runtimeMinutes": 2,
      "language": "en",
      "posterUrl": "https://sepiasearch.org/images-proxy/7jlEg0E69ckT1LfjwNlj_A/aHR0cHM6Ly90dWJlLWxhbmd1ZXMtdml2YW50ZXMuYXBwcy5lZHVjYXRpb24uZnIvbGF6eS1zdGF0aWMvdGh1bWJuYWlscy82MTczZjk2NC1mNzhkLTRhZDgtYWU0NS1kNGE3ZjI1ZjBhYzMuanBn",
      "backdropUrl": "https://sepiasearch.org/images-proxy/7jlEg0E69ckT1LfjwNlj_A/aHR0cHM6Ly90dWJlLWxhbmd1ZXMtdml2YW50ZXMuYXBwcy5lZHVjYXRpb24uZnIvbGF6eS1zdGF0aWMvdGh1bWJuYWlscy82MTczZjk2NC1mNzhkLTRhZDgtYWU0NS1kNGE3ZjI1ZjBhYzMuanBn",
      "rating": 7.5,
      "genres": [
        "Animation"
      ],
      "streamUrl": "https://tube-langues-vivantes.apps.education.fr/static/web-videos/ed468eb2-9978-4f0a-b5f7-ba7f53213a05-1080.mp4",
      "format": "mp4",
      "qualityLabel": "720p",
      "fileSizeBytes": 57203973,
      "durationSeconds": 134,
      "subtitleUrl": null,
      "attributionText": "PeerTube (tube-langues-vivantes.apps.education.fr) Open Stream"
    },
    {
      "externalRef": "peertube:makertube.net:c26f69c6-119e-404d-89e6-7d259a52b417",
      "sourceSite": "PeerTube Cinema",
      "title": "Short film - The Spark (making of)",
      "overview": "https://wolfstudio.io/films/the_spark/",
      "releaseYear": 2024,
      "runtimeMinutes": 3,
      "language": "en",
      "posterUrl": "https://sepiasearch.org/images-proxy/HW3TIYeQsBTct7twvwhdLQ/aHR0cHM6Ly9tYWtlcnR1YmUubmV0L2xhenktc3RhdGljL3RodW1ibmFpbHMvYjg5NTU1ZDEtNWE3Ni00YzljLWEwNTEtZmZkMzQ4Y2I2NmRmLmpwZw",
      "backdropUrl": "https://sepiasearch.org/images-proxy/HW3TIYeQsBTct7twvwhdLQ/aHR0cHM6Ly9tYWtlcnR1YmUubmV0L2xhenktc3RhdGljL3RodW1ibmFpbHMvYjg5NTU1ZDEtNWE3Ni00YzljLWEwNTEtZmZkMzQ4Y2I2NmRmLmpwZw",
      "rating": 7.5,
      "genres": [
        "Animation"
      ],
      "streamUrl": "https://media.makertube.net/streaming-playlists/hls/c26f69c6-119e-404d-89e6-7d259a52b417/1cfee618-05aa-4929-a316-cc2e33e86845-1080-fragmented.mp4",
      "format": "mp4",
      "qualityLabel": "720p",
      "fileSizeBytes": 62807237,
      "durationSeconds": 170,
      "subtitleUrl": null,
      "attributionText": "PeerTube (makertube.net) Open Stream"
    },
    {
      "externalRef": "peertube:video.tedomum.net:db097146-b991-471b-8ebf-ce578f94018f",
      "sourceSite": "PeerTube Cinema",
      "title": "Short film on social media stalking _ 'I follow you '- by Jonatan Etzler",
      "overview": "Anna bumps into Jesper on the morning train. She\u2019s never seen him before, but it turns out he knows everything about her. A short film about social media and surveillance in postmodern society. Anna croise Jesper dans le train du matin. Elle ne...",
      "releaseYear": 2023,
      "runtimeMinutes": 3,
      "language": "sv",
      "posterUrl": "https://sepiasearch.org/images-proxy/tVIM8L6b5qiVOk-EToH84Q/aHR0cHM6Ly92aWRlby50ZWRvbXVtLm5ldC9sYXp5LXN0YXRpYy90aHVtYm5haWxzLzkzZGZlZjk1LTYwOTYtNGU1Yi05YWI5LWIxYTE1OGY5YWQ4YS5qcGc",
      "backdropUrl": "https://sepiasearch.org/images-proxy/tVIM8L6b5qiVOk-EToH84Q/aHR0cHM6Ly92aWRlby50ZWRvbXVtLm5ldC9sYXp5LXN0YXRpYy90aHVtYm5haWxzLzkzZGZlZjk1LTYwOTYtNGU1Yi05YWI5LWIxYTE1OGY5YWQ4YS5qcGc",
      "rating": 7.5,
      "genres": [
        "Animation"
      ],
      "streamUrl": "https://peertube-playlist.cdn.tedomum.net/hls/db097146-b991-471b-8ebf-ce578f94018f/9540c829-a186-4466-aacc-6093df9663ef-1080-fragmented.mp4",
      "format": "mp4",
      "qualityLabel": "720p",
      "fileSizeBytes": 66362156,
      "durationSeconds": 197,
      "subtitleUrl": null,
      "attributionText": "PeerTube (video.tedomum.net) Open Stream"
    },
    {
      "externalRef": "peertube:makertube.net:263fbf3c-2818-4e57-a0f9-c687876410fe",
      "sourceSite": "PeerTube Cinema",
      "title": "Short film - Pebble (making of)",
      "overview": "https://wolfstudio.io/films/pebble/",
      "releaseYear": 2024,
      "runtimeMinutes": 4,
      "language": "en",
      "posterUrl": "https://sepiasearch.org/images-proxy/V69R1eU3T4KKXOjIaYrUvA/aHR0cHM6Ly9tYWtlcnR1YmUubmV0L2xhenktc3RhdGljL3RodW1ibmFpbHMvMWM4NjVhMzItZDgwOC00ZGM0LWE4ODQtZjEyNTFlZTJlNmZmLmpwZw",
      "backdropUrl": "https://sepiasearch.org/images-proxy/V69R1eU3T4KKXOjIaYrUvA/aHR0cHM6Ly9tYWtlcnR1YmUubmV0L2xhenktc3RhdGljL3RodW1ibmFpbHMvMWM4NjVhMzItZDgwOC00ZGM0LWE4ODQtZjEyNTFlZTJlNmZmLmpwZw",
      "rating": 7.5,
      "genres": [
        "Animation"
      ],
      "streamUrl": "https://media.makertube.net/streaming-playlists/hls/263fbf3c-2818-4e57-a0f9-c687876410fe/7265ffcd-e9e8-426e-a2a7-b9943cd02bcc-1080-fragmented.mp4",
      "format": "mp4",
      "qualityLabel": "720p",
      "fileSizeBytes": 73601643,
      "durationSeconds": 268,
      "subtitleUrl": null,
      "attributionText": "PeerTube (makertube.net) Open Stream"
    },
    {
      "externalRef": "ia-movie:fluxusfireplace",
      "sourceSite": "Internet Archive",
      "title": "Fluxus Fireplace",
      "overview": "Relax with Fluxus TV",
      "releaseYear": 2020,
      "runtimeMinutes": 24,
      "language": "eng",
      "posterUrl": "https://archive.org/services/img/fluxusfireplace",
      "backdropUrl": "https://archive.org/services/img/fluxusfireplace",
      "rating": 7.4,
      "genres": [
        "Drama"
      ],
      "streamUrl": "https://dn720001.ca.archive.org/0/items/fluxusfireplace/FluxusFireplace.mp4",
      "format": "mp4",
      "qualityLabel": "720p",
      "fileSizeBytes": 1264185596,
      "durationSeconds": 1422,
      "subtitleUrl": null,
      "attributionText": "Internet Archive (Public Domain / Open License)"
    },
    {
      "externalRef": "nasa:White House Briefing to Unveil Imagery from James Webb Space Telescope July 11 2022",
      "sourceSite": "NASA Archive",
      "title": "White House Briefing to Unveil Imagery from James Webb Space Telescope July 11 2022",
      "overview": "U.S. President Joe Biden and NASA Administrator Bill Nelson preview the first full-color image from NASA\u2019s James Webb Space Telescope, the highest-resolution image of the infrared universe in history in the South Court Auditorium in the Eisenhower Executive Office Building on the White House complex in Washington. Credit: White House",
      "releaseYear": 2022,
      "runtimeMinutes": 12,
      "language": "en",
      "posterUrl": "https://images-assets.nasa.gov/video/White House Briefing to Unveil Imagery from James Webb Space Telescope July 11 2022/White House Briefing to Unveil Imagery from James Webb Space Telescope July 11 2022~large.jpg",
      "backdropUrl": "https://images-assets.nasa.gov/video/White House Briefing to Unveil Imagery from James Webb Space Telescope July 11 2022/White House Briefing to Unveil Imagery from James Webb Space Telescope July 11 2022~large.jpg",
      "rating": 8,
      "genres": [
        "Documentary",
        "Sci-Fi"
      ],
      "streamUrl": "https://images-assets.nasa.gov/video/White%20House%20Briefing%20to%20Unveil%20Imagery%20from%20James%20Webb%20Space%20Telescope%20July%2011%202022/White%20House%20Briefing%20to%20Unveil%20Imagery%20from%20James%20Webb%20Space%20Telescope%20July%2011%202022~medium.mp4",
      "format": "mp4",
      "qualityLabel": "720p",
      "fileSizeBytes": 199011995,
      "durationSeconds": 720,
      "subtitleUrl": null,
      "attributionText": "NASA Image & Video Library (Public Domain)"
    },
    {
      "externalRef": "nasa:Mission_Overview_MASTER-h264",
      "sourceSite": "NASA Archive",
      "title": "The James Webb Space Telescope Mission Overview",
      "overview": "The James Webb Space Telescope is the largest, most powerful and most technologically challenging space telescope ever built. The Webb Telescope is so large; it must be folded like origami to fit inside its rocket fairing for the ride into space. Once in space, unfolding and readying Webb for science is a complex process that will take about six months. Webb is designed to see the most distant galaxies in the Universe and study how galaxies evolved over cosmic time. Webb will study planets orbiting other stars looking for the chemical signatures of the building blocks of life. Webb will also s",
      "releaseYear": 2020,
      "runtimeMinutes": 12,
      "language": "en",
      "posterUrl": "https://images-assets.nasa.gov/video/Mission_Overview_MASTER-h264/Mission_Overview_MASTER-h264~large.jpg",
      "backdropUrl": "https://images-assets.nasa.gov/video/Mission_Overview_MASTER-h264/Mission_Overview_MASTER-h264~large.jpg",
      "rating": 8,
      "genres": [
        "Documentary",
        "Sci-Fi"
      ],
      "streamUrl": "https://images-assets.nasa.gov/video/Mission_Overview_MASTER-h264/Mission_Overview_MASTER-h264~medium.mp4",
      "format": "mp4",
      "qualityLabel": "720p",
      "fileSizeBytes": 66181476,
      "durationSeconds": 720,
      "subtitleUrl": null,
      "attributionText": "NASA Image & Video Library (Public Domain)"
    },
    {
      "externalRef": "nasa:1511201_JWST_L-D_Apvd_Final",
      "sourceSite": "NASA Archive",
      "title": "Webb Telescope Launch and Deploy (12-minute)",
      "overview": "Produced and narrated 12-minute video showing the James Webb Space Telescope's launch and deploy process.",
      "releaseYear": 2019,
      "runtimeMinutes": 12,
      "language": "en",
      "posterUrl": "https://images-assets.nasa.gov/video/1511201_JWST_L-D_Apvd_Final/1511201_JWST_L-D_Apvd_Final~large.jpg",
      "backdropUrl": "https://images-assets.nasa.gov/video/1511201_JWST_L-D_Apvd_Final/1511201_JWST_L-D_Apvd_Final~large.jpg",
      "rating": 8,
      "genres": [
        "Documentary",
        "Sci-Fi"
      ],
      "streamUrl": "https://images-assets.nasa.gov/video/1511201_JWST_L-D_Apvd_Final/1511201_JWST_L-D_Apvd_Final~medium.mp4",
      "format": "mp4",
      "qualityLabel": "720p",
      "fileSizeBytes": 209552549,
      "durationSeconds": 720,
      "subtitleUrl": null,
      "attributionText": "NASA Image & Video Library (Public Domain)"
    },
    {
      "externalRef": "nasa:A Week of Deployments for the James Webb Space Telescope on This Week @NASA \u2013 January 7, 2022",
      "sourceSite": "NASA Archive",
      "title": "A Week of Deployments for the James Webb Space Telescope on This Week @NASA \u2013 January 7, 2022",
      "overview": "A week of deployments for the James Webb Space Telescope, another remarkable achievement for Hubble, and helping to improve launch safety \u2026 a few of the stories to tell you about \u2013 This Week at NASA!",
      "releaseYear": 2022,
      "runtimeMinutes": 12,
      "language": "en",
      "posterUrl": "https://images-assets.nasa.gov/video/A Week of Deployments for the James Webb Space Telescope on This Week @NASA \u2013 January 7, 2022/A Week of Deployments for the James Webb Space Telescope on This Week @NASA \u2013 January 7, 2022~large.jpg",
      "backdropUrl": "https://images-assets.nasa.gov/video/A Week of Deployments for the James Webb Space Telescope on This Week @NASA \u2013 January 7, 2022/A Week of Deployments for the James Webb Space Telescope on This Week @NASA \u2013 January 7, 2022~large.jpg",
      "rating": 8,
      "genres": [
        "Documentary",
        "Sci-Fi"
      ],
      "streamUrl": "https://images-assets.nasa.gov/video/A%20Week%20of%20Deployments%20for%20the%20James%20Webb%20Space%20Telescope%20on%20This%20Week%20@NASA%20%E2%80%93%20January%207,%202022/A%20Week%20of%20Deployments%20for%20the%20James%20Webb%20Space%20Telescope%20on%20This%20Week%20@NASA%20%E2%80%93%20January%207,%202022~medium.mp4",
      "format": "mp4",
      "qualityLabel": "720p",
      "fileSizeBytes": 64664698,
      "durationSeconds": 720,
      "subtitleUrl": null,
      "attributionText": "NASA Image & Video Library (Public Domain)"
    },
    {
      "externalRef": "nasa:First Images from the James Webb Space Telescope (Official NASA Highlights)",
      "sourceSite": "NASA Archive",
      "title": "First Images from the James Webb Space Telescope (Official NASA Highlights)",
      "overview": "Description: NASA revealed the first five full-color images and spectrographic data from the world's most powerful space telescope, the James Webb Space Telescope, a partnership with ESA (European Space Agency), and CSA (Canadian Space Agency). The world got its first look at the full capabilities of the mission at a live event streamed from the agency's Goddard Space Flight Center in Greenbelt, Maryland, on July 12, 2022. The event showcased these targets, which reveal the capabilities of all four of Webb\u2019s scientific instruments. - Carina Nebula: A landscape speckled with glittering stars an",
      "releaseYear": 2022,
      "runtimeMinutes": 12,
      "language": "en",
      "posterUrl": "https://images-assets.nasa.gov/video/First Images from the James Webb Space Telescope (Official NASA Highlights)/First Images from the James Webb Space Telescope (Official NASA Highlights)~large.jpg",
      "backdropUrl": "https://images-assets.nasa.gov/video/First Images from the James Webb Space Telescope (Official NASA Highlights)/First Images from the James Webb Space Telescope (Official NASA Highlights)~large.jpg",
      "rating": 8,
      "genres": [
        "Documentary",
        "Sci-Fi"
      ],
      "streamUrl": "https://images-assets.nasa.gov/video/First%20Images%20from%20the%20James%20Webb%20Space%20Telescope%20(Official%20NASA%20Highlights)/First%20Images%20from%20the%20James%20Webb%20Space%20Telescope%20(Official%20NASA%20Highlights)~medium.mp4",
      "format": "mp4",
      "qualityLabel": "720p",
      "fileSizeBytes": 55111980,
      "durationSeconds": 720,
      "subtitleUrl": null,
      "attributionText": "NASA Image & Video Library (Public Domain)"
    },
    {
      "externalRef": "peertube:peertube.hlpnet.dk:70fb8890-342e-472e-82c2-b3489f3565fe",
      "sourceSite": "PeerTube Cinema",
      "title": "Hammond Septet - De maan / The Moon / Der Mond",
      "overview": "Im Video ist ein deutscher Science-Fiction-Film aus dem Jahr 1937 zu sehen. Er schildert eine Fahrt um den Mond im Jahre 1963. Der leider nur kurze Film wurde aus dem schon gedrehten Material der deutschen Produktionen WELTRAUMSCHIFF 18 (Eduard vo...",
      "releaseYear": 2024,
      "runtimeMinutes": 3,
      "language": "en",
      "posterUrl": "https://sepiasearch.org/images-proxy/7buqyFsb1JUq5rvxP3BJyw/aHR0cHM6Ly9wZWVydHViZS5obHBuZXQuZGsvbGF6eS1zdGF0aWMvdGh1bWJuYWlscy8zMGZkZTE0NC03ZDYzLTRiZmMtYWI1NC00OWJjNjhiMjlkYjIuanBn",
      "backdropUrl": "https://sepiasearch.org/images-proxy/7buqyFsb1JUq5rvxP3BJyw/aHR0cHM6Ly9wZWVydHViZS5obHBuZXQuZGsvbGF6eS1zdGF0aWMvdGh1bWJuYWlscy8zMGZkZTE0NC03ZDYzLTRiZmMtYWI1NC00OWJjNjhiMjlkYjIuanBn",
      "rating": 7.5,
      "genres": [
        "Sci-Fi",
        "Documentary"
      ],
      "streamUrl": "https://peertube.hlpnet.dk/static/streaming-playlists/hls/70fb8890-342e-472e-82c2-b3489f3565fe/8bee66f4-1236-40e9-91de-a11628ec1fe4-480-fragmented.mp4",
      "format": "mp4",
      "qualityLabel": "720p",
      "fileSizeBytes": 15402978,
      "durationSeconds": 190,
      "subtitleUrl": null,
      "attributionText": "PeerTube (peertube.hlpnet.dk) Open Stream"
    },
    {
      "externalRef": "peertube:vod.newellijay.tv:54927582-62fa-45a5-8c6a-0b3df3b22331",
      "sourceSite": "PeerTube Cinema",
      "title": "Cat-Women of the Moon",
      "overview": `"Cat Women of the Moon" is a classic science fiction film released in 1953. The movie follows a group of astronauts who journey to the moon and discover a hidden society of beautiful and deadly cat women. As they explore the moon's surface, the as...`,
      "releaseYear": 2023,
      "runtimeMinutes": 64,
      "language": "en",
      "posterUrl": "https://sepiasearch.org/images-proxy/J2sGIWFvIyVFCqRnVqe0Cg/aHR0cHM6Ly92b2QubmV3ZWxsaWpheS50di9sYXp5LXN0YXRpYy90aHVtYm5haWxzLzQ5Yjg1OWZiLWYxNDQtNGNjOC1hNGJmLTFmNTBiMzk2NWQ4Mi5qcGc",
      "backdropUrl": "https://sepiasearch.org/images-proxy/J2sGIWFvIyVFCqRnVqe0Cg/aHR0cHM6Ly92b2QubmV3ZWxsaWpheS50di9sYXp5LXN0YXRpYy90aHVtYm5haWxzLzQ5Yjg1OWZiLWYxNDQtNGNjOC1hNGJmLTFmNTBiMzk2NWQ4Mi5qcGc",
      "rating": 7.5,
      "genres": [
        "Sci-Fi",
        "Documentary"
      ],
      "streamUrl": "https://vod.newellijay.tv/static/web-videos/459dfb5b-284b-4f95-8a4f-e0d82cc4330b-360.mp4",
      "format": "mp4",
      "qualityLabel": "720p",
      "fileSizeBytes": 228986312,
      "durationSeconds": 3824,
      "subtitleUrl": null,
      "attributionText": "PeerTube (vod.newellijay.tv) Open Stream"
    },
    {
      "externalRef": "peertube:communitymedia.video:30a8485b-5372-4718-be42-c366371be0e7",
      "sourceSite": "PeerTube Cinema",
      "title": "Ce Soir, Ce Soir, dans La Lune",
      "overview": "In 1902, Georges M\xE9li\xE8s released the silent science fiction film Le Voyage dans la Lune. In 1996, Smashing Pumpkins released the music video for Tonight, Tonight, which was heavily inspired by Le Voyage dans la Lune. In 2011, a color version o...",
      "releaseYear": 2025,
      "runtimeMinutes": 4,
      "language": "en",
      "posterUrl": "https://sepiasearch.org/images-proxy/2Ua4SFpYkv0AKjACV4G3IQ/aHR0cHM6Ly9jb21tdW5pdHltZWRpYS52aWRlby9sYXp5LXN0YXRpYy90aHVtYm5haWxzLzZiMTIyZDBkLTIwYjItNGQzNy1iMWQ4LWRhNTliNWQ2ZjAzNS5qcGc",
      "backdropUrl": "https://sepiasearch.org/images-proxy/2Ua4SFpYkv0AKjACV4G3IQ/aHR0cHM6Ly9jb21tdW5pdHltZWRpYS52aWRlby9sYXp5LXN0YXRpYy90aHVtYm5haWxzLzZiMTIyZDBkLTIwYjItNGQzNy1iMWQ4LWRhNTliNWQ2ZjAzNS5qcGc",
      "rating": 7.5,
      "genres": [
        "Sci-Fi",
        "Thriller",
        "Documentary"
      ],
      "streamUrl": "https://communitymedia.video/static/streaming-playlists/hls/30a8485b-5372-4718-be42-c366371be0e7/d3749d66-06b6-4819-9f2a-5f0a9cd43d95-1080-fragmented.mp4",
      "format": "mp4",
      "qualityLabel": "720p",
      "fileSizeBytes": 84397978,
      "durationSeconds": 247,
      "subtitleUrl": null,
      "attributionText": "PeerTube (communitymedia.video) Open Stream"
    },
    {
      "externalRef": "nasa:KSC-20200506-MH-JPL01-0001-Mars_2020_Perseverance_Rover_Lift-3249787",
      "sourceSite": "NASA Archive",
      "title": "Mars 2020 Perseverance Rover Lift Operations",
      "overview": "Mars 2020 Perseverance rover lift operations inside the Payload Hazardous Servicing Facility (PHSF).",
      "releaseYear": 2020,
      "runtimeMinutes": 12,
      "language": "en",
      "posterUrl": "https://images-assets.nasa.gov/video/KSC-20200506-MH-JPL01-0001-Mars_2020_Perseverance_Rover_Lift-3249787/KSC-20200506-MH-JPL01-0001-Mars_2020_Perseverance_Rover_Lift-3249787~large.jpg",
      "backdropUrl": "https://images-assets.nasa.gov/video/KSC-20200506-MH-JPL01-0001-Mars_2020_Perseverance_Rover_Lift-3249787/KSC-20200506-MH-JPL01-0001-Mars_2020_Perseverance_Rover_Lift-3249787~large.jpg",
      "rating": 8,
      "genres": [
        "Documentary",
        "Sci-Fi"
      ],
      "streamUrl": "https://images-assets.nasa.gov/video/KSC-20200506-MH-JPL01-0001-Mars_2020_Perseverance_Rover_Lift-3249787/KSC-20200506-MH-JPL01-0001-Mars_2020_Perseverance_Rover_Lift-3249787~medium.mp4",
      "format": "mp4",
      "qualityLabel": "720p",
      "fileSizeBytes": 12323785,
      "durationSeconds": 720,
      "subtitleUrl": null,
      "attributionText": "NASA Image & Video Library (Public Domain)"
    },
    {
      "externalRef": "nasa:KSC-20200408-MH-JPL01-0001-Mars_2020_Rover_Mass_Properties_Test_in_PHSF-3248264",
      "sourceSite": "NASA Archive",
      "title": "Mars 2020 Perseverance Rover Mass Properties Test",
      "overview": "Mars 2020 Perseverance Rover Mass Properties Test in the Payload Hazardous Servicing Facility (PHSF).",
      "releaseYear": 2020,
      "runtimeMinutes": 12,
      "language": "en",
      "posterUrl": "https://images-assets.nasa.gov/video/KSC-20200408-MH-JPL01-0001-Mars_2020_Rover_Mass_Properties_Test_in_PHSF-3248264/KSC-20200408-MH-JPL01-0001-Mars_2020_Rover_Mass_Properties_Test_in_PHSF-3248264~large.jpg",
      "backdropUrl": "https://images-assets.nasa.gov/video/KSC-20200408-MH-JPL01-0001-Mars_2020_Rover_Mass_Properties_Test_in_PHSF-3248264/KSC-20200408-MH-JPL01-0001-Mars_2020_Rover_Mass_Properties_Test_in_PHSF-3248264~large.jpg",
      "rating": 8,
      "genres": [
        "Documentary",
        "Sci-Fi"
      ],
      "streamUrl": "https://images-assets.nasa.gov/video/KSC-20200408-MH-JPL01-0001-Mars_2020_Rover_Mass_Properties_Test_in_PHSF-3248264/KSC-20200408-MH-JPL01-0001-Mars_2020_Rover_Mass_Properties_Test_in_PHSF-3248264~medium.mp4",
      "format": "mp4",
      "qualityLabel": "720p",
      "fileSizeBytes": 16826741,
      "durationSeconds": 720,
      "subtitleUrl": null,
      "attributionText": "NASA Image & Video Library (Public Domain)"
    },
    {
      "externalRef": "nasa:JPL-20200727-M2020f-0003-Peseverance Mission Overview",
      "sourceSite": "NASA Archive",
      "title": "Mission Overview: NASA\u2019s Perseverance Mars Rover",
      "overview": "NASA's Mars 2020 Perseverance Rover is heading to the Red Planet to search for signs of ancient life, collect samples for future return to Earth and help pave the way for human exploration. The rover will carry with it several technology demonstrations including a helicopter, which will attempt humanity's first powered flight on another planet. Perseverance has a new set of science instruments and the ability to \u201Cself-drive\u201D on the Martian surface. The Perseverance rover is scheduled to launch from Space Launch Complex 41 at NASA\u2019s Kennedy Space Center as early as July 30. It is set to land at",
      "releaseYear": 2020,
      "runtimeMinutes": 12,
      "language": "en",
      "posterUrl": "https://images-assets.nasa.gov/video/JPL-20200727-M2020f-0003-Peseverance Mission Overview/JPL-20200727-M2020f-0003-Peseverance Mission Overview~large.jpg",
      "backdropUrl": "https://images-assets.nasa.gov/video/JPL-20200727-M2020f-0003-Peseverance Mission Overview/JPL-20200727-M2020f-0003-Peseverance Mission Overview~large.jpg",
      "rating": 8,
      "genres": [
        "Documentary",
        "Sci-Fi"
      ],
      "streamUrl": "https://images-assets.nasa.gov/video/JPL-20200727-M2020f-0003-Peseverance%20Mission%20Overview/JPL-20200727-M2020f-0003-Peseverance%20Mission%20Overview~medium.mp4",
      "format": "mp4",
      "qualityLabel": "720p",
      "fileSizeBytes": 51590895,
      "durationSeconds": 720,
      "subtitleUrl": null,
      "attributionText": "NASA Image & Video Library (Public Domain)"
    },
    {
      "externalRef": "nasa:JPL-20210218-M2020f-0003-Perseverance Landing Wrap v2",
      "sourceSite": "NASA Archive",
      "title": "NASA's Perseverance Rover Lands Successfully on Mars",
      "overview": "After a seven-month-long journey, NASA\u2019s Perseverance Rover successfully touched down on the Red Planet on Feb. 18, 2021. Mission controllers at NASA's Jet Propulsion Laboratory in Southern California celebrate landing NASA's fifth -- and most ambitious -- rover on Mars. A key objective for Perseverance\u2019s mission on Mars is astrobiology, including the search for signs of ancient microbial life. The rover will characterize the planet\u2019s geology and past climate, pave the way for human exploration of the Red Planet, and be the first mission to collect and cache Martian rock and regolith. Also fly",
      "releaseYear": 2021,
      "runtimeMinutes": 12,
      "language": "en",
      "posterUrl": "https://images-assets.nasa.gov/video/JPL-20210218-M2020f-0003-Perseverance Landing Wrap v2/JPL-20210218-M2020f-0003-Perseverance Landing Wrap v2~large.jpg",
      "backdropUrl": "https://images-assets.nasa.gov/video/JPL-20210218-M2020f-0003-Perseverance Landing Wrap v2/JPL-20210218-M2020f-0003-Perseverance Landing Wrap v2~large.jpg",
      "rating": 8,
      "genres": [
        "Documentary",
        "Sci-Fi"
      ],
      "streamUrl": "https://images-assets.nasa.gov/video/JPL-20210218-M2020f-0003-Perseverance%20Landing%20Wrap%20v2/JPL-20210218-M2020f-0003-Perseverance%20Landing%20Wrap%20v2~medium.mp4",
      "format": "mp4",
      "qualityLabel": "720p",
      "fileSizeBytes": 18099888,
      "durationSeconds": 720,
      "subtitleUrl": null,
      "attributionText": "NASA Image & Video Library (Public Domain)"
    },
    {
      "externalRef": "nasa:JPL-20220401-M2020f-0001-Puff Whir Zap New Sounds from Mars",
      "sourceSite": "NASA Archive",
      "title": "NASA\u2019s Perseverance Rover Captures Puff, Whir, Zap Sounds from Mars",
      "overview": "Listen closely to new sounds from Mars recorded by NASA\u2019s Perseverance Mars rover, including puffs and pings from a rover tool, light Martian wind, the whirring of the agency's Ingenuity Mars Helicopter, and laser zaps. Most of the sounds \u2013 best heard through headphones with the sound up \u2013 were recorded using the microphone belonging to Perseverance\u2019s SuperCam instrument, mounted on the head of the rover\u2019s mast. Other sounds, including the puffs and pings from the rover\u2019s Gaseous Dust Removal Tool, or gDRT, blowing shavings off rock faces, were recorded by another microphone mounted on the cha",
      "releaseYear": 2022,
      "runtimeMinutes": 12,
      "language": "en",
      "posterUrl": "https://images-assets.nasa.gov/video/JPL-20220401-M2020f-0001-Puff Whir Zap New Sounds from Mars/JPL-20220401-M2020f-0001-Puff Whir Zap New Sounds from Mars~large.jpg",
      "backdropUrl": "https://images-assets.nasa.gov/video/JPL-20220401-M2020f-0001-Puff Whir Zap New Sounds from Mars/JPL-20220401-M2020f-0001-Puff Whir Zap New Sounds from Mars~large.jpg",
      "rating": 8,
      "genres": [
        "Documentary",
        "Sci-Fi"
      ],
      "streamUrl": "https://images-assets.nasa.gov/video/JPL-20220401-M2020f-0001-Puff%20Whir%20Zap%20New%20Sounds%20from%20Mars/JPL-20220401-M2020f-0001-Puff%20Whir%20Zap%20New%20Sounds%20from%20Mars~medium.mp4",
      "format": "mp4",
      "qualityLabel": "720p",
      "fileSizeBytes": 25075769,
      "durationSeconds": 720,
      "subtitleUrl": null,
      "attributionText": "NASA Image & Video Library (Public Domain)"
    },
    {
      "externalRef": "peertube:peertube.dngr.us:cc383884-7aa3-44c5-a0fc-7bdc2a7daf5b",
      "sourceSite": "PeerTube Cinema",
      "title": '" THE PROMISE OF PAKISTAN " 1960s DOCUMENTARY FILM KARACHI MOHENJO-DARO INDUS VALLEY',
      "overview": "This 1965 British documentary film looks at the development of the young modern nation-state and highlights some of the country\u2019s people, culture and events, cities, and regions. The film opens with footage of the snow-capped peaks of Pakistan\u2019s K...",
      "releaseYear": 2019,
      "runtimeMinutes": 29,
      "language": "en",
      "posterUrl": "https://sepiasearch.org/images-proxy/jx25yw6fBPZuQbUf53SMUQ/aHR0cHM6Ly9wZWVydHViZS5kbmdyLnVzL2xhenktc3RhdGljL3RodW1ibmFpbHMvYTMyMDM5NGYtOTA0Yy00OTQxLTg3ZmQtZDliMGZlNWE5YjcwLmpwZw",
      "backdropUrl": "https://sepiasearch.org/images-proxy/jx25yw6fBPZuQbUf53SMUQ/aHR0cHM6Ly9wZWVydHViZS5kbmdyLnVzL2xhenktc3RhdGljL3RodW1ibmFpbHMvYTMyMDM5NGYtOTA0Yy00OTQxLTg3ZmQtZDliMGZlNWE5YjcwLmpwZw",
      "rating": 7.5,
      "genres": [
        "Documentary"
      ],
      "streamUrl": "https://peertube.dngr.us/static/web-videos/a2f7c290-aa68-4677-bb6e-60f0171460dd-0.mp4",
      "format": "mp4",
      "qualityLabel": "720p",
      "fileSizeBytes": 41797663,
      "durationSeconds": 1727,
      "subtitleUrl": null,
      "attributionText": "PeerTube (peertube.dngr.us) Open Stream"
    },
    {
      "externalRef": "peertube:peertube.dngr.us:3887f3b9-1fd1-4a46-920b-4be71c1d2227",
      "sourceSite": "PeerTube Cinema",
      "title": '" THE GREAT WAR " 1956 WORLD WAR 1 DOCUMENTARY FILM WWI 1914-1918',
      "overview": 'This 1956 film about World War I was produced by NBC as part of the "Project Twenty" series. The music was written by Robert Russell Bennett and narrated by Alexander Scourby. German soldiers parade prior to WWI. Kaiser Wilhelm II is greeted by E...',
      "releaseYear": 2019,
      "runtimeMinutes": 52,
      "language": "en",
      "posterUrl": "https://sepiasearch.org/images-proxy/S-cN4WwhCNprmxfcAwhm5A/aHR0cHM6Ly9wZWVydHViZS5kbmdyLnVzL2xhenktc3RhdGljL3RodW1ibmFpbHMvYzYwNWY4MDUtMWEzYy00Nzk5LWI4ZjMtNjA0MjZkOTNjYThlLmpwZw",
      "backdropUrl": "https://sepiasearch.org/images-proxy/S-cN4WwhCNprmxfcAwhm5A/aHR0cHM6Ly9wZWVydHViZS5kbmdyLnVzL2xhenktc3RhdGljL3RodW1ibmFpbHMvYzYwNWY4MDUtMWEzYy00Nzk5LWI4ZjMtNjA0MjZkOTNjYThlLmpwZw",
      "rating": 7.5,
      "genres": [
        "Documentary"
      ],
      "streamUrl": "https://peertube.dngr.us/static/web-videos/f67bba92-7b44-4710-80ce-ffb0e9fe4338-0.mp4",
      "format": "mp4",
      "qualityLabel": "720p",
      "fileSizeBytes": 37262966,
      "durationSeconds": 3143,
      "subtitleUrl": null,
      "attributionText": "PeerTube (peertube.dngr.us) Open Stream"
    },
    {
      "externalRef": "peertube:peertube.dngr.us:6e1d4e1c-a2b6-42bc-9e6e-8966fc9c14ef",
      "sourceSite": "PeerTube Cinema",
      "title": "1950s NATO - PRODUCED ICELAND DOCUMENTARY FILM REYKJAVIK",
      "overview": "This short documentary from the 1950s NATO-produced The Atlantic Community film series focuses on the island nation of Iceland. The film touches on various aspects of life in Iceland, including the terrain, industries, and social life. The film op...",
      "releaseYear": 2018,
      "runtimeMinutes": 18,
      "language": "en",
      "posterUrl": "https://sepiasearch.org/images-proxy/pKoo32fxZTnWVAwzF8j7tg/aHR0cHM6Ly9wZWVydHViZS5kbmdyLnVzL2xhenktc3RhdGljL3RodW1ibmFpbHMvMDU4ZTkzY2YtMDMwOC00OTNiLTljMzktM2ZkNDlhZGUzZjI2LmpwZw",
      "backdropUrl": "https://sepiasearch.org/images-proxy/pKoo32fxZTnWVAwzF8j7tg/aHR0cHM6Ly9wZWVydHViZS5kbmdyLnVzL2xhenktc3RhdGljL3RodW1ibmFpbHMvMDU4ZTkzY2YtMDMwOC00OTNiLTljMzktM2ZkNDlhZGUzZjI2LmpwZw",
      "rating": 7.5,
      "genres": [
        "Documentary"
      ],
      "streamUrl": "https://peertube.dngr.us/static/web-videos/dfbba2f5-cf58-4667-baa0-b5cea54ee03d-0.mp4",
      "format": "mp4",
      "qualityLabel": "720p",
      "fileSizeBytes": 26212991,
      "durationSeconds": 1079,
      "subtitleUrl": null,
      "attributionText": "PeerTube (peertube.dngr.us) Open Stream"
    },
    {
      "externalRef": "peertube:peertube.dngr.us:75de92e8-2531-47a8-b297-d4be2f60436e",
      "sourceSite": "PeerTube Cinema",
      "title": '1950s SIOUX INDIAN DOCUMENTARY FILM "FALLEN EAGLE"',
      "overview": "FALLEN EAGLE is a 1950s short film produced in cooperation with the U.S. Office of Indian Affairs and the Department of Parks. It was written and directed by Alan Shilin. The film is sponsored by the P. Lorillard Company, makers of Old Gold Cigare...",
      "releaseYear": 2017,
      "runtimeMinutes": 22,
      "language": "en",
      "posterUrl": "https://sepiasearch.org/images-proxy/bgo6GhMkDlQDLcNTNeWwZw/aHR0cHM6Ly9wZWVydHViZS5kbmdyLnVzL2xhenktc3RhdGljL3RodW1ibmFpbHMvNDA4OWIyOWItMzIwOS00OGY2LWI3MTItMWQ4NjlhODFkM2EwLmpwZw",
      "backdropUrl": "https://sepiasearch.org/images-proxy/bgo6GhMkDlQDLcNTNeWwZw/aHR0cHM6Ly9wZWVydHViZS5kbmdyLnVzL2xhenktc3RhdGljL3RodW1ibmFpbHMvNDA4OWIyOWItMzIwOS00OGY2LWI3MTItMWQ4NjlhODFkM2EwLmpwZw",
      "rating": 7.5,
      "genres": [
        "Documentary"
      ],
      "streamUrl": "https://peertube.dngr.us/static/web-videos/cf80d215-2bba-4e6e-b0af-908e3baa1bcf-0.mp4",
      "format": "mp4",
      "qualityLabel": "720p",
      "fileSizeBytes": 31465051,
      "durationSeconds": 1299,
      "subtitleUrl": null,
      "attributionText": "PeerTube (peertube.dngr.us) Open Stream"
    },
    {
      "externalRef": "peertube:peertube.dngr.us:df9e2178-3540-4aac-b584-26e097261488",
      "sourceSite": "PeerTube Cinema",
      "title": "BRITISH NORTH BORNEO 1937 DOCUMENTARY FILM BY MARTIN JOHNSON",
      "overview": "Osa Johnson presents Martin Johnson\u2019s last picture \u2014 \u201CBorneo\u201D \u2014 a 1937 film by the husband-and-wife team of documentary filmmakers captured during a trip to British North Borneo from 1935 to 1936. Narrated by Lowell Thomas, this piece opens with a...",
      "releaseYear": 2017,
      "runtimeMinutes": 17,
      "language": "en",
      "posterUrl": "https://sepiasearch.org/images-proxy/hee65qGPbsAbctFkHtPlAQ/aHR0cHM6Ly9wZWVydHViZS5kbmdyLnVzL2xhenktc3RhdGljL3RodW1ibmFpbHMvZDJhZWU5ZTAtYmI4OS00MDBiLTk4OTUtYzBlNTMzMTUxMDAyLmpwZw",
      "backdropUrl": "https://sepiasearch.org/images-proxy/hee65qGPbsAbctFkHtPlAQ/aHR0cHM6Ly9wZWVydHViZS5kbmdyLnVzL2xhenktc3RhdGljL3RodW1ibmFpbHMvZDJhZWU5ZTAtYmI4OS00MDBiLTk4OTUtYzBlNTMzMTUxMDAyLmpwZw",
      "rating": 7.5,
      "genres": [
        "Documentary"
      ],
      "streamUrl": "https://peertube.dngr.us/static/web-videos/37a9af2e-6540-46ff-8021-b066c831d645-0.mp4",
      "format": "mp4",
      "qualityLabel": "720p",
      "fileSizeBytes": 24270693,
      "durationSeconds": 1002,
      "subtitleUrl": null,
      "attributionText": "PeerTube (peertube.dngr.us) Open Stream"
    }
  ],
  "series": [
    {
      "externalRef": "ia-series:blues-clues-s-03-e-59-blues-big-musical-movie",
      "sourceSite": "Internet Archive TV",
      "title": "Blue's Clues - Full Series",
      "overview": "Blue is a puppy who puts her paw prints on three clues . Steve or Joe has to deduce the clues (with the help of off-screen children) to figure out what Blue wants to do.",
      "firstAirYear": 1996,
      "language": "eng",
      "posterUrl": "https://archive.org/services/img/blues-clues-s-03-e-59-blues-big-musical-movie",
      "backdropUrl": "https://archive.org/services/img/blues-clues-s-03-e-59-blues-big-musical-movie",
      "rating": 7.6,
      "genres": [
        "Drama"
      ],
      "episodes": [
        {
          "episodeNumber": 1,
          "title": "Blue's Clues S01E01 Snack Time",
          "overview": "Blue is a puppy who puts her paw prints on three clues . Steve or Joe has to deduce the clues (with the help of off-screen children) to figure out what Blue wants to do.",
          "runtimeMinutes": 25,
          "streamUrl": "https://dn790002.ca.archive.org/0/items/blues-clues-s-03-e-59-blues-big-musical-movie/Blue's%20Clues%20S01E01%20Snack%20Time.mp4",
          "format": "mp4",
          "fileSizeBytes": 78633285,
          "durationSeconds": 1474,
          "stillUrl": "https://archive.org/services/img/blues-clues-s-03-e-59-blues-big-musical-movie"
        },
        {
          "episodeNumber": 2,
          "title": "Blue's Clues S01E02 What Time is It For Blue",
          "overview": "Blue is a puppy who puts her paw prints on three clues . Steve or Joe has to deduce the clues (with the help of off-screen children) to figure out what Blue wants to do.",
          "runtimeMinutes": 25,
          "streamUrl": "https://archive.org/download/blues-clues-s-03-e-59-blues-big-musical-movie/Blue's%20Clues%20S01E02%20What%20Time%20is%20It%20For%20Blue.mp4",
          "format": "mp4",
          "fileSizeBytes": 73498814,
          "durationSeconds": 1471,
          "stillUrl": "https://archive.org/services/img/blues-clues-s-03-e-59-blues-big-musical-movie"
        },
        {
          "episodeNumber": 3,
          "title": "Blue's Clues S01E03 Mailbox's Birthday",
          "overview": "Blue is a puppy who puts her paw prints on three clues . Steve or Joe has to deduce the clues (with the help of off-screen children) to figure out what Blue wants to do.",
          "runtimeMinutes": 25,
          "streamUrl": "https://archive.org/download/blues-clues-s-03-e-59-blues-big-musical-movie/Blue's%20Clues%20S01E03%20Mailbox's%20Birthday.mp4",
          "format": "mp4",
          "fileSizeBytes": 79253683,
          "durationSeconds": 1471,
          "stillUrl": "https://archive.org/services/img/blues-clues-s-03-e-59-blues-big-musical-movie"
        },
        {
          "episodeNumber": 4,
          "title": "Blue's Clues S01E04 Blue's Story Time",
          "overview": "Blue is a puppy who puts her paw prints on three clues . Steve or Joe has to deduce the clues (with the help of off-screen children) to figure out what Blue wants to do.",
          "runtimeMinutes": 25,
          "streamUrl": "https://archive.org/download/blues-clues-s-03-e-59-blues-big-musical-movie/Blue's%20Clues%20S01E04%20Blue's%20Story%20Time.mp4",
          "format": "mp4",
          "fileSizeBytes": 82945551,
          "durationSeconds": 1471,
          "stillUrl": "https://archive.org/services/img/blues-clues-s-03-e-59-blues-big-musical-movie"
        },
        {
          "episodeNumber": 5,
          "title": "Blue's Clues S01E05 What Does Blue Need",
          "overview": "Blue is a puppy who puts her paw prints on three clues . Steve or Joe has to deduce the clues (with the help of off-screen children) to figure out what Blue wants to do.",
          "runtimeMinutes": 25,
          "streamUrl": "https://archive.org/download/blues-clues-s-03-e-59-blues-big-musical-movie/Blue's%20Clues%20S01E05%20What%20Does%20Blue%20Need.mp4",
          "format": "mp4",
          "fileSizeBytes": 73250173,
          "durationSeconds": 1471,
          "stillUrl": "https://archive.org/services/img/blues-clues-s-03-e-59-blues-big-musical-movie"
        },
        {
          "episodeNumber": 6,
          "title": "Blue's Clues S01E06 Blue's Favorite Song",
          "overview": "Blue is a puppy who puts her paw prints on three clues . Steve or Joe has to deduce the clues (with the help of off-screen children) to figure out what Blue wants to do.",
          "runtimeMinutes": 25,
          "streamUrl": "https://archive.org/download/blues-clues-s-03-e-59-blues-big-musical-movie/Blue's%20Clues%20S01E06%20Blue's%20Favorite%20Song.mp4",
          "format": "mp4",
          "fileSizeBytes": 35568857,
          "durationSeconds": 1471,
          "stillUrl": "https://archive.org/services/img/blues-clues-s-03-e-59-blues-big-musical-movie"
        },
        {
          "episodeNumber": 7,
          "title": "Blue's Clues S01E07 Adventures in Art",
          "overview": "Blue is a puppy who puts her paw prints on three clues . Steve or Joe has to deduce the clues (with the help of off-screen children) to figure out what Blue wants to do.",
          "runtimeMinutes": 25,
          "streamUrl": "https://archive.org/download/blues-clues-s-03-e-59-blues-big-musical-movie/Blue's%20Clues%20S01E07%20Adventures%20in%20Art.mp4",
          "format": "mp4",
          "fileSizeBytes": 75641712,
          "durationSeconds": 1471,
          "stillUrl": "https://archive.org/services/img/blues-clues-s-03-e-59-blues-big-musical-movie"
        },
        {
          "episodeNumber": 8,
          "title": "Blue's Clues S01E08 Blue Goes to the Beach",
          "overview": "Blue is a puppy who puts her paw prints on three clues . Steve or Joe has to deduce the clues (with the help of off-screen children) to figure out what Blue wants to do.",
          "runtimeMinutes": 25,
          "streamUrl": "https://archive.org/download/blues-clues-s-03-e-59-blues-big-musical-movie/Blue's%20Clues%20S01E08%20Blue%20Goes%20to%20the%20Beach.mp4",
          "format": "mp4",
          "fileSizeBytes": 78860160,
          "durationSeconds": 1471,
          "stillUrl": "https://archive.org/services/img/blues-clues-s-03-e-59-blues-big-musical-movie"
        },
        {
          "episodeNumber": 9,
          "title": "Blue's Clues S01E09 Pretend Time",
          "overview": "Blue is a puppy who puts her paw prints on three clues . Steve or Joe has to deduce the clues (with the help of off-screen children) to figure out what Blue wants to do.",
          "runtimeMinutes": 25,
          "streamUrl": "https://archive.org/download/blues-clues-s-03-e-59-blues-big-musical-movie/Blue's%20Clues%20S01E09%20Pretend%20Time.mp4",
          "format": "mp4",
          "fileSizeBytes": 78588199,
          "durationSeconds": 1471,
          "stillUrl": "https://archive.org/services/img/blues-clues-s-03-e-59-blues-big-musical-movie"
        },
        {
          "episodeNumber": 10,
          "title": "Blue's Clues S01E10 A Snowy Day",
          "overview": "Blue is a puppy who puts her paw prints on three clues . Steve or Joe has to deduce the clues (with the help of off-screen children) to figure out what Blue wants to do.",
          "runtimeMinutes": 25,
          "streamUrl": "https://archive.org/download/blues-clues-s-03-e-59-blues-big-musical-movie/Blue's%20Clues%20S01E10%20A%20Snowy%20Day.mp4",
          "format": "mp4",
          "fileSizeBytes": 88700916,
          "durationSeconds": 1471,
          "stillUrl": "https://archive.org/services/img/blues-clues-s-03-e-59-blues-big-musical-movie"
        },
        {
          "episodeNumber": 11,
          "title": "Blue's Clues S01E11 The Trying Game",
          "overview": "Blue is a puppy who puts her paw prints on three clues . Steve or Joe has to deduce the clues (with the help of off-screen children) to figure out what Blue wants to do.",
          "runtimeMinutes": 25,
          "streamUrl": "https://archive.org/download/blues-clues-s-03-e-59-blues-big-musical-movie/Blue's%20Clues%20S01E11%20The%20Trying%20Game.mp4",
          "format": "mp4",
          "fileSizeBytes": 76337014,
          "durationSeconds": 1471,
          "stillUrl": "https://archive.org/services/img/blues-clues-s-03-e-59-blues-big-musical-movie"
        },
        {
          "episodeNumber": 12,
          "title": "Blue's Clues S01E12 Blue Wants to Play a Game",
          "overview": "Blue is a puppy who puts her paw prints on three clues . Steve or Joe has to deduce the clues (with the help of off-screen children) to figure out what Blue wants to do.",
          "runtimeMinutes": 25,
          "streamUrl": "https://archive.org/download/blues-clues-s-03-e-59-blues-big-musical-movie/Blue's%20Clues%20S01E12%20Blue%20Wants%20to%20Play%20a%20Game.mp4",
          "format": "mp4",
          "fileSizeBytes": 77704379,
          "durationSeconds": 1471,
          "stillUrl": "https://archive.org/services/img/blues-clues-s-03-e-59-blues-big-musical-movie"
        }
      ]
    },
    {
      "externalRef": "ia-series:final-space_202209",
      "sourceSite": "Internet Archive TV",
      "title": "Final Space Complete Season 1-3 (2018-2021)",
      "overview": "Final Space is an adult animated space opera comedy drama television series created by Olan Rogers and developed by Rogers and David Sacks. The series involves an astronaut named Gary Goodspeed and his immensely powerful alien friend Mooncake, and focuses on their intergalactic adventures as they try to save the universe from certain doom. The series aired on TBS on February 26, 2018. It then moved to Cartoon Network's late-night programming block, Adult Swim, started with the second season on June 24, 2019, followed by the third and final season on March 20, 2021. On September 10, 2021, Roger",
      "firstAirYear": null,
      "language": "en",
      "posterUrl": "https://archive.org/services/img/final-space_202209",
      "backdropUrl": "https://archive.org/services/img/final-space_202209",
      "rating": 7.6,
      "genres": [
        "Sci-Fi",
        "Thriller",
        "Animation"
      ],
      "episodes": [
        {
          "episodeNumber": 1,
          "title": "Final.Space.S01E01.1080p.BluRay.x265 RARBG",
          "overview": "Final Space is an adult animated space opera comedy drama television series created by Olan Rogers and developed by Rogers and David Sacks. The series involves an astronaut named Gary Goodspeed and his immensely powerful alien friend Mooncake, and focuses on their intergalactic adventures as they try to save the universe from certain doom. The series aired on TBS on February 26, 2018. It then moved to Cartoon Network's late-night programming block, Adult Swim, started with the second season on June 24, 2019, followed by the third and final season on March 20, 2021. On September 10, 2021, Roger",
          "runtimeMinutes": 21,
          "streamUrl": "https://dn720001.ca.archive.org/0/items/final-space_202209/Final.Space.S01.1080p.BluRay.x265-RARBG/Final.Space.S01E01.1080p.BluRay.x265-RARBG.mp4",
          "format": "mp4",
          "fileSizeBytes": 357621815,
          "durationSeconds": 1283,
          "stillUrl": "https://archive.org/services/img/final-space_202209"
        },
        {
          "episodeNumber": 2,
          "title": "Final.Space.S01E02.1080p.BluRay.x265 RARBG",
          "overview": "Final Space is an adult animated space opera comedy drama television series created by Olan Rogers and developed by Rogers and David Sacks. The series involves an astronaut named Gary Goodspeed and his immensely powerful alien friend Mooncake, and focuses on their intergalactic adventures as they try to save the universe from certain doom. The series aired on TBS on February 26, 2018. It then moved to Cartoon Network's late-night programming block, Adult Swim, started with the second season on June 24, 2019, followed by the third and final season on March 20, 2021. On September 10, 2021, Roger",
          "runtimeMinutes": 22,
          "streamUrl": "https://archive.org/download/final-space_202209/Final.Space.S01.1080p.BluRay.x265-RARBG/Final.Space.S01E02.1080p.BluRay.x265-RARBG.mp4",
          "format": "mp4",
          "fileSizeBytes": 366419596,
          "durationSeconds": 1314,
          "stillUrl": "https://archive.org/services/img/final-space_202209"
        },
        {
          "episodeNumber": 3,
          "title": "Final.Space.S01E03.1080p.BluRay.x265 RARBG",
          "overview": "Final Space is an adult animated space opera comedy drama television series created by Olan Rogers and developed by Rogers and David Sacks. The series involves an astronaut named Gary Goodspeed and his immensely powerful alien friend Mooncake, and focuses on their intergalactic adventures as they try to save the universe from certain doom. The series aired on TBS on February 26, 2018. It then moved to Cartoon Network's late-night programming block, Adult Swim, started with the second season on June 24, 2019, followed by the third and final season on March 20, 2021. On September 10, 2021, Roger",
          "runtimeMinutes": 22,
          "streamUrl": "https://archive.org/download/final-space_202209/Final.Space.S01.1080p.BluRay.x265-RARBG/Final.Space.S01E03.1080p.BluRay.x265-RARBG.mp4",
          "format": "mp4",
          "fileSizeBytes": 361621554,
          "durationSeconds": 1296,
          "stillUrl": "https://archive.org/services/img/final-space_202209"
        },
        {
          "episodeNumber": 4,
          "title": "Final.Space.S01E04.1080p.BluRay.x265 RARBG",
          "overview": "Final Space is an adult animated space opera comedy drama television series created by Olan Rogers and developed by Rogers and David Sacks. The series involves an astronaut named Gary Goodspeed and his immensely powerful alien friend Mooncake, and focuses on their intergalactic adventures as they try to save the universe from certain doom. The series aired on TBS on February 26, 2018. It then moved to Cartoon Network's late-night programming block, Adult Swim, started with the second season on June 24, 2019, followed by the third and final season on March 20, 2021. On September 10, 2021, Roger",
          "runtimeMinutes": 22,
          "streamUrl": "https://archive.org/download/final-space_202209/Final.Space.S01.1080p.BluRay.x265-RARBG/Final.Space.S01E04.1080p.BluRay.x265-RARBG.mp4",
          "format": "mp4",
          "fileSizeBytes": 360280505,
          "durationSeconds": 1292,
          "stillUrl": "https://archive.org/services/img/final-space_202209"
        },
        {
          "episodeNumber": 5,
          "title": "Final.Space.S01E05.1080p.BluRay.x265 RARBG",
          "overview": "Final Space is an adult animated space opera comedy drama television series created by Olan Rogers and developed by Rogers and David Sacks. The series involves an astronaut named Gary Goodspeed and his immensely powerful alien friend Mooncake, and focuses on their intergalactic adventures as they try to save the universe from certain doom. The series aired on TBS on February 26, 2018. It then moved to Cartoon Network's late-night programming block, Adult Swim, started with the second season on June 24, 2019, followed by the third and final season on March 20, 2021. On September 10, 2021, Roger",
          "runtimeMinutes": 22,
          "streamUrl": "https://archive.org/download/final-space_202209/Final.Space.S01.1080p.BluRay.x265-RARBG/Final.Space.S01E05.1080p.BluRay.x265-RARBG.mp4",
          "format": "mp4",
          "fileSizeBytes": 361090777,
          "durationSeconds": 1294,
          "stillUrl": "https://archive.org/services/img/final-space_202209"
        },
        {
          "episodeNumber": 6,
          "title": "Final.Space.S01E06.1080p.BluRay.x265 RARBG",
          "overview": "Final Space is an adult animated space opera comedy drama television series created by Olan Rogers and developed by Rogers and David Sacks. The series involves an astronaut named Gary Goodspeed and his immensely powerful alien friend Mooncake, and focuses on their intergalactic adventures as they try to save the universe from certain doom. The series aired on TBS on February 26, 2018. It then moved to Cartoon Network's late-night programming block, Adult Swim, started with the second season on June 24, 2019, followed by the third and final season on March 20, 2021. On September 10, 2021, Roger",
          "runtimeMinutes": 21,
          "streamUrl": "https://archive.org/download/final-space_202209/Final.Space.S01.1080p.BluRay.x265-RARBG/Final.Space.S01E06.1080p.BluRay.x265-RARBG.mp4",
          "format": "mp4",
          "fileSizeBytes": 357826440,
          "durationSeconds": 1283,
          "stillUrl": "https://archive.org/services/img/final-space_202209"
        },
        {
          "episodeNumber": 7,
          "title": "Final.Space.S01E07.1080p.BluRay.x265 RARBG",
          "overview": "Final Space is an adult animated space opera comedy drama television series created by Olan Rogers and developed by Rogers and David Sacks. The series involves an astronaut named Gary Goodspeed and his immensely powerful alien friend Mooncake, and focuses on their intergalactic adventures as they try to save the universe from certain doom. The series aired on TBS on February 26, 2018. It then moved to Cartoon Network's late-night programming block, Adult Swim, started with the second season on June 24, 2019, followed by the third and final season on March 20, 2021. On September 10, 2021, Roger",
          "runtimeMinutes": 22,
          "streamUrl": "https://archive.org/download/final-space_202209/Final.Space.S01.1080p.BluRay.x265-RARBG/Final.Space.S01E07.1080p.BluRay.x265-RARBG.mp4",
          "format": "mp4",
          "fileSizeBytes": 360417793,
          "durationSeconds": 1291,
          "stillUrl": "https://archive.org/services/img/final-space_202209"
        },
        {
          "episodeNumber": 8,
          "title": "Final.Space.S01E08.1080p.BluRay.x265 RARBG",
          "overview": "Final Space is an adult animated space opera comedy drama television series created by Olan Rogers and developed by Rogers and David Sacks. The series involves an astronaut named Gary Goodspeed and his immensely powerful alien friend Mooncake, and focuses on their intergalactic adventures as they try to save the universe from certain doom. The series aired on TBS on February 26, 2018. It then moved to Cartoon Network's late-night programming block, Adult Swim, started with the second season on June 24, 2019, followed by the third and final season on March 20, 2021. On September 10, 2021, Roger",
          "runtimeMinutes": 21,
          "streamUrl": "https://archive.org/download/final-space_202209/Final.Space.S01.1080p.BluRay.x265-RARBG/Final.Space.S01E08.1080p.BluRay.x265-RARBG.mp4",
          "format": "mp4",
          "fileSizeBytes": 359779850,
          "durationSeconds": 1289,
          "stillUrl": "https://archive.org/services/img/final-space_202209"
        },
        {
          "episodeNumber": 9,
          "title": "Final.Space.S01E09.1080p.BluRay.x265 RARBG",
          "overview": "Final Space is an adult animated space opera comedy drama television series created by Olan Rogers and developed by Rogers and David Sacks. The series involves an astronaut named Gary Goodspeed and his immensely powerful alien friend Mooncake, and focuses on their intergalactic adventures as they try to save the universe from certain doom. The series aired on TBS on February 26, 2018. It then moved to Cartoon Network's late-night programming block, Adult Swim, started with the second season on June 24, 2019, followed by the third and final season on March 20, 2021. On September 10, 2021, Roger",
          "runtimeMinutes": 21,
          "streamUrl": "https://archive.org/download/final-space_202209/Final.Space.S01.1080p.BluRay.x265-RARBG/Final.Space.S01E09.1080p.BluRay.x265-RARBG.mp4",
          "format": "mp4",
          "fileSizeBytes": 351024673,
          "durationSeconds": 1258,
          "stillUrl": "https://archive.org/services/img/final-space_202209"
        },
        {
          "episodeNumber": 10,
          "title": "Final.Space.S01E10.1080p.BluRay.x265 RARBG",
          "overview": "Final Space is an adult animated space opera comedy drama television series created by Olan Rogers and developed by Rogers and David Sacks. The series involves an astronaut named Gary Goodspeed and his immensely powerful alien friend Mooncake, and focuses on their intergalactic adventures as they try to save the universe from certain doom. The series aired on TBS on February 26, 2018. It then moved to Cartoon Network's late-night programming block, Adult Swim, started with the second season on June 24, 2019, followed by the third and final season on March 20, 2021. On September 10, 2021, Roger",
          "runtimeMinutes": 22,
          "streamUrl": "https://archive.org/download/final-space_202209/Final.Space.S01.1080p.BluRay.x265-RARBG/Final.Space.S01E10.1080p.BluRay.x265-RARBG.mp4",
          "format": "mp4",
          "fileSizeBytes": 363845836,
          "durationSeconds": 1305,
          "stillUrl": "https://archive.org/services/img/final-space_202209"
        },
        {
          "episodeNumber": 11,
          "title": "Final.Space.S02E01.1080p.BluRay.x265 RARBG",
          "overview": "Final Space is an adult animated space opera comedy drama television series created by Olan Rogers and developed by Rogers and David Sacks. The series involves an astronaut named Gary Goodspeed and his immensely powerful alien friend Mooncake, and focuses on their intergalactic adventures as they try to save the universe from certain doom. The series aired on TBS on February 26, 2018. It then moved to Cartoon Network's late-night programming block, Adult Swim, started with the second season on June 24, 2019, followed by the third and final season on March 20, 2021. On September 10, 2021, Roger",
          "runtimeMinutes": 22,
          "streamUrl": "https://archive.org/download/final-space_202209/Final.Space.S02.1080p.BluRay.x265-RARBG/Final.Space.S02E01.1080p.BluRay.x265-RARBG.mp4",
          "format": "mp4",
          "fileSizeBytes": 361979294,
          "durationSeconds": 1298,
          "stillUrl": "https://archive.org/services/img/final-space_202209"
        },
        {
          "episodeNumber": 12,
          "title": "Final.Space.S02E02.1080p.BluRay.x265 RARBG",
          "overview": "Final Space is an adult animated space opera comedy drama television series created by Olan Rogers and developed by Rogers and David Sacks. The series involves an astronaut named Gary Goodspeed and his immensely powerful alien friend Mooncake, and focuses on their intergalactic adventures as they try to save the universe from certain doom. The series aired on TBS on February 26, 2018. It then moved to Cartoon Network's late-night programming block, Adult Swim, started with the second season on June 24, 2019, followed by the third and final season on March 20, 2021. On September 10, 2021, Roger",
          "runtimeMinutes": 21,
          "streamUrl": "https://archive.org/download/final-space_202209/Final.Space.S02.1080p.BluRay.x265-RARBG/Final.Space.S02E02.1080p.BluRay.x265-RARBG.mp4",
          "format": "mp4",
          "fileSizeBytes": 353883237,
          "durationSeconds": 1268,
          "stillUrl": "https://archive.org/services/img/final-space_202209"
        }
      ]
    },
    {
      "externalRef": "ia-series:hazbin-hotel-s1",
      "sourceSite": "Internet Archive TV",
      "title": "Hazbin Hotel Season 1",
      "overview": "Ep 2 to 8 of Hazbin Hotel Pilot - https://www.youtube.com/watch?v=Zlmswo0S0e0 Ep. 1 - https://www.dailymotion.com/video/x8t0dw8",
      "firstAirYear": null,
      "language": "eng",
      "posterUrl": "https://archive.org/services/img/hazbin-hotel-s1",
      "backdropUrl": "https://archive.org/services/img/hazbin-hotel-s1",
      "rating": 7.6,
      "genres": [
        "Drama"
      ],
      "episodes": [
        {
          "episodeNumber": 1,
          "title": "Hazbin Hotel   Ep. 2",
          "overview": "Ep 2 to 8 of Hazbin Hotel Pilot - https://www.youtube.com/watch?v=Zlmswo0S0e0 Ep. 1 - https://www.dailymotion.com/video/x8t0dw8",
          "runtimeMinutes": 25,
          "streamUrl": "https://dn720005.ca.archive.org/0/items/hazbin-hotel-s1/Hazbin%20Hotel%20-%20Ep.%202.mp4",
          "format": "mp4",
          "fileSizeBytes": 140273634,
          "durationSeconds": 1472,
          "stillUrl": "https://archive.org/services/img/hazbin-hotel-s1"
        },
        {
          "episodeNumber": 2,
          "title": "Hazbin Hotel   Ep. 3",
          "overview": "Ep 2 to 8 of Hazbin Hotel Pilot - https://www.youtube.com/watch?v=Zlmswo0S0e0 Ep. 1 - https://www.dailymotion.com/video/x8t0dw8",
          "runtimeMinutes": 24,
          "streamUrl": "https://archive.org/download/hazbin-hotel-s1/Hazbin%20Hotel%20-%20Ep.%203.mp4",
          "format": "mp4",
          "fileSizeBytes": 140380187,
          "durationSeconds": 1468,
          "stillUrl": "https://archive.org/services/img/hazbin-hotel-s1"
        },
        {
          "episodeNumber": 3,
          "title": "Hazbin Hotel   Ep. 4",
          "overview": "Ep 2 to 8 of Hazbin Hotel Pilot - https://www.youtube.com/watch?v=Zlmswo0S0e0 Ep. 1 - https://www.dailymotion.com/video/x8t0dw8",
          "runtimeMinutes": 24,
          "streamUrl": "https://archive.org/download/hazbin-hotel-s1/Hazbin%20Hotel%20-%20Ep.%204.mp4",
          "format": "mp4",
          "fileSizeBytes": 140198156,
          "durationSeconds": 1466,
          "stillUrl": "https://archive.org/services/img/hazbin-hotel-s1"
        },
        {
          "episodeNumber": 4,
          "title": "Hazbin Hotel   Ep. 5",
          "overview": "Ep 2 to 8 of Hazbin Hotel Pilot - https://www.youtube.com/watch?v=Zlmswo0S0e0 Ep. 1 - https://www.dailymotion.com/video/x8t0dw8",
          "runtimeMinutes": 25,
          "streamUrl": "https://archive.org/download/hazbin-hotel-s1/Hazbin%20Hotel%20-%20Ep.%205.mp4",
          "format": "mp4",
          "fileSizeBytes": 1057549737,
          "durationSeconds": 1480,
          "stillUrl": "https://archive.org/services/img/hazbin-hotel-s1"
        },
        {
          "episodeNumber": 5,
          "title": "Hazbin Hotel   Ep. 6",
          "overview": "Ep 2 to 8 of Hazbin Hotel Pilot - https://www.youtube.com/watch?v=Zlmswo0S0e0 Ep. 1 - https://www.dailymotion.com/video/x8t0dw8",
          "runtimeMinutes": 25,
          "streamUrl": "https://archive.org/download/hazbin-hotel-s1/Hazbin%20Hotel%20-%20Ep.%206.mp4",
          "format": "mp4",
          "fileSizeBytes": 1052754624,
          "durationSeconds": 1483,
          "stillUrl": "https://archive.org/services/img/hazbin-hotel-s1"
        },
        {
          "episodeNumber": 6,
          "title": "Hazbin Hotel   Ep. 7",
          "overview": "Ep 2 to 8 of Hazbin Hotel Pilot - https://www.youtube.com/watch?v=Zlmswo0S0e0 Ep. 1 - https://www.dailymotion.com/video/x8t0dw8",
          "runtimeMinutes": 25,
          "streamUrl": "https://archive.org/download/hazbin-hotel-s1/Hazbin%20Hotel%20-%20Ep.%207.mp4",
          "format": "mp4",
          "fileSizeBytes": 142009479,
          "durationSeconds": 1482,
          "stillUrl": "https://archive.org/services/img/hazbin-hotel-s1"
        },
        {
          "episodeNumber": 7,
          "title": "Hazbin Hotel   Ep. 8",
          "overview": "Ep 2 to 8 of Hazbin Hotel Pilot - https://www.youtube.com/watch?v=Zlmswo0S0e0 Ep. 1 - https://www.dailymotion.com/video/x8t0dw8",
          "runtimeMinutes": 25,
          "streamUrl": "https://archive.org/download/hazbin-hotel-s1/Hazbin%20Hotel%20-%20Ep.%208.mp4",
          "format": "mp4",
          "fileSizeBytes": 141450110,
          "durationSeconds": 1488,
          "stillUrl": "https://archive.org/services/img/hazbin-hotel-s1"
        }
      ]
    },
    {
      "externalRef": "ia-series:get-smart",
      "sourceSite": "Internet Archive TV",
      "title": "Get Smart",
      "overview": "Get Smart",
      "firstAirYear": null,
      "language": "en",
      "posterUrl": "https://archive.org/services/img/get-smart",
      "backdropUrl": "https://archive.org/services/img/get-smart",
      "rating": 7.6,
      "genres": [
        "Drama"
      ],
      "episodes": [
        {
          "episodeNumber": 1,
          "title": "Get Smart S01E01 (Mr. Big)",
          "overview": "Get Smart",
          "runtimeMinutes": 26,
          "streamUrl": "https://dn800309.us.archive.org/0/items/get-smart/Get%20Smart%20S01E01%20(Mr.%20Big).mp4",
          "format": "mp4",
          "fileSizeBytes": 182697479,
          "durationSeconds": 1535,
          "stillUrl": "https://archive.org/services/img/get-smart"
        },
        {
          "episodeNumber": 2,
          "title": "Get Smart S01E02 (Diplomat's Daughter)",
          "overview": "Get Smart",
          "runtimeMinutes": 25,
          "streamUrl": "https://archive.org/download/get-smart/Get%20Smart%20S01E02%20(Diplomat's%20Daughter).mp4",
          "format": "mp4",
          "fileSizeBytes": 183004204,
          "durationSeconds": 1521,
          "stillUrl": "https://archive.org/services/img/get-smart"
        },
        {
          "episodeNumber": 3,
          "title": "Get Smart S01E03 (School Days)",
          "overview": "Get Smart",
          "runtimeMinutes": 25,
          "streamUrl": "https://archive.org/download/get-smart/Get%20Smart%20S01E03%20(School%20Days).mp4",
          "format": "mp4",
          "fileSizeBytes": 183012362,
          "durationSeconds": 1522,
          "stillUrl": "https://archive.org/services/img/get-smart"
        },
        {
          "episodeNumber": 4,
          "title": "Get Smart S01E04 (Our Man in Toyland)",
          "overview": "Get Smart",
          "runtimeMinutes": 25,
          "streamUrl": "https://archive.org/download/get-smart/Get%20Smart%20S01E04%20(Our%20Man%20in%20Toyland).mp4",
          "format": "mp4",
          "fileSizeBytes": 182981879,
          "durationSeconds": 1519,
          "stillUrl": "https://archive.org/services/img/get-smart"
        },
        {
          "episodeNumber": 5,
          "title": "Get Smart S01E05 (Now You See Him... Now You Don't)",
          "overview": "Get Smart",
          "runtimeMinutes": 25,
          "streamUrl": "https://archive.org/download/get-smart/Get%20Smart%20S01E05%20(Now%20You%20See%20Him...%20Now%20You%20Don't).mp4",
          "format": "mp4",
          "fileSizeBytes": 183061061,
          "durationSeconds": 1516,
          "stillUrl": "https://archive.org/services/img/get-smart"
        },
        {
          "episodeNumber": 6,
          "title": "Get Smart S01E06 (Washington 4, Indians 3)",
          "overview": "Get Smart",
          "runtimeMinutes": 25,
          "streamUrl": "https://archive.org/download/get-smart/Get%20Smart%20S01E06%20(Washington%204%2C%20Indians%203).mp4",
          "format": "mp4",
          "fileSizeBytes": 183069764,
          "durationSeconds": 1524,
          "stillUrl": "https://archive.org/services/img/get-smart"
        },
        {
          "episodeNumber": 7,
          "title": "Get Smart S01E07 (KAOS in CONTROL)",
          "overview": "Get Smart",
          "runtimeMinutes": 25,
          "streamUrl": "https://archive.org/download/get-smart/Get%20Smart%20S01E07%20(KAOS%20in%20CONTROL).mp4",
          "format": "mp4",
          "fileSizeBytes": 183043448,
          "durationSeconds": 1515,
          "stillUrl": "https://archive.org/services/img/get-smart"
        },
        {
          "episodeNumber": 8,
          "title": "Get Smart S01E08 (The Day Smart Turned Chicken)",
          "overview": "Get Smart",
          "runtimeMinutes": 25,
          "streamUrl": "https://archive.org/download/get-smart/Get%20Smart%20S01E08%20(The%20Day%20Smart%20Turned%20Chicken).mp4",
          "format": "mp4",
          "fileSizeBytes": 182838127,
          "durationSeconds": 1516,
          "stillUrl": "https://archive.org/services/img/get-smart"
        },
        {
          "episodeNumber": 9,
          "title": "Get Smart S01E09 (Satan Place)",
          "overview": "Get Smart",
          "runtimeMinutes": 25,
          "streamUrl": "https://archive.org/download/get-smart/Get%20Smart%20S01E09%20(Satan%20Place).mp4",
          "format": "mp4",
          "fileSizeBytes": 182928851,
          "durationSeconds": 1525,
          "stillUrl": "https://archive.org/services/img/get-smart"
        },
        {
          "episodeNumber": 10,
          "title": "Get Smart S01E10 (Our Man in Leotards)",
          "overview": "Get Smart",
          "runtimeMinutes": 25,
          "streamUrl": "https://archive.org/download/get-smart/Get%20Smart%20S01E10%20(Our%20Man%20in%20Leotards).mp4",
          "format": "mp4",
          "fileSizeBytes": 182857760,
          "durationSeconds": 1525,
          "stillUrl": "https://archive.org/services/img/get-smart"
        },
        {
          "episodeNumber": 11,
          "title": "Get Smart S01E11 (Too Many Chiefs)",
          "overview": "Get Smart",
          "runtimeMinutes": 25,
          "streamUrl": "https://archive.org/download/get-smart/Get%20Smart%20S01E11%20(Too%20Many%20Chiefs).mp4",
          "format": "mp4",
          "fileSizeBytes": 182979863,
          "durationSeconds": 1515,
          "stillUrl": "https://archive.org/services/img/get-smart"
        },
        {
          "episodeNumber": 12,
          "title": "Get Smart S01E12 (My Nephew the Spy)",
          "overview": "Get Smart",
          "runtimeMinutes": 25,
          "streamUrl": "https://archive.org/download/get-smart/Get%20Smart%20S01E12%20(My%20Nephew%20the%20Spy).mp4",
          "format": "mp4",
          "fileSizeBytes": 183004643,
          "durationSeconds": 1520,
          "stillUrl": "https://archive.org/services/img/get-smart"
        }
      ]
    },
    {
      "externalRef": "ia-series:GreenAcresCompleteSeries",
      "sourceSite": "Internet Archive TV",
      "title": "Green Acres Complete Series",
      "overview": "Green Acres is an American sitcom starring Eddie Albert and Eva Gabor as a couple who move from New York City to a country farm. Produced by Filmways as a sister show to Petticoat Junction, the series was first broadcast on CBS, from September 15, 1965, to April 27, 1971. Green Acres is about Oliver Wendell Douglas (Eddie Albert), an erudite New York City attorney, acting on his dream to be a farmer, and Lisa Douglas (Eva Gabor), his glamorous Hungarian wife, who is dragged unwillingly from an upscale Manhattan penthouse apartment and the city life she adores to a ramshackle farm. The theme tu",
      "firstAirYear": null,
      "language": "en",
      "posterUrl": "https://archive.org/services/img/GreenAcresCompleteSeries",
      "backdropUrl": "https://archive.org/services/img/GreenAcresCompleteSeries",
      "rating": 7.6,
      "genres": [
        "Drama"
      ],
      "episodes": [
        {
          "episodeNumber": 1,
          "title": "Green Acres   001   Oliver Buys A Farm",
          "overview": "Green Acres is an American sitcom starring Eddie Albert and Eva Gabor as a couple who move from New York City to a country farm. Produced by Filmways as a sister show to Petticoat Junction, the series was first broadcast on CBS, from September 15, 1965, to April 27, 1971. Green Acres is about Oliver Wendell Douglas (Eddie Albert), an erudite New York City attorney, acting on his dream to be a farmer, and Lisa Douglas (Eva Gabor), his glamorous Hungarian wife, who is dragged unwillingly from an upscale Manhattan penthouse apartment and the city life she adores to a ramshackle farm. The theme tu",
          "runtimeMinutes": 25,
          "streamUrl": "https://dn800302.us.archive.org/0/items/GreenAcresCompleteSeries/Green%20Acres%20Season%201/Green%20Acres%20-%20001%20-%20Oliver%20Buys%20A%20Farm.mp4",
          "format": "mp4",
          "fileSizeBytes": 158087036,
          "durationSeconds": 1520,
          "stillUrl": "https://archive.org/services/img/GreenAcresCompleteSeries"
        },
        {
          "episodeNumber": 2,
          "title": "Green Acres   002   Lisa's First Day on the Farm",
          "overview": "Green Acres is an American sitcom starring Eddie Albert and Eva Gabor as a couple who move from New York City to a country farm. Produced by Filmways as a sister show to Petticoat Junction, the series was first broadcast on CBS, from September 15, 1965, to April 27, 1971. Green Acres is about Oliver Wendell Douglas (Eddie Albert), an erudite New York City attorney, acting on his dream to be a farmer, and Lisa Douglas (Eva Gabor), his glamorous Hungarian wife, who is dragged unwillingly from an upscale Manhattan penthouse apartment and the city life she adores to a ramshackle farm. The theme tu",
          "runtimeMinutes": 26,
          "streamUrl": "https://archive.org/download/GreenAcresCompleteSeries/Green%20Acres%20Season%201/Green%20Acres%20-%20002%20-%20Lisa's%20First%20Day%20on%20the%20Farm.mp4",
          "format": "mp4",
          "fileSizeBytes": 159974089,
          "durationSeconds": 1538,
          "stillUrl": "https://archive.org/services/img/GreenAcresCompleteSeries"
        },
        {
          "episodeNumber": 3,
          "title": "Green Acres   003   The Decorator",
          "overview": "Green Acres is an American sitcom starring Eddie Albert and Eva Gabor as a couple who move from New York City to a country farm. Produced by Filmways as a sister show to Petticoat Junction, the series was first broadcast on CBS, from September 15, 1965, to April 27, 1971. Green Acres is about Oliver Wendell Douglas (Eddie Albert), an erudite New York City attorney, acting on his dream to be a farmer, and Lisa Douglas (Eva Gabor), his glamorous Hungarian wife, who is dragged unwillingly from an upscale Manhattan penthouse apartment and the city life she adores to a ramshackle farm. The theme tu",
          "runtimeMinutes": 27,
          "streamUrl": "https://archive.org/download/GreenAcresCompleteSeries/Green%20Acres%20Season%201/Green%20Acres%20-%20003%20-%20The%20Decorator.mp4",
          "format": "mp4",
          "fileSizeBytes": 166848462,
          "durationSeconds": 1612,
          "stillUrl": "https://archive.org/services/img/GreenAcresCompleteSeries"
        },
        {
          "episodeNumber": 4,
          "title": "Green Acres   004   The Best Laid Plans   (TV Rip)",
          "overview": "Green Acres is an American sitcom starring Eddie Albert and Eva Gabor as a couple who move from New York City to a country farm. Produced by Filmways as a sister show to Petticoat Junction, the series was first broadcast on CBS, from September 15, 1965, to April 27, 1971. Green Acres is about Oliver Wendell Douglas (Eddie Albert), an erudite New York City attorney, acting on his dream to be a farmer, and Lisa Douglas (Eva Gabor), his glamorous Hungarian wife, who is dragged unwillingly from an upscale Manhattan penthouse apartment and the city life she adores to a ramshackle farm. The theme tu",
          "runtimeMinutes": 22,
          "streamUrl": "https://archive.org/download/GreenAcresCompleteSeries/Green%20Acres%20Season%201/Green%20Acres%20-%20004%20-%20The%20Best%20Laid%20Plans%20-%20(TV%20Rip).mp4",
          "format": "mp4",
          "fileSizeBytes": 135096253,
          "durationSeconds": 1295,
          "stillUrl": "https://archive.org/services/img/GreenAcresCompleteSeries"
        },
        {
          "episodeNumber": 5,
          "title": "Green Acres   005   My Husband, The Rooster Renter",
          "overview": "Green Acres is an American sitcom starring Eddie Albert and Eva Gabor as a couple who move from New York City to a country farm. Produced by Filmways as a sister show to Petticoat Junction, the series was first broadcast on CBS, from September 15, 1965, to April 27, 1971. Green Acres is about Oliver Wendell Douglas (Eddie Albert), an erudite New York City attorney, acting on his dream to be a farmer, and Lisa Douglas (Eva Gabor), his glamorous Hungarian wife, who is dragged unwillingly from an upscale Manhattan penthouse apartment and the city life she adores to a ramshackle farm. The theme tu",
          "runtimeMinutes": 26,
          "streamUrl": "https://archive.org/download/GreenAcresCompleteSeries/Green%20Acres%20Season%201/Green%20Acres%20-%20005%20-%20My%20Husband%2C%20The%20Rooster%20Renter.mp4",
          "format": "mp4",
          "fileSizeBytes": 159936414,
          "durationSeconds": 1534,
          "stillUrl": "https://archive.org/services/img/GreenAcresCompleteSeries"
        },
        {
          "episodeNumber": 6,
          "title": "Green Acres   006   Furniture, Furniture, Who's Got the Furniture",
          "overview": "Green Acres is an American sitcom starring Eddie Albert and Eva Gabor as a couple who move from New York City to a country farm. Produced by Filmways as a sister show to Petticoat Junction, the series was first broadcast on CBS, from September 15, 1965, to April 27, 1971. Green Acres is about Oliver Wendell Douglas (Eddie Albert), an erudite New York City attorney, acting on his dream to be a farmer, and Lisa Douglas (Eva Gabor), his glamorous Hungarian wife, who is dragged unwillingly from an upscale Manhattan penthouse apartment and the city life she adores to a ramshackle farm. The theme tu",
          "runtimeMinutes": 25,
          "streamUrl": "https://archive.org/download/GreenAcresCompleteSeries/Green%20Acres%20Season%201/Green%20Acres%20-%20006%20-%20Furniture%2C%20Furniture%2C%20Who's%20Got%20the%20Furniture.mp4",
          "format": "mp4",
          "fileSizeBytes": 158618323,
          "durationSeconds": 1524,
          "stillUrl": "https://archive.org/services/img/GreenAcresCompleteSeries"
        },
        {
          "episodeNumber": 7,
          "title": "Green Acres   007   Neighborliness   (TV Rip)",
          "overview": "Green Acres is an American sitcom starring Eddie Albert and Eva Gabor as a couple who move from New York City to a country farm. Produced by Filmways as a sister show to Petticoat Junction, the series was first broadcast on CBS, from September 15, 1965, to April 27, 1971. Green Acres is about Oliver Wendell Douglas (Eddie Albert), an erudite New York City attorney, acting on his dream to be a farmer, and Lisa Douglas (Eva Gabor), his glamorous Hungarian wife, who is dragged unwillingly from an upscale Manhattan penthouse apartment and the city life she adores to a ramshackle farm. The theme tu",
          "runtimeMinutes": 22,
          "streamUrl": "https://archive.org/download/GreenAcresCompleteSeries/Green%20Acres%20Season%201/Green%20Acres%20-%20007%20-%20Neighborliness%20-%20(TV%20Rip).mp4",
          "format": "mp4",
          "fileSizeBytes": 135859023,
          "durationSeconds": 1303,
          "stillUrl": "https://archive.org/services/img/GreenAcresCompleteSeries"
        },
        {
          "episodeNumber": 8,
          "title": "Green Acres   008   Lisa, The Helpmate   (TV Rip)",
          "overview": "Green Acres is an American sitcom starring Eddie Albert and Eva Gabor as a couple who move from New York City to a country farm. Produced by Filmways as a sister show to Petticoat Junction, the series was first broadcast on CBS, from September 15, 1965, to April 27, 1971. Green Acres is about Oliver Wendell Douglas (Eddie Albert), an erudite New York City attorney, acting on his dream to be a farmer, and Lisa Douglas (Eva Gabor), his glamorous Hungarian wife, who is dragged unwillingly from an upscale Manhattan penthouse apartment and the city life she adores to a ramshackle farm. The theme tu",
          "runtimeMinutes": 22,
          "streamUrl": "https://archive.org/download/GreenAcresCompleteSeries/Green%20Acres%20Season%201/Green%20Acres%20-%20008%20-%20Lisa%2C%20The%20Helpmate%20-%20(TV%20Rip).mp4",
          "format": "mp4",
          "fileSizeBytes": 135667375,
          "durationSeconds": 1304,
          "stillUrl": "https://archive.org/services/img/GreenAcresCompleteSeries"
        },
        {
          "episodeNumber": 9,
          "title": "Green Acres   009   You Can't Plug In A 2 with a 6",
          "overview": "Green Acres is an American sitcom starring Eddie Albert and Eva Gabor as a couple who move from New York City to a country farm. Produced by Filmways as a sister show to Petticoat Junction, the series was first broadcast on CBS, from September 15, 1965, to April 27, 1971. Green Acres is about Oliver Wendell Douglas (Eddie Albert), an erudite New York City attorney, acting on his dream to be a farmer, and Lisa Douglas (Eva Gabor), his glamorous Hungarian wife, who is dragged unwillingly from an upscale Manhattan penthouse apartment and the city life she adores to a ramshackle farm. The theme tu",
          "runtimeMinutes": 25,
          "streamUrl": "https://archive.org/download/GreenAcresCompleteSeries/Green%20Acres%20Season%201/Green%20Acres%20-%20009%20-%20You%20Can't%20Plug%20In%20A%202%20with%20a%206.mp4",
          "format": "mp4",
          "fileSizeBytes": 158629920,
          "durationSeconds": 1524,
          "stillUrl": "https://archive.org/services/img/GreenAcresCompleteSeries"
        },
        {
          "episodeNumber": 10,
          "title": "Green Acres   010   Don't Call Us, We'll Call You",
          "overview": "Green Acres is an American sitcom starring Eddie Albert and Eva Gabor as a couple who move from New York City to a country farm. Produced by Filmways as a sister show to Petticoat Junction, the series was first broadcast on CBS, from September 15, 1965, to April 27, 1971. Green Acres is about Oliver Wendell Douglas (Eddie Albert), an erudite New York City attorney, acting on his dream to be a farmer, and Lisa Douglas (Eva Gabor), his glamorous Hungarian wife, who is dragged unwillingly from an upscale Manhattan penthouse apartment and the city life she adores to a ramshackle farm. The theme tu",
          "runtimeMinutes": 25,
          "streamUrl": "https://archive.org/download/GreenAcresCompleteSeries/Green%20Acres%20Season%201/Green%20Acres%20-%20010%20-%20Don't%20Call%20Us%2C%20We'll%20Call%20You.mp4",
          "format": "mp4",
          "fileSizeBytes": 157100251,
          "durationSeconds": 1508,
          "stillUrl": "https://archive.org/services/img/GreenAcresCompleteSeries"
        },
        {
          "episodeNumber": 11,
          "title": "Green Acres   011   Parity Begins At Home   (TV Rip)",
          "overview": "Green Acres is an American sitcom starring Eddie Albert and Eva Gabor as a couple who move from New York City to a country farm. Produced by Filmways as a sister show to Petticoat Junction, the series was first broadcast on CBS, from September 15, 1965, to April 27, 1971. Green Acres is about Oliver Wendell Douglas (Eddie Albert), an erudite New York City attorney, acting on his dream to be a farmer, and Lisa Douglas (Eva Gabor), his glamorous Hungarian wife, who is dragged unwillingly from an upscale Manhattan penthouse apartment and the city life she adores to a ramshackle farm. The theme tu",
          "runtimeMinutes": 21,
          "streamUrl": "https://archive.org/download/GreenAcresCompleteSeries/Green%20Acres%20Season%201/Green%20Acres%20-%20011%20-%20Parity%20Begins%20At%20Home%20-%20(TV%20Rip).mp4",
          "format": "mp4",
          "fileSizeBytes": 133993440,
          "durationSeconds": 1284,
          "stillUrl": "https://archive.org/services/img/GreenAcresCompleteSeries"
        },
        {
          "episodeNumber": 12,
          "title": "Green Acres   012   Lisa Has a Calf",
          "overview": "Green Acres is an American sitcom starring Eddie Albert and Eva Gabor as a couple who move from New York City to a country farm. Produced by Filmways as a sister show to Petticoat Junction, the series was first broadcast on CBS, from September 15, 1965, to April 27, 1971. Green Acres is about Oliver Wendell Douglas (Eddie Albert), an erudite New York City attorney, acting on his dream to be a farmer, and Lisa Douglas (Eva Gabor), his glamorous Hungarian wife, who is dragged unwillingly from an upscale Manhattan penthouse apartment and the city life she adores to a ramshackle farm. The theme tu",
          "runtimeMinutes": 25,
          "streamUrl": "https://archive.org/download/GreenAcresCompleteSeries/Green%20Acres%20Season%201/Green%20Acres%20-%20012%20-%20Lisa%20Has%20a%20Calf.mp4",
          "format": "mp4",
          "fileSizeBytes": 157806700,
          "durationSeconds": 1518,
          "stillUrl": "https://archive.org/services/img/GreenAcresCompleteSeries"
        }
      ]
    },
    {
      "externalRef": "ia-series:the-boondocks-complete",
      "sourceSite": "Internet Archive TV",
      "title": "The Boondocks (Complete Series)",
      "overview": "DVD & WEB rips of the Complete Boxset of the Boondocks, this will include the Special Features and commentary tracks. The video has been de-telecined to provide a better viewing experience than what is currently available on streaming services and Dolby Digital audio has been retained. If you have issues with playback, it is recommended to use a video player that can properly decode x264 10-bit video and AC3 audio or re-encode to 8-bit video or a more compatible audio format. Episodes are in HBO Max order. The initial motive for this was due to discovering the current streaming version being i",
      "firstAirYear": 2005,
      "language": "eng",
      "posterUrl": "https://archive.org/services/img/the-boondocks-complete",
      "backdropUrl": "https://archive.org/services/img/the-boondocks-complete",
      "rating": 7.6,
      "genres": [
        "Drama"
      ],
      "episodes": [
        {
          "episodeNumber": 1,
          "title": "A Writer's Perspective",
          "overview": "DVD & WEB rips of the Complete Boxset of the Boondocks, this will include the Special Features and commentary tracks. The video has been de-telecined to provide a better viewing experience than what is currently available on streaming services and Dolby Digital audio has been retained. If you have issues with playback, it is recommended to use a video player that can properly decode x264 10-bit video and AC3 audio or re-encode to 8-bit video or a more compatible audio format. Episodes are in HBO Max order. The initial motive for this was due to discovering the current streaming version being i",
          "runtimeMinutes": 6,
          "streamUrl": "https://dn721501.ca.archive.org/0/items/the-boondocks-complete/A%20Writer's%20Perspective.mp4",
          "format": "mp4",
          "fileSizeBytes": 35124039,
          "durationSeconds": 358,
          "stillUrl": "https://archive.org/services/img/the-boondocks-complete"
        },
        {
          "episodeNumber": 2,
          "title": "Animatic to Screen Comparisons (Season 3   Disc 1)",
          "overview": "DVD & WEB rips of the Complete Boxset of the Boondocks, this will include the Special Features and commentary tracks. The video has been de-telecined to provide a better viewing experience than what is currently available on streaming services and Dolby Digital audio has been retained. If you have issues with playback, it is recommended to use a video player that can properly decode x264 10-bit video and AC3 audio or re-encode to 8-bit video or a more compatible audio format. Episodes are in HBO Max order. The initial motive for this was due to discovering the current streaming version being i",
          "runtimeMinutes": 4,
          "streamUrl": "https://archive.org/download/the-boondocks-complete/Animatic%20to%20Screen%20Comparisons%20(Season%203%20-%20Disc%201).mp4",
          "format": "mp4",
          "fileSizeBytes": 25506071,
          "durationSeconds": 266,
          "stillUrl": "https://archive.org/services/img/the-boondocks-complete"
        },
        {
          "episodeNumber": 3,
          "title": "Animatic to Screen Comparisons (Season 3   Disc 3)",
          "overview": "DVD & WEB rips of the Complete Boxset of the Boondocks, this will include the Special Features and commentary tracks. The video has been de-telecined to provide a better viewing experience than what is currently available on streaming services and Dolby Digital audio has been retained. If you have issues with playback, it is recommended to use a video player that can properly decode x264 10-bit video and AC3 audio or re-encode to 8-bit video or a more compatible audio format. Episodes are in HBO Max order. The initial motive for this was due to discovering the current streaming version being i",
          "runtimeMinutes": 2,
          "streamUrl": "https://archive.org/download/the-boondocks-complete/Animatic%20to%20Screen%20Comparisons%20(Season%203%20-%20Disc%203).mp4",
          "format": "mp4",
          "fileSizeBytes": 11643165,
          "durationSeconds": 124,
          "stillUrl": "https://archive.org/services/img/the-boondocks-complete"
        },
        {
          "episodeNumber": 4,
          "title": "Behind the Boondocks",
          "overview": "DVD & WEB rips of the Complete Boxset of the Boondocks, this will include the Special Features and commentary tracks. The video has been de-telecined to provide a better viewing experience than what is currently available on streaming services and Dolby Digital audio has been retained. If you have issues with playback, it is recommended to use a video player that can properly decode x264 10-bit video and AC3 audio or re-encode to 8-bit video or a more compatible audio format. Episodes are in HBO Max order. The initial motive for this was due to discovering the current streaming version being i",
          "runtimeMinutes": 17,
          "streamUrl": "https://archive.org/download/the-boondocks-complete/Behind%20the%20Boondocks.mp4",
          "format": "mp4",
          "fileSizeBytes": 100385994,
          "durationSeconds": 1028,
          "stillUrl": "https://archive.org/services/img/the-boondocks-complete"
        },
        {
          "episodeNumber": 5,
          "title": "Behind the Scenes Featurette",
          "overview": "DVD & WEB rips of the Complete Boxset of the Boondocks, this will include the Special Features and commentary tracks. The video has been de-telecined to provide a better viewing experience than what is currently available on streaming services and Dolby Digital audio has been retained. If you have issues with playback, it is recommended to use a video player that can properly decode x264 10-bit video and AC3 audio or re-encode to 8-bit video or a more compatible audio format. Episodes are in HBO Max order. The initial motive for this was due to discovering the current streaming version being i",
          "runtimeMinutes": 21,
          "streamUrl": "https://archive.org/download/the-boondocks-complete/Behind%20the%20Scenes%20Featurette.mp4",
          "format": "mp4",
          "fileSizeBytes": 121549876,
          "durationSeconds": 1242,
          "stillUrl": "https://archive.org/services/img/the-boondocks-complete"
        },
        {
          "episodeNumber": 6,
          "title": "Boondocks Beats",
          "overview": "DVD & WEB rips of the Complete Boxset of the Boondocks, this will include the Special Features and commentary tracks. The video has been de-telecined to provide a better viewing experience than what is currently available on streaming services and Dolby Digital audio has been retained. If you have issues with playback, it is recommended to use a video player that can properly decode x264 10-bit video and AC3 audio or re-encode to 8-bit video or a more compatible audio format. Episodes are in HBO Max order. The initial motive for this was due to discovering the current streaming version being i",
          "runtimeMinutes": 11,
          "streamUrl": "https://archive.org/download/the-boondocks-complete/Boondocks%20Beats.mp4",
          "format": "mp4",
          "fileSizeBytes": 64041082,
          "durationSeconds": 657,
          "stillUrl": "https://archive.org/services/img/the-boondocks-complete"
        },
        {
          "episodeNumber": 7,
          "title": "Cedric Yarbrough & Gary Anthony Williams Host Season 3 (Introduction & Transition into Episode 1)",
          "overview": "DVD & WEB rips of the Complete Boxset of the Boondocks, this will include the Special Features and commentary tracks. The video has been de-telecined to provide a better viewing experience than what is currently available on streaming services and Dolby Digital audio has been retained. If you have issues with playback, it is recommended to use a video player that can properly decode x264 10-bit video and AC3 audio or re-encode to 8-bit video or a more compatible audio format. Episodes are in HBO Max order. The initial motive for this was due to discovering the current streaming version being i",
          "runtimeMinutes": 3,
          "streamUrl": "https://archive.org/download/the-boondocks-complete/Cedric%20Yarbrough%20%26%20Gary%20Anthony%20Williams%20Host%20Season%203%20(Introduction%20%26%20Transition%20into%20Episode%201).mp4",
          "format": "mp4",
          "fileSizeBytes": 16675498,
          "durationSeconds": 174,
          "stillUrl": "https://archive.org/services/img/the-boondocks-complete"
        },
        {
          "episodeNumber": 8,
          "title": "Cedric Yarbrough & Gary Anthony Williams Host Season 3 (Transition into Episode 11)",
          "overview": "DVD & WEB rips of the Complete Boxset of the Boondocks, this will include the Special Features and commentary tracks. The video has been de-telecined to provide a better viewing experience than what is currently available on streaming services and Dolby Digital audio has been retained. If you have issues with playback, it is recommended to use a video player that can properly decode x264 10-bit video and AC3 audio or re-encode to 8-bit video or a more compatible audio format. Episodes are in HBO Max order. The initial motive for this was due to discovering the current streaming version being i",
          "runtimeMinutes": 1,
          "streamUrl": "https://archive.org/download/the-boondocks-complete/Cedric%20Yarbrough%20%26%20Gary%20Anthony%20Williams%20Host%20Season%203%20(Transition%20into%20Episode%2011).mp4",
          "format": "mp4",
          "fileSizeBytes": 7490889,
          "durationSeconds": 76,
          "stillUrl": "https://archive.org/services/img/the-boondocks-complete"
        },
        {
          "episodeNumber": 9,
          "title": "Cedric Yarbrough & Gary Anthony Williams Host Season 3 (Wrap up Episode 1 & Transition into Episode 2)",
          "overview": "DVD & WEB rips of the Complete Boxset of the Boondocks, this will include the Special Features and commentary tracks. The video has been de-telecined to provide a better viewing experience than what is currently available on streaming services and Dolby Digital audio has been retained. If you have issues with playback, it is recommended to use a video player that can properly decode x264 10-bit video and AC3 audio or re-encode to 8-bit video or a more compatible audio format. Episodes are in HBO Max order. The initial motive for this was due to discovering the current streaming version being i",
          "runtimeMinutes": 2,
          "streamUrl": "https://archive.org/download/the-boondocks-complete/Cedric%20Yarbrough%20%26%20Gary%20Anthony%20Williams%20Host%20Season%203%20(Wrap-up%20Episode%201%20%26%20Transition%20into%20Episode%202).mp4",
          "format": "mp4",
          "fileSizeBytes": 12299127,
          "durationSeconds": 125,
          "stillUrl": "https://archive.org/services/img/the-boondocks-complete"
        },
        {
          "episodeNumber": 10,
          "title": "Cedric Yarbrough & Gary Anthony Williams Host Season 3 (Wrap up Episode 11 & Transition into Episode 12)",
          "overview": "DVD & WEB rips of the Complete Boxset of the Boondocks, this will include the Special Features and commentary tracks. The video has been de-telecined to provide a better viewing experience than what is currently available on streaming services and Dolby Digital audio has been retained. If you have issues with playback, it is recommended to use a video player that can properly decode x264 10-bit video and AC3 audio or re-encode to 8-bit video or a more compatible audio format. Episodes are in HBO Max order. The initial motive for this was due to discovering the current streaming version being i",
          "runtimeMinutes": 2,
          "streamUrl": "https://archive.org/download/the-boondocks-complete/Cedric%20Yarbrough%20%26%20Gary%20Anthony%20Williams%20Host%20Season%203%20(Wrap-up%20Episode%2011%20%26%20Transition%20into%20Episode%2012).mp4",
          "format": "mp4",
          "fileSizeBytes": 11712197,
          "durationSeconds": 116,
          "stillUrl": "https://archive.org/services/img/the-boondocks-complete"
        },
        {
          "episodeNumber": 11,
          "title": "Cedric Yarbrough & Gary Anthony Williams Host Season 3 (Wrap up Episode 12 & Transition into Episode 13)",
          "overview": "DVD & WEB rips of the Complete Boxset of the Boondocks, this will include the Special Features and commentary tracks. The video has been de-telecined to provide a better viewing experience than what is currently available on streaming services and Dolby Digital audio has been retained. If you have issues with playback, it is recommended to use a video player that can properly decode x264 10-bit video and AC3 audio or re-encode to 8-bit video or a more compatible audio format. Episodes are in HBO Max order. The initial motive for this was due to discovering the current streaming version being i",
          "runtimeMinutes": 3,
          "streamUrl": "https://archive.org/download/the-boondocks-complete/Cedric%20Yarbrough%20%26%20Gary%20Anthony%20Williams%20Host%20Season%203%20(Wrap-up%20Episode%2012%20%26%20Transition%20into%20Episode%2013).mp4",
          "format": "mp4",
          "fileSizeBytes": 15797100,
          "durationSeconds": 159,
          "stillUrl": "https://archive.org/services/img/the-boondocks-complete"
        },
        {
          "episodeNumber": 12,
          "title": "Cedric Yarbrough & Gary Anthony Williams Host Season 3 (Wrap up Episode 13 & Transition into Episode 14)",
          "overview": "DVD & WEB rips of the Complete Boxset of the Boondocks, this will include the Special Features and commentary tracks. The video has been de-telecined to provide a better viewing experience than what is currently available on streaming services and Dolby Digital audio has been retained. If you have issues with playback, it is recommended to use a video player that can properly decode x264 10-bit video and AC3 audio or re-encode to 8-bit video or a more compatible audio format. Episodes are in HBO Max order. The initial motive for this was due to discovering the current streaming version being i",
          "runtimeMinutes": 2,
          "streamUrl": "https://archive.org/download/the-boondocks-complete/Cedric%20Yarbrough%20%26%20Gary%20Anthony%20Williams%20Host%20Season%203%20(Wrap-up%20Episode%2013%20%26%20Transition%20into%20Episode%2014).mp4",
          "format": "mp4",
          "fileSizeBytes": 12913600,
          "durationSeconds": 131,
          "stillUrl": "https://archive.org/services/img/the-boondocks-complete"
        }
      ]
    },
    {
      "externalRef": "ia-series:Shogun_Miniseries",
      "sourceSite": "Internet Archive TV",
      "title": "Sh\u014Dgun (miniseries)",
      "overview": "Sh\u014Dgun is an American television miniseries based on the 1975 novel of the same name by James Clavell, who also was the executive producer of the miniseries. It was first broadcast in the United States on NBC over five nights between September 15 and September 19, 1980. To date, it is the only American television production to be filmed on location entirely in Japan, with additional sound stage filming also taking place in Japan at the Toho studio. The miniseries is loosely based on the adventures of English navigator William Adams, who journeyed to Japan in 1600 and rose to high rank in the s",
      "firstAirYear": 1980,
      "language": "en",
      "posterUrl": "https://archive.org/services/img/Shogun_Miniseries",
      "backdropUrl": "https://archive.org/services/img/Shogun_Miniseries",
      "rating": 7.6,
      "genres": [
        "Thriller"
      ],
      "episodes": [
        {
          "episodeNumber": 1,
          "title": "Shogun 1",
          "overview": "Sh\u014Dgun is an American television miniseries based on the 1975 novel of the same name by James Clavell, who also was the executive producer of the miniseries. It was first broadcast in the United States on NBC over five nights between September 15 and September 19, 1980. To date, it is the only American television production to be filmed on location entirely in Japan, with additional sound stage filming also taking place in Japan at the Toho studio. The miniseries is loosely based on the adventures of English navigator William Adams, who journeyed to Japan in 1600 and rose to high rank in the s",
          "runtimeMinutes": 138,
          "streamUrl": "https://dn720501.ca.archive.org/0/items/Shogun_Miniseries/Shogun%201.mp4",
          "format": "mp4",
          "fileSizeBytes": 858456916,
          "durationSeconds": 8254,
          "stillUrl": "https://archive.org/services/img/Shogun_Miniseries"
        },
        {
          "episodeNumber": 2,
          "title": "Shogun 2",
          "overview": "Sh\u014Dgun is an American television miniseries based on the 1975 novel of the same name by James Clavell, who also was the executive producer of the miniseries. It was first broadcast in the United States on NBC over five nights between September 15 and September 19, 1980. To date, it is the only American television production to be filmed on location entirely in Japan, with additional sound stage filming also taking place in Japan at the Toho studio. The miniseries is loosely based on the adventures of English navigator William Adams, who journeyed to Japan in 1600 and rose to high rank in the s",
          "runtimeMinutes": 127,
          "streamUrl": "https://archive.org/download/Shogun_Miniseries/Shogun%202.mp4",
          "format": "mp4",
          "fileSizeBytes": 795828516,
          "durationSeconds": 7648,
          "stillUrl": "https://archive.org/services/img/Shogun_Miniseries"
        },
        {
          "episodeNumber": 3,
          "title": "Shogun 3",
          "overview": "Sh\u014Dgun is an American television miniseries based on the 1975 novel of the same name by James Clavell, who also was the executive producer of the miniseries. It was first broadcast in the United States on NBC over five nights between September 15 and September 19, 1980. To date, it is the only American television production to be filmed on location entirely in Japan, with additional sound stage filming also taking place in Japan at the Toho studio. The miniseries is loosely based on the adventures of English navigator William Adams, who journeyed to Japan in 1600 and rose to high rank in the s",
          "runtimeMinutes": 129,
          "streamUrl": "https://archive.org/download/Shogun_Miniseries/Shogun%203.mp4",
          "format": "mp4",
          "fileSizeBytes": 803346585,
          "durationSeconds": 7724,
          "stillUrl": "https://archive.org/services/img/Shogun_Miniseries"
        },
        {
          "episodeNumber": 4,
          "title": "Shogun 4",
          "overview": "Sh\u014Dgun is an American television miniseries based on the 1975 novel of the same name by James Clavell, who also was the executive producer of the miniseries. It was first broadcast in the United States on NBC over five nights between September 15 and September 19, 1980. To date, it is the only American television production to be filmed on location entirely in Japan, with additional sound stage filming also taking place in Japan at the Toho studio. The miniseries is loosely based on the adventures of English navigator William Adams, who journeyed to Japan in 1600 and rose to high rank in the s",
          "runtimeMinutes": 133,
          "streamUrl": "https://archive.org/download/Shogun_Miniseries/Shogun%204.mp4",
          "format": "mp4",
          "fileSizeBytes": 826547522,
          "durationSeconds": 7956,
          "stillUrl": "https://archive.org/services/img/Shogun_Miniseries"
        }
      ]
    },
    {
      "externalRef": "ia-series:The_Fugitive_Series",
      "sourceSite": "Internet Archive TV",
      "title": "The Fugitive Series",
      "overview": `The Fugitive is an American drama series created by Roy Huggins. It was produced by QM Productions and United Artists Television. It aired on ABC from 1963 to 1967. David Janssen stars as Richard Kimble, a physician who is falsely convicted of his wife's murder and sentenced to receive the death penalty. En route to death row, Kimble's train derails over a switch, allowing him to escape and begin a cross-country search for the real killer, a "one-armed man" (played by Bill Raisch). At the same time, Dr. Kimble is hounded by the authorities, most notably by Police Lieutenant Philip Gerard (Barr`,
      "firstAirYear": null,
      "language": "en",
      "posterUrl": "https://archive.org/services/img/The_Fugitive_Series",
      "backdropUrl": "https://archive.org/services/img/The_Fugitive_Series",
      "rating": 7.6,
      "genres": [
        "Drama"
      ],
      "episodes": [
        {
          "episodeNumber": 1,
          "title": "The Fugitive TV Series (1963 1967)   David Janssen Season 2 Promo",
          "overview": `The Fugitive is an American drama series created by Roy Huggins. It was produced by QM Productions and United Artists Television. It aired on ABC from 1963 to 1967. David Janssen stars as Richard Kimble, a physician who is falsely convicted of his wife's murder and sentenced to receive the death penalty. En route to death row, Kimble's train derails over a switch, allowing him to escape and begin a cross-country search for the real killer, a "one-armed man" (played by Bill Raisch). At the same time, Dr. Kimble is hounded by the authorities, most notably by Police Lieutenant Philip Gerard (Barr`,
          "runtimeMinutes": 1,
          "streamUrl": "https://dn720002.ca.archive.org/0/items/The_Fugitive_Series/The%20Fugitive%20TV%20Series%20(1963-1967)%20-%20David%20Janssen%20Season%202%20Promo.mp4",
          "format": "mp4",
          "fileSizeBytes": 1520559,
          "durationSeconds": 15,
          "stillUrl": "https://archive.org/services/img/The_Fugitive_Series"
        },
        {
          "episodeNumber": 2,
          "title": "The Fugitive   1x01   Fear in a Desert City",
          "overview": `The Fugitive is an American drama series created by Roy Huggins. It was produced by QM Productions and United Artists Television. It aired on ABC from 1963 to 1967. David Janssen stars as Richard Kimble, a physician who is falsely convicted of his wife's murder and sentenced to receive the death penalty. En route to death row, Kimble's train derails over a switch, allowing him to escape and begin a cross-country search for the real killer, a "one-armed man" (played by Bill Raisch). At the same time, Dr. Kimble is hounded by the authorities, most notably by Police Lieutenant Philip Gerard (Barr`,
          "runtimeMinutes": 51,
          "streamUrl": "https://archive.org/download/The_Fugitive_Series/The%20Fugitive%20TV%20Series%20(1963-1967)%20-%20Season%201/The%20Fugitive%20-%201x01%20-%20Fear%20in%20a%20Desert%20City.mp4",
          "format": "mp4",
          "fileSizeBytes": 316762719,
          "durationSeconds": 3057,
          "stillUrl": "https://archive.org/services/img/The_Fugitive_Series"
        },
        {
          "episodeNumber": 3,
          "title": "The Fugitive   1x02   The Witch",
          "overview": `The Fugitive is an American drama series created by Roy Huggins. It was produced by QM Productions and United Artists Television. It aired on ABC from 1963 to 1967. David Janssen stars as Richard Kimble, a physician who is falsely convicted of his wife's murder and sentenced to receive the death penalty. En route to death row, Kimble's train derails over a switch, allowing him to escape and begin a cross-country search for the real killer, a "one-armed man" (played by Bill Raisch). At the same time, Dr. Kimble is hounded by the authorities, most notably by Police Lieutenant Philip Gerard (Barr`,
          "runtimeMinutes": 51,
          "streamUrl": "https://archive.org/download/The_Fugitive_Series/The%20Fugitive%20TV%20Series%20(1963-1967)%20-%20Season%201/The%20Fugitive%20-%201x02%20-%20The%20Witch.mp4",
          "format": "mp4",
          "fileSizeBytes": 320036533,
          "durationSeconds": 3084,
          "stillUrl": "https://archive.org/services/img/The_Fugitive_Series"
        },
        {
          "episodeNumber": 4,
          "title": "The Fugitive   1x03   The Other Side of the Mountain",
          "overview": `The Fugitive is an American drama series created by Roy Huggins. It was produced by QM Productions and United Artists Television. It aired on ABC from 1963 to 1967. David Janssen stars as Richard Kimble, a physician who is falsely convicted of his wife's murder and sentenced to receive the death penalty. En route to death row, Kimble's train derails over a switch, allowing him to escape and begin a cross-country search for the real killer, a "one-armed man" (played by Bill Raisch). At the same time, Dr. Kimble is hounded by the authorities, most notably by Police Lieutenant Philip Gerard (Barr`,
          "runtimeMinutes": 51,
          "streamUrl": "https://archive.org/download/The_Fugitive_Series/The%20Fugitive%20TV%20Series%20(1963-1967)%20-%20Season%201/The%20Fugitive%20-%201x03%20-%20The%20Other%20Side%20of%20the%20Mountain.mp4",
          "format": "mp4",
          "fileSizeBytes": 320294967,
          "durationSeconds": 3089,
          "stillUrl": "https://archive.org/services/img/The_Fugitive_Series"
        },
        {
          "episodeNumber": 5,
          "title": "The Fugitive   1x04   Never Wave Goodbye Part 1",
          "overview": `The Fugitive is an American drama series created by Roy Huggins. It was produced by QM Productions and United Artists Television. It aired on ABC from 1963 to 1967. David Janssen stars as Richard Kimble, a physician who is falsely convicted of his wife's murder and sentenced to receive the death penalty. En route to death row, Kimble's train derails over a switch, allowing him to escape and begin a cross-country search for the real killer, a "one-armed man" (played by Bill Raisch). At the same time, Dr. Kimble is hounded by the authorities, most notably by Police Lieutenant Philip Gerard (Barr`,
          "runtimeMinutes": 51,
          "streamUrl": "https://archive.org/download/The_Fugitive_Series/The%20Fugitive%20TV%20Series%20(1963-1967)%20-%20Season%201/The%20Fugitive%20-%201x04%20-%20Never%20Wave%20Goodbye%20Part%201.mp4",
          "format": "mp4",
          "fileSizeBytes": 319402057,
          "durationSeconds": 3077,
          "stillUrl": "https://archive.org/services/img/The_Fugitive_Series"
        },
        {
          "episodeNumber": 6,
          "title": "The Fugitive   1x05   Never Wave Goodbye Part 2",
          "overview": `The Fugitive is an American drama series created by Roy Huggins. It was produced by QM Productions and United Artists Television. It aired on ABC from 1963 to 1967. David Janssen stars as Richard Kimble, a physician who is falsely convicted of his wife's murder and sentenced to receive the death penalty. En route to death row, Kimble's train derails over a switch, allowing him to escape and begin a cross-country search for the real killer, a "one-armed man" (played by Bill Raisch). At the same time, Dr. Kimble is hounded by the authorities, most notably by Police Lieutenant Philip Gerard (Barr`,
          "runtimeMinutes": 51,
          "streamUrl": "https://archive.org/download/The_Fugitive_Series/The%20Fugitive%20TV%20Series%20(1963-1967)%20-%20Season%201/The%20Fugitive%20-%201x05%20-%20Never%20Wave%20Goodbye%20Part%202.mp4",
          "format": "mp4",
          "fileSizeBytes": 319601658,
          "durationSeconds": 3084,
          "stillUrl": "https://archive.org/services/img/The_Fugitive_Series"
        },
        {
          "episodeNumber": 7,
          "title": "The Fugitive   1x06   Decision in the Ring",
          "overview": `The Fugitive is an American drama series created by Roy Huggins. It was produced by QM Productions and United Artists Television. It aired on ABC from 1963 to 1967. David Janssen stars as Richard Kimble, a physician who is falsely convicted of his wife's murder and sentenced to receive the death penalty. En route to death row, Kimble's train derails over a switch, allowing him to escape and begin a cross-country search for the real killer, a "one-armed man" (played by Bill Raisch). At the same time, Dr. Kimble is hounded by the authorities, most notably by Police Lieutenant Philip Gerard (Barr`,
          "runtimeMinutes": 51,
          "streamUrl": "https://archive.org/download/The_Fugitive_Series/The%20Fugitive%20TV%20Series%20(1963-1967)%20-%20Season%201/The%20Fugitive%20-%201x06%20-%20Decision%20in%20the%20Ring.mp4",
          "format": "mp4",
          "fileSizeBytes": 319560757,
          "durationSeconds": 3084,
          "stillUrl": "https://archive.org/services/img/The_Fugitive_Series"
        },
        {
          "episodeNumber": 8,
          "title": "The Fugitive   1x07   Smoke Screen",
          "overview": `The Fugitive is an American drama series created by Roy Huggins. It was produced by QM Productions and United Artists Television. It aired on ABC from 1963 to 1967. David Janssen stars as Richard Kimble, a physician who is falsely convicted of his wife's murder and sentenced to receive the death penalty. En route to death row, Kimble's train derails over a switch, allowing him to escape and begin a cross-country search for the real killer, a "one-armed man" (played by Bill Raisch). At the same time, Dr. Kimble is hounded by the authorities, most notably by Police Lieutenant Philip Gerard (Barr`,
          "runtimeMinutes": 51,
          "streamUrl": "https://archive.org/download/The_Fugitive_Series/The%20Fugitive%20TV%20Series%20(1963-1967)%20-%20Season%201/The%20Fugitive%20-%201x07%20-%20Smoke%20Screen.mp4",
          "format": "mp4",
          "fileSizeBytes": 319711355,
          "durationSeconds": 3084,
          "stillUrl": "https://archive.org/services/img/The_Fugitive_Series"
        },
        {
          "episodeNumber": 9,
          "title": "The Fugitive   1x08   See Hollywood and Die",
          "overview": `The Fugitive is an American drama series created by Roy Huggins. It was produced by QM Productions and United Artists Television. It aired on ABC from 1963 to 1967. David Janssen stars as Richard Kimble, a physician who is falsely convicted of his wife's murder and sentenced to receive the death penalty. En route to death row, Kimble's train derails over a switch, allowing him to escape and begin a cross-country search for the real killer, a "one-armed man" (played by Bill Raisch). At the same time, Dr. Kimble is hounded by the authorities, most notably by Police Lieutenant Philip Gerard (Barr`,
          "runtimeMinutes": 51,
          "streamUrl": "https://archive.org/download/The_Fugitive_Series/The%20Fugitive%20TV%20Series%20(1963-1967)%20-%20Season%201/The%20Fugitive%20-%201x08%20-%20See%20Hollywood%20and%20Die.mp4",
          "format": "mp4",
          "fileSizeBytes": 319517437,
          "durationSeconds": 3080,
          "stillUrl": "https://archive.org/services/img/The_Fugitive_Series"
        },
        {
          "episodeNumber": 10,
          "title": "The Fugitive   1x09   Ticket to Alaska",
          "overview": `The Fugitive is an American drama series created by Roy Huggins. It was produced by QM Productions and United Artists Television. It aired on ABC from 1963 to 1967. David Janssen stars as Richard Kimble, a physician who is falsely convicted of his wife's murder and sentenced to receive the death penalty. En route to death row, Kimble's train derails over a switch, allowing him to escape and begin a cross-country search for the real killer, a "one-armed man" (played by Bill Raisch). At the same time, Dr. Kimble is hounded by the authorities, most notably by Police Lieutenant Philip Gerard (Barr`,
          "runtimeMinutes": 51,
          "streamUrl": "https://archive.org/download/The_Fugitive_Series/The%20Fugitive%20TV%20Series%20(1963-1967)%20-%20Season%201/The%20Fugitive%20-%201x09%20-%20Ticket%20to%20Alaska.mp4",
          "format": "mp4",
          "fileSizeBytes": 319907215,
          "durationSeconds": 3087,
          "stillUrl": "https://archive.org/services/img/The_Fugitive_Series"
        },
        {
          "episodeNumber": 11,
          "title": "The Fugitive   1x10   Fatso",
          "overview": `The Fugitive is an American drama series created by Roy Huggins. It was produced by QM Productions and United Artists Television. It aired on ABC from 1963 to 1967. David Janssen stars as Richard Kimble, a physician who is falsely convicted of his wife's murder and sentenced to receive the death penalty. En route to death row, Kimble's train derails over a switch, allowing him to escape and begin a cross-country search for the real killer, a "one-armed man" (played by Bill Raisch). At the same time, Dr. Kimble is hounded by the authorities, most notably by Police Lieutenant Philip Gerard (Barr`,
          "runtimeMinutes": 51,
          "streamUrl": "https://archive.org/download/The_Fugitive_Series/The%20Fugitive%20TV%20Series%20(1963-1967)%20-%20Season%201/The%20Fugitive%20-%201x10%20-%20Fatso.mp4",
          "format": "mp4",
          "fileSizeBytes": 319960946,
          "durationSeconds": 3087,
          "stillUrl": "https://archive.org/services/img/The_Fugitive_Series"
        },
        {
          "episodeNumber": 12,
          "title": "The Fugitive   1x11   Nightmare at Northoak",
          "overview": `The Fugitive is an American drama series created by Roy Huggins. It was produced by QM Productions and United Artists Television. It aired on ABC from 1963 to 1967. David Janssen stars as Richard Kimble, a physician who is falsely convicted of his wife's murder and sentenced to receive the death penalty. En route to death row, Kimble's train derails over a switch, allowing him to escape and begin a cross-country search for the real killer, a "one-armed man" (played by Bill Raisch). At the same time, Dr. Kimble is hounded by the authorities, most notably by Police Lieutenant Philip Gerard (Barr`,
          "runtimeMinutes": 51,
          "streamUrl": "https://archive.org/download/The_Fugitive_Series/The%20Fugitive%20TV%20Series%20(1963-1967)%20-%20Season%201/The%20Fugitive%20-%201x11%20-%20Nightmare%20at%20Northoak.mp4",
          "format": "mp4",
          "fileSizeBytes": 319902050,
          "durationSeconds": 3086,
          "stillUrl": "https://archive.org/services/img/The_Fugitive_Series"
        }
      ]
    }
  ]
};

// packages/database/src/sqlite-store.ts
var CinemaDatabase = class {
  constructor(dbPath = path.resolve(process.cwd(), "data/cinema.sqlite")) {
    if (dbPath !== ":memory:") {
      fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    }
    this.db = new DatabaseSync(dbPath);
    this.db.exec("PRAGMA foreign_keys = ON;");
    this.db.exec("PRAGMA journal_mode = WAL;");
    this.initSchema();
    this.seedFixturesIfEmpty();
    this.ensurePermanentAdmin();
  }
  close() {
    this.db.close();
  }
  initSchema() {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS profiles (
        id TEXT PRIMARY KEY,
        email TEXT NOT NULL UNIQUE,
        display_name TEXT NOT NULL,
        password_hash TEXT NOT NULL,
        role TEXT NOT NULL DEFAULT 'member' CHECK (role IN ('admin', 'member')),
        status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'suspended')),
        session_version INTEGER NOT NULL DEFAULT 1,
        invited_by TEXT REFERENCES profiles(id) ON DELETE SET NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS invitations (
        id TEXT PRIMARY KEY,
        token_hash TEXT NOT NULL UNIQUE,
        label TEXT,
        role TEXT NOT NULL DEFAULT 'member' CHECK (role IN ('admin', 'member')),
        created_by TEXT NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
        expires_at TEXT NOT NULL,
        max_uses INTEGER NOT NULL DEFAULT 1,
        current_uses INTEGER NOT NULL DEFAULT 0,
        revoked_at TEXT,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS movies (
        id TEXT PRIMARY KEY,
        tmdb_id INTEGER UNIQUE,
        title TEXT NOT NULL,
        original_title TEXT,
        overview TEXT NOT NULL DEFAULT '',
        release_year INTEGER,
        runtime_minutes INTEGER,
        language TEXT NOT NULL DEFAULT 'en',
        poster_url TEXT,
        backdrop_url TEXT,
        rating REAL,
        cast_json TEXT NOT NULL DEFAULT '[]',
        is_published INTEGER NOT NULL DEFAULT 1,
        is_featured INTEGER NOT NULL DEFAULT 0,
        is_test_fixture INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS series (
        id TEXT PRIMARY KEY,
        tmdb_id INTEGER UNIQUE,
        title TEXT NOT NULL,
        overview TEXT NOT NULL DEFAULT '',
        first_air_year INTEGER,
        language TEXT NOT NULL DEFAULT 'en',
        poster_url TEXT,
        backdrop_url TEXT,
        rating REAL,
        cast_json TEXT NOT NULL DEFAULT '[]',
        is_published INTEGER NOT NULL DEFAULT 1,
        is_featured INTEGER NOT NULL DEFAULT 0,
        is_test_fixture INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS seasons (
        id TEXT PRIMARY KEY,
        series_id TEXT NOT NULL REFERENCES series(id) ON DELETE CASCADE,
        season_number INTEGER NOT NULL,
        title TEXT NOT NULL,
        overview TEXT NOT NULL DEFAULT '',
        poster_url TEXT,
        air_date TEXT,
        created_at TEXT NOT NULL,
        UNIQUE (series_id, season_number)
      );

      CREATE TABLE IF NOT EXISTS episodes (
        id TEXT PRIMARY KEY,
        series_id TEXT NOT NULL REFERENCES series(id) ON DELETE CASCADE,
        season_id TEXT NOT NULL REFERENCES seasons(id) ON DELETE CASCADE,
        episode_number INTEGER NOT NULL,
        title TEXT NOT NULL,
        overview TEXT NOT NULL DEFAULT '',
        runtime_minutes INTEGER,
        still_url TEXT,
        air_date TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE (season_id, episode_number)
      );

      CREATE TABLE IF NOT EXISTS genres (
        id TEXT PRIMARY KEY,
        slug TEXT NOT NULL UNIQUE,
        name TEXT NOT NULL UNIQUE
      );

      CREATE TABLE IF NOT EXISTS categories (
        id TEXT PRIMARY KEY,
        slug TEXT NOT NULL UNIQUE,
        name TEXT NOT NULL,
        sort_order INTEGER NOT NULL DEFAULT 0
      );

      CREATE TABLE IF NOT EXISTS content_genres (
        content_type TEXT NOT NULL CHECK (content_type IN ('movie', 'series')),
        content_id TEXT NOT NULL,
        genre_id TEXT NOT NULL REFERENCES genres(id) ON DELETE CASCADE,
        PRIMARY KEY (content_type, content_id, genre_id)
      );

      CREATE TABLE IF NOT EXISTS content_categories (
        content_type TEXT NOT NULL CHECK (content_type IN ('movie', 'series')),
        content_id TEXT NOT NULL,
        category_id TEXT NOT NULL REFERENCES categories(id) ON DELETE CASCADE,
        PRIMARY KEY (content_type, content_id, category_id)
      );

      CREATE TABLE IF NOT EXISTS source_adapters (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL UNIQUE,
        adapter_type TEXT NOT NULL CHECK (adapter_type IN ('public_domain', 'licensed', 'personal', 'metadata_only')),
        is_enabled INTEGER NOT NULL DEFAULT 1,
        priority INTEGER NOT NULL DEFAULT 100,
        health_status TEXT NOT NULL DEFAULT 'healthy' CHECK (health_status IN ('healthy', 'degraded', 'unavailable')),
        last_sync_at TEXT,
        last_error TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS media_sources (
        id TEXT PRIMARY KEY,
        adapter_id TEXT NOT NULL REFERENCES source_adapters(id) ON DELETE RESTRICT,
        content_type TEXT NOT NULL CHECK (content_type IN ('movie', 'episode')),
        content_id TEXT NOT NULL,
        external_ref TEXT,
        priority INTEGER NOT NULL DEFAULT 100,
        health_status TEXT NOT NULL DEFAULT 'healthy' CHECK (health_status IN ('healthy', 'degraded', 'unavailable')),
        last_checked_at TEXT,
        last_error TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS media_assets (
        id TEXT PRIMARY KEY,
        source_id TEXT NOT NULL REFERENCES media_sources(id) ON DELETE CASCADE,
        storage_key_or_url TEXT NOT NULL,
        format TEXT NOT NULL CHECK (format IN ('mp4', 'webm', 'hls', 'dash', 'mkv')),
        quality_label TEXT NOT NULL DEFAULT '1080p',
        file_size_bytes INTEGER NOT NULL DEFAULT 0,
        duration_seconds INTEGER NOT NULL DEFAULT 0,
        is_drm_protected INTEGER NOT NULL DEFAULT 0,
        checksum_sha256 TEXT,
        audio_tracks_json TEXT NOT NULL DEFAULT '["en"]',
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS subtitles (
        id TEXT PRIMARY KEY,
        content_type TEXT NOT NULL CHECK (content_type IN ('movie', 'episode')),
        content_id TEXT NOT NULL,
        language_code TEXT NOT NULL,
        label TEXT NOT NULL,
        format TEXT NOT NULL CHECK (format IN ('vtt', 'srt')),
        url_or_key TEXT NOT NULL,
        is_default INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS content_rights (
        id TEXT PRIMARY KEY,
        source_id TEXT NOT NULL UNIQUE REFERENCES media_sources(id) ON DELETE CASCADE,
        license_type TEXT NOT NULL CHECK (license_type IN ('public_domain', 'licensed', 'personal_owned', 'metadata_only')),
        stream_allowed INTEGER NOT NULL DEFAULT 0,
        download_allowed INTEGER NOT NULL DEFAULT 0,
        allowed_regions_json TEXT NOT NULL DEFAULT '["GLOBAL"]',
        expires_at TEXT,
        attribution_text TEXT,
        verified_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS watch_progress (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
        content_type TEXT NOT NULL CHECK (content_type IN ('movie', 'episode')),
        content_id TEXT NOT NULL,
        position_seconds REAL NOT NULL DEFAULT 0,
        duration_seconds REAL NOT NULL DEFAULT 0,
        completed INTEGER NOT NULL DEFAULT 0,
        last_playback_at TEXT NOT NULL,
        last_synced_at TEXT NOT NULL,
        UNIQUE (user_id, content_type, content_id)
      );

      CREATE TABLE IF NOT EXISTS watchlists (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
        content_type TEXT NOT NULL CHECK (content_type IN ('movie', 'series')),
        content_id TEXT NOT NULL,
        created_at TEXT NOT NULL,
        UNIQUE (user_id, content_type, content_id)
      );

      CREATE TABLE IF NOT EXISTS favorites (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
        content_type TEXT NOT NULL CHECK (content_type IN ('movie', 'series')),
        content_id TEXT NOT NULL,
        created_at TEXT NOT NULL,
        UNIQUE (user_id, content_type, content_id)
      );

      CREATE TABLE IF NOT EXISTS downloads (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
        asset_id TEXT NOT NULL REFERENCES media_assets(id) ON DELETE CASCADE,
        content_type TEXT NOT NULL CHECK (content_type IN ('movie', 'episode')),
        content_id TEXT NOT NULL,
        device_id TEXT NOT NULL,
        platform TEXT NOT NULL CHECK (platform IN ('android', 'web_pwa')),
        status TEXT NOT NULL CHECK (status IN ('queued', 'downloading', 'paused', 'completed', 'failed', 'deleted')),
        quality TEXT NOT NULL,
        bytes_downloaded INTEGER NOT NULL DEFAULT 0,
        total_bytes INTEGER NOT NULL DEFAULT 0,
        error_message TEXT,
        updated_at TEXT NOT NULL,
        UNIQUE (user_id, asset_id, device_id)
      );

      CREATE TABLE IF NOT EXISTS user_preferences (
        user_id TEXT PRIMARY KEY REFERENCES profiles(id) ON DELETE CASCADE,
        preferred_quality TEXT NOT NULL DEFAULT 'auto',
        autoplay_next INTEGER NOT NULL DEFAULT 1,
        subtitle_language TEXT NOT NULL DEFAULT 'en',
        subtitle_size TEXT NOT NULL DEFAULT 'medium' CHECK (subtitle_size IN ('small', 'medium', 'large')),
        audio_language TEXT NOT NULL DEFAULT 'en',
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS activity_logs (
        id TEXT PRIMARY KEY,
        actor_id TEXT REFERENCES profiles(id) ON DELETE SET NULL,
        action TEXT NOT NULL,
        target_type TEXT NOT NULL,
        target_id TEXT,
        metadata_json TEXT NOT NULL DEFAULT '{}',
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS recommendations (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
        author_name TEXT NOT NULL,
        content_type TEXT NOT NULL CHECK (content_type IN ('movie', 'series')),
        content_id TEXT NOT NULL,
        title TEXT NOT NULL,
        poster_url TEXT,
        note TEXT NOT NULL DEFAULT '',
        share_code TEXT NOT NULL UNIQUE,
        created_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_watch_progress_user ON watch_progress(user_id, last_playback_at DESC);
      CREATE INDEX IF NOT EXISTS idx_media_sources_content ON media_sources(content_type, content_id);
      CREATE INDEX IF NOT EXISTS idx_media_sources_extref ON media_sources(external_ref);
      CREATE INDEX IF NOT EXISTS idx_subtitles_content ON subtitles(content_type, content_id);
      CREATE INDEX IF NOT EXISTS idx_downloads_user ON downloads(user_id, status);
      CREATE INDEX IF NOT EXISTS idx_recommendations_code ON recommendations(share_code);
    `);
  }
  seedFixturesIfEmpty() {
    const countRow = this.db.prepare("SELECT COUNT(*) as c FROM movies").get();
    if (countRow.c > 0) return;
    const now = (/* @__PURE__ */ new Date()).toISOString();
    const insertGenre = this.db.prepare("INSERT OR IGNORE INTO genres (id, slug, name) VALUES (?, ?, ?)");
    for (const g of SAMPLE_GENRES) insertGenre.run(g.id, g.slug, g.name);
    const insertCat = this.db.prepare(
      "INSERT OR IGNORE INTO categories (id, slug, name, sort_order) VALUES (?, ?, ?, ?)"
    );
    for (const c of SAMPLE_CATEGORIES) insertCat.run(c.id, c.slug, c.name, c.sortOrder);
    const insertAdapter = this.db.prepare(`
      INSERT OR IGNORE INTO source_adapters (id, name, adapter_type, is_enabled, priority, health_status, last_sync_at, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    for (const a of SAMPLE_ADAPTERS) {
      insertAdapter.run(a.id, a.name, a.adapterType, a.isEnabled ? 1 : 0, a.priority, a.healthStatus, now, now, now);
    }
    const insertMovie = this.db.prepare(`
      INSERT INTO movies (id, tmdb_id, title, original_title, overview, release_year, runtime_minutes, language, poster_url, backdrop_url, rating, cast_json, is_published, is_featured, is_test_fixture, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?)
    `);
    const insertCg = this.db.prepare(
      "INSERT OR IGNORE INTO content_genres (content_type, content_id, genre_id) VALUES (?, ?, ?)"
    );
    const insertCc = this.db.prepare(
      "INSERT OR IGNORE INTO content_categories (content_type, content_id, category_id) VALUES (?, ?, ?)"
    );
    const insertSource = this.db.prepare(`
      INSERT INTO media_sources (id, adapter_id, content_type, content_id, external_ref, priority, health_status, last_checked_at, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, 10, 'healthy', ?, ?, ?)
    `);
    const insertRights = this.db.prepare(`
      INSERT INTO content_rights (id, source_id, license_type, stream_allowed, download_allowed, allowed_regions_json, expires_at, attribution_text, verified_at)
      VALUES (?, ?, ?, ?, ?, '["GLOBAL"]', NULL, ?, ?)
    `);
    const insertAsset = this.db.prepare(`
      INSERT INTO media_assets (id, source_id, storage_key_or_url, format, quality_label, file_size_bytes, duration_seconds, is_drm_protected, checksum_sha256, audio_tracks_json, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, 0, NULL, '["en"]', ?)
    `);
    const insertSub = this.db.prepare(`
      INSERT INTO subtitles (id, content_type, content_id, language_code, label, format, url_or_key, is_default, created_at)
      VALUES (?, ?, ?, ?, ?, 'vtt', ?, ?, ?)
    `);
    for (const m of SAMPLE_MOVIES) {
      insertMovie.run(
        m.id,
        m.tmdbId,
        m.title,
        m.originalTitle,
        m.overview,
        m.releaseYear,
        m.runtimeMinutes,
        m.language,
        m.posterUrl,
        m.backdropUrl,
        m.rating,
        JSON.stringify(m.cast),
        m.isFeatured ? 1 : 0,
        m.isTestFixture ? 1 : 0,
        now,
        now
      );
      for (const gId of m.genres) insertCg.run("movie", m.id, gId);
      for (const cId of m.categories) insertCc.run("movie", m.id, cId);
      insertSource.run(m.source.id, m.source.adapterId, "movie", m.id, `fixture:${m.id}`, now, now, now);
      insertRights.run(
        `rights-${m.source.id}`,
        m.source.id,
        m.source.licenseType,
        m.source.streamAllowed ? 1 : 0,
        m.source.downloadAllowed ? 1 : 0,
        m.source.attributionText,
        now
      );
      insertAsset.run(
        m.source.assetId,
        m.source.id,
        m.source.storageKeyOrUrl,
        m.source.format,
        m.source.qualityLabel,
        m.source.fileSizeBytes,
        m.source.durationSeconds,
        now
      );
      if (m.source.streamAllowed) {
        insertSub.run(`sub-${m.id}-en`, "movie", m.id, "en", "English", "local://fixtures/media/sample-en.vtt", 1, now);
        insertSub.run(`sub-${m.id}-es`, "movie", m.id, "es", "Espa\xF1ol", "local://fixtures/media/sample-es.vtt", 0, now);
      }
    }
    const insertSeries = this.db.prepare(`
      INSERT INTO series (id, tmdb_id, title, overview, first_air_year, language, poster_url, backdrop_url, rating, cast_json, is_published, is_featured, is_test_fixture, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?)
    `);
    const insertSeason = this.db.prepare(`
      INSERT INTO seasons (id, series_id, season_number, title, overview, poster_url, air_date, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `);
    const insertEpisode = this.db.prepare(`
      INSERT INTO episodes (id, series_id, season_id, episode_number, title, overview, runtime_minutes, still_url, air_date, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    for (const s of SAMPLE_SERIES) {
      insertSeries.run(
        s.id,
        s.tmdbId,
        s.title,
        s.overview,
        s.firstAirYear,
        s.language,
        s.posterUrl,
        s.backdropUrl,
        s.rating,
        JSON.stringify(s.cast),
        s.isFeatured ? 1 : 0,
        s.isTestFixture ? 1 : 0,
        now,
        now
      );
      for (const gId of s.genres) insertCg.run("series", s.id, gId);
      for (const cId of s.categories) insertCc.run("series", s.id, cId);
      for (const sea of s.seasons) {
        insertSeason.run(sea.id, s.id, sea.seasonNumber, sea.title, sea.overview, s.posterUrl, "2023-10-01", now);
        for (const ep of sea.episodes) {
          insertEpisode.run(
            ep.id,
            s.id,
            sea.id,
            ep.episodeNumber,
            ep.title,
            ep.overview,
            ep.runtimeMinutes,
            ep.stillUrl,
            ep.airDate,
            now,
            now
          );
          insertSource.run(ep.sourceId, "adapter-pd", "episode", ep.id, `fixture:${ep.id}`, now, now, now);
          insertRights.run(
            `rights-${ep.sourceId}`,
            ep.sourceId,
            "public_domain",
            1,
            1,
            "Open Anthology CC-BY (Test Fixture Stream)",
            now
          );
          insertAsset.run(
            ep.assetId,
            ep.sourceId,
            ep.storageKeyOrUrl,
            "mp4",
            "1080p",
            ep.fileSizeBytes,
            ep.durationSeconds,
            now
          );
          insertSub.run(`sub-${ep.id}-en`, "episode", ep.id, "en", "English", "local://fixtures/media/sample-en.vtt", 1, now);
        }
      }
    }
    this.db.exec("BEGIN IMMEDIATE");
    try {
      for (let i = 0; i < SCRAPED_SEED.movies.length; i += 1) {
        this.insertScrapedMovieTx(SCRAPED_SEED.movies[i], i === 0);
      }
      for (const s of SCRAPED_SEED.series) {
        this.insertScrapedSeriesTx(s);
      }
      this.db.exec("COMMIT");
    } catch {
      this.db.exec("ROLLBACK");
    }
  }
  // ---------------- AUTH & PROFILES ----------------
  ensurePermanentAdmin() {
    const username = (process.env.CINEMA_ADMIN_USERNAME || "s.adhikari").trim();
    const email = (process.env.CINEMA_ADMIN_EMAIL || "s.adhikari8107@gmail.com").toLowerCase().trim();
    const password = process.env.CINEMA_ADMIN_PASSWORD || "admin";
    const now = (/* @__PURE__ */ new Date()).toISOString();
    const existing = this.db.prepare("SELECT * FROM profiles WHERE LOWER(display_name) = ? OR LOWER(email) = ? LIMIT 1").get(username.toLowerCase(), email);
    if (!existing) {
      const id = crypto2.randomUUID();
      const passwordHash = hashPasswordSync(password);
      this.db.prepare(
        `INSERT INTO profiles (id, email, display_name, password_hash, role, status, session_version, invited_by, created_at, updated_at)
           VALUES (?, ?, ?, ?, 'admin', 'active', 1, NULL, ?, ?)`
      ).run(id, email, username, passwordHash, now, now);
      this.db.prepare(
        `INSERT OR IGNORE INTO user_preferences (user_id, preferred_quality, autoplay_next, subtitle_language, subtitle_size, audio_language, updated_at)
           VALUES (?, 'auto', 1, 'en', 'medium', 'en', ?)`
      ).run(id, now);
      return;
    }
    const expectedKey = existing.password_hash.split("$");
    let passwordMatches = false;
    if (expectedKey.length === 3 && expectedKey[0] === "scrypt") {
      const derived = crypto2.scryptSync(password, expectedKey[1], 64, { N: 16384, r: 8, p: 1 });
      const stored = Buffer.from(expectedKey[2], "hex");
      passwordMatches = stored.length === derived.length && crypto2.timingSafeEqual(stored, derived);
    }
    if (existing.display_name !== username || existing.role !== "admin" || existing.status !== "active" || !passwordMatches) {
      const newHash = passwordMatches ? existing.password_hash : hashPasswordSync(password);
      this.db.prepare(
        `UPDATE profiles
           SET display_name = ?, role = 'admin', status = 'active', password_hash = ?, updated_at = ?
           WHERE id = ?`
      ).run(username, newHash, now, existing.id);
    }
  }
  hasAnyAdmin() {
    const row = this.db.prepare(`SELECT COUNT(*) as c FROM profiles WHERE role = 'admin'`).get();
    return row.c > 0;
  }
  async bootstrapAdmin(email, displayName, password) {
    if (this.hasAnyAdmin()) {
      throw new Error("Administrator account already initialized.");
    }
    const id = crypto2.randomUUID();
    const now = (/* @__PURE__ */ new Date()).toISOString();
    const passwordHash = await hashPassword(password);
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const check = this.db.prepare(`SELECT COUNT(*) as c FROM profiles WHERE role = 'admin'`).get();
      if (check.c > 0) {
        throw new Error("Administrator account already initialized.");
      }
      this.db.prepare(
        `INSERT INTO profiles (id, email, display_name, password_hash, role, status, session_version, invited_by, created_at, updated_at)
           VALUES (?, ?, ?, ?, 'admin', 'active', 1, NULL, ?, ?)`
      ).run(id, email.toLowerCase().trim(), displayName.trim(), passwordHash, now, now);
      this.db.prepare(
        `INSERT INTO user_preferences (user_id, preferred_quality, autoplay_next, subtitle_language, subtitle_size, audio_language, updated_at)
           VALUES (?, 'auto', 1, 'en', 'medium', 'en', ?)`
      ).run(id, now);
      this.logActivity(id, "admin.bootstrap", "profile", id, { email: email.toLowerCase().trim() });
      this.db.exec("COMMIT");
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
    return this.getProfileById(id);
  }
  async registerMember(username, password, email) {
    const cleanName = username.trim();
    const cleanEmail = (email?.trim() || `${cleanName.toLowerCase().replace(/[^a-z0-9._-]/g, "_")}@member.cinema.local`).toLowerCase();
    const passwordHash = await hashPassword(password);
    const now = (/* @__PURE__ */ new Date()).toISOString();
    const userId = crypto2.randomUUID();
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const dupName = this.db.prepare("SELECT id FROM profiles WHERE LOWER(display_name) = ? OR LOWER(email) = ?").get(cleanName.toLowerCase(), cleanEmail);
      if (dupName) {
        throw new Error("An account with that username or email already exists.");
      }
      this.db.prepare(
        `INSERT INTO profiles (id, email, display_name, password_hash, role, status, session_version, invited_by, created_at, updated_at)
           VALUES (?, ?, ?, ?, 'member', 'active', 1, NULL, ?, ?)`
      ).run(userId, cleanEmail, cleanName, passwordHash, now, now);
      this.db.prepare(
        `INSERT INTO user_preferences (user_id, preferred_quality, autoplay_next, subtitle_language, subtitle_size, audio_language, updated_at)
           VALUES (?, 'auto', 1, 'en', 'medium', 'en', ?)`
      ).run(userId, now);
      this.logActivity(userId, "auth.register", "profile", userId, { username: cleanName });
      this.db.exec("COMMIT");
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
    return this.getProfileById(userId);
  }
  async authenticateUser(identifier, password) {
    const normalized = identifier.toLowerCase().trim();
    let row = this.db.prepare("SELECT * FROM profiles WHERE LOWER(email) = ?").get(normalized);
    if (!row) {
      const byName = this.db.prepare("SELECT * FROM profiles WHERE LOWER(display_name) = ?").all(normalized);
      if (byName.length === 1) {
        row = byName[0];
      }
    }
    if (!row) {
      return { profile: null, reason: "Invalid username/email or password." };
    }
    const valid = await verifyPassword(password, row.password_hash);
    if (!valid) {
      return { profile: null, reason: "Invalid username/email or password." };
    }
    if (row.status === "suspended") {
      return { profile: null, reason: "Account is suspended." };
    }
    this.logActivity(row.id, "auth.login", "profile", row.id, {});
    return { profile: this.mapProfile(row) };
  }
  getProfileById(id) {
    const row = this.db.prepare("SELECT * FROM profiles WHERE id = ?").get(id);
    return row ? this.mapProfile(row) : null;
  }
  listProfiles() {
    const rows = this.db.prepare("SELECT * FROM profiles ORDER BY created_at DESC").all();
    return rows.map((r) => this.mapProfile(r));
  }
  incrementSessionVersion(userId) {
    const now = (/* @__PURE__ */ new Date()).toISOString();
    this.db.prepare("UPDATE profiles SET session_version = session_version + 1, updated_at = ? WHERE id = ?").run(now, userId);
    const updated = this.getProfileById(userId);
    this.logActivity(userId, "auth.revoke_all_sessions", "profile", userId, {});
    return updated?.sessionVersion ?? 1;
  }
  updateUserStatus(actorId, targetUserId, status) {
    const now = (/* @__PURE__ */ new Date()).toISOString();
    this.db.prepare(
      "UPDATE profiles SET status = ?, session_version = session_version + 1, updated_at = ? WHERE id = ?"
    ).run(status, now, targetUserId);
    this.logActivity(actorId, `admin.user_${status}`, "profile", targetUserId, {});
    return this.getProfileById(targetUserId);
  }
  async resetPassword(userId, newPassword) {
    const hash = await hashPassword(newPassword);
    const now = (/* @__PURE__ */ new Date()).toISOString();
    this.db.prepare("UPDATE profiles SET password_hash = ?, session_version = session_version + 1, updated_at = ? WHERE id = ?").run(hash, now, userId);
    this.logActivity(userId, "auth.password_reset", "profile", userId, {});
  }
  // ---------------- INVITATIONS ----------------
  createInvitation(createdBy, opts) {
    const { rawToken, tokenHash } = generateInvitationToken();
    const id = crypto2.randomUUID();
    const now = /* @__PURE__ */ new Date();
    const expiresAt = new Date(now.getTime() + (opts.expiresInHours ?? 72) * 3600 * 1e3).toISOString();
    const role = opts.role === "admin" ? "admin" : "member";
    const maxUses = Math.max(1, Math.min(100, opts.maxUses ?? 1));
    this.db.prepare(
      `INSERT INTO invitations (id, token_hash, label, role, created_by, expires_at, max_uses, current_uses, revoked_at, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 0, NULL, ?)`
    ).run(id, tokenHash, opts.label?.trim() || null, role, createdBy, expiresAt, maxUses, now.toISOString());
    this.logActivity(createdBy, "admin.invitation_create", "invitation", id, { maxUses, role, expiresAt });
    const record = this.db.prepare("SELECT * FROM invitations WHERE id = ?").get(id);
    return { invitation: this.mapInvitation(record), rawToken };
  }
  validateInvitationToken(rawToken) {
    const tokenHash = hashInvitationToken(rawToken);
    const row = this.db.prepare("SELECT * FROM invitations WHERE token_hash = ?").get(tokenHash);
    if (!row) {
      return { valid: false, reason: "Invalid invitation token." };
    }
    const inv = this.mapInvitation(row);
    if (inv.revokedAt) {
      return { valid: false, reason: "This invitation has been revoked." };
    }
    if (Date.parse(inv.expiresAt) <= Date.now()) {
      return { valid: false, reason: "This invitation has expired." };
    }
    if (inv.currentUses >= inv.maxUses) {
      return { valid: false, reason: "This invitation has reached its usage limit." };
    }
    return { valid: true, invitation: inv };
  }
  async redeemInvitation(rawToken, email, displayName, password) {
    const normalizedEmail = email.toLowerCase().trim();
    const passwordHash = await hashPassword(password);
    const tokenHash = hashInvitationToken(rawToken);
    const now = (/* @__PURE__ */ new Date()).toISOString();
    const userId = crypto2.randomUUID();
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const row = this.db.prepare("SELECT * FROM invitations WHERE token_hash = ?").get(tokenHash);
      if (!row) throw new Error("Invalid invitation token.");
      const inv = this.mapInvitation(row);
      if (inv.revokedAt) throw new Error("This invitation has been revoked.");
      if (Date.parse(inv.expiresAt) <= Date.now()) throw new Error("This invitation has expired.");
      if (inv.currentUses >= inv.maxUses) throw new Error("Invitation usage limit reached.");
      const existing = this.db.prepare("SELECT id FROM profiles WHERE email = ?").get(normalizedEmail);
      if (existing) throw new Error("An account with this email already exists.");
      const updateRes = this.db.prepare(
        "UPDATE invitations SET current_uses = current_uses + 1 WHERE id = ? AND current_uses < max_uses AND revoked_at IS NULL"
      ).run(inv.id);
      if (updateRes.changes === 0) throw new Error("Invitation could not be redeemed.");
      this.db.prepare(
        `INSERT INTO profiles (id, email, display_name, password_hash, role, status, session_version, invited_by, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, 'active', 1, ?, ?, ?)`
      ).run(userId, normalizedEmail, displayName.trim(), passwordHash, inv.role, inv.createdBy, now, now);
      this.db.prepare(
        `INSERT INTO user_preferences (user_id, preferred_quality, autoplay_next, subtitle_language, subtitle_size, audio_language, updated_at)
           VALUES (?, 'auto', 1, 'en', 'medium', 'en', ?)`
      ).run(userId, now);
      this.logActivity(userId, "auth.invitation_redeemed", "invitation", inv.id, { email: normalizedEmail });
      this.db.exec("COMMIT");
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
    return this.getProfileById(userId);
  }
  listInvitations() {
    const rows = this.db.prepare("SELECT * FROM invitations ORDER BY created_at DESC").all();
    return rows.map((r) => this.mapInvitation(r));
  }
  revokeInvitation(actorId, invitationId) {
    const now = (/* @__PURE__ */ new Date()).toISOString();
    this.db.prepare("UPDATE invitations SET revoked_at = ? WHERE id = ?").run(now, invitationId);
    this.logActivity(actorId, "admin.invitation_revoke", "invitation", invitationId, {});
    const row = this.db.prepare("SELECT * FROM invitations WHERE id = ?").get(invitationId);
    return row ? this.mapInvitation(row) : null;
  }
  // ---------------- CATALOGUE & SOURCES ----------------
  getAvailability(contentType, contentId) {
    const sources = this.getSourcesForContent(contentType, contentId);
    const adapters = new Map(this.listAdapters().map((a) => [a.id, a]));
    let playable = false;
    let downloadable = false;
    let licenseType = null;
    let attributionText = null;
    const formats = /* @__PURE__ */ new Set();
    const qualities = /* @__PURE__ */ new Set();
    let maxFileSizeBytes = 0;
    for (const s of sources) {
      const adapter = adapters.get(s.adapterId);
      if (!adapter || !adapter.isEnabled || s.healthStatus === "unavailable") continue;
      const expired = s.rights.expiresAt ? Date.parse(s.rights.expiresAt) <= Date.now() : false;
      if (!licenseType) {
        licenseType = s.rights.licenseType;
        attributionText = s.rights.attributionText;
      }
      if (!expired && s.rights.streamAllowed && s.rights.licenseType !== "metadata_only") {
        playable = true;
        licenseType = s.rights.licenseType;
        attributionText = s.rights.attributionText;
        for (const a of s.assets) {
          formats.add(a.format);
          qualities.add(a.qualityLabel);
          if (a.fileSizeBytes > maxFileSizeBytes) maxFileSizeBytes = a.fileSizeBytes;
        }
        if (s.rights.downloadAllowed && s.assets.some((a) => !a.isDrmProtected)) {
          downloadable = true;
        }
      }
    }
    return {
      playable,
      downloadable,
      licenseType,
      attributionText,
      formats: Array.from(formats),
      qualities: Array.from(qualities),
      maxFileSizeBytes
    };
  }
  listMovies(includeUnpublished = false) {
    const rows = includeUnpublished ? this.db.prepare("SELECT * FROM movies ORDER BY is_test_fixture ASC, is_featured DESC, created_at DESC").all() : this.db.prepare("SELECT * FROM movies WHERE is_published = 1 ORDER BY is_test_fixture ASC, is_featured DESC, created_at DESC").all();
    return rows.map((r) => this.mapMovie(r));
  }
  getMovieById(id) {
    const row = this.db.prepare("SELECT * FROM movies WHERE id = ?").get(id);
    return row ? this.mapMovie(row) : null;
  }
  listSeries(includeUnpublished = false) {
    const rows = includeUnpublished ? this.db.prepare("SELECT * FROM series ORDER BY is_test_fixture ASC, is_featured DESC, created_at DESC").all() : this.db.prepare("SELECT * FROM series WHERE is_published = 1 ORDER BY is_test_fixture ASC, is_featured DESC, created_at DESC").all();
    return rows.map((r) => this.mapSeries(r));
  }
  getSeriesById(id) {
    const row = this.db.prepare("SELECT * FROM series WHERE id = ?").get(id);
    return row ? this.mapSeries(row) : null;
  }
  hasScrapedContent() {
    const row = this.db.prepare("SELECT COUNT(*) as c FROM movies WHERE is_test_fixture = 0").get();
    return row.c > 0;
  }
  insertScrapedMovieTx(m, isFeatured = false) {
    const existingSource = this.db.prepare("SELECT id FROM media_sources WHERE external_ref = ? LIMIT 1").get(m.externalRef);
    if (existingSource) return false;
    const id = crypto2.randomUUID();
    const sourceId = crypto2.randomUUID();
    const assetId = crypto2.randomUUID();
    const now = (/* @__PURE__ */ new Date()).toISOString();
    this.db.prepare(
      `INSERT INTO movies (id, tmdb_id, title, original_title, overview, release_year, runtime_minutes, language, poster_url, backdrop_url, rating, cast_json, is_published, is_featured, is_test_fixture, created_at, updated_at)
         VALUES (?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, '[]', 1, ?, 0, ?, ?)`
    ).run(
      id,
      m.title,
      m.title,
      m.overview,
      m.releaseYear,
      m.runtimeMinutes,
      m.language || "en",
      m.posterUrl,
      m.backdropUrl,
      m.rating,
      isFeatured ? 1 : 0,
      now,
      now
    );
    for (const genreName of m.genres) {
      const slug = genreName.toLowerCase().replace(/[^a-z0-9]+/g, "-");
      const gRow = this.db.prepare("SELECT id FROM genres WHERE slug = ?").get(slug);
      const genreId = gRow?.id || `genre-${slug}`;
      if (!gRow) {
        this.db.prepare("INSERT OR IGNORE INTO genres (id, slug, name) VALUES (?, ?, ?)").run(genreId, slug, genreName);
      }
      this.db.prepare("INSERT OR IGNORE INTO content_genres (content_type, content_id, genre_id) VALUES (?, ?, ?)").run("movie", id, genreId);
    }
    this.db.prepare(
      `INSERT INTO media_sources (id, adapter_id, content_type, content_id, external_ref, priority, health_status, last_checked_at, created_at, updated_at)
         VALUES (?, 'adapter-pd', 'movie', ?, ?, 5, 'healthy', ?, ?, ?)`
    ).run(sourceId, id, m.externalRef, now, now, now);
    this.db.prepare(
      `INSERT INTO content_rights (id, source_id, license_type, stream_allowed, download_allowed, allowed_regions_json, expires_at, attribution_text, verified_at)
         VALUES (?, ?, 'public_domain', 1, 1, '["GLOBAL"]', NULL, ?, ?)`
    ).run(crypto2.randomUUID(), sourceId, m.attributionText, now);
    this.db.prepare(
      `INSERT INTO media_assets (id, source_id, storage_key_or_url, format, quality_label, file_size_bytes, duration_seconds, is_drm_protected, audio_tracks_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 0, '["en"]', ?)`
    ).run(assetId, sourceId, m.streamUrl, m.format, m.qualityLabel, m.fileSizeBytes, m.durationSeconds, now);
    if (m.subtitleUrl) {
      this.db.prepare(
        `INSERT INTO subtitles (id, content_type, content_id, language_code, label, format, url_or_key, is_default, created_at)
           VALUES (?, 'movie', ?, 'en', 'English', 'vtt', ?, 1, ?)`
      ).run(crypto2.randomUUID(), id, m.subtitleUrl, now);
    }
    return true;
  }
  upsertScrapedMovie(m) {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const inserted = this.insertScrapedMovieTx(m, false);
      this.db.exec("COMMIT");
      return inserted;
    } catch {
      this.db.exec("ROLLBACK");
      return false;
    }
  }
  insertScrapedSeriesTx(s) {
    const existingSource = this.db.prepare("SELECT id FROM media_sources WHERE external_ref LIKE ? LIMIT 1").get(`${s.externalRef}:%`);
    if (existingSource) return false;
    const seriesId = crypto2.randomUUID();
    const seasonId = crypto2.randomUUID();
    const now = (/* @__PURE__ */ new Date()).toISOString();
    this.db.prepare(
      `INSERT INTO series (id, tmdb_id, title, overview, first_air_year, language, poster_url, backdrop_url, rating, cast_json, is_published, is_featured, is_test_fixture, created_at, updated_at)
         VALUES (?, NULL, ?, ?, ?, ?, ?, ?, ?, '[]', 1, 0, 0, ?, ?)`
    ).run(seriesId, s.title, s.overview, s.firstAirYear, s.language || "en", s.posterUrl, s.backdropUrl, s.rating, now, now);
    for (const genreName of s.genres) {
      const slug = genreName.toLowerCase().replace(/[^a-z0-9]+/g, "-");
      const gRow = this.db.prepare("SELECT id FROM genres WHERE slug = ?").get(slug);
      const genreId = gRow?.id || `genre-${slug}`;
      if (!gRow) {
        this.db.prepare("INSERT OR IGNORE INTO genres (id, slug, name) VALUES (?, ?, ?)").run(genreId, slug, genreName);
      }
      this.db.prepare("INSERT OR IGNORE INTO content_genres (content_type, content_id, genre_id) VALUES (?, ?, ?)").run("series", seriesId, genreId);
    }
    this.db.prepare(
      `INSERT INTO seasons (id, series_id, season_number, title, overview, poster_url, air_date, created_at)
         VALUES (?, ?, 1, 'Season 1', ?, ?, NULL, ?)`
    ).run(seasonId, seriesId, s.overview, s.posterUrl, now);
    for (const ep of s.episodes) {
      const epId = crypto2.randomUUID();
      const sourceId = crypto2.randomUUID();
      const assetId = crypto2.randomUUID();
      this.db.prepare(
        `INSERT INTO episodes (id, series_id, season_id, episode_number, title, overview, runtime_minutes, still_url, air_date, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)`
      ).run(epId, seriesId, seasonId, ep.episodeNumber, ep.title, ep.overview, ep.runtimeMinutes, ep.stillUrl, now, now);
      this.db.prepare(
        `INSERT INTO media_sources (id, adapter_id, content_type, content_id, external_ref, priority, health_status, last_checked_at, created_at, updated_at)
           VALUES (?, 'adapter-pd', 'episode', ?, ?, 5, 'healthy', ?, ?, ?)`
      ).run(sourceId, epId, `${s.externalRef}:ep${ep.episodeNumber}`, now, now, now);
      this.db.prepare(
        `INSERT INTO content_rights (id, source_id, license_type, stream_allowed, download_allowed, allowed_regions_json, expires_at, attribution_text, verified_at)
           VALUES (?, ?, 'public_domain', 1, 1, '["GLOBAL"]', NULL, ?, ?)`
      ).run(crypto2.randomUUID(), sourceId, `${s.sourceSite} (Public Domain)`, now);
      this.db.prepare(
        `INSERT INTO media_assets (id, source_id, storage_key_or_url, format, quality_label, file_size_bytes, duration_seconds, is_drm_protected, audio_tracks_json, created_at)
           VALUES (?, ?, ?, ?, '720p', ?, ?, 0, '["en"]', ?)`
      ).run(assetId, sourceId, ep.streamUrl, ep.format, ep.fileSizeBytes, ep.durationSeconds, now);
    }
    return true;
  }
  upsertScrapedSeries(s) {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const inserted = this.insertScrapedSeriesTx(s);
      this.db.exec("COMMIT");
      return inserted;
    } catch {
      this.db.exec("ROLLBACK");
      return false;
    }
  }
  getEpisodeById(id) {
    const row = this.db.prepare(
      `SELECT e.*, se.season_number
         FROM episodes e
         JOIN seasons se ON se.id = e.season_id
         WHERE e.id = ?`
    ).get(id);
    return row ? this.mapEpisode(row) : null;
  }
  searchCatalog(params) {
    const q = (params.q || "").trim().toLowerCase();
    const type = params.type || "all";
    let movies = type === "series" ? [] : this.listMovies(false);
    let series = type === "movie" ? [] : this.listSeries(false);
    const matchesQuery = (title, overview, cast, year, lang, genres) => {
      if (params.genre && !genres.some((g) => g.toLowerCase() === params.genre.toLowerCase())) return false;
      if (params.year && year !== params.year) return false;
      if (params.language && lang.toLowerCase() !== params.language.toLowerCase()) return false;
      if (!q) return true;
      const inTitle = title.toLowerCase().includes(q);
      const inOverview = overview.toLowerCase().includes(q);
      const inCast = cast.some((c) => c.name.toLowerCase().includes(q) || c.character.toLowerCase().includes(q));
      const inYear = year ? String(year) === q : false;
      const inGenre = genres.some((g) => g.toLowerCase().includes(q));
      return inTitle || inOverview || inCast || inYear || inGenre;
    };
    movies = movies.filter(
      (m) => matchesQuery(m.title, m.overview, m.cast, m.releaseYear, m.language, m.genres)
    );
    series = series.filter(
      (s) => matchesQuery(s.title, s.overview, s.cast, s.firstAirYear, s.language, s.genres)
    );
    const sortFn = params.sort || "relevance";
    if (sortFn === "year_desc") {
      movies.sort((a, b) => (b.releaseYear || 0) - (a.releaseYear || 0));
      series.sort((a, b) => (b.firstAirYear || 0) - (a.firstAirYear || 0));
    } else if (sortFn === "rating_desc") {
      movies.sort((a, b) => (b.rating || 0) - (a.rating || 0));
      series.sort((a, b) => (b.rating || 0) - (a.rating || 0));
    } else if (sortFn === "title_asc") {
      movies.sort((a, b) => a.title.localeCompare(b.title));
      series.sort((a, b) => a.title.localeCompare(b.title));
    }
    return { movies, series };
  }
  getSourcesForContent(contentType, contentId) {
    const sourceRows = this.db.prepare("SELECT * FROM media_sources WHERE content_type = ? AND content_id = ? ORDER BY priority ASC").all(contentType, contentId);
    return sourceRows.map((sr) => {
      const sourceId = String(sr.id);
      const rightsRow = this.db.prepare("SELECT * FROM content_rights WHERE source_id = ?").get(sourceId);
      const assetRows = this.db.prepare("SELECT * FROM media_assets WHERE source_id = ? ORDER BY file_size_bytes DESC").all(sourceId);
      const assets = assetRows.map((ar) => ({
        id: String(ar.id),
        sourceId,
        storageKeyOrUrl: String(ar.storage_key_or_url),
        format: ar.format,
        qualityLabel: String(ar.quality_label),
        fileSizeBytes: Number(ar.file_size_bytes),
        durationSeconds: Number(ar.duration_seconds),
        isDrmProtected: Boolean(ar.is_drm_protected),
        checksumSha256: ar.checksum_sha256 ? String(ar.checksum_sha256) : null,
        audioTracks: JSON.parse(String(ar.audio_tracks_json || '["en"]'))
      }));
      return {
        id: sourceId,
        adapterId: String(sr.adapter_id),
        contentType,
        contentId,
        externalRef: sr.external_ref ? String(sr.external_ref) : null,
        priority: Number(sr.priority),
        healthStatus: sr.health_status,
        lastCheckedAt: sr.last_checked_at ? String(sr.last_checked_at) : null,
        lastError: sr.last_error ? String(sr.last_error) : null,
        rights: rightsRow ? {
          id: String(rightsRow.id),
          sourceId,
          licenseType: rightsRow.license_type,
          streamAllowed: Boolean(rightsRow.stream_allowed),
          downloadAllowed: Boolean(rightsRow.download_allowed),
          allowedRegions: JSON.parse(String(rightsRow.allowed_regions_json || '["GLOBAL"]')),
          expiresAt: rightsRow.expires_at ? String(rightsRow.expires_at) : null,
          attributionText: rightsRow.attribution_text ? String(rightsRow.attribution_text) : null
        } : {
          id: `missing-${sourceId}`,
          sourceId,
          licenseType: "metadata_only",
          streamAllowed: false,
          downloadAllowed: false,
          allowedRegions: ["GLOBAL"],
          expiresAt: null,
          attributionText: null
        },
        assets
      };
    });
  }
  getAssetById(assetId) {
    const ar = this.db.prepare("SELECT * FROM media_assets WHERE id = ?").get(assetId);
    if (!ar) return null;
    return {
      id: String(ar.id),
      sourceId: String(ar.source_id),
      storageKeyOrUrl: String(ar.storage_key_or_url),
      format: ar.format,
      qualityLabel: String(ar.quality_label),
      fileSizeBytes: Number(ar.file_size_bytes),
      durationSeconds: Number(ar.duration_seconds),
      isDrmProtected: Boolean(ar.is_drm_protected),
      checksumSha256: ar.checksum_sha256 ? String(ar.checksum_sha256) : null,
      audioTracks: JSON.parse(String(ar.audio_tracks_json || '["en"]'))
    };
  }
  getSubtitlesForContent(contentType, contentId) {
    const rows = this.db.prepare("SELECT * FROM subtitles WHERE content_type = ? AND content_id = ?").all(contentType, contentId);
    return rows.map((r) => ({
      id: String(r.id),
      contentType,
      contentId,
      languageCode: String(r.language_code),
      label: String(r.label),
      format: r.format,
      urlOrKey: String(r.url_or_key),
      isDefault: Boolean(r.is_default)
    }));
  }
  // ---------------- ADMIN CONTENT CRUD ----------------
  createMovie(actorId, input) {
    const id = crypto2.randomUUID();
    const now = (/* @__PURE__ */ new Date()).toISOString();
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.db.prepare(
        `INSERT INTO movies (id, tmdb_id, title, original_title, overview, release_year, runtime_minutes, language, poster_url, backdrop_url, rating, cast_json, is_published, is_featured, is_test_fixture, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '[]', 1, ?, ?, ?, ?)`
      ).run(
        id,
        input.tmdbId ?? null,
        input.title.trim(),
        input.title.trim(),
        input.overview.trim(),
        input.releaseYear ?? null,
        input.runtimeMinutes ?? null,
        input.language || "en",
        input.posterUrl || null,
        input.backdropUrl || null,
        input.rating ?? null,
        input.isFeatured ? 1 : 0,
        input.isTestFixture ? 1 : 0,
        now,
        now
      );
      for (const genreName of input.genres || []) {
        const slug = genreName.toLowerCase().replace(/[^a-z0-9]+/g, "-");
        const gRow = this.db.prepare("SELECT id FROM genres WHERE slug = ?").get(slug);
        const genreId = gRow?.id || `genre-${slug}`;
        if (!gRow) {
          this.db.prepare("INSERT OR IGNORE INTO genres (id, slug, name) VALUES (?, ?, ?)").run(genreId, slug, genreName);
        }
        this.db.prepare("INSERT OR IGNORE INTO content_genres (content_type, content_id, genre_id) VALUES (?, ?, ?)").run("movie", id, genreId);
      }
      if (input.source) {
        const sourceId = crypto2.randomUUID();
        const assetId = crypto2.randomUUID();
        this.db.prepare(
          `INSERT INTO media_sources (id, adapter_id, content_type, content_id, external_ref, priority, health_status, last_checked_at, created_at, updated_at)
             VALUES (?, ?, 'movie', ?, ?, 10, 'healthy', ?, ?, ?)`
        ).run(sourceId, input.source.adapterId, id, input.source.storageKeyOrUrl, now, now, now);
        this.db.prepare(
          `INSERT INTO content_rights (id, source_id, license_type, stream_allowed, download_allowed, allowed_regions_json, expires_at, attribution_text, verified_at)
             VALUES (?, ?, ?, ?, ?, '["GLOBAL"]', ?, ?, ?)`
        ).run(
          crypto2.randomUUID(),
          sourceId,
          input.source.licenseType,
          input.source.streamAllowed ? 1 : 0,
          input.source.downloadAllowed ? 1 : 0,
          input.source.expiresAt ?? null,
          input.source.attributionText ?? null,
          now
        );
        this.db.prepare(
          `INSERT INTO media_assets (id, source_id, storage_key_or_url, format, quality_label, file_size_bytes, duration_seconds, is_drm_protected, audio_tracks_json, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, 0, '["en"]', ?)`
        ).run(
          assetId,
          sourceId,
          input.source.storageKeyOrUrl,
          input.source.format,
          input.source.qualityLabel,
          input.source.fileSizeBytes ?? 0,
          input.source.durationSeconds ?? 0,
          now
        );
      }
      this.logActivity(actorId, "admin.movie_create", "movie", id, { title: input.title });
      this.db.exec("COMMIT");
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
    return this.getMovieById(id);
  }
  deleteMovie(actorId, movieId) {
    const res = this.db.prepare("DELETE FROM movies WHERE id = ?").run(movieId);
    if (res.changes > 0) {
      this.logActivity(actorId, "admin.movie_delete", "movie", movieId, {});
      return true;
    }
    return false;
  }
  updateMovie(actorId, movieId, patch) {
    const existing = this.getMovieById(movieId);
    if (!existing) return null;
    const now = (/* @__PURE__ */ new Date()).toISOString();
    this.db.prepare(
      `UPDATE movies
         SET title = ?, overview = ?, release_year = ?, runtime_minutes = ?, language = ?,
             poster_url = ?, backdrop_url = ?, is_published = ?, is_featured = ?, updated_at = ?
         WHERE id = ?`
    ).run(
      patch.title?.trim() ?? existing.title,
      patch.overview?.trim() ?? existing.overview,
      patch.releaseYear !== void 0 ? patch.releaseYear : existing.releaseYear,
      patch.runtimeMinutes !== void 0 ? patch.runtimeMinutes : existing.runtimeMinutes,
      patch.language ?? existing.language,
      patch.posterUrl !== void 0 ? patch.posterUrl : existing.posterUrl,
      patch.backdropUrl !== void 0 ? patch.backdropUrl : existing.backdropUrl,
      patch.isPublished !== void 0 ? patch.isPublished ? 1 : 0 : existing.isPublished ? 1 : 0,
      patch.isFeatured !== void 0 ? patch.isFeatured ? 1 : 0 : existing.isFeatured ? 1 : 0,
      now,
      movieId
    );
    this.logActivity(actorId, "admin.movie_update", "movie", movieId, { title: patch.title ?? existing.title });
    return this.getMovieById(movieId);
  }
  createSeries(actorId, input) {
    const id = crypto2.randomUUID();
    const now = (/* @__PURE__ */ new Date()).toISOString();
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.db.prepare(
        `INSERT INTO series (id, tmdb_id, title, overview, first_air_year, language, poster_url, backdrop_url, rating, cast_json, is_published, is_featured, is_test_fixture, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, '[]', 1, ?, 0, ?, ?)`
      ).run(
        id,
        input.tmdbId ?? null,
        input.title.trim(),
        input.overview.trim(),
        input.firstAirYear ?? null,
        input.language || "en",
        input.posterUrl || null,
        input.backdropUrl || null,
        input.rating ?? null,
        input.isFeatured ? 1 : 0,
        now,
        now
      );
      for (const genreName of input.genres || []) {
        const slug = genreName.toLowerCase().replace(/[^a-z0-9]+/g, "-");
        const gRow = this.db.prepare("SELECT id FROM genres WHERE slug = ?").get(slug);
        const genreId = gRow?.id || `genre-${slug}`;
        if (!gRow) {
          this.db.prepare("INSERT OR IGNORE INTO genres (id, slug, name) VALUES (?, ?, ?)").run(genreId, slug, genreName);
        }
        this.db.prepare("INSERT OR IGNORE INTO content_genres (content_type, content_id, genre_id) VALUES (?, ?, ?)").run("series", id, genreId);
      }
      this.logActivity(actorId, "admin.series_create", "series", id, { title: input.title });
      this.db.exec("COMMIT");
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
    return this.getSeriesById(id);
  }
  addSeason(actorId, seriesId, input) {
    const id = crypto2.randomUUID();
    const now = (/* @__PURE__ */ new Date()).toISOString();
    this.db.prepare(
      `INSERT INTO seasons (id, series_id, season_number, title, overview, poster_url, air_date, created_at)
         VALUES (?, ?, ?, ?, ?, NULL, NULL, ?)`
    ).run(id, seriesId, input.seasonNumber, input.title.trim(), (input.overview || "").trim(), now);
    this.logActivity(actorId, "admin.season_create", "season", id, { seriesId, seasonNumber: input.seasonNumber });
    const ser = this.getSeriesById(seriesId);
    return ser.seasons.find((s) => s.id === id);
  }
  addEpisode(actorId, seasonId, input) {
    const seasonRow = this.db.prepare("SELECT series_id FROM seasons WHERE id = ?").get(seasonId);
    if (!seasonRow) throw new Error("Season not found.");
    const id = crypto2.randomUUID();
    const now = (/* @__PURE__ */ new Date()).toISOString();
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.db.prepare(
        `INSERT INTO episodes (id, series_id, season_id, episode_number, title, overview, runtime_minutes, still_url, air_date, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?, ?)`
      ).run(
        id,
        seasonRow.series_id,
        seasonId,
        input.episodeNumber,
        input.title.trim(),
        (input.overview || "").trim(),
        input.runtimeMinutes ?? null,
        now,
        now
      );
      if (input.source) {
        const sourceId = crypto2.randomUUID();
        this.db.prepare(
          `INSERT INTO media_sources (id, adapter_id, content_type, content_id, external_ref, priority, health_status, last_checked_at, created_at, updated_at)
             VALUES (?, ?, 'episode', ?, ?, 10, 'healthy', ?, ?, ?)`
        ).run(sourceId, input.source.adapterId, id, input.source.storageKeyOrUrl, now, now, now);
        this.db.prepare(
          `INSERT INTO content_rights (id, source_id, license_type, stream_allowed, download_allowed, allowed_regions_json, expires_at, attribution_text, verified_at)
             VALUES (?, ?, ?, ?, ?, '["GLOBAL"]', ?, NULL, ?)`
        ).run(
          crypto2.randomUUID(),
          sourceId,
          input.source.licenseType,
          input.source.streamAllowed ? 1 : 0,
          input.source.downloadAllowed ? 1 : 0,
          input.source.expiresAt ?? null,
          now
        );
        this.db.prepare(
          `INSERT INTO media_assets (id, source_id, storage_key_or_url, format, quality_label, file_size_bytes, duration_seconds, is_drm_protected, audio_tracks_json, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, 0, '["en"]', ?)`
        ).run(
          crypto2.randomUUID(),
          sourceId,
          input.source.storageKeyOrUrl,
          input.source.format,
          input.source.qualityLabel,
          input.source.fileSizeBytes ?? 0,
          input.source.durationSeconds ?? 0,
          now
        );
      }
      this.logActivity(actorId, "admin.episode_create", "episode", id, { title: input.title });
      this.db.exec("COMMIT");
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
    return this.getEpisodeById(id);
  }
  deleteSeries(actorId, seriesId) {
    const res = this.db.prepare("DELETE FROM series WHERE id = ?").run(seriesId);
    if (res.changes > 0) {
      this.logActivity(actorId, "admin.series_delete", "series", seriesId, {});
      return true;
    }
    return false;
  }
  addMediaSource(actorId, input) {
    const sourceId = crypto2.randomUUID();
    const now = (/* @__PURE__ */ new Date()).toISOString();
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.db.prepare(
        `INSERT INTO media_sources (id, adapter_id, content_type, content_id, external_ref, priority, health_status, last_checked_at, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, 20, 'healthy', ?, ?, ?)`
      ).run(sourceId, input.adapterId, input.contentType, input.contentId, input.storageKeyOrUrl, now, now, now);
      this.db.prepare(
        `INSERT INTO content_rights (id, source_id, license_type, stream_allowed, download_allowed, allowed_regions_json, expires_at, attribution_text, verified_at)
           VALUES (?, ?, ?, ?, ?, '["GLOBAL"]', ?, ?, ?)`
      ).run(
        crypto2.randomUUID(),
        sourceId,
        input.licenseType,
        input.streamAllowed ? 1 : 0,
        input.downloadAllowed ? 1 : 0,
        input.expiresAt ?? null,
        input.attributionText ?? null,
        now
      );
      this.db.prepare(
        `INSERT INTO media_assets (id, source_id, storage_key_or_url, format, quality_label, file_size_bytes, duration_seconds, is_drm_protected, audio_tracks_json, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, 0, '["en"]', ?)`
      ).run(
        crypto2.randomUUID(),
        sourceId,
        input.storageKeyOrUrl,
        input.format,
        input.qualityLabel,
        input.fileSizeBytes ?? 0,
        input.durationSeconds ?? 0,
        now
      );
      this.logActivity(actorId, "admin.source_add", input.contentType, input.contentId, { sourceId });
      this.db.exec("COMMIT");
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
    return this.getSourcesForContent(input.contentType, input.contentId).find((s) => s.id === sourceId);
  }
  deleteMediaSource(actorId, sourceId) {
    const res = this.db.prepare("DELETE FROM media_sources WHERE id = ?").run(sourceId);
    if (res.changes > 0) {
      this.logActivity(actorId, "admin.source_delete", "media_source", sourceId, {});
      return true;
    }
    return false;
  }
  addSubtitle(actorId, input) {
    const id = crypto2.randomUUID();
    const now = (/* @__PURE__ */ new Date()).toISOString();
    this.db.prepare(
      `INSERT INTO subtitles (id, content_type, content_id, language_code, label, format, url_or_key, is_default, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      id,
      input.contentType,
      input.contentId,
      input.languageCode,
      input.label,
      input.format,
      input.urlOrKey,
      input.isDefault ? 1 : 0,
      now
    );
    this.logActivity(actorId, "admin.subtitle_add", input.contentType, input.contentId, {
      languageCode: input.languageCode
    });
    return this.getSubtitlesForContent(input.contentType, input.contentId).find((s) => s.id === id);
  }
  // ---------------- WATCH PROGRESS, WATCHLIST & FAVORITES ----------------
  syncWatchProgress(event) {
    const existingRow = this.db.prepare("SELECT * FROM watch_progress WHERE user_id = ? AND content_type = ? AND content_id = ?").get(event.userId, event.contentType, event.contentId);
    const existing = existingRow ? {
      positionSeconds: Number(existingRow.position_seconds),
      durationSeconds: Number(existingRow.duration_seconds),
      completed: Boolean(existingRow.completed),
      lastPlaybackAt: String(existingRow.last_playback_at)
    } : null;
    const resolution = resolveProgressConflict(event, existing);
    const now = (/* @__PURE__ */ new Date()).toISOString();
    if (resolution.accepted) {
      if (existingRow) {
        this.db.prepare(
          `UPDATE watch_progress
             SET position_seconds = ?, duration_seconds = ?, completed = ?, last_playback_at = ?, last_synced_at = ?
             WHERE id = ?`
        ).run(
          resolution.record.positionSeconds,
          resolution.record.durationSeconds,
          resolution.record.completed ? 1 : 0,
          resolution.record.lastPlaybackAt,
          now,
          String(existingRow.id)
        );
      } else {
        this.db.prepare(
          `INSERT INTO watch_progress (id, user_id, content_type, content_id, position_seconds, duration_seconds, completed, last_playback_at, last_synced_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
        ).run(
          crypto2.randomUUID(),
          event.userId,
          event.contentType,
          event.contentId,
          resolution.record.positionSeconds,
          resolution.record.durationSeconds,
          resolution.record.completed ? 1 : 0,
          resolution.record.lastPlaybackAt,
          now
        );
      }
    }
    const finalRow = this.db.prepare("SELECT * FROM watch_progress WHERE user_id = ? AND content_type = ? AND content_id = ?").get(event.userId, event.contentType, event.contentId);
    return {
      accepted: resolution.accepted,
      reason: resolution.reason,
      progress: this.mapProgress(finalRow)
    };
  }
  getUserWatchProgress(userId) {
    const rows = this.db.prepare("SELECT * FROM watch_progress WHERE user_id = ? ORDER BY last_playback_at DESC").all(userId);
    return rows.map((r) => this.mapProgress(r));
  }
  getWatchlist(userId) {
    const rows = this.db.prepare("SELECT content_type, content_id, created_at FROM watchlists WHERE user_id = ? ORDER BY created_at DESC").all(userId);
    return rows.map((r) => ({
      contentType: r.content_type,
      contentId: String(r.content_id),
      createdAt: String(r.created_at)
    }));
  }
  toggleWatchlist(userId, contentType, contentId) {
    const existing = this.db.prepare("SELECT id FROM watchlists WHERE user_id = ? AND content_type = ? AND content_id = ?").get(userId, contentType, contentId);
    if (existing) {
      this.db.prepare("DELETE FROM watchlists WHERE id = ?").run(existing.id);
      return { saved: false };
    }
    this.db.prepare("INSERT INTO watchlists (id, user_id, content_type, content_id, created_at) VALUES (?, ?, ?, ?, ?)").run(crypto2.randomUUID(), userId, contentType, contentId, (/* @__PURE__ */ new Date()).toISOString());
    return { saved: true };
  }
  getFavorites(userId) {
    const rows = this.db.prepare("SELECT content_type, content_id, created_at FROM favorites WHERE user_id = ? ORDER BY created_at DESC").all(userId);
    return rows.map((r) => ({
      contentType: r.content_type,
      contentId: String(r.content_id),
      createdAt: String(r.created_at)
    }));
  }
  toggleFavorite(userId, contentType, contentId) {
    const existing = this.db.prepare("SELECT id FROM favorites WHERE user_id = ? AND content_type = ? AND content_id = ?").get(userId, contentType, contentId);
    if (existing) {
      this.db.prepare("DELETE FROM favorites WHERE id = ?").run(existing.id);
      return { favorited: false };
    }
    this.db.prepare("INSERT INTO favorites (id, user_id, content_type, content_id, created_at) VALUES (?, ?, ?, ?, ?)").run(crypto2.randomUUID(), userId, contentType, contentId, (/* @__PURE__ */ new Date()).toISOString());
    return { favorited: true };
  }
  // ---------------- RECOMMENDATIONS ----------------
  getOrCreateGuestUserId() {
    const existing = this.db.prepare("SELECT id FROM profiles WHERE id = ?").get("usr-guest");
    if (existing) return existing.id;
    const now = (/* @__PURE__ */ new Date()).toISOString();
    this.db.prepare(
      `INSERT INTO profiles (id, email, display_name, password_hash, role, status, session_version, created_at, updated_at)
         VALUES (?, ?, ?, ?, 'member', 'active', 1, ?, ?)`
    ).run("usr-guest", "guest@cinema.local", "Viewer", "locked-guest-account", now, now);
    return "usr-guest";
  }
  createRecommendation(input) {
    const id = crypto2.randomUUID();
    const shareCode = `rec_${crypto2.randomBytes(6).toString("base64url")}`;
    const now = (/* @__PURE__ */ new Date()).toISOString();
    this.db.prepare(
      `INSERT INTO recommendations (id, user_id, author_name, content_type, content_id, title, poster_url, note, share_code, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      id,
      input.userId,
      input.authorName,
      input.contentType,
      input.contentId,
      input.title,
      input.posterUrl,
      input.note.trim(),
      shareCode,
      now
    );
    return this.getRecommendationByShareCode(shareCode);
  }
  listRecommendations(limit = 20) {
    const rows = this.db.prepare("SELECT * FROM recommendations ORDER BY created_at DESC LIMIT ?").all(limit);
    return rows.map((r) => this.mapRecommendation(r));
  }
  getRecommendationByShareCode(shareCode) {
    const row = this.db.prepare("SELECT * FROM recommendations WHERE share_code = ?").get(shareCode);
    return row ? this.mapRecommendation(row) : null;
  }
  // ---------------- DOWNLOADS & PREFERENCES ----------------
  upsertDownloadRecord(input) {
    const now = (/* @__PURE__ */ new Date()).toISOString();
    const existing = this.db.prepare("SELECT id FROM downloads WHERE user_id = ? AND asset_id = ? AND device_id = ?").get(input.userId, input.assetId, input.deviceId);
    if (existing) {
      this.db.prepare(
        `UPDATE downloads
           SET status = ?, quality = ?, bytes_downloaded = ?, total_bytes = ?, error_message = ?, updated_at = ?
           WHERE id = ?`
      ).run(
        input.status,
        input.quality,
        input.bytesDownloaded,
        input.totalBytes,
        input.errorMessage ?? null,
        now,
        existing.id
      );
    } else {
      this.db.prepare(
        `INSERT INTO downloads (id, user_id, asset_id, content_type, content_id, device_id, platform, status, quality, bytes_downloaded, total_bytes, error_message, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(
        crypto2.randomUUID(),
        input.userId,
        input.assetId,
        input.contentType,
        input.contentId,
        input.deviceId,
        input.platform,
        input.status,
        input.quality,
        input.bytesDownloaded,
        input.totalBytes,
        input.errorMessage ?? null,
        now
      );
    }
    return this.listDownloadsForUser(input.userId).find(
      (d) => d.assetId === input.assetId && d.deviceId === input.deviceId
    );
  }
  listDownloadsForUser(userId) {
    const rows = this.db.prepare("SELECT * FROM downloads WHERE user_id = ? AND status != ? ORDER BY updated_at DESC").all(userId, "deleted");
    return rows.map((r) => {
      const cType = r.content_type;
      const cId = String(r.content_id);
      let title = "Untitled";
      let posterUrl = null;
      if (cType === "movie") {
        const m = this.getMovieById(cId);
        if (m) {
          title = m.title;
          posterUrl = m.posterUrl;
        }
      } else {
        const ep = this.getEpisodeById(cId);
        if (ep) {
          const ser = this.getSeriesById(ep.seriesId);
          title = `${ser?.title || "Series"} \xB7 S${ep.seasonNumber}E${ep.episodeNumber} \u2014 ${ep.title}`;
          posterUrl = ser?.posterUrl || ep.stillUrl;
        }
      }
      return {
        id: String(r.id),
        userId: String(r.user_id),
        assetId: String(r.asset_id),
        contentType: cType,
        contentId: cId,
        title,
        posterUrl,
        deviceId: String(r.device_id),
        platform: r.platform,
        status: r.status,
        quality: String(r.quality),
        bytesDownloaded: Number(r.bytes_downloaded),
        totalBytes: Number(r.total_bytes),
        errorMessage: r.error_message ? String(r.error_message) : null,
        updatedAt: String(r.updated_at)
      };
    });
  }
  deleteDownloadRecord(userId, downloadId) {
    const res = this.db.prepare("DELETE FROM downloads WHERE id = ? AND user_id = ?").run(downloadId, userId);
    return res.changes > 0;
  }
  getUserPreferences(userId) {
    const row = this.db.prepare("SELECT * FROM user_preferences WHERE user_id = ?").get(userId);
    if (!row) {
      return {
        userId,
        preferredQuality: "auto",
        autoplayNext: true,
        subtitleLanguage: "en",
        subtitleSize: "medium",
        audioLanguage: "en"
      };
    }
    return {
      userId,
      preferredQuality: String(row.preferred_quality),
      autoplayNext: Boolean(row.autoplay_next),
      subtitleLanguage: String(row.subtitle_language),
      subtitleSize: row.subtitle_size,
      audioLanguage: String(row.audio_language)
    };
  }
  updateUserPreferences(userId, patch) {
    const current = this.getUserPreferences(userId);
    const merged = {
      userId,
      preferredQuality: patch.preferredQuality ?? current.preferredQuality,
      autoplayNext: patch.autoplayNext ?? current.autoplayNext,
      subtitleLanguage: patch.subtitleLanguage ?? current.subtitleLanguage,
      subtitleSize: patch.subtitleSize ?? current.subtitleSize,
      audioLanguage: patch.audioLanguage ?? current.audioLanguage
    };
    const now = (/* @__PURE__ */ new Date()).toISOString();
    this.db.prepare(
      `INSERT INTO user_preferences (user_id, preferred_quality, autoplay_next, subtitle_language, subtitle_size, audio_language, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(user_id) DO UPDATE SET
           preferred_quality = excluded.preferred_quality,
           autoplay_next = excluded.autoplay_next,
           subtitle_language = excluded.subtitle_language,
           subtitle_size = excluded.subtitle_size,
           audio_language = excluded.audio_language,
           updated_at = excluded.updated_at`
    ).run(
      userId,
      merged.preferredQuality,
      merged.autoplayNext ? 1 : 0,
      merged.subtitleLanguage,
      merged.subtitleSize,
      merged.audioLanguage,
      now
    );
    return merged;
  }
  // ---------------- ADAPTERS, LOGS & ADMIN STATS ----------------
  listAdapters() {
    const rows = this.db.prepare("SELECT * FROM source_adapters ORDER BY priority ASC").all();
    return rows.map((r) => ({
      id: String(r.id),
      name: String(r.name),
      adapterType: r.adapter_type,
      isEnabled: Boolean(r.is_enabled),
      priority: Number(r.priority),
      healthStatus: r.health_status,
      lastSyncAt: r.last_sync_at ? String(r.last_sync_at) : null,
      lastError: r.last_error ? String(r.last_error) : null
    }));
  }
  toggleAdapter(actorId, adapterId, isEnabled) {
    const now = (/* @__PURE__ */ new Date()).toISOString();
    this.db.prepare("UPDATE source_adapters SET is_enabled = ?, updated_at = ? WHERE id = ?").run(isEnabled ? 1 : 0, now, adapterId);
    this.logActivity(actorId, "admin.adapter_toggle", "source_adapter", adapterId, { isEnabled });
    return this.listAdapters().find((a) => a.id === adapterId) || null;
  }
  runSourceHealthCheck(actorId) {
    const now = (/* @__PURE__ */ new Date()).toISOString();
    const sources = this.db.prepare("SELECT * FROM media_sources").all();
    let healthy = 0;
    let unavailable = 0;
    for (const s of sources) {
      const assets = this.db.prepare("SELECT id FROM media_assets WHERE source_id = ?").all(String(s.id));
      const status = assets.length > 0 ? "healthy" : "unavailable";
      if (status === "healthy") healthy += 1;
      else unavailable += 1;
      this.db.prepare("UPDATE media_sources SET health_status = ?, last_checked_at = ?, updated_at = ? WHERE id = ?").run(status, now, now, String(s.id));
    }
    this.db.prepare("UPDATE source_adapters SET last_sync_at = ?, updated_at = ?").run(now, now);
    this.logActivity(actorId, "admin.source_health_check", "source_adapter", null, {
      checkedSources: sources.length,
      healthy,
      unavailable
    });
    return { checkedSources: sources.length, healthy, unavailable };
  }
  getAdminStats() {
    const totalUsers = this.db.prepare("SELECT COUNT(*) as c FROM profiles").get().c;
    const activeUsers = this.db.prepare("SELECT COUNT(*) as c FROM profiles WHERE status = 'active'").get().c;
    const totalMovies = this.db.prepare("SELECT COUNT(*) as c FROM movies").get().c;
    const totalSeries = this.db.prepare("SELECT COUNT(*) as c FROM series").get().c;
    const totalEpisodes = this.db.prepare("SELECT COUNT(*) as c FROM episodes").get().c;
    const availableSources = this.db.prepare("SELECT COUNT(*) as c FROM media_sources WHERE health_status = 'healthy'").get().c;
    const failedSources = this.db.prepare("SELECT COUNT(*) as c FROM media_sources WHERE health_status != 'healthy'").get().c;
    const totalDownloads = this.db.prepare("SELECT COUNT(*) as c FROM downloads WHERE status = 'completed'").get().c;
    const storageBytes = this.db.prepare("SELECT COALESCE(SUM(file_size_bytes), 0) as s FROM media_assets").get().s;
    return {
      totalUsers,
      activeUsers,
      totalMovies,
      totalSeries,
      totalEpisodes,
      availableSources,
      failedSources,
      totalDownloads,
      storageBytes
    };
  }
  logActivity(actorId, action, targetType, targetId, metadata) {
    this.db.prepare(
      `INSERT INTO activity_logs (id, actor_id, action, target_type, target_id, metadata_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`
    ).run(crypto2.randomUUID(), actorId, action, targetType, targetId, JSON.stringify(metadata), (/* @__PURE__ */ new Date()).toISOString());
  }
  listActivityLogs(limit = 50) {
    const rows = this.db.prepare(
      `SELECT l.*, p.email as actor_email
         FROM activity_logs l
         LEFT JOIN profiles p ON p.id = l.actor_id
         ORDER BY l.created_at DESC
         LIMIT ?`
    ).all(limit);
    return rows.map((r) => ({
      id: String(r.id),
      actorId: r.actor_id ? String(r.actor_id) : null,
      actorEmail: r.actor_email ? String(r.actor_email) : null,
      action: String(r.action),
      targetType: String(r.target_type),
      targetId: r.target_id ? String(r.target_id) : null,
      metadata: JSON.parse(String(r.metadata_json || "{}")),
      createdAt: String(r.created_at)
    }));
  }
  // ---------------- MAPPERS ----------------
  mapProfile(row) {
    return {
      id: row.id,
      email: row.email,
      displayName: row.display_name,
      role: row.role,
      status: row.status,
      sessionVersion: row.session_version,
      invitedBy: row.invited_by,
      createdAt: row.created_at,
      updatedAt: row.updated_at
    };
  }
  mapInvitation(row) {
    return {
      id: String(row.id),
      label: row.label ? String(row.label) : null,
      role: row.role,
      createdBy: String(row.created_by),
      expiresAt: String(row.expires_at),
      maxUses: Number(row.max_uses),
      currentUses: Number(row.current_uses),
      revokedAt: row.revoked_at ? String(row.revoked_at) : null,
      createdAt: String(row.created_at)
    };
  }
  getTaxonomyNames(kind, contentType, contentId) {
    const sql = kind === "genres" ? "SELECT t.name FROM genres t JOIN content_genres j ON j.genre_id = t.id WHERE j.content_type = ? AND j.content_id = ?" : "SELECT t.name FROM categories t JOIN content_categories j ON j.category_id = t.id WHERE j.content_type = ? AND j.content_id = ?";
    const rows = this.db.prepare(sql).all(contentType, contentId);
    return rows.map((r) => r.name);
  }
  mapMovie(row) {
    const id = String(row.id);
    return {
      id,
      tmdbId: row.tmdb_id !== null && row.tmdb_id !== void 0 ? Number(row.tmdb_id) : null,
      title: String(row.title),
      originalTitle: row.original_title ? String(row.original_title) : null,
      overview: String(row.overview || ""),
      releaseYear: row.release_year !== null && row.release_year !== void 0 ? Number(row.release_year) : null,
      runtimeMinutes: row.runtime_minutes !== null && row.runtime_minutes !== void 0 ? Number(row.runtime_minutes) : null,
      language: String(row.language || "en"),
      posterUrl: row.poster_url ? String(row.poster_url) : null,
      backdropUrl: row.backdrop_url ? String(row.backdrop_url) : null,
      rating: row.rating !== null && row.rating !== void 0 ? Number(row.rating) : null,
      cast: JSON.parse(String(row.cast_json || "[]")),
      genres: this.getTaxonomyNames("genres", "movie", id),
      categories: this.getTaxonomyNames("categories", "movie", id),
      isPublished: Boolean(row.is_published),
      isFeatured: Boolean(row.is_featured),
      isTestFixture: Boolean(row.is_test_fixture),
      createdAt: String(row.created_at),
      availability: this.getAvailability("movie", id)
    };
  }
  mapEpisode(row) {
    const id = String(row.id);
    return {
      id,
      seriesId: String(row.series_id),
      seasonId: String(row.season_id),
      seasonNumber: Number(row.season_number ?? 1),
      episodeNumber: Number(row.episode_number),
      title: String(row.title),
      overview: String(row.overview || ""),
      runtimeMinutes: row.runtime_minutes !== null && row.runtime_minutes !== void 0 ? Number(row.runtime_minutes) : null,
      stillUrl: row.still_url ? String(row.still_url) : null,
      airDate: row.air_date ? String(row.air_date) : null,
      availability: this.getAvailability("episode", id)
    };
  }
  mapSeries(row) {
    const id = String(row.id);
    const seasonRows = this.db.prepare("SELECT * FROM seasons WHERE series_id = ? ORDER BY season_number ASC").all(id);
    const seasons = seasonRows.map((sr) => {
      const seasonId = String(sr.id);
      const epRows = this.db.prepare(
        `SELECT e.*, se.season_number
           FROM episodes e
           JOIN seasons se ON se.id = e.season_id
           WHERE e.season_id = ?
           ORDER BY e.episode_number ASC`
      ).all(seasonId);
      return {
        id: seasonId,
        seriesId: id,
        seasonNumber: Number(sr.season_number),
        title: String(sr.title),
        overview: String(sr.overview || ""),
        posterUrl: sr.poster_url ? String(sr.poster_url) : null,
        episodes: epRows.map((er) => this.mapEpisode(er))
      };
    });
    return {
      id,
      tmdbId: row.tmdb_id !== null && row.tmdb_id !== void 0 ? Number(row.tmdb_id) : null,
      title: String(row.title),
      overview: String(row.overview || ""),
      firstAirYear: row.first_air_year !== null && row.first_air_year !== void 0 ? Number(row.first_air_year) : null,
      language: String(row.language || "en"),
      posterUrl: row.poster_url ? String(row.poster_url) : null,
      backdropUrl: row.backdrop_url ? String(row.backdrop_url) : null,
      rating: row.rating !== null && row.rating !== void 0 ? Number(row.rating) : null,
      cast: JSON.parse(String(row.cast_json || "[]")),
      genres: this.getTaxonomyNames("genres", "series", id),
      categories: this.getTaxonomyNames("categories", "series", id),
      isPublished: Boolean(row.is_published),
      isFeatured: Boolean(row.is_featured),
      isTestFixture: Boolean(row.is_test_fixture),
      createdAt: String(row.created_at),
      seasons
    };
  }
  mapProgress(row) {
    return {
      id: String(row.id),
      userId: String(row.user_id),
      contentType: row.content_type,
      contentId: String(row.content_id),
      positionSeconds: Number(row.position_seconds),
      durationSeconds: Number(row.duration_seconds),
      completed: Boolean(row.completed),
      lastPlaybackAt: String(row.last_playback_at),
      lastSyncedAt: String(row.last_synced_at)
    };
  }
  mapRecommendation(row) {
    return {
      id: String(row.id),
      userId: String(row.user_id),
      authorName: String(row.author_name),
      contentType: row.content_type,
      contentId: String(row.content_id),
      title: String(row.title),
      posterUrl: row.poster_url ? String(row.poster_url) : null,
      note: String(row.note || ""),
      shareCode: String(row.share_code),
      createdAt: String(row.created_at)
    };
  }
};

// server/app.ts
import crypto3 from "node:crypto";
import fs2 from "node:fs";
import path3 from "node:path";
import express from "express";
import helmet from "helmet";
import { z } from "zod";

// packages/database/src/supabase-adapter.ts
import { createClient } from "@supabase/supabase-js";
function isSupabaseConfigured() {
  return Boolean(
    process.env.SUPABASE_URL && process.env.SUPABASE_ANON_KEY && process.env.SUPABASE_SERVICE_ROLE_KEY
  );
}

// services/source-adapters/src/adapters.ts
function checkExpiryAndRegion(rights, region = "GLOBAL") {
  if (rights.expiresAt) {
    const exp = Date.parse(rights.expiresAt);
    if (Number.isFinite(exp) && exp <= Date.now()) {
      return { allowed: false, reason: "Content rights have expired." };
    }
  }
  if (rights.allowedRegions.length > 0 && !rights.allowedRegions.includes("GLOBAL") && !rights.allowedRegions.includes(region)) {
    return { allowed: false, reason: `Content not authorized for region ${region}.` };
  }
  return { allowed: true };
}
function isSafeStorageRef(ref) {
  if (ref.startsWith("local://") || ref.startsWith("/")) return true;
  try {
    const u = new URL(ref);
    return u.protocol === "https:" || u.protocol === "http:";
  } catch {
    return false;
  }
}
var PublicDomainAdapter = class {
  constructor() {
    this.adapterType = "public_domain";
  }
  validateStreamRights(rights, asset, region = "GLOBAL") {
    if (rights.licenseType !== "public_domain") {
      return { allowed: false, reason: "Mismatched license type for PublicDomainAdapter." };
    }
    if (!rights.streamAllowed) {
      return { allowed: false, reason: "Streaming is disabled on this public-domain record." };
    }
    if (!isSafeStorageRef(asset.storageKeyOrUrl)) {
      return { allowed: false, reason: "Invalid media asset reference." };
    }
    return checkExpiryAndRegion(rights, region);
  }
  validateDownloadRights(rights, asset, region = "GLOBAL") {
    const base = this.validateStreamRights(rights, asset, region);
    if (!base.allowed) return base;
    if (!rights.downloadAllowed) {
      return { allowed: false, reason: "Offline downloads are disabled for this source." };
    }
    return { allowed: true };
  }
  async checkSourceHealth(source) {
    if (source.assets.length === 0) {
      return { healthy: false, error: "No media assets attached to source." };
    }
    return { healthy: source.healthStatus !== "unavailable" };
  }
};
var LicensedStreamAdapter = class {
  constructor() {
    this.adapterType = "licensed";
  }
  validateStreamRights(rights, asset, region = "GLOBAL") {
    if (rights.licenseType !== "licensed") {
      return { allowed: false, reason: "Mismatched license type for LicensedStreamAdapter." };
    }
    if (!rights.streamAllowed) {
      return { allowed: false, reason: "Licensed stream permission is disabled." };
    }
    if (!isSafeStorageRef(asset.storageKeyOrUrl)) {
      return { allowed: false, reason: "Invalid licensed asset URL or key." };
    }
    return checkExpiryAndRegion(rights, region);
  }
  validateDownloadRights(rights, asset, region = "GLOBAL") {
    const base = this.validateStreamRights(rights, asset, region);
    if (!base.allowed) return base;
    if (asset.isDrmProtected) {
      return { allowed: false, reason: "DRM-protected licensed media requires provider offline license workflow." };
    }
    if (!rights.downloadAllowed) {
      return { allowed: false, reason: "License does not permit offline downloads." };
    }
    return { allowed: true };
  }
  async checkSourceHealth(source) {
    if (source.assets.length === 0) {
      return { healthy: false, error: "No licensed media assets attached." };
    }
    return { healthy: source.healthStatus !== "unavailable" };
  }
};
var PersonalMediaAdapter = class {
  constructor() {
    this.adapterType = "personal";
  }
  validateStreamRights(rights, asset, region = "GLOBAL") {
    if (rights.licenseType !== "personal_owned") {
      return { allowed: false, reason: "Mismatched license type for PersonalMediaAdapter." };
    }
    if (!rights.streamAllowed) {
      return { allowed: false, reason: "Streaming disabled for personal asset." };
    }
    if (!isSafeStorageRef(asset.storageKeyOrUrl)) {
      return { allowed: false, reason: "Invalid personal media asset path." };
    }
    return checkExpiryAndRegion(rights, region);
  }
  validateDownloadRights(rights, asset, region = "GLOBAL") {
    const base = this.validateStreamRights(rights, asset, region);
    if (!base.allowed) return base;
    if (!rights.downloadAllowed) {
      return { allowed: false, reason: "Downloads disabled for this personal media source." };
    }
    return { allowed: true };
  }
  async checkSourceHealth(source) {
    if (source.assets.length === 0) {
      return { healthy: false, error: "No personal media files linked." };
    }
    return { healthy: source.healthStatus !== "unavailable" };
  }
};
var MetadataOnlyAdapter = class {
  constructor() {
    this.adapterType = "metadata_only";
  }
  validateStreamRights() {
    return { allowed: false, reason: "Metadata-only catalogue entry; no authorized playback source attached." };
  }
  validateDownloadRights() {
    return { allowed: false, reason: "Metadata-only catalogue entry; offline downloads are unavailable." };
  }
  async checkSourceHealth() {
    return { healthy: true };
  }
};
var ADAPTER_REGISTRY = {
  public_domain: new PublicDomainAdapter(),
  licensed: new LicensedStreamAdapter(),
  personal: new PersonalMediaAdapter(),
  metadata_only: new MetadataOnlyAdapter()
};
function getSourceAdapter(type) {
  return ADAPTER_REGISTRY[type];
}

// services/ingestion/src/validator.ts
function selectAuthorizedSource(sources, adaptersById, action, preferredQuality, region = "GLOBAL") {
  const errors = [];
  const orderedSources = [...sources].sort((a, b) => a.priority - b.priority);
  for (const source of orderedSources) {
    const adapterConfig = adaptersById.get(source.adapterId);
    if (!adapterConfig || !adapterConfig.isEnabled) {
      errors.push(`Source ${source.id} adapter disabled.`);
      continue;
    }
    if (source.healthStatus === "unavailable" || adapterConfig.healthStatus === "unavailable") {
      errors.push(`Source ${source.id} is currently unavailable.`);
      continue;
    }
    const adapter = getSourceAdapter(adapterConfig.adapterType);
    const orderedAssets = [...source.assets].sort((a, b) => {
      if (preferredQuality && a.qualityLabel === preferredQuality && b.qualityLabel !== preferredQuality) {
        return -1;
      }
      if (preferredQuality && b.qualityLabel === preferredQuality && a.qualityLabel !== preferredQuality) {
        return 1;
      }
      return b.fileSizeBytes - a.fileSizeBytes;
    });
    for (const asset of orderedAssets) {
      const check = action === "stream" ? adapter.validateStreamRights(source.rights, asset, region) : adapter.validateDownloadRights(source.rights, asset, region);
      if (check.allowed) {
        return {
          ok: true,
          selected: { source, asset, adapter: adapterConfig },
          errors
        };
      }
      if (check.reason) errors.push(check.reason);
    }
  }
  return {
    ok: false,
    errors: errors.length > 0 ? errors : ["No authorized media source available for this title."]
  };
}

// services/metadata/src/free-sources.ts
function stripHtml(html) {
  return html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
}
async function searchFreePublicDomainMovies(query) {
  const attribution = "Public domain films sourced from Internet Archive (archive.org).";
  const cleanQ = query.replace(/["()]/g, " ").trim();
  if (!cleanQ) return { results: [], attribution };
  const searchUrl = `https://archive.org/advancedsearch.php?q=${encodeURIComponent(`(${cleanQ}) AND collection:feature_films AND mediatype:movies`)}&fl[]=identifier,title,year,description,language&rows=5&output=json`;
  const resp = await fetch(searchUrl, {
    headers: { Accept: "application/json" },
    signal: AbortSignal.timeout(7e3)
  });
  if (!resp.ok) {
    throw new Error(`Internet Archive returned status ${resp.status}.`);
  }
  const data = await resp.json();
  const docs = data.response?.docs || [];
  const resolved = await Promise.all(
    docs.map(async (doc) => {
      try {
        const filesResp = await fetch(
          `https://archive.org/metadata/${encodeURIComponent(doc.identifier)}/files`,
          { headers: { Accept: "application/json" }, signal: AbortSignal.timeout(5e3) }
        );
        if (!filesResp.ok) return null;
        const filesJson = await filesResp.json();
        const mp4 = (filesJson.result || []).find(
          (f) => f.name.toLowerCase().endsWith(".mp4") && (!f.format || f.format.toLowerCase().includes("mpeg4"))
        );
        if (!mp4) return null;
        const yearNum = doc.year ? Number.parseInt(String(doc.year).slice(0, 4), 10) : NaN;
        const rawDesc = Array.isArray(doc.description) ? doc.description.join(" ") : doc.description || "";
        const rawLang = Array.isArray(doc.language) ? doc.language[0] : doc.language || "en";
        const lengthSec = mp4.length ? Number.parseFloat(mp4.length) : NaN;
        const sizeBytes = mp4.size ? Number.parseInt(mp4.size, 10) : 0;
        return {
          externalId: doc.identifier,
          source: "internet_archive",
          mediaType: "movie",
          title: doc.title || doc.identifier,
          overview: stripHtml(rawDesc).slice(0, 800),
          releaseYear: Number.isFinite(yearNum) ? yearNum : null,
          runtimeMinutes: Number.isFinite(lengthSec) ? Math.max(1, Math.round(lengthSec / 60)) : null,
          language: String(rawLang).slice(0, 12) || "en",
          posterUrl: `https://archive.org/services/img/${encodeURIComponent(doc.identifier)}`,
          streamUrl: `https://archive.org/download/${encodeURIComponent(doc.identifier)}/${mp4.name.split("/").map(encodeURIComponent).join("/")}`,
          fileSizeBytes: Number.isFinite(sizeBytes) ? sizeBytes : 0,
          rating: null,
          licenseType: "public_domain",
          attribution
        };
      } catch {
        return null;
      }
    })
  );
  return {
    results: resolved.filter((r) => r !== null),
    attribution
  };
}
async function searchFreeTvMetadata(query) {
  const attribution = "TV series metadata provided by TVmaze (CC BY-SA).";
  const cleanQ = query.trim();
  if (!cleanQ) return { results: [], attribution };
  const resp = await fetch(`https://api.tvmaze.com/search/shows?q=${encodeURIComponent(cleanQ)}`, {
    headers: { Accept: "application/json" },
    signal: AbortSignal.timeout(7e3)
  });
  if (!resp.ok) {
    throw new Error(`TVmaze returned status ${resp.status}.`);
  }
  const rows = await resp.json();
  const results = rows.slice(0, 8).map(({ show }) => {
    const yearNum = show.premiered ? Number.parseInt(show.premiered.slice(0, 4), 10) : NaN;
    return {
      externalId: String(show.id),
      source: "tvmaze",
      mediaType: "tv",
      title: show.name,
      overview: show.summary ? stripHtml(show.summary).slice(0, 800) : "",
      releaseYear: Number.isFinite(yearNum) ? yearNum : null,
      runtimeMinutes: show.averageRuntime ?? null,
      language: show.language ? show.language.slice(0, 12).toLowerCase() : "en",
      posterUrl: show.image?.original || show.image?.medium || null,
      streamUrl: null,
      fileSizeBytes: 0,
      rating: typeof show.rating?.average === "number" ? Number(show.rating.average.toFixed(1)) : null,
      licenseType: "metadata_only",
      attribution
    };
  });
  return { results, attribution };
}

// services/metadata/src/scrapling-engine.ts
import { execFile } from "node:child_process";
import path2 from "node:path";
import { promisify } from "node:util";
var execFileAsync = promisify(execFile);
var STEALTH_USER_AGENTS = [
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
  "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 14_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15",
  "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36"
];
function isSafeHttpUrl(rawUrl) {
  if (!rawUrl) return false;
  try {
    const u = new URL(rawUrl);
    if (u.protocol !== "https:" && u.protocol !== "http:") return false;
    const host = u.hostname.toLowerCase();
    if (host === "localhost" || host === "127.0.0.1" || host === "::1" || host === "169.254.169.254" || host.startsWith("10.") || host.startsWith("192.168.") || /^172\.(1[6-9]|2\d|3[0-1])\./.test(host)) {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}
async function scraplingFetch(url, options = {}) {
  if (!isSafeHttpUrl(url)) {
    throw new Error("Blocked unsafe target URL.");
  }
  const retries = options.retries ?? 2;
  const timeoutMs = options.timeoutMs ?? 6e3;
  let lastError = null;
  for (let attempt = 0; attempt <= retries; attempt += 1) {
    const ua = STEALTH_USER_AGENTS[(attempt + url.length) % STEALTH_USER_AGENTS.length];
    try {
      const resp = await fetch(url, {
        headers: {
          "User-Agent": ua,
          Accept: options.accept || "application/json, text/html;q=0.9, */*;q=0.8",
          "Accept-Language": "en-US,en;q=0.9",
          "Sec-Fetch-Mode": "cors",
          "Sec-Fetch-Site": "cross-site"
        },
        redirect: "follow",
        signal: AbortSignal.timeout(timeoutMs)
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
  throw lastError instanceof Error ? lastError : new Error("Scrapling fetch failed.");
}
async function verifyStreamStability(rawUrl) {
  const fallback = {
    healthy: false,
    finalUrl: rawUrl,
    contentType: "",
    contentLength: 0,
    supportsRange: false
  };
  if (!isSafeHttpUrl(rawUrl)) return fallback;
  const inspectResp = (resp) => {
    const finalUrl = isSafeHttpUrl(resp.url) ? resp.url : rawUrl;
    const ct = (resp.headers.get("content-type") || "").toLowerCase();
    const isHtmlErrorPage = ct.includes("text/html") || ct.includes("application/xhtml");
    const okStatus = resp.ok || resp.status === 206;
    let totalBytes = 0;
    const contentRange = resp.headers.get("content-range");
    if (contentRange) {
      const match = /\/(\d+)$/.exec(contentRange);
      if (match) totalBytes = Number.parseInt(match[1], 10);
    }
    if (!totalBytes) {
      const len = Number.parseInt(resp.headers.get("content-length") || "0", 10);
      if (Number.isFinite(len) && len > 0) totalBytes = len;
    }
    const supportsRange = resp.status === 206 || (resp.headers.get("accept-ranges") || "").toLowerCase().includes("bytes");
    return {
      healthy: okStatus && !isHtmlErrorPage,
      finalUrl,
      contentType: ct,
      contentLength: totalBytes,
      supportsRange
    };
  };
  try {
    const headResp = await fetch(rawUrl, {
      method: "HEAD",
      headers: { "User-Agent": STEALTH_USER_AGENTS[0] },
      redirect: "follow",
      signal: AbortSignal.timeout(3500)
    });
    if (headResp.ok) {
      const checked = inspectResp(headResp);
      if (checked.healthy) return checked;
    }
    const rangeResp = await fetch(rawUrl, {
      method: "GET",
      headers: {
        "User-Agent": STEALTH_USER_AGENTS[1],
        Range: "bytes=0-1"
      },
      redirect: "follow",
      signal: AbortSignal.timeout(4e3)
    });
    await rangeResp.body?.cancel().catch(() => {
    });
    return inspectResp(rangeResp);
  } catch {
    return fallback;
  }
}
async function runPythonScraplingBridge(query, page = 1) {
  try {
    const scriptPath = path2.resolve(process.cwd(), "services/metadata/scrapling_spider.py");
    const { stdout } = await execFileAsync("python3", [scriptPath, query || "", String(page)], {
      timeout: 8e3,
      maxBuffer: 1024 * 1024
    });
    const parsed = JSON.parse(stdout);
    if (!parsed.available || !Array.isArray(parsed.movies)) return [];
    return parsed.movies.filter((m) => isSafeHttpUrl(m.streamUrl));
  } catch {
    return [];
  }
}

// services/metadata/src/multi-scraper.ts
function stripHtml2(html) {
  return html.replace(/<[^>]+>/g, " ").replace(/&amp;/g, "&").replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/\s+/g, " ").trim();
}
function toHttpsUrl(rawUrl) {
  return rawUrl.startsWith("http://") ? `https://${rawUrl.slice(7)}` : rawUrl;
}
function inferGenres(text, fallback) {
  const lower = text.toLowerCase();
  const out = [];
  if (/sci-?fi|science fiction|space|planet|mars|moon|robot|galaxy|future/.test(lower)) out.push("Sci-Fi");
  if (/horror|zombie|vampire|ghost|haunted|monster|night/.test(lower)) out.push("Thriller");
  if (/animat|cartoon|bunny|dragon|blender/.test(lower)) out.push("Animation");
  if (/documentary|apollo|nasa|earth|history|science/.test(lower)) out.push("Documentary");
  if (/comedy|chaplin|keaton|laurel|hardy/.test(lower)) out.push("Comedy");
  if (/noir|crime|detective|mystery|drama/.test(lower)) out.push("Drama");
  if (out.length === 0) out.push(fallback);
  return Array.from(new Set(out)).slice(0, 3);
}
async function scrapeInternetArchiveMovies(query, limit = 8, page = 1) {
  const cleanQ = query?.replace(/["()]/g, " ").trim();
  const qExpr = cleanQ ? `(${cleanQ}) AND (collection:feature_films OR collection:sci-fi_horror OR collection:film_noir OR collection:comedy_films OR collection:animationandcartoons) AND mediatype:movies` : `(collection:feature_films OR collection:sci-fi_horror OR collection:film_noir OR collection:comedy_films OR collection:animationandcartoons) AND mediatype:movies`;
  const searchUrl = `https://archive.org/advancedsearch.php?q=${encodeURIComponent(qExpr)}&fl[]=identifier,title,year,description,language&sort[]=downloads+desc&rows=${limit + 4}&page=${page}&output=json`;
  const resp = await scraplingFetch(searchUrl, { accept: "application/json", timeoutMs: 6500 });
  if (!resp.ok) return [];
  const data = await resp.json();
  const docs = (data.response?.docs || []).slice(0, limit + 2);
  const resolved = await Promise.all(
    docs.map(async (doc) => {
      try {
        const filesResp = await scraplingFetch(
          `https://archive.org/metadata/${encodeURIComponent(doc.identifier)}/files`,
          { accept: "application/json", timeoutMs: 4500, retries: 1 }
        );
        if (!filesResp.ok) return null;
        const filesJson = await filesResp.json();
        const files = filesJson.result || [];
        const mp4 = files.find(
          (f) => f.name.toLowerCase().endsWith(".mp4") && !f.name.toLowerCase().includes(".ia.mp4") && (!f.format || f.format.toLowerCase().includes("mpeg4"))
        ) || files.find((f) => f.name.toLowerCase().endsWith(".mp4"));
        if (!mp4) return null;
        const streamUrl = `https://archive.org/download/${encodeURIComponent(doc.identifier)}/${mp4.name.split("/").map(encodeURIComponent).join("/")}`;
        if (!isSafeHttpUrl(streamUrl)) return null;
        const vtt = files.find((f) => f.name.toLowerCase().endsWith(".vtt"));
        const subtitleUrl = vtt ? `https://archive.org/download/${encodeURIComponent(doc.identifier)}/${vtt.name.split("/").map(encodeURIComponent).join("/")}` : null;
        const yearNum = doc.year ? Number.parseInt(String(doc.year).slice(0, 4), 10) : NaN;
        const rawDesc = Array.isArray(doc.description) ? doc.description.join(" ") : doc.description || "";
        const overview = stripHtml2(rawDesc).slice(0, 600) || `Public-domain film archived at Internet Archive.`;
        const rawLang = Array.isArray(doc.language) ? doc.language[0] : doc.language || "en";
        const lengthSec = mp4.length ? Number.parseFloat(mp4.length) : NaN;
        const sizeBytes = mp4.size ? Number.parseInt(mp4.size, 10) : 0;
        const posterUrl = `https://archive.org/services/img/${encodeURIComponent(doc.identifier)}`;
        const title = (doc.title || doc.identifier).slice(0, 180);
        return {
          externalRef: `ia-movie:${doc.identifier}`,
          sourceSite: "Internet Archive",
          title,
          overview,
          releaseYear: Number.isFinite(yearNum) && yearNum >= 1888 ? yearNum : null,
          runtimeMinutes: Number.isFinite(lengthSec) && lengthSec > 0 ? Math.max(1, Math.round(lengthSec / 60)) : null,
          language: String(rawLang).slice(0, 12) || "en",
          posterUrl,
          backdropUrl: posterUrl,
          rating: 7.4,
          genres: inferGenres(`${title} ${overview}`, "Drama"),
          streamUrl,
          format: "mp4",
          qualityLabel: "720p",
          fileSizeBytes: Number.isFinite(sizeBytes) ? sizeBytes : 0,
          durationSeconds: Number.isFinite(lengthSec) && lengthSec > 0 ? Math.round(lengthSec) : 3600,
          subtitleUrl: isSafeHttpUrl(subtitleUrl) ? subtitleUrl : null,
          attributionText: "Internet Archive (Public Domain / Open License)"
        };
      } catch {
        return null;
      }
    })
  );
  return resolved.filter((m) => m !== null).slice(0, limit);
}
async function scrapeInternetArchiveSeries(query, limit = 4, page = 1) {
  const cleanQ = query?.replace(/["()]/g, " ").trim();
  const qExpr = cleanQ ? `(${cleanQ}) AND (collection:classic_tv OR collection:television) AND mediatype:movies` : `(collection:classic_tv OR collection:television) AND mediatype:movies`;
  const searchUrl = `https://archive.org/advancedsearch.php?q=${encodeURIComponent(qExpr)}&fl[]=identifier,title,year,description,language&sort[]=downloads+desc&rows=${limit + 4}&page=${page}&output=json`;
  const resp = await scraplingFetch(searchUrl, { accept: "application/json", timeoutMs: 6500 });
  if (!resp.ok) return [];
  const data = await resp.json();
  const docs = (data.response?.docs || []).slice(0, limit + 2);
  const resolved = await Promise.all(
    docs.map(async (doc) => {
      try {
        const filesResp = await scraplingFetch(
          `https://archive.org/metadata/${encodeURIComponent(doc.identifier)}/files`,
          { accept: "application/json", timeoutMs: 4500, retries: 1 }
        );
        if (!filesResp.ok) return null;
        const filesJson = await filesResp.json();
        const mp4s = (filesJson.result || []).filter(
          (f) => f.name.toLowerCase().endsWith(".mp4") && !f.name.toLowerCase().includes(".ia.mp4")
        );
        if (mp4s.length === 0) return null;
        const yearNum = doc.year ? Number.parseInt(String(doc.year).slice(0, 4), 10) : NaN;
        const rawDesc = Array.isArray(doc.description) ? doc.description.join(" ") : doc.description || "";
        const overview = stripHtml2(rawDesc).slice(0, 600) || "Classic public-domain television series.";
        const rawLang = Array.isArray(doc.language) ? doc.language[0] : doc.language || "en";
        const posterUrl = `https://archive.org/services/img/${encodeURIComponent(doc.identifier)}`;
        const showTitle = (doc.title || doc.identifier).slice(0, 180);
        const episodes = mp4s.slice(0, 12).map((epFile, idx) => {
          const streamUrl = `https://archive.org/download/${encodeURIComponent(doc.identifier)}/${epFile.name.split("/").map(encodeURIComponent).join("/")}`;
          const lengthSec = epFile.length ? Number.parseFloat(epFile.length) : NaN;
          const sizeBytes = epFile.size ? Number.parseInt(epFile.size, 10) : 0;
          const cleanEpName = epFile.name.split("/").pop()?.replace(/\.mp4$/i, "").replace(/[_-]+/g, " ").trim();
          return {
            episodeNumber: idx + 1,
            title: cleanEpName || `Episode ${idx + 1}`,
            overview,
            runtimeMinutes: Number.isFinite(lengthSec) && lengthSec > 0 ? Math.max(1, Math.round(lengthSec / 60)) : 25,
            streamUrl,
            format: "mp4",
            fileSizeBytes: Number.isFinite(sizeBytes) ? sizeBytes : 0,
            durationSeconds: Number.isFinite(lengthSec) && lengthSec > 0 ? Math.round(lengthSec) : 1500,
            stillUrl: posterUrl
          };
        }).filter((ep) => isSafeHttpUrl(ep.streamUrl));
        if (episodes.length === 0) return null;
        return {
          externalRef: `ia-series:${doc.identifier}`,
          sourceSite: "Internet Archive TV",
          title: showTitle,
          overview,
          firstAirYear: Number.isFinite(yearNum) && yearNum >= 1920 ? yearNum : null,
          language: String(rawLang).slice(0, 12) || "en",
          posterUrl,
          backdropUrl: posterUrl,
          rating: 7.6,
          genres: inferGenres(`${showTitle} ${overview}`, "Drama"),
          episodes
        };
      } catch {
        return null;
      }
    })
  );
  return resolved.filter((s) => s !== null).slice(0, limit);
}
async function scrapeNasaVideos(query, limit = 5, page = 1) {
  const defaultTopics = ["apollo documentary", "earth from space", "james webb", "mars rover"];
  const q = query?.trim() || defaultTopics[(page - 1) % defaultTopics.length];
  const resp = await scraplingFetch(
    `https://images-api.nasa.gov/search?q=${encodeURIComponent(q)}&media_type=video&page=${page}&page_size=${limit + 2}`,
    { accept: "application/json", timeoutMs: 5500 }
  );
  if (!resp.ok) return [];
  const data = await resp.json();
  const items = (data.collection?.items || []).slice(0, limit + 1);
  const resolved = await Promise.all(
    items.map(async (item) => {
      try {
        const meta = item.data?.[0];
        if (!meta?.nasa_id || !isSafeHttpUrl(item.href)) return null;
        const assetResp = await scraplingFetch(toHttpsUrl(item.href), {
          accept: "application/json",
          timeoutMs: 3500,
          retries: 1
        });
        if (!assetResp.ok) return null;
        const assets = await assetResp.json();
        const mp4Raw = assets.find((u) => u.endsWith("~medium.mp4")) || assets.find((u) => u.endsWith("~mobile.mp4")) || assets.find((u) => u.endsWith(".mp4"));
        if (!mp4Raw) return null;
        const streamUrl = toHttpsUrl(mp4Raw);
        if (!isSafeHttpUrl(streamUrl)) return null;
        const thumbRaw = item.links?.find((l) => l.render === "image")?.href || null;
        const posterUrl = thumbRaw && isSafeHttpUrl(thumbRaw) ? toHttpsUrl(thumbRaw) : null;
        const yearNum = meta.date_created ? Number.parseInt(meta.date_created.slice(0, 4), 10) : NaN;
        const title = (meta.title || meta.nasa_id).slice(0, 180);
        const overview = stripHtml2(meta.description || "NASA public-domain documentary footage.").slice(0, 600);
        return {
          externalRef: `nasa:${meta.nasa_id}`,
          sourceSite: "NASA Archive",
          title,
          overview,
          releaseYear: Number.isFinite(yearNum) ? yearNum : null,
          runtimeMinutes: 12,
          language: "en",
          posterUrl,
          backdropUrl: posterUrl,
          rating: 8,
          genres: ["Documentary", "Sci-Fi"],
          streamUrl,
          format: "mp4",
          qualityLabel: "720p",
          fileSizeBytes: 0,
          durationSeconds: 720,
          subtitleUrl: null,
          attributionText: "NASA Image & Video Library (Public Domain)"
        };
      } catch {
        return null;
      }
    })
  );
  return resolved.filter((m) => m !== null).slice(0, limit);
}
async function scrapePeerTubeCinema(query, limit = 5, page = 1) {
  const defaultQueries = ["blender open movie", "short film", "science fiction film", "documentary film"];
  const q = query?.trim() || defaultQueries[(page - 1) % defaultQueries.length];
  const start = (page - 1) * limit;
  const searchResp = await scraplingFetch(
    `https://sepiasearch.org/api/v1/search/videos?search=${encodeURIComponent(q)}&nsfw=false&start=${start}&count=${limit + 3}`,
    { accept: "application/json", timeoutMs: 5500 }
  );
  if (!searchResp.ok) return [];
  const searchJson = await searchResp.json();
  const videos = (searchJson.data || []).filter((v) => v.account?.host && v.uuid).slice(0, limit + 1);
  const resolved = await Promise.all(
    videos.map(async (v) => {
      try {
        const host = v.account.host;
        const detailUrl = `https://${host}/api/v1/videos/${encodeURIComponent(v.uuid)}`;
        if (!isSafeHttpUrl(detailUrl)) return null;
        const detailResp = await scraplingFetch(detailUrl, {
          accept: "application/json",
          timeoutMs: 4e3,
          retries: 1
        });
        if (!detailResp.ok) return null;
        const detail = await detailResp.json();
        const directMp4 = detail.files?.[0]?.fileUrl || detail.streamingPlaylists?.[0]?.files?.[0]?.fileUrl || null;
        const hlsUrl = detail.streamingPlaylists?.[0]?.playlistUrl || null;
        const chosen = directMp4 || hlsUrl;
        if (!isSafeHttpUrl(chosen)) return null;
        const format = chosen.includes(".m3u8") ? "hls" : chosen.endsWith(".webm") ? "webm" : "mp4";
        const posterUrl = isSafeHttpUrl(v.thumbnailUrl) ? v.thumbnailUrl : null;
        const yearNum = v.publishedAt ? Number.parseInt(v.publishedAt.slice(0, 4), 10) : NaN;
        const durSec = typeof v.duration === "number" && v.duration > 0 ? Math.round(v.duration) : 600;
        const title = v.name.slice(0, 180);
        const overview = stripHtml2(v.description || "Open-license film aggregated from PeerTube cinema network.").slice(0, 600);
        return {
          externalRef: `peertube:${host}:${v.uuid}`,
          sourceSite: "PeerTube Cinema",
          title,
          overview,
          releaseYear: Number.isFinite(yearNum) ? yearNum : null,
          runtimeMinutes: Math.max(1, Math.round(durSec / 60)),
          language: (v.language?.id || "en").slice(0, 12),
          posterUrl,
          backdropUrl: posterUrl,
          rating: 7.5,
          genres: inferGenres(`${title} ${overview}`, "Animation"),
          streamUrl: chosen,
          format,
          qualityLabel: "720p",
          fileSizeBytes: Number(detail.files?.[0]?.size || detail.streamingPlaylists?.[0]?.files?.[0]?.size || 0),
          durationSeconds: durSec,
          subtitleUrl: null,
          attributionText: `PeerTube (${host}) Open Stream`
        };
      } catch {
        return null;
      }
    })
  );
  return resolved.filter((m) => m !== null).slice(0, limit);
}
async function scrapeWikimediaFilms(query, limit = 4, page = 1) {
  const defaultQueries = ["filetype:video silent film", "filetype:video documentary", "filetype:video feature film", "filetype:video animation"];
  const q = query?.trim() ? `filetype:video ${query.trim()}` : defaultQueries[(page - 1) % defaultQueries.length];
  const offset = (page - 1) * limit;
  const url = `https://commons.wikimedia.org/w/api.php?action=query&generator=search&gsrsearch=${encodeURIComponent(q)}&gsrnamespace=6&gsrlimit=${limit + 2}&gsroffset=${offset}&prop=videoinfo&viprop=url|mime|size|thumburl&iiurlwidth=640&format=json&origin=*`;
  const resp = await scraplingFetch(url, {
    accept: "application/json",
    timeoutMs: 5500
  });
  if (!resp.ok) return [];
  const data = await resp.json();
  const pages = Object.values(data.query?.pages || {});
  const out = [];
  for (const p of pages) {
    const info = p.videoinfo?.[0];
    if (!info?.url || !isSafeHttpUrl(info.url)) continue;
    const lowerUrl = info.url.toLowerCase();
    if (!lowerUrl.includes(".webm") && !lowerUrl.includes(".mp4")) continue;
    const format = lowerUrl.includes(".webm") ? "webm" : "mp4";
    const cleanTitle = p.title.replace(/^File:/i, "").replace(/\.[a-z0-9]+$/i, "").replace(/_/g, " ").trim();
    const durSec = typeof info.duration === "number" && info.duration > 0 ? Math.round(info.duration) : 300;
    const posterUrl = isSafeHttpUrl(info.thumburl) ? info.thumburl : null;
    out.push({
      externalRef: `wikimedia:${p.pageid}`,
      sourceSite: "Wikimedia Commons",
      title: cleanTitle.slice(0, 180),
      overview: "Public-domain / Creative Commons cinema archive video via Wikimedia Commons.",
      releaseYear: null,
      runtimeMinutes: Math.max(1, Math.round(durSec / 60)),
      language: "en",
      posterUrl,
      backdropUrl: posterUrl,
      rating: 7.1,
      genres: inferGenres(cleanTitle, "Drama"),
      streamUrl: info.url,
      format,
      qualityLabel: "720p",
      fileSizeBytes: Number(info.size || 0),
      durationSeconds: durSec,
      subtitleUrl: null,
      attributionText: "Wikimedia Commons Open Film Archive"
    });
    if (out.length >= limit) break;
  }
  return out;
}
async function scrapeWithPythonScrapling(query, page = 1) {
  const pyItems = await runPythonScraplingBridge(query, page);
  return pyItems.map((item) => ({
    externalRef: item.externalRef,
    sourceSite: "Scrapling Spider",
    title: item.title,
    overview: item.overview,
    releaseYear: null,
    runtimeMinutes: null,
    language: "en",
    posterUrl: item.posterUrl,
    backdropUrl: item.posterUrl,
    rating: 7.3,
    genres: inferGenres(item.title, "Drama"),
    streamUrl: item.streamUrl,
    format: item.format,
    qualityLabel: "720p",
    fileSizeBytes: item.fileSizeBytes,
    durationSeconds: 3600,
    subtitleUrl: null,
    attributionText: "Scrapling Open Media Spider"
  }));
}
async function scrapeMultiSiteCatalog(query, limitPerSource = 6, page = 1) {
  const safePage = Math.max(1, Math.min(20, page));
  const tasks = await Promise.allSettled([
    scrapeInternetArchiveMovies(query, limitPerSource, safePage),
    scrapeInternetArchiveSeries(query, Math.max(3, Math.floor(limitPerSource * 0.6)), safePage),
    scrapeNasaVideos(query, Math.max(3, Math.floor(limitPerSource * 0.7)), safePage),
    scrapePeerTubeCinema(query, Math.max(3, Math.floor(limitPerSource * 0.7)), safePage),
    scrapeWikimediaFilms(query, Math.max(3, Math.floor(limitPerSource * 0.6)), safePage),
    scrapeWithPythonScrapling(query, safePage)
  ]);
  const rawMovies = [];
  const rawSeries = [];
  const sourcesChecked = [];
  if (tasks[0].status === "fulfilled" && tasks[0].value.length > 0) {
    rawMovies.push(...tasks[0].value);
    sourcesChecked.push("Internet Archive");
  }
  if (tasks[1].status === "fulfilled" && tasks[1].value.length > 0) {
    rawSeries.push(...tasks[1].value);
    sourcesChecked.push("Internet Archive TV");
  }
  if (tasks[2].status === "fulfilled" && tasks[2].value.length > 0) {
    rawMovies.push(...tasks[2].value);
    sourcesChecked.push("NASA Archive");
  }
  if (tasks[3].status === "fulfilled" && tasks[3].value.length > 0) {
    rawMovies.push(...tasks[3].value);
    sourcesChecked.push("PeerTube Cinema");
  }
  if (tasks[4].status === "fulfilled" && tasks[4].value.length > 0) {
    rawMovies.push(...tasks[4].value);
    sourcesChecked.push("Wikimedia Commons");
  }
  if (tasks[5].status === "fulfilled" && tasks[5].value.length > 0) {
    rawMovies.push(...tasks[5].value);
    sourcesChecked.push("Scrapling Spider");
  }
  const verifiedMovies = (await Promise.all(
    rawMovies.map(async (m) => {
      const probe = await verifyStreamStability(m.streamUrl);
      if (!probe.healthy) return null;
      return {
        ...m,
        streamUrl: probe.finalUrl,
        fileSizeBytes: m.fileSizeBytes > 0 ? m.fileSizeBytes : probe.contentLength
      };
    })
  )).filter((m) => m !== null);
  const verifiedSeries = (await Promise.all(
    rawSeries.map(async (s) => {
      const firstEp = s.episodes[0];
      if (!firstEp) return null;
      const probe = await verifyStreamStability(firstEp.streamUrl);
      if (!probe.healthy) return null;
      return {
        ...s,
        episodes: s.episodes.map(
          (ep, idx) => idx === 0 ? {
            ...ep,
            streamUrl: probe.finalUrl,
            fileSizeBytes: ep.fileSizeBytes > 0 ? ep.fileSizeBytes : probe.contentLength
          } : ep
        )
      };
    })
  )).filter((s) => s !== null);
  return { movies: verifiedMovies, series: verifiedSeries, sourcesChecked };
}
async function syncScrapedCatalog(db, query, limitPerSource = 6, page = 1) {
  const scraped = await scrapeMultiSiteCatalog(query, limitPerSource, page);
  let addedMovies = 0;
  let addedSeries = 0;
  for (const m of scraped.movies) {
    const created = db.upsertScrapedMovie(m);
    if (created) addedMovies += 1;
  }
  for (const s of scraped.series) {
    const created = db.upsertScrapedSeries(s);
    if (created) addedSeries += 1;
  }
  return {
    addedMovies,
    addedSeries,
    sourcesChecked: scraped.sourcesChecked
  };
}

// services/metadata/src/tmdb.ts
var TMDB_ATTRIBUTION = "Metadata and artwork provided by The Movie Database (TMDB).";
var searchCache = /* @__PURE__ */ new Map();
var lastRequestAt = 0;
function isTmdbConfigured() {
  return Boolean(process.env.TMDB_API_KEY && process.env.TMDB_API_KEY.trim().length > 0);
}
async function searchTmdbMetadata(query, type = "movie") {
  const apiKey = process.env.TMDB_API_KEY?.trim();
  if (!apiKey) {
    return {
      configured: false,
      results: [],
      attribution: TMDB_ATTRIBUTION,
      error: "TMDB_API_KEY is not configured on the server."
    };
  }
  const cacheKey = `${type}:${query.toLowerCase().trim()}`;
  const cached = searchCache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) {
    return { configured: true, results: cached.value, attribution: TMDB_ATTRIBUTION };
  }
  const elapsed = Date.now() - lastRequestAt;
  if (elapsed < 250) {
    await new Promise((r) => setTimeout(r, 250 - elapsed));
  }
  lastRequestAt = Date.now();
  const endpoint = `https://api.themoviedb.org/3/search/${type}?query=${encodeURIComponent(query)}&include_adult=false&language=en-US&page=1`;
  const isBearer = apiKey.startsWith("eyJ");
  const url = isBearer ? endpoint : `${endpoint}&api_key=${encodeURIComponent(apiKey)}`;
  const finalResp = await fetch(url, {
    headers: isBearer ? { Accept: "application/json", Authorization: `Bearer ${apiKey}` } : { Accept: "application/json" }
  });
  if (!finalResp.ok) {
    return {
      configured: true,
      results: [],
      attribution: TMDB_ATTRIBUTION,
      error: `TMDB returned status ${finalResp.status}.`
    };
  }
  const data = await finalResp.json();
  const results = (data.results || []).slice(0, 10).map((item) => {
    const dateStr = item.release_date || item.first_air_date || "";
    const yearNum = dateStr ? Number.parseInt(dateStr.slice(0, 4), 10) : NaN;
    return {
      tmdbId: item.id,
      mediaType: type,
      title: item.title || item.name || "Untitled",
      overview: item.overview || "",
      releaseYear: Number.isFinite(yearNum) ? yearNum : null,
      language: item.original_language || "en",
      posterUrl: item.poster_path ? `https://image.tmdb.org/t/p/w500${item.poster_path}` : null,
      backdropUrl: item.backdrop_path ? `https://image.tmdb.org/t/p/w1280${item.backdrop_path}` : null,
      rating: typeof item.vote_average === "number" ? Number(item.vote_average.toFixed(1)) : null,
      attribution: TMDB_ATTRIBUTION
    };
  });
  searchCache.set(cacheKey, { value: results, expiresAt: Date.now() + 1e3 * 60 * 10 });
  return { configured: true, results, attribution: TMDB_ATTRIBUTION };
}

// server/app.ts
var FIXTURES_ROOT = path3.resolve(process.cwd(), "fixtures/media");
function isValidMediaOrAssetRef(val) {
  if (val.startsWith("/src/assets/") || val.startsWith("local://fixtures/media/") || val.startsWith("metadata://")) {
    return true;
  }
  try {
    const parsed = new URL(val);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return false;
    const host = parsed.hostname.toLowerCase();
    if (host === "localhost" || host === "127.0.0.1" || host === "169.254.169.254" || host.startsWith("10.") || host.startsWith("192.168.")) {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}
function createRateLimiter(windowMs, maxRequests) {
  const buckets = /* @__PURE__ */ new Map();
  return (req, res, next) => {
    const ip = req.ip || req.socket.remoteAddress || "unknown";
    const now = Date.now();
    const existing = buckets.get(ip);
    if (!existing || existing.resetAt <= now) {
      buckets.set(ip, { count: 1, resetAt: now + windowMs });
      return next();
    }
    if (existing.count >= maxRequests) {
      return res.status(429).json({ error: "Too many requests. Please wait before retrying." });
    }
    existing.count += 1;
    return next();
  };
}
function resolveSafeFixturePath(storageKey) {
  if (!storageKey.startsWith("local://fixtures/media/")) return null;
  const rel = storageKey.replace("local://fixtures/media/", "");
  const resolved = path3.resolve(FIXTURES_ROOT, rel);
  if (!resolved.startsWith(FIXTURES_ROOT + path3.sep)) return null;
  if (!fs2.existsSync(resolved)) return null;
  return resolved;
}
function buildSignedRemoteUrl(storageKeyOrUrl, token, expiresAt) {
  const base = process.env.MEDIA_CDN_BASE_URL?.trim();
  const target = storageKeyOrUrl.startsWith("http") ? storageKeyOrUrl : base ? `${base.replace(/\/$/, "")}/${storageKeyOrUrl.replace(/^\//, "")}` : storageKeyOrUrl;
  const sep = target.includes("?") ? "&" : "?";
  return `${target}${sep}sig=${encodeURIComponent(token)}&exp=${encodeURIComponent(expiresAt)}`;
}
function createCinemaApp(db) {
  const app = express();
  app.set("trust proxy", 1);
  app.use(
    helmet({
      contentSecurityPolicy: false,
      crossOriginEmbedderPolicy: false,
      frameguard: false
    })
  );
  app.use((req, res, next) => {
    const origin = req.headers.origin;
    const allowedEnv = (process.env.ALLOWED_ORIGINS || "").split(",").map((s) => s.trim()).filter(Boolean);
    const appUrl = process.env.APP_URL?.trim();
    const vercelUrl = process.env.VERCEL_URL?.trim() ? `https://${process.env.VERCEL_URL.trim()}` : "";
    const hostOrigin = req.headers.host ? `${req.protocol}://${req.headers.host}` : "";
    const allowlist = new Set(
      [
        appUrl,
        vercelUrl,
        hostOrigin,
        "http://localhost:3000",
        "https://localhost",
        "http://localhost",
        "capacitor://localhost",
        ...allowedEnv
      ].filter(Boolean)
    );
    if (origin && (allowlist.has(origin) || origin.endsWith(".vercel.app"))) {
      res.setHeader("Access-Control-Allow-Origin", origin);
      res.setHeader("Vary", "Origin");
      res.setHeader("Access-Control-Allow-Credentials", "true");
      res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization, X-Requested-With");
      res.setHeader("Access-Control-Allow-Methods", "GET, POST, PATCH, DELETE, OPTIONS");
    }
    if (req.method === "OPTIONS") {
      return res.status(204).end();
    }
    next();
  });
  app.use(express.json({ limit: "1mb" }));
  const authRateLimit = createRateLimiter(6e4, 30);
  const scrapeRateLimit = createRateLimiter(6e4, 20);
  let activeScrapePromise = null;
  const resolveOptionalUser = (req) => {
    const authHeader = req.headers.authorization;
    const token = authHeader?.startsWith("Bearer ") ? authHeader.slice(7).trim() : null;
    if (!token) return void 0;
    const payload = verifySessionToken(token);
    if (!payload) return void 0;
    const profile = db.getProfileById(payload.sub);
    if (!profile || profile.status !== "active" || profile.sessionVersion !== payload.sv) {
      return void 0;
    }
    req.user = profile;
    return profile;
  };
  const requireAuth = (req, res, next) => {
    const authHeader = req.headers.authorization;
    const token = authHeader?.startsWith("Bearer ") ? authHeader.slice(7).trim() : null;
    if (!token) {
      return res.status(401).json({ error: "Authentication required." });
    }
    const payload = verifySessionToken(token);
    if (!payload) {
      return res.status(401).json({ error: "Invalid or expired session." });
    }
    const profile = db.getProfileById(payload.sub);
    if (!profile) {
      return res.status(401).json({ error: "Account not found." });
    }
    if (profile.status !== "active") {
      return res.status(403).json({ error: "Account is suspended." });
    }
    if (profile.sessionVersion !== payload.sv) {
      return res.status(401).json({ error: "Session has been revoked." });
    }
    req.user = profile;
    next();
  };
  const requireAdmin = (req, res, next) => {
    if (!req.user || req.user.role !== "admin") {
      return res.status(403).json({ error: "Administrator privileges required." });
    }
    next();
  };
  app.get("/api/health", (_req, res) => {
    res.json({
      ok: true,
      service: "cinema-api",
      supabaseConfigured: isSupabaseConfigured(),
      tmdbConfigured: isTmdbConfigured()
    });
  });
  app.get("/api/auth/bootstrap-status", (_req, res) => {
    res.json({
      adminInitialized: db.hasAnyAdmin(),
      bootstrapSecretRequired: Boolean(process.env.ADMIN_BOOTSTRAP_SECRET?.trim())
    });
  });
  app.post("/api/auth/bootstrap-admin", authRateLimit, async (req, res) => {
    const schema = z.object({
      email: z.string().email().max(200),
      displayName: z.string().min(2).max(80),
      password: z.string().min(8).max(128),
      bootstrapSecret: z.string().optional()
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: "Invalid registration details.", issues: parsed.error.issues });
    }
    const requiredSecret = process.env.ADMIN_BOOTSTRAP_SECRET?.trim();
    if (requiredSecret) {
      const provided = parsed.data.bootstrapSecret || "";
      const a = Buffer.from(provided);
      const b = Buffer.from(requiredSecret);
      if (a.length !== b.length || !crypto3.timingSafeEqual(a, b)) {
        return res.status(403).json({ error: "Invalid admin bootstrap secret." });
      }
    }
    try {
      const profile = await db.bootstrapAdmin(parsed.data.email, parsed.data.displayName, parsed.data.password);
      const token = signSessionToken({
        sub: profile.id,
        email: profile.email,
        role: profile.role,
        sv: profile.sessionVersion
      });
      res.status(201).json({ token, profile });
    } catch (err) {
      res.status(409).json({ error: err instanceof Error ? err.message : "Unable to initialize administrator." });
    }
  });
  app.post("/api/auth/login", authRateLimit, async (req, res) => {
    const schema = z.object({
      email: z.string().trim().min(1).max(200).optional(),
      identifier: z.string().trim().min(1).max(200).optional(),
      password: z.string().min(1).max(128)
    });
    const parsed = schema.safeParse(req.body);
    const loginId = parsed.success ? parsed.data.identifier || parsed.data.email || "" : "";
    if (!parsed.success || !loginId) {
      return res.status(400).json({ error: "Valid username/email and password are required." });
    }
    const { profile, reason } = await db.authenticateUser(loginId, parsed.data.password);
    if (!profile) {
      return res.status(401).json({ error: reason || "Invalid credentials." });
    }
    const token = signSessionToken({
      sub: profile.id,
      email: profile.email,
      role: profile.role,
      sv: profile.sessionVersion
    });
    res.json({ token, profile });
  });
  app.post("/api/auth/register", authRateLimit, async (req, res) => {
    const schema = z.object({
      username: z.string().trim().min(2).max(60),
      email: z.string().trim().email().max(200).optional().or(z.literal("")),
      password: z.string().min(6).max(128)
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({
        error: "Username (min 2 chars) and password (min 6 chars) are required."
      });
    }
    try {
      const profile = await db.registerMember(
        parsed.data.username,
        parsed.data.password,
        parsed.data.email || void 0
      );
      const token = signSessionToken({
        sub: profile.id,
        email: profile.email,
        role: profile.role,
        sv: profile.sessionVersion
      });
      res.status(201).json({ token, profile });
    } catch (err) {
      res.status(409).json({ error: err instanceof Error ? err.message : "Unable to create account." });
    }
  });
  app.post("/api/auth/invitations/validate", authRateLimit, (req, res) => {
    const schema = z.object({ token: z.string().min(8).max(200) });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ valid: false, reason: "Invalid token format." });
    }
    const result = db.validateInvitationToken(parsed.data.token);
    if (!result.valid || !result.invitation) {
      return res.status(404).json({ valid: false, reason: result.reason });
    }
    res.json({
      valid: true,
      role: result.invitation.role,
      expiresAt: result.invitation.expiresAt,
      label: result.invitation.label
    });
  });
  app.post("/api/auth/invitations/redeem", authRateLimit, async (req, res) => {
    const schema = z.object({
      token: z.string().min(8).max(200),
      email: z.string().email().max(200),
      displayName: z.string().min(2).max(80),
      password: z.string().min(8).max(128)
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: "Invalid input. Password must be at least 8 characters." });
    }
    try {
      const profile = await db.redeemInvitation(
        parsed.data.token,
        parsed.data.email,
        parsed.data.displayName,
        parsed.data.password
      );
      const sessionToken = signSessionToken({
        sub: profile.id,
        email: profile.email,
        role: profile.role,
        sv: profile.sessionVersion
      });
      res.status(201).json({ token: sessionToken, profile });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : "Unable to redeem invitation." });
    }
  });
  app.get("/api/auth/me", requireAuth, (req, res) => {
    const preferences = db.getUserPreferences(req.user.id);
    res.json({ profile: req.user, preferences });
  });
  app.post("/api/auth/sessions/revoke-all", requireAuth, (req, res) => {
    const newVersion = db.incrementSessionVersion(req.user.id);
    res.json({ ok: true, sessionVersion: newVersion });
  });
  app.post("/api/auth/password-reset", requireAuth, async (req, res) => {
    const schema = z.object({ newPassword: z.string().min(8).max(128) });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: "Password must be at least 8 characters." });
    }
    await db.resetPassword(req.user.id, parsed.data.newPassword);
    const updated = db.getProfileById(req.user.id);
    const token = signSessionToken({
      sub: updated.id,
      email: updated.email,
      role: updated.role,
      sv: updated.sessionVersion
    });
    res.json({ ok: true, token });
  });
  app.get("/api/catalog/home", async (req, res) => {
    const user = resolveOptionalUser(req);
    if (!db.hasScrapedContent() && process.env.NODE_ENV !== "test" && !process.env.VITEST) {
      if (!activeScrapePromise) {
        activeScrapePromise = syncScrapedCatalog(db, void 0, 6, 1).finally(() => {
          activeScrapePromise = null;
        });
      }
      await Promise.race([
        activeScrapePromise,
        new Promise((resolve) => setTimeout(resolve, 4500))
      ]).catch(() => {
      });
    }
    const movies = db.listMovies(false);
    const series = db.listSeries(false);
    const progress = user ? db.getUserWatchProgress(user.id) : [];
    const watchlist = user ? db.getWatchlist(user.id) : [];
    const favorites = user ? db.getFavorites(user.id) : [];
    const recommendations = db.listRecommendations(16);
    const featured = movies.find((m) => !m.isTestFixture && m.availability.playable) || movies.find((m) => m.isFeatured) || movies[0] || null;
    const continueWatching = progress.filter((p) => !p.completed && p.positionSeconds > 0).slice(0, 12);
    res.json({
      featured,
      movies,
      series,
      continueWatching,
      recentlyWatched: progress.slice(0, 12),
      watchlist,
      favorites,
      recommendations
    });
  });
  app.post("/api/catalog/scrape", scrapeRateLimit, async (req, res) => {
    const q = typeof req.body?.query === "string" ? req.body.query.trim() : void 0;
    const page = typeof req.body?.page === "number" && Number.isFinite(req.body.page) ? Math.max(1, Math.round(req.body.page)) : 1;
    try {
      const summary = await syncScrapedCatalog(db, q || void 0, 6, page);
      res.json({ ok: true, page, ...summary });
    } catch (err) {
      res.status(502).json({
        ok: false,
        error: err instanceof Error ? err.message : "Unable to scrape open media sources."
      });
    }
  });
  app.get("/api/catalog/search", async (req, res) => {
    const q = typeof req.query.q === "string" ? req.query.q : "";
    const type = req.query.type === "movie" || req.query.type === "series" || req.query.type === "all" ? req.query.type : "all";
    const genre = typeof req.query.genre === "string" && req.query.genre !== "all" ? req.query.genre : void 0;
    const year = typeof req.query.year === "string" && req.query.year ? Number.parseInt(req.query.year, 10) : void 0;
    const language = typeof req.query.language === "string" && req.query.language !== "all" ? req.query.language : void 0;
    const sort = req.query.sort === "year_desc" || req.query.sort === "rating_desc" || req.query.sort === "title_asc" ? req.query.sort : "relevance";
    if (q.trim().length >= 2 && process.env.NODE_ENV !== "test" && !process.env.VITEST) {
      await Promise.race([
        syncScrapedCatalog(db, q.trim(), 3),
        new Promise((resolve) => setTimeout(resolve, 4e3))
      ]).catch(() => {
      });
    }
    const results = db.searchCatalog({
      q,
      type,
      genre,
      year: Number.isFinite(year) ? year : void 0,
      language,
      sort
    });
    res.json(results);
  });
  app.get("/api/catalog/movies/:id", (req, res) => {
    const user = resolveOptionalUser(req);
    const movie = db.getMovieById(String(req.params.id));
    if (!movie || !movie.isPublished && user?.role !== "admin") {
      return res.status(404).json({ error: "Movie not found." });
    }
    const subtitles = db.getSubtitlesForContent("movie", movie.id);
    res.json({ movie, subtitles });
  });
  app.get("/api/catalog/series/:id", (req, res) => {
    const user = resolveOptionalUser(req);
    const series = db.getSeriesById(String(req.params.id));
    if (!series || !series.isPublished && user?.role !== "admin") {
      return res.status(404).json({ error: "Series not found." });
    }
    res.json({ series });
  });
  app.get("/api/recommendations", (_req, res) => {
    res.json({ recommendations: db.listRecommendations(20) });
  });
  app.get("/api/recommendations/:shareCode", (req, res) => {
    const rec = db.getRecommendationByShareCode(String(req.params.shareCode));
    if (!rec) return res.status(404).json({ error: "Shared recommendation not found." });
    res.json({ recommendation: rec });
  });
  app.post("/api/recommendations", (req, res) => {
    const user = resolveOptionalUser(req);
    const schema = z.object({
      contentType: z.enum(["movie", "series"]),
      contentId: z.string().min(1),
      note: z.string().trim().min(1).max(400),
      authorName: z.string().trim().min(1).max(60).optional()
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: "Please include a recommendation note." });
    }
    const target = parsed.data.contentType === "movie" ? db.getMovieById(parsed.data.contentId) : db.getSeriesById(parsed.data.contentId);
    if (!target) {
      return res.status(404).json({ error: "Title not found." });
    }
    const recommendation = db.createRecommendation({
      userId: user?.id || db.getOrCreateGuestUserId(),
      authorName: user?.displayName || parsed.data.authorName || "Viewer",
      contentType: parsed.data.contentType,
      contentId: parsed.data.contentId,
      title: target.title,
      posterUrl: target.posterUrl,
      note: parsed.data.note
    });
    res.status(201).json({ recommendation });
  });
  app.post("/api/playback/authorize", (req, res) => {
    const user = resolveOptionalUser(req);
    const actorId = user?.id || "guest";
    const schema = z.object({
      contentType: z.enum(["movie", "episode"]),
      contentId: z.string().min(1),
      preferredQuality: z.string().optional(),
      action: z.enum(["stream", "download"]).default("stream")
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: "Invalid playback authorization request." });
    }
    const { contentType, contentId, preferredQuality, action } = parsed.data;
    const sources = db.getSourcesForContent(contentType, contentId);
    const adaptersById = new Map(db.listAdapters().map((a) => [a.id, a]));
    const selection = selectAuthorizedSource(sources, adaptersById, action, preferredQuality);
    if (!selection.ok || !selection.selected) {
      return res.status(403).json({
        error: selection.errors[0] || "Playback not authorized for this title.",
        reasons: selection.errors
      });
    }
    const { source, asset } = selection.selected;
    const { token, expiresAt } = signMediaAccessToken(asset.id, actorId, action, 900);
    const isLocalFixture = asset.storageKeyOrUrl.startsWith("local://fixtures/media/");
    const streamUrl = isLocalFixture ? `/api/media-stream/${encodeURIComponent(asset.id)}?token=${encodeURIComponent(token)}` : buildSignedRemoteUrl(asset.storageKeyOrUrl, token, expiresAt);
    const subtitles = db.getSubtitlesForContent(contentType, contentId).map((sub) => ({
      id: sub.id,
      languageCode: sub.languageCode,
      label: sub.label,
      isDefault: sub.isDefault,
      url: sub.urlOrKey.startsWith("local://fixtures/media/") ? `/api/subtitles/${encodeURIComponent(sub.id)}?token=${encodeURIComponent(token)}` : sub.urlOrKey
    }));
    const payload = {
      assetId: asset.id,
      streamUrl,
      format: asset.format,
      qualityLabel: asset.qualityLabel,
      durationSeconds: asset.durationSeconds,
      fileSizeBytes: asset.fileSizeBytes,
      checksumSha256: asset.checksumSha256,
      audioTracks: asset.audioTracks,
      subtitles,
      licenseType: source.rights.licenseType,
      attributionText: source.rights.attributionText,
      expiresAt
    };
    if (user) {
      db.logActivity(user.id, `media.authorize_${action}`, contentType, contentId, {
        assetId: asset.id,
        format: asset.format
      });
    }
    res.json(payload);
  });
  app.get("/api/media-stream/:assetId", (req, res) => {
    const token = typeof req.query.token === "string" ? req.query.token : "";
    const payload = verifyMediaAccessToken(token);
    if (!payload || payload.assetId !== String(req.params.assetId)) {
      return res.status(403).json({ error: "Invalid or expired media authorization token." });
    }
    if (payload.userId !== "guest") {
      const profile = db.getProfileById(payload.userId);
      if (!profile || profile.status !== "active") {
        return res.status(403).json({ error: "Account inactive." });
      }
    }
    const asset = db.getAssetById(payload.assetId);
    if (!asset) {
      return res.status(404).json({ error: "Media asset not found." });
    }
    const filePath = resolveSafeFixturePath(asset.storageKeyOrUrl);
    if (!filePath) {
      return res.status(404).json({ error: "Local media fixture not available." });
    }
    const stat = fs2.statSync(filePath);
    const total = stat.size;
    const contentType = asset.format === "webm" ? "video/webm" : "video/mp4";
    const range = req.headers.range;
    if (range) {
      const match = /^bytes=(\d+)-(\d*)$/.exec(range);
      if (!match) {
        return res.status(416).setHeader("Content-Range", `bytes */${total}`).end();
      }
      const start = Number.parseInt(match[1], 10);
      const end = match[2] ? Math.min(Number.parseInt(match[2], 10), total - 1) : total - 1;
      if (start >= total || start > end) {
        return res.status(416).setHeader("Content-Range", `bytes */${total}`).end();
      }
      res.writeHead(206, {
        "Content-Range": `bytes ${start}-${end}/${total}`,
        "Accept-Ranges": "bytes",
        "Content-Length": end - start + 1,
        "Content-Type": contentType,
        "Cache-Control": "private, no-store"
      });
      return fs2.createReadStream(filePath, { start, end }).pipe(res);
    }
    res.writeHead(200, {
      "Content-Length": total,
      "Accept-Ranges": "bytes",
      "Content-Type": contentType,
      "Cache-Control": "private, no-store"
    });
    return fs2.createReadStream(filePath).pipe(res);
  });
  app.get("/api/subtitles/:subtitleId", (req, res) => {
    const token = typeof req.query.token === "string" ? req.query.token : "";
    const payload = verifyMediaAccessToken(token);
    if (!payload) {
      return res.status(403).json({ error: "Invalid or expired subtitle authorization token." });
    }
    const subId = String(req.params.subtitleId);
    const movies = db.listMovies(true);
    const series = db.listSeries(true);
    let foundUrl = null;
    for (const m of movies) {
      const match = db.getSubtitlesForContent("movie", m.id).find((s) => s.id === subId);
      if (match) {
        foundUrl = match.urlOrKey;
        break;
      }
    }
    if (!foundUrl) {
      for (const s of series) {
        for (const sea of s.seasons) {
          for (const ep of sea.episodes) {
            const match = db.getSubtitlesForContent("episode", ep.id).find((sub) => sub.id === subId);
            if (match) {
              foundUrl = match.urlOrKey;
              break;
            }
          }
        }
      }
    }
    if (!foundUrl) return res.status(404).json({ error: "Subtitle not found." });
    const filePath = resolveSafeFixturePath(foundUrl);
    if (!filePath) return res.status(404).json({ error: "Subtitle file unavailable." });
    res.setHeader("Content-Type", "text/vtt; charset=utf-8");
    return fs2.createReadStream(filePath).pipe(res);
  });
  app.post("/api/progress/sync", requireAuth, (req, res) => {
    const schema = z.object({
      contentType: z.enum(["movie", "episode"]),
      contentId: z.string().min(1),
      positionSeconds: z.number().min(0),
      durationSeconds: z.number().min(0),
      completed: z.boolean().optional(),
      lastPlaybackAt: z.string().datetime()
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: "Invalid progress sync payload." });
    }
    const result = db.syncWatchProgress({
      userId: req.user.id,
      ...parsed.data
    });
    res.json(result);
  });
  app.get("/api/progress", requireAuth, (req, res) => {
    res.json({ progress: db.getUserWatchProgress(req.user.id) });
  });
  app.post("/api/watchlist/toggle", requireAuth, (req, res) => {
    const schema = z.object({
      contentType: z.enum(["movie", "series"]),
      contentId: z.string().min(1)
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: "Invalid watchlist payload." });
    const result = db.toggleWatchlist(req.user.id, parsed.data.contentType, parsed.data.contentId);
    res.json(result);
  });
  app.post("/api/favorites/toggle", requireAuth, (req, res) => {
    const schema = z.object({
      contentType: z.enum(["movie", "series"]),
      contentId: z.string().min(1)
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: "Invalid favorite payload." });
    const result = db.toggleFavorite(req.user.id, parsed.data.contentType, parsed.data.contentId);
    res.json(result);
  });
  app.get("/api/downloads", requireAuth, (req, res) => {
    res.json({ downloads: db.listDownloadsForUser(req.user.id) });
  });
  app.post("/api/downloads/records", requireAuth, (req, res) => {
    const schema = z.object({
      assetId: z.string().min(1),
      contentType: z.enum(["movie", "episode"]),
      contentId: z.string().min(1),
      deviceId: z.string().min(1).max(128),
      platform: z.enum(["android", "web_pwa"]),
      status: z.enum(["queued", "downloading", "paused", "completed", "failed", "deleted"]),
      quality: z.string().min(1).max(32),
      bytesDownloaded: z.number().min(0),
      totalBytes: z.number().min(0),
      errorMessage: z.string().max(500).nullable().optional()
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: "Invalid download state payload." });
    const record = db.upsertDownloadRecord({
      userId: req.user.id,
      ...parsed.data
    });
    res.json({ download: record });
  });
  app.delete("/api/downloads/:id", requireAuth, (req, res) => {
    const deleted = db.deleteDownloadRecord(req.user.id, String(req.params.id));
    if (!deleted) return res.status(404).json({ error: "Download record not found." });
    res.json({ ok: true });
  });
  app.patch("/api/preferences", requireAuth, (req, res) => {
    const schema = z.object({
      preferredQuality: z.string().max(32).optional(),
      autoplayNext: z.boolean().optional(),
      subtitleLanguage: z.string().max(16).optional(),
      subtitleSize: z.enum(["small", "medium", "large"]).optional(),
      audioLanguage: z.string().max(16).optional()
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: "Invalid preferences." });
    const preferences = db.updateUserPreferences(req.user.id, parsed.data);
    res.json({ preferences });
  });
  app.get("/api/admin/overview", requireAuth, requireAdmin, (_req, res) => {
    res.json({
      stats: db.getAdminStats(),
      users: db.listProfiles(),
      invitations: db.listInvitations(),
      adapters: db.listAdapters(),
      logs: db.listActivityLogs(40),
      movies: db.listMovies(true),
      series: db.listSeries(true),
      tmdbConfigured: isTmdbConfigured()
    });
  });
  app.post("/api/admin/invitations", requireAuth, requireAdmin, (req, res) => {
    const schema = z.object({
      label: z.string().max(100).optional(),
      role: z.enum(["admin", "member"]).default("member"),
      maxUses: z.number().int().min(1).max(100).default(1),
      expiresInHours: z.number().int().min(1).max(720).default(72)
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: "Invalid invitation parameters." });
    const { invitation, rawToken } = db.createInvitation(req.user.id, parsed.data);
    res.status(201).json({ invitation, rawToken });
  });
  app.patch("/api/admin/invitations/:id/revoke", requireAuth, requireAdmin, (req, res) => {
    const updated = db.revokeInvitation(req.user.id, String(req.params.id));
    if (!updated) return res.status(404).json({ error: "Invitation not found." });
    res.json({ invitation: updated });
  });
  app.patch("/api/admin/users/:id/status", requireAuth, requireAdmin, (req, res) => {
    const schema = z.object({ status: z.enum(["active", "suspended"]) });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: "Invalid status." });
    if (String(req.params.id) === req.user.id && parsed.data.status === "suspended") {
      return res.status(400).json({ error: "Cannot suspend your own active administrator account." });
    }
    const updated = db.updateUserStatus(req.user.id, String(req.params.id), parsed.data.status);
    if (!updated) return res.status(404).json({ error: "User not found." });
    res.json({ user: updated });
  });
  app.post("/api/admin/movies", requireAuth, requireAdmin, (req, res) => {
    const schema = z.object({
      title: z.string().min(1).max(200),
      overview: z.string().max(2e3).default(""),
      releaseYear: z.number().int().min(1888).max(2100).nullable().optional(),
      runtimeMinutes: z.number().int().min(1).max(1200).nullable().optional(),
      language: z.string().max(12).default("en"),
      posterUrl: z.string().max(500).refine((v) => !v || isValidMediaOrAssetRef(v), "Unsafe poster URL").nullable().optional(),
      backdropUrl: z.string().max(500).refine((v) => !v || isValidMediaOrAssetRef(v), "Unsafe backdrop URL").nullable().optional(),
      rating: z.number().min(0).max(10).nullable().optional(),
      tmdbId: z.number().int().nullable().optional(),
      genres: z.array(z.string().max(40)).optional(),
      isFeatured: z.boolean().optional(),
      source: z.object({
        adapterId: z.string().min(1),
        licenseType: z.enum(["public_domain", "licensed", "personal_owned", "metadata_only"]),
        streamAllowed: z.boolean(),
        downloadAllowed: z.boolean(),
        storageKeyOrUrl: z.string().min(1).max(1e3).refine(isValidMediaOrAssetRef, "Unsafe media URL"),
        format: z.enum(["mp4", "webm", "hls", "dash", "mkv"]),
        qualityLabel: z.string().max(24).default("1080p"),
        fileSizeBytes: z.number().min(0).optional(),
        durationSeconds: z.number().min(0).optional(),
        attributionText: z.string().max(300).nullable().optional(),
        expiresAt: z.string().datetime().nullable().optional()
      }).optional()
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: "Invalid movie payload.", issues: parsed.error.issues });
    }
    const movie = db.createMovie(req.user.id, parsed.data);
    res.status(201).json({ movie });
  });
  app.patch("/api/admin/movies/:id", requireAuth, requireAdmin, (req, res) => {
    const schema = z.object({
      title: z.string().min(1).max(200).optional(),
      overview: z.string().max(2e3).optional(),
      releaseYear: z.number().int().min(1888).max(2100).nullable().optional(),
      runtimeMinutes: z.number().int().min(1).max(1200).nullable().optional(),
      language: z.string().max(12).optional(),
      posterUrl: z.string().max(500).refine((v) => !v || isValidMediaOrAssetRef(v), "Unsafe poster URL").nullable().optional(),
      backdropUrl: z.string().max(500).refine((v) => !v || isValidMediaOrAssetRef(v), "Unsafe backdrop URL").nullable().optional(),
      isPublished: z.boolean().optional(),
      isFeatured: z.boolean().optional()
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: "Invalid movie update payload." });
    const movie = db.updateMovie(req.user.id, String(req.params.id), parsed.data);
    if (!movie) return res.status(404).json({ error: "Movie not found." });
    res.json({ movie });
  });
  app.delete("/api/admin/movies/:id", requireAuth, requireAdmin, (req, res) => {
    const ok = db.deleteMovie(req.user.id, String(req.params.id));
    if (!ok) return res.status(404).json({ error: "Movie not found." });
    res.json({ ok: true });
  });
  app.post("/api/admin/series", requireAuth, requireAdmin, (req, res) => {
    const schema = z.object({
      title: z.string().min(1).max(200),
      overview: z.string().max(2e3).default(""),
      firstAirYear: z.number().int().min(1920).max(2100).nullable().optional(),
      language: z.string().max(12).default("en"),
      posterUrl: z.string().max(500).refine((v) => !v || isValidMediaOrAssetRef(v), "Unsafe poster URL").nullable().optional(),
      backdropUrl: z.string().max(500).refine((v) => !v || isValidMediaOrAssetRef(v), "Unsafe backdrop URL").nullable().optional(),
      rating: z.number().min(0).max(10).nullable().optional(),
      tmdbId: z.number().int().nullable().optional(),
      genres: z.array(z.string().max(40)).optional(),
      isFeatured: z.boolean().optional()
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: "Invalid series payload." });
    const series = db.createSeries(req.user.id, parsed.data);
    res.status(201).json({ series });
  });
  app.delete("/api/admin/series/:id", requireAuth, requireAdmin, (req, res) => {
    const ok = db.deleteSeries(req.user.id, String(req.params.id));
    if (!ok) return res.status(404).json({ error: "Series not found." });
    res.json({ ok: true });
  });
  app.post("/api/admin/series/:id/seasons", requireAuth, requireAdmin, (req, res) => {
    const schema = z.object({
      seasonNumber: z.number().int().min(0).max(100),
      title: z.string().min(1).max(200),
      overview: z.string().max(2e3).optional()
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: "Invalid season payload." });
    try {
      const season = db.addSeason(req.user.id, String(req.params.id), parsed.data);
      res.status(201).json({ season });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : "Unable to add season." });
    }
  });
  app.post("/api/admin/seasons/:id/episodes", requireAuth, requireAdmin, (req, res) => {
    const schema = z.object({
      episodeNumber: z.number().int().min(0).max(1e3),
      title: z.string().min(1).max(200),
      overview: z.string().max(2e3).optional(),
      runtimeMinutes: z.number().int().min(1).max(600).nullable().optional(),
      source: z.object({
        adapterId: z.string().min(1),
        licenseType: z.enum(["public_domain", "licensed", "personal_owned", "metadata_only"]),
        streamAllowed: z.boolean(),
        downloadAllowed: z.boolean(),
        storageKeyOrUrl: z.string().min(1).max(1e3).refine(isValidMediaOrAssetRef, "Unsafe media URL"),
        format: z.enum(["mp4", "webm", "hls", "dash", "mkv"]),
        qualityLabel: z.string().max(24).default("1080p"),
        fileSizeBytes: z.number().min(0).optional(),
        durationSeconds: z.number().min(0).optional(),
        expiresAt: z.string().datetime().nullable().optional()
      }).optional()
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: "Invalid episode payload." });
    try {
      const episode = db.addEpisode(req.user.id, String(req.params.id), parsed.data);
      res.status(201).json({ episode });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : "Unable to add episode." });
    }
  });
  app.get("/api/admin/sources", requireAuth, requireAdmin, (req, res) => {
    const contentType = req.query.contentType === "episode" ? "episode" : req.query.contentType === "movie" ? "movie" : null;
    const contentId = typeof req.query.contentId === "string" ? req.query.contentId.trim() : "";
    if (!contentType || !contentId) {
      return res.status(400).json({ error: "contentType and contentId are required." });
    }
    const sources = db.getSourcesForContent(contentType, contentId);
    const subtitles = db.getSubtitlesForContent(contentType, contentId);
    res.json({ sources, subtitles });
  });
  app.post("/api/admin/sources", requireAuth, requireAdmin, (req, res) => {
    const schema = z.object({
      contentType: z.enum(["movie", "episode"]),
      contentId: z.string().min(1),
      adapterId: z.string().min(1),
      licenseType: z.enum(["public_domain", "licensed", "personal_owned", "metadata_only"]),
      streamAllowed: z.boolean(),
      downloadAllowed: z.boolean(),
      storageKeyOrUrl: z.string().min(1).max(1e3).refine(isValidMediaOrAssetRef, "Unsafe media URL"),
      format: z.enum(["mp4", "webm", "hls", "dash", "mkv"]),
      qualityLabel: z.string().max(24).default("1080p"),
      fileSizeBytes: z.number().min(0).optional(),
      durationSeconds: z.number().min(0).optional(),
      expiresAt: z.string().datetime().nullable().optional(),
      attributionText: z.string().max(300).nullable().optional()
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: "Invalid media source payload." });
    const source = db.addMediaSource(req.user.id, parsed.data);
    res.status(201).json({ source });
  });
  app.delete("/api/admin/sources/:id", requireAuth, requireAdmin, (req, res) => {
    const ok = db.deleteMediaSource(req.user.id, String(req.params.id));
    if (!ok) return res.status(404).json({ error: "Media source not found." });
    res.json({ ok: true });
  });
  app.post("/api/admin/subtitles", requireAuth, requireAdmin, (req, res) => {
    const schema = z.object({
      contentType: z.enum(["movie", "episode"]),
      contentId: z.string().min(1),
      languageCode: z.string().min(2).max(12),
      label: z.string().min(1).max(60),
      format: z.enum(["vtt", "srt"]),
      urlOrKey: z.string().min(1).max(1e3).refine(isValidMediaOrAssetRef, "Unsafe subtitle URL"),
      isDefault: z.boolean().optional()
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: "Invalid subtitle payload." });
    const subtitle = db.addSubtitle(req.user.id, parsed.data);
    res.status(201).json({ subtitle });
  });
  app.patch("/api/admin/adapters/:id", requireAuth, requireAdmin, (req, res) => {
    const schema = z.object({ isEnabled: z.boolean() });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: "Invalid adapter update." });
    const adapter = db.toggleAdapter(req.user.id, String(req.params.id), parsed.data.isEnabled);
    if (!adapter) return res.status(404).json({ error: "Adapter not found." });
    res.json({ adapter });
  });
  app.post("/api/admin/sources/health-check", requireAuth, requireAdmin, (req, res) => {
    const result = db.runSourceHealthCheck(req.user.id);
    res.json(result);
  });
  app.get("/api/admin/tmdb/search", requireAuth, requireAdmin, async (req, res) => {
    const q = typeof req.query.q === "string" ? req.query.q.trim() : "";
    const type = req.query.type === "tv" ? "tv" : "movie";
    if (!q) return res.status(400).json({ error: "Query parameter q is required." });
    const result = await searchTmdbMetadata(q, type);
    res.json(result);
  });
  app.get("/api/admin/free-catalog/search", requireAuth, requireAdmin, async (req, res) => {
    const q = typeof req.query.q === "string" ? req.query.q.trim() : "";
    const type = req.query.type === "tv" ? "tv" : "movie";
    if (!q) return res.status(400).json({ error: "Query parameter q is required." });
    try {
      const result = type === "tv" ? await searchFreeTvMetadata(q) : await searchFreePublicDomainMovies(q);
      res.json(result);
    } catch (err) {
      res.status(502).json({
        results: [],
        attribution: "",
        error: err instanceof Error ? err.message : "Free catalog lookup failed."
      });
    }
  });
  return app;
}

// server/vercel-entry.ts
var cachedApp = null;
function getApp() {
  if (!cachedApp) {
    const dbPath = process.env.SQLITE_DB_PATH || (process.env.VERCEL ? "/tmp/cinema.db" : void 0);
    const db = new CinemaDatabase(dbPath);
    cachedApp = createCinemaApp(db);
  }
  return cachedApp;
}
function handler(req, res) {
  return getApp()(req, res);
}
export {
  handler as default
};
