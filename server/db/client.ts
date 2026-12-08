/**
 * Database access.
 *
 * Driver selection (first match wins):
 *  1. NETLIFY_DB_URL     -> Netlify Database via `@netlify/database` getDatabase() (production, deploy previews,
 *                           `netlify dev`). Netlify applies migrations itself during the deploy lifecycle.
 *  2. WT_DATABASE_URL    -> any PostgreSQL via `@netlify/database` getDatabase({ connectionString }).
 *  3. otherwise          -> PGlite (real Postgres compiled to WASM), persisted in .data/pglite, or in memory when
 *                           WT_DB=memory. Local development and tests only. Clearly reported in /api/settings.
 */
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { logger } from '../log.ts';

export interface Queryable {
  query<T = Record<string, unknown>>(text: string, params?: readonly unknown[]): Promise<T[]>;
}

export interface Db extends Queryable {
  driver: 'netlify' | 'postgres' | 'pglite';
  description: string;
  /** Runs `fn` inside a single transaction. Rolls back on throw. */
  tx<T>(fn: (q: Queryable) => Promise<T>): Promise<T>;
  close(): Promise<void>;
}

interface PgClientLike {
  query(text: string, params?: unknown[]): Promise<{ rows: unknown[] }>;
  release(err?: unknown): void;
}
interface PgPoolLike {
  query(text: string, params?: unknown[]): Promise<{ rows: unknown[] }>;
  connect(): Promise<PgClientLike>;
  end(): Promise<void>;
}

function fromPool(pool: PgPoolLike, driver: 'netlify' | 'postgres', description: string): Db {
  const q: Queryable = {
    async query<T>(text: string, params: readonly unknown[] = []) {
      return (await pool.query(text, [...params])).rows as T[];
    },
  };
  return {
    driver,
    description,
    query: q.query,
    async tx<T>(fn: (q: Queryable) => Promise<T>) {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const result = await fn({
          async query<R>(text: string, params: readonly unknown[] = []) {
            return (await client.query(text, [...params])).rows as R[];
          },
        });
        await client.query('COMMIT');
        return result;
      } catch (err) {
        try {
          await client.query('ROLLBACK');
        } catch (rollbackErr) {
          logger.error('db.rollback_failed', { error: rollbackErr as Error });
        }
        throw err;
      } finally {
        client.release();
      }
    },
    close: () => pool.end(),
  };
}

// Dynamic specifier keeps bundlers from pulling the WASM Postgres into Netlify Functions.
const PGLITE_SPECIFIER = '@electric-sql/pglite';

async function createPglite(): Promise<Db> {
  const { PGlite } = (await import(/* @vite-ignore */ PGLITE_SPECIFIER)) as typeof import('@electric-sql/pglite');
  const memory = process.env.WT_DB === 'memory';
  const dir = process.env.WT_PGLITE_DIR ?? '.data/pglite';
  if (!memory) await (await import('node:fs/promises')).mkdir(dir, { recursive: true });
  const pg = memory ? new PGlite() : new PGlite(dir);
  await pg.waitReady;
  let chain: Promise<unknown> = Promise.resolve();
  const q: Queryable = {
    async query<T>(text: string, params: readonly unknown[] = []) {
      return (await pg.query(text, [...params])).rows as T[];
    },
  };
  return {
    driver: 'pglite',
    description: memory ? 'PGlite (in-memory, local only)' : `PGlite (${dir}, local only)`,
    query: q.query,
    tx<T>(fn: (q: Queryable) => Promise<T>) {
      // PGlite is single-connection: serialise transactions.
      const run = chain.then(() =>
        pg.transaction(async (tx) =>
          fn({
            async query<R>(text: string, params: readonly unknown[] = []) {
              return (await tx.query(text, [...params])).rows as R[];
            },
          }),
        ),
      );
      chain = run.catch(() => undefined);
      return run;
    },
    close: () => pg.close(),
  };
}

async function createDb(): Promise<Db> {
  const url = process.env.NETLIFY_DB_URL;
  const custom = process.env.WT_DATABASE_URL;
  if (url || custom) {
    const { getDatabase } = await import('@netlify/database');
    const conn = getDatabase(custom && !url ? { connectionString: custom } : undefined);
    const pool = conn.pool as unknown as PgPoolLike;
    return fromPool(pool, url ? 'netlify' : 'postgres', url ? `Netlify Database (${conn.driver})` : `PostgreSQL (${conn.driver})`);
  }
  return createPglite();
}

const g = globalThis as unknown as { __wtDb?: Promise<Db> };

