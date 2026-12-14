#!/usr/bin/env node
// Runs the unit and integration suites against a real, disposable PostgreSQL server (not PGlite).
// Each test file gets a freshly created database that is dropped afterwards. Never point this at a production server.
//
//   WT_PG_ADMIN_URL=postgres://postgres:postgres@127.0.0.1:55432/postgres npm run test:postgres
//
// It also checks an upgrade: migrations 1-4 are applied, data is written, then migration 5 is applied on top.
import { spawnSync } from 'node:child_process';
import { readdirSync } from 'node:fs';
import pg from 'pg';

const admin = process.env.WT_PG_ADMIN_URL;
if (!admin) {
  console.error('Set WT_PG_ADMIN_URL to the admin URL of a disposable PostgreSQL server.');
  process.exit(2);
}
const host = new URL(admin).hostname;
if (!['127.0.0.1', 'localhost', '::1'].includes(host) && process.env.WT_PG_ALLOW_REMOTE !== '1') {
  console.error(`Refusing to create and drop databases on ${host}. Use a local disposable server.`);
  process.exit(2);
}
const withDb = (name) => {
  const u = new URL(admin);
  u.pathname = `/${name}`;
  return u.toString();
};
async function adminQuery(sql) {
  const c = new pg.Client({ connectionString: admin });
  await c.connect();
  try {
    await c.query(sql);
  } finally {
    await c.end();
  }
}

const files = readdirSync('tests').filter((f) => f.endsWith('.test.ts')).sort();
let failed = 0;
const results = [];
for (const [i, f] of files.entries()) {
  const db = `wt_pgtest_${process.pid}_${i}`;
  await adminQuery(`CREATE DATABASE ${db}`);
  const r = spawnSync(process.execPath, ['node_modules/vitest/vitest.mjs', 'run', `tests/${f}`], { stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, WT_DATABASE_URL: withDb(db), WT_DB: '', WT_LOG_SILENT: '1' }, encoding: 'utf8' });
  const out = `${r.stdout}${r.stderr}`;
  const summary = /Tests\s+(.*?)\(\d+\)/.exec(out.replace(/\x1b\[[0-9;]*m/g, ''))?.[0] ?? 'no summary';
  results.push({ file: f, ok: r.status === 0, summary });
  if (r.status !== 0) {
    failed++;
    console.log(out.slice(-3000));
  }
  await adminQuery(`DROP DATABASE IF EXISTS ${db} WITH (FORCE)`);
  console.log(`${r.status === 0 ? 'ok  ' : 'FAIL'} ${f.padEnd(24)} ${summary}`);
}

// Upgrade path: the previous schema with data, then the new migration on top.
{
  const db = `wt_pgupgrade_${process.pid}`;
  await adminQuery(`CREATE DATABASE ${db}`);
  const r = spawnSync(process.execPath, ['--no-warnings', 'scripts/pg-upgrade-check.ts'], { stdio: 'inherit', env: { ...process.env, WT_DATABASE_URL: withDb(db), WT_LOG_SILENT: '1' } });
  await adminQuery(`DROP DATABASE IF EXISTS ${db} WITH (FORCE)`);
  results.push({ file: 'upgrade 0004 -> 0005', ok: r.status === 0, summary: r.status === 0 ? 'upgrade ok' : 'upgrade failed' });
  if (r.status !== 0) failed++;
}

console.log(`\n${results.filter((r) => r.ok).length}/${results.length} PostgreSQL checks passed.`);
process.exitCode = failed ? 1 : 0;
