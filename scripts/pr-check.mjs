#!/usr/bin/env node
// Documentation PR check for CI. Applies a unified diff to a WindTunnel documentation version, runs the same tasks on
// both texts through the server, prints a Markdown report, and exits 1 when any task regressed.
//
//   node scripts/pr-check.mjs --url https://your-site.netlify.app --version <versionId> --diff pr.diff \
//        [--models claude,gpt] [--scenarios list-customers,get-customer] [--attempts 1] [--confirm-live] [--out report.md]
//
// Env: WT_ADMIN_TOKEN is sent as a bearer token. Live models are only used with --confirm-live (billable).
import { readFileSync, writeFileSync } from 'node:fs';

const args = Object.fromEntries(process.argv.slice(2).reduce((acc, a, i, all) => (a.startsWith('--') ? [...acc, [a.slice(2), all[i + 1] && !all[i + 1].startsWith('--') ? all[i + 1] : 'true']] : acc), []));
const base = (args.url ?? 'http://localhost:5173').replace(/\/$/, '');
if (!args.version || !args.diff) {
  console.error('usage: pr-check.mjs --url <site> --version <versionId> --diff <file> [--models a,b] [--scenarios x,y] [--attempts n] [--confirm-live] [--out file]');
  process.exit(2);
}
const headers = { 'content-type': 'application/json', ...(process.env.WT_ADMIN_TOKEN ? { authorization: `Bearer ${process.env.WT_ADMIN_TOKEN}` } : {}) };
async function call(method, path, body) {
  const res = await fetch(base + path, { method, headers, body: body ? JSON.stringify(body) : undefined });
  const text = await res.text();
  if (!res.ok) throw new Error(`${method} ${path} -> ${res.status} ${text.slice(0, 400)}`);
  return path.endsWith('.md') ? text : JSON.parse(text);
}

async function main() {
  const scenarios = args.scenarios ? args.scenarios.split(',') : (await call('GET', '/api/scenarios')).scenarios.map((s) => s.slug).slice(0, 6);
  const created = await call('POST', '/api/experiments', {
    kind: 'pr',
    versionId: args.version,
    models: (args.models ?? 'doc-follower').split(','),
    scenarios,
    attempts: Number(args.attempts ?? 1),
    replayBudget: 0,
    confirmLive: args['confirm-live'] === 'true',
    diff: readFileSync(args.diff, 'utf8'),
    idempotencyKey: args.key,
  });
  let view = await call('GET', `/api/experiments/${created.id}`);
  for (const u of view.pendingUnits) {
    const res = await fetch(`${base}/api/runs/${u.runId}/execute`, { method: 'POST', headers, body: JSON.stringify({ runId: u.runId, modelRunId: u.modelRunId, scenario: u.scenario }) });
    if (!res.ok && res.status !== 409) throw new Error(`execute ${u.modelKey}/${u.scenario} -> ${res.status} ${(await res.text()).slice(0, 200)}`);
    await res.text();
  }
  view = await call('GET', `/api/experiments/${created.id}`);
  const md = await call('GET', `/api/experiments/${created.id}/report.md`);
  console.log(md);
  if (args.out) writeFileSync(args.out, md);
  const regressed = view.rows.filter((r) => r.verdict === 'REGRESSED');
  if (regressed.length) {
    console.error(`\n${regressed.length} task(s) regressed: ${regressed.map((r) => `${r.modelKey}/${r.scenario}`).join(', ')}`);
    process.exit(1);
  }

  const expectedRows = view.experiment.models.length * view.experiment.scenarios.length;
  if (!expectedRows || view.rows.length !== expectedRows || view.pendingUnits.length ||
      view.rows.some(r => r.verdict === 'INCONCLUSIVE' || r.pairs < view.experiment.attempts || r.excludedPairs > 0)) {
    console.error('Could not evaluate every requested comparison. See the excluded attempts in the report.');
    process.exitCode = 2;
  }
}
main().catch(error => {
  console.error(error.message);
  process.exitCode = 2;
});
