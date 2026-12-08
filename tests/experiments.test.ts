import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { resetRateLimits } from '../server/api/http.ts';
import { handleApi } from '../server/api/router.ts';
import { getDb, resetDbForTests } from '../server/db/client.ts';
import { ACMEPAY_FLAWED_DOCS } from '../server/sample/acmepay-docs.ts';
import { diverge, apiRequests } from '../shared/divergence.ts';
import { buildRows, efficiencyHeadline, observedScore, experimentIntro, type ExperimentResponse } from '../shared/experiment.ts';

process.env.WT_DB = 'memory';
process.env.WT_LOG_SILENT = '1';
for (const k of ['ANTHROPIC_API_KEY', 'OPENAI_API_KEY', 'GEMINI_API_KEY', 'GOOGLE_API_KEY', 'OPENROUTER_API_KEY', 'OPENROUTER_BASE_URL', 'WT_ADMIN_TOKEN', 'CONTEXT']) delete process.env[k];

const call = (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) =>
  handleApi(new Request(`http://localhost${path}`, { method, headers: { ...(body ? { 'content-type': 'application/json' } : {}), ...headers }, body: body ? JSON.stringify(body) : undefined }));
const j = async <T = any>(r: Response): Promise<T> => (await r.json()) as T; // eslint-disable-line @typescript-eslint/no-explicit-any

async function drain(units: { runId: string; modelRunId: string; scenario: string }[], prefix: string): Promise<void> {
  for (const u of units) {
    const res = await call('POST', prefix, { runId: u.runId, modelRunId: u.modelRunId, scenario: u.scenario });
    expect(res.status, await res.clone().text()).toBe(200);
    await res.text();
  }
}

const lines = ACMEPAY_FLAWED_DOCS.split('\n');
const start = lines.findIndex((l) => l.includes('`GET /v1/clients/{id}`')) + 1;
const fenceEnd = lines.findIndex((l, i) => i + 1 > start && l.startsWith('```') && lines.slice(start, i).some((x) => x.includes('curl')) ) + 1;
const original = lines.slice(start - 1, fenceEnd).join('\n');
const replacement = original.replace(/\/v1\/clients/g, '/v1/customers');

let versionId = '';
let workspaceId = '';

beforeAll(async () => {
  await getDb();
  resetRateLimits();
  const seed = await j(await call('POST', '/api/demo/seed'));
  versionId = seed.versionId;
  workspaceId = seed.workspaceId;
});
afterAll(async () => {
  await resetDbForTests();
});

