#!/usr/bin/env python3
"""
CINEMA Scrapling Bridge (https://github.com/D4Vinci/Scrapling)
Runs adaptive, stealth-capable scraping using D4Vinci/Scrapling when installed,
extracting direct video streams (.mp4/.webm/.m3u8), titles, posters, and descriptions.
"""
import json
import re
import sys
from urllib.parse import urljoin, urlparse

def run_spider(query: str = "", page: int = 1) -> dict:
    try:
        from scrapling.fetchers import Fetcher
    except ImportError:
        return {"available": False, "movies": [], "reason": "scrapling python package not installed"}

    targets = [
        f"https://archive.org/details/feature_films?page={page}"
        if not query
        else f"https://archive.org/search?query={query}+AND+mediatype%3Amovies&page={page}",
    ]

    movies = []
    seen_urls = set()

    for url in targets:
        try:
            resp = Fetcher.get(url, stealthy_headers=True, timeout=10)
            if not resp or getattr(resp, "status", 0) >= 400:
                continue

            # Extract Internet Archive item slugs via Scrapling adaptive CSS/attribute selectors
            links = resp.css('a[href^="/details/"]::attr(href)').getall() or []
            for href in links[:12]:
                parts = [p for p in href.split("/") if p]
                if len(parts) < 2 or parts[0] != "details":
                    continue
                identifier = parts[1]
                if not re.match(r"^[a-zA-Z0-9._-]+$", identifier):
                    continue
                meta_url = f"https://archive.org/metadata/{identifier}/files"
                try:
                    meta_resp = Fetcher.get(meta_url, stealthy_headers=True, timeout=8)
                    data = json.loads(meta_resp.text)
                    files = data.get("result") or []
                    mp4 = next(
                        (f for f in files if isinstance(f, dict) and str(f.get("name", "")).lower().endswith(".mp4")),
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
