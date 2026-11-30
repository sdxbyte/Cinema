// packages/database/src/sqlite-store.ts
import crypto2 from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

// packages/auth/src/crypto.ts
import crypto from "node:crypto";
var EPHEMERAL_FALLBACK_SECRET = crypto.randomBytes(32).toString("hex");
function getSessionSecret() {
  return EPHEMERAL_FALLBACK_SECRET;
}
function getMediaSigningSecret() {
  return EPHEMERAL_FALLBACK_SECRET;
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
    },
    {
      "externalRef": "ia-movie:sex_madness",
      "sourceSite": "Internet Archive",
      "title": "Sex Madness",
      "overview": `This is a typical sex exploitation film from the early 1930s - complete with wild parties, sex out of wedlock, lesbianism, etc. A chorus girl's exposure to the "casting couch" also exposes her to syphilis. Exploitation filmmakers hoped to capitalize on the taboo subjects of venereal disease, sex before marriage, lesbianism, etc. while skirting the Motion Picture Production Code of 1930 which forbade a film from containing such content. Films like this would tour the United States for years - mostly being shown in rundown, skid row theaters. This film has been re-edited and re-titled ("Human Wr`,
      "releaseYear": 1938,
      "runtimeMinutes": 52,
      "language": "en",
      "posterUrl": "https://archive.org/services/img/sex_madness",
      "backdropUrl": "https://archive.org/services/img/sex_madness",
      "rating": 7.5,
      "genres": [
        "Drama"
      ],
      "streamUrl": "https://dn720001.ca.archive.org/0/items/sex_madness/sex_madness.mp4",
      "format": "mp4",
      "qualityLabel": "720p",
      "fileSizeBytes": 324928028,
      "durationSeconds": 3118,
      "subtitleUrl": null,
      "attributionText": "Internet Archive (Public Domain / Open License)"
    },
    {
      "externalRef": "ia-movie:Popeye_forPresident",
      "sourceSite": "Internet Archive",
      "title": "Popeye for President",
      "overview": "Popeye and Bluto are both running for president. They are tied with exactly the same number of votes, but Miss Olive Oyl has yet to cast her ballot. Which candidate will be able to impress her the most and earn her precious vote?",
      "releaseYear": 1956,
      "runtimeMinutes": 6,
      "language": "English",
      "posterUrl": "https://archive.org/services/img/Popeye_forPresident",
      "backdropUrl": "https://archive.org/services/img/Popeye_forPresident",
      "rating": 7.5,
      "genres": [
        "Animation"
      ],
      "streamUrl": "https://dn801208.us.archive.org/0/items/Popeye_forPresident/Popeye_forPresident_512kb.mp4",
      "format": "mp4",
      "qualityLabel": "720p",
      "fileSizeBytes": 26989036,
      "durationSeconds": 370,
      "subtitleUrl": null,
      "attributionText": "Internet Archive (Public Domain / Open License)"
    },
    {
      "externalRef": "ia-movie:charlie_chaplin_film_fest",
      "sourceSite": "Internet Archive",
      "title": "Charlie Chaplin Festival",
      "overview": "Four Chaplin shorts from 1917: The Adventurer, The Cure, Easy Street and The Immigrant, presented with music and sound effects. You can find more information regarding this film on its IMDb page .",
      "releaseYear": 1938,
      "runtimeMinutes": 77,
      "language": "en",
      "posterUrl": "https://archive.org/services/img/charlie_chaplin_film_fest",
      "backdropUrl": "https://archive.org/services/img/charlie_chaplin_film_fest",
      "rating": 7.5,
      "genres": [
        "Comedy"
      ],
      "streamUrl": "https://dn721202.ca.archive.org/0/items/charlie_chaplin_film_fest/charlie_chaplin_film_fest.mp4",
      "format": "mp4",
      "qualityLabel": "720p",
      "fileSizeBytes": 483532211,
      "durationSeconds": 4646,
      "subtitleUrl": null,
      "attributionText": "Internet Archive (Public Domain / Open License)"
    },
    {
      "externalRef": "ia-movie:TheFastandtheFuriousJohnIreland1954goofyrip",
      "sourceSite": "Internet Archive",
      "title": "The Fast And The Furious",
      "overview": "http://imdb.com/title/tt0046969/ A man wrongly imprisoned for murder (John Ireland) breaks out of jail. He wants to clear his name, but with the police pursuing him, he's forced to take a beautiful young woman, driving a fast sports car, hostage and slip into a cross-border sports car race to try to make it to Mexico before the police get him",
      "releaseYear": 1955,
      "runtimeMinutes": 73,
      "language": "English",
      "posterUrl": "https://archive.org/services/img/TheFastandtheFuriousJohnIreland1954goofyrip",
      "backdropUrl": "https://archive.org/services/img/TheFastandtheFuriousJohnIreland1954goofyrip",
      "rating": 7.5,
      "genres": [
        "Drama"
      ],
      "streamUrl": "https://dn720203.ca.archive.org/0/items/TheFastandtheFuriousJohnIreland1954goofyrip/TheFastandtheFuriousJohnIreland1954goofyrip.mp4",
      "format": "mp4",
      "qualityLabel": "720p",
      "fileSizeBytes": 453457956,
      "durationSeconds": 4356,
      "subtitleUrl": null,
      "attributionText": "Internet Archive (Public Domain / Open License)"
    },
    {
      "externalRef": "ia-movie:Dr.Sex",
      "sourceSite": "Internet Archive",
      "title": "Dr. Sex.",
      "overview": '[1964] Three sex researchers discuss their wildest cases, as told to them by their patients. A "Nudie Cutie" exploitation movie . The story is just a reason to look at nude women.',
      "releaseYear": null,
      "runtimeMinutes": 63,
      "language": "en",
      "posterUrl": "https://archive.org/services/img/Dr.Sex",
      "backdropUrl": "https://archive.org/services/img/Dr.Sex",
      "rating": 7.5,
      "genres": [
        "Drama"
      ],
      "streamUrl": "https://dn800204.us.archive.org/0/items/Dr.Sex/Dr.Sex.mp4",
      "format": "mp4",
      "qualityLabel": "720p",
      "fileSizeBytes": 374571664,
      "durationSeconds": 3756,
      "subtitleUrl": null,
      "attributionText": "Internet Archive (Public Domain / Open License)"
    },
    {
      "externalRef": "ia-movie:VoyagetothePlanetofPrehistoricWomen",
      "sourceSite": "Internet Archive",
      "title": "Voyage to the Planet of Prehistoric Women",
      "overview": `A team of astronauts crashes on the surface of Venus. Accompanied by their robot, they explore the surface and end up destroying the Venusian God. This film is also known as "The Gill Women" and "The Gill Women of Venus". This film began life as a Soviet-produced work. An American producer then added some new footage and changed the credits to hide the film's Soviet origin. The original film, "Planeta Bur", is also known as "Cosmonauts on Venus", "Planet of Storms", "Planet of Tempests", "Planeta Burg", and "Storm Planet". Much of the film "Planeta Bur" was also incorporated into the "American`,
      "releaseYear": 1967,
      "runtimeMinutes": 80,
      "language": "English",
      "posterUrl": "https://archive.org/services/img/VoyagetothePlanetofPrehistoricWomen",
      "backdropUrl": "https://archive.org/services/img/VoyagetothePlanetofPrehistoricWomen",
      "rating": 7.5,
      "genres": [
        "Sci-Fi"
      ],
      "streamUrl": "https://dn720706.ca.archive.org/0/items/VoyagetothePlanetofPrehistoricWomen/VoyagetothePlanetofPrehistoricWomen.mp4",
      "format": "mp4",
      "qualityLabel": "720p",
      "fileSizeBytes": 496578286,
      "durationSeconds": 4775,
      "subtitleUrl": null,
      "attributionText": "Internet Archive (Public Domain / Open License)"
    },
    {
      "externalRef": "wikiflix:Q204212",
      "sourceSite": "WikiFlix",
      "title": "Rebecca",
      "overview": "WikiFlix (Wikidata Q204212) curated public-domain cinema release.",
      "releaseYear": 1940,
      "runtimeMinutes": 131,
      "language": "en",
      "posterUrl": "https://commons.wikimedia.org/wiki/Special:FilePath/Rebecca%20(1939%20poster).jpeg?width=500",
      "backdropUrl": "https://commons.wikimedia.org/wiki/Special:FilePath/Rebecca%20(1939%20poster).jpeg?width=500",
      "rating": 7.5,
      "genres": [
        "Drama"
      ],
      "streamUrl": "https://dn710805.ca.archive.org/0/items/1940rebecaalfredhitchcock/1940%20-%20Rebeca%20-%20Alfred%20Hitchcock-c.mp4",
      "format": "mp4",
      "qualityLabel": "720p",
      "fileSizeBytes": 941181830,
      "durationSeconds": 7842,
      "subtitleUrl": "https://archive.org/download/1940rebecaalfredhitchcock/1940%20-%20Rebeca%20-%20Alfred%20Hitchcock-c.autogenerated.vtt",
      "attributionText": "WikiFlix / Internet Archive (Public Domain)"
    },
    {
      "externalRef": "wikiflix:Q272599",
      "sourceSite": "WikiFlix",
      "title": "All Quiet on the Western Front",
      "overview": "WikiFlix (Wikidata Q272599) curated public-domain cinema release.",
      "releaseYear": 1930,
      "runtimeMinutes": 133,
      "language": "en",
      "posterUrl": "https://commons.wikimedia.org/wiki/Special:FilePath/All%20Quiet%20on%20the%20Western%20Front%20(1930%20film)%20poster.jpg?width=500",
      "backdropUrl": "https://commons.wikimedia.org/wiki/Special:FilePath/All%20Quiet%20on%20the%20Western%20Front%20(1930%20film)%20poster.jpg?width=500",
      "rating": 7.5,
      "genres": [
        "Drama"
      ],
      "streamUrl": "https://dn720005.ca.archive.org/0/items/All.Quiet.on.the.Western.Front.1930_201605/All.Quiet.on.the.Western.Front.1930.mp4",
      "format": "mp4",
      "qualityLabel": "720p",
      "fileSizeBytes": 971779997,
      "durationSeconds": 8005,
      "subtitleUrl": null,
      "attributionText": "WikiFlix / Internet Archive (Public Domain)"
    },
    {
      "externalRef": "wikiflix:Q193570",
      "sourceSite": "WikiFlix",
      "title": "Boulevard der D\xE4mmerung",
      "overview": "WikiFlix (Wikidata Q193570) curated public-domain cinema release.",
      "releaseYear": 1950,
      "runtimeMinutes": 110,
      "language": "en",
      "posterUrl": "https://commons.wikimedia.org/wiki/Special:FilePath/Sunset%20Boulevard%20(1950%20poster).jpg?width=500",
      "backdropUrl": "https://commons.wikimedia.org/wiki/Special:FilePath/Sunset%20Boulevard%20(1950%20poster).jpg?width=500",
      "rating": 7.5,
      "genres": [
        "Drama"
      ],
      "streamUrl": "https://dn720006.ca.archive.org/0/items/SunsetBoulevard1950/Sunset%20Boulevard%20(1950).mp4",
      "format": "mp4",
      "qualityLabel": "720p",
      "fileSizeBytes": 741319352,
      "durationSeconds": 6618,
      "subtitleUrl": null,
      "attributionText": "WikiFlix / Internet Archive (Public Domain)"
    },
    {
      "externalRef": "wikiflix:Q208632",
      "sourceSite": "WikiFlix",
      "title": "It Happened One Night",
      "overview": "WikiFlix (Wikidata Q208632) curated public-domain cinema release.",
      "releaseYear": 1934,
      "runtimeMinutes": 105,
      "language": "en",
      "posterUrl": "https://commons.wikimedia.org/wiki/Special:FilePath/Clark%20Gable%20and%20Claudette%20Colbert%20in%20It%20Happened%20One%20Night.jpg?width=500",
      "backdropUrl": "https://commons.wikimedia.org/wiki/Special:FilePath/Clark%20Gable%20and%20Claudette%20Colbert%20in%20It%20Happened%20One%20Night.jpg?width=500",
      "rating": 7.5,
      "genres": [
        "Thriller"
      ],
      "streamUrl": "https://dn721906.ca.archive.org/0/items/horse-ed/It%20Happened%20One%20Night%201934.mp4",
      "format": "mp4",
      "qualityLabel": "720p",
      "fileSizeBytes": 847964245,
      "durationSeconds": 6317,
      "subtitleUrl": null,
      "attributionText": "WikiFlix / Internet Archive (Public Domain)"
    },
    {
      "externalRef": "wikiflix:Q374172",
      "sourceSite": "WikiFlix",
      "title": "The Kid",
      "overview": "WikiFlix (Wikidata Q374172) public-domain film streamed from Wikimedia Commons.",
      "releaseYear": 1921,
      "runtimeMinutes": 68,
      "language": "en",
      "posterUrl": "https://commons.wikimedia.org/wiki/Special:FilePath/Chaplin%20The%20Kid.jpg?width=500",
      "backdropUrl": "https://commons.wikimedia.org/wiki/Special:FilePath/Chaplin%20The%20Kid.jpg?width=500",
      "rating": 7.7,
      "genres": [
        "Drama"
      ],
      "streamUrl": "https://upload.wikimedia.org/wikipedia/commons/e/ea/The_Kid_%281921%29.webm?utm_source=commons.wikimedia.org&utm_campaign=imageinfo&utm_content=original",
      "format": "webm",
      "qualityLabel": "720p",
      "fileSizeBytes": 4100279219,
      "durationSeconds": 4196,
      "subtitleUrl": null,
      "attributionText": "WikiFlix / Wikimedia Commons (Public Domain)"
    },
    {
      "externalRef": "wikiflix:Q463620",
      "sourceSite": "WikiFlix",
      "title": "The Broadway Melody",
      "overview": "WikiFlix (Wikidata Q463620) public-domain film streamed from Wikimedia Commons.",
      "releaseYear": 1929,
      "runtimeMinutes": 110,
      "language": "en",
      "posterUrl": "https://commons.wikimedia.org/wiki/Special:FilePath/BroadwayMelodyPoster1.jpg?width=500",
      "backdropUrl": "https://commons.wikimedia.org/wiki/Special:FilePath/BroadwayMelodyPoster1.jpg?width=500",
      "rating": 7.7,
      "genres": [
        "Drama"
      ],
      "streamUrl": "https://upload.wikimedia.org/wikipedia/commons/0/08/The_Broadway_Melody_%28Harry_Beaumont%2C_1929%29.webm?utm_source=commons.wikimedia.org&utm_campaign=imageinfo&utm_content=original",
      "format": "webm",
      "qualityLabel": "720p",
      "fileSizeBytes": 5210349528,
      "durationSeconds": 6063,
      "subtitleUrl": null,
      "attributionText": "WikiFlix / Wikimedia Commons (Public Domain)"
    },
    {
      "externalRef": "wikiflix:Q816038",
      "sourceSite": "WikiFlix",
      "title": "Steamboat Willie",
      "overview": "WikiFlix (Wikidata Q816038) curated public-domain cinema release.",
      "releaseYear": 1928,
      "runtimeMinutes": 8,
      "language": "en",
      "posterUrl": "https://commons.wikimedia.org/wiki/Special:FilePath/Steamboat%20Willie%20(1928)%20Intertitle.jpg?width=500",
      "backdropUrl": "https://commons.wikimedia.org/wiki/Special:FilePath/Steamboat%20Willie%20(1928)%20Intertitle.jpg?width=500",
      "rating": 7.5,
      "genres": [
        "Drama"
      ],
      "streamUrl": "https://dn721909.ca.archive.org/0/items/steamboat-willie_1928/steamboat-willie_1928.mp4",
      "format": "mp4",
      "qualityLabel": "720p",
      "fileSizeBytes": 596809088,
      "durationSeconds": 461,
      "subtitleUrl": null,
      "attributionText": "WikiFlix / Internet Archive (Public Domain)"
    },
    {
      "externalRef": "gh-pd:TheInternetsOwnBoyTheStoryOfAaronSwartz",
      "sourceSite": "GitHub Public Domain Index",
      "title": "The Internet's Own Boy: The Story of Aaron Swartz",
      "overview": "Curated public-domain feature from Public Domain Free IMDb & Internet Archive.",
      "releaseYear": 2014,
      "runtimeMinutes": 105,
      "language": "en",
      "posterUrl": "https://archive.org/services/img/TheInternetsOwnBoyTheStoryOfAaronSwartz",
      "backdropUrl": "https://archive.org/services/img/TheInternetsOwnBoyTheStoryOfAaronSwartz",
      "rating": 7.5,
      "genres": [
        "Drama"
      ],
      "streamUrl": "https://dn710901.ca.archive.org/0/items/TheInternetsOwnBoyTheStoryOfAaronSwartz/TheInternetsOwnBoy_TheStoryofAaronSwartz-HD.mp4",
      "format": "mp4",
      "qualityLabel": "720p",
      "fileSizeBytes": 1572023339,
      "durationSeconds": 6300,
      "subtitleUrl": null,
      "attributionText": "Public Domain Free IMDb / Internet Archive"
    },
    {
      "externalRef": "gh-pd:Citizen.Four2014",
      "sourceSite": "GitHub Public Domain Index",
      "title": "Citizenfour",
      "overview": "Curated public-domain feature from Public Domain Free IMDb & Internet Archive.",
      "releaseYear": 2014,
      "runtimeMinutes": 113,
      "language": "en",
      "posterUrl": "https://archive.org/services/img/Citizen.Four2014",
      "backdropUrl": "https://archive.org/services/img/Citizen.Four2014",
      "rating": 7.5,
      "genres": [
        "Drama"
      ],
      "streamUrl": "https://dn720006.ca.archive.org/0/items/Citizen.Four2014/citizen.four(2014).mp4",
      "format": "mp4",
      "qualityLabel": "720p",
      "fileSizeBytes": 1768689705,
      "durationSeconds": 6809,
      "subtitleUrl": null,
      "attributionText": "Public Domain Free IMDb / Internet Archive"
    },
    {
      "externalRef": "ia-movie:Sintel",
      "sourceSite": "Internet Archive",
      "title": "Sintel",
      "overview": "Sintel is an open movie from the Blender Foundation licensed under the Creative Commons Attribution 3.0 license.",
      "releaseYear": 2010,
      "runtimeMinutes": 15,
      "language": "English",
      "posterUrl": "https://archive.org/services/img/Sintel",
      "backdropUrl": "https://archive.org/services/img/Sintel",
      "rating": 7.5,
      "genres": [
        "Animation"
      ],
      "streamUrl": "https://dn720709.ca.archive.org/0/items/Sintel/sintel-2048-stereo.mp4",
      "format": "mp4",
      "qualityLabel": "720p",
      "fileSizeBytes": 282690045,
      "durationSeconds": 888,
      "subtitleUrl": null,
      "attributionText": "Internet Archive (Public Domain / Open License)"
    },
    {
      "externalRef": "ia-movie:Sita_Sings_the_Blues",
      "sourceSite": "Internet Archive",
      "title": "Sita Sings the Blues",
      "overview": `Sita is a goddess separated from her beloved Lord and husband Rama. Nina is an animator whose husband moves to India, then dumps her by email. Three hilarious shadow puppets narrate both ancient tragedy and modern comedy in this beautifully animated interpretation of the Indian epic Ramayana. Set to the 1920's jazz vocals of Annette Hanshaw, Sita Sings the Blues earns its tagline as "the Greatest Break-Up Story Ever Told."`,
      "releaseYear": 2008,
      "runtimeMinutes": 82,
      "language": "en",
      "posterUrl": "https://archive.org/services/img/Sita_Sings_the_Blues",
      "backdropUrl": "https://archive.org/services/img/Sita_Sings_the_Blues",
      "rating": 7.5,
      "genres": [
        "Animation",
        "Comedy"
      ],
      "streamUrl": "https://dn720802.ca.archive.org/0/items/Sita_Sings_the_Blues/SITA_SINGS_MOVIE_ONLY.mp4",
      "format": "mp4",
      "qualityLabel": "720p",
      "fileSizeBytes": 507866186,
      "durationSeconds": 4891,
      "subtitleUrl": null,
      "attributionText": "Internet Archive (Public Domain / Open License)"
    },
    {
      "externalRef": "ia-movie:utopia",
      "sourceSite": "Internet Archive",
      "title": "Utopia",
      "overview": "Utopia (also known as Atoll K and Robinson Crusoe Land) is last film Laurel and Hardy made together. It was filmed and produced in Europe.",
      "releaseYear": 1951,
      "runtimeMinutes": 142,
      "language": "English",
      "posterUrl": "https://archive.org/services/img/utopia",
      "backdropUrl": "https://archive.org/services/img/utopia",
      "rating": 7.5,
      "genres": [
        "Comedy"
      ],
      "streamUrl": "https://dn720705.ca.archive.org/0/items/utopia/Utopia.mp4",
      "format": "mp4",
      "qualityLabel": "720p",
      "fileSizeBytes": 563226952,
      "durationSeconds": 8519,
      "subtitleUrl": null,
      "attributionText": "Internet Archive (Public Domain / Open License)"
    },
    {
      "externalRef": "ia-movie:The_Pied_Piper_of_Hamelin",
      "sourceSite": "Internet Archive",
      "title": "The Pied Piper of Hamelin",
      "overview": 'Stars Van Johnson, Claude Rains, Jim Backus Tagline: "Now! a giant color spectacle! from the pages of the immortal classics comes this famous story" Information regarding this film on its IMDb page . More information on Wikipedia .',
      "releaseYear": 1957,
      "runtimeMinutes": 87,
      "language": "en",
      "posterUrl": "https://archive.org/services/img/The_Pied_Piper_of_Hamelin",
      "backdropUrl": "https://archive.org/services/img/The_Pied_Piper_of_Hamelin",
      "rating": 7.5,
      "genres": [
        "Drama"
      ],
      "streamUrl": "https://dn710805.ca.archive.org/0/items/The_Pied_Piper_of_Hamelin/pied.mp4",
      "format": "mp4",
      "qualityLabel": "720p",
      "fileSizeBytes": 543517334,
      "durationSeconds": 5220,
      "subtitleUrl": null,
      "attributionText": "Internet Archive (Public Domain / Open License)"
    },
    {
      "externalRef": "ia-movie:Escape_From_Sobibor.avi",
      "sourceSite": "Internet Archive",
      "title": "Escape From Sobibor",
      "overview": "Alan Arkin and Rutger Hauer star in this award winning movie about the successful mass escape of 300 prisoners from the Sobibor Nazi death camp. Fine acting and production values make this film a worthwhile viewing experience.",
      "releaseYear": 1987,
      "runtimeMinutes": 119,
      "language": "English",
      "posterUrl": "https://archive.org/services/img/Escape_From_Sobibor.avi",
      "backdropUrl": "https://archive.org/services/img/Escape_From_Sobibor.avi",
      "rating": 7.5,
      "genres": [
        "Drama"
      ],
      "streamUrl": "https://dn710809.ca.archive.org/0/items/Escape_From_Sobibor.avi/Escape_from_Sobibor.mp4",
      "format": "mp4",
      "qualityLabel": "720p",
      "fileSizeBytes": 743327270,
      "durationSeconds": 7149,
      "subtitleUrl": null,
      "attributionText": "Internet Archive (Public Domain / Open License)"
    },
    {
      "externalRef": "ia-movie:popeye_private_eye_popeye",
      "sourceSite": "Internet Archive",
      "title": "Private Eye Popeye",
      "overview": "Olive Oyl is the femme fatale with a valuable, green, glowing jewel in need of protection. Popeye plays private eye and saves the day. Animation by Tom Johnson and Frank Endres. Story by I. Klein. Music by Winston Sharples. Produced in 1954.",
      "releaseYear": 1954,
      "runtimeMinutes": 7,
      "language": "en",
      "posterUrl": "https://archive.org/services/img/popeye_private_eye_popeye",
      "backdropUrl": "https://archive.org/services/img/popeye_private_eye_popeye",
      "rating": 7.5,
      "genres": [
        "Animation"
      ],
      "streamUrl": "https://dn800301.us.archive.org/0/items/popeye_private_eye_popeye/popeye_private_eye_popeye_512kb.mp4",
      "format": "mp4",
      "qualityLabel": "720p",
      "fileSizeBytes": 28580960,
      "durationSeconds": 393,
      "subtitleUrl": null,
      "attributionText": "Internet Archive (Public Domain / Open License)"
    },
    {
      "externalRef": "ia-movie:spider-mantheanimatedseries",
      "sourceSite": "Internet Archive",
      "title": "Spider-Man: The Animated Series (Complete 1994 Series) [1080p AI Upscale]",
      "overview": 'This upload comprises all 5 seasons ( 65 episodes ) of the 1994-8 Spider-Man animated series, in uncut form & upscaled quite impressively to full HD resolution. The episodes are in HEVC .MKV format. Many bootleg Blu-Rays can be found on eBay, etc. containing these upscales, which I recommend not purchasing, as no proceeds will go to the creators of the original work or the transformative derivation herein. I have reflected the included .NFO file here, as I did not create or host the original files : "Spider-Man (1994) Many thanks and all credit to the fans who remastered this series to be enjo',
      "releaseYear": 1994,
      "runtimeMinutes": 19,
      "language": "eng",
      "posterUrl": "https://archive.org/services/img/spider-mantheanimatedseries",
      "backdropUrl": "https://archive.org/services/img/spider-mantheanimatedseries",
      "rating": 7.5,
      "genres": [
        "Animation"
      ],
      "streamUrl": "https://dn720308.ca.archive.org/0/items/spider-mantheanimatedseries/01x01%20Night%20of%20the%20Lizard.mp4",
      "format": "mp4",
      "qualityLabel": "720p",
      "fileSizeBytes": 115038333,
      "durationSeconds": 1149,
      "subtitleUrl": null,
      "attributionText": "Internet Archive (Public Domain / Open License)"
    },
    {
      "externalRef": "ia-movie:popeye_shuteye_popeye",
      "sourceSite": "Internet Archive",
      "title": "Shuteye Popeye",
      "overview": "Popeye the Sailor snores while he sleeps, which disturbs Mouse, who is also trying to sleep. A war breaks out between Popeye and Mouse which Mouse eventually wins. Animation by Al Eugster and George Germanetti. Story by Irving Spector. Music by Winston Sharples. Produced in 1952.",
      "releaseYear": 1952,
      "runtimeMinutes": 6,
      "language": "en",
      "posterUrl": "https://archive.org/services/img/popeye_shuteye_popeye",
      "backdropUrl": "https://archive.org/services/img/popeye_shuteye_popeye",
      "rating": 7.5,
      "genres": [
        "Animation"
      ],
      "streamUrl": "https://dn601202.us.archive.org/0/items/popeye_shuteye_popeye/popeye_shuteye_popeye_512kb.mp4",
      "format": "mp4",
      "qualityLabel": "720p",
      "fileSizeBytes": 27954244,
      "durationSeconds": 382,
      "subtitleUrl": null,
      "attributionText": "Internet Archive (Public Domain / Open License)"
    },
    {
      "externalRef": "wikiflix:Q152350",
      "sourceSite": "WikiFlix",
      "title": "Battleship Potemkin",
      "overview": "WikiFlix (Wikidata Q152350) curated public-domain cinema release.",
      "releaseYear": 1925,
      "runtimeMinutes": 73,
      "language": "en",
      "posterUrl": "https://commons.wikimedia.org/wiki/Special:FilePath/Battleship%20Potemkin-Ship%20portrait.jpg?width=500",
      "backdropUrl": "https://commons.wikimedia.org/wiki/Special:FilePath/Battleship%20Potemkin-Ship%20portrait.jpg?width=500",
      "rating": 7.5,
      "genres": [
        "Drama"
      ],
      "streamUrl": "https://dn800300.us.archive.org/0/items/BattleshipPotemkin/Battleship_Potemkin_512kb.mp4",
      "format": "mp4",
      "qualityLabel": "720p",
      "fileSizeBytes": 317355846,
      "durationSeconds": 4381,
      "subtitleUrl": null,
      "attributionText": "WikiFlix / Internet Archive (Public Domain)"
    },
    {
      "externalRef": "wikiflix:Q151895",
      "sourceSite": "WikiFlix",
      "title": "Nosferatu",
      "overview": "WikiFlix (Wikidata Q151895) curated public-domain cinema release.",
      "releaseYear": 1922,
      "runtimeMinutes": 93,
      "language": "en",
      "posterUrl": "https://commons.wikimedia.org/wiki/Special:FilePath/Wismar%20Markt%20Nosferatu%2001%20(cropped).jpg?width=500",
      "backdropUrl": "https://commons.wikimedia.org/wiki/Special:FilePath/Wismar%20Markt%20Nosferatu%2001%20(cropped).jpg?width=500",
      "rating": 7.5,
      "genres": [
        "Drama"
      ],
      "streamUrl": "https://dn801201.us.archive.org/0/items/PhantasmagoriaTheater-Nosferatu1922909/PhantasmagoriaTheater-Nosferatu1922909_512kb.mp4",
      "format": "mp4",
      "qualityLabel": "720p",
      "fileSizeBytes": 403628116,
      "durationSeconds": 5560,
      "subtitleUrl": null,
      "attributionText": "WikiFlix / Internet Archive (Public Domain)"
    },
    {
      "externalRef": "wikiflix:Q817159",
      "sourceSite": "WikiFlix",
      "title": "All the King's Men",
      "overview": "WikiFlix (Wikidata Q817159) curated public-domain cinema release.",
      "releaseYear": 1950,
      "runtimeMinutes": 110,
      "language": "en",
      "posterUrl": "https://commons.wikimedia.org/wiki/Special:FilePath/All%20the%20King's%20Men%20(1949)%20trailer%201.jpg?width=500",
      "backdropUrl": "https://commons.wikimedia.org/wiki/Special:FilePath/All%20the%20King's%20Men%20(1949)%20trailer%201.jpg?width=500",
      "rating": 7.5,
      "genres": [
        "Drama"
      ],
      "streamUrl": "https://dn721804.ca.archive.org/0/items/all-the-kings-men-1949-directed-by-robert-rossen-starting-broderick-crawford-joh/All%20the%20King's%20Men%20(1949)%20Directed%20by%20Robert%20Rossen%20Starting%20Broderick%20Crawford%2C%20John%20Ireland%2C%20Mercedes%20McCambridge%2C%20Joanne%20Dru.mp4",
      "format": "mp4",
      "qualityLabel": "720p",
      "fileSizeBytes": 952377949,
      "durationSeconds": 6586,
      "subtitleUrl": null,
      "attributionText": "WikiFlix / Internet Archive (Public Domain)"
    },
    {
      "externalRef": "gh-pd:PlannedObsolescenceDocumentary",
      "sourceSite": "GitHub Public Domain Index",
      "title": "The Light Bulb Conspiracy",
      "overview": "Curated public-domain feature from Public Domain Free IMDb & Internet Archive.",
      "releaseYear": 2010,
      "runtimeMinutes": 53,
      "language": "en",
      "posterUrl": "https://archive.org/services/img/PlannedObsolescenceDocumentary",
      "backdropUrl": "https://archive.org/services/img/PlannedObsolescenceDocumentary",
      "rating": 7.5,
      "genres": [
        "Drama"
      ],
      "streamUrl": "https://dn600203.us.archive.org/0/items/PlannedObsolescenceDocumentary/PlannedO.mp4",
      "format": "mp4",
      "qualityLabel": "720p",
      "fileSizeBytes": 328921552,
      "durationSeconds": 3169,
      "subtitleUrl": null,
      "attributionText": "Public Domain Free IMDb / Internet Archive"
    },
    {
      "externalRef": "gh-pd:BigBuckBunny1280x720Stereo",
      "sourceSite": "GitHub Public Domain Index",
      "title": "Big Buck Bunny",
      "overview": "Curated public-domain feature from Public Domain Free IMDb & Internet Archive.",
      "releaseYear": 2008,
      "runtimeMinutes": 10,
      "language": "en",
      "posterUrl": "https://archive.org/services/img/BigBuckBunny1280x720Stereo",
      "backdropUrl": "https://archive.org/services/img/BigBuckBunny1280x720Stereo",
      "rating": 7.5,
      "genres": [
        "Animation"
      ],
      "streamUrl": "https://dn710707.ca.archive.org/0/items/BigBuckBunny1280x720Stereo/big_buck_bunny_720_stereo.mp4",
      "format": "mp4",
      "qualityLabel": "720p",
      "fileSizeBytes": 61825618,
      "durationSeconds": 596,
      "subtitleUrl": null,
      "attributionText": "Public Domain Free IMDb / Internet Archive"
    },
    {
      "externalRef": "gh-pd:BloodSpell_Commentaries",
      "sourceSite": "GitHub Public Domain Index",
      "title": "BloodSpell",
      "overview": "Curated public-domain feature from Public Domain Free IMDb & Internet Archive.",
      "releaseYear": 2007,
      "runtimeMinutes": 85,
      "language": "en",
      "posterUrl": "https://archive.org/services/img/BloodSpell_Commentaries",
      "backdropUrl": "https://archive.org/services/img/BloodSpell_Commentaries",
      "rating": 7.5,
      "genres": [
        "Drama"
      ],
      "streamUrl": "https://dn801202.us.archive.org/0/items/BloodSpell_Commentaries/BloodSpell_Feature_XVid_Commentaries.mp4",
      "format": "mp4",
      "qualityLabel": "720p",
      "fileSizeBytes": 529006014,
      "durationSeconds": 5084,
      "subtitleUrl": null,
      "attributionText": "Public Domain Free IMDb / Internet Archive"
    },
    {
      "externalRef": "nasa:jsc2024m000163_Soyuz_MS-25_Landing_Highlights",
      "sourceSite": "NASA Archive",
      "title": "U.S. Astronaut, Crewmates Return to Earth from the International Space Station",
      "overview": "NASA astronaut Tracy C. Dyson and Roscosmos cosmonauts Oleg Kononenko and Nikolai Chub returned to Earth aboard the Soyuz MS-25 spacecraft on Sept. 23 completing long-duration missions on the International Space Station. Following hatch closure, the spacecraft undocked from the station\u2019s Prichal module, returning to Earth a few hours later for a parachute-assisted landing on the steppe of Kazakhstan. During her mission, Dyson spent 184 days in space living and working aboard the microgravity laboratory to advance scientific knowledge and demonstrate new technologies for future human and roboti",
      "releaseYear": 2024,
      "runtimeMinutes": 12,
      "language": "en",
      "posterUrl": "https://images-assets.nasa.gov/video/jsc2024m000163_Soyuz_MS-25_Landing_Highlights/jsc2024m000163_Soyuz_MS-25_Landing_Highlights~large.jpg",
      "backdropUrl": "https://images-assets.nasa.gov/video/jsc2024m000163_Soyuz_MS-25_Landing_Highlights/jsc2024m000163_Soyuz_MS-25_Landing_Highlights~large.jpg",
      "rating": 8,
      "genres": [
        "Documentary",
        "Sci-Fi"
      ],
      "streamUrl": "https://images-assets.nasa.gov/video/jsc2024m000163_Soyuz_MS-25_Landing_Highlights/jsc2024m000163_Soyuz_MS-25_Landing_Highlights~medium.mp4",
      "format": "mp4",
      "qualityLabel": "720p",
      "fileSizeBytes": 366962115,
      "durationSeconds": 720,
      "subtitleUrl": null,
      "attributionText": "NASA Image & Video Library (Public Domain)"
    },
    {
      "externalRef": "nasa:GSFC_20170802_m12602_Dellingr_deploymentphotoseq",
      "sourceSite": "NASA Archive",
      "title": "NASA Set To Launch Shoebox-sized Satellite Studying Earth's Upper Atmosphere: B-Roll 1",
      "overview": "On Nov. 20, 2017, the Dellingr CubeSat was deployed from the International Space Station and released into a low-Earth orbit to monitor the Sun's impact on Earth's upper atmosphere.",
      "releaseYear": 2017,
      "runtimeMinutes": 12,
      "language": "en",
      "posterUrl": "https://images-assets.nasa.gov/video/GSFC_20170802_m12602_Dellingr_deploymentphotoseq/GSFC_20170802_m12602_Dellingr_deploymentphotoseq~large.jpg",
      "backdropUrl": "https://images-assets.nasa.gov/video/GSFC_20170802_m12602_Dellingr_deploymentphotoseq/GSFC_20170802_m12602_Dellingr_deploymentphotoseq~large.jpg",
      "rating": 8,
      "genres": [
        "Documentary",
        "Sci-Fi"
      ],
      "streamUrl": "https://images-assets.nasa.gov/video/GSFC_20170802_m12602_Dellingr_deploymentphotoseq/GSFC_20170802_m12602_Dellingr_deploymentphotoseq~medium.mp4",
      "format": "mp4",
      "qualityLabel": "720p",
      "fileSizeBytes": 3008489,
      "durationSeconds": 720,
      "subtitleUrl": null,
      "attributionText": "NASA Image & Video Library (Public Domain)"
    },
    {
      "externalRef": "nasa:GSFC_20170802_m12602_Dellingr_deployment",
      "sourceSite": "NASA Archive",
      "title": "NASA Set To Launch Shoebox-sized Satellite Studying Earth's Upper Atmosphere: B-Roll 2",
      "overview": "On Nov. 20, 2017, the Dellingr CubeSat was deployed from the International Space Station and released into a low-Earth orbit to monitor the Sun's impact on Earth's upper atmosphere.",
      "releaseYear": 2017,
      "runtimeMinutes": 12,
      "language": "en",
      "posterUrl": "https://images-assets.nasa.gov/video/GSFC_20170802_m12602_Dellingr_deployment/GSFC_20170802_m12602_Dellingr_deployment~large.jpg",
      "backdropUrl": "https://images-assets.nasa.gov/video/GSFC_20170802_m12602_Dellingr_deployment/GSFC_20170802_m12602_Dellingr_deployment~large.jpg",
      "rating": 8,
      "genres": [
        "Documentary",
        "Sci-Fi"
      ],
      "streamUrl": "https://images-assets.nasa.gov/video/GSFC_20170802_m12602_Dellingr_deployment/GSFC_20170802_m12602_Dellingr_deployment~medium.mp4",
      "format": "mp4",
      "qualityLabel": "720p",
      "fileSizeBytes": 3987202,
      "durationSeconds": 720,
      "subtitleUrl": null,
      "attributionText": "NASA Image & Video Library (Public Domain)"
    },
    {
      "externalRef": "peertube:makertube.net:4489a0c4-84b5-48b1-bead-7f98aff29e38",
      "sourceSite": "PeerTube Cinema",
      "title": "Short film - The Spark (trailer)",
      "overview": "https://wolfstudio.io/films/the_spark/",
      "releaseYear": 2024,
      "runtimeMinutes": 1,
      "language": "en",
      "posterUrl": "https://sepiasearch.org/images-proxy/BJLduDGn-K88wv4g71xYRQ/aHR0cHM6Ly9tYWtlcnR1YmUubmV0L2xhenktc3RhdGljL3RodW1ibmFpbHMvYzAzMWEwNWYtZmU1ZS00M2U4LTgwZWItN2IxZTYxNjUwODU3LmpwZw",
      "backdropUrl": "https://sepiasearch.org/images-proxy/BJLduDGn-K88wv4g71xYRQ/aHR0cHM6Ly9tYWtlcnR1YmUubmV0L2xhenktc3RhdGljL3RodW1ibmFpbHMvYzAzMWEwNWYtZmU1ZS00M2U4LTgwZWItN2IxZTYxNjUwODU3LmpwZw",
      "rating": 7.5,
      "genres": [
        "Animation"
      ],
      "streamUrl": "https://media.makertube.net/streaming-playlists/hls/4489a0c4-84b5-48b1-bead-7f98aff29e38/81411bea-0903-473f-a113-3ae74dd2f59a-960-fragmented.mp4",
      "format": "mp4",
      "qualityLabel": "720p",
      "fileSizeBytes": 5046867,
      "durationSeconds": 25,
      "subtitleUrl": null,
      "attributionText": "PeerTube (makertube.net) Open Stream"
    },
    {
      "externalRef": "ia-movie:CHILD",
      "sourceSite": "Internet Archive",
      "title": "The Child Molester (1964)",
      "overview": "Produced by the Highway Safety Foundation in 1964, this shocking film deals with a subject quite taboo for its time. The short serves as a dramatized warning, ending with graphic case studies. Unlike the driver's education films produced by the same company, this film was apparently issued for only a short time before being withdrawn. **CONTENT ADVISORY: Crime scene footage at end will upset some people**",
      "releaseYear": null,
      "runtimeMinutes": 20,
      "language": "en",
      "posterUrl": "https://archive.org/services/img/CHILD",
      "backdropUrl": "https://archive.org/services/img/CHILD",
      "rating": 7.5,
      "genres": [
        "Drama"
      ],
      "streamUrl": "https://dn711309.ca.archive.org/0/items/CHILD/CHILD.mp4",
      "format": "mp4",
      "qualityLabel": "720p",
      "fileSizeBytes": 181536164,
      "durationSeconds": 1209,
      "subtitleUrl": null,
      "attributionText": "Internet Archive (Public Domain / Open License)"
    },
    {
      "externalRef": "ia-movie:popeye_i_dont_scare",
      "sourceSite": "Internet Archive",
      "title": "Popeye: I Don't Scare",
      "overview": "Bluto bullies Popeye and attempts to sabotage Popeye's date with Olive. Animation by Tom Johnson and Frank Endres. Music by Winston Sharples. Produced in 1956.",
      "releaseYear": 1956,
      "runtimeMinutes": 6,
      "language": "en",
      "posterUrl": "https://archive.org/services/img/popeye_i_dont_scare",
      "backdropUrl": "https://archive.org/services/img/popeye_i_dont_scare",
      "rating": 7.5,
      "genres": [
        "Animation"
      ],
      "streamUrl": "https://dn600300.us.archive.org/0/items/popeye_i_dont_scare/popeye_i_dont_scare_512kb.mp4",
      "format": "mp4",
      "qualityLabel": "720p",
      "fileSizeBytes": 26668022,
      "durationSeconds": 367,
      "subtitleUrl": null,
      "attributionText": "Internet Archive (Public Domain / Open License)"
    },
    {
      "externalRef": "ia-movie:3stooges",
      "sourceSite": "Internet Archive",
      "title": "Three Stooges Episodes",
      "overview": "4 Episodes Of The 3 Stooges. Downloads include: Disorder In The Court Brideless Groom Sing A Song Of Six Pants Malice In The Palace",
      "releaseYear": null,
      "runtimeMinutes": 17,
      "language": "en",
      "posterUrl": "https://archive.org/services/img/3stooges",
      "backdropUrl": "https://archive.org/services/img/3stooges",
      "rating": 7.5,
      "genres": [
        "Drama"
      ],
      "streamUrl": "https://dn721809.ca.archive.org/0/items/3stooges/3stooges_NewApants2.mp4",
      "format": "mp4",
      "qualityLabel": "720p",
      "fileSizeBytes": 105468993,
      "durationSeconds": 1014,
      "subtitleUrl": null,
      "attributionText": "Internet Archive (Public Domain / Open License)"
    },
    {
      "externalRef": "ia-movie:RecurringDinosaurInfestationFilms",
      "sourceSite": "Internet Archive",
      "title": "Recurring Dinosaur Infestation Films",
      "overview": "A collection of large dinosaur films.",
      "releaseYear": null,
      "runtimeMinutes": 80,
      "language": "en",
      "posterUrl": "https://archive.org/services/img/RecurringDinosaurInfestationFilms",
      "backdropUrl": "https://archive.org/services/img/RecurringDinosaurInfestationFilms",
      "rating": 7.5,
      "genres": [
        "Drama"
      ],
      "streamUrl": "https://dn720704.ca.archive.org/0/items/RecurringDinosaurInfestationFilms/1.Godzilla-KingOfTheMonsters1956.mp4",
      "format": "mp4",
      "qualityLabel": "720p",
      "fileSizeBytes": 501650294,
      "durationSeconds": 4827,
      "subtitleUrl": null,
      "attributionText": "Internet Archive (Public Domain / Open License)"
    },
    {
      "externalRef": "ia-movie:spree_lunch",
      "sourceSite": "Internet Archive",
      "title": "Spree Lunch",
      "overview": "You can find more information regarding this film on its IMDb page .",
      "releaseYear": 1957,
      "runtimeMinutes": 6,
      "language": "en",
      "posterUrl": "https://archive.org/services/img/spree_lunch",
      "backdropUrl": "https://archive.org/services/img/spree_lunch",
      "rating": 7.5,
      "genres": [
        "Drama"
      ],
      "streamUrl": "https://dn800207.us.archive.org/0/items/spree_lunch/spree_lunch_512kb.mp4",
      "format": "mp4",
      "qualityLabel": "720p",
      "fileSizeBytes": 26496532,
      "durationSeconds": 363,
      "subtitleUrl": null,
      "attributionText": "Internet Archive (Public Domain / Open License)"
    },
    {
      "externalRef": "ia-movie:TheNakedWitch",
      "sourceSite": "Internet Archive",
      "title": "The Naked Witch",
      "overview": `One of Larry Buchanan's first films, so don't expect the polish and complex character interactions of his later work, like "Mars Needs Women" or "Zontar, the Thing from Venus."`,
      "releaseYear": null,
      "runtimeMinutes": 59,
      "language": "en",
      "posterUrl": "https://archive.org/services/img/TheNakedWitch",
      "backdropUrl": "https://archive.org/services/img/TheNakedWitch",
      "rating": 7.5,
      "genres": [
        "Sci-Fi"
      ],
      "streamUrl": "https://dn721906.ca.archive.org/0/items/TheNakedWitch/TheNakedWitch1964FullMovieFilmHorror.mp4",
      "format": "mp4",
      "qualityLabel": "720p",
      "fileSizeBytes": 190418272,
      "durationSeconds": 3547,
      "subtitleUrl": null,
      "attributionText": "Internet Archive (Public Domain / Open License)"
    },
    {
      "externalRef": "wikiflix:Q244971",
      "sourceSite": "WikiFlix",
      "title": "A Trip to the Moon",
      "overview": "WikiFlix (Wikidata Q244971) curated public-domain cinema release.",
      "releaseYear": 1902,
      "runtimeMinutes": 12,
      "language": "en",
      "posterUrl": "https://commons.wikimedia.org/wiki/Special:FilePath/Le%20Voyage%20dans%20la%20lune.jpg?width=500",
      "backdropUrl": "https://commons.wikimedia.org/wiki/Special:FilePath/Le%20Voyage%20dans%20la%20lune.jpg?width=500",
      "rating": 7.5,
      "genres": [
        "Sci-Fi"
      ],
      "streamUrl": "https://dn600305.us.archive.org/0/items/Levoyagedanslalune/Le_voyage_dans_la_lune_A_trip_to_the_moon__Georges_Mlis_1902_512kb.mp4",
      "format": "mp4",
      "qualityLabel": "720p",
      "fileSizeBytes": 51881973,
      "durationSeconds": 709,
      "subtitleUrl": null,
      "attributionText": "WikiFlix / Internet Archive (Public Domain)"
    },
    {
      "externalRef": "wikiflix:Q1753096",
      "sourceSite": "WikiFlix",
      "title": "Plane Crazy",
      "overview": "WikiFlix (Wikidata Q1753096) curated public-domain cinema release.",
      "releaseYear": 1929,
      "runtimeMinutes": 6,
      "language": "en",
      "posterUrl": "https://commons.wikimedia.org/wiki/Special:FilePath/1%20-%20Plane%20Crazy.jpg?width=500",
      "backdropUrl": "https://commons.wikimedia.org/wiki/Special:FilePath/1%20-%20Plane%20Crazy.jpg?width=500",
      "rating": 7.5,
      "genres": [
        "Comedy"
      ],
      "streamUrl": "https://dn711100.ca.archive.org/0/items/PlaneCrazy_201511/Plane%20Crazy.mp4",
      "format": "mp4",
      "qualityLabel": "720p",
      "fileSizeBytes": 28324924,
      "durationSeconds": 360,
      "subtitleUrl": null,
      "attributionText": "WikiFlix / Internet Archive (Public Domain)"
    },
    {
      "externalRef": "wikiflix:Q1151392",
      "sourceSite": "WikiFlix",
      "title": "Kid Auto Races at Venice",
      "overview": "WikiFlix (Wikidata Q1151392) curated public-domain cinema release.",
      "releaseYear": 1914,
      "runtimeMinutes": 6,
      "language": "en",
      "posterUrl": "https://commons.wikimedia.org/wiki/Special:FilePath/CC%20Kid%20Auto%20Races%20at%20Venice%201914%20(poster).jpg?width=500",
      "backdropUrl": "https://commons.wikimedia.org/wiki/Special:FilePath/CC%20Kid%20Auto%20Races%20at%20Venice%201914%20(poster).jpg?width=500",
      "rating": 7.5,
      "genres": [
        "Comedy"
      ],
      "streamUrl": "https://dn800307.us.archive.org/0/items/TheKidAutoRaceinVenice/The_Kid_Auto_Race_In_Venice_512kb.mp4",
      "format": "mp4",
      "qualityLabel": "720p",
      "fileSizeBytes": 27802574,
      "durationSeconds": 382,
      "subtitleUrl": null,
      "attributionText": "WikiFlix / Internet Archive (Public Domain)"
    },
    {
      "externalRef": "wikiflix:Q1569918",
      "sourceSite": "WikiFlix",
      "title": "Sherlock, Jr.",
      "overview": "WikiFlix (Wikidata Q1569918) curated public-domain cinema release.",
      "releaseYear": 1924,
      "runtimeMinutes": 45,
      "language": "en",
      "posterUrl": "https://commons.wikimedia.org/wiki/Special:FilePath/Sherlock%20jr%20poster.jpg?width=500",
      "backdropUrl": "https://commons.wikimedia.org/wiki/Special:FilePath/Sherlock%20jr%20poster.jpg?width=500",
      "rating": 7.5,
      "genres": [
        "Comedy"
      ],
      "streamUrl": "https://dn711102.ca.archive.org/0/items/sherlockjr1924_201909/Sherlock%20Jr.%20-%20Buster%20Keaton%20(1924)%20HD%20%5B720p%5D.mp4",
      "format": "mp4",
      "qualityLabel": "720p",
      "fileSizeBytes": 354283591,
      "durationSeconds": 2674,
      "subtitleUrl": null,
      "attributionText": "WikiFlix / Internet Archive (Public Domain)"
    },
    {
      "externalRef": "wikiflix:Q1192082",
      "sourceSite": "WikiFlix",
      "title": "The Adventurer",
      "overview": "WikiFlix (Wikidata Q1192082) curated public-domain cinema release.",
      "releaseYear": 1917,
      "runtimeMinutes": 19,
      "language": "en",
      "posterUrl": "https://commons.wikimedia.org/wiki/Special:FilePath/Edna%20Purviance%20and%20Charlie%20Chaplin%20in%20The%20Adventurer%20(1).jpg?width=500",
      "backdropUrl": "https://commons.wikimedia.org/wiki/Special:FilePath/Edna%20Purviance%20and%20Charlie%20Chaplin%20in%20The%20Adventurer%20(1).jpg?width=500",
      "rating": 7.5,
      "genres": [
        "Comedy"
      ],
      "streamUrl": "https://dn800301.us.archive.org/0/items/CC_1917_10_22_TheAdventurer/CC_1917_10_22_TheAdventurer_512kb.mp4",
      "format": "mp4",
      "qualityLabel": "720p",
      "fileSizeBytes": 82589530,
      "durationSeconds": 1139,
      "subtitleUrl": null,
      "attributionText": "WikiFlix / Internet Archive (Public Domain)"
    },
    {
      "externalRef": "gh-pd:Good_Copy_Bad_Copy-film",
      "sourceSite": "GitHub Public Domain Index",
      "title": "Good Copy Bad Copy",
      "overview": "Curated public-domain feature from Public Domain Free IMDb & Internet Archive.",
      "releaseYear": 2007,
      "runtimeMinutes": 59,
      "language": "en",
      "posterUrl": "https://archive.org/services/img/Good_Copy_Bad_Copy-film",
      "backdropUrl": "https://archive.org/services/img/Good_Copy_Bad_Copy-film",
      "rating": 7.5,
      "genres": [
        "Drama"
      ],
      "streamUrl": "https://dn800300.us.archive.org/0/items/Good_Copy_Bad_Copy-film/GCBC_SCR.XviD_512kb.mp4",
      "format": "mp4",
      "qualityLabel": "720p",
      "fileSizeBytes": 255901496,
      "durationSeconds": 3527,
      "subtitleUrl": null,
      "attributionText": "Public Domain Free IMDb / Internet Archive"
    },
    {
      "externalRef": "gh-pd:WholesaleSoulsInc",
      "sourceSite": "GitHub Public Domain Index",
      "title": "Wholesale Souls Inc.",
      "overview": "Curated public-domain feature from Public Domain Free IMDb & Internet Archive.",
      "releaseYear": 2006,
      "runtimeMinutes": 76,
      "language": "en",
      "posterUrl": "https://archive.org/services/img/WholesaleSoulsInc",
      "backdropUrl": "https://archive.org/services/img/WholesaleSoulsInc",
      "rating": 7.5,
      "genres": [
        "Drama"
      ],
      "streamUrl": "https://dn711109.ca.archive.org/0/items/WholesaleSoulsInc/wholesale-souls-inc.mp4",
      "format": "mp4",
      "qualityLabel": "720p",
      "fileSizeBytes": 472755256,
      "durationSeconds": 4584,
      "subtitleUrl": null,
      "attributionText": "Public Domain Free IMDb / Internet Archive"
    },
    {
      "externalRef": "nasa:Webb_Move_from_Houston_to_LA",
      "sourceSite": "NASA Archive",
      "title": "NASA\u2019s James Webb Space Telescope Arrives Safely at Northrop Grumman Aerospace Systems in California",
      "overview": "After completing its cryogenic testing in NASA Johnson Space Center\u2019s Chamber A, the optical and science segment of the James Webb Space Telescope is packed and transported to the Northrop Grumman facility in Los Angeles. There, it will be combined with its sunshield and spacecraft bus, tested and then packed for the journey to the European Space Agency\u2019s launch facility in French Guiana.",
      "releaseYear": 2019,
      "runtimeMinutes": 12,
      "language": "en",
      "posterUrl": "https://images-assets.nasa.gov/video/Webb_Move_from_Houston_to_LA/Webb_Move_from_Houston_to_LA~large.jpg",
      "backdropUrl": "https://images-assets.nasa.gov/video/Webb_Move_from_Houston_to_LA/Webb_Move_from_Houston_to_LA~large.jpg",
      "rating": 8,
      "genres": [
        "Documentary",
        "Sci-Fi"
      ],
      "streamUrl": "https://images-assets.nasa.gov/video/Webb_Move_from_Houston_to_LA/Webb_Move_from_Houston_to_LA~medium.mp4",
      "format": "mp4",
      "qualityLabel": "720p",
      "fileSizeBytes": 35947843,
      "durationSeconds": 720,
      "subtitleUrl": null,
      "attributionText": "NASA Image & Video Library (Public Domain)"
    },
    {
      "externalRef": "nasa:Webb_Mirror_Phasing_ChamberA_Social_media-h264",
      "sourceSite": "NASA Archive",
      "title": "Alignment of the Primary Mirror Segments of The James Webb Space Telescope",
      "overview": "Engineers at NASA\u2019s Johnson Space Center in Houston used light waves to align the James Webb Space Telescope\u2019s mirror segments to each other, so they act like a single, monolithic mirror in the cryogenic cold of the center\u2019s iconic Chamber A. Part of the Webb telescope\u2019s ongoing cryogenic testing in Chamber A at Johnson includes aligning, or \u201Cphasing,\u201D the telescope\u2019s 18 hexagonally shaped primary mirror segments so they function as a single 6.5-meter mirror. All of these segments must have the correct position and correct curvature; otherwise, the telescope will not be able to accurately focu",
      "releaseYear": 2019,
      "runtimeMinutes": 12,
      "language": "en",
      "posterUrl": "https://images-assets.nasa.gov/video/Webb_Mirror_Phasing_ChamberA_Social_media-h264/Webb_Mirror_Phasing_ChamberA_Social_media-h264~large.jpg",
      "backdropUrl": "https://images-assets.nasa.gov/video/Webb_Mirror_Phasing_ChamberA_Social_media-h264/Webb_Mirror_Phasing_ChamberA_Social_media-h264~large.jpg",
      "rating": 8,
      "genres": [
        "Documentary",
        "Sci-Fi"
      ],
      "streamUrl": "https://images-assets.nasa.gov/video/Webb_Mirror_Phasing_ChamberA_Social_media-h264/Webb_Mirror_Phasing_ChamberA_Social_media-h264~medium.mp4",
      "format": "mp4",
      "qualityLabel": "720p",
      "fileSizeBytes": 43209547,
      "durationSeconds": 720,
      "subtitleUrl": null,
      "attributionText": "NASA Image & Video Library (Public Domain)"
    },
    {
      "externalRef": "peertube:pablo.tube:19b4f23d-3553-43bc-b9b8-10adf60ff739",
      "sourceSite": "PeerTube Cinema",
      "title": "The Masters of Time",
      "overview": "*The Masters of Time* is a 1982 French animated science fiction film directed by Ren\xE9 Laloux, based on a novel by Stefan Wul and designed with the unmistakable visual imagination of Jean Giraud, better known as Moebius. The story follows a young b...",
      "releaseYear": 2026,
      "runtimeMinutes": 79,
      "language": "en",
      "posterUrl": "https://sepiasearch.org/images-proxy/xHl802YyZtwTbgAJvYD4GA/aHR0cHM6Ly9wYWJsby50dWJlL2xhenktc3RhdGljL3RodW1ibmFpbHMvNDY1ZjU5OTctMTI1YS00NDBmLWExNTYtNzZkMDM2NjM5ZWQyLmpwZw",
      "backdropUrl": "https://sepiasearch.org/images-proxy/xHl802YyZtwTbgAJvYD4GA/aHR0cHM6Ly9wYWJsby50dWJlL2xhenktc3RhdGljL3RodW1ibmFpbHMvNDY1ZjU5OTctMTI1YS00NDBmLWExNTYtNzZkMDM2NjM5ZWQyLmpwZw",
      "rating": 7.5,
      "genres": [
        "Sci-Fi",
        "Animation",
        "Documentary"
      ],
      "streamUrl": "https://eu2.contabostorage.com/2939120924a74551b51454262f68aedf:pablotube/web-videos/a1c95019-47c1-4a15-bda5-49ed3d989161-0.mp4",
      "format": "mp4",
      "qualityLabel": "720p",
      "fileSizeBytes": 59595753,
      "durationSeconds": 4755,
      "subtitleUrl": null,
      "attributionText": "PeerTube (pablo.tube) Open Stream"
    },
    {
      "externalRef": "ia-movie:ThePhantomoftheOpera",
      "sourceSite": "Internet Archive",
      "title": "The Phantom of the Opera",
      "overview": "At the Opera of Paris, a mysterious phantom threatens a famous lyric singer, Carlotta and thus forces her to give up her role (Marguerite in Faust) for unknown Christine Daae. Christine meets this phantom (a masked man) in the catacombs, where he lives.",
      "releaseYear": 1925,
      "runtimeMinutes": 106,
      "language": "en",
      "posterUrl": "https://archive.org/services/img/ThePhantomoftheOpera",
      "backdropUrl": "https://archive.org/services/img/ThePhantomoftheOpera",
      "rating": 7.5,
      "genres": [
        "Drama"
      ],
      "streamUrl": "https://dn600306.us.archive.org/0/items/ThePhantomoftheOpera/Phantom_of_the_Opera_512kb.mp4",
      "format": "mp4",
      "qualityLabel": "720p",
      "fileSizeBytes": 463554725,
      "durationSeconds": 6389,
      "subtitleUrl": null,
      "attributionText": "Internet Archive (Public Domain / Open License)"
    },
    {
      "externalRef": "ia-movie:gullivers_travels1939",
      "sourceSite": "Internet Archive",
      "title": "Gulliver's Travels",
      "overview": "You can find more information regarding this film on its IMDb page .",
      "releaseYear": 1939,
      "runtimeMinutes": 73,
      "language": "en",
      "posterUrl": "https://archive.org/services/img/gullivers_travels1939",
      "backdropUrl": "https://archive.org/services/img/gullivers_travels1939",
      "rating": 7.5,
      "genres": [
        "Drama"
      ],
      "streamUrl": "https://dn711000.ca.archive.org/0/items/gullivers_travels1939/gullivers_travels1939.mp4",
      "format": "mp4",
      "qualityLabel": "720p",
      "fileSizeBytes": 454183111,
      "durationSeconds": 4360,
      "subtitleUrl": null,
      "attributionText": "Internet Archive (Public Domain / Open License)"
    },
    {
      "externalRef": "ia-movie:Popeye_Cooking_With_Gags_1954",
      "sourceSite": "Internet Archive",
      "title": "Popeye: Cooking With Gags",
      "overview": "From The Public Domain Movie Database: Bluto plays all sorts of gags on Popeye and Olive on April Fool's Day.",
      "releaseYear": 1954,
      "runtimeMinutes": 7,
      "language": "en",
      "posterUrl": "https://archive.org/services/img/Popeye_Cooking_With_Gags_1954",
      "backdropUrl": "https://archive.org/services/img/Popeye_Cooking_With_Gags_1954",
      "rating": 7.5,
      "genres": [
        "Animation"
      ],
      "streamUrl": "https://dn600308.us.archive.org/0/items/Popeye_Cooking_With_Gags_1954/Popeye_Cookin_with_Gags_512kb.mp4",
      "format": "mp4",
      "qualityLabel": "720p",
      "fileSizeBytes": 28652893,
      "durationSeconds": 394,
      "subtitleUrl": null,
      "attributionText": "Internet Archive (Public Domain / Open License)"
    },
    {
      "externalRef": "ia-movie:20000LeaguesUndertheSea",
      "sourceSite": "Internet Archive",
      "title": "20,000 Leagues Under the Sea",
      "overview": "The Universal Film Manufacturing Company was not known in the silent era as premier producer of motion pictures. Yet, in 1916 they produced a film that could not be made effectively without expensive special effects and special photography. The novel had previously been made as short films in 1907 by Georges M\xC3\xC2\xA9li\xC3\xC2\xA8s and in 1913 by French company \xC3\xC2clair.) Marshalling the expertise underwater experts Ernest and George Williamson, Universal financed the extensive production which would require location photography, large sets, exotic costumes, sailing ships, and a full-size navigable mock-up ",
      "releaseYear": 1916,
      "runtimeMinutes": 99,
      "language": "en",
      "posterUrl": "https://archive.org/services/img/20000LeaguesUndertheSea",
      "backdropUrl": "https://archive.org/services/img/20000LeaguesUndertheSea",
      "rating": 7.5,
      "genres": [
        "Sci-Fi"
      ],
      "streamUrl": "https://dn600309.us.archive.org/0/items/20000LeaguesUndertheSea/20000_Leagues_Under_the_Sea_512kb.mp4",
      "format": "mp4",
      "qualityLabel": "720p",
      "fileSizeBytes": 429700405,
      "durationSeconds": 5922,
      "subtitleUrl": null,
      "attributionText": "Internet Archive (Public Domain / Open License)"
    },
    {
      "externalRef": "ia-movie:House_On_Haunted_Hill.avi",
      "sourceSite": "Internet Archive",
      "title": "The House On Haunted Hill",
      "overview": 'Vincent Price gives a stellar performance as the suavely malevolent host of a "haunted house party" who offers his guests $10,000 if they can survive a night in the murderous mansion. Watch for the great Elisha Cook Jr,(he played Wilmer in the "Maltese Falcon") as the groveling homeowner. The eerie looking home used for the exterior shots is the Ennis Brown house in Los Angeles, designed by Frank Lloyd Wright and built in 1924. It was later used in the films "Blade Runner", "Black Rain", and "Rocketeer".',
      "releaseYear": 1959,
      "runtimeMinutes": 75,
      "language": "English",
      "posterUrl": "https://archive.org/services/img/House_On_Haunted_Hill.avi",
      "backdropUrl": "https://archive.org/services/img/House_On_Haunted_Hill.avi",
      "rating": 7.5,
      "genres": [
        "Thriller"
      ],
      "streamUrl": "https://dn711303.ca.archive.org/0/items/House_On_Haunted_Hill.avi/The_House_on_Haunted_Hill.mp4",
      "format": "mp4",
      "qualityLabel": "720p",
      "fileSizeBytes": 466229030,
      "durationSeconds": 4483,
      "subtitleUrl": null,
      "attributionText": "Internet Archive (Public Domain / Open License)"
    },
    {
      "externalRef": "ia-movie:BettyBoopCartoons",
      "sourceSite": "Internet Archive",
      "title": "Betty Boop Cartoons",
      "overview": "This collection include 5 previously posted Betty Boop cartoons converted from DivX to QuickTime: Betty Boop: A Song a Day (1936), Betty Boop: Is My Pam Read (1932), Betty Boop: More Pep (1936), Betty Boop's Ker-Choo (1932), Betty Boop: The Candid Candidate (1937).",
      "releaseYear": null,
      "runtimeMinutes": 7,
      "language": "en",
      "posterUrl": "https://archive.org/services/img/BettyBoopCartoons",
      "backdropUrl": "https://archive.org/services/img/BettyBoopCartoons",
      "rating": 7.5,
      "genres": [
        "Animation"
      ],
      "streamUrl": "https://dn600203.us.archive.org/0/items/BettyBoopCartoons/Betty_Boop_A_Song_a_Day_1936_512kb.mp4",
      "format": "mp4",
      "qualityLabel": "720p",
      "fileSizeBytes": 29451707,
      "durationSeconds": 417,
      "subtitleUrl": null,
      "attributionText": "Internet Archive (Public Domain / Open License)"
    },
    {
      "externalRef": "ia-movie:InvasionOfTheBeeGirls",
      "sourceSite": "Internet Archive",
      "title": "Invasion of the Bee girls",
      "overview": "This one's about strange women who love their men to death, literally! Maybe the fact that there's a research facility doing top secret experiments might have something to do with the suspicious deaths.",
      "releaseYear": null,
      "runtimeMinutes": 86,
      "language": "en",
      "posterUrl": "https://archive.org/services/img/InvasionOfTheBeeGirls",
      "backdropUrl": "https://archive.org/services/img/InvasionOfTheBeeGirls",
      "rating": 7.5,
      "genres": [
        "Drama"
      ],
      "streamUrl": "https://dn711107.ca.archive.org/0/items/InvasionOfTheBeeGirls/InvasionOfTheBeeGirls.mp4",
      "format": "mp4",
      "qualityLabel": "720p",
      "fileSizeBytes": 540742395,
      "durationSeconds": 5188,
      "subtitleUrl": null,
      "attributionText": "Internet Archive (Public Domain / Open License)"
    },
    {
      "externalRef": "ia-movie:lost_world",
      "sourceSite": "Internet Archive",
      "title": "The Lost World",
      "overview": "The first film adaptation of Sir Arthur Conan Doyle's classic novel about a land where prehistoric creatures still roam.You can find more information regarding this film on its IMDb page .",
      "releaseYear": 1925,
      "runtimeMinutes": 68,
      "language": "en",
      "posterUrl": "https://archive.org/services/img/lost_world",
      "backdropUrl": "https://archive.org/services/img/lost_world",
      "rating": 7.5,
      "genres": [
        "Drama"
      ],
      "streamUrl": "https://dn720203.ca.archive.org/0/items/lost_world/lost_world.mp4",
      "format": "mp4",
      "qualityLabel": "720p",
      "fileSizeBytes": 424986300,
      "durationSeconds": 4085,
      "subtitleUrl": null,
      "attributionText": "Internet Archive (Public Domain / Open License)"
    },
    {
      "externalRef": "wikiflix:Q918401",
      "sourceSite": "WikiFlix",
      "title": "Nanook of the North",
      "overview": "WikiFlix (Wikidata Q918401) curated public-domain cinema release.",
      "releaseYear": 1922,
      "runtimeMinutes": 78,
      "language": "en",
      "posterUrl": "https://commons.wikimedia.org/wiki/Special:FilePath/Nanook%20Harpooner%201920.jpg?width=500",
      "backdropUrl": "https://commons.wikimedia.org/wiki/Special:FilePath/Nanook%20Harpooner%201920.jpg?width=500",
      "rating": 7.5,
      "genres": [
        "Documentary"
      ],
      "streamUrl": "https://dn711307.ca.archive.org/0/items/nanookOfTheNorth1922/NanookOfTheNorth1922.mp4",
      "format": "mp4",
      "qualityLabel": "720p",
      "fileSizeBytes": 266142041,
      "durationSeconds": 4677,
      "subtitleUrl": null,
      "attributionText": "WikiFlix / Internet Archive (Public Domain)"
    },
    {
      "externalRef": "wikiflix:Q160793",
      "sourceSite": "WikiFlix",
      "title": "Waltz with Bashir",
      "overview": "WikiFlix (Wikidata Q160793) curated public-domain cinema release.",
      "releaseYear": 2008,
      "runtimeMinutes": 2,
      "language": "en",
      "posterUrl": "https://commons.wikimedia.org/wiki/Special:FilePath/David%20Polonsky%2008.jpg?width=500",
      "backdropUrl": "https://commons.wikimedia.org/wiki/Special:FilePath/David%20Polonsky%2008.jpg?width=500",
      "rating": 7.5,
      "genres": [
        "Documentary"
      ],
      "streamUrl": "https://dn720309.ca.archive.org/0/items/waltz-with-bashir-2008/Waltz-with-Bashir_2008.mp4",
      "format": "mp4",
      "qualityLabel": "720p",
      "fileSizeBytes": 17554863,
      "durationSeconds": 116,
      "subtitleUrl": null,
      "attributionText": "WikiFlix / Internet Archive (Public Domain)"
    },
    {
      "externalRef": "wikiflix:Q470705",
      "sourceSite": "WikiFlix",
      "title": "Blacksmith Scene",
      "overview": "WikiFlix (Wikidata Q470705) curated public-domain cinema release.",
      "releaseYear": 1893,
      "runtimeMinutes": 1,
      "language": "en",
      "posterUrl": "https://commons.wikimedia.org/wiki/Special:FilePath/BlacksmithScene.jpg?width=500",
      "backdropUrl": "https://commons.wikimedia.org/wiki/Special:FilePath/BlacksmithScene.jpg?width=500",
      "rating": 7.5,
      "genres": [
        "Documentary"
      ],
      "streamUrl": "https://dn600305.us.archive.org/0/items/blacksmith1893/blacksmith1893_512kb.mp4",
      "format": "mp4",
      "qualityLabel": "720p",
      "fileSizeBytes": 3290393,
      "durationSeconds": 47,
      "subtitleUrl": null,
      "attributionText": "WikiFlix / Internet Archive (Public Domain)"
    },
    {
      "externalRef": "gh-pd:StarWreckInThePirkining",
      "sourceSite": "GitHub Public Domain Index",
      "title": "Star Wreck: In the Pirkinning",
      "overview": "Curated public-domain feature from Public Domain Free IMDb & Internet Archive.",
      "releaseYear": 2005,
      "runtimeMinutes": 104,
      "language": "en",
      "posterUrl": "https://archive.org/services/img/StarWreckInThePirkining",
      "backdropUrl": "https://archive.org/services/img/StarWreckInThePirkining",
      "rating": 7.5,
      "genres": [
        "Drama"
      ],
      "streamUrl": "https://dn721703.ca.archive.org/0/items/StarWreckInThePirkining/StarWreck.mp4",
      "format": "mp4",
      "qualityLabel": "720p",
      "fileSizeBytes": 292120942,
      "durationSeconds": 6212,
      "subtitleUrl": null,
      "attributionText": "Public Domain Free IMDb / Internet Archive"
    },
    {
      "externalRef": "gh-pd:The_Corporation_",
      "sourceSite": "GitHub Public Domain Index",
      "title": "The Corporation",
      "overview": "Curated public-domain feature from Public Domain Free IMDb & Internet Archive.",
      "releaseYear": 2004,
      "runtimeMinutes": 86,
      "language": "en",
      "posterUrl": "https://archive.org/services/img/The_Corporation_",
      "backdropUrl": "https://archive.org/services/img/The_Corporation_",
      "rating": 7.5,
      "genres": [
        "Drama"
      ],
      "streamUrl": "https://dn710705.ca.archive.org/0/items/The_Corporation_/TheCorporation-Movie-Part1.mp4",
      "format": "mp4",
      "qualityLabel": "720p",
      "fileSizeBytes": 537277472,
      "durationSeconds": 5144,
      "subtitleUrl": null,
      "attributionText": "Public Domain Free IMDb / Internet Archive"
    },
    {
      "externalRef": "nasa:JPL-20210222-M2020f-0003b-M2020_Audio_B_002",
      "sourceSite": "NASA Archive",
      "title": "NASA\u2019s Perseverance Rover Microphone Captures Sounds from Mars - B",
      "overview": "This set of sounds from the surface of Mars were recorded by the microphone on the side of NASA\u2019s Perseverance Rover on February 20, 2021. In the first set, sounds from the rover itself dominate. In the second set, the sound was filtered to make sounds from Mars more audible. You can hear a little wind in the second set. This is the first time a Mars rover has been equipped with a microphone. The images in this video were taken by Perseverance's Navigation Cameras, or Navcams, on the same day as the microphone sounds, February 20, 2021. For more information about Perseverance, visit https://ma",
      "releaseYear": 2021,
      "runtimeMinutes": 12,
      "language": "en",
      "posterUrl": "https://images-assets.nasa.gov/video/JPL-20210222-M2020f-0003b-M2020_Audio_B_002/JPL-20210222-M2020f-0003b-M2020_Audio_B_002~large.jpg",
      "backdropUrl": "https://images-assets.nasa.gov/video/JPL-20210222-M2020f-0003b-M2020_Audio_B_002/JPL-20210222-M2020f-0003b-M2020_Audio_B_002~large.jpg",
      "rating": 8,
      "genres": [
        "Documentary",
        "Sci-Fi"
      ],
      "streamUrl": "https://images-assets.nasa.gov/video/JPL-20210222-M2020f-0003b-M2020_Audio_B_002/JPL-20210222-M2020f-0003b-M2020_Audio_B_002~medium.mp4",
      "format": "mp4",
      "qualityLabel": "720p",
      "fileSizeBytes": 5319486,
      "durationSeconds": 720,
      "subtitleUrl": null,
      "attributionText": "NASA Image & Video Library (Public Domain)"
    },
    {
      "externalRef": "nasa:JPL-20200617-M2020f-0003-Countdown to Mars-1080",
      "sourceSite": "NASA Archive",
      "title": "Getting NASA\u2019s Perseverance Mars Rover to Launch During the COVID-19 Pandemic",
      "overview": "Getting a Mars rover built, tested and to the launch pad is a feat that requires the dedication of hundreds of team members. The team behind NASA\u2019s Perseverance Mars rover faced one of its biggest challenges when the coronavirus pandemic struck during a crucial time before launch. The safety of the team members became top priority yet they rose to the challenge of completing the rover on time for its launch date, either by working remotely or under new \u201Csafe at work\u201D procedures. They developed an increased appreciation for the name of the rover and in May they created the COVID-19 Perseverance",
      "releaseYear": 2020,
      "runtimeMinutes": 12,
      "language": "en",
      "posterUrl": "https://images-assets.nasa.gov/video/JPL-20200617-M2020f-0003-Countdown to Mars-1080/JPL-20200617-M2020f-0003-Countdown to Mars-1080~large.jpg",
      "backdropUrl": "https://images-assets.nasa.gov/video/JPL-20200617-M2020f-0003-Countdown to Mars-1080/JPL-20200617-M2020f-0003-Countdown to Mars-1080~large.jpg",
      "rating": 8,
      "genres": [
        "Documentary",
        "Sci-Fi"
      ],
      "streamUrl": "https://images-assets.nasa.gov/video/JPL-20200617-M2020f-0003-Countdown%20to%20Mars-1080/JPL-20200617-M2020f-0003-Countdown%20to%20Mars-1080~medium.mp4",
      "format": "mp4",
      "qualityLabel": "720p",
      "fileSizeBytes": 65632368,
      "durationSeconds": 720,
      "subtitleUrl": null,
      "attributionText": "NASA Image & Video Library (Public Domain)"
    },
    {
      "externalRef": "nasa:JPL-20210222-M2020f-0003a-M2020_Audio_A_002",
      "sourceSite": "NASA Archive",
      "title": "NASA\u2019s Perseverance Rover Microphone Captures Sounds from Mars - A",
      "overview": "This set of sounds from the surface of Mars were recorded by the microphone on the side of NASA\u2019s Perseverance Rover on February 20, 2021. In the first set, sounds from the rover itself dominate. In the second set, the sound was filtered to make sounds from Mars more audible. You can hear a little wind in the second set. This is the first time a Mars rover has been equipped with a microphone. The images in this video were taken by Perseverance's Navigation Cameras, or Navcams, on the same day as the microphone sounds, February 20, 2021. For more information about Perseverance, visit https://ma",
      "releaseYear": 2021,
      "runtimeMinutes": 12,
      "language": "en",
      "posterUrl": "https://images-assets.nasa.gov/video/JPL-20210222-M2020f-0003a-M2020_Audio_A_002/JPL-20210222-M2020f-0003a-M2020_Audio_A_002~large.jpg",
      "backdropUrl": "https://images-assets.nasa.gov/video/JPL-20210222-M2020f-0003a-M2020_Audio_A_002/JPL-20210222-M2020f-0003a-M2020_Audio_A_002~large.jpg",
      "rating": 8,
      "genres": [
        "Documentary",
        "Sci-Fi"
      ],
      "streamUrl": "https://images-assets.nasa.gov/video/JPL-20210222-M2020f-0003a-M2020_Audio_A_002/JPL-20210222-M2020f-0003a-M2020_Audio_A_002~medium.mp4",
      "format": "mp4",
      "qualityLabel": "720p",
      "fileSizeBytes": 5315499,
      "durationSeconds": 720,
      "subtitleUrl": null,
      "attributionText": "NASA Image & Video Library (Public Domain)"
    },
    {
      "externalRef": "ia-movie:ScarletStreet",
      "sourceSite": "Internet Archive",
      "title": "Scarlet Street",
      "overview": "German director Fritz Lang is best known for the highly influential films from relatively early in his career, especially Metropolis (1927) and M (1931). But he also had a brief Hollywood heyday during the mid 1940s, when he made some of his best films. Scarlet Street has been claimed by film noir. This attribution is understandable. The lighting is dark, with heavy use of shadows. The characters are all shady as well. Kitty is certainly a femme fatale, although hints are dropped that she is an inherently decent person who has become completely corrupted by Johnny. Being the most naive, Robins",
      "releaseYear": 1945,
      "runtimeMinutes": 101,
      "language": "en",
      "posterUrl": "https://archive.org/services/img/ScarletStreet",
      "backdropUrl": "https://archive.org/services/img/ScarletStreet",
      "rating": 7.5,
      "genres": [
        "Drama"
      ],
      "streamUrl": "https://dn711307.ca.archive.org/0/items/ScarletStreet/Scarlet_Street.mp4",
      "format": "mp4",
      "qualityLabel": "720p",
      "fileSizeBytes": 633398173,
      "durationSeconds": 6086,
      "subtitleUrl": null,
      "attributionText": "Internet Archive (Public Domain / Open License)"
    },
    {
      "externalRef": "ia-movie:MorePopeyeCartoons",
      "sourceSite": "Internet Archive",
      "title": "More Popeye cartoons!",
      "overview": "Wikipedia (not the most reliable source, I know) lists all the Fleischer/Famous Studios Popeye cartoons in the Public Domain, These five haven't been uploaded yet. I checked the later ones with USCO, but I don't have the wherewithal to check the earlier ones. If I'm in error, let me know so I can take the offenders down.",
      "releaseYear": null,
      "runtimeMinutes": 7,
      "language": "en",
      "posterUrl": "https://archive.org/services/img/MorePopeyeCartoons",
      "backdropUrl": "https://archive.org/services/img/MorePopeyeCartoons",
      "rating": 7.5,
      "genres": [
        "Animation"
      ],
      "streamUrl": "https://dn801205.us.archive.org/0/items/MorePopeyeCartoons/ADateToSkate_512kb.mp4",
      "format": "mp4",
      "qualityLabel": "720p",
      "fileSizeBytes": 34815595,
      "durationSeconds": 434,
      "subtitleUrl": null,
      "attributionText": "Internet Archive (Public Domain / Open License)"
    },
    {
      "externalRef": "ia-movie:royal_wedding",
      "sourceSite": "Internet Archive",
      "title": "Royal Wedding",
      "overview": "Brother and sister dancing duo Tom and Ellen Bowen (Fred Astaire and Jane Powell) travel to merry old England. There, against the backdrop of the impending wedding of royals, they go about the usual comedic pursuit of love. This film is probably most memorable for Astaire's dream sequence that has him dancing on the ceiling. The source is not of the best quality, with analog artifacts and blownout color. For more info on this film see its IMDB.com entry .",
      "releaseYear": 1951,
      "runtimeMinutes": 92,
      "language": "en",
      "posterUrl": "https://archive.org/services/img/royal_wedding",
      "backdropUrl": "https://archive.org/services/img/royal_wedding",
      "rating": 7.5,
      "genres": [
        "Drama"
      ],
      "streamUrl": "https://dn711007.ca.archive.org/0/items/royal_wedding/royal_wedding.mp4",
      "format": "mp4",
      "qualityLabel": "720p",
      "fileSizeBytes": 572763705,
      "durationSeconds": 5497,
      "subtitleUrl": null,
      "attributionText": "Internet Archive (Public Domain / Open License)"
    },
    {
      "externalRef": "ia-movie:AsYouLikeIt1936",
      "sourceSite": "Internet Archive",
      "title": "As You Like It",
      "overview": `In this first film version of William Shakespeare's classic pastoral comedy, Sir Laurence Olivier stars as Orlando while Elisabeth Bergner is Rosalind, his secret admirer who disguises herself as a boy in order to stay near to him. Nearly all of the actors involved had performed the work on stage previously, adding to the stellar overall performance. A particular highlight is Olivier's magnificent delivery of the famous "All the world's a stage..." monologue.`,
      "releaseYear": 1936,
      "runtimeMinutes": 96,
      "language": "en",
      "posterUrl": "https://archive.org/services/img/AsYouLikeIt1936",
      "backdropUrl": "https://archive.org/services/img/AsYouLikeIt1936",
      "rating": 7.5,
      "genres": [
        "Comedy"
      ],
      "streamUrl": "https://dn710709.ca.archive.org/0/items/AsYouLikeIt1936/AsYouLikeIt.mp4",
      "format": "mp4",
      "qualityLabel": "720p",
      "fileSizeBytes": 602117925,
      "durationSeconds": 5784,
      "subtitleUrl": null,
      "attributionText": "Internet Archive (Public Domain / Open License)"
    },
    {
      "externalRef": "ia-movie:superman_1941",
      "sourceSite": "Internet Archive",
      "title": "Superman",
      "overview": "You can find more information regarding this film on its IMDb page .",
      "releaseYear": 1941,
      "runtimeMinutes": 10,
      "language": "en",
      "posterUrl": "https://archive.org/services/img/superman_1941",
      "backdropUrl": "https://archive.org/services/img/superman_1941",
      "rating": 7.5,
      "genres": [
        "Animation"
      ],
      "streamUrl": "https://dn801208.us.archive.org/0/items/superman_1941/superman_1941_512kb.mp4",
      "format": "mp4",
      "qualityLabel": "720p",
      "fileSizeBytes": 45224702,
      "durationSeconds": 621,
      "subtitleUrl": null,
      "attributionText": "Internet Archive (Public Domain / Open License)"
    },
    {
      "externalRef": "ia-movie:the_big_bad_wolf",
      "sourceSite": "Internet Archive",
      "title": "The Big Bad Wolf",
      "overview": 'Little Boy Blue and Scarecrow sing and dance, Little Bo Peep and her sheep join in. Black Sheep cries "wolf", which causes problems when a real wolf shows up. Animation by U. B. Iwerks.',
      "releaseYear": null,
      "runtimeMinutes": 8,
      "language": "en",
      "posterUrl": "https://archive.org/services/img/the_big_bad_wolf",
      "backdropUrl": "https://archive.org/services/img/the_big_bad_wolf",
      "rating": 7.5,
      "genres": [
        "Animation"
      ],
      "streamUrl": "https://dn801201.us.archive.org/0/items/the_big_bad_wolf/the_big_bad_wolf_512kb.mp4",
      "format": "mp4",
      "qualityLabel": "720p",
      "fileSizeBytes": 36142895,
      "durationSeconds": 499,
      "subtitleUrl": null,
      "attributionText": "Internet Archive (Public Domain / Open License)"
    },
    {
      "externalRef": "ia-movie:meet_john_doe",
      "sourceSite": "Internet Archive",
      "title": "Meet John Doe",
      "overview": "You can find more information regarding this film on its IMDb page .",
      "releaseYear": 1941,
      "runtimeMinutes": 123,
      "language": "en",
      "posterUrl": "https://archive.org/services/img/meet_john_doe",
      "backdropUrl": "https://archive.org/services/img/meet_john_doe",
      "rating": 7.5,
      "genres": [
        "Drama"
      ],
      "streamUrl": "https://dn721800.ca.archive.org/0/items/meet_john_doe/meet_john_doe.mp4",
      "format": "mp4",
      "qualityLabel": "720p",
      "fileSizeBytes": 769066604,
      "durationSeconds": 7371,
      "subtitleUrl": null,
      "attributionText": "Internet Archive (Public Domain / Open License)"
    },
    {
      "externalRef": "wikiflix:Q1133887",
      "sourceSite": "WikiFlix",
      "title": "Der Fuehrer's Face",
      "overview": "WikiFlix (Wikidata Q1133887) curated public-domain cinema release.",
      "releaseYear": 1943,
      "runtimeMinutes": 8,
      "language": "en",
      "posterUrl": "https://archive.org/services/img/DerFuehrersFace",
      "backdropUrl": "https://archive.org/services/img/DerFuehrersFace",
      "rating": 7.5,
      "genres": [
        "Animation"
      ],
      "streamUrl": "https://dn721302.ca.archive.org/0/items/DerFuehrersFace/Wdp-1943BannedCartoons-DonaldDuck-DerFuehrersFace.mp4",
      "format": "mp4",
      "qualityLabel": "720p",
      "fileSizeBytes": 47417696,
      "durationSeconds": 472,
      "subtitleUrl": null,
      "attributionText": "WikiFlix / Internet Archive (Public Domain)"
    },
    {
      "externalRef": "wikiflix:Q94748",
      "sourceSite": "WikiFlix",
      "title": "Fantasmagorie",
      "overview": "WikiFlix (Wikidata Q94748) curated public-domain cinema release.",
      "releaseYear": 1908,
      "runtimeMinutes": 2,
      "language": "en",
      "posterUrl": "https://commons.wikimedia.org/wiki/Special:FilePath/Fantasmagorie%20(Cohl).GIF?width=500",
      "backdropUrl": "https://commons.wikimedia.org/wiki/Special:FilePath/Fantasmagorie%20(Cohl).GIF?width=500",
      "rating": 7.5,
      "genres": [
        "Animation"
      ],
      "streamUrl": "https://dn721702.ca.archive.org/0/items/Fantasmagori/fantasmagori.mp4",
      "format": "mp4",
      "qualityLabel": "720p",
      "fileSizeBytes": 17594621,
      "durationSeconds": 94,
      "subtitleUrl": null,
      "attributionText": "WikiFlix / Internet Archive (Public Domain)"
    },
    {
      "externalRef": "gh-pd:ThePowerOfNightmares-AdamCurtis",
      "sourceSite": "GitHub Public Domain Index",
      "title": "The Power of Nightmares",
      "overview": "Curated public-domain feature from Public Domain Free IMDb & Internet Archive.",
      "releaseYear": 2004,
      "runtimeMinutes": 59,
      "language": "en",
      "posterUrl": "https://archive.org/services/img/ThePowerOfNightmares-AdamCurtis",
      "backdropUrl": "https://archive.org/services/img/ThePowerOfNightmares-AdamCurtis",
      "rating": 7.5,
      "genres": [
        "Thriller"
      ],
      "streamUrl": "https://dn711107.ca.archive.org/0/items/ThePowerOfNightmares-AdamCurtis/ThePowerOfNightmaresAdamCurtisbbc2Part1-BabyItsColdOutside-10-20-2004Youtube.mp4",
      "format": "mp4",
      "qualityLabel": "720p",
      "fileSizeBytes": 369951906,
      "durationSeconds": 3563,
      "subtitleUrl": null,
      "attributionText": "Public Domain Free IMDb / Internet Archive"
    },
    {
      "externalRef": "gh-pd:Kuvastin",
      "sourceSite": "GitHub Public Domain Index",
      "title": "The Reflector",
      "overview": "Curated public-domain feature from Public Domain Free IMDb & Internet Archive.",
      "releaseYear": 2001,
      "runtimeMinutes": 11,
      "language": "en",
      "posterUrl": "https://archive.org/services/img/Kuvastin",
      "backdropUrl": "https://archive.org/services/img/Kuvastin",
      "rating": 7.5,
      "genres": [
        "Drama"
      ],
      "streamUrl": "https://dn801204.us.archive.org/0/items/Kuvastin/Kuvastin-512_512kb.mp4",
      "format": "mp4",
      "qualityLabel": "720p",
      "fileSizeBytes": 45910044,
      "durationSeconds": 634,
      "subtitleUrl": null,
      "attributionText": "Public Domain Free IMDb / Internet Archive"
    },
    {
      "externalRef": "nasa:Artemis Media Resource-Rip and Read VO-SOT pkg-update",
      "sourceSite": "NASA Archive",
      "title": "Artemis Media Resource-Rip and Read VO-SOT pkg-update",
      "overview": "Artemis Media Resource-Packaged material to assist television stations in putting together a VO/SOT package (suggested script is available on NASA's Media Resources site: https://www.nasa.gov/mediaresources.) NASA's Artemis Program. With the Artemis program, NASA will land the first woman and next man on the Moon by 2024, using innovative technologies to explore more of the lunar surface than ever before. We will collaborate with our commercial and international partners and establish sustainable exploration by 2028. Then, we will use what we learn on and around the Moon to take the next giant",
      "releaseYear": 2019,
      "runtimeMinutes": 12,
      "language": "en",
      "posterUrl": "https://images-assets.nasa.gov/video/Artemis Media Resource-Rip and Read VO-SOT pkg-update/Artemis Media Resource-Rip and Read VO-SOT pkg-update~large.jpg",
      "backdropUrl": "https://images-assets.nasa.gov/video/Artemis Media Resource-Rip and Read VO-SOT pkg-update/Artemis Media Resource-Rip and Read VO-SOT pkg-update~large.jpg",
      "rating": 8,
      "genres": [
        "Documentary",
        "Sci-Fi"
      ],
      "streamUrl": "https://images-assets.nasa.gov/video/Artemis%20Media%20Resource-Rip%20and%20Read%20VO-SOT%20pkg-update/Artemis%20Media%20Resource-Rip%20and%20Read%20VO-SOT%20pkg-update~medium.mp4",
      "format": "mp4",
      "qualityLabel": "720p",
      "fileSizeBytes": 54144655,
      "durationSeconds": 720,
      "subtitleUrl": null,
      "attributionText": "NASA Image & Video Library (Public Domain)"
    },
    {
      "externalRef": "nasa:Artemis1_Animation_reel",
      "sourceSite": "NASA Archive",
      "title": "Artemis 1 animation reel",
      "overview": "Artist rendering of Artemis 1 mission - the first combined flight of Orion and the Space Launch System.",
      "releaseYear": 2019,
      "runtimeMinutes": 12,
      "language": "en",
      "posterUrl": "https://images-assets.nasa.gov/video/Artemis1_Animation_reel/Artemis1_Animation_reel~large.jpg",
      "backdropUrl": "https://images-assets.nasa.gov/video/Artemis1_Animation_reel/Artemis1_Animation_reel~large.jpg",
      "rating": 8,
      "genres": [
        "Documentary",
        "Sci-Fi"
      ],
      "streamUrl": "https://images-assets.nasa.gov/video/Artemis1_Animation_reel/Artemis1_Animation_reel~medium.mp4",
      "format": "mp4",
      "qualityLabel": "720p",
      "fileSizeBytes": 146012158,
      "durationSeconds": 720,
      "subtitleUrl": null,
      "attributionText": "NASA Image & Video Library (Public Domain)"
    },
    {
      "externalRef": "nasa:KSC-02032026-Artemis II_B Roll_and_Timelapes",
      "sourceSite": "NASA Archive",
      "title": "Artemis II at Launch Pad 39B",
      "overview": "The Moon is seen shining over the SLS (Space Launch System) and Orion spacecraft, atop the mobile launcher on January 28, 2026. The rocket is currently at Launch Pad 39B at NASA\u2019s Kennedy Space Center in Florida, as teams are preparing for a wet dress rehearsal to practice timelines and procedures for the launch of Artemis II.",
      "releaseYear": 2026,
      "runtimeMinutes": 12,
      "language": "en",
      "posterUrl": "https://images-assets.nasa.gov/video/KSC-02032026-Artemis II_B Roll_and_Timelapes/KSC-02032026-Artemis II_B Roll_and_Timelapes~large.jpg",
      "backdropUrl": "https://images-assets.nasa.gov/video/KSC-02032026-Artemis II_B Roll_and_Timelapes/KSC-02032026-Artemis II_B Roll_and_Timelapes~large.jpg",
      "rating": 8,
      "genres": [
        "Documentary",
        "Sci-Fi"
      ],
      "streamUrl": "https://images-assets.nasa.gov/video/KSC-02032026-Artemis%20II_B%20Roll_and_Timelapes/KSC-02032026-Artemis%20II_B%20Roll_and_Timelapes~medium.mp4",
      "format": "mp4",
      "qualityLabel": "720p",
      "fileSizeBytes": 65621870,
      "durationSeconds": 720,
      "subtitleUrl": null,
      "attributionText": "NASA Image & Video Library (Public Domain)"
    },
    {
      "externalRef": "peertube:tube-arts-lettres-sciences-humaines.apps.education.fr:a4b526e7-18c9-49f6-b414-f4019b5de701",
      "sourceSite": "PeerTube Cinema",
      "title": "La R\xE9volution des Crabes - Court m\xE9trage d'animation - de Arthur de Pins",
      "overview": "Les crabes de l'estuaire de la Gironde ont un s\xE9rieux handicap : ils ne peuvent pas changer de direction et sont condamn\xE9s \xE0 marcher toute leur vie suivant la m\xEAme ligne droite. Comment vivent-ils ce tragique destin Prix du public au festival d'Annecy en 2004 R\xE9alisation : Arthur de Pins Pays : France / 2004 Voix : Emilie Vergneau, Arthur de Pins Musique : Gerard Calvi Production : Arthur de Pins, Metronomic Pour le meilleur des courts m\xE9trages d'animation, abonne-toi \xE0 @autourdeminuit ! Pour suivre l'actualit\xE9 de nos productions, visitez notre site web: https://blog.autourdeminuit.com/?lang=e",
      "releaseYear": 2026,
      "runtimeMinutes": 5,
      "language": "fr",
      "posterUrl": "https://sepiasearch.org/images-proxy/1vDra-DGRM_FzUZ6pCI84w/aHR0cHM6Ly90dWJlLWFydHMtbGV0dHJlcy1zY2llbmNlcy1odW1haW5lcy5hcHBzLmVkdWNhdGlvbi5mci9sYXp5LXN0YXRpYy90aHVtYm5haWxzLzI3MWM5NTc3LWU4YTAtNDkzNy1iZjgxLTFmY2I3M2Q3ZTRiZC5qcGc",
      "backdropUrl": "https://sepiasearch.org/images-proxy/1vDra-DGRM_FzUZ6pCI84w/aHR0cHM6Ly90dWJlLWFydHMtbGV0dHJlcy1zY2llbmNlcy1odW1haW5lcy5hcHBzLmVkdWNhdGlvbi5mci9sYXp5LXN0YXRpYy90aHVtYm5haWxzLzI3MWM5NTc3LWU4YTAtNDkzNy1iZjgxLTFmY2I3M2Q3ZTRiZC5qcGc",
      "rating": 7.5,
      "genres": [
        "Animation"
      ],
      "streamUrl": "https://tube-arts-lettres-sciences-humaines.apps.education.fr/static/web-videos/fdb9373b-68c5-49b4-9e32-0c6b0671cd2e-720.mp4",
      "format": "mp4",
      "qualityLabel": "720p",
      "fileSizeBytes": 34288307,
      "durationSeconds": 292,
      "subtitleUrl": null,
      "attributionText": "PeerTube (tube-arts-lettres-sciences-humaines.apps.education.fr) Open Stream"
    },
    {
      "externalRef": "peertube:clip.place:4181657a-052b-4dde-986d-86ccb8eb042f",
      "sourceSite": "PeerTube Cinema",
      "title": "The Photocopy Shop | Traumatized Ghoul",
      "overview": "Animated short film. Her father never collected a single debt... Animated story made with AI tools. Story and direction by Traumatized Ghoul. More on YouTube: https://www.youtube.com/@ghoulstuffs",
      "releaseYear": 2026,
      "runtimeMinutes": 9,
      "language": "en",
      "posterUrl": "https://sepiasearch.org/images-proxy/R2OgX85KNmkWwv_N8O00Tw/aHR0cHM6Ly9jbGlwLnBsYWNlL2xhenktc3RhdGljL3RodW1ibmFpbHMvZTE5ZTMzODYtYjBkMS00Njk2LWJmMzQtNGMyMWFiYjQzNGZmLmpwZw",
      "backdropUrl": "https://sepiasearch.org/images-proxy/R2OgX85KNmkWwv_N8O00Tw/aHR0cHM6Ly9jbGlwLnBsYWNlL2xhenktc3RhdGljL3RodW1ibmFpbHMvZTE5ZTMzODYtYjBkMS00Njk2LWJmMzQtNGMyMWFiYjQzNGZmLmpwZw",
      "rating": 7.5,
      "genres": [
        "Animation"
      ],
      "streamUrl": "https://media.clip.place/web-videos/6599f1c3-cb92-49ee-95cb-2f0b47052288-0.mp4",
      "format": "mp4",
      "qualityLabel": "720p",
      "fileSizeBytes": 4636949,
      "durationSeconds": 560,
      "subtitleUrl": null,
      "attributionText": "PeerTube (clip.place) Open Stream"
    },
    {
      "externalRef": "peertube:tilvids.com:695370f9-a9ad-4074-a62e-1f4d298d8830",
      "sourceSite": "PeerTube Cinema",
      "title": "Father Christmas An Animated Festive Gift",
      "overview": "A video celebrating the 1991 Channel 4 Animated short 'Father Christmas' based on the works of Raymond Briggs and starring the late Mel Smith as an atypical version of the iconic figure. #FatherChristmas #FatherChristmasCartoon #ChristmasMovie...",
      "releaseYear": 2021,
      "runtimeMinutes": 3,
      "language": "en",
      "posterUrl": "https://sepiasearch.org/images-proxy/W9QF2QjGvkhDyNIDH3O_YA/aHR0cHM6Ly90aWx2aWRzLmNvbS9sYXp5LXN0YXRpYy90aHVtYm5haWxzL2MyOWM5OWJiLTgwMDgtNDllYi04ZDFkLTYzZGFjMzQ2M2I5OC5qcGc",
      "backdropUrl": "https://sepiasearch.org/images-proxy/W9QF2QjGvkhDyNIDH3O_YA/aHR0cHM6Ly90aWx2aWRzLmNvbS9sYXp5LXN0YXRpYy90aHVtYm5haWxzL2MyOWM5OWJiLTgwMDgtNDllYi04ZDFkLTYzZGFjMzQ2M2I5OC5qcGc",
      "rating": 7.5,
      "genres": [
        "Animation"
      ],
      "streamUrl": "https://tilvids.com/static/streaming-playlists/hls/695370f9-a9ad-4074-a62e-1f4d298d8830/1f1a791b-6584-4c79-bd04-b037b767b527-1080-fragmented.mp4",
      "format": "mp4",
      "qualityLabel": "720p",
      "fileSizeBytes": 52100950,
      "durationSeconds": 181,
      "subtitleUrl": null,
      "attributionText": "PeerTube (tilvids.com) Open Stream"
    },
    {
      "externalRef": "ia-movie:Horror_Express",
      "sourceSite": "Internet Archive",
      "title": "Horror Express",
      "overview": "In 1906, on a train racing through Siberia, Christopher Lee and Peter Cushing are engulfed in nightmare when a frozen missing link comes to life. You can load the mpeg2 file into DVDAuthorGUI (a free program) and, with the push of a button, quickly create the structure of a DVD to watch on your television (after burning with ImgBurn or the like).",
      "releaseYear": 1973,
      "runtimeMinutes": 88,
      "language": "en",
      "posterUrl": "https://archive.org/services/img/Horror_Express",
      "backdropUrl": "https://archive.org/services/img/Horror_Express",
      "rating": 7.5,
      "genres": [
        "Thriller"
      ],
      "streamUrl": "https://dn710303.ca.archive.org/0/items/Horror_Express/Horror_Express.mp4",
      "format": "mp4",
      "qualityLabel": "720p",
      "fileSizeBytes": 548204944,
      "durationSeconds": 5287,
      "subtitleUrl": null,
      "attributionText": "Internet Archive (Public Domain / Open License)"
    },
    {
      "externalRef": "ia-movie:Cosmos_War_of_the_Planets",
      "sourceSite": "Internet Archive",
      "title": "Cosmos: War of the Planets",
      "overview": "A spaceship intercepts a mysterious message and then crashes on the planet the message is being sent from. There they uncover a force that threatens to take over the Earth. There is an AVI of the film here . You can find out more about this movie on its IMDB page .",
      "releaseYear": 1977,
      "runtimeMinutes": 89,
      "language": "English (dub",
      "posterUrl": "https://archive.org/services/img/Cosmos_War_of_the_Planets",
      "backdropUrl": "https://archive.org/services/img/Cosmos_War_of_the_Planets",
      "rating": 7.5,
      "genres": [
        "Sci-Fi",
        "Documentary"
      ],
      "streamUrl": "https://dn790002.ca.archive.org/0/items/Cosmos_War_of_the_Planets/Cosmos_War_of_the_Planets.mp4",
      "format": "mp4",
      "qualityLabel": "720p",
      "fileSizeBytes": 557202578,
      "durationSeconds": 5343,
      "subtitleUrl": null,
      "attributionText": "Internet Archive (Public Domain / Open License)"
    },
    {
      "externalRef": "ia-movie:CarnivalofSouls",
      "sourceSite": "Internet Archive",
      "title": "Carnival of Souls",
      "overview": "Atmospheric 60s B-horror film with a cult following. Mary Henry is enjoying the day by riding around with two friends but everything goes wrong when challenged to a drag race and their car gets forced off of a bridge. The car sinks into the murky depths, and all three women are assumed drowned. Some time later Mary emerges unscathed from the river. She tries to start a new life by becoming a church organist but Mary finds herself haunted by a ghostly figure that instills fear and dread into her. You can find more information regarding this film on its IMDb page . The director Herk Harvey was a",
      "releaseYear": 1962,
      "runtimeMinutes": 83,
      "language": "en",
      "posterUrl": "https://archive.org/services/img/CarnivalofSouls",
      "backdropUrl": "https://archive.org/services/img/CarnivalofSouls",
      "rating": 7.5,
      "genres": [
        "Thriller"
      ],
      "streamUrl": "https://dn720004.ca.archive.org/0/items/CarnivalofSouls/CarnivalOfSouls.mp4",
      "format": "mp4",
      "qualityLabel": "720p",
      "fileSizeBytes": 518506661,
      "durationSeconds": 4980,
      "subtitleUrl": null,
      "attributionText": "Internet Archive (Public Domain / Open License)"
    },
    {
      "externalRef": "ia-movie:FLIP_FROG-FIDDLESTICKS",
      "sourceSite": "Internet Archive",
      "title": "Flip The Frog - Fiddlesticks",
      "overview": `The following concise, informative description was taken from http://en.wikipedia.org: Flip the Frog was Metro-Goldwyn-Mayer's first sound cartoon. It is about a happy-go-lucky, needy frog, named Flip the Frog. This cartoon was created by Ub Iwerks in 1930. He had drawn a frog and his girlfriend in "Night'", one of the last Silly Symphonies short films he drew while working for Walt Disney. After leaving Disney, Ub Iwerks began the Flip cartoon series with the help of Pat Powers. The first cartoon that Ub Iwerks made for the series was called Fiddlesticks (released on August 16, 1930), and it `,
      "releaseYear": 1930,
      "runtimeMinutes": 6,
      "language": "en",
      "posterUrl": "https://archive.org/services/img/FLIP_FROG-FIDDLESTICKS",
      "backdropUrl": "https://archive.org/services/img/FLIP_FROG-FIDDLESTICKS",
      "rating": 7.5,
      "genres": [
        "Thriller",
        "Animation"
      ],
      "streamUrl": "https://dn710907.ca.archive.org/0/items/FLIP_FROG-FIDDLESTICKS/FLIP_FROG-FIDDLESTICKS_256k.mp4",
      "format": "mp4",
      "qualityLabel": "720p",
      "fileSizeBytes": 15332015,
      "durationSeconds": 372,
      "subtitleUrl": null,
      "attributionText": "Internet Archive (Public Domain / Open License)"
    },
    {
      "externalRef": "ia-movie:woody_woodpecker_pantry_panic",
      "sourceSite": "Internet Archive",
      "title": "Woody Woodpecker in Pantry Panic",
      "overview": "Weatherby Groundhog predicts a cold winter and advises all the birds to fly south. But Woody Woodpecker decides to stay, and nearly starves. Animation by Alex Lovy and Lester Kline, story by Ben Hardaway and L.E. Elliott, music by Darrell Calker.",
      "releaseYear": 1941,
      "runtimeMinutes": 7,
      "language": "en",
      "posterUrl": "https://archive.org/services/img/woody_woodpecker_pantry_panic",
      "backdropUrl": "https://archive.org/services/img/woody_woodpecker_pantry_panic",
      "rating": 7.5,
      "genres": [
        "Animation"
      ],
      "streamUrl": "https://dn800208.us.archive.org/0/items/woody_woodpecker_pantry_panic/woody_woodpecker_pantry_panic_512kb.mp4",
      "format": "mp4",
      "qualityLabel": "720p",
      "fileSizeBytes": 29904006,
      "durationSeconds": 412,
      "subtitleUrl": null,
      "attributionText": "Internet Archive (Public Domain / Open License)"
    },
    {
      "externalRef": "ia-movie:bb_snow_white",
      "sourceSite": "Internet Archive",
      "title": "Betty Boop: Snow White",
      "overview": 'Memorable rendition of "St James Infirmary" by Cab Calloway',
      "releaseYear": 1933,
      "runtimeMinutes": 7,
      "language": "en",
      "posterUrl": "https://archive.org/services/img/bb_snow_white",
      "backdropUrl": "https://archive.org/services/img/bb_snow_white",
      "rating": 7.5,
      "genres": [
        "Animation"
      ],
      "streamUrl": "https://dn800205.us.archive.org/0/items/bb_snow_white/bb_snow_white_512kb.mp4",
      "format": "mp4",
      "qualityLabel": "720p",
      "fileSizeBytes": 30831193,
      "durationSeconds": 424,
      "subtitleUrl": null,
      "attributionText": "Internet Archive (Public Domain / Open License)"
    },
    {
      "externalRef": "wikiflix:Q190575",
      "sourceSite": "WikiFlix",
      "title": "Un Chien Andalou",
      "overview": "WikiFlix (Wikidata Q190575) curated public-domain cinema release.",
      "releaseYear": 1929,
      "runtimeMinutes": 16,
      "language": "en",
      "posterUrl": "https://commons.wikimedia.org/wiki/Special:FilePath/Un%20chien%20andalou-%20Un%20perro%20andaluz.jpg?width=500",
      "backdropUrl": "https://commons.wikimedia.org/wiki/Special:FilePath/Un%20chien%20andalou-%20Un%20perro%20andaluz.jpg?width=500",
      "rating": 7.5,
      "genres": [
        "Sci-Fi"
      ],
      "streamUrl": "https://dn710709.ca.archive.org/0/items/UnChienAndalou_313/Luis_Bu_uel_Un_Chien_Andalou_Un_perro_andaluz_1929.mp4",
      "format": "mp4",
      "qualityLabel": "720p",
      "fileSizeBytes": 102239426,
      "durationSeconds": 986,
      "subtitleUrl": null,
      "attributionText": "WikiFlix / Internet Archive (Public Domain)"
    },
    {
      "externalRef": "wikiflix:Q153886",
      "sourceSite": "WikiFlix",
      "title": "The Cabinet of Dr. Caligari",
      "overview": "WikiFlix (Wikidata Q153886) curated public-domain cinema release.",
      "releaseYear": 1920,
      "runtimeMinutes": 51,
      "language": "en",
      "posterUrl": "https://commons.wikimedia.org/wiki/Special:FilePath/Das%20Cabinet%20des%20Dr.%20Caligari.JPG?width=500",
      "backdropUrl": "https://commons.wikimedia.org/wiki/Special:FilePath/Das%20Cabinet%20des%20Dr.%20Caligari.JPG?width=500",
      "rating": 7.5,
      "genres": [
        "Sci-Fi"
      ],
      "streamUrl": "https://dn600308.us.archive.org/0/items/DasKabinettdesDoktorCaligariTheCabinetofDrCaligari/The_Cabinet_of_Dr._Caligari_512kb.mp4",
      "format": "mp4",
      "qualityLabel": "720p",
      "fileSizeBytes": 222148532,
      "durationSeconds": 3061,
      "subtitleUrl": null,
      "attributionText": "WikiFlix / Internet Archive (Public Domain)"
    },
    {
      "externalRef": "wikiflix:Q1192927",
      "sourceSite": "WikiFlix",
      "title": "The Thief of Bagdad",
      "overview": "WikiFlix (Wikidata Q1192927) curated public-domain cinema release.",
      "releaseYear": 1924,
      "runtimeMinutes": 140,
      "language": "en",
      "posterUrl": "https://commons.wikimedia.org/wiki/Special:FilePath/Thethiefofbagdad-lobbycard-1924.jpg?width=500",
      "backdropUrl": "https://commons.wikimedia.org/wiki/Special:FilePath/Thethiefofbagdad-lobbycard-1924.jpg?width=500",
      "rating": 7.5,
      "genres": [
        "Sci-Fi"
      ],
      "streamUrl": "https://dn800303.us.archive.org/0/items/ThiefOfBagdad1924/ThiefofBagdad1924_512kb.mp4",
      "format": "mp4",
      "qualityLabel": "720p",
      "fileSizeBytes": 606745642,
      "durationSeconds": 8374,
      "subtitleUrl": null,
      "attributionText": "WikiFlix / Internet Archive (Public Domain)"
    },
    {
      "externalRef": "wikiflix:Q522754",
      "sourceSite": "WikiFlix",
      "title": "The Golem: How He Came into the World",
      "overview": "WikiFlix (Wikidata Q522754) curated public-domain cinema release.",
      "releaseYear": 1920,
      "runtimeMinutes": 101,
      "language": "en",
      "posterUrl": "https://commons.wikimedia.org/wiki/Special:FilePath/Golem%201920%20Poster.jpg?width=500",
      "backdropUrl": "https://commons.wikimedia.org/wiki/Special:FilePath/Golem%201920%20Poster.jpg?width=500",
      "rating": 7.5,
      "genres": [
        "Sci-Fi"
      ],
      "streamUrl": "https://dn800308.us.archive.org/0/items/TheGolem_893/TheGolem_512kb.mp4",
      "format": "mp4",
      "qualityLabel": "720p",
      "fileSizeBytes": 441886671,
      "durationSeconds": 6083,
      "subtitleUrl": null,
      "attributionText": "WikiFlix / Internet Archive (Public Domain)"
    },
    {
      "externalRef": "wikiflix:Q380803",
      "sourceSite": "WikiFlix",
      "title": "Aelita",
      "overview": "WikiFlix (Wikidata Q380803) curated public-domain cinema release.",
      "releaseYear": 1924,
      "runtimeMinutes": 19,
      "language": "en",
      "posterUrl": "https://archive.org/services/img/silent-aelita-queen-of-mars",
      "backdropUrl": "https://archive.org/services/img/silent-aelita-queen-of-mars",
      "rating": 7.5,
      "genres": [
        "Sci-Fi"
      ],
      "streamUrl": "https://dn710204.ca.archive.org/0/items/silent-aelita-queen-of-mars/Aelita%3A%20Queen%20of%20Mars.mp4",
      "format": "mp4",
      "qualityLabel": "720p",
      "fileSizeBytes": 97168202,
      "durationSeconds": 1120,
      "subtitleUrl": null,
      "attributionText": "WikiFlix / Internet Archive (Public Domain)"
    },
    {
      "externalRef": "wikiflix:Q1193655",
      "sourceSite": "WikiFlix",
      "title": "The Phantom Carriage",
      "overview": "WikiFlix (Wikidata Q1193655) curated public-domain cinema release.",
      "releaseYear": 1921,
      "runtimeMinutes": 106,
      "language": "en",
      "posterUrl": "https://commons.wikimedia.org/wiki/Special:FilePath/Svennberg%20och%20Sj%C3%B6str%C3%B6m.jpg?width=500",
      "backdropUrl": "https://commons.wikimedia.org/wiki/Special:FilePath/Svennberg%20och%20Sj%C3%B6str%C3%B6m.jpg?width=500",
      "rating": 7.5,
      "genres": [
        "Sci-Fi"
      ],
      "streamUrl": "https://dn710708.ca.archive.org/0/items/PhantomCarraige/PhantomCarriage.mp4",
      "format": "mp4",
      "qualityLabel": "720p",
      "fileSizeBytes": 1436724757,
      "durationSeconds": 6389,
      "subtitleUrl": null,
      "attributionText": "WikiFlix / Internet Archive (Public Domain)"
    },
    {
      "externalRef": "gh-pd:dom-25409-manufacturingconsentnoamchomsk",
      "sourceSite": "GitHub Public Domain Index",
      "title": "Manufacturing Consent: Noam Chomsky and the Media",
      "overview": "Curated public-domain feature from Public Domain Free IMDb & Internet Archive.",
      "releaseYear": 1992,
      "runtimeMinutes": 168,
      "language": "en",
      "posterUrl": "https://archive.org/services/img/dom-25409-manufacturingconsentnoamchomsk",
      "backdropUrl": "https://archive.org/services/img/dom-25409-manufacturingconsentnoamchomsk",
      "rating": 7.5,
      "genres": [
        "Drama"
      ],
      "streamUrl": "https://dn710804.ca.archive.org/0/items/dom-25409-manufacturingconsentnoamchomsk/Manufacturing_Consent.mp4",
      "format": "mp4",
      "qualityLabel": "720p",
      "fileSizeBytes": 977626007,
      "durationSeconds": 10057,
      "subtitleUrl": "https://archive.org/download/dom-25409-manufacturingconsentnoamchomsk/Manufacturing_Consent.autogenerated.vtt",
      "attributionText": "Public Domain Free IMDb / Internet Archive"
    },
    {
      "externalRef": "gh-pd:when_abortion_was_illegal",
      "sourceSite": "GitHub Public Domain Index",
      "title": "When Abortion Was Illegal: Untold Stories",
      "overview": "Curated public-domain feature from Public Domain Free IMDb & Internet Archive.",
      "releaseYear": 1992,
      "runtimeMinutes": 28,
      "language": "en",
      "posterUrl": "https://archive.org/services/img/when_abortion_was_illegal",
      "backdropUrl": "https://archive.org/services/img/when_abortion_was_illegal",
      "rating": 7.5,
      "genres": [
        "Drama"
      ],
      "streamUrl": "https://dn600309.us.archive.org/0/items/when_abortion_was_illegal/when_abortion_was_illegal_512kb.mp4",
      "format": "mp4",
      "qualityLabel": "720p",
      "fileSizeBytes": 122177101,
      "durationSeconds": 1682,
      "subtitleUrl": null,
      "attributionText": "Public Domain Free IMDb / Internet Archive"
    },
    {
      "externalRef": "gh-pd:DietForANewAmerica",
      "sourceSite": "GitHub Public Domain Index",
      "title": "Diet for a New America",
      "overview": "Curated public-domain feature from Public Domain Free IMDb & Internet Archive.",
      "releaseYear": 1991,
      "runtimeMinutes": 57,
      "language": "en",
      "posterUrl": "https://archive.org/services/img/DietForANewAmerica",
      "backdropUrl": "https://archive.org/services/img/DietForANewAmerica",
      "rating": 7.5,
      "genres": [
        "Drama"
      ],
      "streamUrl": "https://dn800301.us.archive.org/0/items/DietForANewAmerica/DietForANewAmericawhyYouNeedToAvoidEatingMeatjohnRobbins1992_512kb.mp4",
      "format": "mp4",
      "qualityLabel": "720p",
      "fileSizeBytes": 245159587,
      "durationSeconds": 3401,
      "subtitleUrl": null,
      "attributionText": "Public Domain Free IMDb / Internet Archive"
    },
    {
      "externalRef": "nasa:GSFC_20080519_HST_m10212_OutNaround",
      "sourceSite": "NASA Archive",
      "title": "HST Out and Around",
      "overview": "The Hubble Space in orbit in its post-servicing mission 3B configuration.",
      "releaseYear": 2008,
      "runtimeMinutes": 12,
      "language": "en",
      "posterUrl": "https://images-assets.nasa.gov/video/GSFC_20080519_HST_m10212_OutNaround/GSFC_20080519_HST_m10212_OutNaround~large.jpg",
      "backdropUrl": "https://images-assets.nasa.gov/video/GSFC_20080519_HST_m10212_OutNaround/GSFC_20080519_HST_m10212_OutNaround~large.jpg",
      "rating": 8,
      "genres": [
        "Documentary",
        "Sci-Fi"
      ],
      "streamUrl": "https://images-assets.nasa.gov/video/GSFC_20080519_HST_m10212_OutNaround/GSFC_20080519_HST_m10212_OutNaround~medium.mp4",
      "format": "mp4",
      "qualityLabel": "720p",
      "fileSizeBytes": 8961571,
      "durationSeconds": 720,
      "subtitleUrl": null,
      "attributionText": "NASA Image & Video Library (Public Domain)"
    },
    {
      "externalRef": "nasa:GSFC_20080822_HST_m10329_Coupling_Shot_BTY_007",
      "sourceSite": "NASA Archive",
      "title": "HST SM4 Rendezvous and Capture Robotic Arm Coupling HST",
      "overview": "Animated sequence shows the rendezvous, capture and berthing of the Hubble Space Telescope.",
      "releaseYear": 2008,
      "runtimeMinutes": 12,
      "language": "en",
      "posterUrl": "https://images-assets.nasa.gov/video/GSFC_20080822_HST_m10329_Coupling_Shot_BTY_007/GSFC_20080822_HST_m10329_Coupling_Shot_BTY_007~large.jpg",
      "backdropUrl": "https://images-assets.nasa.gov/video/GSFC_20080822_HST_m10329_Coupling_Shot_BTY_007/GSFC_20080822_HST_m10329_Coupling_Shot_BTY_007~large.jpg",
      "rating": 8,
      "genres": [
        "Documentary",
        "Sci-Fi"
      ],
      "streamUrl": "https://images-assets.nasa.gov/video/GSFC_20080822_HST_m10329_Coupling_Shot_BTY_007/GSFC_20080822_HST_m10329_Coupling_Shot_BTY_007~medium.mp4",
      "format": "mp4",
      "qualityLabel": "720p",
      "fileSizeBytes": 4284019,
      "durationSeconds": 720,
      "subtitleUrl": null,
      "attributionText": "NASA Image & Video Library (Public Domain)"
    },
    {
      "externalRef": "nasa:GSFC_20080822_HST_m10329_Top_Shot_008",
      "sourceSite": "NASA Archive",
      "title": "HST SM4 Rendezvous and Capture Top View of Shuttle",
      "overview": "Animated sequence shows the rendezvous, capture and berthing of the Hubble Space Telescope.",
      "releaseYear": 2008,
      "runtimeMinutes": 12,
      "language": "en",
      "posterUrl": "https://images-assets.nasa.gov/video/GSFC_20080822_HST_m10329_Top_Shot_008/GSFC_20080822_HST_m10329_Top_Shot_008~large.jpg",
      "backdropUrl": "https://images-assets.nasa.gov/video/GSFC_20080822_HST_m10329_Top_Shot_008/GSFC_20080822_HST_m10329_Top_Shot_008~large.jpg",
      "rating": 8,
      "genres": [
        "Documentary",
        "Sci-Fi"
      ],
      "streamUrl": "https://images-assets.nasa.gov/video/GSFC_20080822_HST_m10329_Top_Shot_008/GSFC_20080822_HST_m10329_Top_Shot_008~medium.mp4",
      "format": "mp4",
      "qualityLabel": "720p",
      "fileSizeBytes": 4208612,
      "durationSeconds": 720,
      "subtitleUrl": null,
      "attributionText": "NASA Image & Video Library (Public Domain)"
    },
    {
      "externalRef": "peertube:video.blender.org:6402b77c-b61f-4a06-96ca-c8420a2becf4",
      "sourceSite": "PeerTube Cinema",
      "title": "Big Buck Bunny 60fps 4K - Official Blender Foundation Short Film",
      "overview": "Enjoy this UHD High Frame rate version of one of the iconic short films produced by Blender Institute! Learn more about the project here http://bbb3d.renderfarming.net. Support more Open Content at http://cloud.blender.org. NOTE: currently, YouTube allows 60fps only on 1080p videos. We uploaded the video in UHD, so maybe in the future it will be available in UHD 60p. You can download the original version at http://bbb3d.renderfarming.net.",
      "releaseYear": 2018,
      "runtimeMinutes": 11,
      "language": "en",
      "posterUrl": "https://sepiasearch.org/images-proxy/mA-Ia6Y05S8t0pH7ywBL0Q/aHR0cHM6Ly92aWRlby5ibGVuZGVyLm9yZy9sYXp5LXN0YXRpYy90aHVtYm5haWxzLzY0MDJiNzdjLWI2MWYtNGEwNi05NmNhLWM4NDIwYTJiZWNmNC5qcGc",
      "backdropUrl": "https://sepiasearch.org/images-proxy/mA-Ia6Y05S8t0pH7ywBL0Q/aHR0cHM6Ly92aWRlby5ibGVuZGVyLm9yZy9sYXp5LXN0YXRpYy90aHVtYm5haWxzLzY0MDJiNzdjLWI2MWYtNGEwNi05NmNhLWM4NDIwYTJiZWNmNC5qcGc",
      "rating": 7.5,
      "genres": [
        "Sci-Fi",
        "Animation"
      ],
      "streamUrl": "https://video.blender.org/object-storage/web_videos/6402b77c-b61f-4a06-96ca-c8420a2becf4-1080.mp4",
      "format": "mp4",
      "qualityLabel": "720p",
      "fileSizeBytes": 276266905,
      "durationSeconds": 634,
      "subtitleUrl": null,
      "attributionText": "PeerTube (video.blender.org) Open Stream"
    },
    {
      "externalRef": "peertube:video.blender.org:7ad3cbee-fe5f-41c2-93ea-b108986939f4",
      "sourceSite": "PeerTube Cinema",
      "title": "OVERGROWN - Blender Feature Film (Teaser)",
      "overview": "Enjoy the teaser for OVERGROWN, a potential feature film project by Blender Studio. More information is available at https://studio.blender.org/projects/overgrown/ To ensure a stable foundation for this project, we are looking for the support of 7,000 people and invite more subscribers to join: together we can make OVERGROWN happen. Community support multiplies what we can achieve and share back. Free and open source, for everyone. Join Blender Studio today with 20% OFF for your subscription: https://studio.blender.org/join/plan-variation/1/?coupon_code=OPEN20 Follow Blender Studio: * Bluesky:",
      "releaseYear": 2026,
      "runtimeMinutes": 1,
      "language": "en",
      "posterUrl": "https://sepiasearch.org/images-proxy/pk_zar6-18hkGnfwHdXSiQ/aHR0cHM6Ly92aWRlby5ibGVuZGVyLm9yZy9sYXp5LXN0YXRpYy90aHVtYm5haWxzLzIwNTllZmFjLTQ0MDAtNDJkNi1iZTkzLTcxNjY4ZWQ0NzUxZi5qcGc",
      "backdropUrl": "https://sepiasearch.org/images-proxy/pk_zar6-18hkGnfwHdXSiQ/aHR0cHM6Ly92aWRlby5ibGVuZGVyLm9yZy9sYXp5LXN0YXRpYy90aHVtYm5haWxzLzIwNTllZmFjLTQ0MDAtNDJkNi1iZTkzLTcxNjY4ZWQ0NzUxZi5qcGc",
      "rating": 7.5,
      "genres": [
        "Animation"
      ],
      "streamUrl": "https://video.blender.org/object-storage/web_videos/1384b344-977b-4b39-9004-2b04256210fe-1080.mp4",
      "format": "mp4",
      "qualityLabel": "720p",
      "fileSizeBytes": 34860812,
      "durationSeconds": 81,
      "subtitleUrl": null,
      "attributionText": "PeerTube (video.blender.org) Open Stream"
    },
    {
      "externalRef": "peertube:video.blender.org:f507dfdc-e73e-45a4-9778-d758cbe1ce96",
      "sourceSite": "PeerTube Cinema",
      "title": "Cosmos Laundromat - First Cycle. Official Blender Foundation release.",
      "overview": 'On a desolate island, suicidal sheep Franck meets his fate in a quirky salesman, who offers him the gift of a lifetime. Little does he know that he can only handle so much lifetime. (Target audience age: 13+) "Cosmos Laundromat" started in 2014 as an experimental feature film, in which an adventurous and absurdist love story is being told by multiple teams - each working in their own unique style. The opening of the film, the 10 minutes pilot "First Cycle", has been made in the Netherlands by the studio of Blender Institute in Amsterdam. The film itself and all of the artwork files were made w',
      "releaseYear": 2018,
      "runtimeMinutes": 12,
      "language": "en",
      "posterUrl": "https://sepiasearch.org/images-proxy/h1g-QCmqoQsZtz1SUkrPMA/aHR0cHM6Ly92aWRlby5ibGVuZGVyLm9yZy9sYXp5LXN0YXRpYy90aHVtYm5haWxzL2Y1MDdkZmRjLWU3M2UtNDVhNC05Nzc4LWQ3NThjYmUxY2U5Ni5qcGc",
      "backdropUrl": "https://sepiasearch.org/images-proxy/h1g-QCmqoQsZtz1SUkrPMA/aHR0cHM6Ly92aWRlby5ibGVuZGVyLm9yZy9sYXp5LXN0YXRpYy90aHVtYm5haWxzL2Y1MDdkZmRjLWU3M2UtNDVhNC05Nzc4LWQ3NThjYmUxY2U5Ni5qcGc",
      "rating": 7.5,
      "genres": [
        "Animation"
      ],
      "streamUrl": "https://video.blender.org/object-storage/web_videos/f507dfdc-e73e-45a4-9778-d758cbe1ce96-804.mp4",
      "format": "mp4",
      "qualityLabel": "720p",
      "fileSizeBytes": 229615260,
      "durationSeconds": 730,
      "subtitleUrl": null,
      "attributionText": "PeerTube (video.blender.org) Open Stream"
    },
    {
      "externalRef": "peertube:video.blender.org:264ff760-803e-430e-8d81-15648e904183",
      "sourceSite": "PeerTube Cinema",
      "title": "Agent 327: Operation Barbershop",
      "overview": "This three-minute teaser for a full-length animated feature is based on Dutch artist Martin Lodewijk's classic comics series Agent 327. The Blender Animation Studio is currently developing the story and seeks for funding to bring this adventurous comedy animation film to an international audience. More information: https://agent327.com Entirely made in Blender, released as Creative Commons for Blender Cloud subscribers. Join https://cloud.blender.org today, get 10 years of film production history, tutorials, and help us making more!",
      "releaseYear": 2018,
      "runtimeMinutes": 4,
      "language": "en",
      "posterUrl": "https://sepiasearch.org/images-proxy/2B2qoZ5uZh2mWEr_AaShYA/aHR0cHM6Ly92aWRlby5ibGVuZGVyLm9yZy9sYXp5LXN0YXRpYy90aHVtYm5haWxzLzI2NGZmNzYwLTgwM2UtNDMwZS04ZDgxLTE1NjQ4ZTkwNDE4My5qcGc",
      "backdropUrl": "https://sepiasearch.org/images-proxy/2B2qoZ5uZh2mWEr_AaShYA/aHR0cHM6Ly92aWRlby5ibGVuZGVyLm9yZy9sYXp5LXN0YXRpYy90aHVtYm5haWxzLzI2NGZmNzYwLTgwM2UtNDMwZS04ZDgxLTE1NjQ4ZTkwNDE4My5qcGc",
      "rating": 7.5,
      "genres": [
        "Animation",
        "Documentary",
        "Comedy"
      ],
      "streamUrl": "https://video.blender.org/object-storage/web_videos/264ff760-803e-430e-8d81-15648e904183-804.mp4",
      "format": "mp4",
      "qualityLabel": "720p",
      "fileSizeBytes": 44488699,
      "durationSeconds": 231,
      "subtitleUrl": null,
      "attributionText": "PeerTube (video.blender.org) Open Stream"
    },
    {
      "externalRef": "peertube:video.blender.org:23f3ef79-15dc-44c5-aa45-cf92e78a4509",
      "sourceSite": "PeerTube Cinema",
      "title": "Caminandes 3: Llamigos - Funny 3D Animated Short",
      "overview": "In this episode of the Caminandes cartoon series we get to know our hero Koro even better! It's winter in Patagonia, food is getting scarce. Koro the Llama engages with Oti the pesky penguin in an epic fight over that last tasty berry. This short 'Free Culture' animation film was made with the free 3D software Blender and funded by the subscribers of the Blender Cloud platform. Already since 2007, Blender Institute successfully combines film and media production with improving a free and open source 3D creation pipeline. Currently a lot of extra material and tutorials is being produced, to sha",
      "releaseYear": 2018,
      "runtimeMinutes": 3,
      "language": "en",
      "posterUrl": "https://sepiasearch.org/images-proxy/vbpT1jSwmMuWcmNTtfS6GQ/aHR0cHM6Ly92aWRlby5ibGVuZGVyLm9yZy9sYXp5LXN0YXRpYy90aHVtYm5haWxzLzIzZjNlZjc5LTE1ZGMtNDRjNS1hYTQ1LWNmOTJlNzhhNDUwOS5qcGc",
      "backdropUrl": "https://sepiasearch.org/images-proxy/vbpT1jSwmMuWcmNTtfS6GQ/aHR0cHM6Ly92aWRlby5ibGVuZGVyLm9yZy9sYXp5LXN0YXRpYy90aHVtYm5haWxzLzIzZjNlZjc5LTE1ZGMtNDRjNS1hYTQ1LWNmOTJlNzhhNDUwOS5qcGc",
      "rating": 7.5,
      "genres": [
        "Animation"
      ],
      "streamUrl": "https://video.blender.org/object-storage/web_videos/23f3ef79-15dc-44c5-aa45-cf92e78a4509-1080.mp4",
      "format": "mp4",
      "qualityLabel": "720p",
      "fileSizeBytes": 50940366,
      "durationSeconds": 150,
      "subtitleUrl": null,
      "attributionText": "PeerTube (video.blender.org) Open Stream"
    },
    {
      "externalRef": "ar-exa:AStarIsBorn1937FullHDMovie",
      "sourceSite": "Agent-Reach Exa",
      "title": "A Star Is Born (1937) high quality print : William A. Wellman",
      "overview": "Highlights: ## Video Item Preview # A Star Is Born (1937) high quality print by : William A. Wellman Publication date : 1937-04-27 Usage : Public Domain Mark 1.0 Topics : Janet Gaynor, Fredric March Language : English Item Size : 2.3G When a young actress (Janet Gaynor) arrives in Hollywood with hopes of stardom, a chance encounter places her under the wing of older actor Norman Maine (Fredric March). Adopting the stage name Vicki Lester, she co-stars with Norman in a major motion picture, but h",
      "releaseYear": null,
      "runtimeMinutes": 111,
      "language": "en",
      "posterUrl": "https://archive.org/services/img/AStarIsBorn1937FullHDMovie",
      "backdropUrl": "https://archive.org/services/img/AStarIsBorn1937FullHDMovie",
      "rating": 7.5,
      "genres": [
        "Drama"
      ],
      "streamUrl": "https://dn720203.ca.archive.org/0/items/AStarIsBorn1937FullHDMovie/A%20Star%20Is%20Born%20(1937)%20Full%20HD%20Movie.mp4",
      "format": "mp4",
      "qualityLabel": "720p",
      "fileSizeBytes": 689843769,
      "durationSeconds": 6658,
      "subtitleUrl": null,
      "attributionText": "Agent-Reach Exa / Internet Archive (Public Domain)"
    },
    {
      "externalRef": "ar-exa:cnmps",
      "sourceSite": "Agent-Reach Exa",
      "title": "Cinema",
      "overview": "Highlights: ## Video Item Preview # Cinema Topics : cinema, collection, films, film, movie, movies, archive Item Size : 119.2G \u{1F4E5} Downloads: https://archive.org/download/cnmps \u{1F4AC} English subtitles are available in the player by clicking CC. Some of the films have higher quality MKV files in the directory (link above). \u2666\uFE0F Latest additions: \u2666\uFE0F - Barry Lyndon (1975) - Sorcerer (1977) - The Great Gatsby (1974) Earlier: - Becket (1964) - Broken Lance (1954) - War and Peace (1965-67) - Kolberg (1945) ",
      "releaseYear": null,
      "runtimeMinutes": 136,
      "language": "en",
      "posterUrl": "https://archive.org/services/img/cnmps",
      "backdropUrl": "https://archive.org/services/img/cnmps",
      "rating": 7.5,
      "genres": [
        "Drama"
      ],
      "streamUrl": "https://dn800309.us.archive.org/0/items/cnmps/Alexander%20the%20Great%20(1956).mp4",
      "format": "mp4",
      "qualityLabel": "720p",
      "fileSizeBytes": 1741276125,
      "durationSeconds": 8152,
      "subtitleUrl": null,
      "attributionText": "Agent-Reach Exa / Internet Archive (Public Domain)"
    },
    {
      "externalRef": "ar-exa:AbrahamLincoln1930FullMovie",
      "sourceSite": "Agent-Reach Exa",
      "title": "Abraham Lincoln (1930) restored version : D.W. Griffith",
      "overview": "Highlights: ## Video Item Preview # Abraham Lincoln (1930) restored version by : D.W. Griffith Publication date : 1930-08-25 Usage : Public Domain Mark 1.0 Topics : Abraham Lincoln, D.W. Griffith, history, biography, president, Civil War Language : English Item Size : 2.4G The 16th U.S. president (Walter Huston) is portrayed as a lawyer, orator, husband and Civil War commander. Abraham Lincoln (1930) - Full Movie.ogv download 415.6M AbrahamLincoln.mp4 download",
      "releaseYear": null,
      "runtimeMinutes": 94,
      "language": "en",
      "posterUrl": "https://archive.org/services/img/AbrahamLincoln1930FullMovie",
      "backdropUrl": "https://archive.org/services/img/AbrahamLincoln1930FullMovie",
      "rating": 7.5,
      "genres": [
        "Documentary"
      ],
      "streamUrl": "https://dn711108.ca.archive.org/0/items/AbrahamLincoln1930FullMovie/Abraham%20Lincoln%20(1930)%20-%20Full%20Movie.mp4",
      "format": "mp4",
      "qualityLabel": "720p",
      "fileSizeBytes": 583330478,
      "durationSeconds": 5620,
      "subtitleUrl": null,
      "attributionText": "Agent-Reach Exa / Internet Archive (Public Domain)"
    },
    {
      "externalRef": "ar-exa:LittleLordFauntleroy1936JohnCromwellfullMovieHD",
      "sourceSite": "Agent-Reach Exa",
      "title": "Little Lord Fauntleroy (1936) HD quality print",
      "overview": "Highlights: # Little Lord Fauntleroy (1936) HD quality print by John Cromwell Publication date 1936-03-06 Usage Public Domain Mark 1.0 Topics drama, classic, family movie Language English Item Size 2.4G Young Ceddie (Freddie Bartholomew) lives with his American mother. His long-dead father was a British earl disowned by his grandfather, the Earl of Dorincourt (C. Aubrey Smith), who disapproved of all Americans. With his sons dead, the earl decides to recognize Ceddie as his heir. The stern and i",
      "releaseYear": null,
      "runtimeMinutes": 102,
      "language": "en",
      "posterUrl": "https://archive.org/services/img/LittleLordFauntleroy1936JohnCromwellfullMovieHD",
      "backdropUrl": "https://archive.org/services/img/LittleLordFauntleroy1936JohnCromwellfullMovieHD",
      "rating": 7.5,
      "genres": [
        "Drama"
      ],
      "streamUrl": "https://dn710300.ca.archive.org/0/items/LittleLordFauntleroy1936JohnCromwellfullMovieHD/Little%20Lord%20Fauntleroy%20(1936)%20-%20John%20Cromwell%20(full%20movie%20HD).mp4",
      "format": "mp4",
      "qualityLabel": "720p",
      "fileSizeBytes": 632947810,
      "durationSeconds": 6095,
      "subtitleUrl": null,
      "attributionText": "Agent-Reach Exa / Internet Archive (Public Domain)"
    },
    {
      "externalRef": "ar-exa:the.-hunchback.of.-notre.-dame.-1923",
      "sourceSite": "Agent-Reach Exa",
      "title": "The Hunchback of Notre Dame (1923) : Wallace Worsley, Edward T. Lowe, Jr, Perley Poore Sheehan",
      "overview": "Highlights: The Hunchback of Notre Dame (1923) : Wallace Worsley, Edward T. Lowe, Jr, Perley Poore Sheehan : Free Download, Borrow, and Streaming : Internet Archive by : Wallace Worsley, Edward T. Lowe, Jr, Perley Poore Sheehan Publication date : 1923-09-02 Usage : Public Domain Mark 1.0 Topics : Film, Silent, Romance, Drama, Tragedy Language : English Item Size : 8.1G I've been researching newly public domain films from 1929 and earlier, so I'm uploading the best possible copies that I can find",
      "releaseYear": null,
      "runtimeMinutes": 101,
      "language": "en",
      "posterUrl": "https://archive.org/services/img/the.-hunchback.of.-notre.-dame.-1923",
      "backdropUrl": "https://archive.org/services/img/the.-hunchback.of.-notre.-dame.-1923",
      "rating": 7.5,
      "genres": [
        "Drama"
      ],
      "streamUrl": "https://dn711508.ca.archive.org/0/items/the.-hunchback.of.-notre.-dame.-1923/The.Hunchback.of.Notre.Dame.1923.RM4k.Kino.Lorber.1080p.BluRay.x265.hevc.10bit.AAC.2.0.commentary-HeVK.mp4",
      "format": "mp4",
      "qualityLabel": "720p",
      "fileSizeBytes": 607392397,
      "durationSeconds": 6039,
      "subtitleUrl": null,
      "attributionText": "Agent-Reach Exa / Internet Archive (Public Domain)"
    },
    {
      "externalRef": "ar-exa:laura-1944-nr",
      "sourceSite": "Agent-Reach Exa",
      "title": "Film-Noir",
      "overview": "Highlights: Film-Noir : Free Download, Borrow, and Streaming : Internet Archive Film-Noir Classics from the 40's & 50's. Gilda (1946)(NR).ia.mp4 download 878.6M Kiss Of Death (1947)(NR).ia.mp4 download Laura (1944)(NR).ia.mp4 download 899.4M Mildred Pierce (1945)(NR).ia.mp4 download 744.4M Night Of The Hunter, The (1955)(NR).ia.mp4 download 562.5M Notorious (1946)(NR).ia.mp4 download 598.1M Shadow of a Doubt (1943)(NR).ia.mp4 download Suspect, The (1944)(NR).ia.mp4 download Touch Of Evil (1958) ",
      "releaseYear": null,
      "runtimeMinutes": 89,
      "language": "en",
      "posterUrl": "https://archive.org/services/img/laura-1944-nr",
      "backdropUrl": "https://archive.org/services/img/laura-1944-nr",
      "rating": 7.5,
      "genres": [
        "Thriller",
        "Drama"
      ],
      "streamUrl": "https://dn710202.ca.archive.org/0/items/laura-1944-nr/Big%20Heat%2C%20The%20(1953)(NR).mp4",
      "format": "mp4",
      "qualityLabel": "720p",
      "fileSizeBytes": 1627981988,
      "durationSeconds": 5361,
      "subtitleUrl": null,
      "attributionText": "Agent-Reach Exa / Internet Archive (Public Domain)"
    },
    {
      "externalRef": "ar-jina:Lbines-RetroVisionTheaterPresentsAMatterOfLifeAndDeath502",
      "sourceSite": "Agent-Reach Jina",
      "title": "Lbines RetroVisionTheaterPresentsAMatterOfLifeAndDeath502",
      "overview": "Public-domain film archived at Internet Archive.",
      "releaseYear": null,
      "runtimeMinutes": 105,
      "language": "en",
      "posterUrl": "https://archive.org/services/img/Lbines-RetroVisionTheaterPresentsAMatterOfLifeAndDeath502",
      "backdropUrl": "https://archive.org/services/img/Lbines-RetroVisionTheaterPresentsAMatterOfLifeAndDeath502",
      "rating": 7.5,
      "genres": [
        "Drama"
      ],
      "streamUrl": "https://dn600309.us.archive.org/0/items/Lbines-RetroVisionTheaterPresentsAMatterOfLifeAndDeath502/Lbines-RetroVisionTheaterPresentsAMatterOfLifeAndDeath502_512kb.mp4",
      "format": "mp4",
      "qualityLabel": "720p",
      "fileSizeBytes": 453644865,
      "durationSeconds": 6286,
      "subtitleUrl": null,
      "attributionText": "Agent-Reach Jina Reader / Public Domain Film Directory"
    },
    {
      "externalRef": "ar-jina:angel_on_my_shoulder",
      "sourceSite": "Agent-Reach Jina",
      "title": "angel on my shoulder",
      "overview": "Public-domain film archived at Internet Archive.",
      "releaseYear": null,
      "runtimeMinutes": 101,
      "language": "en",
      "posterUrl": "https://archive.org/services/img/angel_on_my_shoulder",
      "backdropUrl": "https://archive.org/services/img/angel_on_my_shoulder",
      "rating": 7.5,
      "genres": [
        "Drama"
      ],
      "streamUrl": "https://dn720006.ca.archive.org/0/items/angel_on_my_shoulder/angel_on_my_shoulder.mp4",
      "format": "mp4",
      "qualityLabel": "720p",
      "fileSizeBytes": 633418199,
      "durationSeconds": 6081,
      "subtitleUrl": null,
      "attributionText": "Agent-Reach Jina Reader / Public Domain Film Directory"
    },
    {
      "externalRef": "ar-jina:BeckySharp1935",
      "sourceSite": "Agent-Reach Jina",
      "title": "BeckySharp1935",
      "overview": "Public-domain film archived at Internet Archive.",
      "releaseYear": null,
      "runtimeMinutes": 83,
      "language": "en",
      "posterUrl": "https://archive.org/services/img/BeckySharp1935",
      "backdropUrl": "https://archive.org/services/img/BeckySharp1935",
      "rating": 7.5,
      "genres": [
        "Drama"
      ],
      "streamUrl": "https://dn710905.ca.archive.org/0/items/BeckySharp1935/BeckySharp1935.mp4",
      "format": "mp4",
      "qualityLabel": "720p",
      "fileSizeBytes": 519030692,
      "durationSeconds": 5004,
      "subtitleUrl": null,
      "attributionText": "Agent-Reach Jina Reader / Public Domain Film Directory"
    },
    {
      "externalRef": "ar-jina:CaptainKidd_",
      "sourceSite": "Agent-Reach Jina",
      "title": "CaptainKidd ",
      "overview": "Public-domain film archived at Internet Archive.",
      "releaseYear": null,
      "runtimeMinutes": 89,
      "language": "en",
      "posterUrl": "https://archive.org/services/img/CaptainKidd_",
      "backdropUrl": "https://archive.org/services/img/CaptainKidd_",
      "rating": 7.5,
      "genres": [
        "Drama"
      ],
      "streamUrl": "https://dn710603.ca.archive.org/0/items/CaptainKidd_/CaptainKidd.mp4",
      "format": "mp4",
      "qualityLabel": "720p",
      "fileSizeBytes": 553819773,
      "durationSeconds": 5321,
      "subtitleUrl": null,
      "attributionText": "Agent-Reach Jina Reader / Public Domain Film Directory"
    },
    {
      "externalRef": "ar-jina:cold_sweat.avi",
      "sourceSite": "Agent-Reach Jina",
      "title": "cold sweat.avi",
      "overview": "Public-domain film archived at Internet Archive.",
      "releaseYear": null,
      "runtimeMinutes": 93,
      "language": "en",
      "posterUrl": "https://archive.org/services/img/cold_sweat.avi",
      "backdropUrl": "https://archive.org/services/img/cold_sweat.avi",
      "rating": 7.5,
      "genres": [
        "Drama"
      ],
      "streamUrl": "https://dn800305.us.archive.org/0/items/cold_sweat.avi/Cold_Sweat.mp4",
      "format": "mp4",
      "qualityLabel": "720p",
      "fileSizeBytes": 582128708,
      "durationSeconds": 5597,
      "subtitleUrl": null,
      "attributionText": "Agent-Reach Jina Reader / Public Domain Film Directory"
    },
    {
      "externalRef": "ia-movie:reefer_madness1938",
      "sourceSite": "Internet Archive",
      "title": "Reefer Madness",
      "overview": `Considered THE archetypal sensationalized anti-drug movie, but it's really an exploitation film made to capitalize on the hot taboo subject of marijuana use. Like many exploitation films of the time, "Reefer Madness" tried to make a quick buck off of a forbidden subject while skirting the Motion Picture Production Code of 1930. The Code forbade the portrayal of immoral acts like drug use. ( The illegal drug traffic must not be portrayed in such a way as to stimulate curiosity concerning the use of, or traffic in, such drugs; nor shall scenes be approved which show the use of illegal drugs, or `,
      "releaseYear": 1938,
      "runtimeMinutes": 68,
      "language": "en",
      "posterUrl": "https://archive.org/services/img/reefer_madness1938",
      "backdropUrl": "https://archive.org/services/img/reefer_madness1938",
      "rating": 7.5,
      "genres": [
        "Drama"
      ],
      "streamUrl": "https://dn710601.ca.archive.org/0/items/reefer_madness1938/reefer_madness1938.mp4",
      "format": "mp4",
      "qualityLabel": "720p",
      "fileSizeBytes": 426811156,
      "durationSeconds": 4098,
      "subtitleUrl": null,
      "attributionText": "Internet Archive (Public Domain / Open License)"
    },
    {
      "externalRef": "ia-movie:popeye_patriotic_popeye",
      "sourceSite": "Internet Archive",
      "title": "Patriotic Popeye",
      "overview": "Popeye's nephews want to play with fireworks on July 4th, but Popeye tries to dissuade them. They manage to light some off and get into trouble. Popeye saves the day. Animation by Tom Johnson and Frank Endres. Story by Caryl Meyer. Music by Winston Sharples. Produced in 1957.",
      "releaseYear": 1957,
      "runtimeMinutes": 6,
      "language": "en",
      "posterUrl": "https://archive.org/services/img/popeye_patriotic_popeye",
      "backdropUrl": "https://archive.org/services/img/popeye_patriotic_popeye",
      "rating": 7.5,
      "genres": [
        "Animation"
      ],
      "streamUrl": "https://dn600300.us.archive.org/0/items/popeye_patriotic_popeye/popeye_patriotic_popeye_512kb.mp4",
      "format": "mp4",
      "qualityLabel": "720p",
      "fileSizeBytes": 26402792,
      "durationSeconds": 363,
      "subtitleUrl": null,
      "attributionText": "Internet Archive (Public Domain / Open License)"
    },
    {
      "externalRef": "nasa:jsc2022m000172_Earth_in_4K_Expedition_65_Edition",
      "sourceSite": "NASA Archive",
      "title": "Earth from Space in 4K \u2013 Expedition 65 Edition",
      "overview": "The people who get to see the Earth from space marvel at its beauty, the colors, the fragility they feel about the planet 250 miles below them. Now it\u2019s your turn: this ultra-high definition video, captured during the International Space Station\u2019s Expedition 65, allows you an extended, appreciative gawk at the home planet in all its glory. Hit play, and go into orbit mode. This footage was shot from the International Space Station between April 17, 2021 \u2013 Oct. 17, 2021. _______________________________________ FOLLOW THE SPACE STATION! Twitter: https://twitter.com/Space_Station Facebook: https:",
      "releaseYear": 2022,
      "runtimeMinutes": 12,
      "language": "en",
      "posterUrl": "https://images-assets.nasa.gov/video/jsc2022m000172_Earth_in_4K_Expedition_65_Edition/jsc2022m000172_Earth_in_4K_Expedition_65_Edition~large.jpg",
      "backdropUrl": "https://images-assets.nasa.gov/video/jsc2022m000172_Earth_in_4K_Expedition_65_Edition/jsc2022m000172_Earth_in_4K_Expedition_65_Edition~large.jpg",
      "rating": 8,
      "genres": [
        "Documentary",
        "Sci-Fi"
      ],
      "streamUrl": "https://images-assets.nasa.gov/video/jsc2022m000172_Earth_in_4K_Expedition_65_Edition/jsc2022m000172_Earth_in_4K_Expedition_65_Edition~medium.mp4",
      "format": "mp4",
      "qualityLabel": "720p",
      "fileSizeBytes": 888210325,
      "durationSeconds": 720,
      "subtitleUrl": null,
      "attributionText": "NASA Image & Video Library (Public Domain)"
    },
    {
      "externalRef": "peertube:peertube.european-pirates.eu:fc7bf739-214f-48f3-ab29-904ab309310c",
      "sourceSite": "PeerTube Cinema",
      "title": "Short film: Reclaim Your Face",
      "overview": 'In his latest work "Reclaim Your Face", video artist Alexander Lehmann has taken on the issues surrounding biometric surveillance practices and facial recognition. The film perfectly highlights the dangers that biometric surveillance systems pose ...',
      "releaseYear": 2023,
      "runtimeMinutes": 4,
      "language": "en",
      "posterUrl": "https://sepiasearch.org/images-proxy/feV3Ab6KqbfxX8SsJvT5fg/aHR0cHM6Ly9wZWVydHViZS5ldXJvcGVhbi1waXJhdGVzLmV1L2xhenktc3RhdGljL3RodW1ibmFpbHMvMWU0YzI4ZjktNWU5My00N2FkLWIwODQtYjQ1ODZiNTgwZmZkLmpwZw",
      "backdropUrl": "https://sepiasearch.org/images-proxy/feV3Ab6KqbfxX8SsJvT5fg/aHR0cHM6Ly9wZWVydHViZS5ldXJvcGVhbi1waXJhdGVzLmV1L2xhenktc3RhdGljL3RodW1ibmFpbHMvMWU0YzI4ZjktNWU5My00N2FkLWIwODQtYjQ1ODZiNTgwZmZkLmpwZw",
      "rating": 7.5,
      "genres": [
        "Animation"
      ],
      "streamUrl": "https://cmn-core-peertube-eupirates.fsn1.your-objectstorage.com/web-videos/6136db8d-2e75-4b9f-a819-8f84ea29b450-1080.mp4",
      "format": "mp4",
      "qualityLabel": "720p",
      "fileSizeBytes": 67392535,
      "durationSeconds": 217,
      "subtitleUrl": null,
      "attributionText": "PeerTube (peertube.european-pirates.eu) Open Stream"
    },
    {
      "externalRef": "ar-exa:dr..-cyclops.-1940",
      "sourceSite": "Agent-Reach Exa",
      "title": "Dr. Cyclops (1940) : Ernest B. Schoedsack",
      "overview": 'Highlights: Dr. Cyclops (1940) : Ernest B. Schoedsack : Free Download, Borrow, and Streaming : Internet Archive by : Ernest B. Schoedsack Publication date : 1940 Usage : Public Domain Mark 1.0 Topics : science fiction, scifi, horror, mad scientist Language : English Item Size : 1.3G "Dr. Cyclops" is a 1940 American science fiction horror film directed by Ernest B. Schoedsack, known for being the first horror film made in full three-strip Technicolor. It follows the story of Dr. Alexander Thorkel',
      "releaseYear": null,
      "runtimeMinutes": 77,
      "language": "en",
      "posterUrl": "https://archive.org/services/img/dr..-cyclops.-1940",
      "backdropUrl": "https://archive.org/services/img/dr..-cyclops.-1940",
      "rating": 7.5,
      "genres": [
        "Sci-Fi",
        "Thriller",
        "Documentary"
      ],
      "streamUrl": "https://ia800601.us.archive.org/12/items/dr..-cyclops.-1940/Dr.%20Cyclops%20(1940)/mp4/Dr..Cyclops.1940.mp4",
      "format": "mp4",
      "qualityLabel": "720p",
      "fileSizeBytes": 1374009240,
      "durationSeconds": 4610,
      "subtitleUrl": null,
      "attributionText": "Agent-Reach Exa / Internet Archive (Public Domain)"
    },
    {
      "externalRef": "ar-exa:Night.Of.The.Living.Dead_1080p",
      "sourceSite": "Agent-Reach Exa",
      "title": "Night of the Living Dead : Russell W. Streiner, Karl Hardman",
      "overview": 'Highlights: ## Video Item Preview # Night of the Living Dead by : George A. Romero Publication date : 1968 Usage : Public Domain Topics : Feature Films, Night of the Living Dead, George Romero, horror, science fiction, zombie, classic, public domain, hd, 1080p, 720p, iPod, iPhone, PS3, PSP, pdmovies Publisher : Image Ten Language : English Rights : Public Domain Item Size : 58.0G This is the full 1080p Blu-Ray rip (m2ts) of "Night of the Living Dead" (IMDB) as well as other versions derived from',
      "releaseYear": null,
      "runtimeMinutes": 96,
      "language": "en",
      "posterUrl": "https://archive.org/services/img/Night.Of.The.Living.Dead_1080p",
      "backdropUrl": "https://archive.org/services/img/Night.Of.The.Living.Dead_1080p",
      "rating": 7.5,
      "genres": [
        "Sci-Fi",
        "Thriller",
        "Documentary"
      ],
      "streamUrl": "https://dn711006.ca.archive.org/0/items/Night.Of.The.Living.Dead_1080p/NightOfTheLivingDead.mp4",
      "format": "mp4",
      "qualityLabel": "720p",
      "fileSizeBytes": 596808390,
      "durationSeconds": 5753,
      "subtitleUrl": null,
      "attributionText": "Agent-Reach Exa / Internet Archive (Public Domain)"
    },
    {
      "externalRef": "ar-exa:frankenstein.-1931",
      "sourceSite": "Agent-Reach Exa",
      "title": "Frankenstein (1931) : James Whale",
      "overview": "Highlights: Frankenstein (1931) : James Whale : Free Download, Borrow, and Streaming : Internet Archive ## Video Item Preview # Frankenstein (1931) by : James Whale Publication date : 1931 Usage : Public Domain Mark 1.0 Topics : science fiction, gothic, horror, film, Boris Karloff Language : English Item Size : 579.6M Frankenstein is a 1931 American pre-Code science fiction gothic horror film directed by James Whale, produced by Carl Laemmle Jr., and adapted from the 1927 play Frankenstein: An A",
      "releaseYear": null,
      "runtimeMinutes": 70,
      "language": "en",
      "posterUrl": "https://archive.org/services/img/frankenstein.-1931",
      "backdropUrl": "https://archive.org/services/img/frankenstein.-1931",
      "rating": 7.5,
      "genres": [
        "Sci-Fi",
        "Thriller",
        "Documentary"
      ],
      "streamUrl": "https://ia800106.us.archive.org/6/items/frankenstein.-1931/Frankenstein%20(1931)/Frankenstein.1931.mp4",
      "format": "mp4",
      "qualityLabel": "720p",
      "fileSizeBytes": 604710753,
      "durationSeconds": 4212,
      "subtitleUrl": null,
      "attributionText": "Agent-Reach Exa / Internet Archive (Public Domain)"
    },
    {
      "externalRef": "ar-exa:TheDayOfTheTriffids",
      "sourceSite": "Agent-Reach Exa",
      "title": "The Day of the Triffids : Bernard Glasser (uncredited)",
      "overview": `Highlights: ## Video Item Preview # The Day of the Triffids by : Bernard Glasser (uncredited) Usage : Public Domain Mark 1.0 Topics : sci fi, horror, alien invasions, carnivorous plants, mass blindness, Howard Keel, Nicole Maurly, Janette Scott, Janina Faye, Kieron Moore Publisher : Security Pictures Ltd Item Size : 1.4G Entertaining British sci fi adventure about killer plants from outer space. Loosely adapted from John Wyndham's novel, "Day of the Triffids." Remade twice including a TV mini se`,
      "releaseYear": null,
      "runtimeMinutes": 94,
      "language": "en",
      "posterUrl": "https://archive.org/services/img/TheDayOfTheTriffids",
      "backdropUrl": "https://archive.org/services/img/TheDayOfTheTriffids",
      "rating": 7.5,
      "genres": [
        "Sci-Fi",
        "Thriller"
      ],
      "streamUrl": "https://dn710705.ca.archive.org/0/items/TheDayOfTheTriffids/TheDayOfTheTriffids.mp4",
      "format": "mp4",
      "qualityLabel": "720p",
      "fileSizeBytes": 976368613,
      "durationSeconds": 5650,
      "subtitleUrl": null,
      "attributionText": "Agent-Reach Exa / Internet Archive (Public Domain)"
    },
    {
      "externalRef": "ar-exa:TheBrainThatWouldntDie_165",
      "sourceSite": "Agent-Reach Exa",
      "title": "The Brain That Wouldn't Die : Writers: Rex Carlton original story and Joseph Green original story",
      "overview": "Highlights: ## Video Item Preview # The Brain That Wouldn't Die by : Writers: Rex Carlton original story and Joseph Green original story Publication date : 1962 Usage : Public Domain Mark 1.0 Topics : The Brain That Wouldn't Die, B Movie, Horror, Sci Fi, Stars Jason Evers, Virginia Leith and Leslie Daniels Rights : This film is in the Public Domain but someone will claim some of the music! Item Size : 1.7G The Brain That Wouldn't Die - Full Version (1962) Dr. Bill Cortner has been performing exp",
      "releaseYear": null,
      "runtimeMinutes": 83,
      "language": "en",
      "posterUrl": "https://archive.org/services/img/TheBrainThatWouldntDie_165",
      "backdropUrl": "https://archive.org/services/img/TheBrainThatWouldntDie_165",
      "rating": 7.5,
      "genres": [
        "Thriller"
      ],
      "streamUrl": "https://dn801209.us.archive.org/0/items/TheBrainThatWouldntDie_165/TheBrainThatWouldNotDie1962.mp4",
      "format": "mp4",
      "qualityLabel": "720p",
      "fileSizeBytes": 516699425,
      "durationSeconds": 4977,
      "subtitleUrl": null,
      "attributionText": "Agent-Reach Exa / Internet Archive (Public Domain)"
    },
    {
      "externalRef": "ar-exa:the-terminator-1984_202206",
      "sourceSite": "Agent-Reach Exa",
      "title": "The Terminator (Full 1988 HBO Video VHS) : Hemdale Pictures",
      "overview": "Highlights: ## Video Item Preview # The Terminator (Full 1988 HBO Video VHS) by : Hemdale Pictures Publication date : 1989-10-18 Usage : Public Domain Mark 1.0 Topics : Arnold Schwarzenegger, Linda Hamilton, James Cameron Language : English Item Size : 5.5G In the year of darkness, 2029, the rulers of this planet devise the ultimate plan. They will reshape the Future by changing the Past. The plan requires something that feels no pity. No pain. No fear. They create the Terminator. A brilliant fl",
      "releaseYear": null,
      "runtimeMinutes": 103,
      "language": "en",
      "posterUrl": "https://archive.org/services/img/the-terminator-1984_202206",
      "backdropUrl": "https://archive.org/services/img/the-terminator-1984_202206",
      "rating": 7.5,
      "genres": [
        "Sci-Fi"
      ],
      "streamUrl": "https://dn720206.ca.archive.org/0/items/the-terminator-1984_202206/The%20Terminator%20(1984).mp4",
      "format": "mp4",
      "qualityLabel": "720p",
      "fileSizeBytes": 2957026635,
      "durationSeconds": 6188,
      "subtitleUrl": null,
      "attributionText": "Agent-Reach Exa / Internet Archive (Public Domain)"
    },
    {
      "externalRef": "ia-movie:BloodyPitOfHorror",
      "sourceSite": "Internet Archive",
      "title": "Bloody Pit of Horror",
      "overview": "A group of models and cameramen go to a castle to shoot covers for horror novels where they're captured and tortured by the castle's owner, the Crimson Executioner. Find out more about this film on it's IMDB page .",
      "releaseYear": 1965,
      "runtimeMinutes": 82,
      "language": "english",
      "posterUrl": "https://archive.org/services/img/BloodyPitOfHorror",
      "backdropUrl": "https://archive.org/services/img/BloodyPitOfHorror",
      "rating": 7.5,
      "genres": [
        "Thriller"
      ],
      "streamUrl": "https://dn710804.ca.archive.org/0/items/BloodyPitOfHorror/BloodyPitOfHorror.mp4",
      "format": "mp4",
      "qualityLabel": "720p",
      "fileSizeBytes": 515381078,
      "durationSeconds": 4944,
      "subtitleUrl": null,
      "attributionText": "Internet Archive (Public Domain / Open License)"
    },
    {
      "externalRef": "ia-movie:abraham_lincoln",
      "sourceSite": "Internet Archive",
      "title": "Abraham Lincoln",
      "overview": "A biography of the beloved United States president by D. W. Griffith. You can find more information regarding this film on its IMDb page .",
      "releaseYear": 1930,
      "runtimeMinutes": 85,
      "language": "en",
      "posterUrl": "https://archive.org/services/img/abraham_lincoln",
      "backdropUrl": "https://archive.org/services/img/abraham_lincoln",
      "rating": 7.5,
      "genres": [
        "Drama"
      ],
      "streamUrl": "https://dn711301.ca.archive.org/0/items/abraham_lincoln/abraham_lincoln.mp4",
      "format": "mp4",
      "qualityLabel": "720p",
      "fileSizeBytes": 528749539,
      "durationSeconds": 5080,
      "subtitleUrl": null,
      "attributionText": "Internet Archive (Public Domain / Open License)"
    },
    {
      "externalRef": "ia-movie:DiaryofaNudist",
      "sourceSite": "Internet Archive",
      "title": "Diary of a Nudist",
      "overview": "The Film follows a reporter (Davee Decker) as she infiltrates a nudist colony in the hopes of exposing its immoral ways. However, once there, she finds herself enjoying it a little bit more than she anticipated. This Film was extremely controversial in 1961 today, films like this are considered to be curiosity pieces.",
      "releaseYear": 1961,
      "runtimeMinutes": 71,
      "language": "en",
      "posterUrl": "https://archive.org/services/img/DiaryofaNudist",
      "backdropUrl": "https://archive.org/services/img/DiaryofaNudist",
      "rating": 7.5,
      "genres": [
        "Drama"
      ],
      "streamUrl": "https://dn710304.ca.archive.org/0/items/DiaryofaNudist/DiaryofaNudist.mp4",
      "format": "mp4",
      "qualityLabel": "720p",
      "fileSizeBytes": 446745759,
      "durationSeconds": 4290,
      "subtitleUrl": null,
      "attributionText": "Internet Archive (Public Domain / Open License)"
    },
    {
      "externalRef": "gh-pd:ElephantsDream",
      "sourceSite": "GitHub Public Domain Index",
      "title": "Elephants Dream",
      "overview": "Curated public-domain feature from Public Domain Free IMDb & Internet Archive.",
      "releaseYear": 2006,
      "runtimeMinutes": 11,
      "language": "en",
      "posterUrl": "https://archive.org/services/img/ElephantsDream",
      "backdropUrl": "https://archive.org/services/img/ElephantsDream",
      "rating": 7.5,
      "genres": [
        "Drama"
      ],
      "streamUrl": "https://dn720706.ca.archive.org/0/items/ElephantsDream/ed_1024.mp4",
      "format": "mp4",
      "qualityLabel": "720p",
      "fileSizeBytes": 67835590,
      "durationSeconds": 654,
      "subtitleUrl": null,
      "attributionText": "Public Domain Free IMDb / Internet Archive"
    },
    {
      "externalRef": "nasa:GSFC_NSL_Ep41_Webb",
      "sourceSite": "NASA Archive",
      "title": "NASA Science Live: What\u2019s Next for the James Webb Space Telescope? [Episode 41]",
      "overview": "The past month has been very exciting for NASA\u2019s James Webb Space Telescope \u2014 from launch in tropical French Guiana, to the two-week unfolding of this intricately-packed telescope, the observatory has gone through a huge transformation in space. What is next for Webb as it cools down over the next 5 months and looks to #UnfoldTheUniverse? Join mission experts as they explain Webb\u2019s journey and answer questions from the public.",
      "releaseYear": 2022,
      "runtimeMinutes": 12,
      "language": "en",
      "posterUrl": "https://images-assets.nasa.gov/video/GSFC_NSL_Ep41_Webb/GSFC_NSL_Ep41_Webb~large.jpg",
      "backdropUrl": "https://images-assets.nasa.gov/video/GSFC_NSL_Ep41_Webb/GSFC_NSL_Ep41_Webb~large.jpg",
      "rating": 8,
      "genres": [
        "Documentary",
        "Sci-Fi"
      ],
      "streamUrl": "https://images-assets.nasa.gov/video/GSFC_NSL_Ep41_Webb/GSFC_NSL_Ep41_Webb~medium.mp4",
      "format": "mp4",
      "qualityLabel": "720p",
      "fileSizeBytes": 967867767,
      "durationSeconds": 720,
      "subtitleUrl": null,
      "attributionText": "NASA Image & Video Library (Public Domain)"
    },
    {
      "externalRef": "nasa:Opening Remarks James Webb Space Telescopes Firt Full Color Images and Data",
      "sourceSite": "NASA Archive",
      "title": "Opening Remarks: James Webb Space Telescope's First Full-Color Images and Data",
      "overview": "Members of leadership from NASA, ESA (European Space Agency) and CSA (Canadian Space Agency), and other partners shared opening remarks prior to the release of the first full-color images from the James Webb Space Telescope on July 12, 2022. Webb is the biggest telescope ever launched into space. It will unlock mysteries in our solar system, look beyond distant worlds around other stars, and probe the mysterious structures and origins of our universe and our place in it.",
      "releaseYear": 2022,
      "runtimeMinutes": 12,
      "language": "en",
      "posterUrl": "https://images-assets.nasa.gov/video/Opening Remarks James Webb Space Telescopes Firt Full Color Images and Data/Opening Remarks James Webb Space Telescopes Firt Full Color Images and Data~large.jpg",
      "backdropUrl": "https://images-assets.nasa.gov/video/Opening Remarks James Webb Space Telescopes Firt Full Color Images and Data/Opening Remarks James Webb Space Telescopes Firt Full Color Images and Data~large.jpg",
      "rating": 8,
      "genres": [
        "Documentary",
        "Sci-Fi"
      ],
      "streamUrl": "https://images-assets.nasa.gov/video/Opening%20Remarks%20James%20Webb%20Space%20Telescopes%20Firt%20Full%20Color%20Images%20and%20Data/Opening%20Remarks%20James%20Webb%20Space%20Telescopes%20Firt%20Full%20Color%20Images%20and%20Data~medium.mp4",
      "format": "mp4",
      "qualityLabel": "720p",
      "fileSizeBytes": 648617209,
      "durationSeconds": 720,
      "subtitleUrl": null,
      "attributionText": "NASA Image & Video Library (Public Domain)"
    },
    {
      "externalRef": "peertube:pablo.tube:b7f31ce1-5242-4f83-87cf-bc2de3cb24ca",
      "sourceSite": "PeerTube Cinema",
      "title": "Solaris",
      "overview": "*Solaris* is a haunting Soviet science fiction film that explores memory, grief, love, and the limits of human understanding. Set aboard a space station orbiting the mysterious ocean planet Solaris, the story follows psychologist Kris Kelvin as he...",
      "releaseYear": 2026,
      "runtimeMinutes": 167,
      "language": "en",
      "posterUrl": "https://sepiasearch.org/images-proxy/t-IBRTphAs4K-Taz8thGBw/aHR0cHM6Ly9wYWJsby50dWJlL2xhenktc3RhdGljL3RodW1ibmFpbHMvYzQ2OWQ0MTMtYWYwYy00OGM5LWE4YWUtNDVhZjE1ODQ5NjUyLmpwZw",
      "backdropUrl": "https://sepiasearch.org/images-proxy/t-IBRTphAs4K-Taz8thGBw/aHR0cHM6Ly9wYWJsby50dWJlL2xhenktc3RhdGljL3RodW1ibmFpbHMvYzQ2OWQ0MTMtYWYwYy00OGM5LWE4YWUtNDVhZjE1ODQ5NjUyLmpwZw",
      "rating": 7.5,
      "genres": [
        "Sci-Fi",
        "Documentary"
      ],
      "streamUrl": "https://eu2.contabostorage.com/2939120924a74551b51454262f68aedf:pablotube/web-videos/acd60d58-61e1-479c-9808-5876afeb72e5-0.mp4",
      "format": "mp4",
      "qualityLabel": "720p",
      "fileSizeBytes": 118968844,
      "durationSeconds": 10014,
      "subtitleUrl": null,
      "attributionText": "PeerTube (pablo.tube) Open Stream"
    },
    {
      "externalRef": "ar-exa:laura_202003",
      "sourceSite": "Agent-Reach Exa",
      "title": "Laura (1944) Dir: Otto Preminger, Starring Gene Tierney, Dana Andrews, Clifton Webb, Vincent Price, Judith Anderson.",
      "overview": "Highlights: Laura (1944) Dir: Otto Preminger, Starring Gene Tierney, Dana Andrews, Clifton Webb, Vincent Price, Judith Anderson. : Free Download, Borrow, and Streaming : Internet Archive ## Video Item Preview Publication date : 1944 Topics : Film Noir, Otto Preminger, Gene Tierney, Dana Andrews, Clifton Webb, Vincent Price, Judith Anderson, 1940s, Mystery, Classsics, Drama, Crime, Black & White Item Size : 520.1M Laura is a 1944 American film noir produced and directed by Otto Preminger. It star",
      "releaseYear": null,
      "runtimeMinutes": 87,
      "language": "en",
      "posterUrl": "https://archive.org/services/img/laura_202003",
      "backdropUrl": "https://archive.org/services/img/laura_202003",
      "rating": 7.5,
      "genres": [
        "Drama"
      ],
      "streamUrl": "https://dn710300.ca.archive.org/0/items/laura_202003/Laura.mp4",
      "format": "mp4",
      "qualityLabel": "720p",
      "fileSizeBytes": 542407872,
      "durationSeconds": 5227,
      "subtitleUrl": null,
      "attributionText": "Agent-Reach Exa / Internet Archive (Public Domain)"
    },
    {
      "externalRef": "ar-exa:spellbound1945_202001",
      "sourceSite": "Agent-Reach Exa",
      "title": "Spellbound (1945) Director: Alfred Hitchcock Starring Ingrid Bergman, Gregory Peck - Film Noir",
      "overview": "Highlights: ## Video Item Preview # Spellbound (1945) Director: Alfred Hitchcock Starring Ingrid Bergman, Gregory Peck - Film Noir Publication date : 1945 Topics : Alfred Hitchcock, Ingrid Bergman, Gregory Peck, 1940s, Film Noir Full Movies, Film Noir, Drama, Crime, Classics, Mystery, Thrillers, Black & White, FN01R Item Size : 432.2M Spellbound is a 1945 American film noir psychological mystery thriller film directed by Alfred Hitchcock. The film stars Ingrid Bergman, Gregory Peck, Michael Chek",
      "releaseYear": null,
      "runtimeMinutes": 111,
      "language": "en",
      "posterUrl": "https://archive.org/services/img/spellbound1945_202001",
      "backdropUrl": "https://archive.org/services/img/spellbound1945_202001",
      "rating": 7.5,
      "genres": [
        "Drama"
      ],
      "streamUrl": "https://dn790003.ca.archive.org/0/items/spellbound1945_202001/Spellbound%20(1945%2C%20USA)%20Director%20Alfred%20Hitchcock%20Starring%20Ingrid%20Bergman%2C%20Gregory%20Peck%20-%20Film%20Noir.mp4",
      "format": "mp4",
      "qualityLabel": "720p",
      "fileSizeBytes": 449494872,
      "durationSeconds": 6669,
      "subtitleUrl": null,
      "attributionText": "Agent-Reach Exa / Internet Archive (Public Domain)"
    },
    {
      "externalRef": "ar-exa:thekillers1946usafeaturingburtlancasteravagardneredmondobrienfilmnoirfullmovie_202001",
      "sourceSite": "Agent-Reach Exa",
      "title": "The Killers (1946) Burt Lancaster, Ava Gardner, Edmond O' Brien - Film Noir Full Movie",
      "overview": "Highlights: The Killers (1946) Burt Lancaster, Ava Gardner, Edmond O' Brien - Film Noir Full Movie : Free Download, Borrow, and Streaming : Internet Archive ## Video Item Preview Publication date : 1946 Topics : Robert Siodmak, Burt Lancaster, Ava Gardner, Edmond O'Brien, Sam Levene, William Conrad, 1940s, Film Noir Full Movies, Film Noir, Drama, Crime, Classics, Mystery, Thrillers, Black & White, FN01R Item Size : 425.8M The Killers (also known as A Man Alone) is a 1946 American film noir direc",
      "releaseYear": null,
      "runtimeMinutes": 102,
      "language": "en",
      "posterUrl": "https://archive.org/services/img/thekillers1946usafeaturingburtlancasteravagardneredmondobrienfilmnoirfullmovie_202001",
      "backdropUrl": "https://archive.org/services/img/thekillers1946usafeaturingburtlancasteravagardneredmondobrienfilmnoirfullmovie_202001",
      "rating": 7.5,
      "genres": [
        "Drama"
      ],
      "streamUrl": "https://dn720209.ca.archive.org/0/items/thekillers1946usafeaturingburtlancasteravagardneredmondobrienfilmnoirfullmovie_202001/The%20Killers%20(1946%2C%20USA)%20Featuring%20Burt%20Lancaster%2C%20Ava%20Gardner%2C%20Edmond%20O'Brien%20-%20Film%20Noir%20Full%20Movie.mp4",
      "format": "mp4",
      "qualityLabel": "720p",
      "fileSizeBytes": 442089550,
      "durationSeconds": 6144,
      "subtitleUrl": null,
      "attributionText": "Agent-Reach Exa / Internet Archive (Public Domain)"
    },
    {
      "externalRef": "ar-exa:detective-story-1951",
      "sourceSite": "Agent-Reach Exa",
      "title": "Detective Story (1951) Kirk Douglas, Eleanor Parker, William Bendix, Cathy O'Donnell, George Macready",
      "overview": "Highlights: Detective Story (1951) Kirk Douglas, Eleanor Parker, William Bendix, Cathy O'Donnell, George Macready : Free Download, Borrow, and Streaming : Internet Archive Publication date : 1951 Topics : William Wyler, Kirk Douglas, Eleanor Parker, William Bendix, Cathy O'Donnell, George Macready, Lee Grant, Film Noir, Full Movie Item Size : 955.1M Detective Story is a 1951 American film noir directed by William Wyle. It features Kirk Douglas, Eleanor Parker, William Bendix, Cathy O'Donnell, an",
      "releaseYear": null,
      "runtimeMinutes": 103,
      "language": "en",
      "posterUrl": "https://archive.org/services/img/detective-story-1951",
      "backdropUrl": "https://archive.org/services/img/detective-story-1951",
      "rating": 7.5,
      "genres": [
        "Drama"
      ],
      "streamUrl": "https://dn720402.ca.archive.org/0/items/detective-story-1951/Detective%20Story%20(1951)%20%20Kirk%20Douglas%2C%20Eleanor%20Parker%2C%20William%20Bendix_x264.mp4",
      "format": "mp4",
      "qualityLabel": "720p",
      "fileSizeBytes": 499183794,
      "durationSeconds": 6200,
      "subtitleUrl": null,
      "attributionText": "Agent-Reach Exa / Internet Archive (Public Domain)"
    },
    {
      "externalRef": "ar-exa:awomansvengeance1948usafeaturingcharlesboyerannblythjessicatandyfilmnoir",
      "sourceSite": "Agent-Reach Exa",
      "title": "A Woman's Vengeance (1948) Charles Boyer, Ann Blyth, Jessica Tandy - Film Noir Full Movie",
      "overview": "Highlights: A Woman's Vengeance (1948) Charles Boyer, Ann Blyth, Jessica Tandy - Film Noir Full Movie : Free Download, Borrow, and Streaming : Internet Archive ## Video Item Preview Publication date : 1948 Topics : Zolt\xE1n Korda, Charles Boyer, Ann Blyth, Jessica Tandy, Film Noir Full Movies, Film Noir, Drama, Crime, Classics, Mystery, Thrillers, Black & White, 1940s, FN01R Item Size : 239.3M A Woman's Vengeance is a 1948 American film noir drama mystery film directed by Zolt\xE1n Korda and starring",
      "releaseYear": null,
      "runtimeMinutes": 96,
      "language": "en",
      "posterUrl": "https://archive.org/services/img/awomansvengeance1948usafeaturingcharlesboyerannblythjessicatandyfilmnoir",
      "backdropUrl": "https://archive.org/services/img/awomansvengeance1948usafeaturingcharlesboyerannblythjessicatandyfilmnoir",
      "rating": 7.5,
      "genres": [
        "Drama"
      ],
      "streamUrl": "https://dn711006.ca.archive.org/0/items/awomansvengeance1948usafeaturingcharlesboyerannblythjessicatandyfilmnoir/A%20Woman's%20Vengeance%20%20(1948%2C%20USA)%20Featuring%20%20Charles%20Boyer%2C%20Ann%20Blyth%2C%20Jessica%20Tandy%20-%20Film%20Noir.mp4",
      "format": "mp4",
      "qualityLabel": "720p",
      "fileSizeBytes": 249400380,
      "durationSeconds": 5749,
      "subtitleUrl": null,
      "attributionText": "Agent-Reach Exa / Internet Archive (Public Domain)"
    },
    {
      "externalRef": "ar-exa:thewomaninthewindow1944",
      "sourceSite": "Agent-Reach Exa",
      "title": "The Woman In The Window (1944) |Fritz Lang| Edward G. Robinson, Joan Bennett, Dan Duryea - Film Noir Full Movie",
      "overview": "Highlights: The Woman In The Window (1944) |Fritz Lang| Edward G. Robinson, Joan Bennett, Dan Duryea - Film Noir Full Movie : Free Download, Borrow, and Streaming : Internet Archive ## Video Item Preview Publication date : 1944 Topics : Fritz Lang, Edward G. Robinson, Joan Bennett, Dan Duryea, 1940s, Film Noir Full Movies, Film Noir, Drama, Crime, Classics, Mystery, Thrillers, Black & White, FN01R Item Size : 280.5M The Woman in the Window is a 1944 American film noir directed by Fritz Lang and ",
      "releaseYear": null,
      "runtimeMinutes": 99,
      "language": "en",
      "posterUrl": "https://archive.org/services/img/thewomaninthewindow1944",
      "backdropUrl": "https://archive.org/services/img/thewomaninthewindow1944",
      "rating": 7.5,
      "genres": [
        "Drama"
      ],
      "streamUrl": "https://dn720703.ca.archive.org/0/items/thewomaninthewindow1944/The%20Woman%20in%20the%20Window%20(1944%2C%20USA)%20Director%20Fritz%20Lang%20Stars%20Joan%20Bennett%20-%20Film%20Noir%20Full%20Movie.mp4",
      "format": "mp4",
      "qualityLabel": "720p",
      "fileSizeBytes": 292056770,
      "durationSeconds": 5943,
      "subtitleUrl": null,
      "attributionText": "Agent-Reach Exa / Internet Archive (Public Domain)"
    },
    {
      "externalRef": "ia-movie:mclintok_widescreen",
      "sourceSite": "Internet Archive",
      "title": "McLintock!",
      "overview": "John Wayne Comedy Western filmed in widescreeen.",
      "releaseYear": 1963,
      "runtimeMinutes": 127,
      "language": "en",
      "posterUrl": "https://archive.org/services/img/mclintok_widescreen",
      "backdropUrl": "https://archive.org/services/img/mclintok_widescreen",
      "rating": 7.5,
      "genres": [
        "Comedy"
      ],
      "streamUrl": "https://dn720701.ca.archive.org/0/items/mclintok_widescreen/McLintock.mp4",
      "format": "mp4",
      "qualityLabel": "720p",
      "fileSizeBytes": 1553674262,
      "durationSeconds": 7607,
      "subtitleUrl": null,
      "attributionText": "Internet Archive (Public Domain / Open License)"
    },
    {
      "externalRef": "ia-movie:Popeye_Nearlyweds",
      "sourceSite": "Internet Archive",
      "title": "Popeye the Sailor: Nearlyweds",
      "overview": "Popeye and Olive have finally decided to get married. But that doesn't mean that Bluto is through trying to stop them. You can find more information regarding this film on its IMDb page .",
      "releaseYear": 1956,
      "runtimeMinutes": 6,
      "language": "English",
      "posterUrl": "https://archive.org/services/img/Popeye_Nearlyweds",
      "backdropUrl": "https://archive.org/services/img/Popeye_Nearlyweds",
      "rating": 7.5,
      "genres": [
        "Animation"
      ],
      "streamUrl": "https://dn600205.us.archive.org/0/items/Popeye_Nearlyweds/Popeye_Nearlyweds_512kb.mp4",
      "format": "mp4",
      "qualityLabel": "720p",
      "fileSizeBytes": 27212e3,
      "durationSeconds": 374,
      "subtitleUrl": null,
      "attributionText": "Internet Archive (Public Domain / Open License)"
    },
    {
      "externalRef": "ia-movie:my_favorite_brunette",
      "sourceSite": "Internet Archive",
      "title": "My Favorite Brunette",
      "overview": "Bob Hope comedy with Dorothy Lamour. | You can find more information regarding this film on its IMDb page .",
      "releaseYear": 1947,
      "runtimeMinutes": 87,
      "language": "en",
      "posterUrl": "https://archive.org/services/img/my_favorite_brunette",
      "backdropUrl": "https://archive.org/services/img/my_favorite_brunette",
      "rating": 7.5,
      "genres": [
        "Comedy"
      ],
      "streamUrl": "https://dn721903.ca.archive.org/0/items/my_favorite_brunette/my_favorite_brunette.mp4",
      "format": "mp4",
      "qualityLabel": "720p",
      "fileSizeBytes": 545071308,
      "durationSeconds": 5212,
      "subtitleUrl": null,
      "attributionText": "Internet Archive (Public Domain / Open License)"
    },
    {
      "externalRef": "nasa:JPL-20210610-M2020f-Mars-Report-NASAs-Perseverance-Rover-SuperCam-Instrument-June-2021",
      "sourceSite": "NASA Archive",
      "title": "Mars Report: Update on NASA\u2019s Perseverance Rover SuperCam Instrument",
      "overview": "Since landing on the Red Planet, NASA's Mars 2020 Perseverance rover has been hard at work analyzing rocks and soil on the floor of Jezero Crater with the SuperCam instrument. SuperCam features a rock-vaporizing laser, camera, and microphone that can gather data from a distance. This video provides an instrument update by Hemani Kalucha, one of the SuperCam operations team members from Caltech. The laser pits shown are about .009 inches (250 microns) in diameter and spaced 1/8 inch (3 millimeters) apart. Sounds of an Ingenuity Mars Helicopter flight captured by the SuperCam microphone can be h",
      "releaseYear": 2021,
      "runtimeMinutes": 12,
      "language": "en",
      "posterUrl": "https://images-assets.nasa.gov/video/JPL-20210610-M2020f-Mars-Report-NASAs-Perseverance-Rover-SuperCam-Instrument-June-2021/JPL-20210610-M2020f-Mars-Report-NASAs-Perseverance-Rover-SuperCam-Instrument-June-2021~large.jpg",
      "backdropUrl": "https://images-assets.nasa.gov/video/JPL-20210610-M2020f-Mars-Report-NASAs-Perseverance-Rover-SuperCam-Instrument-June-2021/JPL-20210610-M2020f-Mars-Report-NASAs-Perseverance-Rover-SuperCam-Instrument-June-2021~large.jpg",
      "rating": 8,
      "genres": [
        "Documentary",
        "Sci-Fi"
      ],
      "streamUrl": "https://images-assets.nasa.gov/video/JPL-20210610-M2020f-Mars-Report-NASAs-Perseverance-Rover-SuperCam-Instrument-June-2021/JPL-20210610-M2020f-Mars-Report-NASAs-Perseverance-Rover-SuperCam-Instrument-June-2021~medium.mp4",
      "format": "mp4",
      "qualityLabel": "720p",
      "fileSizeBytes": 36699933,
      "durationSeconds": 720,
      "subtitleUrl": null,
      "attributionText": "NASA Image & Video Library (Public Domain)"
    },
    {
      "externalRef": "nasa:KSC-20200407-MH-JPL01-0001-Mars_2020_Perseverance_Rover_Turnover_in_PHSF-3247923",
      "sourceSite": "NASA Archive",
      "title": "Mars 2020 Perseverance Rover Turnover",
      "overview": "Mars 2020 Perseverance Rover Turnover inside the Payload Hazardous Servicing Facility (PHSF).",
      "releaseYear": 2020,
      "runtimeMinutes": 12,
      "language": "en",
      "posterUrl": "https://images-assets.nasa.gov/video/KSC-20200407-MH-JPL01-0001-Mars_2020_Perseverance_Rover_Turnover_in_PHSF-3247923/KSC-20200407-MH-JPL01-0001-Mars_2020_Perseverance_Rover_Turnover_in_PHSF-3247923~large.jpg",
      "backdropUrl": "https://images-assets.nasa.gov/video/KSC-20200407-MH-JPL01-0001-Mars_2020_Perseverance_Rover_Turnover_in_PHSF-3247923/KSC-20200407-MH-JPL01-0001-Mars_2020_Perseverance_Rover_Turnover_in_PHSF-3247923~large.jpg",
      "rating": 8,
      "genres": [
        "Documentary",
        "Sci-Fi"
      ],
      "streamUrl": "https://images-assets.nasa.gov/video/KSC-20200407-MH-JPL01-0001-Mars_2020_Perseverance_Rover_Turnover_in_PHSF-3247923/KSC-20200407-MH-JPL01-0001-Mars_2020_Perseverance_Rover_Turnover_in_PHSF-3247923~medium.mp4",
      "format": "mp4",
      "qualityLabel": "720p",
      "fileSizeBytes": 23886415,
      "durationSeconds": 720,
      "subtitleUrl": null,
      "attributionText": "NASA Image & Video Library (Public Domain)"
    },
    {
      "externalRef": "nasa:JPL-20230803-MARSf-0001-Mars Report Curiosity Challenging Climb August 2023",
      "sourceSite": "NASA Archive",
      "title": "Curiosity Rover\u2019s Most Challenging Climb Yet (Mars Report - August 2023)",
      "overview": "NASA\u2019s Curiosity rover recently made its most challenging climb on Mars. Curiosity faced a steep, slippery slope on its journey up Mount Sharp, so rover drivers had to come up with a creative detour. After the detour, Curiosity stopped by a new area with intriguing impact craters to explore. This edition of the Mars Report, set in the Jet Propulsion Laboratory\u2019s Mars Yard and the Curiosity rover operations area, features rover driver Dane Schoelen explaining how the team found another route with less hazardous terrain. Curiosity will celebrate its 11th anniversary on Mars on Aug. 5. For more i",
      "releaseYear": 2023,
      "runtimeMinutes": 12,
      "language": "en",
      "posterUrl": "https://images-assets.nasa.gov/video/JPL-20230803-MARSf-0001-Mars Report Curiosity Challenging Climb August 2023/JPL-20230803-MARSf-0001-Mars Report Curiosity Challenging Climb August 2023~large.jpg",
      "backdropUrl": "https://images-assets.nasa.gov/video/JPL-20230803-MARSf-0001-Mars Report Curiosity Challenging Climb August 2023/JPL-20230803-MARSf-0001-Mars Report Curiosity Challenging Climb August 2023~large.jpg",
      "rating": 8,
      "genres": [
        "Documentary",
        "Sci-Fi"
      ],
      "streamUrl": "https://images-assets.nasa.gov/video/JPL-20230803-MARSf-0001-Mars%20Report%20Curiosity%20Challenging%20Climb%20August%202023/JPL-20230803-MARSf-0001-Mars%20Report%20Curiosity%20Challenging%20Climb%20August%202023~medium.mp4",
      "format": "mp4",
      "qualityLabel": "720p",
      "fileSizeBytes": 50924444,
      "durationSeconds": 720,
      "subtitleUrl": null,
      "attributionText": "NASA Image & Video Library (Public Domain)"
    },
    {
      "externalRef": "peertube:peertube.dngr.us:ca49b040-3033-4d7f-bcf5-76f1749351cb",
      "sourceSite": "PeerTube Cinema",
      "title": "\u201CTHE GOLDEN TWENTIES: THE DOUGHBOYS COME HOME\u201D  1920s DOCUMENTARY FILM  END OF THE GREAT WAR  31784",
      "overview": "This film, \u201CThe Doughboys Come Home,\u201D is a chapter from the \u201CThe Golden Twenties\u201D series and focuses on the America that the \u201CDoughboys\u201D returned to after World War I and the many societal changes that were occuring at the time. The name \u201CDoughboy...",
      "releaseYear": 2024,
      "runtimeMinutes": 16,
      "language": "en",
      "posterUrl": "https://sepiasearch.org/images-proxy/CMDQquNicjjCZwy96veeyg/aHR0cHM6Ly9wZWVydHViZS5kbmdyLnVzL2xhenktc3RhdGljL3RodW1ibmFpbHMvZTc5M2Q0NWYtMTc4ZC00NzlhLTgwOWItOTEyNDRhMTZmNDQwLmpwZw",
      "backdropUrl": "https://sepiasearch.org/images-proxy/CMDQquNicjjCZwy96veeyg/aHR0cHM6Ly9wZWVydHViZS5kbmdyLnVzL2xhenktc3RhdGljL3RodW1ibmFpbHMvZTc5M2Q0NWYtMTc4ZC00NzlhLTgwOWItOTEyNDRhMTZmNDQwLmpwZw",
      "rating": 7.5,
      "genres": [
        "Documentary"
      ],
      "streamUrl": "https://peertube.dngr.us/static/web-videos/ac6462a4-84a7-4a1f-86a9-8a8a7cb474c4-0.mp4",
      "format": "mp4",
      "qualityLabel": "720p",
      "fileSizeBytes": 15845167,
      "durationSeconds": 980,
      "subtitleUrl": null,
      "attributionText": "PeerTube (peertube.dngr.us) Open Stream"
    },
    {
      "externalRef": "peertube:peertube.dngr.us:64672314-8e5a-4c61-b0f8-43a73ea01a1f",
      "sourceSite": "PeerTube Cinema",
      "title": '" THIS IS CHINA " 1937 DOCUMENTARY FILM  ABOUT JAPANESE INVASION OF CHINA YANGTZE VALLEY XD13534',
      "overview": "Want to support this channel and help us preserve old films? Visit https://www.patreon.com/PeriscopeFilm Visit our website www.PeriscopeFilm.com This black & white educational film is about life in China, the Japanese invasion of China, and Chine...",
      "releaseYear": 2020,
      "runtimeMinutes": 26,
      "language": "en",
      "posterUrl": "https://sepiasearch.org/images-proxy/YwayoqncbImJ3Z2y9FFCcA/aHR0cHM6Ly9wZWVydHViZS5kbmdyLnVzL2xhenktc3RhdGljL3RodW1ibmFpbHMvZTliY2U0NjctMGU5OS00YTM1LWI1ZmMtYjIyZGY0YzU4NTBmLmpwZw",
      "backdropUrl": "https://sepiasearch.org/images-proxy/YwayoqncbImJ3Z2y9FFCcA/aHR0cHM6Ly9wZWVydHViZS5kbmdyLnVzL2xhenktc3RhdGljL3RodW1ibmFpbHMvZTliY2U0NjctMGU5OS00YTM1LWI1ZmMtYjIyZGY0YzU4NTBmLmpwZw",
      "rating": 7.5,
      "genres": [
        "Documentary"
      ],
      "streamUrl": "https://peertube.dngr.us/static/web-videos/3ccdb79b-631a-4590-8d1f-8e404323621a-0.mp4",
      "format": "mp4",
      "qualityLabel": "720p",
      "fileSizeBytes": 38253487,
      "durationSeconds": 1576,
      "subtitleUrl": null,
      "attributionText": "PeerTube (peertube.dngr.us) Open Stream"
    },
    {
      "externalRef": "peertube:peertube.dngr.us:08122273-108c-445a-a728-ab325925a39e",
      "sourceSite": "PeerTube Cinema",
      "title": '" 50 YEARS BEFORE YOUR EYES "  PART 1   1900-1950 DOCUMENTARY FILM  66734',
      "overview": "This film is the first half of the 1950 Warner Brothers film, which documents the major American and international events during the first half of the Twentieth Century. The film opens with the film\u2019s narrators: Quentin Reynolds, H.V. Kaltenborn, ...",
      "releaseYear": 2019,
      "runtimeMinutes": 30,
      "language": "en",
      "posterUrl": "https://sepiasearch.org/images-proxy/k7yp9WW9Nf6_fjZQwXH85g/aHR0cHM6Ly9wZWVydHViZS5kbmdyLnVzL2xhenktc3RhdGljL3RodW1ibmFpbHMvYzljMzBmNzQtNzM5YS00ZWFiLThlODktZDU4ODFmYThlODVkLmpwZw",
      "backdropUrl": "https://sepiasearch.org/images-proxy/k7yp9WW9Nf6_fjZQwXH85g/aHR0cHM6Ly9wZWVydHViZS5kbmdyLnVzL2xhenktc3RhdGljL3RodW1ibmFpbHMvYzljMzBmNzQtNzM5YS00ZWFiLThlODktZDU4ODFmYThlODVkLmpwZw",
      "rating": 7.5,
      "genres": [
        "Documentary"
      ],
      "streamUrl": "https://peertube.dngr.us/static/web-videos/8884cd00-c0d6-4ce6-b286-6bf3ec843771-480.mp4",
      "format": "mp4",
      "qualityLabel": "720p",
      "fileSizeBytes": 107171618,
      "durationSeconds": 1787,
      "subtitleUrl": null,
      "attributionText": "PeerTube (peertube.dngr.us) Open Stream"
    },
    {
      "externalRef": "ar-exa:silent-seeing-stars",
      "sourceSite": "Agent-Reach Exa",
      "title": "Seeing Stars : Buster Keaton",
      "overview": "Highlights: Seeing Stars : Buster Keaton : Free Download, Borrow, and Streaming : Internet Archive # Seeing Stars by : Buster Keaton; Charles Chaplin; Jackie Coogan; Thomas H. Ince Publication date : 1922 Language : English Item Size : 210.0M",
      "releaseYear": null,
      "runtimeMinutes": 3,
      "language": "en",
      "posterUrl": "https://archive.org/services/img/silent-seeing-stars",
      "backdropUrl": "https://archive.org/services/img/silent-seeing-stars",
      "rating": 7.5,
      "genres": [
        "Comedy"
      ],
      "streamUrl": "https://dn721809.ca.archive.org/0/items/silent-seeing-stars/Seeing%20Stars.mp4",
      "format": "mp4",
      "qualityLabel": "720p",
      "fileSizeBytes": 13025651,
      "durationSeconds": 165,
      "subtitleUrl": null,
      "attributionText": "Agent-Reach Exa / Internet Archive (Public Domain)"
    },
    {
      "externalRef": "ar-exa:CharlieChaplinFilmTheVagabondFullMovieHDBestQualityHDComedy",
      "sourceSite": "Agent-Reach Exa",
      "title": "The Vagabond (1915) Charlie Chaplin : Silent Movie Cinema",
      "overview": "Highlights: The Vagabond (1915) Charlie Chaplin : Silent Movie Cinema : Free Download, Borrow, and Streaming : Internet Archive by : Silent Movie Cinema The Vagabond (1915) Charlie Chaplin The Vagabond is a silent film by Charlie Chaplin and his third film with Mutual Films. Released to theaters on July 10, 1916, it co-starred Edna Purviance, Eric Campbell, Leo White and Lloyd Bacon. This film echoed Chaplin's work on The Tramp, with more drama and pathos mixed in with the comedy.",
      "releaseYear": null,
      "runtimeMinutes": 25,
      "language": "en",
      "posterUrl": "https://archive.org/services/img/CharlieChaplinFilmTheVagabondFullMovieHDBestQualityHDComedy",
      "backdropUrl": "https://archive.org/services/img/CharlieChaplinFilmTheVagabondFullMovieHDBestQualityHDComedy",
      "rating": 7.5,
      "genres": [
        "Comedy",
        "Drama"
      ],
      "streamUrl": "https://dn711007.ca.archive.org/0/items/CharlieChaplinFilmTheVagabondFullMovieHDBestQualityHDComedy/Charlie%20Chaplin%20film%20-%20The%20Vagabond%20-%20Full%20movie%20HD%20-%20Best%20quality%20%20HD%20%20Comedy.mp4",
      "format": "mp4",
      "qualityLabel": "720p",
      "fileSizeBytes": 193346062,
      "durationSeconds": 1483,
      "subtitleUrl": null,
      "attributionText": "Agent-Reach Exa / Internet Archive (Public Domain)"
    },
    {
      "externalRef": "ar-exa:the-general-keaton-and-bruckman-1926-high-quality-1080p-t-o-p-swu-fc",
      "sourceSite": "Agent-Reach Exa",
      "title": "The General (1926) HD with Score : Buster Keaton",
      "overview": "Highlights: ## Video Item Preview # The General (1926) HD with Score by : Buster Keaton Publication date : 1926 Topics : Buster Keaton, Silent Film, Civil War Item Size : 3.6G During America\u2019s Civil War, Union spies steal engineer Johnnie Gray's beloved locomotive, 'The General'\u2014with Johnnie's lady love aboard an attached boxcar\u2014and he single-handedly must do all in his power to both get The General back and to rescue Annabelle.",
      "releaseYear": null,
      "runtimeMinutes": 79,
      "language": "en",
      "posterUrl": "https://archive.org/services/img/the-general-keaton-and-bruckman-1926-high-quality-1080p-t-o-p-swu-fc",
      "backdropUrl": "https://archive.org/services/img/the-general-keaton-and-bruckman-1926-high-quality-1080p-t-o-p-swu-fc",
      "rating": 7.5,
      "genres": [
        "Comedy"
      ],
      "streamUrl": "https://dn710209.ca.archive.org/0/items/the-general-keaton-and-bruckman-1926-high-quality-1080p-t-o-p-swu-fc/The_General_Keaton_and_Bruckman_1926_High_Quality_1080p-T_O-pSwu-fc.mp4",
      "format": "mp4",
      "qualityLabel": "720p",
      "fileSizeBytes": 1903093993,
      "durationSeconds": 4717,
      "subtitleUrl": null,
      "attributionText": "Agent-Reach Exa / Internet Archive (Public Domain)"
    },
    {
      "externalRef": "ar-exa:CharlieChaplin",
      "sourceSite": "Agent-Reach Exa",
      "title": "Charlie Chaplin : Charlie Chaplin",
      "overview": "Highlights: Charlie Chaplin : Charlie Chaplin : Free Download, Borrow, and Streaming : Internet Archive ## Video Item Preview # Charlie Chaplin by : Charlie Chaplin Usage : Public Domain Topics : Charlie Chaplin Item Size : 319.2M Charlie Chaplin movie",
      "releaseYear": null,
      "runtimeMinutes": 27,
      "language": "en",
      "posterUrl": "https://archive.org/services/img/CharlieChaplin",
      "backdropUrl": "https://archive.org/services/img/CharlieChaplin",
      "rating": 7.5,
      "genres": [
        "Comedy"
      ],
      "streamUrl": "https://dn600306.us.archive.org/0/items/CharlieChaplin/Chaplin_512kb.mp4",
      "format": "mp4",
      "qualityLabel": "720p",
      "fileSizeBytes": 119084300,
      "durationSeconds": 1644,
      "subtitleUrl": null,
      "attributionText": "Agent-Reach Exa / Internet Archive (Public Domain)"
    },
    {
      "externalRef": "ar-exa:buster-keaton-battling-butler-1926-1",
      "sourceSite": "Agent-Reach Exa",
      "title": "Battling Butler (1926) HD with score : Buster Keaton",
      "overview": "Highlights: ## Video Item Preview # Battling Butler (1926) HD with score by : Buster Keaton Publication date : 1926 Topics : Buster Keaton, Battling Butler, Silent Film Language : English Item Size : 796.7M Meek millionaire Alfred Butler goes on a camping excursion with his faithful servant. Once in the wilderness, Alfred ignores outdoor activities in favor of trying to woo a charming mountain girl, who wants nothing to do with her spoiled suitor. Trying to impress the girl, Alfred masquerades a",
      "releaseYear": null,
      "runtimeMinutes": 77,
      "language": "en",
      "posterUrl": "https://archive.org/services/img/buster-keaton-battling-butler-1926-1",
      "backdropUrl": "https://archive.org/services/img/buster-keaton-battling-butler-1926-1",
      "rating": 7.5,
      "genres": [
        "Comedy"
      ],
      "streamUrl": "https://dn720307.ca.archive.org/0/items/buster-keaton-battling-butler-1926-1/Buster%20Keaton%20-%20Battling%20Butler%20(1926)%20(1).mp4",
      "format": "mp4",
      "qualityLabel": "720p",
      "fileSizeBytes": 830811694,
      "durationSeconds": 4617,
      "subtitleUrl": null,
      "attributionText": "Agent-Reach Exa / Internet Archive (Public Domain)"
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
    },
    {
      "externalRef": "ia-series:BettyBoopCartoons",
      "sourceSite": "Internet Archive TV",
      "title": "Betty Boop Cartoons",
      "overview": "This collection include 5 previously posted Betty Boop cartoons converted from DivX to QuickTime: Betty Boop: A Song a Day (1936), Betty Boop: Is My Pam Read (1932), Betty Boop: More Pep (1936), Betty Boop's Ker-Choo (1932), Betty Boop: The Candid Candidate (1937).",
      "firstAirYear": null,
      "language": "en",
      "posterUrl": "https://archive.org/services/img/BettyBoopCartoons",
      "backdropUrl": "https://archive.org/services/img/BettyBoopCartoons",
      "rating": 7.7,
      "genres": [
        "Animation"
      ],
      "episodes": [
        {
          "episodeNumber": 1,
          "title": "Betty Boop A Song a Day 1936 512kb",
          "overview": "This collection include 5 previously posted Betty Boop cartoons converted from DivX to QuickTime: Betty Boop: A Song a Day (1936), Betty Boop: Is My Pam Read (1932), Betty Boop: More Pep (1936), Betty Boop's Ker-Choo (1932), Betty Boop: The Candid Candidate (1937).",
          "runtimeMinutes": 7,
          "streamUrl": "https://dn600203.us.archive.org/0/items/BettyBoopCartoons/Betty_Boop_A_Song_a_Day_1936_512kb.mp4",
          "format": "mp4",
          "fileSizeBytes": 29451707,
          "durationSeconds": 417,
          "stillUrl": "https://archive.org/services/img/BettyBoopCartoons"
        },
        {
          "episodeNumber": 2,
          "title": "Betty Boop Is My Palm Read 1932 512kb",
          "overview": "This collection include 5 previously posted Betty Boop cartoons converted from DivX to QuickTime: Betty Boop: A Song a Day (1936), Betty Boop: Is My Pam Read (1932), Betty Boop: More Pep (1936), Betty Boop's Ker-Choo (1932), Betty Boop: The Candid Candidate (1937).",
          "runtimeMinutes": 7,
          "streamUrl": "https://archive.org/download/BettyBoopCartoons/Betty_Boop_Is_My_Palm_Read_1932_512kb.mp4",
          "format": "mp4",
          "fileSizeBytes": 28294605,
          "durationSeconds": 395,
          "stillUrl": "https://archive.org/services/img/BettyBoopCartoons"
        },
        {
          "episodeNumber": 3,
          "title": "Betty Boop More Pep 1936 512kb",
          "overview": "This collection include 5 previously posted Betty Boop cartoons converted from DivX to QuickTime: Betty Boop: A Song a Day (1936), Betty Boop: Is My Pam Read (1932), Betty Boop: More Pep (1936), Betty Boop's Ker-Choo (1932), Betty Boop: The Candid Candidate (1937).",
          "runtimeMinutes": 6,
          "streamUrl": "https://archive.org/download/BettyBoopCartoons/Betty_Boop_More_Pep_1936_512kb.mp4",
          "format": "mp4",
          "fileSizeBytes": 24004105,
          "durationSeconds": 335,
          "stillUrl": "https://archive.org/services/img/BettyBoopCartoons"
        },
        {
          "episodeNumber": 4,
          "title": "Betty Boops KerCho 1932 512kb",
          "overview": "This collection include 5 previously posted Betty Boop cartoons converted from DivX to QuickTime: Betty Boop: A Song a Day (1936), Betty Boop: Is My Pam Read (1932), Betty Boop: More Pep (1936), Betty Boop's Ker-Choo (1932), Betty Boop: The Candid Candidate (1937).",
          "runtimeMinutes": 6,
          "streamUrl": "https://archive.org/download/BettyBoopCartoons/Betty_Boops_KerCho_1932_512kb.mp4",
          "format": "mp4",
          "fileSizeBytes": 27264789,
          "durationSeconds": 381,
          "stillUrl": "https://archive.org/services/img/BettyBoopCartoons"
        },
        {
          "episodeNumber": 5,
          "title": "The Candid Candidate 1937 512kb",
          "overview": "This collection include 5 previously posted Betty Boop cartoons converted from DivX to QuickTime: Betty Boop: A Song a Day (1936), Betty Boop: Is My Pam Read (1932), Betty Boop: More Pep (1936), Betty Boop's Ker-Choo (1932), Betty Boop: The Candid Candidate (1937).",
          "runtimeMinutes": 6,
          "streamUrl": "https://archive.org/download/BettyBoopCartoons/The_Candid_Candidate_1937_512kb.mp4",
          "format": "mp4",
          "fileSizeBytes": 26041501,
          "durationSeconds": 363,
          "stillUrl": "https://archive.org/services/img/BettyBoopCartoons"
        }
      ]
    },
    {
      "externalRef": "ia-series:wonder-pets-original",
      "sourceSite": "Internet Archive TV",
      "title": "Wonder Pets (The Original Complete Series)",
      "overview": "Due to Wonder Pets no longer being available onto stream, I decided to bring the series on here for preservation purposes. The series, with the exception of The Adventures of Linny the Guinea Pig, are sourced from the 2020 Amazon Prime prints.",
      "firstAirYear": 2006,
      "language": "en",
      "posterUrl": "https://archive.org/services/img/wonder-pets-original",
      "backdropUrl": "https://archive.org/services/img/wonder-pets-original",
      "rating": 7.7,
      "genres": [
        "Drama"
      ],
      "episodes": [
        {
          "episodeNumber": 1,
          "title": "The Adventures of Linny the Guinea Pig",
          "overview": "Due to Wonder Pets no longer being available onto stream, I decided to bring the series on here for preservation purposes. The series, with the exception of The Adventures of Linny the Guinea Pig, are sourced from the 2020 Amazon Prime prints.",
          "runtimeMinutes": 5,
          "streamUrl": "https://dn800206.us.archive.org/0/items/wonder-pets-original/The-Adventures-of-Linny-the-Guinea-Pig.mp4",
          "format": "mp4",
          "fileSizeBytes": 30242588,
          "durationSeconds": 315,
          "stillUrl": "https://archive.org/services/img/wonder-pets-original"
        },
        {
          "episodeNumber": 2,
          "title": "Wonder Pets S01E01 Save the Dolphin! Save the Chimp!",
          "overview": "Due to Wonder Pets no longer being available onto stream, I decided to bring the series on here for preservation purposes. The series, with the exception of The Adventures of Linny the Guinea Pig, are sourced from the 2020 Amazon Prime prints.",
          "runtimeMinutes": 24,
          "streamUrl": "https://archive.org/download/wonder-pets-original/Wonder%20Pets_S01E01_Save%20the%20Dolphin!_Save%20the%20Chimp!.mp4",
          "format": "mp4",
          "fileSizeBytes": 335954163,
          "durationSeconds": 1439,
          "stillUrl": "https://archive.org/services/img/wonder-pets-original"
        },
        {
          "episodeNumber": 3,
          "title": "Wonder Pets S01E02 Save The Tree! Save The Elephant!",
          "overview": "Due to Wonder Pets no longer being available onto stream, I decided to bring the series on here for preservation purposes. The series, with the exception of The Adventures of Linny the Guinea Pig, are sourced from the 2020 Amazon Prime prints.",
          "runtimeMinutes": 24,
          "streamUrl": "https://archive.org/download/wonder-pets-original/Wonder%20Pets_S01E02_Save%20The%20Tree!_Save%20The%20Elephant!.mp4",
          "format": "mp4",
          "fileSizeBytes": 317913763,
          "durationSeconds": 1439,
          "stillUrl": "https://archive.org/services/img/wonder-pets-original"
        },
        {
          "episodeNumber": 4,
          "title": "Wonder Pets S01E03 Save the Unicorn Save the Peng",
          "overview": "Due to Wonder Pets no longer being available onto stream, I decided to bring the series on here for preservation purposes. The series, with the exception of The Adventures of Linny the Guinea Pig, are sourced from the 2020 Amazon Prime prints.",
          "runtimeMinutes": 24,
          "streamUrl": "https://archive.org/download/wonder-pets-original/Wonder%20Pets_S01E03_Save%20the%20Unicorn_Save%20the%20Peng.mp4",
          "format": "mp4",
          "fileSizeBytes": 318537721,
          "durationSeconds": 1439,
          "stillUrl": "https://archive.org/services/img/wonder-pets-original"
        },
        {
          "episodeNumber": 5,
          "title": "Wonder Pets S01E04 Save the Duckling! Save the Kitten!",
          "overview": "Due to Wonder Pets no longer being available onto stream, I decided to bring the series on here for preservation purposes. The series, with the exception of The Adventures of Linny the Guinea Pig, are sourced from the 2020 Amazon Prime prints.",
          "runtimeMinutes": 24,
          "streamUrl": "https://archive.org/download/wonder-pets-original/Wonder%20Pets_S01E04_Save%20the%20Duckling!_Save%20the%20Kitten!.mp4",
          "format": "mp4",
          "fileSizeBytes": 330075171,
          "durationSeconds": 1439,
          "stillUrl": "https://archive.org/services/img/wonder-pets-original"
        },
        {
          "episodeNumber": 6,
          "title": "Wonder Pets S01E05 Save the Reindeer",
          "overview": "Due to Wonder Pets no longer being available onto stream, I decided to bring the series on here for preservation purposes. The series, with the exception of The Adventures of Linny the Guinea Pig, are sourced from the 2020 Amazon Prime prints.",
          "runtimeMinutes": 24,
          "streamUrl": "https://archive.org/download/wonder-pets-original/Wonder%20Pets_S01E05_Save%20the%20Reindeer.mp4",
          "format": "mp4",
          "fileSizeBytes": 325967748,
          "durationSeconds": 1454,
          "stillUrl": "https://archive.org/services/img/wonder-pets-original"
        },
        {
          "episodeNumber": 7,
          "title": "Wonder Pets S01E06 Save the Pigeon! Save the Dinosaur!",
          "overview": "Due to Wonder Pets no longer being available onto stream, I decided to bring the series on here for preservation purposes. The series, with the exception of The Adventures of Linny the Guinea Pig, are sourced from the 2020 Amazon Prime prints.",
          "runtimeMinutes": 24,
          "streamUrl": "https://archive.org/download/wonder-pets-original/Wonder%20Pets_S01E06_Save%20the%20Pigeon!_Save%20the%20Dinosaur!.mp4",
          "format": "mp4",
          "fileSizeBytes": 310521645,
          "durationSeconds": 1439,
          "stillUrl": "https://archive.org/services/img/wonder-pets-original"
        },
        {
          "episodeNumber": 8,
          "title": "Wonder Pets S01E07 Save the Caterpillar! Save the Crane!",
          "overview": "Due to Wonder Pets no longer being available onto stream, I decided to bring the series on here for preservation purposes. The series, with the exception of The Adventures of Linny the Guinea Pig, are sourced from the 2020 Amazon Prime prints.",
          "runtimeMinutes": 24,
          "streamUrl": "https://archive.org/download/wonder-pets-original/Wonder%20Pets_S01E07_Save%20the%20Caterpillar!_Save%20the%20Crane!.mp4",
          "format": "mp4",
          "fileSizeBytes": 299536184,
          "durationSeconds": 1439,
          "stillUrl": "https://archive.org/services/img/wonder-pets-original"
        },
        {
          "episodeNumber": 9,
          "title": "Wonder Pets S01E08 Save the Cow! Save the Skunk!",
          "overview": "Due to Wonder Pets no longer being available onto stream, I decided to bring the series on here for preservation purposes. The series, with the exception of The Adventures of Linny the Guinea Pig, are sourced from the 2020 Amazon Prime prints.",
          "runtimeMinutes": 24,
          "streamUrl": "https://archive.org/download/wonder-pets-original/Wonder%20Pets_S01E08_Save%20the%20Cow!_Save%20the%20Skunk!.mp4",
          "format": "mp4",
          "fileSizeBytes": 340839024,
          "durationSeconds": 1439,
          "stillUrl": "https://archive.org/services/img/wonder-pets-original"
        },
        {
          "episodeNumber": 10,
          "title": "Wonder Pets S01E09 Save the Swan! Save the Puppy!",
          "overview": "Due to Wonder Pets no longer being available onto stream, I decided to bring the series on here for preservation purposes. The series, with the exception of The Adventures of Linny the Guinea Pig, are sourced from the 2020 Amazon Prime prints.",
          "runtimeMinutes": 24,
          "streamUrl": "https://archive.org/download/wonder-pets-original/Wonder%20Pets_S01E09_Save%20the%20Swan!_Save%20the%20Puppy!.mp4",
          "format": "mp4",
          "fileSizeBytes": 321379425,
          "durationSeconds": 1439,
          "stillUrl": "https://archive.org/services/img/wonder-pets-original"
        },
        {
          "episodeNumber": 11,
          "title": "Wonder Pets S01E10 Save the Sea Lions Save the Kangaroo!",
          "overview": "Due to Wonder Pets no longer being available onto stream, I decided to bring the series on here for preservation purposes. The series, with the exception of The Adventures of Linny the Guinea Pig, are sourced from the 2020 Amazon Prime prints.",
          "runtimeMinutes": 24,
          "streamUrl": "https://archive.org/download/wonder-pets-original/Wonder%20Pets_S01E10_Save%20the%20Sea%20Lions_Save%20the%20Kangaroo!.mp4",
          "format": "mp4",
          "fileSizeBytes": 308072186,
          "durationSeconds": 1439,
          "stillUrl": "https://archive.org/services/img/wonder-pets-original"
        },
        {
          "episodeNumber": 12,
          "title": "Wonder Pets S01E11 Save the Panda Save the Mouse",
          "overview": "Due to Wonder Pets no longer being available onto stream, I decided to bring the series on here for preservation purposes. The series, with the exception of The Adventures of Linny the Guinea Pig, are sourced from the 2020 Amazon Prime prints.",
          "runtimeMinutes": 24,
          "streamUrl": "https://archive.org/download/wonder-pets-original/Wonder%20Pets_S01E11_Save%20the%20Panda_Save%20the%20Mouse.mp4",
          "format": "mp4",
          "fileSizeBytes": 325644302,
          "durationSeconds": 1439,
          "stillUrl": "https://archive.org/services/img/wonder-pets-original"
        },
        {
          "episodeNumber": 13,
          "title": "Wonder Pets S01E12 Save the Black Kitten Yak, Pig, Dancing Bear",
          "overview": "Due to Wonder Pets no longer being available onto stream, I decided to bring the series on here for preservation purposes. The series, with the exception of The Adventures of Linny the Guinea Pig, are sourced from the 2020 Amazon Prime prints.",
          "runtimeMinutes": 24,
          "streamUrl": "https://archive.org/download/wonder-pets-original/Wonder%20Pets_S01E12_Save%20the%20Black%20Kitten_Yak%2C%20Pig%2C%20Dancing%20Bear.mp4",
          "format": "mp4",
          "fileSizeBytes": 341496750,
          "durationSeconds": 1439,
          "stillUrl": "https://archive.org/services/img/wonder-pets-original"
        },
        {
          "episodeNumber": 14,
          "title": "Wonder Pets S01E13 Save the Wonder Pets",
          "overview": "Due to Wonder Pets no longer being available onto stream, I decided to bring the series on here for preservation purposes. The series, with the exception of The Adventures of Linny the Guinea Pig, are sourced from the 2020 Amazon Prime prints.",
          "runtimeMinutes": 24,
          "streamUrl": "https://archive.org/download/wonder-pets-original/Wonder%20Pets_S01E13_Save%20the%20Wonder%20Pets.mp4",
          "format": "mp4",
          "fileSizeBytes": 350358025,
          "durationSeconds": 1454,
          "stillUrl": "https://archive.org/services/img/wonder-pets-original"
        },
        {
          "episodeNumber": 15,
          "title": "Wonder Pets S01E14 Save the Camel Save the Ants",
          "overview": "Due to Wonder Pets no longer being available onto stream, I decided to bring the series on here for preservation purposes. The series, with the exception of The Adventures of Linny the Guinea Pig, are sourced from the 2020 Amazon Prime prints.",
          "runtimeMinutes": 24,
          "streamUrl": "https://archive.org/download/wonder-pets-original/Wonder%20Pets_S01E14_Save%20the%20Camel_Save%20the%20Ants.mp4",
          "format": "mp4",
          "fileSizeBytes": 321272151,
          "durationSeconds": 1439,
          "stillUrl": "https://archive.org/services/img/wonder-pets-original"
        },
        {
          "episodeNumber": 16,
          "title": "Wonder Pets S01E15 Save the Hedgehog Save the Crocodile",
          "overview": "Due to Wonder Pets no longer being available onto stream, I decided to bring the series on here for preservation purposes. The series, with the exception of The Adventures of Linny the Guinea Pig, are sourced from the 2020 Amazon Prime prints.",
          "runtimeMinutes": 24,
          "streamUrl": "https://archive.org/download/wonder-pets-original/Wonder%20Pets_S01E15_Save%20the%20Hedgehog_Save%20the%20Crocodile.mp4",
          "format": "mp4",
          "fileSizeBytes": 350554019,
          "durationSeconds": 1438,
          "stillUrl": "https://archive.org/services/img/wonder-pets-original"
        }
      ]
    },
    {
      "externalRef": "ia-series:MahabaratEpisodeInHindiByB.R.Chopra",
      "sourceSite": "Internet Archive TV",
      "title": "Mahabarat Episode in Hindi by B.R.Chopra",
      "overview": "Mahabarat Episode in Hindi by B.R.Chopra",
      "firstAirYear": null,
      "language": "hin",
      "posterUrl": "https://archive.org/services/img/MahabaratEpisodeInHindiByB.R.Chopra",
      "backdropUrl": "https://archive.org/services/img/MahabaratEpisodeInHindiByB.R.Chopra",
      "rating": 7.7,
      "genres": [
        "Drama"
      ],
      "episodes": [
        {
          "episodeNumber": 1,
          "title": "Mahabharat   Episode 01",
          "overview": "Mahabarat Episode in Hindi by B.R.Chopra",
          "runtimeMinutes": 43,
          "streamUrl": "https://ia801807.us.archive.org/30/items/MahabaratEpisodeInHindiByB.R.Chopra/Mahabharat%20-%20Episode%2001.mp4",
          "format": "mp4",
          "fileSizeBytes": 134965344,
          "durationSeconds": 2604,
          "stillUrl": "https://archive.org/services/img/MahabaratEpisodeInHindiByB.R.Chopra"
        },
        {
          "episodeNumber": 2,
          "title": "Mahabharat   Episode 02",
          "overview": "Mahabarat Episode in Hindi by B.R.Chopra",
          "runtimeMinutes": 46,
          "streamUrl": "https://archive.org/download/MahabaratEpisodeInHindiByB.R.Chopra/Mahabharat%20-%20Episode%2002.mp4",
          "format": "mp4",
          "fileSizeBytes": 225856462,
          "durationSeconds": 2746,
          "stillUrl": "https://archive.org/services/img/MahabaratEpisodeInHindiByB.R.Chopra"
        },
        {
          "episodeNumber": 3,
          "title": "Mahabharat   Episode 03",
          "overview": "Mahabarat Episode in Hindi by B.R.Chopra",
          "runtimeMinutes": 44,
          "streamUrl": "https://archive.org/download/MahabaratEpisodeInHindiByB.R.Chopra/Mahabharat%20-%20Episode%2003.mp4",
          "format": "mp4",
          "fileSizeBytes": 158613953,
          "durationSeconds": 2615,
          "stillUrl": "https://archive.org/services/img/MahabaratEpisodeInHindiByB.R.Chopra"
        },
        {
          "episodeNumber": 4,
          "title": "Mahabharat   Episode 04",
          "overview": "Mahabarat Episode in Hindi by B.R.Chopra",
          "runtimeMinutes": 44,
          "streamUrl": "https://archive.org/download/MahabaratEpisodeInHindiByB.R.Chopra/Mahabharat%20-%20Episode%2004.mp4",
          "format": "mp4",
          "fileSizeBytes": 139382026,
          "durationSeconds": 2650,
          "stillUrl": "https://archive.org/services/img/MahabaratEpisodeInHindiByB.R.Chopra"
        },
        {
          "episodeNumber": 5,
          "title": "Mahabharat   Episode 05",
          "overview": "Mahabarat Episode in Hindi by B.R.Chopra",
          "runtimeMinutes": 42,
          "streamUrl": "https://archive.org/download/MahabaratEpisodeInHindiByB.R.Chopra/Mahabharat%20-%20Episode%2005.mp4",
          "format": "mp4",
          "fileSizeBytes": 145064947,
          "durationSeconds": 2531,
          "stillUrl": "https://archive.org/services/img/MahabaratEpisodeInHindiByB.R.Chopra"
        },
        {
          "episodeNumber": 6,
          "title": "Mahabharat   Episode 06",
          "overview": "Mahabarat Episode in Hindi by B.R.Chopra",
          "runtimeMinutes": 43,
          "streamUrl": "https://archive.org/download/MahabaratEpisodeInHindiByB.R.Chopra/Mahabharat%20-%20Episode%2006.mp4",
          "format": "mp4",
          "fileSizeBytes": 132533184,
          "durationSeconds": 2595,
          "stillUrl": "https://archive.org/services/img/MahabaratEpisodeInHindiByB.R.Chopra"
        },
        {
          "episodeNumber": 7,
          "title": "Mahabharat   Episode 07",
          "overview": "Mahabarat Episode in Hindi by B.R.Chopra",
          "runtimeMinutes": 43,
          "streamUrl": "https://archive.org/download/MahabaratEpisodeInHindiByB.R.Chopra/Mahabharat%20-%20Episode%2007.mp4",
          "format": "mp4",
          "fileSizeBytes": 146137996,
          "durationSeconds": 2583,
          "stillUrl": "https://archive.org/services/img/MahabaratEpisodeInHindiByB.R.Chopra"
        },
        {
          "episodeNumber": 8,
          "title": "Mahabharat   Episode 08",
          "overview": "Mahabarat Episode in Hindi by B.R.Chopra",
          "runtimeMinutes": 46,
          "streamUrl": "https://archive.org/download/MahabaratEpisodeInHindiByB.R.Chopra/Mahabharat%20-%20Episode%2008.mp4",
          "format": "mp4",
          "fileSizeBytes": 230132270,
          "durationSeconds": 2773,
          "stillUrl": "https://archive.org/services/img/MahabaratEpisodeInHindiByB.R.Chopra"
        },
        {
          "episodeNumber": 9,
          "title": "Mahabharat   Episode 09",
          "overview": "Mahabarat Episode in Hindi by B.R.Chopra",
          "runtimeMinutes": 41,
          "streamUrl": "https://archive.org/download/MahabaratEpisodeInHindiByB.R.Chopra/Mahabharat%20-%20Episode%2009.mp4",
          "format": "mp4",
          "fileSizeBytes": 135967408,
          "durationSeconds": 2444,
          "stillUrl": "https://archive.org/services/img/MahabaratEpisodeInHindiByB.R.Chopra"
        },
        {
          "episodeNumber": 10,
          "title": "Mahabharat   Episode 10",
          "overview": "Mahabarat Episode in Hindi by B.R.Chopra",
          "runtimeMinutes": 47,
          "streamUrl": "https://archive.org/download/MahabaratEpisodeInHindiByB.R.Chopra/Mahabharat%20-%20Episode%2010.mp4",
          "format": "mp4",
          "fileSizeBytes": 237297714,
          "durationSeconds": 2798,
          "stillUrl": "https://archive.org/services/img/MahabaratEpisodeInHindiByB.R.Chopra"
        },
        {
          "episodeNumber": 11,
          "title": "Mahabharat   Episode 11",
          "overview": "Mahabarat Episode in Hindi by B.R.Chopra",
          "runtimeMinutes": 45,
          "streamUrl": "https://archive.org/download/MahabaratEpisodeInHindiByB.R.Chopra/Mahabharat%20-%20Episode%2011.mp4",
          "format": "mp4",
          "fileSizeBytes": 224268004,
          "durationSeconds": 2674,
          "stillUrl": "https://archive.org/services/img/MahabaratEpisodeInHindiByB.R.Chopra"
        },
        {
          "episodeNumber": 12,
          "title": "Mahabharat   Episode 12",
          "overview": "Mahabarat Episode in Hindi by B.R.Chopra",
          "runtimeMinutes": 46,
          "streamUrl": "https://archive.org/download/MahabaratEpisodeInHindiByB.R.Chopra/Mahabharat%20-%20Episode%2012.mp4",
          "format": "mp4",
          "fileSizeBytes": 228363527,
          "durationSeconds": 2744,
          "stillUrl": "https://archive.org/services/img/MahabaratEpisodeInHindiByB.R.Chopra"
        },
        {
          "episodeNumber": 13,
          "title": "Mahabharat   Episode 13",
          "overview": "Mahabarat Episode in Hindi by B.R.Chopra",
          "runtimeMinutes": 46,
          "streamUrl": "https://archive.org/download/MahabaratEpisodeInHindiByB.R.Chopra/Mahabharat%20-%20Episode%2013.mp4",
          "format": "mp4",
          "fileSizeBytes": 234389060,
          "durationSeconds": 2765,
          "stillUrl": "https://archive.org/services/img/MahabaratEpisodeInHindiByB.R.Chopra"
        },
        {
          "episodeNumber": 14,
          "title": "Mahabharat   Episode 14",
          "overview": "Mahabarat Episode in Hindi by B.R.Chopra",
          "runtimeMinutes": 48,
          "streamUrl": "https://archive.org/download/MahabaratEpisodeInHindiByB.R.Chopra/Mahabharat%20-%20Episode%2014.mp4",
          "format": "mp4",
          "fileSizeBytes": 234760949,
          "durationSeconds": 2855,
          "stillUrl": "https://archive.org/services/img/MahabaratEpisodeInHindiByB.R.Chopra"
        },
        {
          "episodeNumber": 15,
          "title": "Mahabharat   Episode 15",
          "overview": "Mahabarat Episode in Hindi by B.R.Chopra",
          "runtimeMinutes": 47,
          "streamUrl": "https://archive.org/download/MahabaratEpisodeInHindiByB.R.Chopra/Mahabharat%20-%20Episode%2015.mp4",
          "format": "mp4",
          "fileSizeBytes": 234639452,
          "durationSeconds": 2806,
          "stillUrl": "https://archive.org/services/img/MahabaratEpisodeInHindiByB.R.Chopra"
        },
        {
          "episodeNumber": 16,
          "title": "Mahabharat   Episode 16",
          "overview": "Mahabarat Episode in Hindi by B.R.Chopra",
          "runtimeMinutes": 46,
          "streamUrl": "https://archive.org/download/MahabaratEpisodeInHindiByB.R.Chopra/Mahabharat%20-%20Episode%2016.mp4",
          "format": "mp4",
          "fileSizeBytes": 229258323,
          "durationSeconds": 2746,
          "stillUrl": "https://archive.org/services/img/MahabaratEpisodeInHindiByB.R.Chopra"
        }
      ]
    },
    {
      "externalRef": "ia-series:BBC_Sherlock2010",
      "sourceSite": "Internet Archive TV",
      "title": "BBC Sherlock (2010)",
      "overview": `A British crime drama television series based on Sir Arthur Conan Doyle's Sherlock Holmes detective stories. Created by Steven Moffat and Mark Gatiss, starring Benedict Cumberbatch as Sherlock Holmes and Martin Freeman as Doctor John Watson. A collection of the four complete seasons of BBC Sherlock with the addition of the unaired pilot and the mini-episode "Many Happy Returns".`,
      "firstAirYear": 2010,
      "language": "eng",
      "posterUrl": "https://archive.org/services/img/BBC_Sherlock2010",
      "backdropUrl": "https://archive.org/services/img/BBC_Sherlock2010",
      "rating": 7.7,
      "genres": [
        "Drama"
      ],
      "episodes": [
        {
          "episodeNumber": 1,
          "title": "1x00 Unaired Pilot",
          "overview": `A British crime drama television series based on Sir Arthur Conan Doyle's Sherlock Holmes detective stories. Created by Steven Moffat and Mark Gatiss, starring Benedict Cumberbatch as Sherlock Holmes and Martin Freeman as Doctor John Watson. A collection of the four complete seasons of BBC Sherlock with the addition of the unaired pilot and the mini-episode "Many Happy Returns".`,
          "runtimeMinutes": 55,
          "streamUrl": "https://dn720004.ca.archive.org/0/items/BBC_Sherlock2010/1x00%20Unaired%20Pilot.mp4",
          "format": "mp4",
          "fileSizeBytes": 345645954,
          "durationSeconds": 3315,
          "stillUrl": "https://archive.org/services/img/BBC_Sherlock2010"
        },
        {
          "episodeNumber": 2,
          "title": "1x01 A Study in Pink",
          "overview": `A British crime drama television series based on Sir Arthur Conan Doyle's Sherlock Holmes detective stories. Created by Steven Moffat and Mark Gatiss, starring Benedict Cumberbatch as Sherlock Holmes and Martin Freeman as Doctor John Watson. A collection of the four complete seasons of BBC Sherlock with the addition of the unaired pilot and the mini-episode "Many Happy Returns".`,
          "runtimeMinutes": 88,
          "streamUrl": "https://archive.org/download/BBC_Sherlock2010/1x01%20A%20Study%20in%20Pink.mp4",
          "format": "mp4",
          "fileSizeBytes": 455327210,
          "durationSeconds": 5287,
          "stillUrl": "https://archive.org/services/img/BBC_Sherlock2010"
        },
        {
          "episodeNumber": 3,
          "title": "1x02 The Blind Banker",
          "overview": `A British crime drama television series based on Sir Arthur Conan Doyle's Sherlock Holmes detective stories. Created by Steven Moffat and Mark Gatiss, starring Benedict Cumberbatch as Sherlock Holmes and Martin Freeman as Doctor John Watson. A collection of the four complete seasons of BBC Sherlock with the addition of the unaired pilot and the mini-episode "Many Happy Returns".`,
          "runtimeMinutes": 88,
          "streamUrl": "https://archive.org/download/BBC_Sherlock2010/1x02%20The%20Blind%20Banker.mp4",
          "format": "mp4",
          "fileSizeBytes": 663682433,
          "durationSeconds": 5307,
          "stillUrl": "https://archive.org/services/img/BBC_Sherlock2010"
        },
        {
          "episodeNumber": 4,
          "title": "1x03 The Great Game",
          "overview": `A British crime drama television series based on Sir Arthur Conan Doyle's Sherlock Holmes detective stories. Created by Steven Moffat and Mark Gatiss, starring Benedict Cumberbatch as Sherlock Holmes and Martin Freeman as Doctor John Watson. A collection of the four complete seasons of BBC Sherlock with the addition of the unaired pilot and the mini-episode "Many Happy Returns".`,
          "runtimeMinutes": 89,
          "streamUrl": "https://archive.org/download/BBC_Sherlock2010/1x03%20The%20Great%20Game.mp4",
          "format": "mp4",
          "fileSizeBytes": 667734480,
          "durationSeconds": 5361,
          "stillUrl": "https://archive.org/services/img/BBC_Sherlock2010"
        },
        {
          "episodeNumber": 5,
          "title": "2x01 A Scandal in Belgravia",
          "overview": `A British crime drama television series based on Sir Arthur Conan Doyle's Sherlock Holmes detective stories. Created by Steven Moffat and Mark Gatiss, starring Benedict Cumberbatch as Sherlock Holmes and Martin Freeman as Doctor John Watson. A collection of the four complete seasons of BBC Sherlock with the addition of the unaired pilot and the mini-episode "Many Happy Returns".`,
          "runtimeMinutes": 90,
          "streamUrl": "https://archive.org/download/BBC_Sherlock2010/2x01%20A%20Scandal%20in%20Belgravia.mp4",
          "format": "mp4",
          "fileSizeBytes": 424411557,
          "durationSeconds": 5375,
          "stillUrl": "https://archive.org/services/img/BBC_Sherlock2010"
        },
        {
          "episodeNumber": 6,
          "title": "2x02 The Hounds Of Baskerville",
          "overview": `A British crime drama television series based on Sir Arthur Conan Doyle's Sherlock Holmes detective stories. Created by Steven Moffat and Mark Gatiss, starring Benedict Cumberbatch as Sherlock Holmes and Martin Freeman as Doctor John Watson. A collection of the four complete seasons of BBC Sherlock with the addition of the unaired pilot and the mini-episode "Many Happy Returns".`,
          "runtimeMinutes": 88,
          "streamUrl": "https://archive.org/download/BBC_Sherlock2010/2x02%20The%20Hounds%20Of%20Baskerville.mp4",
          "format": "mp4",
          "fileSizeBytes": 497601359,
          "durationSeconds": 5304,
          "stillUrl": "https://archive.org/services/img/BBC_Sherlock2010"
        },
        {
          "episodeNumber": 7,
          "title": "2x03 The Reichenbach Fall",
          "overview": `A British crime drama television series based on Sir Arthur Conan Doyle's Sherlock Holmes detective stories. Created by Steven Moffat and Mark Gatiss, starring Benedict Cumberbatch as Sherlock Holmes and Martin Freeman as Doctor John Watson. A collection of the four complete seasons of BBC Sherlock with the addition of the unaired pilot and the mini-episode "Many Happy Returns".`,
          "runtimeMinutes": 88,
          "streamUrl": "https://archive.org/download/BBC_Sherlock2010/2x03%20The%20Reichenbach%20Fall.mp4",
          "format": "mp4",
          "fileSizeBytes": 666274029,
          "durationSeconds": 5308,
          "stillUrl": "https://archive.org/services/img/BBC_Sherlock2010"
        },
        {
          "episodeNumber": 8,
          "title": "3x00 Many Happy Returns",
          "overview": `A British crime drama television series based on Sir Arthur Conan Doyle's Sherlock Holmes detective stories. Created by Steven Moffat and Mark Gatiss, starring Benedict Cumberbatch as Sherlock Holmes and Martin Freeman as Doctor John Watson. A collection of the four complete seasons of BBC Sherlock with the addition of the unaired pilot and the mini-episode "Many Happy Returns".`,
          "runtimeMinutes": 7,
          "streamUrl": "https://archive.org/download/BBC_Sherlock2010/3x00%20Many%20Happy%20Returns.mp4",
          "format": "mp4",
          "fileSizeBytes": 46829403,
          "durationSeconds": 432,
          "stillUrl": "https://archive.org/services/img/BBC_Sherlock2010"
        },
        {
          "episodeNumber": 9,
          "title": "3x01 The Empty Hearse",
          "overview": `A British crime drama television series based on Sir Arthur Conan Doyle's Sherlock Holmes detective stories. Created by Steven Moffat and Mark Gatiss, starring Benedict Cumberbatch as Sherlock Holmes and Martin Freeman as Doctor John Watson. A collection of the four complete seasons of BBC Sherlock with the addition of the unaired pilot and the mini-episode "Many Happy Returns".`,
          "runtimeMinutes": 86,
          "streamUrl": "https://archive.org/download/BBC_Sherlock2010/3x01%20The%20Empty%20Hearse.mp4",
          "format": "mp4",
          "fileSizeBytes": 871370704,
          "durationSeconds": 5170,
          "stillUrl": "https://archive.org/services/img/BBC_Sherlock2010"
        },
        {
          "episodeNumber": 10,
          "title": "3x02 The Sign of the Three",
          "overview": `A British crime drama television series based on Sir Arthur Conan Doyle's Sherlock Holmes detective stories. Created by Steven Moffat and Mark Gatiss, starring Benedict Cumberbatch as Sherlock Holmes and Martin Freeman as Doctor John Watson. A collection of the four complete seasons of BBC Sherlock with the addition of the unaired pilot and the mini-episode "Many Happy Returns".`,
          "runtimeMinutes": 86,
          "streamUrl": "https://archive.org/download/BBC_Sherlock2010/3x02%20The%20Sign%20of%20the%20Three.mp4",
          "format": "mp4",
          "fileSizeBytes": 881763860,
          "durationSeconds": 5149,
          "stillUrl": "https://archive.org/services/img/BBC_Sherlock2010"
        },
        {
          "episodeNumber": 11,
          "title": "3x03 His Last Vow",
          "overview": `A British crime drama television series based on Sir Arthur Conan Doyle's Sherlock Holmes detective stories. Created by Steven Moffat and Mark Gatiss, starring Benedict Cumberbatch as Sherlock Holmes and Martin Freeman as Doctor John Watson. A collection of the four complete seasons of BBC Sherlock with the addition of the unaired pilot and the mini-episode "Many Happy Returns".`,
          "runtimeMinutes": 89,
          "streamUrl": "https://archive.org/download/BBC_Sherlock2010/3x03%20His%20Last%20Vow.mp4",
          "format": "mp4",
          "fileSizeBytes": 787235992,
          "durationSeconds": 5348,
          "stillUrl": "https://archive.org/services/img/BBC_Sherlock2010"
        },
        {
          "episodeNumber": 12,
          "title": "4x00 The Abominable Bride",
          "overview": `A British crime drama television series based on Sir Arthur Conan Doyle's Sherlock Holmes detective stories. Created by Steven Moffat and Mark Gatiss, starring Benedict Cumberbatch as Sherlock Holmes and Martin Freeman as Doctor John Watson. A collection of the four complete seasons of BBC Sherlock with the addition of the unaired pilot and the mini-episode "Many Happy Returns".`,
          "runtimeMinutes": 89,
          "streamUrl": "https://archive.org/download/BBC_Sherlock2010/4x00%20The%20Abominable%20Bride.mp4",
          "format": "mp4",
          "fileSizeBytes": 884324497,
          "durationSeconds": 5310,
          "stillUrl": "https://archive.org/services/img/BBC_Sherlock2010"
        },
        {
          "episodeNumber": 13,
          "title": "4x01 The Six Thachers",
          "overview": `A British crime drama television series based on Sir Arthur Conan Doyle's Sherlock Holmes detective stories. Created by Steven Moffat and Mark Gatiss, starring Benedict Cumberbatch as Sherlock Holmes and Martin Freeman as Doctor John Watson. A collection of the four complete seasons of BBC Sherlock with the addition of the unaired pilot and the mini-episode "Many Happy Returns".`,
          "runtimeMinutes": 88,
          "streamUrl": "https://archive.org/download/BBC_Sherlock2010/4x01%20The%20Six%20Thachers.mp4",
          "format": "mp4",
          "fileSizeBytes": 825593490,
          "durationSeconds": 5302,
          "stillUrl": "https://archive.org/services/img/BBC_Sherlock2010"
        },
        {
          "episodeNumber": 14,
          "title": "4x02 The Lying Detective",
          "overview": `A British crime drama television series based on Sir Arthur Conan Doyle's Sherlock Holmes detective stories. Created by Steven Moffat and Mark Gatiss, starring Benedict Cumberbatch as Sherlock Holmes and Martin Freeman as Doctor John Watson. A collection of the four complete seasons of BBC Sherlock with the addition of the unaired pilot and the mini-episode "Many Happy Returns".`,
          "runtimeMinutes": 89,
          "streamUrl": "https://archive.org/download/BBC_Sherlock2010/4x02%20The%20Lying%20Detective.mp4",
          "format": "mp4",
          "fileSizeBytes": 825552335,
          "durationSeconds": 5340,
          "stillUrl": "https://archive.org/services/img/BBC_Sherlock2010"
        },
        {
          "episodeNumber": 15,
          "title": "4x03 The Final Problem",
          "overview": `A British crime drama television series based on Sir Arthur Conan Doyle's Sherlock Holmes detective stories. Created by Steven Moffat and Mark Gatiss, starring Benedict Cumberbatch as Sherlock Holmes and Martin Freeman as Doctor John Watson. A collection of the four complete seasons of BBC Sherlock with the addition of the unaired pilot and the mini-episode "Many Happy Returns".`,
          "runtimeMinutes": 88,
          "streamUrl": "https://archive.org/download/BBC_Sherlock2010/4x03%20The%20Final%20Problem.mp4",
          "format": "mp4",
          "fileSizeBytes": 831525983,
          "durationSeconds": 5303,
          "stillUrl": "https://archive.org/services/img/BBC_Sherlock2010"
        }
      ]
    },
    {
      "externalRef": "ia-series:SherlockHolmesGranada",
      "sourceSite": "Internet Archive TV",
      "title": "Sherlock Holmes ~ Granada",
      "overview": "Sherlock Holmes is the name given to the TV series of Sherlock Holmes adaptations produced by British television company Granada Television between 1984 and 1994, with the first two series bearing the title The Adventures Of Sherlock Holmes on screen and being followed by subsequent sub-series bearing the titles of the other short story collections by Arthur Conan Doyle. The series was broadcast on the ITV network in the UK and starred Jeremy Brett as the famous detective. His portrayal remains very popular and is accepted by some as the definitive on-screen version of Sherlock Holmes. In addi",
      "firstAirYear": null,
      "language": "en",
      "posterUrl": "https://archive.org/services/img/SherlockHolmesGranada",
      "backdropUrl": "https://archive.org/services/img/SherlockHolmesGranada",
      "rating": 7.7,
      "genres": [
        "Drama"
      ],
      "episodes": [
        {
          "episodeNumber": 1,
          "title": "1984 04 24   Sherlock Holmes   A Scandal In Bohemia",
          "overview": "Sherlock Holmes is the name given to the TV series of Sherlock Holmes adaptations produced by British television company Granada Television between 1984 and 1994, with the first two series bearing the title The Adventures Of Sherlock Holmes on screen and being followed by subsequent sub-series bearing the titles of the other short story collections by Arthur Conan Doyle. The series was broadcast on the ITV network in the UK and starred Jeremy Brett as the famous detective. His portrayal remains very popular and is accepted by some as the definitive on-screen version of Sherlock Holmes. In addi",
          "runtimeMinutes": 54,
          "streamUrl": "https://dn600205.us.archive.org/0/items/SherlockHolmesGranada/1984-04-24%20-%20Sherlock%20Holmes%20-%20A%20Scandal%20In%20Bohemia.mp4",
          "format": "mp4",
          "fileSizeBytes": 337994647,
          "durationSeconds": 3257,
          "stillUrl": "https://archive.org/services/img/SherlockHolmesGranada"
        },
        {
          "episodeNumber": 2,
          "title": "1984 05 01   Sherlock Holmes   The Dancing Men",
          "overview": "Sherlock Holmes is the name given to the TV series of Sherlock Holmes adaptations produced by British television company Granada Television between 1984 and 1994, with the first two series bearing the title The Adventures Of Sherlock Holmes on screen and being followed by subsequent sub-series bearing the titles of the other short story collections by Arthur Conan Doyle. The series was broadcast on the ITV network in the UK and starred Jeremy Brett as the famous detective. His portrayal remains very popular and is accepted by some as the definitive on-screen version of Sherlock Holmes. In addi",
          "runtimeMinutes": 55,
          "streamUrl": "https://archive.org/download/SherlockHolmesGranada/1984-05-01%20-%20Sherlock%20Holmes%20-%20The%20Dancing%20Men.mp4",
          "format": "mp4",
          "fileSizeBytes": 339341773,
          "durationSeconds": 3272,
          "stillUrl": "https://archive.org/services/img/SherlockHolmesGranada"
        },
        {
          "episodeNumber": 3,
          "title": "1984 05 08   Sherlock Holmes   The Naval Treaty",
          "overview": "Sherlock Holmes is the name given to the TV series of Sherlock Holmes adaptations produced by British television company Granada Television between 1984 and 1994, with the first two series bearing the title The Adventures Of Sherlock Holmes on screen and being followed by subsequent sub-series bearing the titles of the other short story collections by Arthur Conan Doyle. The series was broadcast on the ITV network in the UK and starred Jeremy Brett as the famous detective. His portrayal remains very popular and is accepted by some as the definitive on-screen version of Sherlock Holmes. In addi",
          "runtimeMinutes": 54,
          "streamUrl": "https://archive.org/download/SherlockHolmesGranada/1984-05-08%20-%20Sherlock%20Holmes%20-%20The%20Naval%20Treaty.mp4",
          "format": "mp4",
          "fileSizeBytes": 335196001,
          "durationSeconds": 3230,
          "stillUrl": "https://archive.org/services/img/SherlockHolmesGranada"
        },
        {
          "episodeNumber": 4,
          "title": "1984 05 15   Sherlock Holmes   The Solitary Cyclist",
          "overview": "Sherlock Holmes is the name given to the TV series of Sherlock Holmes adaptations produced by British television company Granada Television between 1984 and 1994, with the first two series bearing the title The Adventures Of Sherlock Holmes on screen and being followed by subsequent sub-series bearing the titles of the other short story collections by Arthur Conan Doyle. The series was broadcast on the ITV network in the UK and starred Jeremy Brett as the famous detective. His portrayal remains very popular and is accepted by some as the definitive on-screen version of Sherlock Holmes. In addi",
          "runtimeMinutes": 54,
          "streamUrl": "https://archive.org/download/SherlockHolmesGranada/1984-05-15%20-%20Sherlock%20Holmes%20-%20The%20Solitary%20Cyclist%20.mp4",
          "format": "mp4",
          "fileSizeBytes": 335313499,
          "durationSeconds": 3228,
          "stillUrl": "https://archive.org/services/img/SherlockHolmesGranada"
        },
        {
          "episodeNumber": 5,
          "title": "1984 05 22   Sherlock Holmes   The Crooked Man",
          "overview": "Sherlock Holmes is the name given to the TV series of Sherlock Holmes adaptations produced by British television company Granada Television between 1984 and 1994, with the first two series bearing the title The Adventures Of Sherlock Holmes on screen and being followed by subsequent sub-series bearing the titles of the other short story collections by Arthur Conan Doyle. The series was broadcast on the ITV network in the UK and starred Jeremy Brett as the famous detective. His portrayal remains very popular and is accepted by some as the definitive on-screen version of Sherlock Holmes. In addi",
          "runtimeMinutes": 54,
          "streamUrl": "https://archive.org/download/SherlockHolmesGranada/1984-05-22%20-%20Sherlock%20Holmes%20-%20The%20Crooked%20Man.mp4",
          "format": "mp4",
          "fileSizeBytes": 336722311,
          "durationSeconds": 3243,
          "stillUrl": "https://archive.org/services/img/SherlockHolmesGranada"
        },
        {
          "episodeNumber": 6,
          "title": "1984 05 29   Sherlock Holmes   The Speckled Band",
          "overview": "Sherlock Holmes is the name given to the TV series of Sherlock Holmes adaptations produced by British television company Granada Television between 1984 and 1994, with the first two series bearing the title The Adventures Of Sherlock Holmes on screen and being followed by subsequent sub-series bearing the titles of the other short story collections by Arthur Conan Doyle. The series was broadcast on the ITV network in the UK and starred Jeremy Brett as the famous detective. His portrayal remains very popular and is accepted by some as the definitive on-screen version of Sherlock Holmes. In addi",
          "runtimeMinutes": 55,
          "streamUrl": "https://archive.org/download/SherlockHolmesGranada/1984-05-29%20-%20Sherlock%20Holmes%20-%20The%20Speckled%20Band.mp4",
          "format": "mp4",
          "fileSizeBytes": 341983737,
          "durationSeconds": 3296,
          "stillUrl": "https://archive.org/services/img/SherlockHolmesGranada"
        },
        {
          "episodeNumber": 7,
          "title": "1984 06 05   Sherlock Holmes   The Blue Carbuncle",
          "overview": "Sherlock Holmes is the name given to the TV series of Sherlock Holmes adaptations produced by British television company Granada Television between 1984 and 1994, with the first two series bearing the title The Adventures Of Sherlock Holmes on screen and being followed by subsequent sub-series bearing the titles of the other short story collections by Arthur Conan Doyle. The series was broadcast on the ITV network in the UK and starred Jeremy Brett as the famous detective. His portrayal remains very popular and is accepted by some as the definitive on-screen version of Sherlock Holmes. In addi",
          "runtimeMinutes": 54,
          "streamUrl": "https://archive.org/download/SherlockHolmesGranada/1984-06-05%20-%20Sherlock%20Holmes%20-%20The%20Blue%20Carbuncle.mp4",
          "format": "mp4",
          "fileSizeBytes": 337490630,
          "durationSeconds": 3255,
          "stillUrl": "https://archive.org/services/img/SherlockHolmesGranada"
        },
        {
          "episodeNumber": 8,
          "title": "1985 08 25   Sherlock Holmes   The Copper Beeches",
          "overview": "Sherlock Holmes is the name given to the TV series of Sherlock Holmes adaptations produced by British television company Granada Television between 1984 and 1994, with the first two series bearing the title The Adventures Of Sherlock Holmes on screen and being followed by subsequent sub-series bearing the titles of the other short story collections by Arthur Conan Doyle. The series was broadcast on the ITV network in the UK and starred Jeremy Brett as the famous detective. His portrayal remains very popular and is accepted by some as the definitive on-screen version of Sherlock Holmes. In addi",
          "runtimeMinutes": 51,
          "streamUrl": "https://archive.org/download/SherlockHolmesGranada/1985-08-25%20-%20Sherlock%20Holmes%20-%20The%20Copper%20Beeches.mp4",
          "format": "mp4",
          "fileSizeBytes": 319504666,
          "durationSeconds": 3071,
          "stillUrl": "https://archive.org/services/img/SherlockHolmesGranada"
        },
        {
          "episodeNumber": 9,
          "title": "1985 09 01   Sherlock Holmes   The Greek Interpreter",
          "overview": "Sherlock Holmes is the name given to the TV series of Sherlock Holmes adaptations produced by British television company Granada Television between 1984 and 1994, with the first two series bearing the title The Adventures Of Sherlock Holmes on screen and being followed by subsequent sub-series bearing the titles of the other short story collections by Arthur Conan Doyle. The series was broadcast on the ITV network in the UK and starred Jeremy Brett as the famous detective. His portrayal remains very popular and is accepted by some as the definitive on-screen version of Sherlock Holmes. In addi",
          "runtimeMinutes": 50,
          "streamUrl": "https://archive.org/download/SherlockHolmesGranada/1985-09-01%20-%20Sherlock%20Holmes%20-%20The%20Greek%20Interpreter.mp4",
          "format": "mp4",
          "fileSizeBytes": 314410561,
          "durationSeconds": 3026,
          "stillUrl": "https://archive.org/services/img/SherlockHolmesGranada"
        },
        {
          "episodeNumber": 10,
          "title": "1985 09 08   Sherlock Holmes   The Norwood Builder",
          "overview": "Sherlock Holmes is the name given to the TV series of Sherlock Holmes adaptations produced by British television company Granada Television between 1984 and 1994, with the first two series bearing the title The Adventures Of Sherlock Holmes on screen and being followed by subsequent sub-series bearing the titles of the other short story collections by Arthur Conan Doyle. The series was broadcast on the ITV network in the UK and starred Jeremy Brett as the famous detective. His portrayal remains very popular and is accepted by some as the definitive on-screen version of Sherlock Holmes. In addi",
          "runtimeMinutes": 52,
          "streamUrl": "https://archive.org/download/SherlockHolmesGranada/1985-09-08%20-%20Sherlock%20Holmes%20-%20The%20Norwood%20Builder.mp4",
          "format": "mp4",
          "fileSizeBytes": 325647722,
          "durationSeconds": 3131,
          "stillUrl": "https://archive.org/services/img/SherlockHolmesGranada"
        },
        {
          "episodeNumber": 11,
          "title": "1985 09 15   Sherlock Holmes   The Resident Patient",
          "overview": "Sherlock Holmes is the name given to the TV series of Sherlock Holmes adaptations produced by British television company Granada Television between 1984 and 1994, with the first two series bearing the title The Adventures Of Sherlock Holmes on screen and being followed by subsequent sub-series bearing the titles of the other short story collections by Arthur Conan Doyle. The series was broadcast on the ITV network in the UK and starred Jeremy Brett as the famous detective. His portrayal remains very popular and is accepted by some as the definitive on-screen version of Sherlock Holmes. In addi",
          "runtimeMinutes": 51,
          "streamUrl": "https://archive.org/download/SherlockHolmesGranada/1985-09-15%20-%20Sherlock%20Holmes%20-%20The%20Resident%20Patient.mp4",
          "format": "mp4",
          "fileSizeBytes": 319108728,
          "durationSeconds": 3067,
          "stillUrl": "https://archive.org/services/img/SherlockHolmesGranada"
        },
        {
          "episodeNumber": 12,
          "title": "1985 09 22   Sherlock Holmes   The Red Headed League",
          "overview": "Sherlock Holmes is the name given to the TV series of Sherlock Holmes adaptations produced by British television company Granada Television between 1984 and 1994, with the first two series bearing the title The Adventures Of Sherlock Holmes on screen and being followed by subsequent sub-series bearing the titles of the other short story collections by Arthur Conan Doyle. The series was broadcast on the ITV network in the UK and starred Jeremy Brett as the famous detective. His portrayal remains very popular and is accepted by some as the definitive on-screen version of Sherlock Holmes. In addi",
          "runtimeMinutes": 52,
          "streamUrl": "https://archive.org/download/SherlockHolmesGranada/1985-09-22%20-%20Sherlock%20Holmes%20-%20The%20Red%20Headed%20League.mp4",
          "format": "mp4",
          "fileSizeBytes": 322664083,
          "durationSeconds": 3101,
          "stillUrl": "https://archive.org/services/img/SherlockHolmesGranada"
        },
        {
          "episodeNumber": 13,
          "title": "1985 09 29   Sherlock Holmes   The Final Problem",
          "overview": "Sherlock Holmes is the name given to the TV series of Sherlock Holmes adaptations produced by British television company Granada Television between 1984 and 1994, with the first two series bearing the title The Adventures Of Sherlock Holmes on screen and being followed by subsequent sub-series bearing the titles of the other short story collections by Arthur Conan Doyle. The series was broadcast on the ITV network in the UK and starred Jeremy Brett as the famous detective. His portrayal remains very popular and is accepted by some as the definitive on-screen version of Sherlock Holmes. In addi",
          "runtimeMinutes": 51,
          "streamUrl": "https://archive.org/download/SherlockHolmesGranada/1985-09-29%20-%20Sherlock%20Holmes%20-%20The%20Final%20Problem.mp4",
          "format": "mp4",
          "fileSizeBytes": 320705001,
          "durationSeconds": 3083,
          "stillUrl": "https://archive.org/services/img/SherlockHolmesGranada"
        },
        {
          "episodeNumber": 14,
          "title": "1986 07 09   Sherlock Holmes   The Empty House",
          "overview": "Sherlock Holmes is the name given to the TV series of Sherlock Holmes adaptations produced by British television company Granada Television between 1984 and 1994, with the first two series bearing the title The Adventures Of Sherlock Holmes on screen and being followed by subsequent sub-series bearing the titles of the other short story collections by Arthur Conan Doyle. The series was broadcast on the ITV network in the UK and starred Jeremy Brett as the famous detective. His portrayal remains very popular and is accepted by some as the definitive on-screen version of Sherlock Holmes. In addi",
          "runtimeMinutes": 51,
          "streamUrl": "https://archive.org/download/SherlockHolmesGranada/1986-07-09%20-%20Sherlock%20Holmes%20-%20The%20Empty%20House.mp4",
          "format": "mp4",
          "fileSizeBytes": 315456584,
          "durationSeconds": 3040,
          "stillUrl": "https://archive.org/services/img/SherlockHolmesGranada"
        },
        {
          "episodeNumber": 15,
          "title": "1986 07 12   Sherlock Holmes   The Abbey Grange",
          "overview": "Sherlock Holmes is the name given to the TV series of Sherlock Holmes adaptations produced by British television company Granada Television between 1984 and 1994, with the first two series bearing the title The Adventures Of Sherlock Holmes on screen and being followed by subsequent sub-series bearing the titles of the other short story collections by Arthur Conan Doyle. The series was broadcast on the ITV network in the UK and starred Jeremy Brett as the famous detective. His portrayal remains very popular and is accepted by some as the definitive on-screen version of Sherlock Holmes. In addi",
          "runtimeMinutes": 51,
          "streamUrl": "https://archive.org/download/SherlockHolmesGranada/1986-07-12%20-%20Sherlock%20Holmes%20-%20The%20Abbey%20Grange.mp4",
          "format": "mp4",
          "fileSizeBytes": 316392254,
          "durationSeconds": 3048,
          "stillUrl": "https://archive.org/services/img/SherlockHolmesGranada"
        },
        {
          "episodeNumber": 16,
          "title": "1986 07 23   Sherlock Holmes   The Musgrave Ritual",
          "overview": "Sherlock Holmes is the name given to the TV series of Sherlock Holmes adaptations produced by British television company Granada Television between 1984 and 1994, with the first two series bearing the title The Adventures Of Sherlock Holmes on screen and being followed by subsequent sub-series bearing the titles of the other short story collections by Arthur Conan Doyle. The series was broadcast on the ITV network in the UK and starred Jeremy Brett as the famous detective. His portrayal remains very popular and is accepted by some as the definitive on-screen version of Sherlock Holmes. In addi",
          "runtimeMinutes": 52,
          "streamUrl": "https://archive.org/download/SherlockHolmesGranada/1986-07-23%20-%20Sherlock%20Holmes%20-%20The%20Musgrave%20Ritual.mp4",
          "format": "mp4",
          "fileSizeBytes": 321615605,
          "durationSeconds": 3097,
          "stillUrl": "https://archive.org/services/img/SherlockHolmesGranada"
        }
      ]
    },
    {
      "externalRef": "ia-series:ken.-burns.-the.-civil.-war.",
      "sourceSite": "Internet Archive TV",
      "title": "Ken. Burns. The. Civil. War.",
      "overview": "The Civil War is a 1990 American television documentary miniseries created by Ken Burns about the American Civil War. It was first broadcast on PBS on five consecutive nights from September 23 to 28, 1990. Over 39 million viewers tuned in to at least one episode, and viewership averaged more than 14 million viewers each evening, making it the most-watched program ever to air on PBS. It was awarded more than 40 major television and film honors.",
      "firstAirYear": null,
      "language": "eng",
      "posterUrl": "https://archive.org/services/img/ken.-burns.-the.-civil.-war.",
      "backdropUrl": "https://archive.org/services/img/ken.-burns.-the.-civil.-war.",
      "rating": 7.7,
      "genres": [
        "Thriller",
        "Documentary"
      ],
      "episodes": [
        {
          "episodeNumber": 1,
          "title": "Ken.Burns.The.Civil.War.1of9.The.Cause",
          "overview": "The Civil War is a 1990 American television documentary miniseries created by Ken Burns about the American Civil War. It was first broadcast on PBS on five consecutive nights from September 23 to 28, 1990. Over 39 million viewers tuned in to at least one episode, and viewership averaged more than 14 million viewers each evening, making it the most-watched program ever to air on PBS. It was awarded more than 40 major television and film honors.",
          "runtimeMinutes": 99,
          "streamUrl": "https://dn720708.ca.archive.org/0/items/ken.-burns.-the.-civil.-war./Ken.Burns.The.Civil.War.1of9.The.Cause.mp4",
          "format": "mp4",
          "fileSizeBytes": 577471474,
          "durationSeconds": 5957,
          "stillUrl": "https://archive.org/services/img/ken.-burns.-the.-civil.-war."
        },
        {
          "episodeNumber": 2,
          "title": "Ken.Burns.The.Civil.War.2of9.A.Very.Bloody.Affair",
          "overview": "The Civil War is a 1990 American television documentary miniseries created by Ken Burns about the American Civil War. It was first broadcast on PBS on five consecutive nights from September 23 to 28, 1990. Over 39 million viewers tuned in to at least one episode, and viewership averaged more than 14 million viewers each evening, making it the most-watched program ever to air on PBS. It was awarded more than 40 major television and film honors.",
          "runtimeMinutes": 68,
          "streamUrl": "https://archive.org/download/ken.-burns.-the.-civil.-war./Ken.Burns.The.Civil.War.2of9.A.Very.Bloody.Affair.mp4",
          "format": "mp4",
          "fileSizeBytes": 394504273,
          "durationSeconds": 4083,
          "stillUrl": "https://archive.org/services/img/ken.-burns.-the.-civil.-war."
        },
        {
          "episodeNumber": 3,
          "title": "Ken.Burns.The.Civil.War.3of9.Forever.Free",
          "overview": "The Civil War is a 1990 American television documentary miniseries created by Ken Burns about the American Civil War. It was first broadcast on PBS on five consecutive nights from September 23 to 28, 1990. Over 39 million viewers tuned in to at least one episode, and viewership averaged more than 14 million viewers each evening, making it the most-watched program ever to air on PBS. It was awarded more than 40 major television and film honors.",
          "runtimeMinutes": 76,
          "streamUrl": "https://archive.org/download/ken.-burns.-the.-civil.-war./Ken.Burns.The.Civil.War.3of9.Forever.Free.mp4",
          "format": "mp4",
          "fileSizeBytes": 441111575,
          "durationSeconds": 4553,
          "stillUrl": "https://archive.org/services/img/ken.-burns.-the.-civil.-war."
        },
        {
          "episodeNumber": 4,
          "title": "Ken.Burns.The.Civil.War.4of9.Simply.Murder",
          "overview": "The Civil War is a 1990 American television documentary miniseries created by Ken Burns about the American Civil War. It was first broadcast on PBS on five consecutive nights from September 23 to 28, 1990. Over 39 million viewers tuned in to at least one episode, and viewership averaged more than 14 million viewers each evening, making it the most-watched program ever to air on PBS. It was awarded more than 40 major television and film honors.",
          "runtimeMinutes": 62,
          "streamUrl": "https://archive.org/download/ken.-burns.-the.-civil.-war./Ken.Burns.The.Civil.War.4of9.Simply.Murder.mp4",
          "format": "mp4",
          "fileSizeBytes": 359419328,
          "durationSeconds": 3711,
          "stillUrl": "https://archive.org/services/img/ken.-burns.-the.-civil.-war."
        },
        {
          "episodeNumber": 5,
          "title": "Ken.Burns.The.Civil.War.5of9.The.Universe.Of.Battle",
          "overview": "The Civil War is a 1990 American television documentary miniseries created by Ken Burns about the American Civil War. It was first broadcast on PBS on five consecutive nights from September 23 to 28, 1990. Over 39 million viewers tuned in to at least one episode, and viewership averaged more than 14 million viewers each evening, making it the most-watched program ever to air on PBS. It was awarded more than 40 major television and film honors.",
          "runtimeMinutes": 95,
          "streamUrl": "https://archive.org/download/ken.-burns.-the.-civil.-war./Ken.Burns.The.Civil.War.5of9.The.Universe.Of.Battle.mp4",
          "format": "mp4",
          "fileSizeBytes": 556198353,
          "durationSeconds": 5723,
          "stillUrl": "https://archive.org/services/img/ken.-burns.-the.-civil.-war."
        },
        {
          "episodeNumber": 6,
          "title": "Ken.Burns.The.Civil.War.6of9.Valley.Of.The.Shadow.Of.Death",
          "overview": "The Civil War is a 1990 American television documentary miniseries created by Ken Burns about the American Civil War. It was first broadcast on PBS on five consecutive nights from September 23 to 28, 1990. Over 39 million viewers tuned in to at least one episode, and viewership averaged more than 14 million viewers each evening, making it the most-watched program ever to air on PBS. It was awarded more than 40 major television and film honors.",
          "runtimeMinutes": 69,
          "streamUrl": "https://archive.org/download/ken.-burns.-the.-civil.-war./Ken.Burns.The.Civil.War.6of9.Valley.Of.The.Shadow.Of.Death.mp4",
          "format": "mp4",
          "fileSizeBytes": 403276927,
          "durationSeconds": 4159,
          "stillUrl": "https://archive.org/services/img/ken.-burns.-the.-civil.-war."
        },
        {
          "episodeNumber": 7,
          "title": "Ken.Burns.The.Civil.War.7of9.Most.Hallowed.Ground",
          "overview": "The Civil War is a 1990 American television documentary miniseries created by Ken Burns about the American Civil War. It was first broadcast on PBS on five consecutive nights from September 23 to 28, 1990. Over 39 million viewers tuned in to at least one episode, and viewership averaged more than 14 million viewers each evening, making it the most-watched program ever to air on PBS. It was awarded more than 40 major television and film honors.",
          "runtimeMinutes": 72,
          "streamUrl": "https://archive.org/download/ken.-burns.-the.-civil.-war./Ken.Burns.The.Civil.War.7of9.Most.Hallowed.Ground.mp4",
          "format": "mp4",
          "fileSizeBytes": 417975551,
          "durationSeconds": 4310,
          "stillUrl": "https://archive.org/services/img/ken.-burns.-the.-civil.-war."
        },
        {
          "episodeNumber": 8,
          "title": "Ken.Burns.The.Civil.War.8of9.War.Is.All.Hell",
          "overview": "The Civil War is a 1990 American television documentary miniseries created by Ken Burns about the American Civil War. It was first broadcast on PBS on five consecutive nights from September 23 to 28, 1990. Over 39 million viewers tuned in to at least one episode, and viewership averaged more than 14 million viewers each evening, making it the most-watched program ever to air on PBS. It was awarded more than 40 major television and film honors.",
          "runtimeMinutes": 69,
          "streamUrl": "https://archive.org/download/ken.-burns.-the.-civil.-war./Ken.Burns.The.Civil.War.8of9.War.Is.All.Hell.mp4",
          "format": "mp4",
          "fileSizeBytes": 399813462,
          "durationSeconds": 4123,
          "stillUrl": "https://archive.org/services/img/ken.-burns.-the.-civil.-war."
        },
        {
          "episodeNumber": 9,
          "title": "Ken.Burns.The.Civil.War.9of9.The.Better.Angels.Of.Our.Nature",
          "overview": "The Civil War is a 1990 American television documentary miniseries created by Ken Burns about the American Civil War. It was first broadcast on PBS on five consecutive nights from September 23 to 28, 1990. Over 39 million viewers tuned in to at least one episode, and viewership averaged more than 14 million viewers each evening, making it the most-watched program ever to air on PBS. It was awarded more than 40 major television and film honors.",
          "runtimeMinutes": 69,
          "streamUrl": "https://archive.org/download/ken.-burns.-the.-civil.-war./Ken.Burns.The.Civil.War.9of9.The.Better.Angels.Of.Our.Nature.mp4",
          "format": "mp4",
          "fileSizeBytes": 398501084,
          "durationSeconds": 4115,
          "stillUrl": "https://archive.org/services/img/ken.-burns.-the.-civil.-war."
        }
      ]
    },
    {
      "externalRef": "ia-series:total-drama-all-episodes",
      "sourceSite": "Internet Archive TV",
      "title": "Total Drama All Episodes",
      "overview": "Total Drama all episodes.",
      "firstAirYear": null,
      "language": "en",
      "posterUrl": "https://archive.org/services/img/total-drama-all-episodes",
      "backdropUrl": "https://archive.org/services/img/total-drama-all-episodes",
      "rating": 7.7,
      "genres": [
        "Drama"
      ],
      "episodes": [
        {
          "episodeNumber": 1,
          "title": "01. Total Drama Island   Episode 1   Not So Happy Campers Part 1",
          "overview": "Total Drama all episodes.",
          "runtimeMinutes": 22,
          "streamUrl": "https://dn720305.ca.archive.org/0/items/total-drama-all-episodes/01.Total%20Drama%20Island/01.%20Total%20Drama%20Island%20-%20Episode%201%20-%20Not%20So%20Happy%20Campers%20Part%201.mp4",
          "format": "mp4",
          "fileSizeBytes": 179332932,
          "durationSeconds": 1326,
          "stillUrl": "https://archive.org/services/img/total-drama-all-episodes"
        },
        {
          "episodeNumber": 2,
          "title": "02. Total Drama Island   Episode 2   Not So Happy Campers Part 2",
          "overview": "Total Drama all episodes.",
          "runtimeMinutes": 22,
          "streamUrl": "https://archive.org/download/total-drama-all-episodes/01.Total%20Drama%20Island/02.%20Total%20Drama%20Island%20-%20Episode%202%20-%20Not%20So%20Happy%20Campers%20Part%202.mp4",
          "format": "mp4",
          "fileSizeBytes": 177667245,
          "durationSeconds": 1326,
          "stillUrl": "https://archive.org/services/img/total-drama-all-episodes"
        },
        {
          "episodeNumber": 3,
          "title": "03. Total Drama Island   Episode 3   The Big Sleep",
          "overview": "Total Drama all episodes.",
          "runtimeMinutes": 22,
          "streamUrl": "https://archive.org/download/total-drama-all-episodes/01.Total%20Drama%20Island/03.%20Total%20Drama%20Island%20-%20Episode%203%20-%20The%20Big%20Sleep.mp4",
          "format": "mp4",
          "fileSizeBytes": 202993584,
          "durationSeconds": 1326,
          "stillUrl": "https://archive.org/services/img/total-drama-all-episodes"
        },
        {
          "episodeNumber": 4,
          "title": "04. Total Drama Island   Episode 4   Dodgebrawl",
          "overview": "Total Drama all episodes.",
          "runtimeMinutes": 22,
          "streamUrl": "https://archive.org/download/total-drama-all-episodes/01.Total%20Drama%20Island/04.%20Total%20Drama%20Island%20-%20Episode%204%20-%20Dodgebrawl.mp4",
          "format": "mp4",
          "fileSizeBytes": 243609773,
          "durationSeconds": 1328,
          "stillUrl": "https://archive.org/services/img/total-drama-all-episodes"
        },
        {
          "episodeNumber": 5,
          "title": "05. Total Drama Island   Episode 5   Not Quite Famous",
          "overview": "Total Drama all episodes.",
          "runtimeMinutes": 22,
          "streamUrl": "https://archive.org/download/total-drama-all-episodes/01.Total%20Drama%20Island/05.%20Total%20Drama%20Island%20-%20Episode%205%20-%20Not%20Quite%20Famous.mp4",
          "format": "mp4",
          "fileSizeBytes": 203768805,
          "durationSeconds": 1328,
          "stillUrl": "https://archive.org/services/img/total-drama-all-episodes"
        },
        {
          "episodeNumber": 6,
          "title": "06. Total Drama Island   Episode 6   The Sucky Outdoors",
          "overview": "Total Drama all episodes.",
          "runtimeMinutes": 22,
          "streamUrl": "https://archive.org/download/total-drama-all-episodes/01.Total%20Drama%20Island/06.%20Total%20Drama%20Island%20-%20Episode%206%20-%20The%20Sucky%20Outdoors.mp4",
          "format": "mp4",
          "fileSizeBytes": 188404507,
          "durationSeconds": 1326,
          "stillUrl": "https://archive.org/services/img/total-drama-all-episodes"
        },
        {
          "episodeNumber": 7,
          "title": "07. Total Drama Island   Episode 7   Phobia Factor",
          "overview": "Total Drama all episodes.",
          "runtimeMinutes": 22,
          "streamUrl": "https://archive.org/download/total-drama-all-episodes/01.Total%20Drama%20Island/07.%20Total%20Drama%20Island%20-%20Episode%207%20-%20Phobia%20Factor.mp4",
          "format": "mp4",
          "fileSizeBytes": 186911356,
          "durationSeconds": 1326,
          "stillUrl": "https://archive.org/services/img/total-drama-all-episodes"
        },
        {
          "episodeNumber": 8,
          "title": "08. Total Drama Island   Episode 8   Up the Creek",
          "overview": "Total Drama all episodes.",
          "runtimeMinutes": 22,
          "streamUrl": "https://archive.org/download/total-drama-all-episodes/01.Total%20Drama%20Island/08.%20Total%20Drama%20Island%20-%20Episode%208%20-%20Up%20the%20Creek.mp4",
          "format": "mp4",
          "fileSizeBytes": 273528686,
          "durationSeconds": 1326,
          "stillUrl": "https://archive.org/services/img/total-drama-all-episodes"
        },
        {
          "episodeNumber": 9,
          "title": "09. Total Drama Island   Episode 9   Paintball Deer Hunter",
          "overview": "Total Drama all episodes.",
          "runtimeMinutes": 22,
          "streamUrl": "https://archive.org/download/total-drama-all-episodes/01.Total%20Drama%20Island/09.%20Total%20Drama%20Island%20-%20Episode%209%20-%20Paintball%20Deer%20Hunter.mp4",
          "format": "mp4",
          "fileSizeBytes": 213359751,
          "durationSeconds": 1314,
          "stillUrl": "https://archive.org/services/img/total-drama-all-episodes"
        },
        {
          "episodeNumber": 10,
          "title": "10. Total Drama Island   Episode 10   If You Can't Take The Heat",
          "overview": "Total Drama all episodes.",
          "runtimeMinutes": 22,
          "streamUrl": "https://archive.org/download/total-drama-all-episodes/01.Total%20Drama%20Island/10.%20Total%20Drama%20Island%20-%20Episode%2010%20-%20If%20You%20Can't%20Take%20The%20Heat.mp4",
          "format": "mp4",
          "fileSizeBytes": 181176423,
          "durationSeconds": 1324,
          "stillUrl": "https://archive.org/services/img/total-drama-all-episodes"
        },
        {
          "episodeNumber": 11,
          "title": "11. Total Drama Island   Episode 11   Who Can You Trust",
          "overview": "Total Drama all episodes.",
          "runtimeMinutes": 22,
          "streamUrl": "https://archive.org/download/total-drama-all-episodes/01.Total%20Drama%20Island/11.%20Total%20Drama%20Island%20-%20Episode%2011%20-%20Who%20Can%20You%20Trust.mp4",
          "format": "mp4",
          "fileSizeBytes": 210912415,
          "durationSeconds": 1326,
          "stillUrl": "https://archive.org/services/img/total-drama-all-episodes"
        },
        {
          "episodeNumber": 12,
          "title": "12. Total Drama Island   Episode 12   Basic Straining",
          "overview": "Total Drama all episodes.",
          "runtimeMinutes": 22,
          "streamUrl": "https://archive.org/download/total-drama-all-episodes/01.Total%20Drama%20Island/12.%20Total%20Drama%20Island%20-%20Episode%2012%20-%20Basic%20Straining.mp4",
          "format": "mp4",
          "fileSizeBytes": 171752232,
          "durationSeconds": 1326,
          "stillUrl": "https://archive.org/services/img/total-drama-all-episodes"
        },
        {
          "episodeNumber": 13,
          "title": "13. Total Drama Island   Episode 13   X Treme Torture",
          "overview": "Total Drama all episodes.",
          "runtimeMinutes": 22,
          "streamUrl": "https://archive.org/download/total-drama-all-episodes/01.Total%20Drama%20Island/13.%20Total%20Drama%20Island%20-%20Episode%2013%20-%20X%20Treme%20Torture.mp4",
          "format": "mp4",
          "fileSizeBytes": 226509113,
          "durationSeconds": 1328,
          "stillUrl": "https://archive.org/services/img/total-drama-all-episodes"
        },
        {
          "episodeNumber": 14,
          "title": "14. Total Drama Island   Episode 14   Bunch of Disgustingness",
          "overview": "Total Drama all episodes.",
          "runtimeMinutes": 22,
          "streamUrl": "https://archive.org/download/total-drama-all-episodes/01.Total%20Drama%20Island/14.%20Total%20Drama%20Island%20-%20Episode%2014%20-%20Bunch%20of%20Disgustingness.mp4",
          "format": "mp4",
          "fileSizeBytes": 233507733,
          "durationSeconds": 1326,
          "stillUrl": "https://archive.org/services/img/total-drama-all-episodes"
        },
        {
          "episodeNumber": 15,
          "title": "15. Total Drama Island   Episode 15   No Pain, No Game",
          "overview": "Total Drama all episodes.",
          "runtimeMinutes": 22,
          "streamUrl": "https://archive.org/download/total-drama-all-episodes/01.Total%20Drama%20Island/15.%20Total%20Drama%20Island%20-%20Episode%2015%20-%20No%20Pain%2C%20No%20Game.mp4",
          "format": "mp4",
          "fileSizeBytes": 224739305,
          "durationSeconds": 1326,
          "stillUrl": "https://archive.org/services/img/total-drama-all-episodes"
        },
        {
          "episodeNumber": 16,
          "title": "16. Total Drama Island   Episode 16   Search and Do Not Destroy",
          "overview": "Total Drama all episodes.",
          "runtimeMinutes": 22,
          "streamUrl": "https://archive.org/download/total-drama-all-episodes/01.Total%20Drama%20Island/16.%20Total%20Drama%20Island%20-%20Episode%2016%20-%20Search%20and%20Do%20Not%20Destroy.mp4",
          "format": "mp4",
          "fileSizeBytes": 217400957,
          "durationSeconds": 1328,
          "stillUrl": "https://archive.org/services/img/total-drama-all-episodes"
        }
      ]
    },
    {
      "externalRef": "ia-series:bevhill-s01e01-36",
      "sourceSite": "Internet Archive TV",
      "title": "beverly hillbillies s01 e01-18",
      "overview": "public domain episodes of the beverly hillbillies",
      "firstAirYear": null,
      "language": "en",
      "posterUrl": "https://archive.org/services/img/bevhill-s01e01-36",
      "backdropUrl": "https://archive.org/services/img/bevhill-s01e01-36",
      "rating": 7.7,
      "genres": [
        "Drama"
      ],
      "episodes": [
        {
          "episodeNumber": 1,
          "title": "S01e21 jedPlaysSolomon",
          "overview": "public domain episodes of the beverly hillbillies",
          "runtimeMinutes": 25,
          "streamUrl": "https://dn720004.ca.archive.org/0/items/bevhill-s01e01-36/S01e21_jedPlaysSolomon.mp4",
          "format": "mp4",
          "fileSizeBytes": 218948121,
          "durationSeconds": 1495,
          "stillUrl": "https://archive.org/services/img/bevhill-s01e01-36"
        },
        {
          "episodeNumber": 2,
          "title": "s01e01 The Clampetts Strike Oil",
          "overview": "public domain episodes of the beverly hillbillies",
          "runtimeMinutes": 25,
          "streamUrl": "https://archive.org/download/bevhill-s01e01-36/s01e01-The-Clampetts-Strike-Oil.mp4",
          "format": "mp4",
          "fileSizeBytes": 195406971,
          "durationSeconds": 1526,
          "stillUrl": "https://archive.org/services/img/bevhill-s01e01-36"
        },
        {
          "episodeNumber": 3,
          "title": "s01e02 Getting Settled",
          "overview": "public domain episodes of the beverly hillbillies",
          "runtimeMinutes": 26,
          "streamUrl": "https://archive.org/download/bevhill-s01e01-36/s01e02-Getting-Settled.mp4",
          "format": "mp4",
          "fileSizeBytes": 209019962,
          "durationSeconds": 1580,
          "stillUrl": "https://archive.org/services/img/bevhill-s01e01-36"
        },
        {
          "episodeNumber": 4,
          "title": "s01e03 Meanwhile Back At The Cabin",
          "overview": "public domain episodes of the beverly hillbillies",
          "runtimeMinutes": 25,
          "streamUrl": "https://archive.org/download/bevhill-s01e01-36/s01e03_Meanwhile_Back_At_The_Cabin.mp4",
          "format": "mp4",
          "fileSizeBytes": 234752811,
          "durationSeconds": 1504,
          "stillUrl": "https://archive.org/services/img/bevhill-s01e01-36"
        },
        {
          "episodeNumber": 5,
          "title": "s01e04 The Clampetts Meet Mrs Drysdale",
          "overview": "public domain episodes of the beverly hillbillies",
          "runtimeMinutes": 26,
          "streamUrl": "https://archive.org/download/bevhill-s01e01-36/s01e04-The-Clampetts-Meet-Mrs-Drysdale.mp4",
          "format": "mp4",
          "fileSizeBytes": 205093947,
          "durationSeconds": 1576,
          "stillUrl": "https://archive.org/services/img/bevhill-s01e01-36"
        },
        {
          "episodeNumber": 6,
          "title": "s01e05 Jed Buys Stock",
          "overview": "public domain episodes of the beverly hillbillies",
          "runtimeMinutes": 24,
          "streamUrl": "https://archive.org/download/bevhill-s01e01-36/s01e05_Jed_Buys_Stock.mp4",
          "format": "mp4",
          "fileSizeBytes": 190428498,
          "durationSeconds": 1462,
          "stillUrl": "https://archive.org/services/img/bevhill-s01e01-36"
        },
        {
          "episodeNumber": 7,
          "title": "s01e06 Trick Or Treat",
          "overview": "public domain episodes of the beverly hillbillies",
          "runtimeMinutes": 25,
          "streamUrl": "https://archive.org/download/bevhill-s01e01-36/s01e06_Trick_Or_Treat.mp4",
          "format": "mp4",
          "fileSizeBytes": 109906226,
          "durationSeconds": 1513,
          "stillUrl": "https://archive.org/services/img/bevhill-s01e01-36"
        },
        {
          "episodeNumber": 8,
          "title": "s01e07 The Servants",
          "overview": "public domain episodes of the beverly hillbillies",
          "runtimeMinutes": 26,
          "streamUrl": "https://archive.org/download/bevhill-s01e01-36/s01e07-The-Servants.mp4",
          "format": "mp4",
          "fileSizeBytes": 205008986,
          "durationSeconds": 1562,
          "stillUrl": "https://archive.org/services/img/bevhill-s01e01-36"
        },
        {
          "episodeNumber": 9,
          "title": "s01e08 Jethro Goes to School",
          "overview": "public domain episodes of the beverly hillbillies",
          "runtimeMinutes": 26,
          "streamUrl": "https://archive.org/download/bevhill-s01e01-36/s01e08-Jethro-Goes-to-School.mp4",
          "format": "mp4",
          "fileSizeBytes": 206717548,
          "durationSeconds": 1581,
          "stillUrl": "https://archive.org/services/img/bevhill-s01e01-36"
        },
        {
          "episodeNumber": 10,
          "title": "s01e09 Ellys First Date",
          "overview": "public domain episodes of the beverly hillbillies",
          "runtimeMinutes": 25,
          "streamUrl": "https://archive.org/download/bevhill-s01e01-36/s01e09_Ellys_First_Date.mp4",
          "format": "mp4",
          "fileSizeBytes": 108680386,
          "durationSeconds": 1496,
          "stillUrl": "https://archive.org/services/img/bevhill-s01e01-36"
        },
        {
          "episodeNumber": 11,
          "title": "s01e10 Pygmalion and Elly",
          "overview": "public domain episodes of the beverly hillbillies",
          "runtimeMinutes": 26,
          "streamUrl": "https://archive.org/download/bevhill-s01e01-36/s01e10-Pygmalion-and-Elly.mp4",
          "format": "mp4",
          "fileSizeBytes": 207921713,
          "durationSeconds": 1573,
          "stillUrl": "https://archive.org/services/img/bevhill-s01e01-36"
        },
        {
          "episodeNumber": 12,
          "title": "s01e11 Elly Races Jethrine",
          "overview": "public domain episodes of the beverly hillbillies",
          "runtimeMinutes": 25,
          "streamUrl": "https://archive.org/download/bevhill-s01e01-36/s01e11_Elly_Races_Jethrine.mp4",
          "format": "mp4",
          "fileSizeBytes": 225984646,
          "durationSeconds": 1492,
          "stillUrl": "https://archive.org/services/img/bevhill-s01e01-36"
        },
        {
          "episodeNumber": 13,
          "title": "s01e12 The Great Fued",
          "overview": "public domain episodes of the beverly hillbillies",
          "runtimeMinutes": 25,
          "streamUrl": "https://archive.org/download/bevhill-s01e01-36/s01e12_The_Great_Fued.mp4",
          "format": "mp4",
          "fileSizeBytes": 231662234,
          "durationSeconds": 1494,
          "stillUrl": "https://archive.org/services/img/bevhill-s01e01-36"
        },
        {
          "episodeNumber": 14,
          "title": "s01e13 Home For Christmas",
          "overview": "public domain episodes of the beverly hillbillies",
          "runtimeMinutes": 25,
          "streamUrl": "https://archive.org/download/bevhill-s01e01-36/s01e13_Home_For_Christmas.mp4",
          "format": "mp4",
          "fileSizeBytes": 222989700,
          "durationSeconds": 1508,
          "stillUrl": "https://archive.org/services/img/bevhill-s01e01-36"
        },
        {
          "episodeNumber": 15,
          "title": "s01e14 No Place Like Home",
          "overview": "public domain episodes of the beverly hillbillies",
          "runtimeMinutes": 25,
          "streamUrl": "https://archive.org/download/bevhill-s01e01-36/s01e14_No_Place_Like_Home.mp4",
          "format": "mp4",
          "fileSizeBytes": 217709844,
          "durationSeconds": 1508,
          "stillUrl": "https://archive.org/services/img/bevhill-s01e01-36"
        },
        {
          "episodeNumber": 16,
          "title": "s01e15 Jed Rescues Pearl",
          "overview": "public domain episodes of the beverly hillbillies",
          "runtimeMinutes": 25,
          "streamUrl": "https://archive.org/download/bevhill-s01e01-36/s01e15_Jed_Rescues_Pearl.mp4",
          "format": "mp4",
          "fileSizeBytes": 237118662,
          "durationSeconds": 1495,
          "stillUrl": "https://archive.org/services/img/bevhill-s01e01-36"
        }
      ]
    },
    {
      "externalRef": "ia-series:TexRittrerCollection",
      "sourceSite": "Internet Archive TV",
      "title": "Tex Ritter Collection",
      "overview": "Public domain movies featuring Western star Tex Ritter",
      "firstAirYear": null,
      "language": "en",
      "posterUrl": "https://archive.org/services/img/TexRittrerCollection",
      "backdropUrl": "https://archive.org/services/img/TexRittrerCollection",
      "rating": 7.7,
      "genres": [
        "Drama"
      ],
      "episodes": [
        {
          "episodeNumber": 1,
          "title": "ArizonaDays(1937)",
          "overview": "Public domain movies featuring Western star Tex Ritter",
          "runtimeMinutes": 52,
          "streamUrl": "https://dn710702.ca.archive.org/0/items/TexRittrerCollection/ArizonaDays(1937).mp4",
          "format": "mp4",
          "fileSizeBytes": 192092337,
          "durationSeconds": 3132,
          "stillUrl": "https://archive.org/services/img/TexRittrerCollection"
        },
        {
          "episodeNumber": 2,
          "title": "CowboyfromSundown(1940)",
          "overview": "Public domain movies featuring Western star Tex Ritter",
          "runtimeMinutes": 54,
          "streamUrl": "https://archive.org/download/TexRittrerCollection/CowboyfromSundown(1940).mp4",
          "format": "mp4",
          "fileSizeBytes": 195490856,
          "durationSeconds": 3232,
          "stillUrl": "https://archive.org/services/img/TexRittrerCollection"
        },
        {
          "episodeNumber": 3,
          "title": "DeadorAlive(1944)",
          "overview": "Public domain movies featuring Western star Tex Ritter",
          "runtimeMinutes": 53,
          "streamUrl": "https://archive.org/download/TexRittrerCollection/DeadorAlive(1944).mp4",
          "format": "mp4",
          "fileSizeBytes": 214322735,
          "durationSeconds": 3195,
          "stillUrl": "https://archive.org/services/img/TexRittrerCollection"
        },
        {
          "episodeNumber": 4,
          "title": "DowntheWyomingTrail(1939)",
          "overview": "Public domain movies featuring Western star Tex Ritter",
          "runtimeMinutes": 62,
          "streamUrl": "https://archive.org/download/TexRittrerCollection/DowntheWyomingTrail(1939).mp4",
          "format": "mp4",
          "fileSizeBytes": 234177070,
          "durationSeconds": 3736,
          "stillUrl": "https://archive.org/services/img/TexRittrerCollection"
        },
        {
          "episodeNumber": 5,
          "title": "EnemyoftheLaw(1945)",
          "overview": "Public domain movies featuring Western star Tex Ritter",
          "runtimeMinutes": 62,
          "streamUrl": "https://archive.org/download/TexRittrerCollection/EnemyoftheLaw(1945).mp4",
          "format": "mp4",
          "fileSizeBytes": 253646700,
          "durationSeconds": 3703,
          "stillUrl": "https://archive.org/services/img/TexRittrerCollection"
        },
        {
          "episodeNumber": 6,
          "title": "GangstersoftheFrontier1944",
          "overview": "Public domain movies featuring Western star Tex Ritter",
          "runtimeMinutes": 54,
          "streamUrl": "https://archive.org/download/TexRittrerCollection/GangstersoftheFrontier1944.mp4",
          "format": "mp4",
          "fileSizeBytes": 257033034,
          "durationSeconds": 3260,
          "stillUrl": "https://archive.org/services/img/TexRittrerCollection"
        },
        {
          "episodeNumber": 7,
          "title": "HittintheTrail1937",
          "overview": "Public domain movies featuring Western star Tex Ritter",
          "runtimeMinutes": 57,
          "streamUrl": "https://archive.org/download/TexRittrerCollection/HittintheTrail1937.mp4",
          "format": "mp4",
          "fileSizeBytes": 202114924,
          "durationSeconds": 3449,
          "stillUrl": "https://archive.org/services/img/TexRittrerCollection"
        },
        {
          "episodeNumber": 8,
          "title": "MarkedforMurder1945",
          "overview": "Public domain movies featuring Western star Tex Ritter",
          "runtimeMinutes": 47,
          "streamUrl": "https://archive.org/download/TexRittrerCollection/MarkedforMurder1945.mp4",
          "format": "mp4",
          "fileSizeBytes": 242468166,
          "durationSeconds": 2806,
          "stillUrl": "https://archive.org/services/img/TexRittrerCollection"
        },
        {
          "episodeNumber": 9,
          "title": "RidersoftheRockies1937",
          "overview": "Public domain movies featuring Western star Tex Ritter",
          "runtimeMinutes": 56,
          "streamUrl": "https://archive.org/download/TexRittrerCollection/RidersoftheRockies1937.mp4",
          "format": "mp4",
          "fileSizeBytes": 215685932,
          "durationSeconds": 3346,
          "stillUrl": "https://archive.org/services/img/TexRittrerCollection"
        },
        {
          "episodeNumber": 10,
          "title": "RollinPlains1938",
          "overview": "Public domain movies featuring Western star Tex Ritter",
          "runtimeMinutes": 56,
          "streamUrl": "https://archive.org/download/TexRittrerCollection/RollinPlains1938.mp4",
          "format": "mp4",
          "fileSizeBytes": 262874797,
          "durationSeconds": 3360,
          "stillUrl": "https://archive.org/services/img/TexRittrerCollection"
        },
        {
          "episodeNumber": 11,
          "title": "SingCowboySing1937",
          "overview": "Public domain movies featuring Western star Tex Ritter",
          "runtimeMinutes": 59,
          "streamUrl": "https://archive.org/download/TexRittrerCollection/SingCowboySing1937.mp4",
          "format": "mp4",
          "fileSizeBytes": 233615744,
          "durationSeconds": 3520,
          "stillUrl": "https://archive.org/services/img/TexRittrerCollection"
        },
        {
          "episodeNumber": 12,
          "title": "SongOfTheGringo1936",
          "overview": "Public domain movies featuring Western star Tex Ritter",
          "runtimeMinutes": 62,
          "streamUrl": "https://archive.org/download/TexRittrerCollection/SongOfTheGringo1936.mp4",
          "format": "mp4",
          "fileSizeBytes": 260759259,
          "durationSeconds": 3691,
          "stillUrl": "https://archive.org/services/img/TexRittrerCollection"
        },
        {
          "episodeNumber": 13,
          "title": "TakeMeBacktoOklahoma1940",
          "overview": "Public domain movies featuring Western star Tex Ritter",
          "runtimeMinutes": 61,
          "streamUrl": "https://archive.org/download/TexRittrerCollection/TakeMeBacktoOklahoma1940.mp4",
          "format": "mp4",
          "fileSizeBytes": 228781908,
          "durationSeconds": 3667,
          "stillUrl": "https://archive.org/services/img/TexRittrerCollection"
        },
        {
          "episodeNumber": 14,
          "title": "TexRidesWithTheBoyScouts1937",
          "overview": "Public domain movies featuring Western star Tex Ritter",
          "runtimeMinutes": 62,
          "streamUrl": "https://archive.org/download/TexRittrerCollection/TexRidesWithTheBoyScouts1937.mp4",
          "format": "mp4",
          "fileSizeBytes": 315850687,
          "durationSeconds": 3733,
          "stillUrl": "https://archive.org/services/img/TexRittrerCollection"
        },
        {
          "episodeNumber": 15,
          "title": "TheMysteryofTheHoodedHorseman1937",
          "overview": "Public domain movies featuring Western star Tex Ritter",
          "runtimeMinutes": 60,
          "streamUrl": "https://archive.org/download/TexRittrerCollection/TheMysteryofTheHoodedHorseman1937.mp4",
          "format": "mp4",
          "fileSizeBytes": 241819799,
          "durationSeconds": 3575,
          "stillUrl": "https://archive.org/services/img/TexRittrerCollection"
        },
        {
          "episodeNumber": 16,
          "title": "TheRidersoftheFrontier1939",
          "overview": "Public domain movies featuring Western star Tex Ritter",
          "runtimeMinutes": 58,
          "streamUrl": "https://archive.org/download/TexRittrerCollection/TheRidersoftheFrontier1939.mp4",
          "format": "mp4",
          "fileSizeBytes": 195865671,
          "durationSeconds": 3493,
          "stillUrl": "https://archive.org/services/img/TexRittrerCollection"
        }
      ]
    },
    {
      "externalRef": "ia-series:Petticoat_Junction_Series",
      "sourceSite": "Internet Archive TV",
      "title": "Petticoat Junction",
      "overview": "Petticoat Junction is an American situation comedy that originally aired on CBS from September 1963 to April 1970. The series takes place at the Shady Rest Hotel, which is run by Kate Bradley, her Uncle Joe Carson, and her three daughters Billie Jo, Bobbie Jo, and Betty Jo Bradley. The show follows the goings-on at the rural Shady Rest Hotel. Widow Kate Bradley (Bea Benaderet) is the proprietor. Her lazy-but-lovable Uncle Joe Carson (Edgar Buchanan) helps her in the day-to-day running of the hotel while she serves as a mediator in the various minor crises that befall her three beautiful daught",
      "firstAirYear": null,
      "language": "en",
      "posterUrl": "https://archive.org/services/img/Petticoat_Junction_Series",
      "backdropUrl": "https://archive.org/services/img/Petticoat_Junction_Series",
      "rating": 7.7,
      "genres": [
        "Comedy"
      ],
      "episodes": [
        {
          "episodeNumber": 1,
          "title": "Petticoat Junction S01E01   Spur Lane to Shady Rest (Part 1 of 2)",
          "overview": "Petticoat Junction is an American situation comedy that originally aired on CBS from September 1963 to April 1970. The series takes place at the Shady Rest Hotel, which is run by Kate Bradley, her Uncle Joe Carson, and her three daughters Billie Jo, Bobbie Jo, and Betty Jo Bradley. The show follows the goings-on at the rural Shady Rest Hotel. Widow Kate Bradley (Bea Benaderet) is the proprietor. Her lazy-but-lovable Uncle Joe Carson (Edgar Buchanan) helps her in the day-to-day running of the hotel while she serves as a mediator in the various minor crises that befall her three beautiful daught",
          "runtimeMinutes": 26,
          "streamUrl": "https://dn800205.us.archive.org/0/items/Petticoat_Junction_Series/Petticoat%20Junction%20-%20Season%201/Petticoat%20Junction%20S01E01%20-%20Spur%20Lane%20to%20Shady%20Rest%20(Part%201%20of%202).mp4",
          "format": "mp4",
          "fileSizeBytes": 159882756,
          "durationSeconds": 1544,
          "stillUrl": "https://archive.org/services/img/Petticoat_Junction_Series"
        },
        {
          "episodeNumber": 2,
          "title": "Petticoat Junction S01E02   Quick, Hide the Railroad (Part 2 of 2)",
          "overview": "Petticoat Junction is an American situation comedy that originally aired on CBS from September 1963 to April 1970. The series takes place at the Shady Rest Hotel, which is run by Kate Bradley, her Uncle Joe Carson, and her three daughters Billie Jo, Bobbie Jo, and Betty Jo Bradley. The show follows the goings-on at the rural Shady Rest Hotel. Widow Kate Bradley (Bea Benaderet) is the proprietor. Her lazy-but-lovable Uncle Joe Carson (Edgar Buchanan) helps her in the day-to-day running of the hotel while she serves as a mediator in the various minor crises that befall her three beautiful daught",
          "runtimeMinutes": 26,
          "streamUrl": "https://archive.org/download/Petticoat_Junction_Series/Petticoat%20Junction%20-%20Season%201/Petticoat%20Junction%20S01E02%20-%20Quick%2C%20Hide%20the%20Railroad%20(Part%202%20of%202).mp4",
          "format": "mp4",
          "fileSizeBytes": 159577582,
          "durationSeconds": 1540,
          "stillUrl": "https://archive.org/services/img/Petticoat_Junction_Series"
        },
        {
          "episodeNumber": 3,
          "title": "Petticoat Junction S01E03   The President Who Came to Dinner (Part 1 of 2)",
          "overview": "Petticoat Junction is an American situation comedy that originally aired on CBS from September 1963 to April 1970. The series takes place at the Shady Rest Hotel, which is run by Kate Bradley, her Uncle Joe Carson, and her three daughters Billie Jo, Bobbie Jo, and Betty Jo Bradley. The show follows the goings-on at the rural Shady Rest Hotel. Widow Kate Bradley (Bea Benaderet) is the proprietor. Her lazy-but-lovable Uncle Joe Carson (Edgar Buchanan) helps her in the day-to-day running of the hotel while she serves as a mediator in the various minor crises that befall her three beautiful daught",
          "runtimeMinutes": 26,
          "streamUrl": "https://archive.org/download/Petticoat_Junction_Series/Petticoat%20Junction%20-%20Season%201/Petticoat%20Junction%20S01E03%20-%20The%20President%20Who%20Came%20to%20Dinner%20(Part%201%20of%202).mp4",
          "format": "mp4",
          "fileSizeBytes": 159588731,
          "durationSeconds": 1539,
          "stillUrl": "https://archive.org/services/img/Petticoat_Junction_Series"
        },
        {
          "episodeNumber": 4,
          "title": "Petticoat Junction S01E04   Is There a Doctor in the Roundhouse (Part 2 of 2)",
          "overview": "Petticoat Junction is an American situation comedy that originally aired on CBS from September 1963 to April 1970. The series takes place at the Shady Rest Hotel, which is run by Kate Bradley, her Uncle Joe Carson, and her three daughters Billie Jo, Bobbie Jo, and Betty Jo Bradley. The show follows the goings-on at the rural Shady Rest Hotel. Widow Kate Bradley (Bea Benaderet) is the proprietor. Her lazy-but-lovable Uncle Joe Carson (Edgar Buchanan) helps her in the day-to-day running of the hotel while she serves as a mediator in the various minor crises that befall her three beautiful daught",
          "runtimeMinutes": 26,
          "streamUrl": "https://archive.org/download/Petticoat_Junction_Series/Petticoat%20Junction%20-%20Season%201/Petticoat%20Junction%20S01E04%20-%20Is%20There%20a%20Doctor%20in%20the%20Roundhouse%20(Part%202%20of%202).mp4",
          "format": "mp4",
          "fileSizeBytes": 159700857,
          "durationSeconds": 1542,
          "stillUrl": "https://archive.org/services/img/Petticoat_Junction_Series"
        },
        {
          "episodeNumber": 5,
          "title": "Petticoat Junction S01E05   The Courtship of Floyd Smoot",
          "overview": "Petticoat Junction is an American situation comedy that originally aired on CBS from September 1963 to April 1970. The series takes place at the Shady Rest Hotel, which is run by Kate Bradley, her Uncle Joe Carson, and her three daughters Billie Jo, Bobbie Jo, and Betty Jo Bradley. The show follows the goings-on at the rural Shady Rest Hotel. Widow Kate Bradley (Bea Benaderet) is the proprietor. Her lazy-but-lovable Uncle Joe Carson (Edgar Buchanan) helps her in the day-to-day running of the hotel while she serves as a mediator in the various minor crises that befall her three beautiful daught",
          "runtimeMinutes": 25,
          "streamUrl": "https://archive.org/download/Petticoat_Junction_Series/Petticoat%20Junction%20-%20Season%201/Petticoat%20Junction%20S01E05%20-%20The%20Courtship%20of%20Floyd%20Smoot.mp4",
          "format": "mp4",
          "fileSizeBytes": 157768513,
          "durationSeconds": 1520,
          "stillUrl": "https://archive.org/services/img/Petticoat_Junction_Series"
        },
        {
          "episodeNumber": 6,
          "title": "Petticoat Junction S01E06   Please Buy My Violets",
          "overview": "Petticoat Junction is an American situation comedy that originally aired on CBS from September 1963 to April 1970. The series takes place at the Shady Rest Hotel, which is run by Kate Bradley, her Uncle Joe Carson, and her three daughters Billie Jo, Bobbie Jo, and Betty Jo Bradley. The show follows the goings-on at the rural Shady Rest Hotel. Widow Kate Bradley (Bea Benaderet) is the proprietor. Her lazy-but-lovable Uncle Joe Carson (Edgar Buchanan) helps her in the day-to-day running of the hotel while she serves as a mediator in the various minor crises that befall her three beautiful daught",
          "runtimeMinutes": 26,
          "streamUrl": "https://archive.org/download/Petticoat_Junction_Series/Petticoat%20Junction%20-%20Season%201/Petticoat%20Junction%20S01E06%20-%20Please%20Buy%20My%20Violets.mp4",
          "format": "mp4",
          "fileSizeBytes": 159876408,
          "durationSeconds": 1542,
          "stillUrl": "https://archive.org/services/img/Petticoat_Junction_Series"
        },
        {
          "episodeNumber": 7,
          "title": "Petticoat Junction S01E07   The Ringer",
          "overview": "Petticoat Junction is an American situation comedy that originally aired on CBS from September 1963 to April 1970. The series takes place at the Shady Rest Hotel, which is run by Kate Bradley, her Uncle Joe Carson, and her three daughters Billie Jo, Bobbie Jo, and Betty Jo Bradley. The show follows the goings-on at the rural Shady Rest Hotel. Widow Kate Bradley (Bea Benaderet) is the proprietor. Her lazy-but-lovable Uncle Joe Carson (Edgar Buchanan) helps her in the day-to-day running of the hotel while she serves as a mediator in the various minor crises that befall her three beautiful daught",
          "runtimeMinutes": 26,
          "streamUrl": "https://archive.org/download/Petticoat_Junction_Series/Petticoat%20Junction%20-%20Season%201/Petticoat%20Junction%20S01E07%20-%20The%20Ringer.mp4",
          "format": "mp4",
          "fileSizeBytes": 159408759,
          "durationSeconds": 1539,
          "stillUrl": "https://archive.org/services/img/Petticoat_Junction_Series"
        },
        {
          "episodeNumber": 8,
          "title": "Petticoat Junction S01E08   Kate's Recipe for Hot Rhubarb",
          "overview": "Petticoat Junction is an American situation comedy that originally aired on CBS from September 1963 to April 1970. The series takes place at the Shady Rest Hotel, which is run by Kate Bradley, her Uncle Joe Carson, and her three daughters Billie Jo, Bobbie Jo, and Betty Jo Bradley. The show follows the goings-on at the rural Shady Rest Hotel. Widow Kate Bradley (Bea Benaderet) is the proprietor. Her lazy-but-lovable Uncle Joe Carson (Edgar Buchanan) helps her in the day-to-day running of the hotel while she serves as a mediator in the various minor crises that befall her three beautiful daught",
          "runtimeMinutes": 26,
          "streamUrl": "https://archive.org/download/Petticoat_Junction_Series/Petticoat%20Junction%20-%20Season%201/Petticoat%20Junction%20S01E08%20-%20Kate's%20Recipe%20for%20Hot%20Rhubarb.mp4",
          "format": "mp4",
          "fileSizeBytes": 159997088,
          "durationSeconds": 1544,
          "stillUrl": "https://archive.org/services/img/Petticoat_Junction_Series"
        },
        {
          "episodeNumber": 9,
          "title": "Petticoat Junction S01E09   The Little Train Robbery",
          "overview": "Petticoat Junction is an American situation comedy that originally aired on CBS from September 1963 to April 1970. The series takes place at the Shady Rest Hotel, which is run by Kate Bradley, her Uncle Joe Carson, and her three daughters Billie Jo, Bobbie Jo, and Betty Jo Bradley. The show follows the goings-on at the rural Shady Rest Hotel. Widow Kate Bradley (Bea Benaderet) is the proprietor. Her lazy-but-lovable Uncle Joe Carson (Edgar Buchanan) helps her in the day-to-day running of the hotel while she serves as a mediator in the various minor crises that befall her three beautiful daught",
          "runtimeMinutes": 26,
          "streamUrl": "https://archive.org/download/Petticoat_Junction_Series/Petticoat%20Junction%20-%20Season%201/Petticoat%20Junction%20S01E09%20-%20The%20Little%20Train%20Robbery.mp4",
          "format": "mp4",
          "fileSizeBytes": 160305057,
          "durationSeconds": 1544,
          "stillUrl": "https://archive.org/services/img/Petticoat_Junction_Series"
        },
        {
          "episodeNumber": 10,
          "title": "Petticoat Junction S01E10   Bedloe Strikes Again",
          "overview": "Petticoat Junction is an American situation comedy that originally aired on CBS from September 1963 to April 1970. The series takes place at the Shady Rest Hotel, which is run by Kate Bradley, her Uncle Joe Carson, and her three daughters Billie Jo, Bobbie Jo, and Betty Jo Bradley. The show follows the goings-on at the rural Shady Rest Hotel. Widow Kate Bradley (Bea Benaderet) is the proprietor. Her lazy-but-lovable Uncle Joe Carson (Edgar Buchanan) helps her in the day-to-day running of the hotel while she serves as a mediator in the various minor crises that befall her three beautiful daught",
          "runtimeMinutes": 26,
          "streamUrl": "https://archive.org/download/Petticoat_Junction_Series/Petticoat%20Junction%20-%20Season%201/Petticoat%20Junction%20S01E10%20-%20Bedloe%20Strikes%20Again.mp4",
          "format": "mp4",
          "fileSizeBytes": 160423967,
          "durationSeconds": 1546,
          "stillUrl": "https://archive.org/services/img/Petticoat_Junction_Series"
        },
        {
          "episodeNumber": 11,
          "title": "Petticoat Junction S01E11   Uncle Joe's Replacement",
          "overview": "Petticoat Junction is an American situation comedy that originally aired on CBS from September 1963 to April 1970. The series takes place at the Shady Rest Hotel, which is run by Kate Bradley, her Uncle Joe Carson, and her three daughters Billie Jo, Bobbie Jo, and Betty Jo Bradley. The show follows the goings-on at the rural Shady Rest Hotel. Widow Kate Bradley (Bea Benaderet) is the proprietor. Her lazy-but-lovable Uncle Joe Carson (Edgar Buchanan) helps her in the day-to-day running of the hotel while she serves as a mediator in the various minor crises that befall her three beautiful daught",
          "runtimeMinutes": 26,
          "streamUrl": "https://archive.org/download/Petticoat_Junction_Series/Petticoat%20Junction%20-%20Season%201/Petticoat%20Junction%20S01E11%20-%20Uncle%20Joe's%20Replacement.mp4",
          "format": "mp4",
          "fileSizeBytes": 160112928,
          "durationSeconds": 1543,
          "stillUrl": "https://archive.org/services/img/Petticoat_Junction_Series"
        },
        {
          "episodeNumber": 12,
          "title": "Petticoat Junction S01E12   Honeymoon Hotel",
          "overview": "Petticoat Junction is an American situation comedy that originally aired on CBS from September 1963 to April 1970. The series takes place at the Shady Rest Hotel, which is run by Kate Bradley, her Uncle Joe Carson, and her three daughters Billie Jo, Bobbie Jo, and Betty Jo Bradley. The show follows the goings-on at the rural Shady Rest Hotel. Widow Kate Bradley (Bea Benaderet) is the proprietor. Her lazy-but-lovable Uncle Joe Carson (Edgar Buchanan) helps her in the day-to-day running of the hotel while she serves as a mediator in the various minor crises that befall her three beautiful daught",
          "runtimeMinutes": 26,
          "streamUrl": "https://archive.org/download/Petticoat_Junction_Series/Petticoat%20Junction%20-%20Season%201/Petticoat%20Junction%20S01E12%20-%20Honeymoon%20Hotel.mp4",
          "format": "mp4",
          "fileSizeBytes": 160226700,
          "durationSeconds": 1543,
          "stillUrl": "https://archive.org/services/img/Petticoat_Junction_Series"
        },
        {
          "episodeNumber": 13,
          "title": "Petticoat Junction S01E13   A Night at the Hooterville Hilton",
          "overview": "Petticoat Junction is an American situation comedy that originally aired on CBS from September 1963 to April 1970. The series takes place at the Shady Rest Hotel, which is run by Kate Bradley, her Uncle Joe Carson, and her three daughters Billie Jo, Bobbie Jo, and Betty Jo Bradley. The show follows the goings-on at the rural Shady Rest Hotel. Widow Kate Bradley (Bea Benaderet) is the proprietor. Her lazy-but-lovable Uncle Joe Carson (Edgar Buchanan) helps her in the day-to-day running of the hotel while she serves as a mediator in the various minor crises that befall her three beautiful daught",
          "runtimeMinutes": 26,
          "streamUrl": "https://archive.org/download/Petticoat_Junction_Series/Petticoat%20Junction%20-%20Season%201/Petticoat%20Junction%20S01E13%20-%20A%20Night%20at%20the%20Hooterville%20Hilton.mp4",
          "format": "mp4",
          "fileSizeBytes": 160134881,
          "durationSeconds": 1545,
          "stillUrl": "https://archive.org/services/img/Petticoat_Junction_Series"
        },
        {
          "episodeNumber": 14,
          "title": "Petticoat Junction S01E14   Cannonball Christmas",
          "overview": "Petticoat Junction is an American situation comedy that originally aired on CBS from September 1963 to April 1970. The series takes place at the Shady Rest Hotel, which is run by Kate Bradley, her Uncle Joe Carson, and her three daughters Billie Jo, Bobbie Jo, and Betty Jo Bradley. The show follows the goings-on at the rural Shady Rest Hotel. Widow Kate Bradley (Bea Benaderet) is the proprietor. Her lazy-but-lovable Uncle Joe Carson (Edgar Buchanan) helps her in the day-to-day running of the hotel while she serves as a mediator in the various minor crises that befall her three beautiful daught",
          "runtimeMinutes": 26,
          "streamUrl": "https://archive.org/download/Petticoat_Junction_Series/Petticoat%20Junction%20-%20Season%201/Petticoat%20Junction%20S01E14%20-%20Cannonball%20Christmas.mp4",
          "format": "mp4",
          "fileSizeBytes": 159710558,
          "durationSeconds": 1541,
          "stillUrl": "https://archive.org/services/img/Petticoat_Junction_Series"
        },
        {
          "episodeNumber": 15,
          "title": "Petticoat Junction S01E15   Herby Gets Drafted",
          "overview": "Petticoat Junction is an American situation comedy that originally aired on CBS from September 1963 to April 1970. The series takes place at the Shady Rest Hotel, which is run by Kate Bradley, her Uncle Joe Carson, and her three daughters Billie Jo, Bobbie Jo, and Betty Jo Bradley. The show follows the goings-on at the rural Shady Rest Hotel. Widow Kate Bradley (Bea Benaderet) is the proprietor. Her lazy-but-lovable Uncle Joe Carson (Edgar Buchanan) helps her in the day-to-day running of the hotel while she serves as a mediator in the various minor crises that befall her three beautiful daught",
          "runtimeMinutes": 26,
          "streamUrl": "https://archive.org/download/Petticoat_Junction_Series/Petticoat%20Junction%20-%20Season%201/Petticoat%20Junction%20S01E15%20-%20Herby%20Gets%20Drafted.mp4",
          "format": "mp4",
          "fileSizeBytes": 159871577,
          "durationSeconds": 1542,
          "stillUrl": "https://archive.org/services/img/Petticoat_Junction_Series"
        },
        {
          "episodeNumber": 16,
          "title": "Petticoat Junction S01E16   Bobbie Jo and the Beatnik",
          "overview": "Petticoat Junction is an American situation comedy that originally aired on CBS from September 1963 to April 1970. The series takes place at the Shady Rest Hotel, which is run by Kate Bradley, her Uncle Joe Carson, and her three daughters Billie Jo, Bobbie Jo, and Betty Jo Bradley. The show follows the goings-on at the rural Shady Rest Hotel. Widow Kate Bradley (Bea Benaderet) is the proprietor. Her lazy-but-lovable Uncle Joe Carson (Edgar Buchanan) helps her in the day-to-day running of the hotel while she serves as a mediator in the various minor crises that befall her three beautiful daught",
          "runtimeMinutes": 26,
          "streamUrl": "https://archive.org/download/Petticoat_Junction_Series/Petticoat%20Junction%20-%20Season%201/Petticoat%20Junction%20S01E16%20-%20Bobbie%20Jo%20and%20the%20Beatnik.mp4",
          "format": "mp4",
          "fileSizeBytes": 160097165,
          "durationSeconds": 1543,
          "stillUrl": "https://archive.org/services/img/Petticoat_Junction_Series"
        }
      ]
    },
    {
      "externalRef": "ia-series:FawltyTowers",
      "sourceSite": "Internet Archive TV",
      "title": "Fawlty Towers Series",
      "overview": 'Fawlty Towers is a BBC television sitcom that was first broadcast on BBC2 in 1975 and 1979. 12 episodes were made (2 series, each of 6 episodes). The show was written by John Cleese and Connie Booth, who both also starred in the show; they were married at the time of series 1 but divorced before recording series 2. The series is set in Fawlty Towers, a fictional hotel in the seaside town of Torquay, on the "English Riviera". The plots centre on tense, rude and put-upon owner Basil Fawlty (Cleese), his bossy wife Sybil (Prunella Scales), comparatively normal chambermaid Polly who is often the p',
      "firstAirYear": null,
      "language": "en",
      "posterUrl": "https://archive.org/services/img/FawltyTowers",
      "backdropUrl": "https://archive.org/services/img/FawltyTowers",
      "rating": 7.7,
      "genres": [
        "Drama"
      ],
      "episodes": [
        {
          "episodeNumber": 1,
          "title": "S1E1.A Touch of Class",
          "overview": 'Fawlty Towers is a BBC television sitcom that was first broadcast on BBC2 in 1975 and 1979. 12 episodes were made (2 series, each of 6 episodes). The show was written by John Cleese and Connie Booth, who both also starred in the show; they were married at the time of series 1 but divorced before recording series 2. The series is set in Fawlty Towers, a fictional hotel in the seaside town of Torquay, on the "English Riviera". The plots centre on tense, rude and put-upon owner Basil Fawlty (Cleese), his bossy wife Sybil (Prunella Scales), comparatively normal chambermaid Polly who is often the p',
          "runtimeMinutes": 30,
          "streamUrl": "https://dn720004.ca.archive.org/0/items/FawltyTowers/S1E1.A%20Touch%20of%20Class.mp4",
          "format": "mp4",
          "fileSizeBytes": 366920872,
          "durationSeconds": 1822,
          "stillUrl": "https://archive.org/services/img/FawltyTowers"
        },
        {
          "episodeNumber": 2,
          "title": "S1E2.The Builders",
          "overview": 'Fawlty Towers is a BBC television sitcom that was first broadcast on BBC2 in 1975 and 1979. 12 episodes were made (2 series, each of 6 episodes). The show was written by John Cleese and Connie Booth, who both also starred in the show; they were married at the time of series 1 but divorced before recording series 2. The series is set in Fawlty Towers, a fictional hotel in the seaside town of Torquay, on the "English Riviera". The plots centre on tense, rude and put-upon owner Basil Fawlty (Cleese), his bossy wife Sybil (Prunella Scales), comparatively normal chambermaid Polly who is often the p',
          "runtimeMinutes": 28,
          "streamUrl": "https://archive.org/download/FawltyTowers/S1E2.The%20Builders.mp4",
          "format": "mp4",
          "fileSizeBytes": 366525365,
          "durationSeconds": 1695,
          "stillUrl": "https://archive.org/services/img/FawltyTowers"
        },
        {
          "episodeNumber": 3,
          "title": "S1E3.The Wedding Party",
          "overview": 'Fawlty Towers is a BBC television sitcom that was first broadcast on BBC2 in 1975 and 1979. 12 episodes were made (2 series, each of 6 episodes). The show was written by John Cleese and Connie Booth, who both also starred in the show; they were married at the time of series 1 but divorced before recording series 2. The series is set in Fawlty Towers, a fictional hotel in the seaside town of Torquay, on the "English Riviera". The plots centre on tense, rude and put-upon owner Basil Fawlty (Cleese), his bossy wife Sybil (Prunella Scales), comparatively normal chambermaid Polly who is often the p',
          "runtimeMinutes": 33,
          "streamUrl": "https://archive.org/download/FawltyTowers/S1E3.The%20Wedding%20Party.mp4",
          "format": "mp4",
          "fileSizeBytes": 366748459,
          "durationSeconds": 2001,
          "stillUrl": "https://archive.org/services/img/FawltyTowers"
        },
        {
          "episodeNumber": 4,
          "title": "S1E4.The Hotel Inspectors",
          "overview": 'Fawlty Towers is a BBC television sitcom that was first broadcast on BBC2 in 1975 and 1979. 12 episodes were made (2 series, each of 6 episodes). The show was written by John Cleese and Connie Booth, who both also starred in the show; they were married at the time of series 1 but divorced before recording series 2. The series is set in Fawlty Towers, a fictional hotel in the seaside town of Torquay, on the "English Riviera". The plots centre on tense, rude and put-upon owner Basil Fawlty (Cleese), his bossy wife Sybil (Prunella Scales), comparatively normal chambermaid Polly who is often the p',
          "runtimeMinutes": 29,
          "streamUrl": "https://archive.org/download/FawltyTowers/S1E4.The%20Hotel%20Inspectors.mp4",
          "format": "mp4",
          "fileSizeBytes": 366846414,
          "durationSeconds": 1728,
          "stillUrl": "https://archive.org/services/img/FawltyTowers"
        },
        {
          "episodeNumber": 5,
          "title": "S1E5.Gourmet Night",
          "overview": 'Fawlty Towers is a BBC television sitcom that was first broadcast on BBC2 in 1975 and 1979. 12 episodes were made (2 series, each of 6 episodes). The show was written by John Cleese and Connie Booth, who both also starred in the show; they were married at the time of series 1 but divorced before recording series 2. The series is set in Fawlty Towers, a fictional hotel in the seaside town of Torquay, on the "English Riviera". The plots centre on tense, rude and put-upon owner Basil Fawlty (Cleese), his bossy wife Sybil (Prunella Scales), comparatively normal chambermaid Polly who is often the p',
          "runtimeMinutes": 29,
          "streamUrl": "https://archive.org/download/FawltyTowers/S1E5.Gourmet%20Night.mp4",
          "format": "mp4",
          "fileSizeBytes": 366810284,
          "durationSeconds": 1717,
          "stillUrl": "https://archive.org/services/img/FawltyTowers"
        },
        {
          "episodeNumber": 6,
          "title": "S1E6.The Germans",
          "overview": 'Fawlty Towers is a BBC television sitcom that was first broadcast on BBC2 in 1975 and 1979. 12 episodes were made (2 series, each of 6 episodes). The show was written by John Cleese and Connie Booth, who both also starred in the show; they were married at the time of series 1 but divorced before recording series 2. The series is set in Fawlty Towers, a fictional hotel in the seaside town of Torquay, on the "English Riviera". The plots centre on tense, rude and put-upon owner Basil Fawlty (Cleese), his bossy wife Sybil (Prunella Scales), comparatively normal chambermaid Polly who is often the p',
          "runtimeMinutes": 31,
          "streamUrl": "https://archive.org/download/FawltyTowers/S1E6.The%20Germans.mp4",
          "format": "mp4",
          "fileSizeBytes": 366842714,
          "durationSeconds": 1875,
          "stillUrl": "https://archive.org/services/img/FawltyTowers"
        },
        {
          "episodeNumber": 7,
          "title": "S2E1.Communication Problems",
          "overview": 'Fawlty Towers is a BBC television sitcom that was first broadcast on BBC2 in 1975 and 1979. 12 episodes were made (2 series, each of 6 episodes). The show was written by John Cleese and Connie Booth, who both also starred in the show; they were married at the time of series 1 but divorced before recording series 2. The series is set in Fawlty Towers, a fictional hotel in the seaside town of Torquay, on the "English Riviera". The plots centre on tense, rude and put-upon owner Basil Fawlty (Cleese), his bossy wife Sybil (Prunella Scales), comparatively normal chambermaid Polly who is often the p',
          "runtimeMinutes": 31,
          "streamUrl": "https://archive.org/download/FawltyTowers/S2E1.Communication%20Problems.mp4",
          "format": "mp4",
          "fileSizeBytes": 366957500,
          "durationSeconds": 1885,
          "stillUrl": "https://archive.org/services/img/FawltyTowers"
        },
        {
          "episodeNumber": 8,
          "title": "S2E2.The Psychiatrist",
          "overview": 'Fawlty Towers is a BBC television sitcom that was first broadcast on BBC2 in 1975 and 1979. 12 episodes were made (2 series, each of 6 episodes). The show was written by John Cleese and Connie Booth, who both also starred in the show; they were married at the time of series 1 but divorced before recording series 2. The series is set in Fawlty Towers, a fictional hotel in the seaside town of Torquay, on the "English Riviera". The plots centre on tense, rude and put-upon owner Basil Fawlty (Cleese), his bossy wife Sybil (Prunella Scales), comparatively normal chambermaid Polly who is often the p',
          "runtimeMinutes": 36,
          "streamUrl": "https://archive.org/download/FawltyTowers/S2E2.The%20Psychiatrist.mp4",
          "format": "mp4",
          "fileSizeBytes": 366876580,
          "durationSeconds": 2179,
          "stillUrl": "https://archive.org/services/img/FawltyTowers"
        },
        {
          "episodeNumber": 9,
          "title": "S2E3.Waldorf Salad",
          "overview": 'Fawlty Towers is a BBC television sitcom that was first broadcast on BBC2 in 1975 and 1979. 12 episodes were made (2 series, each of 6 episodes). The show was written by John Cleese and Connie Booth, who both also starred in the show; they were married at the time of series 1 but divorced before recording series 2. The series is set in Fawlty Towers, a fictional hotel in the seaside town of Torquay, on the "English Riviera". The plots centre on tense, rude and put-upon owner Basil Fawlty (Cleese), his bossy wife Sybil (Prunella Scales), comparatively normal chambermaid Polly who is often the p',
          "runtimeMinutes": 32,
          "streamUrl": "https://archive.org/download/FawltyTowers/S2E3.Waldorf%20Salad.mp4",
          "format": "mp4",
          "fileSizeBytes": 366662782,
          "durationSeconds": 1924,
          "stillUrl": "https://archive.org/services/img/FawltyTowers"
        },
        {
          "episodeNumber": 10,
          "title": "S2E4.The Kipper and the Corpse",
          "overview": 'Fawlty Towers is a BBC television sitcom that was first broadcast on BBC2 in 1975 and 1979. 12 episodes were made (2 series, each of 6 episodes). The show was written by John Cleese and Connie Booth, who both also starred in the show; they were married at the time of series 1 but divorced before recording series 2. The series is set in Fawlty Towers, a fictional hotel in the seaside town of Torquay, on the "English Riviera". The plots centre on tense, rude and put-upon owner Basil Fawlty (Cleese), his bossy wife Sybil (Prunella Scales), comparatively normal chambermaid Polly who is often the p',
          "runtimeMinutes": 32,
          "streamUrl": "https://archive.org/download/FawltyTowers/S2E4.The%20Kipper%20and%20the%20Corpse.mp4",
          "format": "mp4",
          "fileSizeBytes": 366986686,
          "durationSeconds": 1894,
          "stillUrl": "https://archive.org/services/img/FawltyTowers"
        },
        {
          "episodeNumber": 11,
          "title": "S2E5.The Anniversary",
          "overview": 'Fawlty Towers is a BBC television sitcom that was first broadcast on BBC2 in 1975 and 1979. 12 episodes were made (2 series, each of 6 episodes). The show was written by John Cleese and Connie Booth, who both also starred in the show; they were married at the time of series 1 but divorced before recording series 2. The series is set in Fawlty Towers, a fictional hotel in the seaside town of Torquay, on the "English Riviera". The plots centre on tense, rude and put-upon owner Basil Fawlty (Cleese), his bossy wife Sybil (Prunella Scales), comparatively normal chambermaid Polly who is often the p',
          "runtimeMinutes": 29,
          "streamUrl": "https://archive.org/download/FawltyTowers/S2E5.The%20Anniversary.mp4",
          "format": "mp4",
          "fileSizeBytes": 366746092,
          "durationSeconds": 1749,
          "stillUrl": "https://archive.org/services/img/FawltyTowers"
        },
        {
          "episodeNumber": 12,
          "title": "S2E6.Basil the Rat",
          "overview": 'Fawlty Towers is a BBC television sitcom that was first broadcast on BBC2 in 1975 and 1979. 12 episodes were made (2 series, each of 6 episodes). The show was written by John Cleese and Connie Booth, who both also starred in the show; they were married at the time of series 1 but divorced before recording series 2. The series is set in Fawlty Towers, a fictional hotel in the seaside town of Torquay, on the "English Riviera". The plots centre on tense, rude and put-upon owner Basil Fawlty (Cleese), his bossy wife Sybil (Prunella Scales), comparatively normal chambermaid Polly who is often the p',
          "runtimeMinutes": 34,
          "streamUrl": "https://archive.org/download/FawltyTowers/S2E6.Basil%20the%20Rat.mp4",
          "format": "mp4",
          "fileSizeBytes": 366728254,
          "durationSeconds": 2025,
          "stillUrl": "https://archive.org/services/img/FawltyTowers"
        }
      ]
    },
    {
      "externalRef": "ia-series:classic-british-tv-pack",
      "sourceSite": "Internet Archive TV",
      "title": "Classic British TV Pack",
      "overview": "I recommend exploring the folders as episodes might not be in the correct order on the video player above: https://archive.org/download/classic-british-tv-pack Series: 'Allo 'Allo Season 1 to 9 and Specials All Creatures Great and Small Season 1 to 7 Are You Being Served Season 1 to 10 As Time Goes By Season 1 to 9 Auf Wiedersehen, Pet Season 1 to 5 and Specials Blackadder Season 1 to 4 Born And Bred Season 1 to 4 Dad's Army Season 1 to 9 and Specials Ever Decreasing Circles Season 1 to 4 Fawlty Towers Season 1 to 2 Going Staight Goodnight Sweetheart Season 1 to 6 It Ain't Half Hot Mum Season ",
      "firstAirYear": null,
      "language": "eng",
      "posterUrl": "https://archive.org/services/img/classic-british-tv-pack",
      "backdropUrl": "https://archive.org/services/img/classic-british-tv-pack",
      "rating": 7.7,
      "genres": [
        "Thriller"
      ],
      "episodes": [
        {
          "episodeNumber": 1,
          "title": "s01e01.Horse Sense",
          "overview": "I recommend exploring the folders as episodes might not be in the correct order on the video player above: https://archive.org/download/classic-british-tv-pack Series: 'Allo 'Allo Season 1 to 9 and Specials All Creatures Great and Small Season 1 to 7 Are You Being Served Season 1 to 10 As Time Goes By Season 1 to 9 Auf Wiedersehen, Pet Season 1 to 5 and Specials Blackadder Season 1 to 4 Born And Bred Season 1 to 4 Dad's Army Season 1 to 9 and Specials Ever Decreasing Circles Season 1 to 4 Fawlty Towers Season 1 to 2 Going Staight Goodnight Sweetheart Season 1 to 6 It Ain't Half Hot Mum Season ",
          "runtimeMinutes": 51,
          "streamUrl": "https://dn801203.us.archive.org/0/items/classic-british-tv-pack/All%20Creatures%20Great%20and%20Small/Season%201/s01e01.Horse%20Sense.mp4",
          "format": "mp4",
          "fileSizeBytes": 296853952,
          "durationSeconds": 3051,
          "stillUrl": "https://archive.org/services/img/classic-british-tv-pack"
        },
        {
          "episodeNumber": 2,
          "title": "All Creatures Great And Small S06E01 Here And There (September 02 1989)[XVID}",
          "overview": "I recommend exploring the folders as episodes might not be in the correct order on the video player above: https://archive.org/download/classic-british-tv-pack Series: 'Allo 'Allo Season 1 to 9 and Specials All Creatures Great and Small Season 1 to 7 Are You Being Served Season 1 to 10 As Time Goes By Season 1 to 9 Auf Wiedersehen, Pet Season 1 to 5 and Specials Blackadder Season 1 to 4 Born And Bred Season 1 to 4 Dad's Army Season 1 to 9 and Specials Ever Decreasing Circles Season 1 to 4 Fawlty Towers Season 1 to 2 Going Staight Goodnight Sweetheart Season 1 to 6 It Ain't Half Hot Mum Season ",
          "runtimeMinutes": 50,
          "streamUrl": "https://archive.org/download/classic-british-tv-pack/All%20Creatures%20Great%20and%20Small/Season%206/All%20Creatures%20Great%20And%20Small%20S06E01%20Here%20And%20There%20(September%2002%201989)%5BXVID%7D.mp4",
          "format": "mp4",
          "fileSizeBytes": 292184416,
          "durationSeconds": 2971,
          "stillUrl": "https://archive.org/services/img/classic-british-tv-pack"
        },
        {
          "episodeNumber": 3,
          "title": "All Creatures Great And Small S06E02 The Course Of True Love",
          "overview": "I recommend exploring the folders as episodes might not be in the correct order on the video player above: https://archive.org/download/classic-british-tv-pack Series: 'Allo 'Allo Season 1 to 9 and Specials All Creatures Great and Small Season 1 to 7 Are You Being Served Season 1 to 10 As Time Goes By Season 1 to 9 Auf Wiedersehen, Pet Season 1 to 5 and Specials Blackadder Season 1 to 4 Born And Bred Season 1 to 4 Dad's Army Season 1 to 9 and Specials Ever Decreasing Circles Season 1 to 4 Fawlty Towers Season 1 to 2 Going Staight Goodnight Sweetheart Season 1 to 6 It Ain't Half Hot Mum Season ",
          "runtimeMinutes": 49,
          "streamUrl": "https://archive.org/download/classic-british-tv-pack/All%20Creatures%20Great%20and%20Small/Season%206/All%20Creatures%20Great%20And%20Small%20S06E02%20The%20Course%20Of%20True%20Love.mp4",
          "format": "mp4",
          "fileSizeBytes": 290068642,
          "durationSeconds": 2951,
          "stillUrl": "https://archive.org/services/img/classic-british-tv-pack"
        },
        {
          "episodeNumber": 4,
          "title": "All Creatures Great And Small S06E03 The Call Of The Wild",
          "overview": "I recommend exploring the folders as episodes might not be in the correct order on the video player above: https://archive.org/download/classic-british-tv-pack Series: 'Allo 'Allo Season 1 to 9 and Specials All Creatures Great and Small Season 1 to 7 Are You Being Served Season 1 to 10 As Time Goes By Season 1 to 9 Auf Wiedersehen, Pet Season 1 to 5 and Specials Blackadder Season 1 to 4 Born And Bred Season 1 to 4 Dad's Army Season 1 to 9 and Specials Ever Decreasing Circles Season 1 to 4 Fawlty Towers Season 1 to 2 Going Staight Goodnight Sweetheart Season 1 to 6 It Ain't Half Hot Mum Season ",
          "runtimeMinutes": 49,
          "streamUrl": "https://archive.org/download/classic-british-tv-pack/All%20Creatures%20Great%20and%20Small/Season%206/All%20Creatures%20Great%20And%20Small%20S06E03%20The%20Call%20Of%20The%20Wild.mp4",
          "format": "mp4",
          "fileSizeBytes": 290467606,
          "durationSeconds": 2953,
          "stillUrl": "https://archive.org/services/img/classic-british-tv-pack"
        },
        {
          "episodeNumber": 5,
          "title": "All Creatures Great And Small S06E04 The Nelson Touch",
          "overview": "I recommend exploring the folders as episodes might not be in the correct order on the video player above: https://archive.org/download/classic-british-tv-pack Series: 'Allo 'Allo Season 1 to 9 and Specials All Creatures Great and Small Season 1 to 7 Are You Being Served Season 1 to 10 As Time Goes By Season 1 to 9 Auf Wiedersehen, Pet Season 1 to 5 and Specials Blackadder Season 1 to 4 Born And Bred Season 1 to 4 Dad's Army Season 1 to 9 and Specials Ever Decreasing Circles Season 1 to 4 Fawlty Towers Season 1 to 2 Going Staight Goodnight Sweetheart Season 1 to 6 It Ain't Half Hot Mum Season ",
          "runtimeMinutes": 49,
          "streamUrl": "https://archive.org/download/classic-british-tv-pack/All%20Creatures%20Great%20and%20Small/Season%206/All%20Creatures%20Great%20And%20Small%20S06E04%20The%20Nelson%20Touch.mp4",
          "format": "mp4",
          "fileSizeBytes": 290603496,
          "durationSeconds": 2959,
          "stillUrl": "https://archive.org/services/img/classic-british-tv-pack"
        },
        {
          "episodeNumber": 6,
          "title": "All Creatures Great And Small S06E05 Blood And Water",
          "overview": "I recommend exploring the folders as episodes might not be in the correct order on the video player above: https://archive.org/download/classic-british-tv-pack Series: 'Allo 'Allo Season 1 to 9 and Specials All Creatures Great and Small Season 1 to 7 Are You Being Served Season 1 to 10 As Time Goes By Season 1 to 9 Auf Wiedersehen, Pet Season 1 to 5 and Specials Blackadder Season 1 to 4 Born And Bred Season 1 to 4 Dad's Army Season 1 to 9 and Specials Ever Decreasing Circles Season 1 to 4 Fawlty Towers Season 1 to 2 Going Staight Goodnight Sweetheart Season 1 to 6 It Ain't Half Hot Mum Season ",
          "runtimeMinutes": 49,
          "streamUrl": "https://archive.org/download/classic-british-tv-pack/All%20Creatures%20Great%20and%20Small/Season%206/All%20Creatures%20Great%20And%20Small%20S06E05%20Blood%20And%20Water.mp4",
          "format": "mp4",
          "fileSizeBytes": 291005901,
          "durationSeconds": 2963,
          "stillUrl": "https://archive.org/services/img/classic-british-tv-pack"
        },
        {
          "episodeNumber": 7,
          "title": "All Creatures Great And Small S06E06 Where Sheep May Safely Graze",
          "overview": "I recommend exploring the folders as episodes might not be in the correct order on the video player above: https://archive.org/download/classic-british-tv-pack Series: 'Allo 'Allo Season 1 to 9 and Specials All Creatures Great and Small Season 1 to 7 Are You Being Served Season 1 to 10 As Time Goes By Season 1 to 9 Auf Wiedersehen, Pet Season 1 to 5 and Specials Blackadder Season 1 to 4 Born And Bred Season 1 to 4 Dad's Army Season 1 to 9 and Specials Ever Decreasing Circles Season 1 to 4 Fawlty Towers Season 1 to 2 Going Staight Goodnight Sweetheart Season 1 to 6 It Ain't Half Hot Mum Season ",
          "runtimeMinutes": 49,
          "streamUrl": "https://archive.org/download/classic-british-tv-pack/All%20Creatures%20Great%20and%20Small/Season%206/All%20Creatures%20Great%20And%20Small%20S06E06%20Where%20Sheep%20May%20Safely%20Graze.mp4",
          "format": "mp4",
          "fileSizeBytes": 290525838,
          "durationSeconds": 2965,
          "stillUrl": "https://archive.org/services/img/classic-british-tv-pack"
        },
        {
          "episodeNumber": 8,
          "title": "All Creatures Great And Small S06E08 Mending Fences",
          "overview": "I recommend exploring the folders as episodes might not be in the correct order on the video player above: https://archive.org/download/classic-british-tv-pack Series: 'Allo 'Allo Season 1 to 9 and Specials All Creatures Great and Small Season 1 to 7 Are You Being Served Season 1 to 10 As Time Goes By Season 1 to 9 Auf Wiedersehen, Pet Season 1 to 5 and Specials Blackadder Season 1 to 4 Born And Bred Season 1 to 4 Dad's Army Season 1 to 9 and Specials Ever Decreasing Circles Season 1 to 4 Fawlty Towers Season 1 to 2 Going Staight Goodnight Sweetheart Season 1 to 6 It Ain't Half Hot Mum Season ",
          "runtimeMinutes": 50,
          "streamUrl": "https://archive.org/download/classic-british-tv-pack/All%20Creatures%20Great%20and%20Small/Season%206/All%20Creatures%20Great%20And%20Small%20S06E08%20Mending%20Fences.mp4",
          "format": "mp4",
          "fileSizeBytes": 291628206,
          "durationSeconds": 2971,
          "stillUrl": "https://archive.org/services/img/classic-british-tv-pack"
        },
        {
          "episodeNumber": 9,
          "title": "All Creatures Great And Small S06E09 Big Fish Little Fish",
          "overview": "I recommend exploring the folders as episodes might not be in the correct order on the video player above: https://archive.org/download/classic-british-tv-pack Series: 'Allo 'Allo Season 1 to 9 and Specials All Creatures Great and Small Season 1 to 7 Are You Being Served Season 1 to 10 As Time Goes By Season 1 to 9 Auf Wiedersehen, Pet Season 1 to 5 and Specials Blackadder Season 1 to 4 Born And Bred Season 1 to 4 Dad's Army Season 1 to 9 and Specials Ever Decreasing Circles Season 1 to 4 Fawlty Towers Season 1 to 2 Going Staight Goodnight Sweetheart Season 1 to 6 It Ain't Half Hot Mum Season ",
          "runtimeMinutes": 49,
          "streamUrl": "https://archive.org/download/classic-british-tv-pack/All%20Creatures%20Great%20and%20Small/Season%206/All%20Creatures%20Great%20And%20Small%20S06E09%20Big%20Fish%20Little%20Fish.mp4",
          "format": "mp4",
          "fileSizeBytes": 289790264,
          "durationSeconds": 2959,
          "stillUrl": "https://archive.org/services/img/classic-british-tv-pack"
        },
        {
          "episodeNumber": 10,
          "title": "All Creatures Great And Small S06E10 In Whom We Trust",
          "overview": "I recommend exploring the folders as episodes might not be in the correct order on the video player above: https://archive.org/download/classic-british-tv-pack Series: 'Allo 'Allo Season 1 to 9 and Specials All Creatures Great and Small Season 1 to 7 Are You Being Served Season 1 to 10 As Time Goes By Season 1 to 9 Auf Wiedersehen, Pet Season 1 to 5 and Specials Blackadder Season 1 to 4 Born And Bred Season 1 to 4 Dad's Army Season 1 to 9 and Specials Ever Decreasing Circles Season 1 to 4 Fawlty Towers Season 1 to 2 Going Staight Goodnight Sweetheart Season 1 to 6 It Ain't Half Hot Mum Season ",
          "runtimeMinutes": 49,
          "streamUrl": "https://archive.org/download/classic-british-tv-pack/All%20Creatures%20Great%20and%20Small/Season%206/All%20Creatures%20Great%20And%20Small%20S06E10%20In%20Whom%20We%20Trust.mp4",
          "format": "mp4",
          "fileSizeBytes": 290264627,
          "durationSeconds": 2961,
          "stillUrl": "https://archive.org/services/img/classic-british-tv-pack"
        },
        {
          "episodeNumber": 11,
          "title": "All Creatures Great And Small S06E11 The Rough And The Smooth",
          "overview": "I recommend exploring the folders as episodes might not be in the correct order on the video player above: https://archive.org/download/classic-british-tv-pack Series: 'Allo 'Allo Season 1 to 9 and Specials All Creatures Great and Small Season 1 to 7 Are You Being Served Season 1 to 10 As Time Goes By Season 1 to 9 Auf Wiedersehen, Pet Season 1 to 5 and Specials Blackadder Season 1 to 4 Born And Bred Season 1 to 4 Dad's Army Season 1 to 9 and Specials Ever Decreasing Circles Season 1 to 4 Fawlty Towers Season 1 to 2 Going Staight Goodnight Sweetheart Season 1 to 6 It Ain't Half Hot Mum Season ",
          "runtimeMinutes": 49,
          "streamUrl": "https://archive.org/download/classic-british-tv-pack/All%20Creatures%20Great%20and%20Small/Season%206/All%20Creatures%20Great%20And%20Small%20S06E11%20The%20Rough%20And%20The%20Smooth.mp4",
          "format": "mp4",
          "fileSizeBytes": 290007391,
          "durationSeconds": 2959,
          "stillUrl": "https://archive.org/services/img/classic-british-tv-pack"
        },
        {
          "episodeNumber": 12,
          "title": "All Creatures Great And Small S06E12 The Best Time",
          "overview": "I recommend exploring the folders as episodes might not be in the correct order on the video player above: https://archive.org/download/classic-british-tv-pack Series: 'Allo 'Allo Season 1 to 9 and Specials All Creatures Great and Small Season 1 to 7 Are You Being Served Season 1 to 10 As Time Goes By Season 1 to 9 Auf Wiedersehen, Pet Season 1 to 5 and Specials Blackadder Season 1 to 4 Born And Bred Season 1 to 4 Dad's Army Season 1 to 9 and Specials Ever Decreasing Circles Season 1 to 4 Fawlty Towers Season 1 to 2 Going Staight Goodnight Sweetheart Season 1 to 6 It Ain't Half Hot Mum Season ",
          "runtimeMinutes": 49,
          "streamUrl": "https://archive.org/download/classic-british-tv-pack/All%20Creatures%20Great%20and%20Small/Season%206/All%20Creatures%20Great%20And%20Small%20S06E12%20The%20Best%20Time.mp4",
          "format": "mp4",
          "fileSizeBytes": 290094866,
          "durationSeconds": 2963,
          "stillUrl": "https://archive.org/services/img/classic-british-tv-pack"
        },
        {
          "episodeNumber": 13,
          "title": "All Creatures Great And Small S06E7 The New World",
          "overview": "I recommend exploring the folders as episodes might not be in the correct order on the video player above: https://archive.org/download/classic-british-tv-pack Series: 'Allo 'Allo Season 1 to 9 and Specials All Creatures Great and Small Season 1 to 7 Are You Being Served Season 1 to 10 As Time Goes By Season 1 to 9 Auf Wiedersehen, Pet Season 1 to 5 and Specials Blackadder Season 1 to 4 Born And Bred Season 1 to 4 Dad's Army Season 1 to 9 and Specials Ever Decreasing Circles Season 1 to 4 Fawlty Towers Season 1 to 2 Going Staight Goodnight Sweetheart Season 1 to 6 It Ain't Half Hot Mum Season ",
          "runtimeMinutes": 49,
          "streamUrl": "https://archive.org/download/classic-british-tv-pack/All%20Creatures%20Great%20and%20Small/Season%206/All%20Creatures%20Great%20And%20Small%20S06E7%20The%20New%20World.mp4",
          "format": "mp4",
          "fileSizeBytes": 290752112,
          "durationSeconds": 2963,
          "stillUrl": "https://archive.org/services/img/classic-british-tv-pack"
        },
        {
          "episodeNumber": 14,
          "title": "All.Creatures.Great.and.Small S07E05",
          "overview": "I recommend exploring the folders as episodes might not be in the correct order on the video player above: https://archive.org/download/classic-british-tv-pack Series: 'Allo 'Allo Season 1 to 9 and Specials All Creatures Great and Small Season 1 to 7 Are You Being Served Season 1 to 10 As Time Goes By Season 1 to 9 Auf Wiedersehen, Pet Season 1 to 5 and Specials Blackadder Season 1 to 4 Born And Bred Season 1 to 4 Dad's Army Season 1 to 9 and Specials Ever Decreasing Circles Season 1 to 4 Fawlty Towers Season 1 to 2 Going Staight Goodnight Sweetheart Season 1 to 6 It Ain't Half Hot Mum Season ",
          "runtimeMinutes": 49,
          "streamUrl": "https://archive.org/download/classic-british-tv-pack/All%20Creatures%20Great%20and%20Small/Season%207/All.Creatures.Great.and.Small%20S07E05.mp4",
          "format": "mp4",
          "fileSizeBytes": 287026392,
          "durationSeconds": 2960,
          "stillUrl": "https://archive.org/services/img/classic-british-tv-pack"
        },
        {
          "episodeNumber": 15,
          "title": "All.Creatures.Great.and.Small S07E06",
          "overview": "I recommend exploring the folders as episodes might not be in the correct order on the video player above: https://archive.org/download/classic-british-tv-pack Series: 'Allo 'Allo Season 1 to 9 and Specials All Creatures Great and Small Season 1 to 7 Are You Being Served Season 1 to 10 As Time Goes By Season 1 to 9 Auf Wiedersehen, Pet Season 1 to 5 and Specials Blackadder Season 1 to 4 Born And Bred Season 1 to 4 Dad's Army Season 1 to 9 and Specials Ever Decreasing Circles Season 1 to 4 Fawlty Towers Season 1 to 2 Going Staight Goodnight Sweetheart Season 1 to 6 It Ain't Half Hot Mum Season ",
          "runtimeMinutes": 49,
          "streamUrl": "https://archive.org/download/classic-british-tv-pack/All%20Creatures%20Great%20and%20Small/Season%207/All.Creatures.Great.and.Small%20S07E06.mp4",
          "format": "mp4",
          "fileSizeBytes": 287261487,
          "durationSeconds": 2960,
          "stillUrl": "https://archive.org/services/img/classic-british-tv-pack"
        },
        {
          "episodeNumber": 16,
          "title": "All.Creatures.Great.and.Small S07E07",
          "overview": "I recommend exploring the folders as episodes might not be in the correct order on the video player above: https://archive.org/download/classic-british-tv-pack Series: 'Allo 'Allo Season 1 to 9 and Specials All Creatures Great and Small Season 1 to 7 Are You Being Served Season 1 to 10 As Time Goes By Season 1 to 9 Auf Wiedersehen, Pet Season 1 to 5 and Specials Blackadder Season 1 to 4 Born And Bred Season 1 to 4 Dad's Army Season 1 to 9 and Specials Ever Decreasing Circles Season 1 to 4 Fawlty Towers Season 1 to 2 Going Staight Goodnight Sweetheart Season 1 to 6 It Ain't Half Hot Mum Season ",
          "runtimeMinutes": 49,
          "streamUrl": "https://archive.org/download/classic-british-tv-pack/All%20Creatures%20Great%20and%20Small/Season%207/All.Creatures.Great.and.Small%20S07E07.mp4",
          "format": "mp4",
          "fileSizeBytes": 287087303,
          "durationSeconds": 2961,
          "stillUrl": "https://archive.org/services/img/classic-british-tv-pack"
        }
      ]
    },
    {
      "externalRef": "ia-series:ni-hao-kai-lan-complete-series",
      "sourceSite": "Internet Archive TV",
      "title": "Ni Hao, Kai-Lan Complete Series",
      "overview": '"Explore with Kai-Lan as she and her animal friends share magical stories and fun games from her homeland in China. Even better: You get to play along!" This is the entire series in the best quality I could find it. The long specials are included as well! This was ripped directly from Paramount+.',
      "firstAirYear": 2008,
      "language": "eng",
      "posterUrl": "https://archive.org/services/img/ni-hao-kai-lan-complete-series",
      "backdropUrl": "https://archive.org/services/img/ni-hao-kai-lan-complete-series",
      "rating": 7.7,
      "genres": [
        "Drama"
      ],
      "episodes": [
        {
          "episodeNumber": 1,
          "title": "S1E01   Dragonboat Festival",
          "overview": '"Explore with Kai-Lan as she and her animal friends share magical stories and fun games from her homeland in China. Even better: You get to play along!" This is the entire series in the best quality I could find it. The long specials are included as well! This was ripped directly from Paramount+.',
          "runtimeMinutes": 24,
          "streamUrl": "https://dn601201.us.archive.org/0/items/ni-hao-kai-lan-complete-series/Ni%20Hao%2C%20Kai-Lan/Season%201/S1E01%20-%20Dragonboat%20Festival.mp4",
          "format": "mp4",
          "fileSizeBytes": 157360562,
          "durationSeconds": 1443,
          "stillUrl": "https://archive.org/services/img/ni-hao-kai-lan-complete-series"
        },
        {
          "episodeNumber": 2,
          "title": "S1E02   Twirly Whirly Flyers",
          "overview": '"Explore with Kai-Lan as she and her animal friends share magical stories and fun games from her homeland in China. Even better: You get to play along!" This is the entire series in the best quality I could find it. The long specials are included as well! This was ripped directly from Paramount+.',
          "runtimeMinutes": 24,
          "streamUrl": "https://archive.org/download/ni-hao-kai-lan-complete-series/Ni%20Hao%2C%20Kai-Lan/Season%201/S1E02%20-%20Twirly%20Whirly%20Flyers.mp4",
          "format": "mp4",
          "fileSizeBytes": 157044903,
          "durationSeconds": 1443,
          "stillUrl": "https://archive.org/services/img/ni-hao-kai-lan-complete-series"
        },
        {
          "episodeNumber": 3,
          "title": "S1E03   Tolee's Rhyme Time",
          "overview": '"Explore with Kai-Lan as she and her animal friends share magical stories and fun games from her homeland in China. Even better: You get to play along!" This is the entire series in the best quality I could find it. The long specials are included as well! This was ripped directly from Paramount+.',
          "runtimeMinutes": 24,
          "streamUrl": "https://archive.org/download/ni-hao-kai-lan-complete-series/Ni%20Hao%2C%20Kai-Lan/Season%201/S1E03%20-%20Tolee's%20Rhyme%20Time.mp4",
          "format": "mp4",
          "fileSizeBytes": 157347173,
          "durationSeconds": 1443,
          "stillUrl": "https://archive.org/services/img/ni-hao-kai-lan-complete-series"
        },
        {
          "episodeNumber": 4,
          "title": "S1E04   The Ant Playground",
          "overview": '"Explore with Kai-Lan as she and her animal friends share magical stories and fun games from her homeland in China. Even better: You get to play along!" This is the entire series in the best quality I could find it. The long specials are included as well! This was ripped directly from Paramount+.',
          "runtimeMinutes": 24,
          "streamUrl": "https://archive.org/download/ni-hao-kai-lan-complete-series/Ni%20Hao%2C%20Kai-Lan/Season%201/S1E04%20-%20The%20Ant%20Playground.mp4",
          "format": "mp4",
          "fileSizeBytes": 156853624,
          "durationSeconds": 1442,
          "stillUrl": "https://archive.org/services/img/ni-hao-kai-lan-complete-series"
        },
        {
          "episodeNumber": 5,
          "title": "S1E05   Wait, Hoho, Wait!",
          "overview": '"Explore with Kai-Lan as she and her animal friends share magical stories and fun games from her homeland in China. Even better: You get to play along!" This is the entire series in the best quality I could find it. The long specials are included as well! This was ripped directly from Paramount+.',
          "runtimeMinutes": 24,
          "streamUrl": "https://archive.org/download/ni-hao-kai-lan-complete-series/Ni%20Hao%2C%20Kai-Lan/Season%201/S1E05%20-%20Wait%2C%20Hoho%2C%20Wait!.mp4",
          "format": "mp4",
          "fileSizeBytes": 156429719,
          "durationSeconds": 1443,
          "stillUrl": "https://archive.org/services/img/ni-hao-kai-lan-complete-series"
        },
        {
          "episodeNumber": 6,
          "title": "S1E06   Kai lan's Campout",
          "overview": '"Explore with Kai-Lan as she and her animal friends share magical stories and fun games from her homeland in China. Even better: You get to play along!" This is the entire series in the best quality I could find it. The long specials are included as well! This was ripped directly from Paramount+.',
          "runtimeMinutes": 24,
          "streamUrl": "https://archive.org/download/ni-hao-kai-lan-complete-series/Ni%20Hao%2C%20Kai-Lan/Season%201/S1E06%20-%20Kai-lan's%20Campout.mp4",
          "format": "mp4",
          "fileSizeBytes": 157513142,
          "durationSeconds": 1442,
          "stillUrl": "https://archive.org/services/img/ni-hao-kai-lan-complete-series"
        },
        {
          "episodeNumber": 7,
          "title": "S1E07   Happy Chinese New Year!",
          "overview": '"Explore with Kai-Lan as she and her animal friends share magical stories and fun games from her homeland in China. Even better: You get to play along!" This is the entire series in the best quality I could find it. The long specials are included as well! This was ripped directly from Paramount+.',
          "runtimeMinutes": 24,
          "streamUrl": "https://archive.org/download/ni-hao-kai-lan-complete-series/Ni%20Hao%2C%20Kai-Lan/Season%201/S1E07%20-%20Happy%20Chinese%20New%20Year!.mp4",
          "format": "mp4",
          "fileSizeBytes": 156772685,
          "durationSeconds": 1443,
          "stillUrl": "https://archive.org/services/img/ni-hao-kai-lan-complete-series"
        },
        {
          "episodeNumber": 8,
          "title": "S1E08   Everybody's Hat Parade",
          "overview": '"Explore with Kai-Lan as she and her animal friends share magical stories and fun games from her homeland in China. Even better: You get to play along!" This is the entire series in the best quality I could find it. The long specials are included as well! This was ripped directly from Paramount+.',
          "runtimeMinutes": 24,
          "streamUrl": "https://archive.org/download/ni-hao-kai-lan-complete-series/Ni%20Hao%2C%20Kai-Lan/Season%201/S1E08%20-%20Everybody's%20Hat%20Parade.mp4",
          "format": "mp4",
          "fileSizeBytes": 157333475,
          "durationSeconds": 1443,
          "stillUrl": "https://archive.org/services/img/ni-hao-kai-lan-complete-series"
        },
        {
          "episodeNumber": 9,
          "title": "S1E09   The Snowiest Ride",
          "overview": '"Explore with Kai-Lan as she and her animal friends share magical stories and fun games from her homeland in China. Even better: You get to play along!" This is the entire series in the best quality I could find it. The long specials are included as well! This was ripped directly from Paramount+.',
          "runtimeMinutes": 24,
          "streamUrl": "https://archive.org/download/ni-hao-kai-lan-complete-series/Ni%20Hao%2C%20Kai-Lan/Season%201/S1E09%20-%20The%20Snowiest%20Ride.mp4",
          "format": "mp4",
          "fileSizeBytes": 157147343,
          "durationSeconds": 1443,
          "stillUrl": "https://archive.org/services/img/ni-hao-kai-lan-complete-series"
        },
        {
          "episodeNumber": 10,
          "title": "S1E10   Safari Pals",
          "overview": '"Explore with Kai-Lan as she and her animal friends share magical stories and fun games from her homeland in China. Even better: You get to play along!" This is the entire series in the best quality I could find it. The long specials are included as well! This was ripped directly from Paramount+.',
          "runtimeMinutes": 24,
          "streamUrl": "https://archive.org/download/ni-hao-kai-lan-complete-series/Ni%20Hao%2C%20Kai-Lan/Season%201/S1E10%20-%20Safari%20Pals.mp4",
          "format": "mp4",
          "fileSizeBytes": 156516958,
          "durationSeconds": 1443,
          "stillUrl": "https://archive.org/services/img/ni-hao-kai-lan-complete-series"
        },
        {
          "episodeNumber": 11,
          "title": "S1E11   Rain or Shine",
          "overview": '"Explore with Kai-Lan as she and her animal friends share magical stories and fun games from her homeland in China. Even better: You get to play along!" This is the entire series in the best quality I could find it. The long specials are included as well! This was ripped directly from Paramount+.',
          "runtimeMinutes": 24,
          "streamUrl": "https://archive.org/download/ni-hao-kai-lan-complete-series/Ni%20Hao%2C%20Kai-Lan/Season%201/S1E11%20-%20Rain%20or%20Shine.mp4",
          "format": "mp4",
          "fileSizeBytes": 157252698,
          "durationSeconds": 1443,
          "stillUrl": "https://archive.org/services/img/ni-hao-kai-lan-complete-series"
        },
        {
          "episodeNumber": 12,
          "title": "S1E12   Beach Day",
          "overview": '"Explore with Kai-Lan as she and her animal friends share magical stories and fun games from her homeland in China. Even better: You get to play along!" This is the entire series in the best quality I could find it. The long specials are included as well! This was ripped directly from Paramount+.',
          "runtimeMinutes": 24,
          "streamUrl": "https://archive.org/download/ni-hao-kai-lan-complete-series/Ni%20Hao%2C%20Kai-Lan/Season%201/S1E12%20-%20Beach%20Day.mp4",
          "format": "mp4",
          "fileSizeBytes": 157340501,
          "durationSeconds": 1443,
          "stillUrl": "https://archive.org/services/img/ni-hao-kai-lan-complete-series"
        },
        {
          "episodeNumber": 13,
          "title": "S1E13   Sports Day",
          "overview": '"Explore with Kai-Lan as she and her animal friends share magical stories and fun games from her homeland in China. Even better: You get to play along!" This is the entire series in the best quality I could find it. The long specials are included as well! This was ripped directly from Paramount+.',
          "runtimeMinutes": 24,
          "streamUrl": "https://archive.org/download/ni-hao-kai-lan-complete-series/Ni%20Hao%2C%20Kai-Lan/Season%201/S1E13%20-%20Sports%20Day.mp4",
          "format": "mp4",
          "fileSizeBytes": 156728124,
          "durationSeconds": 1443,
          "stillUrl": "https://archive.org/services/img/ni-hao-kai-lan-complete-series"
        },
        {
          "episodeNumber": 14,
          "title": "S1E14   Kai lan's Carnival",
          "overview": '"Explore with Kai-Lan as she and her animal friends share magical stories and fun games from her homeland in China. Even better: You get to play along!" This is the entire series in the best quality I could find it. The long specials are included as well! This was ripped directly from Paramount+.',
          "runtimeMinutes": 24,
          "streamUrl": "https://archive.org/download/ni-hao-kai-lan-complete-series/Ni%20Hao%2C%20Kai-Lan/Season%201/S1E14%20-%20Kai-lan's%20Carnival.mp4",
          "format": "mp4",
          "fileSizeBytes": 156186602,
          "durationSeconds": 1439,
          "stillUrl": "https://archive.org/services/img/ni-hao-kai-lan-complete-series"
        },
        {
          "episodeNumber": 15,
          "title": "S1E15   Roller Rintoo",
          "overview": '"Explore with Kai-Lan as she and her animal friends share magical stories and fun games from her homeland in China. Even better: You get to play along!" This is the entire series in the best quality I could find it. The long specials are included as well! This was ripped directly from Paramount+.',
          "runtimeMinutes": 24,
          "streamUrl": "https://archive.org/download/ni-hao-kai-lan-complete-series/Ni%20Hao%2C%20Kai-Lan/Season%201/S1E15%20-%20Roller%20Rintoo.mp4",
          "format": "mp4",
          "fileSizeBytes": 156759426,
          "durationSeconds": 1439,
          "stillUrl": "https://archive.org/services/img/ni-hao-kai-lan-complete-series"
        },
        {
          "episodeNumber": 16,
          "title": "S1E16   Lulu Day",
          "overview": '"Explore with Kai-Lan as she and her animal friends share magical stories and fun games from her homeland in China. Even better: You get to play along!" This is the entire series in the best quality I could find it. The long specials are included as well! This was ripped directly from Paramount+.',
          "runtimeMinutes": 24,
          "streamUrl": "https://archive.org/download/ni-hao-kai-lan-complete-series/Ni%20Hao%2C%20Kai-Lan/Season%201/S1E16%20-%20Lulu%20Day.mp4",
          "format": "mp4",
          "fileSizeBytes": 156949249,
          "durationSeconds": 1443,
          "stillUrl": "https://archive.org/services/img/ni-hao-kai-lan-complete-series"
        }
      ]
    },
    {
      "externalRef": "ia-series:DrawnTogetherComplete",
      "sourceSite": "Internet Archive TV",
      "title": "Drawn Together the Complete Series",
      "overview": "Classic public-domain television & cartoon series.",
      "firstAirYear": null,
      "language": "en",
      "posterUrl": "https://archive.org/services/img/DrawnTogetherComplete",
      "backdropUrl": "https://archive.org/services/img/DrawnTogetherComplete",
      "rating": 7.7,
      "genres": [
        "Animation"
      ],
      "episodes": [
        {
          "episodeNumber": 1,
          "title": "drawn.together.s01e01.hottub",
          "overview": "Classic public-domain television & cartoon series.",
          "runtimeMinutes": 23,
          "streamUrl": "https://dn720407.ca.archive.org/0/items/DrawnTogetherComplete/s01/drawn.together.s01e01.hottub.mp4",
          "format": "mp4",
          "fileSizeBytes": 134908263,
          "durationSeconds": 1364,
          "stillUrl": "https://archive.org/services/img/DrawnTogetherComplete"
        },
        {
          "episodeNumber": 2,
          "title": "drawn.together.s01e02.clara'sdirtylittlesecret",
          "overview": "Classic public-domain television & cartoon series.",
          "runtimeMinutes": 22,
          "streamUrl": "https://archive.org/download/DrawnTogetherComplete/s01/drawn.together.s01e02.clara'sdirtylittlesecret.mp4",
          "format": "mp4",
          "fileSizeBytes": 128882486,
          "durationSeconds": 1304,
          "stillUrl": "https://archive.org/services/img/DrawnTogetherComplete"
        },
        {
          "episodeNumber": 3,
          "title": "drawn.together.s01e03.gaybash",
          "overview": "Classic public-domain television & cartoon series.",
          "runtimeMinutes": 22,
          "streamUrl": "https://archive.org/download/DrawnTogetherComplete/s01/drawn.together.s01e03.gaybash.mp4",
          "format": "mp4",
          "fileSizeBytes": 129181740,
          "durationSeconds": 1306,
          "stillUrl": "https://archive.org/services/img/DrawnTogetherComplete"
        },
        {
          "episodeNumber": 4,
          "title": "drawn.together.s01e04.requiemforarealityshow",
          "overview": "Classic public-domain television & cartoon series.",
          "runtimeMinutes": 21,
          "streamUrl": "https://archive.org/download/DrawnTogetherComplete/s01/drawn.together.s01e04.requiemforarealityshow.mp4",
          "format": "mp4",
          "fileSizeBytes": 125305627,
          "durationSeconds": 1271,
          "stillUrl": "https://archive.org/services/img/DrawnTogetherComplete"
        },
        {
          "episodeNumber": 5,
          "title": "drawn.together.s01e05.theothercousin",
          "overview": "Classic public-domain television & cartoon series.",
          "runtimeMinutes": 22,
          "streamUrl": "https://archive.org/download/DrawnTogetherComplete/s01/drawn.together.s01e05.theothercousin.mp4",
          "format": "mp4",
          "fileSizeBytes": 126880124,
          "durationSeconds": 1294,
          "stillUrl": "https://archive.org/services/img/DrawnTogetherComplete"
        },
        {
          "episodeNumber": 6,
          "title": "drawn.together.s01e06.dirtyprankingno.2",
          "overview": "Classic public-domain television & cartoon series.",
          "runtimeMinutes": 22,
          "streamUrl": "https://archive.org/download/DrawnTogetherComplete/s01/drawn.together.s01e06.dirtyprankingno.2.mp4",
          "format": "mp4",
          "fileSizeBytes": 130760820,
          "durationSeconds": 1326,
          "stillUrl": "https://archive.org/services/img/DrawnTogetherComplete"
        },
        {
          "episodeNumber": 7,
          "title": "drawn.together.s01e07.theonewhereinthereisabigtwist",
          "overview": "Classic public-domain television & cartoon series.",
          "runtimeMinutes": 22,
          "streamUrl": "https://archive.org/download/DrawnTogetherComplete/s01/drawn.together.s01e07.theonewhereinthereisabigtwist.mp4",
          "format": "mp4",
          "fileSizeBytes": 132274503,
          "durationSeconds": 1331,
          "stillUrl": "https://archive.org/services/img/DrawnTogetherComplete"
        },
        {
          "episodeNumber": 8,
          "title": "drawn.together.s02e01.theonewhereinthereisabigtwist(2)",
          "overview": "Classic public-domain television & cartoon series.",
          "runtimeMinutes": 23,
          "streamUrl": "https://archive.org/download/DrawnTogetherComplete/s02/drawn.together.s02e01.theonewhereinthereisabigtwist(2).mp4",
          "format": "mp4",
          "fileSizeBytes": 136766545,
          "durationSeconds": 1392,
          "stillUrl": "https://archive.org/services/img/DrawnTogetherComplete"
        },
        {
          "episodeNumber": 9,
          "title": "drawn.together.s02e02.foxxyvs.theboardofeducation",
          "overview": "Classic public-domain television & cartoon series.",
          "runtimeMinutes": 22,
          "streamUrl": "https://archive.org/download/DrawnTogetherComplete/s02/drawn.together.s02e02.foxxyvs.theboardofeducation.mp4",
          "format": "mp4",
          "fileSizeBytes": 129866145,
          "durationSeconds": 1318,
          "stillUrl": "https://archive.org/services/img/DrawnTogetherComplete"
        },
        {
          "episodeNumber": 10,
          "title": "drawn.together.s02e03.littleorphanhero",
          "overview": "Classic public-domain television & cartoon series.",
          "runtimeMinutes": 22,
          "streamUrl": "https://archive.org/download/DrawnTogetherComplete/s02/drawn.together.s02e03.littleorphanhero.mp4",
          "format": "mp4",
          "fileSizeBytes": 129433380,
          "durationSeconds": 1319,
          "stillUrl": "https://archive.org/services/img/DrawnTogetherComplete"
        },
        {
          "episodeNumber": 11,
          "title": "drawn.together.s02e04.captainhero'smarriagepact",
          "overview": "Classic public-domain television & cartoon series.",
          "runtimeMinutes": 22,
          "streamUrl": "https://archive.org/download/DrawnTogetherComplete/s02/drawn.together.s02e04.captainhero'smarriagepact.mp4",
          "format": "mp4",
          "fileSizeBytes": 130662890,
          "durationSeconds": 1339,
          "stillUrl": "https://archive.org/services/img/DrawnTogetherComplete"
        },
        {
          "episodeNumber": 12,
          "title": "drawn.together.s02e05.clumbabies",
          "overview": "Classic public-domain television & cartoon series.",
          "runtimeMinutes": 22,
          "streamUrl": "https://archive.org/download/DrawnTogetherComplete/s02/drawn.together.s02e05.clumbabies.mp4",
          "format": "mp4",
          "fileSizeBytes": 127950748,
          "durationSeconds": 1291,
          "stillUrl": "https://archive.org/services/img/DrawnTogetherComplete"
        },
        {
          "episodeNumber": 13,
          "title": "drawn.together.s02e06.ghostessesintheslotmachine",
          "overview": "Classic public-domain television & cartoon series.",
          "runtimeMinutes": 22,
          "streamUrl": "https://archive.org/download/DrawnTogetherComplete/s02/drawn.together.s02e06.ghostessesintheslotmachine.mp4",
          "format": "mp4",
          "fileSizeBytes": 131822445,
          "durationSeconds": 1340,
          "stillUrl": "https://archive.org/services/img/DrawnTogetherComplete"
        },
        {
          "episodeNumber": 14,
          "title": "drawn.together.s02e07.supernanny",
          "overview": "Classic public-domain television & cartoon series.",
          "runtimeMinutes": 22,
          "streamUrl": "https://archive.org/download/DrawnTogetherComplete/s02/drawn.together.s02e07.supernanny.mp4",
          "format": "mp4",
          "fileSizeBytes": 127534285,
          "durationSeconds": 1301,
          "stillUrl": "https://archive.org/services/img/DrawnTogetherComplete"
        },
        {
          "episodeNumber": 15,
          "title": "drawn.together.s02e08.termsofendearment",
          "overview": "Classic public-domain television & cartoon series.",
          "runtimeMinutes": 22,
          "streamUrl": "https://archive.org/download/DrawnTogetherComplete/s02/drawn.together.s02e08.termsofendearment.mp4",
          "format": "mp4",
          "fileSizeBytes": 131854864,
          "durationSeconds": 1340,
          "stillUrl": "https://archive.org/services/img/DrawnTogetherComplete"
        },
        {
          "episodeNumber": 16,
          "title": "drawn.together.s02e09.captaingirl",
          "overview": "Classic public-domain television & cartoon series.",
          "runtimeMinutes": 22,
          "streamUrl": "https://archive.org/download/DrawnTogetherComplete/s02/drawn.together.s02e09.captaingirl.mp4",
          "format": "mp4",
          "fileSizeBytes": 129842998,
          "durationSeconds": 1311,
          "stillUrl": "https://archive.org/services/img/DrawnTogetherComplete"
        }
      ]
    },
    {
      "externalRef": "ia-series:eyes-wide-shut-tom-cruise-nicole-kidman-sydney-pollack-director-stalnley-kubrick",
      "sourceSite": "Internet Archive TV",
      "title": "FILMS OF STANLEY KUBRICK",
      "overview": "4 films directed by Stanley Kubrick Spartacus - 1960 Dr. Strangelove - 1964 A Clockwork Orange Eyes Wide Shut",
      "firstAirYear": 2021,
      "language": "eng",
      "posterUrl": "https://archive.org/services/img/eyes-wide-shut-tom-cruise-nicole-kidman-sydney-pollack-director-stalnley-kubrick",
      "backdropUrl": "https://archive.org/services/img/eyes-wide-shut-tom-cruise-nicole-kidman-sydney-pollack-director-stalnley-kubrick",
      "rating": 7.7,
      "genres": [
        "Drama"
      ],
      "episodes": [
        {
          "episodeNumber": 1,
          "title": "A CLOCKWORK ORANGE   Malcom McDowell   Director Stanley Kubrick   Novel by Anthony Burgess",
          "overview": "4 films directed by Stanley Kubrick Spartacus - 1960 Dr. Strangelove - 1964 A Clockwork Orange Eyes Wide Shut",
          "runtimeMinutes": 131,
          "streamUrl": "https://dn720409.ca.archive.org/0/items/eyes-wide-shut-tom-cruise-nicole-kidman-sydney-pollack-director-stalnley-kubrick/A%20CLOCKWORK%20ORANGE%20-%20Malcom%20McDowell%20-%20Director%20Stanley%20Kubrick%20-%20Novel%20by%20Anthony%20Burgess.mp4",
          "format": "mp4",
          "fileSizeBytes": 987195736,
          "durationSeconds": 7860,
          "stillUrl": "https://archive.org/services/img/eyes-wide-shut-tom-cruise-nicole-kidman-sydney-pollack-director-stalnley-kubrick"
        },
        {
          "episodeNumber": 2,
          "title": "DR STRANGELOVE or How I Learned to Stop Worrying and Love the Bomb   1964   Peter Sellers Georg C Scott Sterling Hayden Slim Pickens   Director Stanley Kubrick   Loosely based on the novel Red Alert by Peter George",
          "overview": "4 films directed by Stanley Kubrick Spartacus - 1960 Dr. Strangelove - 1964 A Clockwork Orange Eyes Wide Shut",
          "runtimeMinutes": 91,
          "streamUrl": "https://archive.org/download/eyes-wide-shut-tom-cruise-nicole-kidman-sydney-pollack-director-stalnley-kubrick/DR%20STRANGELOVE%20or%20How%20I%20Learned%20to%20Stop%20Worrying%20and%20Love%20the%20Bomb%20-%201964%20-%20Peter%20Sellers%20Georg%20C%20Scott%20Sterling%20Hayden%20Slim%20Pickens%20-%20Director%20Stanley%20Kubrick%20-%20Loosely%20based%20on%20the%20novel%20Red%20Alert%20by%20Peter%20George.mp4",
          "format": "mp4",
          "fileSizeBytes": 522540234,
          "durationSeconds": 5435,
          "stillUrl": "https://archive.org/services/img/eyes-wide-shut-tom-cruise-nicole-kidman-sydney-pollack-director-stalnley-kubrick"
        },
        {
          "episodeNumber": 3,
          "title": "EYES WIDE SHUT   Tom Cruise Nicole Kidman Sydney Pollack   Director Stalnley Kubrick (his last film direction)   Based on the novella Traumnovelle (Dream Story) by Arthur Schnitzler",
          "overview": "4 films directed by Stanley Kubrick Spartacus - 1960 Dr. Strangelove - 1964 A Clockwork Orange Eyes Wide Shut",
          "runtimeMinutes": 159,
          "streamUrl": "https://archive.org/download/eyes-wide-shut-tom-cruise-nicole-kidman-sydney-pollack-director-stalnley-kubrick/EYES%20WIDE%20SHUT%20-%20Tom%20Cruise%20Nicole%20Kidman%20Sydney%20Pollack%20-%20Director%20Stalnley%20Kubrick%20(his%20last%20film%20direction)%20-%20Based%20on%20the%20novella%20Traumnovelle%20(Dream%20Story)%20by%20Arthur%20Schnitzler.mp4",
          "format": "mp4",
          "fileSizeBytes": 939913483,
          "durationSeconds": 9544,
          "stillUrl": "https://archive.org/services/img/eyes-wide-shut-tom-cruise-nicole-kidman-sydney-pollack-director-stalnley-kubrick"
        },
        {
          "episodeNumber": 4,
          "title": "SPARTACUS   1960   Kirk Douglas Laurence Olivier Peter Ustinov Jean Simmons Charles Laughton Tony Curtis   Director Stanley Kubrick",
          "overview": "4 films directed by Stanley Kubrick Spartacus - 1960 Dr. Strangelove - 1964 A Clockwork Orange Eyes Wide Shut",
          "runtimeMinutes": 197,
          "streamUrl": "https://archive.org/download/eyes-wide-shut-tom-cruise-nicole-kidman-sydney-pollack-director-stalnley-kubrick/SPARTACUS%20-%201960%20-%20Kirk%20Douglas%20Laurence%20Olivier%20Peter%20Ustinov%20Jean%20Simmons%20Charles%20Laughton%20Tony%20Curtis%20-%20Director%20Stanley%20Kubrick.mp4",
          "format": "mp4",
          "fileSizeBytes": 503395084,
          "durationSeconds": 11803,
          "stillUrl": "https://archive.org/services/img/eyes-wide-shut-tom-cruise-nicole-kidman-sydney-pollack-director-stalnley-kubrick"
        }
      ]
    },
    {
      "externalRef": "ia-series:Battlefield_Friends",
      "sourceSite": "Internet Archive TV",
      "title": "Battlefield Friends",
      "overview": "A Machinima series beloved by battlefield fans that was sadly removed from youtube",
      "firstAirYear": 2012,
      "language": "eng",
      "posterUrl": "https://archive.org/services/img/Battlefield_Friends",
      "backdropUrl": "https://archive.org/services/img/Battlefield_Friends",
      "rating": 7.7,
      "genres": [
        "Drama"
      ],
      "episodes": [
        {
          "episodeNumber": 1,
          "title": "BFF   Claymore Specialist (Season 1E10)",
          "overview": "A Machinima series beloved by battlefield fans that was sadly removed from youtube",
          "runtimeMinutes": 3,
          "streamUrl": "https://dn711208.ca.archive.org/0/items/Battlefield_Friends/BFFs%20Season%201/BFF%20-%20Claymore%20Specialist%20(Season%201E10).mp4",
          "format": "mp4",
          "fileSizeBytes": 15933537,
          "durationSeconds": 161,
          "stillUrl": "https://archive.org/services/img/Battlefield_Friends"
        },
        {
          "episodeNumber": 2,
          "title": "BFFS   Full Tank (Season 1E6)",
          "overview": "A Machinima series beloved by battlefield fans that was sadly removed from youtube",
          "runtimeMinutes": 1,
          "streamUrl": "https://archive.org/download/Battlefield_Friends/BFFs%20Season%201/BFFS%20-%20Full%20Tank%20(Season%201E6).mp4",
          "format": "mp4",
          "fileSizeBytes": 6992522,
          "durationSeconds": 72,
          "stillUrl": "https://archive.org/services/img/Battlefield_Friends"
        },
        {
          "episodeNumber": 3,
          "title": "BFFs   Administrator (Season 1E11)",
          "overview": "A Machinima series beloved by battlefield fans that was sadly removed from youtube",
          "runtimeMinutes": 3,
          "streamUrl": "https://archive.org/download/Battlefield_Friends/BFFs%20Season%201/BFFs%20-%20Administrator%20(Season%201E11).mp4",
          "format": "mp4",
          "fileSizeBytes": 16592257,
          "durationSeconds": 171,
          "stillUrl": "https://archive.org/services/img/Battlefield_Friends"
        },
        {
          "episodeNumber": 4,
          "title": "BFFs   Colonel 100 (Season 1E13 Season Finale)",
          "overview": "A Machinima series beloved by battlefield fans that was sadly removed from youtube",
          "runtimeMinutes": 4,
          "streamUrl": "https://archive.org/download/Battlefield_Friends/BFFs%20Season%201/BFFs%20-%20Colonel%20100%20(Season%201E13%20Season%20Finale).mp4",
          "format": "mp4",
          "fileSizeBytes": 20948679,
          "durationSeconds": 214,
          "stillUrl": "https://archive.org/services/img/Battlefield_Friends"
        },
        {
          "episodeNumber": 5,
          "title": "BFFs   First Flight (Season 1E1)",
          "overview": "A Machinima series beloved by battlefield fans that was sadly removed from youtube",
          "runtimeMinutes": 2,
          "streamUrl": "https://archive.org/download/Battlefield_Friends/BFFs%20Season%201/BFFs%20-%20First%20Flight%20(Season%201E1).mp4",
          "format": "mp4",
          "fileSizeBytes": 10896457,
          "durationSeconds": 113,
          "stillUrl": "https://archive.org/services/img/Battlefield_Friends"
        },
        {
          "episodeNumber": 6,
          "title": "BFFs   Join The Battle (Season 1E7)",
          "overview": "A Machinima series beloved by battlefield fans that was sadly removed from youtube",
          "runtimeMinutes": 1,
          "streamUrl": "https://archive.org/download/Battlefield_Friends/BFFs%20Season%201/BFFs%20-%20Join%20The%20Battle%20(Season%201E7).mp4",
          "format": "mp4",
          "fileSizeBytes": 5160224,
          "durationSeconds": 61,
          "stillUrl": "https://archive.org/services/img/Battlefield_Friends"
        },
        {
          "episodeNumber": 7,
          "title": "BFFs   Mine Games (Season 1E5)",
          "overview": "A Machinima series beloved by battlefield fans that was sadly removed from youtube",
          "runtimeMinutes": 2,
          "streamUrl": "https://archive.org/download/Battlefield_Friends/BFFs%20Season%201/BFFs%20-%20Mine%20Games%20(Season%201E5).mp4",
          "format": "mp4",
          "fileSizeBytes": 12637436,
          "durationSeconds": 137,
          "stillUrl": "https://archive.org/services/img/Battlefield_Friends"
        },
        {
          "episodeNumber": 8,
          "title": "BFFs   Mortars (Season 1E8)",
          "overview": "A Machinima series beloved by battlefield fans that was sadly removed from youtube",
          "runtimeMinutes": 2,
          "streamUrl": "https://archive.org/download/Battlefield_Friends/BFFs%20Season%201/BFFs%20-%20Mortars%20(Season%201E8).mp4",
          "format": "mp4",
          "fileSizeBytes": 12920909,
          "durationSeconds": 134,
          "stillUrl": "https://archive.org/services/img/Battlefield_Friends"
        },
        {
          "episodeNumber": 9,
          "title": "BFFs   Revive (Season 1E4)",
          "overview": "A Machinima series beloved by battlefield fans that was sadly removed from youtube",
          "runtimeMinutes": 2,
          "streamUrl": "https://archive.org/download/Battlefield_Friends/BFFs%20Season%201/BFFs%20-%20Revive%20(Season%201E4).mp4",
          "format": "mp4",
          "fileSizeBytes": 11579758,
          "durationSeconds": 121,
          "stillUrl": "https://archive.org/services/img/Battlefield_Friends"
        },
        {
          "episodeNumber": 10,
          "title": "BFFs   Silent Sniper (Season 1E2)",
          "overview": "A Machinima series beloved by battlefield fans that was sadly removed from youtube",
          "runtimeMinutes": 2,
          "streamUrl": "https://archive.org/download/Battlefield_Friends/BFFs%20Season%201/BFFs%20-%20Silent%20Sniper%20(Season%201E2).mp4",
          "format": "mp4",
          "fileSizeBytes": 12391862,
          "durationSeconds": 131,
          "stillUrl": "https://archive.org/services/img/Battlefield_Friends"
        },
        {
          "episodeNumber": 11,
          "title": "BFFs   Vehicle Spawn (Season 1E9)",
          "overview": "A Machinima series beloved by battlefield fans that was sadly removed from youtube",
          "runtimeMinutes": 3,
          "streamUrl": "https://archive.org/download/Battlefield_Friends/BFFs%20Season%201/BFFs%20-%20Vehicle%20Spawn%20(Season%201E9).mp4",
          "format": "mp4",
          "fileSizeBytes": 17143618,
          "durationSeconds": 173,
          "stillUrl": "https://archive.org/services/img/Battlefield_Friends"
        },
        {
          "episodeNumber": 12,
          "title": "BFFs   Vehicle Waste (Season 1E12)",
          "overview": "A Machinima series beloved by battlefield fans that was sadly removed from youtube",
          "runtimeMinutes": 2,
          "streamUrl": "https://archive.org/download/Battlefield_Friends/BFFs%20Season%201/BFFs%20-%20Vehicle%20Waste%20(Season%201E12).mp4",
          "format": "mp4",
          "fileSizeBytes": 13115699,
          "durationSeconds": 134,
          "stillUrl": "https://archive.org/services/img/Battlefield_Friends"
        },
        {
          "episodeNumber": 13,
          "title": "BFFs  USAS 12+Frags (Season 1E3)",
          "overview": "A Machinima series beloved by battlefield fans that was sadly removed from youtube",
          "runtimeMinutes": 2,
          "streamUrl": "https://archive.org/download/Battlefield_Friends/BFFs%20Season%201/BFFs-%20USAS-12%2BFrags%20(Season%201E3).mp4",
          "format": "mp4",
          "fileSizeBytes": 10406501,
          "durationSeconds": 108,
          "stillUrl": "https://archive.org/services/img/Battlefield_Friends"
        },
        {
          "episodeNumber": 14,
          "title": "S1E01   First Flight",
          "overview": "A Machinima series beloved by battlefield fans that was sadly removed from youtube",
          "runtimeMinutes": 2,
          "streamUrl": "https://archive.org/download/Battlefield_Friends/BFFs%20Season%201/S1E01%20-%20First%20Flight.mp4",
          "format": "mp4",
          "fileSizeBytes": 16408326,
          "durationSeconds": 113,
          "stillUrl": "https://archive.org/services/img/Battlefield_Friends"
        },
        {
          "episodeNumber": 15,
          "title": "S1E02   Silent Sniper",
          "overview": "A Machinima series beloved by battlefield fans that was sadly removed from youtube",
          "runtimeMinutes": 2,
          "streamUrl": "https://archive.org/download/Battlefield_Friends/BFFs%20Season%201/S1E02%20-%20Silent%20Sniper.mp4",
          "format": "mp4",
          "fileSizeBytes": 11784197,
          "durationSeconds": 130,
          "stillUrl": "https://archive.org/services/img/Battlefield_Friends"
        },
        {
          "episodeNumber": 16,
          "title": "S1E03   USAS 12+Frags",
          "overview": "A Machinima series beloved by battlefield fans that was sadly removed from youtube",
          "runtimeMinutes": 2,
          "streamUrl": "https://archive.org/download/Battlefield_Friends/BFFs%20Season%201/S1E03%20-%20USAS-12%2BFrags.mp4",
          "format": "mp4",
          "fileSizeBytes": 12056934,
          "durationSeconds": 108,
          "stillUrl": "https://archive.org/services/img/Battlefield_Friends"
        }
      ]
    },
    {
      "externalRef": "ia-series:dark-shadows_202210",
      "sourceSite": "Internet Archive TV",
      "title": "Dark Shadows(The Complete Series)",
      "overview": "The Epic, Gothic, Horror Soap Opera, depicts the lives, loves, trials, and tribulations of the wealthy Collins family of Collinsport, Maine, where a number of supernatural occurrences take place. It also features ghosts, werewolves, zombies, man-made monsters, witches, warlocks, time travel, parallel universe and of course, Barnabas Collins(The Vampire). But before all the Insanity would begin, the story started off as a simple revenge plot filled with twist and turns, that slowly leads to the horror that comes later. This is the complete series from beginning to end.",
      "firstAirYear": null,
      "language": "en",
      "posterUrl": "https://archive.org/services/img/dark-shadows_202210",
      "backdropUrl": "https://archive.org/services/img/dark-shadows_202210",
      "rating": 7.7,
      "genres": [
        "Thriller"
      ],
      "episodes": [
        {
          "episodeNumber": 1,
          "title": "0001 Dark Shadows",
          "overview": "The Epic, Gothic, Horror Soap Opera, depicts the lives, loves, trials, and tribulations of the wealthy Collins family of Collinsport, Maine, where a number of supernatural occurrences take place. It also features ghosts, werewolves, zombies, man-made monsters, witches, warlocks, time travel, parallel universe and of course, Barnabas Collins(The Vampire). But before all the Insanity would begin, the story started off as a simple revenge plot filled with twist and turns, that slowly leads to the horror that comes later. This is the complete series from beginning to end.",
          "runtimeMinutes": 22,
          "streamUrl": "https://dn720003.ca.archive.org/0/items/dark-shadows_202210/0001-Dark%20Shadows.mp4",
          "format": "mp4",
          "fileSizeBytes": 587141450,
          "durationSeconds": 1297,
          "stillUrl": "https://archive.org/services/img/dark-shadows_202210"
        },
        {
          "episodeNumber": 2,
          "title": "0002 Dark Shadows",
          "overview": "The Epic, Gothic, Horror Soap Opera, depicts the lives, loves, trials, and tribulations of the wealthy Collins family of Collinsport, Maine, where a number of supernatural occurrences take place. It also features ghosts, werewolves, zombies, man-made monsters, witches, warlocks, time travel, parallel universe and of course, Barnabas Collins(The Vampire). But before all the Insanity would begin, the story started off as a simple revenge plot filled with twist and turns, that slowly leads to the horror that comes later. This is the complete series from beginning to end.",
          "runtimeMinutes": 20,
          "streamUrl": "https://archive.org/download/dark-shadows_202210/0002-Dark%20Shadows.mp4",
          "format": "mp4",
          "fileSizeBytes": 609130469,
          "durationSeconds": 1174,
          "stillUrl": "https://archive.org/services/img/dark-shadows_202210"
        },
        {
          "episodeNumber": 3,
          "title": "0003 Dark Shadows",
          "overview": "The Epic, Gothic, Horror Soap Opera, depicts the lives, loves, trials, and tribulations of the wealthy Collins family of Collinsport, Maine, where a number of supernatural occurrences take place. It also features ghosts, werewolves, zombies, man-made monsters, witches, warlocks, time travel, parallel universe and of course, Barnabas Collins(The Vampire). But before all the Insanity would begin, the story started off as a simple revenge plot filled with twist and turns, that slowly leads to the horror that comes later. This is the complete series from beginning to end.",
          "runtimeMinutes": 22,
          "streamUrl": "https://archive.org/download/dark-shadows_202210/0003-Dark%20Shadows.mp4",
          "format": "mp4",
          "fileSizeBytes": 596483170,
          "durationSeconds": 1290,
          "stillUrl": "https://archive.org/services/img/dark-shadows_202210"
        },
        {
          "episodeNumber": 4,
          "title": "0004 Dark Shadows",
          "overview": "The Epic, Gothic, Horror Soap Opera, depicts the lives, loves, trials, and tribulations of the wealthy Collins family of Collinsport, Maine, where a number of supernatural occurrences take place. It also features ghosts, werewolves, zombies, man-made monsters, witches, warlocks, time travel, parallel universe and of course, Barnabas Collins(The Vampire). But before all the Insanity would begin, the story started off as a simple revenge plot filled with twist and turns, that slowly leads to the horror that comes later. This is the complete series from beginning to end.",
          "runtimeMinutes": 22,
          "streamUrl": "https://archive.org/download/dark-shadows_202210/0004-Dark%20Shadows.mp4",
          "format": "mp4",
          "fileSizeBytes": 555279237,
          "durationSeconds": 1299,
          "stillUrl": "https://archive.org/services/img/dark-shadows_202210"
        },
        {
          "episodeNumber": 5,
          "title": "0005 Dark Shadows",
          "overview": "The Epic, Gothic, Horror Soap Opera, depicts the lives, loves, trials, and tribulations of the wealthy Collins family of Collinsport, Maine, where a number of supernatural occurrences take place. It also features ghosts, werewolves, zombies, man-made monsters, witches, warlocks, time travel, parallel universe and of course, Barnabas Collins(The Vampire). But before all the Insanity would begin, the story started off as a simple revenge plot filled with twist and turns, that slowly leads to the horror that comes later. This is the complete series from beginning to end.",
          "runtimeMinutes": 22,
          "streamUrl": "https://archive.org/download/dark-shadows_202210/0005-Dark%20Shadows.mp4",
          "format": "mp4",
          "fileSizeBytes": 759182461,
          "durationSeconds": 1297,
          "stillUrl": "https://archive.org/services/img/dark-shadows_202210"
        },
        {
          "episodeNumber": 6,
          "title": "0006 Dark Shadows",
          "overview": "The Epic, Gothic, Horror Soap Opera, depicts the lives, loves, trials, and tribulations of the wealthy Collins family of Collinsport, Maine, where a number of supernatural occurrences take place. It also features ghosts, werewolves, zombies, man-made monsters, witches, warlocks, time travel, parallel universe and of course, Barnabas Collins(The Vampire). But before all the Insanity would begin, the story started off as a simple revenge plot filled with twist and turns, that slowly leads to the horror that comes later. This is the complete series from beginning to end.",
          "runtimeMinutes": 21,
          "streamUrl": "https://archive.org/download/dark-shadows_202210/0006-Dark%20Shadows.mp4",
          "format": "mp4",
          "fileSizeBytes": 608967275,
          "durationSeconds": 1267,
          "stillUrl": "https://archive.org/services/img/dark-shadows_202210"
        },
        {
          "episodeNumber": 7,
          "title": "0007 Dark Shadows",
          "overview": "The Epic, Gothic, Horror Soap Opera, depicts the lives, loves, trials, and tribulations of the wealthy Collins family of Collinsport, Maine, where a number of supernatural occurrences take place. It also features ghosts, werewolves, zombies, man-made monsters, witches, warlocks, time travel, parallel universe and of course, Barnabas Collins(The Vampire). But before all the Insanity would begin, the story started off as a simple revenge plot filled with twist and turns, that slowly leads to the horror that comes later. This is the complete series from beginning to end.",
          "runtimeMinutes": 22,
          "streamUrl": "https://archive.org/download/dark-shadows_202210/0007-Dark%20Shadows.mp4",
          "format": "mp4",
          "fileSizeBytes": 817069090,
          "durationSeconds": 1301,
          "stillUrl": "https://archive.org/services/img/dark-shadows_202210"
        },
        {
          "episodeNumber": 8,
          "title": "0008 Dark Shadows",
          "overview": "The Epic, Gothic, Horror Soap Opera, depicts the lives, loves, trials, and tribulations of the wealthy Collins family of Collinsport, Maine, where a number of supernatural occurrences take place. It also features ghosts, werewolves, zombies, man-made monsters, witches, warlocks, time travel, parallel universe and of course, Barnabas Collins(The Vampire). But before all the Insanity would begin, the story started off as a simple revenge plot filled with twist and turns, that slowly leads to the horror that comes later. This is the complete series from beginning to end.",
          "runtimeMinutes": 21,
          "streamUrl": "https://archive.org/download/dark-shadows_202210/0008-Dark%20Shadows.mp4",
          "format": "mp4",
          "fileSizeBytes": 655665054,
          "durationSeconds": 1245,
          "stillUrl": "https://archive.org/services/img/dark-shadows_202210"
        },
        {
          "episodeNumber": 9,
          "title": "0009 Dark Shadows",
          "overview": "The Epic, Gothic, Horror Soap Opera, depicts the lives, loves, trials, and tribulations of the wealthy Collins family of Collinsport, Maine, where a number of supernatural occurrences take place. It also features ghosts, werewolves, zombies, man-made monsters, witches, warlocks, time travel, parallel universe and of course, Barnabas Collins(The Vampire). But before all the Insanity would begin, the story started off as a simple revenge plot filled with twist and turns, that slowly leads to the horror that comes later. This is the complete series from beginning to end.",
          "runtimeMinutes": 22,
          "streamUrl": "https://archive.org/download/dark-shadows_202210/0009-Dark%20Shadows.mp4",
          "format": "mp4",
          "fileSizeBytes": 779205489,
          "durationSeconds": 1314,
          "stillUrl": "https://archive.org/services/img/dark-shadows_202210"
        },
        {
          "episodeNumber": 10,
          "title": "0010 Dark Shadows",
          "overview": "The Epic, Gothic, Horror Soap Opera, depicts the lives, loves, trials, and tribulations of the wealthy Collins family of Collinsport, Maine, where a number of supernatural occurrences take place. It also features ghosts, werewolves, zombies, man-made monsters, witches, warlocks, time travel, parallel universe and of course, Barnabas Collins(The Vampire). But before all the Insanity would begin, the story started off as a simple revenge plot filled with twist and turns, that slowly leads to the horror that comes later. This is the complete series from beginning to end.",
          "runtimeMinutes": 22,
          "streamUrl": "https://archive.org/download/dark-shadows_202210/0010-Dark%20Shadows.mp4",
          "format": "mp4",
          "fileSizeBytes": 811467017,
          "durationSeconds": 1296,
          "stillUrl": "https://archive.org/services/img/dark-shadows_202210"
        },
        {
          "episodeNumber": 11,
          "title": "0011 Dark Shadows",
          "overview": "The Epic, Gothic, Horror Soap Opera, depicts the lives, loves, trials, and tribulations of the wealthy Collins family of Collinsport, Maine, where a number of supernatural occurrences take place. It also features ghosts, werewolves, zombies, man-made monsters, witches, warlocks, time travel, parallel universe and of course, Barnabas Collins(The Vampire). But before all the Insanity would begin, the story started off as a simple revenge plot filled with twist and turns, that slowly leads to the horror that comes later. This is the complete series from beginning to end.",
          "runtimeMinutes": 21,
          "streamUrl": "https://archive.org/download/dark-shadows_202210/0011-Dark%20Shadows.mp4",
          "format": "mp4",
          "fileSizeBytes": 739745274,
          "durationSeconds": 1244,
          "stillUrl": "https://archive.org/services/img/dark-shadows_202210"
        },
        {
          "episodeNumber": 12,
          "title": "0012 Dark Shadows",
          "overview": "The Epic, Gothic, Horror Soap Opera, depicts the lives, loves, trials, and tribulations of the wealthy Collins family of Collinsport, Maine, where a number of supernatural occurrences take place. It also features ghosts, werewolves, zombies, man-made monsters, witches, warlocks, time travel, parallel universe and of course, Barnabas Collins(The Vampire). But before all the Insanity would begin, the story started off as a simple revenge plot filled with twist and turns, that slowly leads to the horror that comes later. This is the complete series from beginning to end.",
          "runtimeMinutes": 22,
          "streamUrl": "https://archive.org/download/dark-shadows_202210/0012-Dark%20Shadows.mp4",
          "format": "mp4",
          "fileSizeBytes": 790643180,
          "durationSeconds": 1307,
          "stillUrl": "https://archive.org/services/img/dark-shadows_202210"
        },
        {
          "episodeNumber": 13,
          "title": "0013 Dark Shadows",
          "overview": "The Epic, Gothic, Horror Soap Opera, depicts the lives, loves, trials, and tribulations of the wealthy Collins family of Collinsport, Maine, where a number of supernatural occurrences take place. It also features ghosts, werewolves, zombies, man-made monsters, witches, warlocks, time travel, parallel universe and of course, Barnabas Collins(The Vampire). But before all the Insanity would begin, the story started off as a simple revenge plot filled with twist and turns, that slowly leads to the horror that comes later. This is the complete series from beginning to end.",
          "runtimeMinutes": 21,
          "streamUrl": "https://archive.org/download/dark-shadows_202210/0013-Dark%20Shadows.mp4",
          "format": "mp4",
          "fileSizeBytes": 761741510,
          "durationSeconds": 1243,
          "stillUrl": "https://archive.org/services/img/dark-shadows_202210"
        },
        {
          "episodeNumber": 14,
          "title": "0014 Dark Shadows",
          "overview": "The Epic, Gothic, Horror Soap Opera, depicts the lives, loves, trials, and tribulations of the wealthy Collins family of Collinsport, Maine, where a number of supernatural occurrences take place. It also features ghosts, werewolves, zombies, man-made monsters, witches, warlocks, time travel, parallel universe and of course, Barnabas Collins(The Vampire). But before all the Insanity would begin, the story started off as a simple revenge plot filled with twist and turns, that slowly leads to the horror that comes later. This is the complete series from beginning to end.",
          "runtimeMinutes": 22,
          "streamUrl": "https://archive.org/download/dark-shadows_202210/0014-Dark%20Shadows.mp4",
          "format": "mp4",
          "fileSizeBytes": 717694254,
          "durationSeconds": 1291,
          "stillUrl": "https://archive.org/services/img/dark-shadows_202210"
        },
        {
          "episodeNumber": 15,
          "title": "0015 Dark Shadows",
          "overview": "The Epic, Gothic, Horror Soap Opera, depicts the lives, loves, trials, and tribulations of the wealthy Collins family of Collinsport, Maine, where a number of supernatural occurrences take place. It also features ghosts, werewolves, zombies, man-made monsters, witches, warlocks, time travel, parallel universe and of course, Barnabas Collins(The Vampire). But before all the Insanity would begin, the story started off as a simple revenge plot filled with twist and turns, that slowly leads to the horror that comes later. This is the complete series from beginning to end.",
          "runtimeMinutes": 20,
          "streamUrl": "https://archive.org/download/dark-shadows_202210/0015-Dark%20Shadows.mp4",
          "format": "mp4",
          "fileSizeBytes": 677935161,
          "durationSeconds": 1172,
          "stillUrl": "https://archive.org/services/img/dark-shadows_202210"
        },
        {
          "episodeNumber": 16,
          "title": "0016 Dark Shadows",
          "overview": "The Epic, Gothic, Horror Soap Opera, depicts the lives, loves, trials, and tribulations of the wealthy Collins family of Collinsport, Maine, where a number of supernatural occurrences take place. It also features ghosts, werewolves, zombies, man-made monsters, witches, warlocks, time travel, parallel universe and of course, Barnabas Collins(The Vampire). But before all the Insanity would begin, the story started off as a simple revenge plot filled with twist and turns, that slowly leads to the horror that comes later. This is the complete series from beginning to end.",
          "runtimeMinutes": 22,
          "streamUrl": "https://archive.org/download/dark-shadows_202210/0016-Dark%20Shadows.mp4",
          "format": "mp4",
          "fileSizeBytes": 788055805,
          "durationSeconds": 1302,
          "stillUrl": "https://archive.org/services/img/dark-shadows_202210"
        }
      ]
    },
    {
      "externalRef": "ia-series:blackadder-remastered",
      "sourceSite": "Internet Archive TV",
      "title": "Blackadder Remastered: The Ultimate Collection [PAL DVD ISO]",
      "overview": "This deluxe edition includes fantastic digitally remastered episodes plus a whole host of special features, many of which are completely exclusive to DVD . This remastered Blackadder collection brings together all four eras of the classic comedy starring Rowan Atkinson. Each series of the historical sitcom traces the sniveling title character and his equally irksome descendants. Episodes feature a wide range of British stars, including Stephen Fry, Miranda Richardson, Rik Mayall, Jim Broadbent, Brian Blessed, and many others. The Ultimate Edition includes\u2026 The Blackadder : Behold the bad hair ",
      "firstAirYear": null,
      "language": "eng",
      "posterUrl": "https://archive.org/services/img/blackadder-remastered",
      "backdropUrl": "https://archive.org/services/img/blackadder-remastered",
      "rating": 7.7,
      "genres": [
        "Comedy"
      ],
      "episodes": [
        {
          "episodeNumber": 1,
          "title": "1 The Black Adder (Series 1)",
          "overview": "This deluxe edition includes fantastic digitally remastered episodes plus a whole host of special features, many of which are completely exclusive to DVD . This remastered Blackadder collection brings together all four eras of the classic comedy starring Rowan Atkinson. Each series of the historical sitcom traces the sniveling title character and his equally irksome descendants. Episodes feature a wide range of British stars, including Stephen Fry, Miranda Richardson, Rik Mayall, Jim Broadbent, Brian Blessed, and many others. The Ultimate Edition includes\u2026 The Blackadder : Behold the bad hair ",
          "runtimeMinutes": 195,
          "streamUrl": "https://dn720002.ca.archive.org/0/items/blackadder-remastered/1%20The%20Black%20Adder%20(Series%201).mp4",
          "format": "mp4",
          "fileSizeBytes": 1138780004,
          "durationSeconds": 11686,
          "stillUrl": "https://archive.org/services/img/blackadder-remastered"
        },
        {
          "episodeNumber": 2,
          "title": "1 The Black Adder (Series 1)1",
          "overview": "This deluxe edition includes fantastic digitally remastered episodes plus a whole host of special features, many of which are completely exclusive to DVD . This remastered Blackadder collection brings together all four eras of the classic comedy starring Rowan Atkinson. Each series of the historical sitcom traces the sniveling title character and his equally irksome descendants. Episodes feature a wide range of British stars, including Stephen Fry, Miranda Richardson, Rik Mayall, Jim Broadbent, Brian Blessed, and many others. The Ultimate Edition includes\u2026 The Blackadder : Behold the bad hair ",
          "runtimeMinutes": 1,
          "streamUrl": "https://archive.org/download/blackadder-remastered/1%20The%20Black%20Adder%20(Series%201)1.mp4",
          "format": "mp4",
          "fileSizeBytes": 1814,
          "durationSeconds": 0,
          "stillUrl": "https://archive.org/services/img/blackadder-remastered"
        },
        {
          "episodeNumber": 3,
          "title": "1 The Black Adder (Series 1)3",
          "overview": "This deluxe edition includes fantastic digitally remastered episodes plus a whole host of special features, many of which are completely exclusive to DVD . This remastered Blackadder collection brings together all four eras of the classic comedy starring Rowan Atkinson. Each series of the historical sitcom traces the sniveling title character and his equally irksome descendants. Episodes feature a wide range of British stars, including Stephen Fry, Miranda Richardson, Rik Mayall, Jim Broadbent, Brian Blessed, and many others. The Ultimate Edition includes\u2026 The Blackadder : Behold the bad hair ",
          "runtimeMinutes": 34,
          "streamUrl": "https://archive.org/download/blackadder-remastered/1%20The%20Black%20Adder%20(Series%201)3.mp4",
          "format": "mp4",
          "fileSizeBytes": 195624279,
          "durationSeconds": 2012,
          "stillUrl": "https://archive.org/services/img/blackadder-remastered"
        },
        {
          "episodeNumber": 4,
          "title": "1 The Black Adder (Series 1)4",
          "overview": "This deluxe edition includes fantastic digitally remastered episodes plus a whole host of special features, many of which are completely exclusive to DVD . This remastered Blackadder collection brings together all four eras of the classic comedy starring Rowan Atkinson. Each series of the historical sitcom traces the sniveling title character and his equally irksome descendants. Episodes feature a wide range of British stars, including Stephen Fry, Miranda Richardson, Rik Mayall, Jim Broadbent, Brian Blessed, and many others. The Ultimate Edition includes\u2026 The Blackadder : Behold the bad hair ",
          "runtimeMinutes": 34,
          "streamUrl": "https://archive.org/download/blackadder-remastered/1%20The%20Black%20Adder%20(Series%201)4.mp4",
          "format": "mp4",
          "fileSizeBytes": 196992064,
          "durationSeconds": 2029,
          "stillUrl": "https://archive.org/services/img/blackadder-remastered"
        },
        {
          "episodeNumber": 5,
          "title": "1 The Black Adder (Series 1)5",
          "overview": "This deluxe edition includes fantastic digitally remastered episodes plus a whole host of special features, many of which are completely exclusive to DVD . This remastered Blackadder collection brings together all four eras of the classic comedy starring Rowan Atkinson. Each series of the historical sitcom traces the sniveling title character and his equally irksome descendants. Episodes feature a wide range of British stars, including Stephen Fry, Miranda Richardson, Rik Mayall, Jim Broadbent, Brian Blessed, and many others. The Ultimate Edition includes\u2026 The Blackadder : Behold the bad hair ",
          "runtimeMinutes": 33,
          "streamUrl": "https://archive.org/download/blackadder-remastered/1%20The%20Black%20Adder%20(Series%201)5.mp4",
          "format": "mp4",
          "fileSizeBytes": 190589523,
          "durationSeconds": 1957,
          "stillUrl": "https://archive.org/services/img/blackadder-remastered"
        },
        {
          "episodeNumber": 6,
          "title": "1 The Black Adder (Series 1)6",
          "overview": "This deluxe edition includes fantastic digitally remastered episodes plus a whole host of special features, many of which are completely exclusive to DVD . This remastered Blackadder collection brings together all four eras of the classic comedy starring Rowan Atkinson. Each series of the historical sitcom traces the sniveling title character and his equally irksome descendants. Episodes feature a wide range of British stars, including Stephen Fry, Miranda Richardson, Rik Mayall, Jim Broadbent, Brian Blessed, and many others. The Ultimate Edition includes\u2026 The Blackadder : Behold the bad hair ",
          "runtimeMinutes": 34,
          "streamUrl": "https://archive.org/download/blackadder-remastered/1%20The%20Black%20Adder%20(Series%201)6.mp4",
          "format": "mp4",
          "fileSizeBytes": 195933793,
          "durationSeconds": 2014,
          "stillUrl": "https://archive.org/services/img/blackadder-remastered"
        },
        {
          "episodeNumber": 7,
          "title": "1 The Black Adder (Series 1)7",
          "overview": "This deluxe edition includes fantastic digitally remastered episodes plus a whole host of special features, many of which are completely exclusive to DVD . This remastered Blackadder collection brings together all four eras of the classic comedy starring Rowan Atkinson. Each series of the historical sitcom traces the sniveling title character and his equally irksome descendants. Episodes feature a wide range of British stars, including Stephen Fry, Miranda Richardson, Rik Mayall, Jim Broadbent, Brian Blessed, and many others. The Ultimate Edition includes\u2026 The Blackadder : Behold the bad hair ",
          "runtimeMinutes": 30,
          "streamUrl": "https://archive.org/download/blackadder-remastered/1%20The%20Black%20Adder%20(Series%201)7.mp4",
          "format": "mp4",
          "fileSizeBytes": 175399579,
          "durationSeconds": 1808,
          "stillUrl": "https://archive.org/services/img/blackadder-remastered"
        },
        {
          "episodeNumber": 8,
          "title": "1 The Black Adder (Series 1)8",
          "overview": "This deluxe edition includes fantastic digitally remastered episodes plus a whole host of special features, many of which are completely exclusive to DVD . This remastered Blackadder collection brings together all four eras of the classic comedy starring Rowan Atkinson. Each series of the historical sitcom traces the sniveling title character and his equally irksome descendants. Episodes feature a wide range of British stars, including Stephen Fry, Miranda Richardson, Rik Mayall, Jim Broadbent, Brian Blessed, and many others. The Ultimate Edition includes\u2026 The Blackadder : Behold the bad hair ",
          "runtimeMinutes": 31,
          "streamUrl": "https://archive.org/download/blackadder-remastered/1%20The%20Black%20Adder%20(Series%201)8.mp4",
          "format": "mp4",
          "fileSizeBytes": 180765401,
          "durationSeconds": 1866,
          "stillUrl": "https://archive.org/services/img/blackadder-remastered"
        },
        {
          "episodeNumber": 9,
          "title": "2 Blackadder II (Series 2)",
          "overview": "This deluxe edition includes fantastic digitally remastered episodes plus a whole host of special features, many of which are completely exclusive to DVD . This remastered Blackadder collection brings together all four eras of the classic comedy starring Rowan Atkinson. Each series of the historical sitcom traces the sniveling title character and his equally irksome descendants. Episodes feature a wide range of British stars, including Stephen Fry, Miranda Richardson, Rik Mayall, Jim Broadbent, Brian Blessed, and many others. The Ultimate Edition includes\u2026 The Blackadder : Behold the bad hair ",
          "runtimeMinutes": 30,
          "streamUrl": "https://archive.org/download/blackadder-remastered/2%20Blackadder%20II%20(Series%202).mp4",
          "format": "mp4",
          "fileSizeBytes": 177396617,
          "durationSeconds": 1813,
          "stillUrl": "https://archive.org/services/img/blackadder-remastered"
        },
        {
          "episodeNumber": 10,
          "title": "2 Blackadder II (Series 2)1",
          "overview": "This deluxe edition includes fantastic digitally remastered episodes plus a whole host of special features, many of which are completely exclusive to DVD . This remastered Blackadder collection brings together all four eras of the classic comedy starring Rowan Atkinson. Each series of the historical sitcom traces the sniveling title character and his equally irksome descendants. Episodes feature a wide range of British stars, including Stephen Fry, Miranda Richardson, Rik Mayall, Jim Broadbent, Brian Blessed, and many others. The Ultimate Edition includes\u2026 The Blackadder : Behold the bad hair ",
          "runtimeMinutes": 1,
          "streamUrl": "https://archive.org/download/blackadder-remastered/2%20Blackadder%20II%20(Series%202)1.mp4",
          "format": "mp4",
          "fileSizeBytes": 3897,
          "durationSeconds": 0,
          "stillUrl": "https://archive.org/services/img/blackadder-remastered"
        },
        {
          "episodeNumber": 11,
          "title": "2 Blackadder II (Series 2)10",
          "overview": "This deluxe edition includes fantastic digitally remastered episodes plus a whole host of special features, many of which are completely exclusive to DVD . This remastered Blackadder collection brings together all four eras of the classic comedy starring Rowan Atkinson. Each series of the historical sitcom traces the sniveling title character and his equally irksome descendants. Episodes feature a wide range of British stars, including Stephen Fry, Miranda Richardson, Rik Mayall, Jim Broadbent, Brian Blessed, and many others. The Ultimate Edition includes\u2026 The Blackadder : Behold the bad hair ",
          "runtimeMinutes": 30,
          "streamUrl": "https://archive.org/download/blackadder-remastered/2%20Blackadder%20II%20(Series%202)10.mp4",
          "format": "mp4",
          "fileSizeBytes": 174793784,
          "durationSeconds": 1797,
          "stillUrl": "https://archive.org/services/img/blackadder-remastered"
        },
        {
          "episodeNumber": 12,
          "title": "2 Blackadder II (Series 2)11",
          "overview": "This deluxe edition includes fantastic digitally remastered episodes plus a whole host of special features, many of which are completely exclusive to DVD . This remastered Blackadder collection brings together all four eras of the classic comedy starring Rowan Atkinson. Each series of the historical sitcom traces the sniveling title character and his equally irksome descendants. Episodes feature a wide range of British stars, including Stephen Fry, Miranda Richardson, Rik Mayall, Jim Broadbent, Brian Blessed, and many others. The Ultimate Edition includes\u2026 The Blackadder : Behold the bad hair ",
          "runtimeMinutes": 29,
          "streamUrl": "https://archive.org/download/blackadder-remastered/2%20Blackadder%20II%20(Series%202)11.mp4",
          "format": "mp4",
          "fileSizeBytes": 170753179,
          "durationSeconds": 1756,
          "stillUrl": "https://archive.org/services/img/blackadder-remastered"
        },
        {
          "episodeNumber": 13,
          "title": "2 Blackadder II (Series 2)12",
          "overview": "This deluxe edition includes fantastic digitally remastered episodes plus a whole host of special features, many of which are completely exclusive to DVD . This remastered Blackadder collection brings together all four eras of the classic comedy starring Rowan Atkinson. Each series of the historical sitcom traces the sniveling title character and his equally irksome descendants. Episodes feature a wide range of British stars, including Stephen Fry, Miranda Richardson, Rik Mayall, Jim Broadbent, Brian Blessed, and many others. The Ultimate Edition includes\u2026 The Blackadder : Behold the bad hair ",
          "runtimeMinutes": 29,
          "streamUrl": "https://archive.org/download/blackadder-remastered/2%20Blackadder%20II%20(Series%202)12.mp4",
          "format": "mp4",
          "fileSizeBytes": 170753191,
          "durationSeconds": 1756,
          "stillUrl": "https://archive.org/services/img/blackadder-remastered"
        },
        {
          "episodeNumber": 14,
          "title": "2 Blackadder II (Series 2)13",
          "overview": "This deluxe edition includes fantastic digitally remastered episodes plus a whole host of special features, many of which are completely exclusive to DVD . This remastered Blackadder collection brings together all four eras of the classic comedy starring Rowan Atkinson. Each series of the historical sitcom traces the sniveling title character and his equally irksome descendants. Episodes feature a wide range of British stars, including Stephen Fry, Miranda Richardson, Rik Mayall, Jim Broadbent, Brian Blessed, and many others. The Ultimate Edition includes\u2026 The Blackadder : Behold the bad hair ",
          "runtimeMinutes": 29,
          "streamUrl": "https://archive.org/download/blackadder-remastered/2%20Blackadder%20II%20(Series%202)13.mp4",
          "format": "mp4",
          "fileSizeBytes": 171180842,
          "durationSeconds": 1759,
          "stillUrl": "https://archive.org/services/img/blackadder-remastered"
        },
        {
          "episodeNumber": 15,
          "title": "2 Blackadder II (Series 2)14",
          "overview": "This deluxe edition includes fantastic digitally remastered episodes plus a whole host of special features, many of which are completely exclusive to DVD . This remastered Blackadder collection brings together all four eras of the classic comedy starring Rowan Atkinson. Each series of the historical sitcom traces the sniveling title character and his equally irksome descendants. Episodes feature a wide range of British stars, including Stephen Fry, Miranda Richardson, Rik Mayall, Jim Broadbent, Brian Blessed, and many others. The Ultimate Edition includes\u2026 The Blackadder : Behold the bad hair ",
          "runtimeMinutes": 29,
          "streamUrl": "https://archive.org/download/blackadder-remastered/2%20Blackadder%20II%20(Series%202)14.mp4",
          "format": "mp4",
          "fileSizeBytes": 171179326,
          "durationSeconds": 1759,
          "stillUrl": "https://archive.org/services/img/blackadder-remastered"
        },
        {
          "episodeNumber": 16,
          "title": "2 Blackadder II (Series 2)2",
          "overview": "This deluxe edition includes fantastic digitally remastered episodes plus a whole host of special features, many of which are completely exclusive to DVD . This remastered Blackadder collection brings together all four eras of the classic comedy starring Rowan Atkinson. Each series of the historical sitcom traces the sniveling title character and his equally irksome descendants. Episodes feature a wide range of British stars, including Stephen Fry, Miranda Richardson, Rik Mayall, Jim Broadbent, Brian Blessed, and many others. The Ultimate Edition includes\u2026 The Blackadder : Behold the bad hair ",
          "runtimeMinutes": 1,
          "streamUrl": "https://archive.org/download/blackadder-remastered/2%20Blackadder%20II%20(Series%202)2.mp4",
          "format": "mp4",
          "fileSizeBytes": 3897,
          "durationSeconds": 0,
          "stillUrl": "https://archive.org/services/img/blackadder-remastered"
        }
      ]
    },
    {
      "externalRef": "ia-series:enter_the_lone_ranger",
      "sourceSite": "Internet Archive TV",
      "title": "Enter the Lone Ranger",
      "overview": "Pilot for the Lone Ranger TV Series. September 15th 1949.",
      "firstAirYear": 1949,
      "language": "en",
      "posterUrl": "https://archive.org/services/img/enter_the_lone_ranger",
      "backdropUrl": "https://archive.org/services/img/enter_the_lone_ranger",
      "rating": 7.7,
      "genres": [
        "Drama"
      ],
      "episodes": [
        {
          "episodeNumber": 1,
          "title": "enter the lone ranger",
          "overview": "Pilot for the Lone Ranger TV Series. September 15th 1949.",
          "runtimeMinutes": 69,
          "streamUrl": "https://dn710605.ca.archive.org/0/items/enter_the_lone_ranger/enter_the_lone_ranger.mp4",
          "format": "mp4",
          "fileSizeBytes": 707793597,
          "durationSeconds": 4129,
          "stillUrl": "https://archive.org/services/img/enter_the_lone_ranger"
        },
        {
          "episodeNumber": 2,
          "title": "enter the lone ranger 512kb",
          "overview": "Pilot for the Lone Ranger TV Series. September 15th 1949.",
          "runtimeMinutes": 69,
          "streamUrl": "https://archive.org/download/enter_the_lone_ranger/enter_the_lone_ranger_512kb.mp4",
          "format": "mp4",
          "fileSizeBytes": 291671485,
          "durationSeconds": 4129,
          "stillUrl": "https://archive.org/services/img/enter_the_lone_ranger"
        }
      ]
    },
    {
      "externalRef": "ia-series:MahabaratEpisodeInHindiByB.R.ChopraPart1",
      "sourceSite": "Internet Archive TV",
      "title": "Mahabarat Episode in Hindi by B.R.Chopra (Part 1)",
      "overview": "Mahabarat Episode in Hindi by B.R.Chopra (Part 1)",
      "firstAirYear": null,
      "language": "hin",
      "posterUrl": "https://archive.org/services/img/MahabaratEpisodeInHindiByB.R.ChopraPart1",
      "backdropUrl": "https://archive.org/services/img/MahabaratEpisodeInHindiByB.R.ChopraPart1",
      "rating": 7.7,
      "genres": [
        "Drama"
      ],
      "episodes": [
        {
          "episodeNumber": 1,
          "title": "Mahabharat   Episode 01",
          "overview": "Mahabarat Episode in Hindi by B.R.Chopra (Part 1)",
          "runtimeMinutes": 43,
          "streamUrl": "https://dn720004.ca.archive.org/0/items/MahabaratEpisodeInHindiByB.R.ChopraPart1/Mahabharat%20-%20Episode%2001.mp4",
          "format": "mp4",
          "fileSizeBytes": 134965344,
          "durationSeconds": 2604,
          "stillUrl": "https://archive.org/services/img/MahabaratEpisodeInHindiByB.R.ChopraPart1"
        },
        {
          "episodeNumber": 2,
          "title": "Mahabharat   Episode 02",
          "overview": "Mahabarat Episode in Hindi by B.R.Chopra (Part 1)",
          "runtimeMinutes": 46,
          "streamUrl": "https://archive.org/download/MahabaratEpisodeInHindiByB.R.ChopraPart1/Mahabharat%20-%20Episode%2002.mp4",
          "format": "mp4",
          "fileSizeBytes": 225856462,
          "durationSeconds": 2746,
          "stillUrl": "https://archive.org/services/img/MahabaratEpisodeInHindiByB.R.ChopraPart1"
        },
        {
          "episodeNumber": 3,
          "title": "Mahabharat   Episode 03",
          "overview": "Mahabarat Episode in Hindi by B.R.Chopra (Part 1)",
          "runtimeMinutes": 44,
          "streamUrl": "https://archive.org/download/MahabaratEpisodeInHindiByB.R.ChopraPart1/Mahabharat%20-%20Episode%2003.mp4",
          "format": "mp4",
          "fileSizeBytes": 158613953,
          "durationSeconds": 2615,
          "stillUrl": "https://archive.org/services/img/MahabaratEpisodeInHindiByB.R.ChopraPart1"
        },
        {
          "episodeNumber": 4,
          "title": "Mahabharat   Episode 04",
          "overview": "Mahabarat Episode in Hindi by B.R.Chopra (Part 1)",
          "runtimeMinutes": 44,
          "streamUrl": "https://archive.org/download/MahabaratEpisodeInHindiByB.R.ChopraPart1/Mahabharat%20-%20Episode%2004.mp4",
          "format": "mp4",
          "fileSizeBytes": 139382026,
          "durationSeconds": 2650,
          "stillUrl": "https://archive.org/services/img/MahabaratEpisodeInHindiByB.R.ChopraPart1"
        },
        {
          "episodeNumber": 5,
          "title": "Mahabharat   Episode 05",
          "overview": "Mahabarat Episode in Hindi by B.R.Chopra (Part 1)",
          "runtimeMinutes": 42,
          "streamUrl": "https://archive.org/download/MahabaratEpisodeInHindiByB.R.ChopraPart1/Mahabharat%20-%20Episode%2005.mp4",
          "format": "mp4",
          "fileSizeBytes": 145064947,
          "durationSeconds": 2531,
          "stillUrl": "https://archive.org/services/img/MahabaratEpisodeInHindiByB.R.ChopraPart1"
        },
        {
          "episodeNumber": 6,
          "title": "Mahabharat   Episode 06",
          "overview": "Mahabarat Episode in Hindi by B.R.Chopra (Part 1)",
          "runtimeMinutes": 43,
          "streamUrl": "https://archive.org/download/MahabaratEpisodeInHindiByB.R.ChopraPart1/Mahabharat%20-%20Episode%2006.mp4",
          "format": "mp4",
          "fileSizeBytes": 132533184,
          "durationSeconds": 2595,
          "stillUrl": "https://archive.org/services/img/MahabaratEpisodeInHindiByB.R.ChopraPart1"
        },
        {
          "episodeNumber": 7,
          "title": "Mahabharat   Episode 07",
          "overview": "Mahabarat Episode in Hindi by B.R.Chopra (Part 1)",
          "runtimeMinutes": 43,
          "streamUrl": "https://archive.org/download/MahabaratEpisodeInHindiByB.R.ChopraPart1/Mahabharat%20-%20Episode%2007.mp4",
          "format": "mp4",
          "fileSizeBytes": 146137996,
          "durationSeconds": 2583,
          "stillUrl": "https://archive.org/services/img/MahabaratEpisodeInHindiByB.R.ChopraPart1"
        },
        {
          "episodeNumber": 8,
          "title": "Mahabharat   Episode 08",
          "overview": "Mahabarat Episode in Hindi by B.R.Chopra (Part 1)",
          "runtimeMinutes": 46,
          "streamUrl": "https://archive.org/download/MahabaratEpisodeInHindiByB.R.ChopraPart1/Mahabharat%20-%20Episode%2008.mp4",
          "format": "mp4",
          "fileSizeBytes": 230132270,
          "durationSeconds": 2773,
          "stillUrl": "https://archive.org/services/img/MahabaratEpisodeInHindiByB.R.ChopraPart1"
        },
        {
          "episodeNumber": 9,
          "title": "Mahabharat   Episode 09",
          "overview": "Mahabarat Episode in Hindi by B.R.Chopra (Part 1)",
          "runtimeMinutes": 41,
          "streamUrl": "https://archive.org/download/MahabaratEpisodeInHindiByB.R.ChopraPart1/Mahabharat%20-%20Episode%2009.mp4",
          "format": "mp4",
          "fileSizeBytes": 135967408,
          "durationSeconds": 2444,
          "stillUrl": "https://archive.org/services/img/MahabaratEpisodeInHindiByB.R.ChopraPart1"
        },
        {
          "episodeNumber": 10,
          "title": "Mahabharat   Episode 10",
          "overview": "Mahabarat Episode in Hindi by B.R.Chopra (Part 1)",
          "runtimeMinutes": 47,
          "streamUrl": "https://archive.org/download/MahabaratEpisodeInHindiByB.R.ChopraPart1/Mahabharat%20-%20Episode%2010.mp4",
          "format": "mp4",
          "fileSizeBytes": 237297714,
          "durationSeconds": 2798,
          "stillUrl": "https://archive.org/services/img/MahabaratEpisodeInHindiByB.R.ChopraPart1"
        },
        {
          "episodeNumber": 11,
          "title": "Mahabharat   Episode 11",
          "overview": "Mahabarat Episode in Hindi by B.R.Chopra (Part 1)",
          "runtimeMinutes": 45,
          "streamUrl": "https://archive.org/download/MahabaratEpisodeInHindiByB.R.ChopraPart1/Mahabharat%20-%20Episode%2011.mp4",
          "format": "mp4",
          "fileSizeBytes": 224268004,
          "durationSeconds": 2674,
          "stillUrl": "https://archive.org/services/img/MahabaratEpisodeInHindiByB.R.ChopraPart1"
        },
        {
          "episodeNumber": 12,
          "title": "Mahabharat   Episode 12",
          "overview": "Mahabarat Episode in Hindi by B.R.Chopra (Part 1)",
          "runtimeMinutes": 46,
          "streamUrl": "https://archive.org/download/MahabaratEpisodeInHindiByB.R.ChopraPart1/Mahabharat%20-%20Episode%2012.mp4",
          "format": "mp4",
          "fileSizeBytes": 228363527,
          "durationSeconds": 2744,
          "stillUrl": "https://archive.org/services/img/MahabaratEpisodeInHindiByB.R.ChopraPart1"
        },
        {
          "episodeNumber": 13,
          "title": "Mahabharat   Episode 13",
          "overview": "Mahabarat Episode in Hindi by B.R.Chopra (Part 1)",
          "runtimeMinutes": 46,
          "streamUrl": "https://archive.org/download/MahabaratEpisodeInHindiByB.R.ChopraPart1/Mahabharat%20-%20Episode%2013.mp4",
          "format": "mp4",
          "fileSizeBytes": 234389060,
          "durationSeconds": 2765,
          "stillUrl": "https://archive.org/services/img/MahabaratEpisodeInHindiByB.R.ChopraPart1"
        },
        {
          "episodeNumber": 14,
          "title": "Mahabharat   Episode 14",
          "overview": "Mahabarat Episode in Hindi by B.R.Chopra (Part 1)",
          "runtimeMinutes": 48,
          "streamUrl": "https://archive.org/download/MahabaratEpisodeInHindiByB.R.ChopraPart1/Mahabharat%20-%20Episode%2014.mp4",
          "format": "mp4",
          "fileSizeBytes": 234760949,
          "durationSeconds": 2855,
          "stillUrl": "https://archive.org/services/img/MahabaratEpisodeInHindiByB.R.ChopraPart1"
        },
        {
          "episodeNumber": 15,
          "title": "Mahabharat   Episode 15",
          "overview": "Mahabarat Episode in Hindi by B.R.Chopra (Part 1)",
          "runtimeMinutes": 47,
          "streamUrl": "https://archive.org/download/MahabaratEpisodeInHindiByB.R.ChopraPart1/Mahabharat%20-%20Episode%2015.mp4",
          "format": "mp4",
          "fileSizeBytes": 234639452,
          "durationSeconds": 2806,
          "stillUrl": "https://archive.org/services/img/MahabaratEpisodeInHindiByB.R.ChopraPart1"
        },
        {
          "episodeNumber": 16,
          "title": "Mahabharat   Episode 16",
          "overview": "Mahabarat Episode in Hindi by B.R.Chopra (Part 1)",
          "runtimeMinutes": 46,
          "streamUrl": "https://archive.org/download/MahabaratEpisodeInHindiByB.R.ChopraPart1/Mahabharat%20-%20Episode%2016.mp4",
          "format": "mp4",
          "fileSizeBytes": 229258323,
          "durationSeconds": 2746,
          "stillUrl": "https://archive.org/services/img/MahabaratEpisodeInHindiByB.R.ChopraPart1"
        }
      ]
    },
    {
      "externalRef": "ia-series:malcolm-in-the-middle-complete-series-2000-2006",
      "sourceSite": "Internet Archive TV",
      "title": "Malcolm in the Middle (The Complete Series) [2000 - 2006]",
      "overview": "Malcolm in the Middle is an American television sitcom created by Linwood Boomer for the Fox Broadcasting Company. The series premiered on January 9, 2000, and ended on May 14, 2006, after seven seasons consisting of 151 episodes. The single-camera series is a comedy that follows a dysfunctional middle-class family and stars Frankie Muniz in the lead role as Malcolm, a child prodigy. The ensemble cast includes Bryan Cranston and Jane Kaczmarek as Malcolm's parents, Hal and Lois. Christopher Kennedy Masterson, Justin Berfield, and Erik Per Sullivan appear as Malcolm's brothers, Francis, Reese, ",
      "firstAirYear": 2e3,
      "language": "eng",
      "posterUrl": "https://archive.org/services/img/malcolm-in-the-middle-complete-series-2000-2006",
      "backdropUrl": "https://archive.org/services/img/malcolm-in-the-middle-complete-series-2000-2006",
      "rating": 7.7,
      "genres": [
        "Comedy"
      ],
      "episodes": [
        {
          "episodeNumber": 1,
          "title": "S01E01   Pilot",
          "overview": "Malcolm in the Middle is an American television sitcom created by Linwood Boomer for the Fox Broadcasting Company. The series premiered on January 9, 2000, and ended on May 14, 2006, after seven seasons consisting of 151 episodes. The single-camera series is a comedy that follows a dysfunctional middle-class family and stars Frankie Muniz in the lead role as Malcolm, a child prodigy. The ensemble cast includes Bryan Cranston and Jane Kaczmarek as Malcolm's parents, Hal and Lois. Christopher Kennedy Masterson, Justin Berfield, and Erik Per Sullivan appear as Malcolm's brothers, Francis, Reese, ",
          "runtimeMinutes": 23,
          "streamUrl": "https://dn760007.eu.archive.org/0/items/malcolm-in-the-middle-complete-series-2000-2006/Malcolm%20in%20the%20Middle%20(The%20Complete%20Series)%20%5B2000%20-%202006%5D/Season%201/S01E01%20-%20Pilot.mp4",
          "format": "mp4",
          "fileSizeBytes": 828449390,
          "durationSeconds": 1355,
          "stillUrl": "https://archive.org/services/img/malcolm-in-the-middle-complete-series-2000-2006"
        },
        {
          "episodeNumber": 2,
          "title": "S01E02   Red Dress",
          "overview": "Malcolm in the Middle is an American television sitcom created by Linwood Boomer for the Fox Broadcasting Company. The series premiered on January 9, 2000, and ended on May 14, 2006, after seven seasons consisting of 151 episodes. The single-camera series is a comedy that follows a dysfunctional middle-class family and stars Frankie Muniz in the lead role as Malcolm, a child prodigy. The ensemble cast includes Bryan Cranston and Jane Kaczmarek as Malcolm's parents, Hal and Lois. Christopher Kennedy Masterson, Justin Berfield, and Erik Per Sullivan appear as Malcolm's brothers, Francis, Reese, ",
          "runtimeMinutes": 22,
          "streamUrl": "https://archive.org/download/malcolm-in-the-middle-complete-series-2000-2006/Malcolm%20in%20the%20Middle%20(The%20Complete%20Series)%20%5B2000%20-%202006%5D/Season%201/S01E02%20-%20Red%20Dress.mp4",
          "format": "mp4",
          "fileSizeBytes": 802492843,
          "durationSeconds": 1336,
          "stillUrl": "https://archive.org/services/img/malcolm-in-the-middle-complete-series-2000-2006"
        },
        {
          "episodeNumber": 3,
          "title": "S01E03   Home Alone 4",
          "overview": "Malcolm in the Middle is an American television sitcom created by Linwood Boomer for the Fox Broadcasting Company. The series premiered on January 9, 2000, and ended on May 14, 2006, after seven seasons consisting of 151 episodes. The single-camera series is a comedy that follows a dysfunctional middle-class family and stars Frankie Muniz in the lead role as Malcolm, a child prodigy. The ensemble cast includes Bryan Cranston and Jane Kaczmarek as Malcolm's parents, Hal and Lois. Christopher Kennedy Masterson, Justin Berfield, and Erik Per Sullivan appear as Malcolm's brothers, Francis, Reese, ",
          "runtimeMinutes": 22,
          "streamUrl": "https://archive.org/download/malcolm-in-the-middle-complete-series-2000-2006/Malcolm%20in%20the%20Middle%20(The%20Complete%20Series)%20%5B2000%20-%202006%5D/Season%201/S01E03%20-%20Home%20Alone%204.mp4",
          "format": "mp4",
          "fileSizeBytes": 790277021,
          "durationSeconds": 1328,
          "stillUrl": "https://archive.org/services/img/malcolm-in-the-middle-complete-series-2000-2006"
        },
        {
          "episodeNumber": 4,
          "title": "S01E04   Shame",
          "overview": "Malcolm in the Middle is an American television sitcom created by Linwood Boomer for the Fox Broadcasting Company. The series premiered on January 9, 2000, and ended on May 14, 2006, after seven seasons consisting of 151 episodes. The single-camera series is a comedy that follows a dysfunctional middle-class family and stars Frankie Muniz in the lead role as Malcolm, a child prodigy. The ensemble cast includes Bryan Cranston and Jane Kaczmarek as Malcolm's parents, Hal and Lois. Christopher Kennedy Masterson, Justin Berfield, and Erik Per Sullivan appear as Malcolm's brothers, Francis, Reese, ",
          "runtimeMinutes": 23,
          "streamUrl": "https://archive.org/download/malcolm-in-the-middle-complete-series-2000-2006/Malcolm%20in%20the%20Middle%20(The%20Complete%20Series)%20%5B2000%20-%202006%5D/Season%201/S01E04%20-%20Shame.mp4",
          "format": "mp4",
          "fileSizeBytes": 793055905,
          "durationSeconds": 1361,
          "stillUrl": "https://archive.org/services/img/malcolm-in-the-middle-complete-series-2000-2006"
        },
        {
          "episodeNumber": 5,
          "title": "S01E05   Malcolm Babysits",
          "overview": "Malcolm in the Middle is an American television sitcom created by Linwood Boomer for the Fox Broadcasting Company. The series premiered on January 9, 2000, and ended on May 14, 2006, after seven seasons consisting of 151 episodes. The single-camera series is a comedy that follows a dysfunctional middle-class family and stars Frankie Muniz in the lead role as Malcolm, a child prodigy. The ensemble cast includes Bryan Cranston and Jane Kaczmarek as Malcolm's parents, Hal and Lois. Christopher Kennedy Masterson, Justin Berfield, and Erik Per Sullivan appear as Malcolm's brothers, Francis, Reese, ",
          "runtimeMinutes": 23,
          "streamUrl": "https://archive.org/download/malcolm-in-the-middle-complete-series-2000-2006/Malcolm%20in%20the%20Middle%20(The%20Complete%20Series)%20%5B2000%20-%202006%5D/Season%201/S01E05%20-%20Malcolm%20Babysits.mp4",
          "format": "mp4",
          "fileSizeBytes": 802937657,
          "durationSeconds": 1358,
          "stillUrl": "https://archive.org/services/img/malcolm-in-the-middle-complete-series-2000-2006"
        },
        {
          "episodeNumber": 6,
          "title": "S01E06   Sleepover",
          "overview": "Malcolm in the Middle is an American television sitcom created by Linwood Boomer for the Fox Broadcasting Company. The series premiered on January 9, 2000, and ended on May 14, 2006, after seven seasons consisting of 151 episodes. The single-camera series is a comedy that follows a dysfunctional middle-class family and stars Frankie Muniz in the lead role as Malcolm, a child prodigy. The ensemble cast includes Bryan Cranston and Jane Kaczmarek as Malcolm's parents, Hal and Lois. Christopher Kennedy Masterson, Justin Berfield, and Erik Per Sullivan appear as Malcolm's brothers, Francis, Reese, ",
          "runtimeMinutes": 23,
          "streamUrl": "https://archive.org/download/malcolm-in-the-middle-complete-series-2000-2006/Malcolm%20in%20the%20Middle%20(The%20Complete%20Series)%20%5B2000%20-%202006%5D/Season%201/S01E06%20-%20Sleepover.mp4",
          "format": "mp4",
          "fileSizeBytes": 773568227,
          "durationSeconds": 1358,
          "stillUrl": "https://archive.org/services/img/malcolm-in-the-middle-complete-series-2000-2006"
        },
        {
          "episodeNumber": 7,
          "title": "S01E07   Francis Escapes",
          "overview": "Malcolm in the Middle is an American television sitcom created by Linwood Boomer for the Fox Broadcasting Company. The series premiered on January 9, 2000, and ended on May 14, 2006, after seven seasons consisting of 151 episodes. The single-camera series is a comedy that follows a dysfunctional middle-class family and stars Frankie Muniz in the lead role as Malcolm, a child prodigy. The ensemble cast includes Bryan Cranston and Jane Kaczmarek as Malcolm's parents, Hal and Lois. Christopher Kennedy Masterson, Justin Berfield, and Erik Per Sullivan appear as Malcolm's brothers, Francis, Reese, ",
          "runtimeMinutes": 23,
          "streamUrl": "https://archive.org/download/malcolm-in-the-middle-complete-series-2000-2006/Malcolm%20in%20the%20Middle%20(The%20Complete%20Series)%20%5B2000%20-%202006%5D/Season%201/S01E07%20-%20Francis%20Escapes.mp4",
          "format": "mp4",
          "fileSizeBytes": 820073058,
          "durationSeconds": 1359,
          "stillUrl": "https://archive.org/services/img/malcolm-in-the-middle-complete-series-2000-2006"
        },
        {
          "episodeNumber": 8,
          "title": "S01E08   Krelboyne Picnic",
          "overview": "Malcolm in the Middle is an American television sitcom created by Linwood Boomer for the Fox Broadcasting Company. The series premiered on January 9, 2000, and ended on May 14, 2006, after seven seasons consisting of 151 episodes. The single-camera series is a comedy that follows a dysfunctional middle-class family and stars Frankie Muniz in the lead role as Malcolm, a child prodigy. The ensemble cast includes Bryan Cranston and Jane Kaczmarek as Malcolm's parents, Hal and Lois. Christopher Kennedy Masterson, Justin Berfield, and Erik Per Sullivan appear as Malcolm's brothers, Francis, Reese, ",
          "runtimeMinutes": 23,
          "streamUrl": "https://archive.org/download/malcolm-in-the-middle-complete-series-2000-2006/Malcolm%20in%20the%20Middle%20(The%20Complete%20Series)%20%5B2000%20-%202006%5D/Season%201/S01E08%20-%20Krelboyne%20Picnic.mp4",
          "format": "mp4",
          "fileSizeBytes": 804303871,
          "durationSeconds": 1361,
          "stillUrl": "https://archive.org/services/img/malcolm-in-the-middle-complete-series-2000-2006"
        },
        {
          "episodeNumber": 9,
          "title": "S01E09   Lois vs. Evil",
          "overview": "Malcolm in the Middle is an American television sitcom created by Linwood Boomer for the Fox Broadcasting Company. The series premiered on January 9, 2000, and ended on May 14, 2006, after seven seasons consisting of 151 episodes. The single-camera series is a comedy that follows a dysfunctional middle-class family and stars Frankie Muniz in the lead role as Malcolm, a child prodigy. The ensemble cast includes Bryan Cranston and Jane Kaczmarek as Malcolm's parents, Hal and Lois. Christopher Kennedy Masterson, Justin Berfield, and Erik Per Sullivan appear as Malcolm's brothers, Francis, Reese, ",
          "runtimeMinutes": 23,
          "streamUrl": "https://archive.org/download/malcolm-in-the-middle-complete-series-2000-2006/Malcolm%20in%20the%20Middle%20(The%20Complete%20Series)%20%5B2000%20-%202006%5D/Season%201/S01E09%20-%20Lois%20vs.%20Evil.mp4",
          "format": "mp4",
          "fileSizeBytes": 816537612,
          "durationSeconds": 1360,
          "stillUrl": "https://archive.org/services/img/malcolm-in-the-middle-complete-series-2000-2006"
        },
        {
          "episodeNumber": 10,
          "title": "S01E10   Stock Car Races",
          "overview": "Malcolm in the Middle is an American television sitcom created by Linwood Boomer for the Fox Broadcasting Company. The series premiered on January 9, 2000, and ended on May 14, 2006, after seven seasons consisting of 151 episodes. The single-camera series is a comedy that follows a dysfunctional middle-class family and stars Frankie Muniz in the lead role as Malcolm, a child prodigy. The ensemble cast includes Bryan Cranston and Jane Kaczmarek as Malcolm's parents, Hal and Lois. Christopher Kennedy Masterson, Justin Berfield, and Erik Per Sullivan appear as Malcolm's brothers, Francis, Reese, ",
          "runtimeMinutes": 23,
          "streamUrl": "https://archive.org/download/malcolm-in-the-middle-complete-series-2000-2006/Malcolm%20in%20the%20Middle%20(The%20Complete%20Series)%20%5B2000%20-%202006%5D/Season%201/S01E10%20-%20Stock%20Car%20Races.mp4",
          "format": "mp4",
          "fileSizeBytes": 827398718,
          "durationSeconds": 1361,
          "stillUrl": "https://archive.org/services/img/malcolm-in-the-middle-complete-series-2000-2006"
        },
        {
          "episodeNumber": 11,
          "title": "S01E11   Funeral",
          "overview": "Malcolm in the Middle is an American television sitcom created by Linwood Boomer for the Fox Broadcasting Company. The series premiered on January 9, 2000, and ended on May 14, 2006, after seven seasons consisting of 151 episodes. The single-camera series is a comedy that follows a dysfunctional middle-class family and stars Frankie Muniz in the lead role as Malcolm, a child prodigy. The ensemble cast includes Bryan Cranston and Jane Kaczmarek as Malcolm's parents, Hal and Lois. Christopher Kennedy Masterson, Justin Berfield, and Erik Per Sullivan appear as Malcolm's brothers, Francis, Reese, ",
          "runtimeMinutes": 23,
          "streamUrl": "https://archive.org/download/malcolm-in-the-middle-complete-series-2000-2006/Malcolm%20in%20the%20Middle%20(The%20Complete%20Series)%20%5B2000%20-%202006%5D/Season%201/S01E11%20-%20Funeral.mp4",
          "format": "mp4",
          "fileSizeBytes": 797237415,
          "durationSeconds": 1358,
          "stillUrl": "https://archive.org/services/img/malcolm-in-the-middle-complete-series-2000-2006"
        },
        {
          "episodeNumber": 12,
          "title": "S01E12   Cheerleader",
          "overview": "Malcolm in the Middle is an American television sitcom created by Linwood Boomer for the Fox Broadcasting Company. The series premiered on January 9, 2000, and ended on May 14, 2006, after seven seasons consisting of 151 episodes. The single-camera series is a comedy that follows a dysfunctional middle-class family and stars Frankie Muniz in the lead role as Malcolm, a child prodigy. The ensemble cast includes Bryan Cranston and Jane Kaczmarek as Malcolm's parents, Hal and Lois. Christopher Kennedy Masterson, Justin Berfield, and Erik Per Sullivan appear as Malcolm's brothers, Francis, Reese, ",
          "runtimeMinutes": 23,
          "streamUrl": "https://archive.org/download/malcolm-in-the-middle-complete-series-2000-2006/Malcolm%20in%20the%20Middle%20(The%20Complete%20Series)%20%5B2000%20-%202006%5D/Season%201/S01E12%20-%20Cheerleader.mp4",
          "format": "mp4",
          "fileSizeBytes": 811496563,
          "durationSeconds": 1358,
          "stillUrl": "https://archive.org/services/img/malcolm-in-the-middle-complete-series-2000-2006"
        },
        {
          "episodeNumber": 13,
          "title": "S01E13   Rollerskates",
          "overview": "Malcolm in the Middle is an American television sitcom created by Linwood Boomer for the Fox Broadcasting Company. The series premiered on January 9, 2000, and ended on May 14, 2006, after seven seasons consisting of 151 episodes. The single-camera series is a comedy that follows a dysfunctional middle-class family and stars Frankie Muniz in the lead role as Malcolm, a child prodigy. The ensemble cast includes Bryan Cranston and Jane Kaczmarek as Malcolm's parents, Hal and Lois. Christopher Kennedy Masterson, Justin Berfield, and Erik Per Sullivan appear as Malcolm's brothers, Francis, Reese, ",
          "runtimeMinutes": 23,
          "streamUrl": "https://archive.org/download/malcolm-in-the-middle-complete-series-2000-2006/Malcolm%20in%20the%20Middle%20(The%20Complete%20Series)%20%5B2000%20-%202006%5D/Season%201/S01E13%20-%20Rollerskates.mp4",
          "format": "mp4",
          "fileSizeBytes": 798509481,
          "durationSeconds": 1352,
          "stillUrl": "https://archive.org/services/img/malcolm-in-the-middle-complete-series-2000-2006"
        },
        {
          "episodeNumber": 14,
          "title": "S01E14   The Bots and the Bees",
          "overview": "Malcolm in the Middle is an American television sitcom created by Linwood Boomer for the Fox Broadcasting Company. The series premiered on January 9, 2000, and ended on May 14, 2006, after seven seasons consisting of 151 episodes. The single-camera series is a comedy that follows a dysfunctional middle-class family and stars Frankie Muniz in the lead role as Malcolm, a child prodigy. The ensemble cast includes Bryan Cranston and Jane Kaczmarek as Malcolm's parents, Hal and Lois. Christopher Kennedy Masterson, Justin Berfield, and Erik Per Sullivan appear as Malcolm's brothers, Francis, Reese, ",
          "runtimeMinutes": 23,
          "streamUrl": "https://archive.org/download/malcolm-in-the-middle-complete-series-2000-2006/Malcolm%20in%20the%20Middle%20(The%20Complete%20Series)%20%5B2000%20-%202006%5D/Season%201/S01E14%20-%20The%20Bots%20and%20the%20Bees.mp4",
          "format": "mp4",
          "fileSizeBytes": 806315155,
          "durationSeconds": 1358,
          "stillUrl": "https://archive.org/services/img/malcolm-in-the-middle-complete-series-2000-2006"
        },
        {
          "episodeNumber": 15,
          "title": "S01E15   Smunday",
          "overview": "Malcolm in the Middle is an American television sitcom created by Linwood Boomer for the Fox Broadcasting Company. The series premiered on January 9, 2000, and ended on May 14, 2006, after seven seasons consisting of 151 episodes. The single-camera series is a comedy that follows a dysfunctional middle-class family and stars Frankie Muniz in the lead role as Malcolm, a child prodigy. The ensemble cast includes Bryan Cranston and Jane Kaczmarek as Malcolm's parents, Hal and Lois. Christopher Kennedy Masterson, Justin Berfield, and Erik Per Sullivan appear as Malcolm's brothers, Francis, Reese, ",
          "runtimeMinutes": 23,
          "streamUrl": "https://archive.org/download/malcolm-in-the-middle-complete-series-2000-2006/Malcolm%20in%20the%20Middle%20(The%20Complete%20Series)%20%5B2000%20-%202006%5D/Season%201/S01E15%20-%20Smunday.mp4",
          "format": "mp4",
          "fileSizeBytes": 805281841,
          "durationSeconds": 1356,
          "stillUrl": "https://archive.org/services/img/malcolm-in-the-middle-complete-series-2000-2006"
        },
        {
          "episodeNumber": 16,
          "title": "S01E16   Water Park",
          "overview": "Malcolm in the Middle is an American television sitcom created by Linwood Boomer for the Fox Broadcasting Company. The series premiered on January 9, 2000, and ended on May 14, 2006, after seven seasons consisting of 151 episodes. The single-camera series is a comedy that follows a dysfunctional middle-class family and stars Frankie Muniz in the lead role as Malcolm, a child prodigy. The ensemble cast includes Bryan Cranston and Jane Kaczmarek as Malcolm's parents, Hal and Lois. Christopher Kennedy Masterson, Justin Berfield, and Erik Per Sullivan appear as Malcolm's brothers, Francis, Reese, ",
          "runtimeMinutes": 23,
          "streamUrl": "https://archive.org/download/malcolm-in-the-middle-complete-series-2000-2006/Malcolm%20in%20the%20Middle%20(The%20Complete%20Series)%20%5B2000%20-%202006%5D/Season%201/S01E16%20-%20Water%20Park.mp4",
          "format": "mp4",
          "fileSizeBytes": 808977181,
          "durationSeconds": 1355,
          "stillUrl": "https://archive.org/services/img/malcolm-in-the-middle-complete-series-2000-2006"
        }
      ]
    },
    {
      "externalRef": "ia-series:FLIP_FROG-FIDDLESTICKS",
      "sourceSite": "Internet Archive TV",
      "title": "Flip The Frog - Fiddlesticks",
      "overview": `The following concise, informative description was taken from http://en.wikipedia.org: Flip the Frog was Metro-Goldwyn-Mayer's first sound cartoon. It is about a happy-go-lucky, needy frog, named Flip the Frog. This cartoon was created by Ub Iwerks in 1930. He had drawn a frog and his girlfriend in "Night'", one of the last Silly Symphonies short films he drew while working for Walt Disney. After leaving Disney, Ub Iwerks began the Flip cartoon series with the help of Pat Powers. The first cartoon that Ub Iwerks made for the series was called Fiddlesticks (released on August 16, 1930), and it `,
      "firstAirYear": 1930,
      "language": "en",
      "posterUrl": "https://archive.org/services/img/FLIP_FROG-FIDDLESTICKS",
      "backdropUrl": "https://archive.org/services/img/FLIP_FROG-FIDDLESTICKS",
      "rating": 7.7,
      "genres": [
        "Thriller",
        "Animation"
      ],
      "episodes": [
        {
          "episodeNumber": 1,
          "title": "FLIP FROG FIDDLESTICKS 256k",
          "overview": `The following concise, informative description was taken from http://en.wikipedia.org: Flip the Frog was Metro-Goldwyn-Mayer's first sound cartoon. It is about a happy-go-lucky, needy frog, named Flip the Frog. This cartoon was created by Ub Iwerks in 1930. He had drawn a frog and his girlfriend in "Night'", one of the last Silly Symphonies short films he drew while working for Walt Disney. After leaving Disney, Ub Iwerks began the Flip cartoon series with the help of Pat Powers. The first cartoon that Ub Iwerks made for the series was called Fiddlesticks (released on August 16, 1930), and it `,
          "runtimeMinutes": 6,
          "streamUrl": "https://dn710907.ca.archive.org/0/items/FLIP_FROG-FIDDLESTICKS/FLIP_FROG-FIDDLESTICKS_256k.mp4",
          "format": "mp4",
          "fileSizeBytes": 15332015,
          "durationSeconds": 372,
          "stillUrl": "https://archive.org/services/img/FLIP_FROG-FIDDLESTICKS"
        },
        {
          "episodeNumber": 2,
          "title": "FLIP FROG FIDDLESTICKS 256k 512kb",
          "overview": `The following concise, informative description was taken from http://en.wikipedia.org: Flip the Frog was Metro-Goldwyn-Mayer's first sound cartoon. It is about a happy-go-lucky, needy frog, named Flip the Frog. This cartoon was created by Ub Iwerks in 1930. He had drawn a frog and his girlfriend in "Night'", one of the last Silly Symphonies short films he drew while working for Walt Disney. After leaving Disney, Ub Iwerks began the Flip cartoon series with the help of Pat Powers. The first cartoon that Ub Iwerks made for the series was called Fiddlesticks (released on August 16, 1930), and it `,
          "runtimeMinutes": 6,
          "streamUrl": "https://archive.org/download/FLIP_FROG-FIDDLESTICKS/FLIP_FROG-FIDDLESTICKS_256k_512kb.mp4",
          "format": "mp4",
          "fileSizeBytes": 26329996,
          "durationSeconds": 372,
          "stillUrl": "https://archive.org/services/img/FLIP_FROG-FIDDLESTICKS"
        },
        {
          "episodeNumber": 3,
          "title": "FLIP FROG FIDDLESTICKS 64k",
          "overview": `The following concise, informative description was taken from http://en.wikipedia.org: Flip the Frog was Metro-Goldwyn-Mayer's first sound cartoon. It is about a happy-go-lucky, needy frog, named Flip the Frog. This cartoon was created by Ub Iwerks in 1930. He had drawn a frog and his girlfriend in "Night'", one of the last Silly Symphonies short films he drew while working for Walt Disney. After leaving Disney, Ub Iwerks began the Flip cartoon series with the help of Pat Powers. The first cartoon that Ub Iwerks made for the series was called Fiddlesticks (released on August 16, 1930), and it `,
          "runtimeMinutes": 6,
          "streamUrl": "https://archive.org/download/FLIP_FROG-FIDDLESTICKS/FLIP_FROG-FIDDLESTICKS_64k.mp4",
          "format": "mp4",
          "fileSizeBytes": 2372963,
          "durationSeconds": 373,
          "stillUrl": "https://archive.org/services/img/FLIP_FROG-FIDDLESTICKS"
        },
        {
          "episodeNumber": 4,
          "title": "FLIP FROG FIDDLESTICKS 64k 512kb",
          "overview": `The following concise, informative description was taken from http://en.wikipedia.org: Flip the Frog was Metro-Goldwyn-Mayer's first sound cartoon. It is about a happy-go-lucky, needy frog, named Flip the Frog. This cartoon was created by Ub Iwerks in 1930. He had drawn a frog and his girlfriend in "Night'", one of the last Silly Symphonies short films he drew while working for Walt Disney. After leaving Disney, Ub Iwerks began the Flip cartoon series with the help of Pat Powers. The first cartoon that Ub Iwerks made for the series was called Fiddlesticks (released on August 16, 1930), and it `,
          "runtimeMinutes": 6,
          "streamUrl": "https://archive.org/download/FLIP_FROG-FIDDLESTICKS/FLIP_FROG-FIDDLESTICKS_64k_512kb.mp4",
          "format": "mp4",
          "fileSizeBytes": 26232394,
          "durationSeconds": 373,
          "stillUrl": "https://archive.org/services/img/FLIP_FROG-FIDDLESTICKS"
        },
        {
          "episodeNumber": 5,
          "title": "FLIP FROG FIDDLESTICKS DVD 512kb",
          "overview": `The following concise, informative description was taken from http://en.wikipedia.org: Flip the Frog was Metro-Goldwyn-Mayer's first sound cartoon. It is about a happy-go-lucky, needy frog, named Flip the Frog. This cartoon was created by Ub Iwerks in 1930. He had drawn a frog and his girlfriend in "Night'", one of the last Silly Symphonies short films he drew while working for Walt Disney. After leaving Disney, Ub Iwerks began the Flip cartoon series with the help of Pat Powers. The first cartoon that Ub Iwerks made for the series was called Fiddlesticks (released on August 16, 1930), and it `,
          "runtimeMinutes": 6,
          "streamUrl": "https://archive.org/download/FLIP_FROG-FIDDLESTICKS/FLIP_FROG-FIDDLESTICKS_DVD_512kb.mp4",
          "format": "mp4",
          "fileSizeBytes": 27074202,
          "durationSeconds": 372,
          "stillUrl": "https://archive.org/services/img/FLIP_FROG-FIDDLESTICKS"
        },
        {
          "episodeNumber": 6,
          "title": "FLIP FROG FIDDLESTICKS VCD 512kb",
          "overview": `The following concise, informative description was taken from http://en.wikipedia.org: Flip the Frog was Metro-Goldwyn-Mayer's first sound cartoon. It is about a happy-go-lucky, needy frog, named Flip the Frog. This cartoon was created by Ub Iwerks in 1930. He had drawn a frog and his girlfriend in "Night'", one of the last Silly Symphonies short films he drew while working for Walt Disney. After leaving Disney, Ub Iwerks began the Flip cartoon series with the help of Pat Powers. The first cartoon that Ub Iwerks made for the series was called Fiddlesticks (released on August 16, 1930), and it `,
          "runtimeMinutes": 6,
          "streamUrl": "https://archive.org/download/FLIP_FROG-FIDDLESTICKS/FLIP_FROG-FIDDLESTICKS_VCD_512kb.mp4",
          "format": "mp4",
          "fileSizeBytes": 27042995,
          "durationSeconds": 372,
          "stillUrl": "https://archive.org/services/img/FLIP_FROG-FIDDLESTICKS"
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
    const username = "s.adhikari";
    const email = "s.adhikari8107@gmail.com";
    const password = "admin";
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
import fs2 from "node:fs";
import path4 from "node:path";
import express from "express";
import helmet from "helmet";
import { z } from "zod";

// packages/database/src/supabase-adapter.ts
function isSupabaseConfigured() {
  return false;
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

// services/metadata/src/agent-reach.ts
import { execFile as execFile2 } from "node:child_process";
import path3 from "node:path";
import { promisify as promisify2 } from "node:util";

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

// services/metadata/src/agent-reach.ts
var execFileAsync2 = promisify2(execFile2);
var EXA_MCP_ENDPOINT = "https://mcp.exa.ai/mcp";
var JINA_READER_BASE = "https://r.jina.ai/";
function isAntibotChallengePage(body) {
  const sample = body.slice(0, 4096).toLowerCase();
  const jinaCaptchaWarning = sample.includes("warning:") && sample.includes("requiring captcha");
  const challengeStructure = sample.includes("title: just a moment...") || sample.includes("## performing security verification") || sample.includes("title: attention required! | cloudflare") || sample.includes("prove your humanity");
  const cloudflareBlock = sample.includes("title: attention required! | cloudflare") && (sample.includes("ray id") || sample.includes("/cdn-cgi/challenge-platform/"));
  return jinaCaptchaWarning && challengeStructure || cloudflareBlock;
}
function parseExaSearchText(rawText) {
  const items = [];
  let title = "";
  let url = "";
  let publishedAt = null;
  let bodyLines = [];
  const flush = () => {
    const text = bodyLines.join("\n").trim();
    if (url && isSafeHttpUrl(url)) {
      items.push({
        title: title || url,
        url,
        publishedAt,
        text
      });
    }
    title = "";
    url = "";
    publishedAt = null;
    bodyLines = [];
  };
  for (const line of rawText.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed === "---" && (url || title)) {
      flush();
      continue;
    }
    const header = /^(Title|URL|Published|Author):\s*(.*)$/i.exec(trimmed);
    if (header) {
      const key = header[1].toLowerCase();
      const val = header[2].trim();
      if (key === "title" && url) {
        flush();
      }
      if (key === "title") title = val;
      else if (key === "url") url = val;
      else if (key === "published") publishedAt = val && val !== "N/A" ? val : null;
      continue;
    }
    bodyLines.push(line);
  }
  if (url || title) flush();
  return items;
}
async function agentReachExaSearch(query, limit = 8) {
  try {
    const resp = await fetch(EXA_MCP_ENDPOINT, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        "User-Agent": "Mozilla/5.0 (compatible; CINEMA-AgentReach/1.0)"
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "web_search_exa",
          arguments: {
            query,
            numResults: Math.max(2, Math.min(16, limit))
          }
        }
      }),
      signal: AbortSignal.timeout(7e3)
    });
    if (!resp.ok) return [];
    const rawBody = await resp.text();
    if (!rawBody.trim() || isAntibotChallengePage(rawBody)) return [];
    let combinedText = "";
    if (rawBody.includes("data:")) {
      for (const line of rawBody.split(/\r?\n/)) {
        if (!line.startsWith("data:")) continue;
        const jsonPart = line.slice(5).trim();
        if (!jsonPart || jsonPart === "[DONE]") continue;
        try {
          const parsed = JSON.parse(jsonPart);
          for (const chunk of parsed.result?.content || []) {
            if (chunk.text) combinedText += `${chunk.text}
`;
          }
        } catch {
        }
      }
    } else {
      try {
        const parsed = JSON.parse(rawBody);
        for (const chunk of parsed.result?.content || []) {
          if (chunk.text) combinedText += `${chunk.text}
`;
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
async function agentReachJinaRead(targetUrl) {
  if (!isSafeHttpUrl(targetUrl)) return null;
  try {
    const resp = await scraplingFetch(`${JINA_READER_BASE}${targetUrl}`, {
      accept: "text/plain, text/markdown",
      timeoutMs: 7500,
      retries: 1
    });
    if (!resp.ok) return null;
    const text = await resp.text();
    if (!text.trim() || isAntibotChallengePage(text)) return null;
    return text.slice(0, 5e5);
  } catch {
    return null;
  }
}
function discoverArchiveIdsFromText(text) {
  const archiveIds = /* @__PURE__ */ new Set();
  const directMediaUrls = [];
  const seenDirect = /* @__PURE__ */ new Set();
  const archiveRx = /https?:\/\/(?:www\.)?archive\.org\/(?:details|embed)\/([a-zA-Z0-9._-]{3,120})/gi;
  let match;
  while ((match = archiveRx.exec(text)) !== null) {
    const id = match[1].replace(/[.,;)\]]+$/, "");
    if (id && !["movies", "texts", "audio", "software", "image", "web"].includes(id.toLowerCase())) {
      archiveIds.add(id);
    }
  }
  const directRx = /https?:\/\/[^\s"'<>()]+?\.(?:mp4|webm|m3u8)(?:\?[^\s"'<>()]*)?/gi;
  while ((match = directRx.exec(text)) !== null) {
    const candidate = match[0].replace(/[.,;)\]]+$/, "");
    if (!isSafeHttpUrl(candidate) || seenDirect.has(candidate)) continue;
    seenDirect.add(candidate);
    const lower = candidate.toLowerCase();
    const format = lower.includes(".m3u8") ? "hls" : lower.includes(".webm") ? "webm" : "mp4";
    directMediaUrls.push({ url: candidate, format });
  }
  return {
    archiveIds: Array.from(archiveIds),
    directMediaUrls
  };
}
async function runPythonAgentReachBridge(query, page = 1) {
  try {
    const scriptPath = path3.resolve(process.cwd(), "services/metadata/agent_reach_bridge.py");
    const { stdout } = await execFileAsync2("python3", [scriptPath, query || "", String(page)], {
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
var SPAM_TITLE_RX = /blank black|videoplay|iptv|whatsapp|hotgraph|doramas|paginas|peli-sagas|peliculas animadas|series animadas|en emision|animes ecchi|harlem shake|vaginal|frosted flakes|noticiario|regis and kelly|cnn live|wrc :|tele elx/i;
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
  if (/animat|cartoon|bunny|dragon|blender|popeye|betty boop|superman/.test(lower)) out.push("Animation");
  if (/documentary|apollo|nasa|earth|history|science/.test(lower)) out.push("Documentary");
  if (/comedy|chaplin|keaton|laurel|hardy/.test(lower)) out.push("Comedy");
  if (/noir|crime|detective|mystery|drama/.test(lower)) out.push("Drama");
  if (out.length === 0) out.push(fallback);
  return Array.from(new Set(out)).slice(0, 3);
}
async function resolveArchiveIdentifierMovie(identifier, meta) {
  try {
    const filesResp = await scraplingFetch(
      `https://archive.org/metadata/${encodeURIComponent(identifier)}/files`,
      { accept: "application/json", timeoutMs: 4500, retries: 1 }
    );
    if (!filesResp.ok) return null;
    const filesJson = await filesResp.json();
    const files = filesJson.result || [];
    const mp4 = files.find(
      (f) => f.name.toLowerCase().endsWith(".mp4") && !f.name.toLowerCase().includes(".ia.mp4") && (!f.format || f.format.toLowerCase().includes("mpeg4") || f.format.toLowerCase().includes("h.264"))
    ) || files.find((f) => f.name.toLowerCase().endsWith(".mp4"));
    if (!mp4) return null;
    const sizeBytes = mp4.size ? Number.parseInt(mp4.size, 10) : 0;
    if (sizeBytes > 0 && sizeBytes < 25e5) return null;
    const streamUrl = `https://archive.org/download/${encodeURIComponent(identifier)}/${mp4.name.split("/").map(encodeURIComponent).join("/")}`;
    if (!isSafeHttpUrl(streamUrl)) return null;
    const vtt = files.find((f) => f.name.toLowerCase().endsWith(".vtt"));
    const subtitleUrl = vtt ? `https://archive.org/download/${encodeURIComponent(identifier)}/${vtt.name.split("/").map(encodeURIComponent).join("/")}` : null;
    const lengthSec = mp4.length ? Number.parseFloat(mp4.length) : NaN;
    const posterUrl = meta.posterUrl || `https://archive.org/services/img/${encodeURIComponent(identifier)}`;
    const title = (meta.title || identifier).slice(0, 180);
    if (SPAM_TITLE_RX.test(title)) return null;
    const overview = meta.overview || "Public-domain film archived at Internet Archive.";
    return {
      externalRef: meta.externalRef || `ia-movie:${identifier}`,
      sourceSite: meta.sourceSite || "Internet Archive",
      title,
      overview,
      releaseYear: meta.year ?? null,
      runtimeMinutes: Number.isFinite(lengthSec) && lengthSec > 0 ? Math.max(1, Math.round(lengthSec / 60)) : null,
      language: (meta.language || "en").slice(0, 12) || "en",
      posterUrl,
      backdropUrl: posterUrl,
      rating: 7.5,
      genres: meta.genres || inferGenres(`${title} ${overview}`, "Drama"),
      streamUrl,
      format: "mp4",
      qualityLabel: "720p",
      fileSizeBytes: Number.isFinite(sizeBytes) ? sizeBytes : 0,
      durationSeconds: Number.isFinite(lengthSec) && lengthSec > 0 ? Math.round(lengthSec) : 3600,
      subtitleUrl: isSafeHttpUrl(subtitleUrl) ? subtitleUrl : null,
      attributionText: meta.attributionText || "Internet Archive (Public Domain / Open License)"
    };
  } catch {
    return null;
  }
}
async function scrapeInternetArchiveMovies(query, limit = 8, page = 1) {
  const cleanQ = query?.replace(/["()]/g, " ").trim();
  const collections = "(collection:feature_films OR collection:sci-fi_horror OR collection:film_noir OR collection:comedy_films OR collection:animationandcartoons OR collection:silent_films OR collection:cultfilms OR collection:drive-in_theater OR collection:culturalfilms OR collection:fedflix)";
  const qExpr = cleanQ ? `(${cleanQ}) AND ${collections} AND mediatype:movies` : `${collections} AND mediatype:movies`;
  const searchUrl = `https://archive.org/advancedsearch.php?q=${encodeURIComponent(qExpr)}&fl[]=identifier,title,year,description,language&sort[]=downloads+desc&rows=${limit + 5}&page=${page}&output=json`;
  const resp = await scraplingFetch(searchUrl, { accept: "application/json", timeoutMs: 6500 });
  if (!resp.ok) return [];
  const data = await resp.json();
  const docs = (data.response?.docs || []).slice(0, limit + 3);
  const resolved = await Promise.all(
    docs.map(async (doc) => {
      const yearNum = doc.year ? Number.parseInt(String(doc.year).slice(0, 4), 10) : NaN;
      const rawDesc = Array.isArray(doc.description) ? doc.description.join(" ") : doc.description || "";
      const overview = stripHtml2(rawDesc).slice(0, 600) || "Public-domain film archived at Internet Archive.";
      const rawLang = Array.isArray(doc.language) ? doc.language[0] : doc.language || "en";
      return resolveArchiveIdentifierMovie(doc.identifier, {
        title: doc.title || doc.identifier,
        year: Number.isFinite(yearNum) && yearNum >= 1888 ? yearNum : null,
        overview,
        language: String(rawLang)
      });
    })
  );
  return resolved.filter((m) => m !== null).slice(0, limit);
}
async function scrapeInternetArchiveSeries(query, limit = 5, page = 1) {
  const cleanQ = query?.replace(/["()]/g, " ").trim();
  const seriesCollections = '(collection:classic_tv OR collection:television OR collection:television_shows OR collection:classic_cartoons OR subject:"complete series" OR subject:"television series")';
  const qExpr = cleanQ ? `(${cleanQ}) AND ${seriesCollections} AND mediatype:movies` : `${seriesCollections} AND mediatype:movies`;
  const searchUrl = `https://archive.org/advancedsearch.php?q=${encodeURIComponent(qExpr)}&fl[]=identifier,title,year,description,language&sort[]=downloads+desc&rows=${limit + 8}&page=${page}&output=json`;
  const resp = await scraplingFetch(searchUrl, { accept: "application/json", timeoutMs: 6500 });
  if (!resp.ok) return [];
  const data = await resp.json();
  const docs = (data.response?.docs || []).slice(0, limit + 6);
  const resolved = await Promise.all(
    docs.map(async (doc) => {
      try {
        const showTitle = (doc.title || doc.identifier).slice(0, 180);
        if (SPAM_TITLE_RX.test(showTitle) || showTitle.trim().length < 4) return null;
        const filesResp = await scraplingFetch(
          `https://archive.org/metadata/${encodeURIComponent(doc.identifier)}/files`,
          { accept: "application/json", timeoutMs: 4500, retries: 1 }
        );
        if (!filesResp.ok) return null;
        const filesJson = await filesResp.json();
        const mp4s = (filesJson.result || []).filter(
          (f) => f.name.toLowerCase().endsWith(".mp4") && !f.name.toLowerCase().includes(".ia.mp4")
        );
        if (mp4s.length < 2) return null;
        const yearNum = doc.year ? Number.parseInt(String(doc.year).slice(0, 4), 10) : NaN;
        const rawDesc = Array.isArray(doc.description) ? doc.description.join(" ") : doc.description || "";
        const overview = stripHtml2(rawDesc).slice(0, 600) || "Classic public-domain television & cartoon series.";
        const rawLang = Array.isArray(doc.language) ? doc.language[0] : doc.language || "en";
        const posterUrl = `https://archive.org/services/img/${encodeURIComponent(doc.identifier)}`;
        const episodes = mp4s.slice(0, 16).map((epFile, idx) => {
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
        if (episodes.length < 2) return null;
        return {
          externalRef: `ia-series:${doc.identifier}`,
          sourceSite: "Internet Archive TV",
          title: showTitle,
          overview,
          firstAirYear: Number.isFinite(yearNum) && yearNum >= 1920 ? yearNum : null,
          language: String(rawLang).slice(0, 12) || "en",
          posterUrl,
          backdropUrl: posterUrl,
          rating: 7.7,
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
async function scrapeWikiFlix(query, limit = 6, page = 1) {
  const sections = [
    { prop: "364", q: "1860", genre: "Drama" },
    // English
    { prop: "136", q: "130232", genre: "Drama" },
    // Drama film
    { prop: "136", q: "157443", genre: "Comedy" },
    // Comedy film
    { prop: "136", q: "93204", genre: "Documentary" },
    // Documentary
    { prop: "31", q: "17517379", genre: "Animation" },
    // Animated short film
    { prop: "136", q: "157394", genre: "Sci-Fi" },
    // Fantasy/Sci-Fi
    { prop: "361", q: "823422", genre: "Drama" }
    // National Film Registry
  ];
  const section = sections[(page - 1) % sections.length];
  const url = query?.trim() ? `https://wikiflix.toolforge.org/api.php?action=search&q=${encodeURIComponent(query.trim())}` : `https://wikiflix.toolforge.org/api.php?action=get_section&property=${section.prop}&q=${section.q}`;
  const resp = await scraplingFetch(url, { accept: "application/json", timeoutMs: 6500 });
  if (!resp.ok) return [];
  const json = await resp.json();
  const allEntries = (json.data?.entries || []).filter(
    (e) => e.files?.some((f) => (f.property === 724 || f.property === 10) && !f.is_trailer)
  );
  const offset = query ? 0 : Math.floor((page - 1) / sections.length) * limit % Math.max(1, allEntries.length);
  const candidates = allEntries.slice(offset, offset + limit + 3);
  const resolved = await Promise.all(
    candidates.map(async (entry) => {
      try {
        const title = (entry.title || `Film Q${entry.q}`).slice(0, 180);
        if (SPAM_TITLE_RX.test(title)) return null;
        const yearNum = entry.year ? Number.parseInt(String(entry.year).slice(0, 4), 10) : NaN;
        const runtimeNum = entry.minutes ? Number.parseInt(String(entry.minutes), 10) : NaN;
        const posterUrl = entry.image ? `https://commons.wikimedia.org/wiki/Special:FilePath/${encodeURIComponent(entry.image)}?width=500` : null;
        const iaFile = entry.files?.find((f) => f.property === 724 && f.key);
        if (iaFile) {
          return resolveArchiveIdentifierMovie(iaFile.key, {
            externalRef: `wikiflix:Q${entry.q}`,
            sourceSite: "WikiFlix",
            title,
            year: Number.isFinite(yearNum) ? yearNum : null,
            posterUrl,
            overview: `WikiFlix (Wikidata Q${entry.q}) curated public-domain cinema release.`,
            attributionText: "WikiFlix / Internet Archive (Public Domain)",
            genres: inferGenres(title, section.genre)
          });
        }
        const commonsFile = entry.files?.find((f) => f.property === 10 && f.key);
        if (commonsFile) {
          const cResp = await scraplingFetch(
            `https://commons.wikimedia.org/w/api.php?action=query&titles=${encodeURIComponent(
              `File:${commonsFile.key}`
            )}&prop=videoinfo&viprop=url|size|thumburl&iiurlwidth=640&format=json&origin=*`,
            { accept: "application/json", timeoutMs: 4500, retries: 1 }
          );
          if (!cResp.ok) return null;
          const cData = await cResp.json();
          const pageObj = Object.values(cData.query?.pages || {})[0];
          const info = pageObj?.videoinfo?.[0];
          if (!info?.url || !isSafeHttpUrl(info.url)) return null;
          const lower = info.url.toLowerCase();
          if (!lower.includes(".webm") && !lower.includes(".mp4")) return null;
          const format = lower.includes(".webm") ? "webm" : "mp4";
          const durSec = typeof info.duration === "number" && info.duration > 0 ? Math.round(info.duration) : Number.isFinite(runtimeNum) && runtimeNum > 0 ? runtimeNum * 60 : 3600;
          const resolvedPoster = posterUrl || (isSafeHttpUrl(info.thumburl) ? info.thumburl : null);
          return {
            externalRef: `wikiflix:Q${entry.q}`,
            sourceSite: "WikiFlix",
            title,
            overview: `WikiFlix (Wikidata Q${entry.q}) public-domain film streamed from Wikimedia Commons.`,
            releaseYear: Number.isFinite(yearNum) ? yearNum : null,
            runtimeMinutes: Number.isFinite(runtimeNum) && runtimeNum > 0 ? runtimeNum : Math.max(1, Math.round(durSec / 60)),
            language: "en",
            posterUrl: resolvedPoster,
            backdropUrl: resolvedPoster,
            rating: 7.7,
            genres: inferGenres(title, section.genre),
            streamUrl: info.url,
            format,
            qualityLabel: "720p",
            fileSizeBytes: Number(info.size || 0),
            durationSeconds: durSec,
            subtitleUrl: null,
            attributionText: "WikiFlix / Wikimedia Commons (Public Domain)"
          };
        }
        return null;
      } catch {
        return null;
      }
    })
  );
  return resolved.filter((m) => m !== null).slice(0, limit);
}
var cachedGithubPdEntries = null;
var cachedGithubPdAt = 0;
async function scrapeGitHubPublicDomainIndex(query, limit = 5, page = 1) {
  if (!cachedGithubPdEntries || Date.now() - cachedGithubPdAt > 1e3 * 60 * 30) {
    const resp = await scraplingFetch(
      "https://raw.githubusercontent.com/petterreinholdtsen/public-domain-free-imdb/master/free-movies-archive-org-wikidata.json",
      { accept: "application/json", timeoutMs: 7e3 }
    );
    if (!resp.ok) return [];
    const raw = await resp.json();
    const parsed = [];
    for (const item of Object.values(raw)) {
      const m = item.freenessurl?.match(/archive\.org\/details\/([^/?#]+)/i);
      if (!m || !item.title) continue;
      const y = item.year ? Number.parseInt(item.year.slice(0, 4), 10) : NaN;
      parsed.push({
        id: decodeURIComponent(m[1]),
        title: item.title,
        year: Number.isFinite(y) ? y : null
      });
    }
    parsed.sort((a, b) => (b.year ?? 0) - (a.year ?? 0));
    cachedGithubPdEntries = parsed;
    cachedGithubPdAt = Date.now();
  }
  const cleanQ = query?.trim().toLowerCase();
  const filtered = cleanQ ? cachedGithubPdEntries.filter((e) => e.title.toLowerCase().includes(cleanQ)) : cachedGithubPdEntries;
  const start = (page - 1) * limit % Math.max(1, filtered.length);
  const slice = filtered.slice(start, start + limit + 2);
  const resolved = await Promise.all(
    slice.map(
      (entry) => resolveArchiveIdentifierMovie(entry.id, {
        externalRef: `gh-pd:${entry.id}`,
        sourceSite: "GitHub Public Domain Index",
        title: entry.title,
        year: entry.year,
        overview: "Curated public-domain feature from Public Domain Free IMDb & Internet Archive.",
        attributionText: "Public Domain Free IMDb / Internet Archive"
      })
    )
  );
  return resolved.filter((m) => m !== null).slice(0, limit);
}
async function scrapeNasaVideos(query, limit = 5, page = 1) {
  const defaultTopics = ["apollo documentary", "earth from space", "james webb", "mars rover", "artemis", "hubble"];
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
  const defaultQueries = ["blender open movie", "short film", "science fiction film", "documentary film", "animated short"];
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
        if (SPAM_TITLE_RX.test(title)) return null;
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
async function scrapeWikimediaFilms(query, limit = 5, page = 1) {
  const categories = [
    "Category:Videos_of_films_in_the_public_domain",
    "Category:Silent_films",
    "Category:Animated_short_films"
  ];
  const url = query?.trim() ? `https://commons.wikimedia.org/w/api.php?action=query&generator=search&gsrsearch=${encodeURIComponent(
    `filetype:video ${query.trim()}`
  )}&gsrnamespace=6&gsrlimit=${limit + 3}&gsroffset=${(page - 1) * limit}&prop=videoinfo&viprop=url|mime|size|thumburl&iiurlwidth=640&format=json&origin=*` : `https://commons.wikimedia.org/w/api.php?action=query&generator=categorymembers&gcmtitle=${encodeURIComponent(
    categories[(page - 1) % categories.length]
  )}&gcmnamespace=6&gcmlimit=${limit + 6}&prop=videoinfo&viprop=url|mime|size|thumburl&iiurlwidth=640&format=json&origin=*`;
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
    const sizeBytes = Number(info.size || 0);
    if (sizeBytes > 0 && sizeBytes < 3e6) continue;
    const format = lowerUrl.includes(".webm") ? "webm" : "mp4";
    const cleanTitle = p.title.replace(/^File:/i, "").replace(/\.[a-z0-9]+$/i, "").replace(/_/g, " ").trim();
    if (SPAM_TITLE_RX.test(cleanTitle)) continue;
    const durSec = typeof info.duration === "number" && info.duration > 0 ? Math.round(info.duration) : 600;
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
      rating: 7.2,
      genres: inferGenres(cleanTitle, "Drama"),
      streamUrl: info.url,
      format,
      qualityLabel: "720p",
      fileSizeBytes: sizeBytes,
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
async function scrapeAgentReachExa(query, limit = 6, page = 1) {
  const topics = [
    "site:archive.org/details classic feature film full movie mp4",
    "site:archive.org/details sci-fi horror public domain full movie",
    "site:archive.org/details film noir mystery classic full movie",
    "site:archive.org/details charlie chaplin buster keaton full movie",
    "site:archive.org/details classic documentary full movie",
    "site:archive.org/details classic animation cartoon collection"
  ];
  const exaQuery = query?.trim() ? `site:archive.org/details ${query.trim()} movie` : topics[(page - 1) % topics.length];
  const hits = await agentReachExaSearch(exaQuery, limit + 4);
  if (hits.length === 0) return [];
  const candidateMap = /* @__PURE__ */ new Map();
  for (const hit of hits) {
    const discovered = discoverArchiveIdsFromText(`${hit.url}
${hit.text}`);
    for (const id of discovered.archiveIds) {
      if (!candidateMap.has(id)) {
        const cleanTitle = hit.title.replace(/\s*:\s*Free Download.*$/i, "").replace(/\s*:\s*Internet Archive$/i, "").trim();
        candidateMap.set(id, {
          title: cleanTitle || id,
          overview: hit.text.replace(/\s+/g, " ").trim().slice(0, 500) || "Discovered via Agent-Reach Exa semantic search."
        });
      }
    }
  }
  const resolved = await Promise.all(
    Array.from(candidateMap.entries()).slice(0, limit + 2).map(
      ([id, meta]) => resolveArchiveIdentifierMovie(id, {
        externalRef: `ar-exa:${id}`,
        sourceSite: "Agent-Reach Exa",
        title: meta.title,
        overview: meta.overview,
        attributionText: "Agent-Reach Exa / Internet Archive (Public Domain)"
      })
    )
  );
  return resolved.filter((m) => m !== null).slice(0, limit);
}
async function scrapeAgentReachJina(query, limit = 6, page = 1) {
  if (query?.trim()) {
    const searchUrl = `https://www.openculture.com/freemoviesonline`;
    const markdown2 = await agentReachJinaRead(searchUrl);
    if (!markdown2) return [];
    const discovered2 = discoverArchiveIdsFromText(markdown2);
    const qLower = query.trim().toLowerCase();
    const matchingIds = discovered2.archiveIds.filter((id) => id.toLowerCase().includes(qLower)).slice(0, limit);
    const resolved2 = await Promise.all(
      matchingIds.map(
        (id) => resolveArchiveIdentifierMovie(id, {
          externalRef: `ar-jina:${id}`,
          sourceSite: "Agent-Reach Jina",
          title: id.replace(/[_-]+/g, " "),
          attributionText: "Agent-Reach Jina / OpenCulture Archive"
        })
      )
    );
    return resolved2.filter((m) => m !== null).slice(0, limit);
  }
  const curatedUrls = [
    "https://www.openculture.com/freemoviesonline",
    "https://publicdomainmovie.net/feature_movies",
    "https://publicdomainmovie.net/science_fiction_and_horror",
    "https://publicdomainmovie.net/comedy_movies",
    "https://publicdomainmovie.net/drama_and_romance",
    "https://publicdomainmovie.net/cartoons"
  ];
  const targetUrl = curatedUrls[(page - 1) % curatedUrls.length];
  const markdown = await agentReachJinaRead(targetUrl);
  if (!markdown) return [];
  const discovered = discoverArchiveIdsFromText(markdown);
  const start = (page - 1) * limit % Math.max(1, discovered.archiveIds.length);
  const idSlice = discovered.archiveIds.slice(start, start + limit + 2);
  const resolved = await Promise.all(
    idSlice.map(
      (id) => resolveArchiveIdentifierMovie(id, {
        externalRef: `ar-jina:${id}`,
        sourceSite: "Agent-Reach Jina",
        title: id.replace(/[_-]+/g, " "),
        attributionText: "Agent-Reach Jina Reader / Public Domain Film Directory"
      })
    )
  );
  return resolved.filter((m) => m !== null).slice(0, limit);
}
async function scrapeAgentReachPython(query, page = 1) {
  const pyItems = await runPythonAgentReachBridge(query, page);
  return pyItems.map((item) => ({
    externalRef: item.externalRef,
    sourceSite: "Agent-Reach Exa",
    title: item.title,
    overview: item.overview,
    releaseYear: null,
    runtimeMinutes: null,
    language: "en",
    posterUrl: item.posterUrl,
    backdropUrl: item.posterUrl,
    rating: 7.4,
    genres: inferGenres(item.title, "Drama"),
    streamUrl: item.streamUrl,
    format: item.format,
    qualityLabel: "720p",
    fileSizeBytes: item.fileSizeBytes,
    durationSeconds: 3600,
    subtitleUrl: null,
    attributionText: "Agent-Reach Python Channel"
  }));
}
async function scrapeMultiSiteCatalog(query, limitPerSource = 6, page = 1) {
  const safePage = Math.max(1, Math.min(30, page));
  const tasks = await Promise.allSettled([
    scrapeInternetArchiveMovies(query, limitPerSource, safePage),
    scrapeInternetArchiveSeries(query, Math.max(4, Math.floor(limitPerSource * 0.7)), safePage),
    scrapeWikiFlix(query, limitPerSource, safePage),
    scrapeGitHubPublicDomainIndex(query, Math.max(4, Math.floor(limitPerSource * 0.7)), safePage),
    scrapeNasaVideos(query, Math.max(3, Math.floor(limitPerSource * 0.6)), safePage),
    scrapePeerTubeCinema(query, Math.max(3, Math.floor(limitPerSource * 0.7)), safePage),
    scrapeWikimediaFilms(query, Math.max(4, Math.floor(limitPerSource * 0.7)), safePage),
    scrapeAgentReachExa(query, limitPerSource, safePage),
    scrapeAgentReachJina(query, limitPerSource, safePage),
    scrapeAgentReachPython(query, safePage),
    scrapeWithPythonScrapling(query, safePage)
  ]);
  const rawMovies = [];
  const rawSeries = [];
  const sourcesChecked = [];
  const sourceLabels = [
    "Internet Archive",
    "Internet Archive TV",
    "WikiFlix",
    "GitHub Public Domain Index",
    "NASA Archive",
    "PeerTube Cinema",
    "Wikimedia Commons",
    "Agent-Reach Exa",
    "Agent-Reach Jina",
    "Agent-Reach Python",
    "Scrapling Spider"
  ];
  tasks.forEach((res, idx) => {
    if (res.status !== "fulfilled" || res.value.length === 0) return;
    sourcesChecked.push(sourceLabels[idx]);
    if (idx === 1) {
      rawSeries.push(...res.value);
    } else {
      rawMovies.push(...res.value);
    }
  });
  const uniqueMovies = /* @__PURE__ */ new Map();
  for (const m of rawMovies) {
    if (!uniqueMovies.has(m.externalRef)) uniqueMovies.set(m.externalRef, m);
  }
  const verifiedMovies = (await Promise.all(
    Array.from(uniqueMovies.values()).map(async (m) => {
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
function isTmdbConfigured() {
  return false;
}
async function searchTmdbMetadata(_query, _type = "movie") {
  return {
    configured: false,
    results: [],
    attribution: TMDB_ATTRIBUTION,
    error: "Keyless open-source scrapers are enabled by default."
  };
}

// server/app.ts
var FIXTURES_ROOT = path4.resolve(process.cwd(), "fixtures/media");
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
  const resolved = path4.resolve(FIXTURES_ROOT, rel);
  if (!resolved.startsWith(FIXTURES_ROOT + path4.sep)) return null;
  if (!fs2.existsSync(resolved)) return null;
  return resolved;
}
function buildSignedRemoteUrl(storageKeyOrUrl, token, expiresAt) {
  const sep = storageKeyOrUrl.includes("?") ? "&" : "?";
  return `${storageKeyOrUrl}${sep}sig=${encodeURIComponent(token)}&exp=${encodeURIComponent(expiresAt)}`;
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
    const hostOrigin = req.headers.host ? `${req.protocol}://${req.headers.host}` : "";
    const allowlist = new Set(
      [
        hostOrigin,
        "http://localhost:3000",
        "https://localhost",
        "http://localhost",
        "capacitor://localhost"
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
      bootstrapSecretRequired: false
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
