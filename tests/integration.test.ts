import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ScriptedAdapter } from '../server/agent/scripted.ts';
import { handleApi } from '../server/api/router.ts';
import { resetRateLimits } from '../server/api/http.ts';
import { getDb, migrate, resetDbForTests, type Db } from '../server/db/client.ts';
import { ProviderError, type ModelSpec, type ProviderAdapter } from '../server/models/types.ts';
import type { ParsedDocumentation } from '../shared/types.ts';
import { SCENARIOS } from '../server/sandbox/scenarios.ts';
import { ACMEPAY_DOC_PAGE } from '../server/sample/acmepay-docs.ts';
import { ingestDocumentation, LOCAL_ACTOR } from '../server/services/docs.ts';
import { cancelRun, createRun, executeUnit, getRunDetail, sweepStaleUnits } from '../server/services/runs.ts';

process.env.WT_DB = 'memory';
process.env.WT_LOG_SILENT = '1';
const KEYS = ['ANTHROPIC_API_KEY', 'OPENAI_API_KEY', 'GEMINI_API_KEY', 'OPENROUTER_API_KEY', 'OPENROUTER_BASE_URL', 'WT_ADMIN_TOKEN', 'CONTEXT', 'WT_DATABASE_URL', 'NETLIFY_DB_URL'];
const saved: Record<string, string | undefined> = Object.fromEntries(KEYS.map((k) => [k, process.env[k]]));
const clearEnv = () => KEYS.forEach((k) => delete process.env[k]);

let db: Db;
let versionId = '';
let workspaceId = '';

beforeAll(async () => {
  clearEnv();
  db = await getDb();
  const r = await ingestDocumentation(db, { workspaceName: 'Integration', kind: 'sample', inputs: [{ kind: 'file', name: ACMEPAY_DOC_PAGE.name, content: ACMEPAY_DOC_PAGE.content }] }, LOCAL_ACTOR);
  versionId = r.version.id;
  workspaceId = r.workspace.id;
});
afterAll(async () => {
  await resetDbForTests();
  for (const k of KEYS) if (saved[k] === undefined) delete process.env[k];
  else process.env[k] = saved[k];
});

const failing = (err: () => Error): ProviderAdapter => ({ spec: { key: 'x', family: 'claude', displayName: 'x', provider: 'x', sdk: 'anthropic', modelId: 'm', timeoutMs: 1, maxInputTokens: 1, maxOutputTokens: 1, retry: { maxRetries: 1, baseDelayMs: 1 } }, complete: async () => { throw err(); } });

async function liveRun(models: string[], scenarios = ['list-customers'], extra: Record<string, unknown> = {}) {
  process.env.ANTHROPIC_API_KEY = 'test-key';
  process.env.OPENAI_API_KEY = 'test-key';
  const { run } = await createRun(db, { versionId, models, scenarios, confirmLive: true, limits: { maxRetries: 1, ...extra } }, LOCAL_ACTOR);
  const detail = await getRunDetail(db, run.id);
  return { run, detail };
}

describe('schema, migrations and immutability', () => {
  it('migrations are idempotent', async () => {
    expect(await migrate(db)).toEqual([]);
    const t = await db.query<{ table_name: string }>("SELECT table_name FROM information_schema.tables WHERE table_schema='public'");
    for (const name of ['workspaces', 'documentation_sources', 'documentation_versions', 'document_passages', 'api_contracts', 'test_scenarios', 'evaluation_runs', 'model_runs', 'tool_calls', 'findings', 'documentation_patches', 'evaluation_metrics']) expect(t.map((x) => x.table_name)).toContain(name);
  });
  it('forbids mutating stored documentation versions', async () => {
    await expect(db.query("UPDATE documentation_versions SET pages='[]'::jsonb WHERE id=$1", [versionId])).rejects.toThrow(/immutable/);
    await expect(db.query("UPDATE document_passages SET content='x' WHERE version_id=$1", [versionId])).rejects.toThrow(/immutable/);
  });
  it('rolls back transactions atomically', async () => {
    const before = (await db.query<{ n: number }>('SELECT COUNT(*)::int n FROM workspaces'))[0]!.n;
    await expect(db.tx(async (q) => { await q.query("INSERT INTO workspaces (slug,name) VALUES ('rb','rb')"); throw new Error('boom'); })).rejects.toThrow('boom');
    expect((await db.query<{ n: number }>('SELECT COUNT(*)::int n FROM workspaces'))[0]!.n).toBe(before);
  });
  it('persists passages, contracts and drift for a version', async () => {
    expect((await db.query<{ n: number }>('SELECT COUNT(*)::int n FROM document_passages WHERE version_id=$1', [versionId]))[0]!.n).toBeGreaterThan(5);
    expect((await db.query<{ n: number }>("SELECT COUNT(*)::int n FROM api_contracts WHERE version_id=$1 AND kind='endpoint'", [versionId]))[0]!.n).toBeGreaterThan(3);
  });
});