describe('Test this sentence', () => {
  let expId = '';
  let token = '';
  const body = () => ({ kind: 'sentence', versionId, models: ['doc-follower', 'doc-explorer'], scenarios: ['get-customer'], attempts: 3, replayBudget: 2, sentence: { page: 'acmepay-docs.md', startLine: start, endLine: fenceEnd, replacement }, idempotencyKey: 'sentence-exp-0001' });

  it('refuses an edit that changes nothing', async () => {
    const res = await call('POST', '/api/experiments', { ...body(), idempotencyKey: undefined, sentence: { ...body().sentence, replacement: original } });
    expect(res.status).toBe(400);
    expect((await j(res)).error.code).toBe('NO_CHANGE');
  });
  it('rejects ranges outside the page and oversized spans', async () => {
    expect((await call('POST', '/api/experiments', { ...body(), idempotencyKey: undefined, sentence: { page: 'acmepay-docs.md', startLine: 5, endLine: 4000, replacement: 'x' } })).status).toBe(400);
    expect((await call('POST', '/api/experiments', { ...body(), idempotencyKey: undefined, sentence: { page: 'acmepay-docs.md', startLine: 1, endLine: 60, replacement: 'x' } })).status).toBe(400);
  });
  it('creates an experiment holding task, models and limits fixed, and is idempotent', async () => {
    const res = await call('POST', '/api/experiments', body());
    expect(res.status).toBe(201);
    expId = (await j(res)).id;
    const again = await call('POST', '/api/experiments', body());
    expect(again.status).toBe(200);
    expect((await j(again)).id).toBe(expId);
    const view = await j<ExperimentResponse>(await call('GET', `/api/experiments/${expId}`));
    expect(view.pendingUnits).toHaveLength(2 * 3 * 2); // variants Ã— attempts Ã— models
    expect(view.experiment.label).toBe('SIMULATED');
    expect(view.experiment.originalText).toBe(original);
    expect(view.experiment.baseVersion.number).toBe(1);
    expect(view.experiment.headVersion.number).toBe(2);
  });
  it('cannot be shared before it is complete', async () => {
    const res = await call('POST', `/api/experiments/${expId}/publish`, {});
    expect(res.status).toBe(409);
  });
  it('records real results: the literal follower fails on the stale sentence, the explorer recovers, both succeed after the fix', async () => {
    const view = await j<ExperimentResponse>(await call('GET', `/api/experiments/${expId}`));
    for (const u of view.pendingUnits) await drain([u], `/api/runs/${u.runId}/execute`);
    const done = await j<ExperimentResponse>(await call('GET', `/api/experiments/${expId}`));
    expect(done.pendingUnits).toHaveLength(0);
    const row = (m: string) => done.rows.find((r) => r.modelKey === m)!;
    expect(row('doc-follower').base).toMatchObject({ attempted: 3, completed: 0 });
    expect(row('doc-follower').head).toMatchObject({ attempted: 3, completed: 3 });
    expect(row('doc-follower').verdict).toBe('IMPROVED');
    expect(row('doc-explorer').base).toMatchObject({ attempted: 3, completed: 3 }); // it recovers...
    expect(row('doc-explorer').head).toMatchObject({ attempted: 3, completed: 3 });
    expect(row('doc-explorer').verdict).toBe('NO_DIFFERENCE'); // ...so the final score alone hides the difference
    expect(row('doc-explorer').extraRequests).toBeLessThan(0); // but the edit saved it requests
    expect(done.overall).toBe('IMPROVED');
  });
  it('headlines equal-completion experiments by their request counts instead of "no measurable difference"', async () => {
    const view = await j<ExperimentResponse>(await call('GET', `/api/experiments/${expId}`));
    const explorer = view.cells.filter((c) => c.modelKey === 'doc-explorer');
    expect(efficiencyHeadline(buildRows(explorer, {}))).toBe('The agent still passed. The edit removed one failed request in all three comparisons.');
    const second = structuredClone(explorer).map((c) => ({ ...c, modelKey: 'other-model' }));
    expect(efficiencyHeadline(buildRows([...explorer, ...second], {}))).toBe('Both models still passed. The edit removed one failed request in all six comparisons.');
    // identical request sequences: nothing to report beyond "no difference"
    const same = structuredClone(explorer);
    for (const c of same) if (c.variant === 'head') c.traces = structuredClone(same.find((x) => x.variant === 'base')!.traces);
    expect(efficiencyHeadline(buildRows(same, {}))).toBeNull();
  });  it('scores only matching completed attempts and reports the single observed pair', async () => {
    const view = await j<ExperimentResponse>(await call('GET', `/api/experiments/${expId}`));
    expect(experimentIntro(view.experiment)).toMatch(/Two scripted agents.*three scheduled attempts/);
    const cells = view.cells.filter(c => c.modelKey === 'doc-follower');
    for (const c of cells) {
      c.mode = 'LIVE';
      c.traces[c.variant === 'base' ? 1 : 2]!.outcome = 'INFRA_FAILURE';
    }
    const row = buildRows(cells, {})[0]!;
    expect(row).toMatchObject({ pairs: 1, excludedPairs: 2, matchedBasePasses: 0, matchedHeadPasses: 1 });
    expect(observedScore(row)).toBe('Observed 1/1 vs 0/1 (replacement vs original)');
    cells[0]!.traces[0]!.outcome = 'INFRA_FAILURE';
    expect(buildRows(cells, {})[0]!.verdict).toBe('INCONCLUSIVE');
  });

  it('exits the PR check with code 2 when every provider attempt fails', async () => {
    const view = await j<ExperimentResponse>(await call('GET', `/api/experiments/${expId}`));
    for (const cell of view.cells) for (const tr of cell.traces) tr.outcome = 'INFRA_FAILURE';
    view.rows = buildRows(view.cells, {});
    expect(view.rows.every(r => r.verdict === 'INCONCLUSIVE')).toBe(true);
    const server = createServer((req, res) => {
      res.end(req.method === 'POST' ? JSON.stringify({ id: expId }) : req.url?.endsWith('.md') ? 'Infrastructure failures' : JSON.stringify(view));
    });
    server.listen(0, '127.0.0.1');
    try {
      await once(server, 'listening');
      const address = server.address();
      if (!address || typeof address === 'string') throw new Error('Missing test port');
      const child = spawn(process.execPath, ['public/pr-check.mjs', '--url', `http://127.0.0.1:${address.port}`, '--version', versionId, '--diff', 'README.md', '--scenarios', 'get-customer']);
      expect((await once(child, 'close'))[0]).toBe(2);
    } finally {
      server.close();
    }
  });
  it('aligns traces at the first differing request', async () => {
    const done = await j<ExperimentResponse>(await call('GET', `/api/experiments/${expId}`));
    const trace = (v: 'base' | 'head', m: string) => done.cells.find((c) => c.variant === v && c.modelKey === m)!.traces.find((t) => t.attempt === 1)!;
    const follower = diverge(trace('base', 'doc-follower').calls, trace('head', 'doc-follower').calls);
    expect(follower.kind).toBe('different_action');
    expect(follower.index).toBe(0);
    expect(follower.fields).toContain('path');
    const bad = trace('base', 'doc-follower').calls[0]!;
    expect(bad.url).toContain('/v1/clients/');
    expect(bad.statusCode).toBe(404);
    // The path now exists; the (separate, untouched) auth sentence still costs one 401 before the agent recovers.
    expect(trace('head', 'doc-follower').calls[0]!.statusCode).toBe(401);
    expect(trace('head', 'doc-follower').calls.at(-1)!.statusCode).toBe(200);
    const explorer = diverge(trace('base', 'doc-explorer').calls, trace('head', 'doc-explorer').calls);
    expect(explorer.index).toBe(0);
    expect(apiRequests(trace('base', 'doc-explorer').calls)).toBeGreaterThan(apiRequests(trace('head', 'doc-explorer').calls));
    expect(trace('base', 'doc-explorer').calls.some((c) => c.url?.includes('/v1/customers/'))).toBe(true);
    // Secrets never appear in persisted traces.
    expect(JSON.stringify(done.cells)).not.toContain('sk_test_acme_sandbox_01');
  });
  it('publishes a read-only link that needs no admin token, and unpublishing revokes it', async () => {
    process.env.WT_ADMIN_TOKEN = 'admin-secret-token-123';
    resetRateLimits();
    expect((await call('GET', `/api/experiments/${expId}`)).status).toBe(401);
    const pub = await call('POST', `/api/experiments/${expId}/publish`, {}, { authorization: 'Bearer admin-secret-token-123' });
    expect(pub.status).toBe(200);
    token = (await j(pub)).token;
    const fresh = await call('GET', `/api/public/experiments/${token}`); // no Authorization header
    expect(fresh.status).toBe(200);
    const data = await j<ExperimentResponse>(fresh);
    expect(data.shareToken).toBeUndefined();
    expect(data.experiment.originalText).toBe(original);
    expect(data.cells.every((c) => c.traces.every((t) => t.status === 'DONE'))).toBe(true);
    expect(data.cells.find((c) => c.variant === 'base' && c.modelKey === 'doc-follower')!.traces).toHaveLength(3);
    // The public link is read-only: it cannot reach admin routes.
    expect((await call('POST', `/api/experiments/${expId}/attempt`, {})).status).toBe(401);
    expect((await call('GET', '/api/dashboard')).status).toBe(401);
    expect((await call('GET', '/api/public/experiments/not-a-real-token-0000000')).status).toBe(404);
    const report = await call('GET', `/api/public/experiments/${token}/report.md`);
    expect(await report.text()).toContain('improved');
  });
  it('Run again is separately budgeted, adds attempts, never overwrites recorded results, and stops at the budget', async () => {
    resetRateLimits();
    const before = await j<ExperimentResponse>(await call('GET', `/api/public/experiments/${token}`));
    expect(before.replay).toMatchObject({ budget: 2, used: 0, remaining: 2 });
    // Public callers cannot execute owner runs.
    const ownerRun = before.cells[0]!.traces[0]!;
    const denied = await call('POST', `/api/public/experiments/${token}/execute`, { runId: ownerRun.runId, modelRunId: '00000000-0000-4000-8000-000000000000', scenario: 'get-customer' });
    expect(denied.status).toBe(403);

    for (let i = 1; i <= 2; i++) {
      const r = await call('POST', `/api/public/experiments/${token}/replay`, {});
      expect(r.status).toBe(201);
      const out = await j(r);
      expect(out.pendingUnits).toHaveLength(2 * 2); // variants Ã— models, one attempt
      // Asking again while a replay is pending resumes it without spending budget.
      const resumed = await call('POST', `/api/public/experiments/${token}/replay`, {});
      expect((await j(resumed)).resumed).toBe(true);
      await drain(out.pendingUnits, `/api/public/experiments/${token}/execute`);
    }
    const after = await j<ExperimentResponse>(await call('GET', `/api/public/experiments/${token}`));
    expect(after.replay).toMatchObject({ used: 2, remaining: 0 });
    const cell = after.cells.find((c) => c.variant === 'base' && c.modelKey === 'doc-follower')!;
    expect(cell.traces).toHaveLength(5);
    expect(cell.traces.filter((t) => t.origin === 'owner')).toHaveLength(3);
    expect(cell.traces.filter((t) => t.origin === 'public_replay')).toHaveLength(2);
    expect(after.rows.find((r) => r.modelKey === 'doc-follower')!.head.completed).toBe(5);
    const exhausted = await call('POST', `/api/public/experiments/${token}/replay`, {});
    expect(exhausted.status).toBe(403);
    expect((await j(exhausted)).error.code).toBe('REPLAY_BUDGET_EXHAUSTED');
    delete process.env.WT_ADMIN_TOKEN;
  });
  it('enforces a daily cap on public replays', async () => {
    resetRateLimits();
    const prior = process.env.WT_PUBLIC_REPLAYS_PER_DAY;
    process.env.WT_PUBLIC_REPLAYS_PER_DAY = '0';
    const second = await j(await call('POST', '/api/experiments', { ...body(), idempotencyKey: 'sentence-exp-0002', replayBudget: 5, attempts: 1 }));
    for (const u of (await j<ExperimentResponse>(await call('GET', `/api/experiments/${second.id}`))).pendingUnits) await drain([u], `/api/runs/${u.runId}/execute`);
    const t2 = (await j(await call('POST', `/api/experiments/${second.id}/publish`, {}))).token;
    const r = await call('POST', `/api/public/experiments/${t2}/replay`, {});
    expect(r.status).toBe(429);
    expect((await j(r)).error.code).toBe('DAILY_REPLAY_LIMIT');
    if (prior === undefined) delete process.env.WT_PUBLIC_REPLAYS_PER_DAY;
    else process.env.WT_PUBLIC_REPLAYS_PER_DAY = prior;
    await call('POST', `/api/experiments/${expId}/unpublish`, {});
    expect((await call('GET', `/api/public/experiments/${token}`)).status).toBe(404);
  });
});

