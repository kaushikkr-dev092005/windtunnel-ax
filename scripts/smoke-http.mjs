// End-to-end smoke test over real HTTP against a running dev server or deployed site.
// Uses only the SIMULATED scripted agent (no credentials, no cost).
// Usage: node scripts/smoke-http.mjs [baseUrl]   (WT_ADMIN_TOKEN env var is sent if set)
const base = process.argv[2] ?? 'http://localhost:5173';
const headers = { 'content-type': 'application/json', ...(process.env.WT_ADMIN_TOKEN ? { authorization: `Bearer ${process.env.WT_ADMIN_TOKEN}` } : {}) };
const call = async (method, path, body) => {
  const res = await fetch(base + path, { method, headers, body: body ? JSON.stringify(body) : undefined });
  const text = await res.text();
  let json;
  try { json = JSON.parse(text); } catch { json = text; }
  if (!res.ok) throw new Error(`${method} ${path} -> ${res.status} ${text.slice(0, 300)}`);
  return json;
};
const must = (cond, msg) => { if (!cond) { console.error('FAIL:', msg); process.exit(1); } console.log('ok  ', msg); };

async function runAll(runId) {
  const { run } = await call('GET', `/api/runs/${runId}`);
  let streamed = 0;
  for (const u of run.execution_order) {
    const res = await fetch(`${base}/api/runs/${runId}/execute`, { method: 'POST', headers, body: JSON.stringify({ modelRunId: u.modelRunId, scenario: u.scenario }) });
    if (!res.ok) throw new Error(`execute ${res.status} ${await res.text()}`);
    const ctype = res.headers.get('content-type') ?? '';
    must(ctype.includes('text/event-stream'), `SSE content-type for ${u.scenario}`) ;
    const text = await res.text();
    streamed += (text.match(/data: /g) ?? []).length;
  }
  return streamed;
}

const health = await call('GET', '/api/health');
must(health.ok, `health ok (${health.db.description})`);
// Fresh project every time so the script is re-runnable: ingest the demo documentation text as a new workspace.
const demo = await call('POST', '/api/demo/seed');
const demoDoc = (await call('GET', `/api/versions/${demo.versionId}`)).version.pages[0];
const ing = await call('POST', '/api/ingest', { name: `Smoke ${Date.now()}`, inputs: [{ kind: 'file', name: demoDoc.name, content: demoDoc.content }] });
const seed = { versionId: ing.versionId };
const scenarios = (await call('GET', '/api/scenarios')).scenarios.map((s) => s.slug);
const key = () => `smoke-${Math.random().toString(36).slice(2)}-${Date.now()}`;
const r1 = (await call('POST', '/api/runs', { versionId: seed.versionId, models: ['doc-follower'], scenarios, idempotencyKey: key() })).run;
const events = await runAll(r1.id);
must(events > 10, `streamed ${events} SSE events for baseline`);
const base1 = (await call('GET', `/api/runs/${r1.id}`)).run;
must(base1.status === 'COMPLETED', `baseline status ${base1.status}`);
console.log(`baseline: ${base1.aggregates.passed}/${base1.aggregates.attempted} (${(base1.aggregates.successRate * 100).toFixed(1)}%)`);
const heat = await call('GET', `/api/runs/${r1.id}/heatmap?rows=scenario`);
must(heat.cells.length === scenarios.length, 'heatmap built from persisted data');

const sug = await call('POST', `/api/versions/${seed.versionId}/patches/suggest`, {});
await call('POST', `/api/versions/${seed.versionId}/patches/decide-all`, { decision: 'ACCEPTED' });
const v2 = await call('POST', `/api/versions/${seed.versionId}/patches/apply`, { note: 'smoke repair' }).catch(async (e) => { if (String(e).includes('NO_CHANGES')) return null; throw e; });
const versionId = v2?.versionId ?? seed.versionId;
const r2 = (await call('POST', '/api/runs', { versionId, models: ['doc-follower'], scenarios, idempotencyKey: key() })).run;
await runAll(r2.id);
const head = (await call('GET', `/api/runs/${r2.id}`)).run;
console.log(`repaired: ${head.aggregates.passed}/${head.aggregates.attempted} (${(head.aggregates.successRate * 100).toFixed(1)}%)`);
const cmp = await call('GET', `/api/compare?base=${r1.id}&head=${r2.id}`);
must(cmp.comparable, 'runs comparable');
console.log(`delta: ${(cmp.paired.delta * 100).toFixed(1)} pts, fixed ${cmp.transitions.filter((t) => t.kind === 'FIXED').length}, regressions ${cmp.transitions.filter((t) => t.kind === 'REGRESSED').length}`);
must(cmp.paired.headSuccessRate >= cmp.paired.baseSuccessRate, 'repair did not reduce success');
console.log('SMOKE OK', { baseline: r1.id, repaired: r2.id });
