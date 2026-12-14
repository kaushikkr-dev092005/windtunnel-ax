import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { handleApi } from '../server/api/router.ts';
import { resetRateLimits } from '../server/api/http.ts';
import { getDb, resetDbForTests } from '../server/db/client.ts';
import { SCENARIOS } from '../server/sandbox/scenarios.ts';

process.env.WT_DB = 'memory';
process.env.WT_LOG_SILENT = '1';
for (const k of ['ANTHROPIC_API_KEY', 'OPENAI_API_KEY', 'GEMINI_API_KEY', 'GOOGLE_API_KEY', 'OPENROUTER_API_KEY', 'OPENROUTER_BASE_URL', 'WT_ADMIN_TOKEN']) delete process.env[k];

const call = async (method: string, path: string, body?: unknown) => {
  const res = await handleApi(new Request(`http://localhost${path}`, { method, headers: body ? { 'content-type': 'application/json' } : {}, body: body ? JSON.stringify(body) : undefined }));
  return res;
};
const jsonOf = async <T = any>(res: Response): Promise<T> => (await res.json()) as T; // eslint-disable-line @typescript-eslint/no-explicit-any

async function readSse(res: Response): Promise<any[]> { // eslint-disable-line @typescript-eslint/no-explicit-any
  const text = await res.text();
  return text.split('\n\n').filter((b) => b.startsWith('data: ')).map((b) => JSON.parse(b.slice(6)));
}

async function runAll(runId: string): Promise<void> {
  const detail = await jsonOf(await call('GET', `/api/runs/${runId}`));
  const order = detail.run.execution_order as { modelRunId: string; scenario: string }[];
  for (const u of order) {
    const res = await call('POST', `/api/runs/${runId}/execute`, { modelRunId: u.modelRunId, scenario: u.scenario });
    expect(res.status).toBe(200);
    const events = await readSse(res);
    expect(events.at(-1)?.type).toBe('done');
    expect(events.some((e) => e.type === 'unit_finished')).toBe(true);
  }
}

