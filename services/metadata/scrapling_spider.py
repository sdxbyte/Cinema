#!/usr/bin/env python3
"""
CINEMA Scrapling Bridge (https://github.com/D4Vinci/Scrapling)
Runs adaptive, stealth-capable scraping using D4Vinci/Scrapling when installed,
extracting direct video streams (.mp4/.webm/.m3u8), titles, posters, and descriptions
across Internet Archive collections and PublicDomainMovie.net.
"""
import json
import re
import sys
from urllib.parse import quote_plus


ARCHIVE_COLLECTIONS = [
    "feature_films",
    "sci-fi_horror",
    "film_noir",
    "comedy_films",
    "silent_films",
    "cultfilms",
]


def run_spider(query: str = "", page: int = 1) -> dict:
    try:
        from scrapling.fetchers import Fetcher
    except ImportError:
        return {"available": False, "movies": [], "reason": "scrapling python package not installed"}

    col = ARCHIVE_COLLECTIONS[(max(1, page) - 1) % len(ARCHIVE_COLLECTIONS)]
    targets = [
        f"https://archive.org/search?query={quote_plus(query)}+AND+mediatype%3Amovies&page={page}"
        if query
        else f"https://archive.org/details/{col}?page={page}",
        f"https://publicdomainmovie.net/?page={page}",
    ]

    movies = []
    seen_urls = set()

    for url in targets:
        try:
            resp = Fetcher.get(url, stealthy_headers=True, timeout=10)
            if not resp or getattr(resp, "status", 0) >= 400:
                continue

            # Extract Archive.org identifiers from detail links or embedded archive links
            links = resp.css('a[href*="/details/"]::attr(href)').getall() or []
            for href in links[:14]:
                m = re.search(r"/details/([a-zA-Z0-9._-]+)", href)
                if not m:
                    continue
                identifier = m.group(1)
                meta_url = f"https://archive.org/metadata/{identifier}/files"
                try:
                    meta_resp = Fetcher.get(meta_url, stealthy_headers=True, timeout=8)
                    data = json.loads(meta_resp.text)
                    files = data.get("result") or []
                    mp4 = next(
                        (
                            f
                            for f in files
                            if isinstance(f, dict)
                            and str(f.get("name", "")).lower().endswith(".mp4")
                            and not str(f.get("name", "")).lower().endswith(".ia.mp4")
                            and int(f.get("size") or 0) >= 15_000_000
                            and float(f.get("length") or 0) >= 2400
                        ),
                        None,
                    )
                    if not mp4:
                        continue
                    stream_url = f"https://archive.org/download/{identifier}/{mp4['name']}"
                    if stream_url in seen_urls:
                        continue
                    seen_urls.add(stream_url)
                    movies.append({
                        "externalRef": f"scrapling-ia:{identifier}",
                        "sourceSite": "Internet Archive",
                        "title": identifier.replace("_", " ").replace("-", " ").title()[:180],
                        "overview": "Scraped via D4Vinci/Scrapling adaptive fetcher.",
                        "posterUrl": f"https://archive.org/services/img/{identifier}",
                        "streamUrl": stream_url,
                        "format": "mp4",
                        "fileSizeBytes": int(mp4.get("size") or 0),
                    })
                except Exception:
                    continue
        except Exception:
            continue

    return {"available": True, "movies": movies}


if __name__ == "__main__":
    q = sys.argv[1] if len(sys.argv) > 1 else ""
    p = int(sys.argv[2]) if len(sys.argv) > 2 and sys.argv[2].isdigit() else 1
    print(json.dumps(run_spider(q, p)))