describe('Bring your own API contract (weather)', () => {
  let wid = '';
  let vid = '';
  it('offers the demo inputs and lists GET operations from the OpenAPI file', async () => {
    const demo = await j(await call('GET', '/api/demo/weather'));
    const ins = await j(await call('POST', '/api/contracts/inspect', { spec: demo.spec, exampleResponse: demo.exampleResponse }));
    expect(ins.operations.map((o: { key: string }) => o.key)).toEqual(['GET /forecast/{city}']);
    expect(ins.operations[0].auth).toEqual({ kind: 'apiKeyHeader', header: 'X-Skyline-Key' });
    expect(ins.examplePaths).toContain('current.temp');
    expect((await call('POST', '/api/contracts/inspect', { spec: 'hello: world' })).status).toBe(422);
  });
  it('validates the contract inputs', async () => {
    const demo = await j(await call('GET', '/api/demo/weather'));
    const base = { spec: demo.spec, operation: demo.operation, docs: demo.docs, exampleResponse: demo.exampleResponse, task: demo.task, answerFields: demo.answerFields };
    expect((await call('POST', '/api/contracts', { ...base, operation: 'GET /nope' })).status).toBe(422);
    expect((await call('POST', '/api/contracts', { ...base, exampleResponse: '{bad' })).status).toBe(422);
    const bad = await call('POST', '/api/contracts', { ...base, answerFields: [{ key: 'x', path: 'current.nothing' }] });
    expect(bad.status).toBe(400);
    expect((await j(bad)).error.code).toBe('INVALID_ANSWER_FIELDS');
  });
  it('creates a project whose drift is computed against the weather contract, not AcmePay', async () => {
    const r = await j(await call('POST', '/api/demo/weather'));
    wid = r.workspaceId;
    vid = r.versionId;
    const v = await j(await call('GET', `/api/versions/${vid}`));
    const drift = v.version.parsed.drift as { area: string; kind: string; subject: string }[];
    expect(drift.length).toBeGreaterThanOrEqual(3);
    expect(drift.every((d) => !/acmepay|customers|payments|clients/i.test(d.subject))).toBe(true);
    expect(drift.find((d) => d.area === 'auth')).toMatchObject({ kind: 'STALE' });
    expect(drift.find((d) => d.area === 'endpoint')).toMatchObject({ kind: 'STALE', subject: 'GET /v1/forecast/{city}' });
    expect(drift.find((d) => d.area === 'param')).toMatchObject({ kind: 'STALE', subject: 'GET /v1/forecast/{city}#unit' });
  });
  it('importing documentation without a contract yields no AcmePay findings and refuses to run', async () => {
    const demo = await j(await call('GET', '/api/demo/weather'));
    const ing = await j(await call('POST', '/api/ingest', { name: 'Weather docs only', inputs: [{ kind: 'paste', content: demo.docs }] }));
    expect(ing.drift).toBe(0);
    const ws = await j(await call('GET', `/api/workspaces/${ing.workspaceId}`));
    expect(ws.contractKind).toBe('none');
    const run = await call('POST', '/api/runs', { versionId: ing.versionId, models: ['doc-follower'], scenarios: ['list-customers'] });
    expect(run.status).toBe(409);
    expect((await j(run)).error.code).toBe('NO_CONTRACT');
  });
  it('executes against the local sandbox: wrong docs fail, repaired docs succeed (validated path, params and headers)', async () => {
    resetRateLimits();
    const make = async (versionId: string, key: string) => {
      const { run } = await j(await call('POST', '/api/runs', { versionId, models: ['doc-follower'], scenarios: ['custom-task'], idempotencyKey: key }));
      const d = await j(await call('GET', `/api/runs/${run.id}`));
      await drain(d.run.execution_order.map((u: { modelRunId: string; scenario: string }) => ({ runId: run.id, ...u })), `/api/runs/${run.id}/execute`);
      return j(await call('GET', `/api/runs/${run.id}`));
    };
    const before = await make(vid, 'weather-baseline-1');
    expect(before.units[0].outcome).toBe('FAIL');
    const trace = await j(await call('GET', `/api/metrics/${before.units[0].id}/trace`));
    expect(trace.toolCalls[0].url).toContain('/v1/forecasts/Lisbon');
    expect(trace.toolCalls[0].statusCode).toBe(404);
    const f = trace.findings.find((x: { category: string }) => x.category === 'INVENTED_ENDPOINT');
    expect(f.attribution).toBe('DOC_DEFECT');
    expect(f.evidence[0].quote).toContain('forecasts');

    const sug = await j(await call('POST', `/api/versions/${vid}/patches/suggest`, {}));
    expect(sug.patches.length).toBeGreaterThanOrEqual(3);
    await call('POST', `/api/versions/${vid}/patches/decide-all`, { decision: 'ACCEPTED' });
    const applied = await j(await call('POST', `/api/versions/${vid}/patches/apply`, { note: 'Fix weather docs' }));
    const fixed = await j(await call('GET', `/api/versions/${applied.versionId}`));
    expect(fixed.version.pages[0].content).toContain('/v1/forecast/{city}');
    expect(fixed.version.pages[0].content).toContain('X-Skyline-Key');
    expect(fixed.version.pages[0].content).toContain('units');
    expect(fixed.version.parsed.drift).toHaveLength(0);
    const after = await make(applied.versionId, 'weather-repaired-1');
    expect(after.units[0].outcome).toBe('PASS');
    expect(after.units[0].final_answer).toEqual({ current_temp: 18.5, first_day_high: 21 });
    expect(wid).toBeTruthy();
  });
});