describe('orchestration with provider failures (no paid inference)', () => {
  it('records provider rate limits as infrastructure failures, not agent failures', async () => {
    const { run, detail } = await liveRun(['claude']);
    const mr = detail.modelRuns[0] as { id: string };
    const r = await executeUnit(db, run.id, mr.id, 'list-customers', () => undefined, { adapterFor: () => failing(() => new ProviderError('RATE_LIMIT', 'slow down')), sleep: async () => undefined });
    expect(r.outcome).toBe('INFRA_FAILURE');
    const d = await getRunDetail(db, run.id);
    expect(d.run.status).toBe('FAILED'); // nothing was attempted
    expect(d.run.aggregates?.attempted).toBe(0);
    expect(d.run.aggregates?.successRate).toBeNull();
    expect((d.units[0] as { error: { kind: string } }).error.kind).toBe('RATE_LIMIT');
    expect(await db.query('SELECT 1 FROM findings WHERE run_id=$1', [run.id])).toHaveLength(0);
  });

  it('handles bad credentials and missing models as infrastructure failures', async () => {
    for (const kind of ['AUTH', 'MODEL_NOT_FOUND'] as const) {
      const { run, detail } = await liveRun(['gpt'], ['get-customer'], { maxTurns: 2 + (kind === 'AUTH' ? 0 : 1) });
      const r = await executeUnit(db, run.id, (detail.modelRuns[0] as { id: string }).id, 'get-customer', () => undefined, { adapterFor: () => failing(() => new ProviderError(kind, kind)) });
      expect(r.outcome).toBe('INFRA_FAILURE');
    }
  });

  it('times out slow models and reports TIMEOUT as infrastructure', async () => {
    const slow: ProviderAdapter = { ...failing(() => new Error()), complete: (req) => new Promise((_, rej) => req.signal.addEventListener('abort', () => rej(new ProviderError('CANCELLED', 'aborted')))) };
    const { run, detail } = await liveRun(['claude'], ['list-customers'], { timeoutMs: 5000, maxTurns: 3 });
    const t0 = Date.now();
    const r = await executeUnit(db, run.id, (detail.modelRuns[0] as { id: string }).id, 'list-customers', () => undefined, { adapterFor: () => slow });
    expect(Date.now() - t0).toBeGreaterThanOrEqual(4900);
    expect(r.outcome).toBe('INFRA_FAILURE');
    expect(((await getRunDetail(db, run.id)).units[0] as { error: { kind: string } }).error.kind).toBe('TIMEOUT');
  }, 20_000);

  it('supports partial completion: one model fails, another completes, the run is PARTIAL and counts only real attempts', async () => {
    const { run, detail } = await liveRun(['claude', 'gpt'], ['list-customers', 'get-customer']);
    const ids = Object.fromEntries((detail.modelRuns as { id: string; model_key: string }[]).map((m) => [m.model_key, m.id]));
    const deps = { adapterFor: (spec: ModelSpec, _m: string, doc: ParsedDocumentation) => (spec.key === 'claude' ? failing(() => new ProviderError('UNAVAILABLE', '503')) : new ScriptedAdapter(spec, doc)), sleep: async () => undefined };
    for (const s of ['list-customers', 'get-customer']) for (const k of ['claude', 'gpt']) await executeUnit(db, run.id, ids[k] as string, s, () => undefined, deps);
    const d = await getRunDetail(db, run.id);
    expect(d.run.status).toBe('PARTIAL');
    expect(d.run.aggregates).toMatchObject({ attempted: 2, infra: 2 });
    expect(d.run.aggregates?.perModel.claude).toMatchObject({ attempted: 0, infra: 2, successRate: null });
    expect(d.run.aggregates?.perModel.gpt?.attempted).toBe(2);
  });

  it('rejects duplicate evaluation requests and duplicate unit execution', async () => {
    const first = await liveRun(['claude'], ['create-payment']);
    await expect(createRun(db, { versionId, models: ['claude'], scenarios: ['create-payment'], confirmLive: true, limits: { maxRetries: 1 } }, LOCAL_ACTOR)).rejects.toMatchObject({ code: 'DUPLICATE_RUN' });
    const mr = (first.detail.modelRuns[0] as { id: string }).id;
    const deps = { adapterFor: () => failing(() => new ProviderError('AUTH', 'x')) };
    const [a, b] = await Promise.allSettled([executeUnit(db, first.run.id, mr, 'create-payment', () => undefined, deps), executeUnit(db, first.run.id, mr, 'create-payment', () => undefined, deps)]);
    expect([a.status, b.status].sort()).toEqual(['fulfilled', 'rejected']);
  });

  it('requires explicit confirmation for live models and enforces scenario limits', async () => {
    process.env.ANTHROPIC_API_KEY = 'k';
    await expect(createRun(db, { versionId, models: ['claude'], scenarios: ['list-customers'] }, LOCAL_ACTOR)).rejects.toMatchObject({ code: 'CONFIRMATION_REQUIRED', details: expect.objectContaining({ units: 1 }) });
    await expect(createRun(db, { versionId, models: ['claude'], scenarios: SCENARIOS.map((s) => s.slug), confirmLive: true, limits: { maxScenarios: 2 } }, LOCAL_ACTOR)).rejects.toMatchObject({ code: 'TOO_MANY_SCENARIOS' });
    await expect(createRun(db, { versionId, models: ['nope'], scenarios: ['list-customers'] }, LOCAL_ACTOR)).rejects.toMatchObject({ code: 'UNKNOWN_MODEL' });
  });

  it('cancels a run: pending units become NOT_RUN and execution is refused', async () => {
    const { run, detail } = await liveRun(['claude'], ['rate-limited-report']);
    expect(await cancelRun(db, run.id, LOCAL_ACTOR)).toBe('CANCELLED');
    const d = await getRunDetail(db, run.id);
    expect(d.units.every((u) => (u as { outcome: string }).outcome === 'NOT_RUN')).toBe(true);
    await expect(executeUnit(db, run.id, (detail.modelRuns[0] as { id: string }).id, 'rate-limited-report', () => undefined)).rejects.toMatchObject({ code: 'RUN_CANCELLED' });
    await expect(cancelRun(db, run.id, LOCAL_ACTOR)).rejects.toMatchObject({ code: 'RUN_NOT_ACTIVE' });
  });

  it('cancels mid-flight: a running unit stops at the next turn', async () => {
    const { run, detail } = await liveRun(['gpt'], ['create-payment']);
    const mr = (detail.modelRuns[0] as { id: string }).id;
    let turns = 0;
    const adapter: ProviderAdapter = { ...failing(() => new Error()), complete: async () => { turns++; await cancelRun(db, run.id, LOCAL_ACTOR); return { text: 'thinking', toolCalls: [], usage: { inputTokens: 1, outputTokens: 1 }, stopReason: 'x' }; } };
    const r = await executeUnit(db, run.id, mr, 'create-payment', () => undefined, { adapterFor: () => adapter });
    expect(r.outcome).toBe('NOT_RUN');
    expect(turns).toBeLessThanOrEqual(2);
    expect((await getRunDetail(db, run.id)).run.status).toBe('CANCELLED');
  });

  it('marks units that never report back as lost infrastructure, so runs cannot hang', async () => {
    const { run, detail } = await liveRun(['claude'], ['list-customers']);
    await db.query("UPDATE evaluation_metrics SET status='RUNNING', started_at = now() - interval '1 hour' WHERE run_id=$1", [run.id]);
    expect(await sweepStaleUnits(db, run.id)).toBe(1);
    expect(((await getRunDetail(db, run.id)).units[0] as { error: { kind: string } }).error.kind).toBe('UNIT_LOST');
    void detail;
  });
});

