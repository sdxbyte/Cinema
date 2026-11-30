#!/usr/bin/env python3
"""
CINEMA Agent-Reach Bridge (https://github.com/Panniantong/Agent-Reach)
Executes Agent-Reach public web / Jina / Exa / yt-dlp channels when available
in the Python environment to discover verifiable public-domain cinema streams.
"""
import json
import re
import sys


def run_agent_reach(query: str = "", page: int = 1) -> dict:
    try:
        from agent_reach.channels.web import WebChannel  # type: ignore
    except ImportError:
        return {"available": False, "movies": [], "reason": "agent_reach python package not installed"}

    channel = WebChannel()
    search_q = (
        f"site:archive.org/details {query} full movie"
        if query
        else "site:archive.org/details public domain feature film full movie"
    )
    movies = []
    seen = set()

    try:
        items = channel._exa_search(query=search_q, limit=6, timeout=8.0)
    except Exception:
        items = []

    for item in items:
        url = str(item.get("url") or "")
        m = re.search(r"archive\.org/details/([a-zA-Z0-9._-]+)", url)
        if not m:
            continue
        identifier = m.group(1)
        if identifier in seen:
            continue
        seen.add(identifier)
        movies.append({
            "externalRef": f"agentreach-py:{identifier}",
            "title": str(item.get("title") or identifier)[:180],
            "overview": str(item.get("text") or "Discovered via Agent-Reach WebChannel.")[:500],
            "posterUrl": f"https://archive.org/services/img/{identifier}",
            "streamUrl": f"https://archive.org/download/{identifier}/{identifier}.mp4",
            "format": "mp4",
            "fileSizeBytes": 0,
        })

    return {"available": True, "movies": movies}


if __name__ == "__main__":
    q = sys.argv[1] if len(sys.argv) > 1 else ""
    p = int(sys.argv[2]) if len(sys.argv) > 2 and sys.argv[2].isdigit() else 1
    print(json.dumps(run_agent_reach(q, p)))