describe('Documentation PR check', () => {
  it('reports a recovery and a regression with changed lines, affected tasks and trace links', async () => {
    resetRateLimits();
    const ex = await j(await call('GET', '/api/demo/pr-example'));
    const slugs = ['list-customers', 'get-customer', 'create-payment', 'create-customer-validation'];
    const created = await call('POST', '/api/experiments', { kind: 'pr', versionId, models: ['doc-follower'], scenarios: slugs, attempts: 1, replayBudget: 0, diff: ex.pr.diff, idempotencyKey: 'pr-check-0001' });
    expect(created.status, await created.clone().text()).toBe(201);
    const id = (await j(created)).id;
    const v = await j<ExperimentResponse>(await call('GET', `/api/experiments/${id}`));
    for (const u of v.pendingUnits) await drain([u], `/api/runs/${u.runId}/execute`);
    const r = await j<ExperimentResponse>(await call('GET', `/api/experiments/${id}`));
    expect(r.experiment.kind).toBe('pr');
    expect(r.experiment.changedLines!.length).toBeGreaterThanOrEqual(2);
    const row = (s: string) => r.rows.find((x) => x.scenario === s)!;
    expect(row('get-customer').verdict).toBe('IMPROVED');
    expect(row('create-payment').verdict).toBe('REGRESSED');
    expect(row('list-customers').verdict).toBe('NO_DIFFERENCE');
    expect(r.overall).toBe('MIXED');
    expect(r.affected['get-customer']!.touchesChange).toBe(true);
    expect(r.affected['get-customer']!.lines.some((l) => l.startsWith('acmepay-docs.md:'))).toBe(true);
    expect(r.affected['create-payment']!.touchesChange).toBe(true);
    expect(r.affected['list-customers']!.touchesChange).toBe(false);
    const reg = r.cells.find((c) => c.variant === 'head' && c.scenario === 'create-payment')!.traces[0]!;
    expect(reg.calls[0]!.url).toContain('/v1/payment');
    expect(reg.findings.some((f) => f.category === 'INVENTED_ENDPOINT')).toBe(true);
    const md = await (await call('GET', `/api/experiments/${id}/report.md`)).text();
    expect(md).toContain('regressed');
    expect(md).toContain('improved');
    expect(md).toContain('acmepay-docs.md:');
  });
  it('rejects diffs that do not apply, are empty, or target unknown pages', async () => {
    const base = { kind: 'pr', versionId, models: ['doc-follower'], scenarios: ['list-customers'], attempts: 1, replayBudget: 0 };
    const empty = await call('POST', '/api/experiments', { ...base, diff: 'not a diff' });
    expect(empty.status).toBe(400);
    const conflict = await call('POST', '/api/experiments', { ...base, diff: '--- a/acmepay-docs.md\n+++ b/acmepay-docs.md\n@@ -1,2 +1,2 @@\n-# Totally different\n+# Other\n text\n' });
    expect(conflict.status).toBe(409);
    expect((await j(conflict)).error.code).toBe('DIFF_CONFLICT');
    const page = await call('POST', '/api/experiments', { ...base, diff: '--- a/other.md\n+++ b/other.md\n@@ -1 +1 @@\n-x\n+y\n' });
    expect([409, 422]).toContain(page.status);
    void workspaceId;
  });
});