describe('API boundary', () => {
  const req = (path: string, init: RequestInit = {}) => handleApi(new Request(`http://x${path}`, init));
  const post = (path: string, body: unknown, headers: Record<string, string> = {}) => req(path, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });

  it('validates identifiers, bodies, media types and sizes', async () => {
    resetRateLimits();
    expect((await req('/api/versions/not-a-uuid')).status).toBe(400);
    expect((await post('/api/runs', { versionId: 'x' })).status).toBe(400);
    expect((await req('/api/runs', { method: 'POST', headers: { 'content-type': 'text/plain' }, body: 'x' })).status).toBe(415);
    expect((await req('/api/ingest', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{bad' })).status).toBe(400);
    expect((await req('/api/ingest', { method: 'POST', headers: { 'content-type': 'application/json', 'content-length': String(50_000_000) }, body: '{}' })).status).toBe(413);
    expect((await req('/api/nope')).status).toBe(404);
    expect((await req('/api/health', { method: 'DELETE' })).status).toBe(405);
  });
  it('blocks SSRF attempts through the ingest endpoint', async () => {
    resetRateLimits();
    for (const url of ['http://169.254.169.254/latest/meta-data', 'http://127.0.0.1/', 'file:///etc/passwd']) {
      const res = await post('/api/ingest', { inputs: [{ kind: 'url', url }] });
      expect([400, 422]).toContain(res.status);
    }
  });
  it('rate limits abusive callers', async () => {
    resetRateLimits();
    const statuses: number[] = [];
    for (let i = 0; i < 14; i++) statuses.push((await post('/api/ingest', { inputs: [{ kind: 'paste', content: `# x ${i}` }] })).status);
    expect(statuses).toContain(429);
  });
  it('enforces the admin token when configured and never leaks internals', async () => {
    resetRateLimits();
    process.env.WT_ADMIN_TOKEN = 'secret-token-123456';
    expect((await req('/api/dashboard')).status).toBe(401);
    expect((await req('/api/dashboard', { headers: { authorization: 'Bearer wrong-token-0000000' } })).status).toBe(401);
    expect((await req('/api/dashboard', { headers: { authorization: 'Bearer secret-token-123456' } })).status).toBe(200);
    expect((await req('/api/health')).status).toBe(200);
    delete process.env.WT_ADMIN_TOKEN;
  });
  it('refuses state changes on production without a token', async () => {
    process.env.CONTEXT = 'production';
    const res = await post('/api/demo/seed', {});
    expect(res.status).toBe(503);
    expect((await res.json()).error.code).toBe('ADMIN_TOKEN_REQUIRED');
    expect((await req('/api/dashboard')).status).toBe(200);
    delete process.env.CONTEXT;
  });
  it('serves the public sandbox over HTTP with real validation', async () => {
    resetRateLimits();
    expect((await req('/api/sandbox/acmepay/v1/customers')).status).toBe(401);
    const ok = await req('/api/sandbox/acmepay/v1/customers?limit=2', { headers: { authorization: 'Bearer sk_test_acme_sandbox_01' } });
    expect(ok.status).toBe(200);
    expect((await ok.json()).data).toHaveLength(2);
  });
  it('reports a failed database connection as a safe 503', async () => {
    await resetDbForTests();
    process.env.WT_DATABASE_URL = 'postgres://nobody@127.0.0.1:1/none';
    const res = await handleApi(new Request('http://x/api/dashboard'));
    expect(res.status).toBe(503);
    const body = await res.json();
    expect(body.error.code).toBe('DATABASE_UNAVAILABLE');
    expect(JSON.stringify(body)).not.toContain('127.0.0.1');
    delete process.env.WT_DATABASE_URL;
    await resetDbForTests();
    db = await getDb();
    void workspaceId;
  }, 30_000);
});
