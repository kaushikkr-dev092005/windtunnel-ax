#!/usr/bin/env node
// Seed-and-open for the two-minute demonstration. Works without provider keys: every study runs scripted policies
// (SIMULATED) or controlled request sequences (CONTROLLED) in the in-process sandbox.
//
//   npm run demo:ax            starts the dev server if needed, seeds the controlled studies, prints the URLs
//   WT_BASE_URL=... npm run demo:ax   uses an already running server instead
import { spawn } from 'node:child_process';

const base = (process.env.WT_BASE_URL ?? 'http://localhost:5173').replace(/\/$/, '');
const up = async () => {
  try {
    return (await fetch(`${base}/api/health`)).ok;
  } catch {
    return false;
  }
};

let child = null;
if (!(await up())) {
  if (process.env.WT_BASE_URL) {
    console.error(`No server at ${base}.`);
    process.exit(2);
  }
  console.log('Starting the local dev server (Vite + in-process API + local PGlite database)…');
  child = spawn(process.execPath, ['node_modules/vite/bin/vite.js', '--strictPort'], { stdio: 'inherit', env: { ...process.env } });
  for (let i = 0; i < 120 && !(await up()); i++) await new Promise((r) => setTimeout(r, 1000));
  if (!(await up())) {
    console.error('The dev server did not start.');
    child.kill();
    process.exit(2);
  }
}

const res = await fetch(`${base}/api/ax/demo/seed`, { method: 'POST', headers: { 'content-type': 'application/json', ...(process.env.WT_ADMIN_TOKEN ? { authorization: `Bearer ${process.env.WT_ADMIN_TOKEN}` } : {}) }, body: '{}' });
if (!res.ok) {
  console.error(`Seeding failed: ${res.status} ${(await res.text()).slice(0, 300)}`);
  child?.kill();
  process.exit(2);
}
const seed = await res.json();
console.log('\nControlled AX demo is ready (no paid keys, no provider calls):\n');
console.log(`  Landing, "Can you trust this PASS?":  ${base}/#example`);
console.log(`  Verification lab:                    ${base}/app/ax`);
for (const s of seed.studies) console.log(`  ${s.key.padEnd(30)} ${base}/app/studies/${s.id}`);
console.log(child ? '\nThe dev server keeps running. Press Ctrl+C to stop it.' : '');