describe('end-to-end: ingest → run → investigate → repair → rerun → compare (SIMULATED agent)', () => {
  let workspaceId = '';
  let v1 = '';
  let v2 = '';
  let run1 = '';
  let run2 = '';

  beforeAll(async () => {
    await getDb();
    resetRateLimits();
  });
  afterAll(async () => {
    await resetDbForTests();
  });

  it('reports health with a migrated schema', async () => {
    const h = await jsonOf(await call('GET', '/api/health'));
    expect(h.ok).toBe(true);
    expect(h.db.driver).toBe(process.env.WT_DATABASE_URL ? 'postgres' : 'pglite');
  });

  it('seeds the labelled demo project and is idempotent', async () => {
    const a = await jsonOf(await call('POST', '/api/demo/seed'));
    expect(a.created).toBe(true);
    workspaceId = a.workspaceId;
    v1 = a.versionId;
    const b = await jsonOf(await call('POST', '/api/demo/seed'));
    expect(b.created).toBe(false);
    expect(b.versionId).toBe(v1);
    const v = await jsonOf(await call('GET', `/api/versions/${v1}`));
    expect(v.version.parsed.summary.endpoints).toBeGreaterThanOrEqual(5);
    expect(v.version.parsed.drift.length).toBeGreaterThan(4);
    expect(v.passages.length).toBeGreaterThan(5);
  });

  it('marks unconfigured live models unavailable and refuses to fake them', async () => {
    const s = await jsonOf(await call('GET', '/api/settings'));
    const live = s.models.filter((m: { mode: string }) => m.mode === 'LIVE');
    expect(live).toHaveLength(6);
    expect(live.every((m: { status: string }) => m.status === 'UNAVAILABLE')).toBe(true);
    const res = await call('POST', '/api/runs', { versionId: v1, models: ['claude', 'gpt'], scenarios: ['list-customers'] });
    expect(res.status).toBe(409);
    expect((await jsonOf(res)).error.code).toBe('NO_AVAILABLE_MODELS');
  });

  it('creates a SIMULATED run, rejecting a duplicate while it is active', async () => {
    const body = { versionId: v1, models: ['claude', 'doc-follower'], scenarios: SCENARIOS.map((s) => s.slug), idempotencyKey: 'baseline-run-0001' };
    const res = await call('POST', '/api/runs', body);
    expect(res.status).toBe(201);
    const { run } = await jsonOf(res);
    run1 = run.id;
    expect(run.label).toBe('MIXED'); // claude is requested (unavailable) + a simulated agent
    // Same idempotency key returns the same run.
    const again = await call('POST', '/api/runs', body);
    expect(again.status).toBe(200);
    expect((await jsonOf(again)).run.id).toBe(run1);
    // A different key with identical content is a duplicate of an active run.
    const dup = await call('POST', '/api/runs', { ...body, idempotencyKey: 'another-key-0002' });
    expect(dup.status).toBe(409);
    expect((await jsonOf(dup)).error.code).toBe('DUPLICATE_RUN');
  });

  it('executes every unit once, streams events, and rejects re-execution', async () => {
    await runAll(run1);
    const detail = await jsonOf(await call('GET', `/api/runs/${run1}`));
    expect(['PARTIAL']).toContain(detail.run.status); // claude was unavailable
    const first = detail.run.execution_order[0];
    const dup = await call('POST', `/api/runs/${run1}/execute`, { modelRunId: first.modelRunId, scenario: first.scenario });
    expect(dup.status).toBe(409);
  });

  it('records unavailable models as unavailable, never as successes', async () => {
    const detail = await jsonOf(await call('GET', `/api/runs/${run1}`));
    const claudeUnits = detail.units.filter((u: { model_key: string }) => u.model_key === 'claude');
    expect(claudeUnits.length).toBe(SCENARIOS.length);
    expect(claudeUnits.every((u: { outcome: string }) => u.outcome === 'NOT_RUN')).toBe(true);
    const mr = detail.modelRuns.find((m: { model_key: string }) => m.model_key === 'claude');
    expect(mr.status).toBe('UNAVAILABLE');
    expect(detail.run.aggregates.perModel.claude.attempted).toBe(0);
  });

  it('persists baseline results derived from real sandbox executions', async () => {
    const detail = await jsonOf(await call('GET', `/api/runs/${run1}`));
    const agg = detail.run.aggregates;
    expect(agg.attempted).toBe(SCENARIOS.length);
    expect(agg.passed).toBe(3);
    expect(agg.successRate).toBeCloseTo(0.5);
  });

  it('builds the heatmap from persisted data in all three row modes', async () => {
    for (const rows of ['scenario', 'endpoint', 'section']) {
      const h = await jsonOf(await call('GET', `/api/runs/${run1}/heatmap?rows=${rows}`));
      expect(h.rows.length).toBeGreaterThan(0);
      expect(h.columns.map((c: { key: string }) => c.key)).toContain('doc-follower');
      const unavailable = h.cells.filter((c: { modelKey: string }) => c.modelKey === 'claude');
      expect(unavailable.every((c: { unavailable: boolean; status: string }) => c.unavailable && c.status === 'NOT_RUN')).toBe(true);
    }
    const h = await jsonOf(await call('GET', `/api/runs/${run1}/heatmap?rows=scenario`));
    const cell = h.cells.find((c: { rowId: string; modelKey: string }) => c.rowId === 'get-customer' && c.modelKey === 'doc-follower');
    expect(cell.status).toBe('FAIL');
    expect(cell.docDefect).toBe(true);
  });

  it('exposes real traces, assertions and documentation evidence for a failure', async () => {
    const h = await jsonOf(await call('GET', `/api/runs/${run1}/heatmap?rows=scenario`));
    const cell = h.cells.find((c: { rowId: string; modelKey: string }) => c.rowId === 'get-customer' && c.modelKey === 'doc-follower');
    const trace = await jsonOf(await call('GET', `/api/metrics/${cell.metricIds[0]}/trace`));
    const bad = trace.toolCalls.find((t: { statusCode: number }) => t.statusCode === 404);
    expect(bad.request.url).toContain('/v1/clients/cus_007');
    expect(bad.response.body.error.code).toBe('route_not_found');
    expect(trace.metric.outcome).toBe('FAIL');
    const f = trace.findings.find((x: { category: string }) => x.category === 'INVENTED_ENDPOINT');
    expect(f.attribution).toBe('DOC_DEFECT');
    expect(f.rootCauseCategory).toBe('STALE_DOCUMENTATION');
    expect(f.evidence.length).toBeGreaterThan(0);
    expect(f.evidence[0].quote).toContain('/v1/clients');
    expect(f.confidence).toBeGreaterThan(0.8);
    expect(f.suggestedFix).toContain('/v1/customers/{id}');
    // Secrets are redacted in the persisted trace.
    expect(JSON.stringify(trace.toolCalls)).not.toContain('sk_test_acme_sandbox_01');
  });

  it('filters findings by category and attribution', async () => {
    const all = await jsonOf(await call('GET', `/api/findings?runId=${run1}`));
    expect(all.findings.length).toBeGreaterThan(5);
    const auth = await jsonOf(await call('GET', `/api/findings?runId=${run1}&category=INCORRECT_AUTHENTICATION`));
    expect(auth.findings.length).toBeGreaterThan(0);
    expect(auth.findings.every((f: { category: string }) => f.category === 'INCORRECT_AUTHENTICATION')).toBe(true);
    const stale = await jsonOf(await call('GET', `/api/findings?runId=${run1}&category=STALE_DOCUMENTATION`));
    expect(stale.findings.length).toBeGreaterThan(0);
  });

  it('proposes patches, lets the reviewer reject one, and saves an immutable new version', async () => {
    const sug = await jsonOf(await call('POST', `/api/versions/${v1}/patches/suggest`));
    const patches = sug.patches as { id: string; drift_id: string; finding_ids: string[]; kind: string }[];
    expect(patches.length).toBeGreaterThan(5);
    expect(patches.some((p) => p.finding_ids.length > 0)).toBe(true); // linked to real failures
    // Idempotent
    const again = await jsonOf(await call('POST', `/api/versions/${v1}/patches/suggest`));
    expect(again.patches.length).toBe(patches.length);
    // Reject the optional "document a missing endpoint" patch, accept the rest.
    for (const p of patches) {
      const insert = p.kind === 'insert_after' && /payments/.test(JSON.stringify(p));
      const res = await call('POST', `/api/patches/${p.id}/decision`, { decision: insert ? 'REJECTED' : 'ACCEPTED' });
      expect(res.status).toBe(200);
    }
    const apply = await call('POST', `/api/versions/${v1}/patches/apply`, { note: 'Fix auth, pagination, endpoint and currency docs' });
    expect(apply.status).toBe(201);
    const out = await jsonOf(apply);
    v2 = out.versionId;
    expect(out.versionNumber).toBe(2);
    const old = await jsonOf(await call('GET', `/api/versions/${v1}`));
    expect(old.version.pages[0].content).toContain('X-API-Key'); // original preserved
    const neu = await jsonOf(await call('GET', `/api/versions/${v2}`));
    expect(neu.version.pages[0].content).toContain('Authorization: Bearer');
    expect(neu.version.parent_version_id).toBe(v1);
    const noChange = await call('POST', `/api/versions/${v2}/edit`, { pages: [{ name: neu.version.pages[0].name, content: neu.version.pages[0].content }], note: 'noop' });
    expect(noChange.status).toBe(409);
    expect((await jsonOf(noChange)).error.code).toBe('NO_CHANGES');
  });

  it('reruns the same scenarios on the new version and compares fairly', async () => {
    const res = await call('POST', '/api/runs', { versionId: v2, models: ['claude', 'doc-follower'], scenarios: SCENARIOS.map((s) => s.slug), idempotencyKey: 'repaired-run-0003' });
    expect(res.status).toBe(201);
    run2 = (await jsonOf(res)).run.id;
    await runAll(run2);
    const cmp = await jsonOf(await call('GET', `/api/compare?base=${run1}&head=${run2}`));
    expect(cmp.comparable).toBe(true);
    expect(cmp.paired.units).toBe(SCENARIOS.length);
    expect(cmp.paired.baseSuccessRate).toBeCloseTo(0.5);
    expect(cmp.paired.headSuccessRate).toBeCloseTo(1);
    expect(cmp.paired.delta).toBeCloseTo(0.5);
    expect(cmp.transitions.filter((t: { kind: string }) => t.kind === 'FIXED')).toHaveLength(3);
    expect(cmp.transitions.filter((t: { kind: string }) => t.kind === 'REGRESSED')).toHaveLength(0);
    expect(cmp.findings.reduction).toBeGreaterThan(0);
    expect(cmp.base.versionNumber).toBe(1);
    expect(cmp.head.versionNumber).toBe(2);
  });

  it('keeps an audit trail of edits and evaluation launches', async () => {
    const a = await jsonOf(await call('GET', `/api/audit?workspaceId=${workspaceId}`));
    const actions = a.entries.map((e: { action: string }) => e.action);
    expect(actions).toContain('evaluation.created');
    expect(actions).toContain('patches.applied');
    expect(actions).toContain('patch.rejected');
  });
});