/** True for connection strings that point at this machine (Netlify dev emulation, local Postgres). */
export function isLocalDbUrl(url: string | undefined): boolean {
  if (!url) return false;
  try {
    const h = new URL(url).hostname;
    return h === 'localhost' || h === '127.0.0.1' || h === '::1' || h === '[::1]';
  } catch {
    return false;
  }
}

export function getDb(): Promise<Db> {
  g.__wtDb ??= createDb().then(async (db) => {
    logger.info('db.connected', { driver: db.driver, description: db.description });
    // Deployed Netlify Database: the platform applies netlify/database/migrations during the deploy lifecycle.
    // Everything else (PGlite, plain Postgres, the local Netlify emulation) is migrated here.
    const platformManaged = db.driver === 'netlify' && !isLocalDbUrl(process.env.NETLIFY_DB_URL);
    if (!platformManaged || process.env.WT_AUTO_MIGRATE === '1') await migrate(db);
    return db;
  });
  g.__wtDb.catch(() => {
    g.__wtDb = undefined; // allow retry after a failed connection
  });
  return g.__wtDb;
}

export async function resetDbForTests(): Promise<void> {
  if (g.__wtDb) {
    const db = await g.__wtDb.catch(() => undefined);
    await db?.close().catch(() => undefined);
  }
  g.__wtDb = undefined;
}

export function migrationsDir(): string {
  return process.env.WT_MIGRATIONS_DIR ?? join(process.cwd(), 'netlify', 'database', 'migrations');
}

/**
 * Minimal forward-only migration runner used for local/PGlite/plain-Postgres databases.
 * On Netlify Database, the platform applies the same files during deploys.
 */
export async function migrate(db: Db, dir = migrationsDir()): Promise<string[]> {
  await db.query(`CREATE TABLE IF NOT EXISTS wt_migrations (name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())`);
  const applied = new Set((await db.query<{ name: string }>('SELECT name FROM wt_migrations')).map((r) => r.name));
  const entries = (await readdir(dir, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name));
  const done: string[] = [];
  for (const e of entries) {
    let name: string;
    let file: string;
    if (e.isFile() && /^\d+_[a-z0-9_-]+\.sql$/.test(e.name)) {
      name = e.name.replace(/\.sql$/, '');
      file = join(dir, e.name);
    } else if (e.isDirectory() && /^\d+_[a-z0-9_-]+$/.test(e.name)) {
      name = e.name;
      file = join(dir, e.name, 'migration.sql');
    } else continue;
    if (applied.has(name)) continue;
    const sql = await readFile(file, 'utf8');
    await db.tx(async (q) => {
      // simple-protocol multi-statement execution is available through the underlying driver's exec path
      for (const stmt of splitSql(sql)) await q.query(stmt);
      await q.query('INSERT INTO wt_migrations (name) VALUES ($1)', [name]);
    });
    logger.info('db.migration_applied', { name });
    done.push(name);
  }
  return done;
}

/** Splits a migration file into statements, respecting $$ dollar-quoted bodies and comments. */
export function splitSql(sql: string): string[] {
  const out: string[] = [];
  let buf = '';
  let i = 0;
  let dollar: string | null = null;
  while (i < sql.length) {
    const rest = sql.slice(i);
    if (dollar) {
      if (rest.startsWith(dollar)) {
        buf += dollar;
        i += dollar.length;
        dollar = null;
        continue;
      }
      buf += sql[i];
      i++;
      continue;
    }
    if (rest.startsWith('--')) {
      const nl = rest.indexOf('\n');
      const end = nl === -1 ? rest.length : nl;
      i += end;
      continue;
    }
    const m = /^\$[A-Za-z_]*\$/.exec(rest);
    if (m) {
      dollar = m[0];
      buf += dollar;
      i += dollar.length;
      continue;
    }
    if (sql[i] === "'") {
      let j = i + 1;
      while (j < sql.length && !(sql[j] === "'" && sql[j + 1] !== "'")) j += sql[j] === "'" ? 2 : 1;
      buf += sql.slice(i, j + 1);
      i = j + 1;
      continue;
    }
    if (sql[i] === ';') {
      if (buf.trim()) out.push(buf.trim());
      buf = '';
      i++;
      continue;
    }
    buf += sql[i];
    i++;
  }
  if (buf.trim()) out.push(buf.trim());
  return out;
}

export class DatabaseNotReadyError extends Error {
  constructor(detail: string) {
    super(`Database is not ready: ${detail}`);
  }
}

/** Verifies the schema exists (used by /api/health so a missing migration is a visible setup state). */
export async function checkSchema(db: Db): Promise<void> {
  try {
    await db.query('SELECT 1 FROM workspaces LIMIT 1');
  } catch (err) {
    throw new DatabaseNotReadyError(`schema missing or unreachable (${(err as Error).message})`);
  }
}
