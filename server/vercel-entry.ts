import { CinemaDatabase } from '../packages/database/src/sqlite-store.ts';
import { createCinemaApp } from '../server/app.ts';

let cachedApp: ReturnType<typeof createCinemaApp> | null = null;

function getApp() {
  if (!cachedApp) {
    const dbPath = process.env.SQLITE_DB_PATH || (process.env.VERCEL ? '/tmp/cinema.db' : undefined);
    const db = new CinemaDatabase(dbPath);
    cachedApp = createCinemaApp(db);
  }
  return cachedApp;
}

export default function handler(
  req: Parameters<ReturnType<typeof createCinemaApp>>[0],
  res: Parameters<ReturnType<typeof createCinemaApp>>[1],
) {
  return getApp()(req, res);
}
