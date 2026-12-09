import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { resetRateLimits } from '../server/api/http.ts';
import { handleApi } from '../server/api/router.ts';
import { getDb, resetDbForTests } from '../server/db/client.ts';
import { ACMEPAY_FLAWED_DOCS } from '../server/sample/acmepay-docs.ts';
import { createTrial, purgeExpiredTrials } from '../server/services/trials.ts';
import { efficiencyHeadline, type ExperimentResponse } from '../shared/experiment.ts';

process.env.WT_DB = 'memory';
process.env.WT_LOG_SILENT = '1';
for (const k of ['ANTHROPIC_API_KEY', 'OPENAI_API_KEY', 'GEMINI_API_KEY', 'GOOGLE_API_KEY', 'OPENROUTER_API_KEY', 'OPENROUTER_BASE_URL', 'CONTEXT']) delete process.env[k];
// The recommended production configuration: an admin token is set, so only /api/public/* is open to visitors.
process.env.WT_ADMIN_TOKEN = 'test-admin-token-0123456789';

const call = (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) =>
  handleApi(new Request(`http://localhost${path}`, { method, headers: { ...(body ? { 'content-type': 'application/json' } : {}), ...headers }, body: body ? JSON.stringify(body) : undefined }));
const j = async <T = any>(r: Response): Promise<T> => (await r.json()) as T; // eslint-disable-line @typescript-eslint/no-explicit-any

const lines = ACMEPAY_FLAWED_DOCS.split('\n');
const start = lines.findIndex((l) => l.includes('`GET /v1/clients/{id}`')) + 1;
const fenceEnd = lines.findIndex((l, i) => i + 1 > start && l.startsWith('```') && lines.slice(start, i).some((x) => x.includes('curl'))) + 1;
const original = lines.slice(start - 1, fenceEnd).join('\n');
const sentence = { page: 'acmepay.md', startLine: start, endLine: fenceEnd, replacement: original.replace(/\/v1\/clients/g, '/v1/customers') };

let token = '';
let pageName = '';

beforeAll(async () => {
  await getDb();
  resetRateLimits();
});
afterAll(async () => {
  delete process.env.WT_ADMIN_TOKEN;
  await resetDbForTests();
});

