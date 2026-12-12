import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import express from 'express';
import { CinemaDatabase } from './packages/database/src/sqlite-store.ts';
import { createCinemaApp } from './server/app.ts';
import { syncScrapedCatalog } from './services/metadata/src/multi-scraper.ts';

export const AUTO_SCRAPE_INTERVAL_MS = 15 * 60 * 1000;

function startAutomatedScraperScheduler(db: CinemaDatabase): () => void {
  if (process.env.NODE_ENV === 'test' || process.env.VITEST || process.env.CINEMA_DISABLE_SCHEDULER === '1') {
    return () => {};
  }

  let running = false;
  let pageCursor = 1;

  const runCycleIfDue = async (forceCheckStaleOnly = false) => {
    if (running) return;
    const status = db.getScraperStatus();
    if (forceCheckStaleOnly && status.lastRunAt) {
      const elapsed = Date.now() - Date.parse(status.lastRunAt);
      if (Number.isFinite(elapsed) && elapsed < AUTO_SCRAPE_INTERVAL_MS) {
        return;
      }
    }
    running = true;
    const pageToSync = pageCursor;
    pageCursor = (pageCursor % 30) + 1;
    try {
      await syncScrapedCatalog(db, undefined, 8, pageToSync, undefined, undefined, 'scheduled');
    } catch {
      // Errors are persisted cleanly in scrape_runs without interrupting server lifecycle
    } finally {
      running = false;
    }
  };

  const bootTimer = setTimeout(() => {
    void runCycleIfDue(true);
  }, 20_000);
  bootTimer.unref();

  const intervalTimer = setInterval(() => {
    void runCycleIfDue(false);
  }, AUTO_SCRAPE_INTERVAL_MS);
  intervalTimer.unref();

  return () => {
    clearTimeout(bootTimer);
    clearInterval(intervalTimer);
  };
}

async function startServer() {
  const port = Number(process.env.PORT || 3000);
  const db = new CinemaDatabase();
  const app = createCinemaApp(db);
  const server = http.createServer(app);

  if (process.env.NODE_ENV === 'production') {
    const distDir = path.resolve(process.cwd(), 'dist');
    app.use(express.static(distDir));
    app.get('*', (req, res, next) => {
      if (req.path.startsWith('/api/')) return next();
      const indexHtml = path.join(distDir, 'index.html');
      if (fs.existsSync(indexHtml)) {
        return res.sendFile(indexHtml);
      }
      return res.status(404).send('Production build not found. Run npm run build first.');
    });
  } else {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: {
        middlewareMode: true,
        hmr: process.env.DISABLE_HMR === 'true' ? false : { server },
      },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  }

  const stopScheduler = startAutomatedScraperScheduler(db);

  const shutdown = () => {
    stopScheduler();
    server.close(() => {
      db.close();
      process.exit(0);
    });
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);

  server.listen(port, '0.0.0.0', () => {
    console.log(`CINEMA server listening on http://0.0.0.0:${port}`);
  });
}

startServer().catch((err) => {
  console.error('Failed to start CINEMA server:', err);
  process.exit(1);
});
