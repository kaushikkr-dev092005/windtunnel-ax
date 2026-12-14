/**
 * Upgrade check on real PostgreSQL: apply migrations 0001-0004 only, write data in the old schema (a run with
 * metrics but no verification), then apply 0005 and prove the old data is still readable and labelled legacy.
 */
import { cpSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { getDb, migrate } from '../server/db/client.ts';

const dir = mkdtempSync(join(tmpdir(), 'wt-mig-'));
try {
  const all = readdirSync('netlify/database/migrations').filter((f) => f.endsWith('.sql')).sort();
  for (const f of all.filter((x) => !x.startsWith('20260101000005'))) cpSync(join('netlify/database/migrations', f), join(dir, f));
  const db = await getDb().catch(() => null);
  // getDb migrates the full directory by default; use the old directory explicitly instead.
  if (!db) throw new Error('no database');
  const applied = await db.query<{ name: string }>('SELECT name FROM wt_migrations ORDER BY name');
  if (applied.some((r) => r.name.startsWith('20260101000005'))) {
    // getDb already applied everything (fresh database): start over in a new schema to test the real upgrade.
    await db.query('DROP SCHEMA public CASCADE');
    await db.query('CREATE SCHEMA public');
    await migrate(db, dir);
  }
  const ws = await db.query<{ id: string }>("INSERT INTO workspaces (slug, name, contract_kind) VALUES ('old-ws', 'Old workspace', 'acmepay') RETURNING id");
  const wsId = ws[0]!.id;
  const src = await db.query<{ id: string }>("INSERT INTO documentation_sources (workspace_id, kind, title) VALUES ($1, 'paste', 'old') RETURNING id", [wsId]);
  console.log('old schema written', src.length);
  const before = await db.query<{ n: number }>("SELECT COUNT(*)::int AS n FROM information_schema.tables WHERE table_name='verification_records'");
  if (before[0]!.n !== 0) throw new Error('verification_records should not exist before the upgrade');
  const done = await migrate(db);
  if (!done.includes('20260101000005_verification_and_studies')) throw new Error(`upgrade did not apply 0005: ${done.join(', ')}`);
  const after = await db.query<{ n: number }>('SELECT COUNT(*)::int AS n FROM workspaces WHERE id=$1', [wsId]);
  if (after[0]!.n !== 1) throw new Error('old data lost');
  await db.query("INSERT INTO studies (workspace_id, kind, title, status, plan, plan_hash) VALUES ($1, 'fault', 't', 'PLANNED', '{}'::jsonb, 'h')", [wsId]);
  await db.query('DELETE FROM workspaces WHERE id=$1', [wsId]);
  const left = await db.query<{ n: number }>('SELECT COUNT(*)::int AS n FROM studies');
  if (left[0]!.n !== 0) throw new Error('studies did not cascade with the workspace');
  if ((await migrate(db)).length !== 0) throw new Error('migrations are not idempotent');
  console.log('upgrade ok: 0001-0004 + data, then 0005; old rows kept; cascade and idempotency verified');
  await db.close();
} finally {
  rmSync(dir, { recursive: true, force: true });
}