describe('visitor trials (public, simulated, isolated)', () => {
  it('needs no admin token even though the deployment requires one', async () => {
    expect((await call('POST', '/api/experiments', {})).status).toBe(401); // the authoring path stays protected
    const res = await call('POST', '/api/public/trials');
    expect(res.status).toBe(201);
    token = (await j(res)).token;
    expect(token).toMatch(/^[A-Za-z0-9_-]{16,}$/);
  });

  it('describes the visitor copy as SIMULATED, with the sample documentation', async () => {
    const d = await j(await call('GET', `/api/public/trials/${token}`));
    expect(d.label).toBe('SIMULATED');
    expect(d.models).toEqual(['doc-follower', 'doc-explorer']);
    pageName = d.version.pages[0].name;
    expect(d.version.pages[0].content).toContain('/v1/clients');
    sentence.page = pageName;
  });

  it('runs a visitor edit end to end with scripted agents and headlines the request savings', async () => {
    const created = await call('POST', `/api/public/trials/${token}/experiments`, sentence);
    expect(created.status).toBe(201);
    const { id } = await j(created);
    const view = await j<ExperimentResponse>(await call('GET', `/api/public/trials/${token}/experiments/${id}`));
    expect(view.experiment.label).toBe('SIMULATED');
    expect(view.experiment.models.every((m) => m.mode === 'SIMULATED')).toBe(true);
    expect(view.replay.budget).toBe(0);
    expect(view.pendingUnits).toHaveLength(12);
    for (const u of view.pendingUnits) {
      const r = await call('POST', `/api/public/trials/${token}/experiments/${id}/execute`, { runId: u.runId, modelRunId: u.modelRunId, scenario: u.scenario });
      expect(r.status, await r.clone().text()).toBe(200);
      await r.text();
    }
    const done = await j<ExperimentResponse>(await call('GET', `/api/public/trials/${token}/experiments/${id}`));
    expect(done.pendingUnits).toHaveLength(0);
    expect(done.rows.find((r) => r.modelKey === 'doc-follower')?.verdict).toBe('IMPROVED');
    const explorer = done.rows.filter((r) => r.modelKey === 'doc-explorer');
    expect(efficiencyHeadline(explorer)).toMatch(/^The agent still passed\. The edit removed one failed request in all three comparisons\.$/);
  });

  it('is isolated: another visitor cannot see or execute it, and the sandbox copy is untouched', async () => {
    const other = (await j(await call('POST', '/api/public/trials'))).token as string;
    const mine = (await j(await call('GET', `/api/public/trials/${token}`))).experiments as { id: string }[];
    expect(mine).toHaveLength(1);
    expect((await call('GET', `/api/public/trials/${other}/experiments/${mine[0]!.id}`)).status).toBe(404);
    const foreign = await call('POST', `/api/public/trials/${other}/experiments/${mine[0]!.id}/execute`, { runId: crypto.randomUUID(), modelRunId: crypto.randomUUID(), scenario: 'get-customer' });
    expect(foreign.status).toBe(404);
    expect((await j(await call('GET', `/api/public/trials/${other}`))).experiments).toHaveLength(0);
    expect((await call('GET', '/api/public/trials/not-a-real-token-0000000')).status).toBe(404);
  });

  it('cannot reach live models or the authoring API, and caps experiments per trial', async () => {
    expect((await call('GET', '/api/experiments?workspaceId=' + crypto.randomUUID())).status).toBe(401);
    const t = (await j(await call('POST', '/api/public/trials'))).token as string;
    const edits = [1, 2, 3, 4, 5, 6].map((n) => ({ ...sentence, replacement: `${sentence.replacement}\n<!-- edit ${n} -->` }));
    const statuses: number[] = [];
    for (const e of edits) statuses.push((await call('POST', `/api/public/trials/${t}/experiments`, { ...e, models: ['claude'], attempts: 5 })).status);
    expect(statuses.slice(0, 5).every((s) => s === 201)).toBe(true);
    expect(statuses[5]).toBe(429);
    const view = (await j(await call('GET', `/api/public/trials/${t}`))).experiments as { id: string }[];
    for (const e of view) {
      const full = await j<ExperimentResponse>(await call('GET', `/api/public/trials/${t}/experiments/${e.id}`));
      expect(full.experiment.label).toBe('SIMULATED'); // extra fields in the request are ignored
      expect(full.experiment.attempts).toBe(3);
    }
  });

  it('admits exactly one concurrent signup when one quota slot remains', async () => {
    const db = await getDb();
    const [before] = await db.query<{ n: number }>("SELECT count(*)::int AS n FROM workspaces WHERE trial_token IS NOT NULL");
    process.env.WT_PUBLIC_TRIALS_PER_DAY = String(before!.n + 1);
    try {
      const results = await Promise.allSettled([createTrial(db), createTrial(db), createTrial(db)]);
      expect(results.filter(r => r.status === 'fulfilled')).toHaveLength(1);
      for (const result of results) if (result.status === 'rejected') expect(result.reason.code).toBe('DAILY_TRIAL_LIMIT');
      expect(await db.query("SELECT id FROM workspaces WHERE name='Visitor copy (SIMULATED)' AND (trial_token IS NULL OR trial_expires_at IS NULL)")).toHaveLength(0);
    } finally { delete process.env.WT_PUBLIC_TRIALS_PER_DAY; }
  });

  it('rolls back the imported workspace when attaching the trial token fails', async () => {
    const db = await getDb();
    const count = () => db.query("SELECT count(*)::int AS n FROM workspaces");
    const before = await count();
    await db.query("CREATE FUNCTION reject_trial_token() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'injected failure'; END $$");
    await db.query("CREATE TRIGGER reject_trial BEFORE UPDATE OF trial_token ON workspaces FOR EACH ROW EXECUTE FUNCTION reject_trial_token()");
    try {
      await expect(createTrial(db)).rejects.toThrow('injected failure');
      expect(await count()).toEqual(before);
    } finally {
      await db.query('DROP TRIGGER reject_trial ON workspaces');
      await db.query('DROP FUNCTION reject_trial_token()');
    }
  });

  it('enforces the daily trial cap and purges expired trials', async () => {
    process.env.WT_PUBLIC_TRIALS_PER_DAY = '0';
    expect((await call('POST', '/api/public/trials')).status).toBe(429);
    delete process.env.WT_PUBLIC_TRIALS_PER_DAY;
    const db = await getDb();
    await db.query("UPDATE workspaces SET trial_expires_at = now() - interval '1 minute' WHERE trial_token=$1", [token]);
    expect((await call('GET', `/api/public/trials/${token}`)).status).toBe(404);
    expect(await purgeExpiredTrials(db)).toBeGreaterThanOrEqual(1);
    const left = await db.query('SELECT 1 FROM experiments e JOIN workspaces w ON w.id=e.workspace_id WHERE w.trial_token=$1', [token]);
    expect(left).toHaveLength(0);
  });
});
