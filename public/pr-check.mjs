#!/usr/bin/env node
// Documentation PR check for CI. Applies a unified diff to a WindTunnel documentation version, runs the same tasks on
// both texts through the server, prints a Markdown report, and exits 1 when any task regressed.
//
//   node pr-check.mjs --url https://your-site.netlify.app --version <versionId> --diff pr.diff \
//        [--models claude,gpt] [--scenarios list-customers,get-customer] [--attempts 1] [--confirm-live] [--out report.md] [--strict-verification]
//
// Without --scenarios, the tasks come from the documentation version you name: the AcmePay set for the sample project, or
// the single task of a bring-your-own-contract project. The script is served by your WindTunnel site at /pr-check.mjs.
// Exit codes: 0 no regression and every comparison evaluated, 1 a task regressed, 2 the check could not evaluate everything.
// --strict-verification adds: 1 for a false pass or new side effect on the head side, 2 when an attempt is unverifiable.
// Failure always takes precedence over incompleteness.
//
// Env: WT_ADMIN_TOKEN is sent as a bearer token. Live models are only used with --confirm-live (billable).
import { readFileSync, writeFileSync } from 'node:fs';

const args = Object.fromEntries(process.argv.slice(2).reduce((acc, a, i, all) => (a.startsWith('--') ? [...acc, [a.slice(2), all[i + 1] && !all[i + 1].startsWith('--') ? all[i + 1] : 'true']] : acc), []));
const base = (args.url ?? 'http://localhost:5173').replace(/\/$/, '');
if (!args.version || !args.diff) {
  console.error('usage: node pr-check.mjs --url <site> --version <versionId> --diff <file> [--models a,b] [--scenarios x,y] [--attempts n] [--confirm-live] [--out file]');
  process.exit(2);
}
const headers = { 'content-type': 'application/json', ...(process.env.WT_ADMIN_TOKEN ? { authorization: `Bearer ${process.env.WT_ADMIN_TOKEN}` } : {}) };
async function call(method, path, body) {
  const res = await fetch(base + path, { method, headers, body: body ? JSON.stringify(body) : undefined });
  const text = await res.text();
  if (!res.ok) throw new Error(`${method} ${path} -> ${res.status} ${text.slice(0, 400)}`);
  return path.endsWith('.md') ? text : JSON.parse(text);
}

/** The tasks that belong to the selected documentation version (not the global AcmePay list). */
async function versionScenarios(versionId) {
  const r = await call('GET', `/api/versions/${encodeURIComponent(versionId)}/scenarios`);
  const slugs = r.scenarios.map((s) => s.slug).slice(0, 6);
  if (slugs.length === 0) throw new Error('This documentation version has no API contract, so there is no task to check. Create it with a contract (Bring your own API) or pass --scenarios.');
  return slugs;
}

async function main() {
  const scenarios = args.scenarios ? args.scenarios.split(',').map((s) => s.trim()).filter(Boolean) : await versionScenarios(args.version);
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

  // --strict-verification (opt-in): independent verification decides. A false pass or a new side effect on the head
  // side is a critical failure (exit 1); an attempt that could not be verified makes the check incomplete (exit 2).
  if (args['strict-verification'] === 'true') {
    const head = view.cells.filter((c) => c.variant === 'head').flatMap((c) => c.traces.map((t) => ({ ...t, modelKey: c.modelKey, scenario: c.scenario })));
    const critical = head.filter((t) => t.falsePass || t.verification === 'VIOLATED' && t.outcome === 'PASS');
    const sideEffects = view.rows.filter((r) => (r.newSideEffectPairs ?? 0) > 0);
    if (critical.length || sideEffects.length) {
      console.error(`\nStrict verification failed: ${critical.map((t) => `${t.modelKey}/${t.scenario} false pass`).concat(sideEffects.map((r) => `${r.modelKey}/${r.scenario} added a side effect`)).join(', ')}`);
      process.exit(1);
    }
    const unverified = head.filter((t) => !t.verification || t.verification === 'LEGACY_UNVERIFIED' || t.verification === 'INSUFFICIENT_EVIDENCE');
    if (unverified.length || view.rows.some((r) => (r.unresolvedPairs ?? 0) > 0)) {
      console.error(`Strict verification incomplete: ${unverified.length} head attempt(s) could not be independently verified.`);
      process.exitCode = 2;
      return;
    }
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
