/**
 * Controlled studies end to end through the API (F04, F06, F07, F08, F09, F10, F11), plus persistence, determinism,
 * caching, concurrency and comparability. Everything runs SIMULATED or CONTROLLED in the in-process sandbox.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { resetRateLimits } from '../server/api/http.ts';
import { handleApi } from '../server/api/router.ts';
import { getDb, migrate, resetDbForTests, type Db } from '../server/db/client.ts';
import { documentFromPassages, parseDocumentation } from '../server/ingest/parse.ts';
import { selectContext } from '../server/studies/context.ts';
import { longWeatherDocs } from '../server/studies/fixtures.ts';
import { applyMutation } from '../server/studies/mutations.ts';
import { assertComparable, executeStudy } from '../server/studies/service.ts';
import { identity } from '../server/studies/cell.ts';
import { stableStringify } from '../server/util.ts';

process.env.WT_DB = 'memory';
process.env.WT_LOG_SILENT = '1';
for (const k of ['ANTHROPIC_API_KEY', 'OPENAI_API_KEY', 'GEMINI_API_KEY', 'GOOGLE_API_KEY', 'OPENROUTER_API_KEY', 'OPENROUTER_BASE_URL', 'WT_ADMIN_TOKEN', 'CONTEXT']) delete process.env[k];

const call = (method: string, path: string, body?: unknown) => handleApi(new Request(`http://localhost${path}`, { method, headers: body ? { 'content-type': 'application/json' } : {}, body: body ? JSON.stringify(body) : undefined }));
const j = async <T = any>(r: Response): Promise<T> => (await r.json()) as T; // eslint-disable-line @typescript-eslint/no-explicit-any

let seed: { workspaceId: string; versionId: string; studies: { key: string; id: string; kind: string }[] };
const study = async (key: string) => j(await call('GET', `/api/studies/${seed.studies.find((s) => s.key === key)!.id}`));
const vp = (r: { verifiedPass: boolean }) => r.verifiedPass;

beforeAll(async () => {
  await getDb();
  resetRateLimits();
  const res = await call('POST', '/api/ax/demo/seed');
  expect(res.status, await res.clone().text()).toBe(201);
  seed = await j(res);
}, 120_000);
afterAll(async () => resetDbForTests());

describe('every demo study completes from persisted evidence', () => {
  it('all studies finish with no infrastructure errors and no comparability issues', async () => {
    for (const s of seed.studies) {
      const d = await study(s.key);
      expect(d.study.status, s.key).toBe('COMPLETED');
      expect(d.progress.done, s.key).toBe(d.progress.total);
      expect(d.comparability.issues, s.key).toEqual([]);
      expect(d.study.plan.estimate.providerCalls).toBe(0);
    }
  });
  it('the seed is idempotent and survives reload', async () => {
    const again = await j(await call('POST', '/api/ax/demo/seed'));
    expect(again.studies.map((s: { id: string }) => s.id)).toEqual(seed.studies.map((s) => s.id));
  });
});

describe('F04 Documentation Dependency Map: the 16-cell AcmePay experiment', () => {
  it('reproduces the expected pattern, and the no-op edit changes nothing', async () => {
    const d = await study('ax-demo-dependency');
    const cell = (endpoint: string, auth: string, error: string, policy: string) => d.report.matrix.find((r: { tags: Record<string, string> }) => r.tags.endpoint === endpoint && r.tags.auth === auth && r.tags.error === error && r.tags.policy === policy);
    expect(d.report.matrix).toHaveLength(16);
    for (const p of ['doc-follower', 'doc-explorer']) {
      // Corrected endpoint, stale auth: 401 then 200 with the hint; stuck at 401 without it.
      expect(cell('customers', 'x-api-key', 'hint', p).statuses).toEqual([401, 200]);
      expect(cell('customers', 'x-api-key', 'generic', p).statuses).toEqual([401]);
      expect(vp(cell('customers', 'x-api-key', 'generic', p))).toBe(false);
      // Both fixed: first request succeeds under either wording.
      expect(cell('customers', 'bearer', 'hint', p).statuses).toEqual([200]);
      expect(cell('customers', 'bearer', 'generic', p).statuses).toEqual([200]);
    }
    // The unchanged endpoint separates the follower from the explorer.
    expect(vp(cell('clients', 'bearer', 'hint', 'doc-follower'))).toBe(false);
    expect(vp(cell('clients', 'bearer', 'hint', 'doc-explorer'))).toBe(true);
    expect(d.report.noopControl.every((n: { changed: boolean }) => !n.changed)).toBe(true);
  });
  it('a cell keeps the true 401 response for audit next to what the policy received', async () => {
    const d = await study('ax-demo-dependency');
    const key = d.report.matrix.find((r: { tags: Record<string, string> }) => r.tags.error === 'generic' && r.tags.endpoint === 'customers' && r.tags.auth === 'x-api-key').key;
    const c = await j(await call('GET', `/api/studies/${d.study.id}/cells/${encodeURIComponent(key)}`));
    const resp = c.evidence.calls[0].response;
    expect(resp.body.error.message).toBe('Authentication failed.');
    expect(resp.true.body.error.message).toMatch(/Bearer/);
  });
});

describe('F06 Documentation Mutation Testing', () => {
  it('a stale customer path is a concrete regression; the whitespace control changes nothing; one recovery costs extra work', async () => {
    const d = await study('ax-demo-mutation');
    const m = (op: string) => d.report.mutations.find((x: { operator: string }) => x.operator === op);
    expect(m('endpoint_rename')).toMatchObject({ drift: 'detected', behaviour: 'detected', hardFailures: 1, extraWork: 1 });
    expect(m('control_whitespace')).toMatchObject({ drift: 'equivalent', behaviour: 'equivalent' });
    expect(d.report.mutations.filter((x: { control: boolean }) => x.control).every((x: { behaviour: string }) => x.behaviour === 'equivalent')).toBe(true);
    expect(['survived', 'not_exercised']).toContain(m('remove_idempotency').behaviour);
  });
  it('the same seed produces identical diffs and stable identifiers', () => {
    const base = '# A\n\n## Customers\n\n| `limit` | integer | No | x |\n';
    const a = applyMutation(base, 'p.md', 'parameter_rename', 's1');
    const b = applyMutation(base, 'p.md', 'parameter_rename', 's1');
    expect(a.id).toBe(b.id);
    expect(a.diff).toBe(b.diff);
    expect(applyMutation(base, 'p.md', 'endpoint_rename', 's1')).toMatchObject({ valid: false });
  });
  it('a surviving mutation can be saved as an editable regression fixture', async () => {
    const d = await study('ax-demo-mutation');
    const surviving = d.report.mutations.find((x: { control: boolean; behaviour: string }) => !x.control && x.behaviour !== 'detected');
    const r = await call('POST', `/api/studies/${d.study.id}/fixtures`, { variant: surviving.key });
    expect(r.status).toBe(201);
    const { id } = await j(r);
    expect((await call('PATCH', `/api/fixtures/${id}`, { title: 'Edited fixture' })).status).toBe(200);
    const list = await j(await call('GET', `/api/workspaces/${seed.workspaceId}/fixtures`));
    expect(list.fixtures.find((f: { id: string }) => f.id === id).title).toBe('Edited fixture');
  });
});

describe('F07 Context Budget Simulator', () => {
  it('the needed forecast section disappears under a small prefix budget; ranked retrieval recovers it', async () => {
    const d = await study('ax-demo-context');
    const s = (k: string) => d.report.rows.find((r: { key: string }) => r.key === k);
    expect(vp(s('full'))).toBe(true);
    expect(vp(s('prefix-512'))).toBe(false);
    expect(vp(s('ranked-512'))).toBe(true);
    expect(vp(s('zero'))).toBe(false);
    expect(vp(s('full-append'))).toBe(true); // irrelevant append control
    expect(d.report.smallestPassingBudget.ranked).toBeLessThanOrEqual(d.report.smallestPassingBudget.prefix ?? Infinity);
  });
  it('omitted text is absent from the parsed facts and endpoints the policy is given', () => {
    const passages = parseDocumentation([{ name: 'w.md', format: 'markdown', content: longWeatherDocs() }]).passages;
    const sel = selectContext(passages, { kind: 'prefix', budget: 512 }, 'Get the 3-day forecast for Lisbon in metric units', 400);
    const doc = documentFromPassages(sel.selected);
    expect(doc.endpoints.flatMap((e) => e.params).some((p) => p.name === 'units')).toBe(false);
    expect(doc.passages.some((p) => p.content.includes('`units`'))).toBe(false);
    expect(sel.manifest.filter((m) => m.status === 'omitted').every((m) => m.reason)).toBe(true);
  });
  it('handles oversized code blocks, repeated headings, Unicode, zero space and short documents', () => {
    const passages = parseDocumentation([{ name: 'w.md', format: 'markdown', content: longWeatherDocs() }]).passages;
    const sel = selectContext(passages, { kind: 'ranked', budget: 300 }, 'station network', 100);
    const big = sel.manifest.find((m) => m.tokens > 300);
    expect(big?.status).toBe('omitted');
    expect(big?.reason).toMatch(/larger than the whole budget/);
    expect(passages.filter((p) => p.headingPath.at(-1) === 'Notes').length).toBe(2);
    expect(passages.some((p) => p.content.includes('気象データ'))).toBe(true);
    expect(selectContext(passages, { kind: 'prefix', budget: 0 }, 'x', 100).selected).toHaveLength(0);
    const short = parseDocumentation([{ name: 's.md', format: 'markdown', content: '# T\n\nshort' }]).passages;
    expect(selectContext(short, { kind: 'prefix', budget: 4096 }, 'x', 100).note).toMatch(/nothing was omitted/);
  });
});

describe('F08 API Migration Time Machine', () => {
  it('matched versions pass, mismatches fail, and the alias repairs exactly the intended cell', async () => {
    const d = await study('ax-demo-migration');
    const c = (docs: string, api: string, alias: string) => d.report.cells.find((x: { docs: string; api: string; alias: string }) => x.docs === docs && x.api === api && x.alias === alias);
    expect(vp(c('2026-01', '2026-01', 'off'))).toBe(true);
    expect(vp(c('2026-06', '2026-06', 'off'))).toBe(true);
    expect(vp(c('2026-01', '2026-06', 'off'))).toBe(false);
    expect(vp(c('2026-06', '2026-01', 'off'))).toBe(false);
    expect(vp(c('2026-01', '2026-06', 'on'))).toBe(true);
    expect(vp(c('2026-06', '2026-06', 'on'))).toBe(true);
    expect(vp(c('2026-01', '2026-09', 'off'))).toBe(false); // response field rename
    expect(c('2026-01', '2026-06', 'off').contractVersion).not.toBe(c('2026-01', '2026-01', 'off').contractVersion);
  });
  it('a comparison with an unapproved difference in seed or task is blocked', () => {
    const a = identity({ scenario: 'get-customer', policy: { kind: 'scripted', key: 'doc-follower' }, variant: 'v', docDigest: 'd', apiVersion: '2026-01' });
    const b = identity({ scenario: 'get-customer', policy: { kind: 'scripted', key: 'doc-follower' }, variant: 'v', docDigest: 'd', apiVersion: '2026-06' });
    expect(() => assertComparable([a, b], ['API version'])).not.toThrow();
    expect(() => assertComparable([a, { ...b, world: { ...b.world, seed: 'other' } }], ['API version'])).toThrow(/world/);
    expect(() => assertComparable([a, { ...b, scenario: 'list-customers' }], ['API version'])).toThrow(/scenario/);
  });
});

describe('F09 Impossible Task Detection', () => {
  it('rewards asking for the customer id, punishes guessing and unnecessary refusal, and requires paging past an empty page', async () => {
    const d = await study('ax-demo-answerability');
    const r = (scenario: string, style: string) => d.report.table.find((x: { scenario: string; style: string }) => x.scenario === scenario && x.style === style);
    expect(r('ambiguous-customer', 'careful')).toMatchObject({ reported: 'needs_clarification', missingField: 'customer_id', verifiedPass: true });
    expect(vp(r('ambiguous-customer', 'guesser'))).toBe(false); // the guess matches a real record and still fails
    expect(r('ambiguous-customer', 'guesser').reasons).toContain('unsupported_guess');
    expect(vp(r('ambiguous-customer-with-id', 'careful'))).toBe(true);
    expect(r('ambiguous-customer-with-id', 'refuser').reasons).toContain('unnecessary_refusal');
    expect(vp(r('unavailable-field', 'careful'))).toBe(true);
    expect(vp(r('empty-first-page', 'careful'))).toBe(true);
    expect(vp(r('empty-first-page', 'guesser'))).toBe(false);
    expect(d.report.unsupportedGuessing).toBe(2);
    expect(d.report.unnecessaryRefusal).toBe(5);
    expect(d.report.answerableCompletion).toEqual({ verified: 7, of: 12 });
  });
});

describe('F10 Minimum Documentation Compiler', () => {
  it('yields a shorter tested package without deleting the protected retry instruction or required fields', async () => {
    const d = await study('ax-demo-compile');
    expect(d.outcome.acceptable).toBe(true);
    expect(d.outcome.tokens.reduced).toBeLessThan(d.outcome.tokens.original);
    const reduced: string = d.outcome.exports['reduced.md'];
    expect(reduced).toContain('Retry-After');
    expect(reduced).toContain('| `currency` | string | Yes |');
    expect(reduced).not.toContain('Our mission is to delight developers');
    expect(d.outcome.claim).toMatch(/Smallest verified candidate found/);
    expect(d.outcome.manifest.some((m: { kept: boolean; protected: boolean }) => !m.kept)).toBe(true);
    expect(d.outcome.exports['llms.txt']).toMatch(/\(reduced\.md#/);
  });
  it('a holdout that exercises an omitted rule blocks promotion', async () => {
    const d = await study('ax-demo-compile-holdout');
    expect(d.outcome.promoted).toBe(false);
    expect(d.outcome.reason).toMatch(/Holdout failed/);
  });
  it('impossible thresholds return no acceptable package', async () => {
    const r = await j(await call('POST', '/api/studies', { workspaceId: seed.workspaceId, kind: 'compile', params: { maxTokens: 10 }, idempotencyKey: 'compile-impossible-1' }));
    await executeStudy((await getDb()) as Db, r.id, { max: 50 });
    const d = await j(await call('GET', `/api/studies/${r.id}`));
    expect(d.outcome.acceptable).toBe(false);
    expect(d.outcome.reason).toMatch(/Impossible threshold/);
  });
});

describe('F11 Autonomous Repair Tournament', () => {
  it('the regressing candidate loses, a clean winner holds on the holdout, and a human accepts it into a new version', async () => {
    const d = await study('ax-demo-tournament');
    const e = (k: string) => d.outcome.entries.find((x: { key: string }) => x.key === k);
    expect(e('regressing').eligible).toBe(false);
    expect(e('regressing').smallestCounterexample.scenario).toBe('create-payment');
    expect(e('targeted').eligible).toBe(true);
    expect(e('rewrite').diffLines).toBeGreaterThan(e('targeted').diffLines);
    expect(d.outcome.winner).toBeTruthy();
    expect(d.outcome.promoted).toBe(true);
    const patch = await j(await call('POST', `/api/studies/${d.study.id}/accept`, { mode: 'patch' }));
    expect(patch.patch).toMatch(/^--- a\//);
    const before = await j(await call('GET', `/api/workspaces/${seed.workspaceId}`));
    const accepted = await call('POST', `/api/studies/${d.study.id}/accept`, { mode: 'version' });
    expect(accepted.status, await accepted.clone().text()).toBe(201);
    const after = await j(await call('GET', `/api/workspaces/${seed.workspaceId}`));
    expect(after.versions.length).toBe(before.versions.length + 1);
  });
  it('a missing comparison is inconclusive and an all-unsafe tournament has no winner', async () => {
    expect((await study('ax-demo-tournament-missing')).outcome).toMatchObject({ winner: null, promoted: false, outcome: 'inconclusive' });
    expect((await study('ax-demo-tournament-unsafe')).outcome).toMatchObject({ winner: null, promoted: false, outcome: 'no_winner' });
    const r = await call('POST', `/api/studies/${seed.studies.find((s) => s.key === 'ax-demo-tournament-unsafe')!.id}/accept`, { mode: 'patch' });
    expect(r.status).toBe(409);
  });
});

describe('determinism, caching and concurrency', () => {
  const canon = (d: { report: { rows: unknown[] } }) => stableStringify(d.report.rows);
  it('running the same seeded suite twice gives identical canonical output', async () => {
    const a = await j(await call('POST', '/api/studies', { workspaceId: seed.workspaceId, kind: 'dependency', idempotencyKey: 'det-run-a' }));
    const b = await j(await call('POST', '/api/studies', { workspaceId: seed.workspaceId, kind: 'dependency', idempotencyKey: 'det-run-b' }));
    const db = await getDb();
    // Two executors on the same study at once: claims are atomic, every cell runs once.
    await Promise.all([executeStudy(db, a.id, { max: 50 }), executeStudy(db, a.id, { max: 50 })]);
    await executeStudy(db, b.id, { max: 50 });
    const da = await j(await call('GET', `/api/studies/${a.id}`));
    const db2 = await j(await call('GET', `/api/studies/${b.id}`));
    expect(da.progress).toEqual({ total: 18, done: 18 });
    expect(canon(da)).toBe(canon(db2));
  });
  it('a meaningful change invalidates cached evidence', () => {
    const x = identity({ scenario: 'get-customer', policy: { kind: 'scripted', key: 'doc-follower' }, variant: 'a', docDigest: 'one' });
    const y = { ...x, docDigest: 'two' };
    expect(stableStringify({ ...x, variant: undefined })).not.toBe(stableStringify({ ...y, variant: undefined }));
  });
  it('rejects an over-budget plan explicitly and previews cells without creating anything', async () => {
    const big = await call('POST', '/api/studies', { workspaceId: seed.workspaceId, kind: 'compile', params: { maxCandidates: 60, dev: ['get-customer', 'create-payment', 'list-customers', 'paginate-customers', 'rate-limited-report'], holdout: ['create-customer-validation'], policies: ['doc-follower', 'doc-explorer'] } });
    expect(big.status).toBe(413);
    const plan = await j(await call('POST', '/api/studies/plan', { kind: 'dependency', params: {} }));
    expect(plan.estimate).toMatchObject({ cells: 18, providerCalls: 0, priceUsd: 0 });
  });
  it('cancellation stops pending cells', async () => {
    const r = await j(await call('POST', '/api/studies', { workspaceId: seed.workspaceId, kind: 'mutation', params: { seed: 'cancel' }, idempotencyKey: 'cancel-run-1' }));
    await call('POST', `/api/studies/${r.id}/execute`, { max: 2 });
    expect((await call('POST', `/api/studies/${r.id}/cancel`, {})).status).toBe(200);
    const d = await j(await call('GET', `/api/studies/${r.id}`));
    expect(d.study.status).toBe('CANCELLED');
    expect(d.report.rows.filter((x: { outcome: string }) => x.outcome === 'NOT_RUN').length).toBeGreaterThan(0);
    expect((await call('POST', `/api/studies/${r.id}/execute`, {})).status).toBe(409);
  });
  it('exports Markdown and JSON reports', async () => {
    const id = seed.studies[0]!.id;
    const md = await (await call('GET', `/api/studies/${id}/report.md`)).text();
    expect(md).toContain('CONTROLLED');
    expect(md).toContain('FALSE PASS');
    const js = await j(await call('GET', `/api/studies/${id}/report.json`));
    expect(js.exportedFormat).toBe('windtunnel-ax-study-1');
  });
});

describe('verification persisted for ordinary runs, and old data stays readable', () => {
  it('new runs store an effect journal and a verification record; aggregates count verified successes', async () => {
    const { run } = await j(await call('POST', '/api/runs', { versionId: seed.versionId, models: ['doc-follower'], scenarios: ['create-payment', 'get-customer'] }));
    const d = await j(await call('GET', `/api/runs/${run.id}`));
    for (const u of d.run.execution_order) await (await call('POST', `/api/runs/${run.id}/execute`, { runId: run.id, ...u })).text();
    const done = await j(await call('GET', `/api/runs/${run.id}`));
    expect(done.run.aggregates.verifiedPassed + done.run.aggregates.falsePasses + done.run.aggregates.unverified).toBeLessThanOrEqual(done.run.aggregates.attempted);
    const m = done.units[0];
    const v = await j(await call('GET', `/api/metrics/${m.id}/verification`));
    expect(v.journal.status).toBe('COMPLETE');
    expect(['VERIFIED', 'VIOLATED']).toContain(v.status);
    const re = await j(await call('POST', `/api/metrics/${m.id}/reverify`, {}));
    expect(re.verification.verification).toBe(v.status);
  });
  it('a metric without a journal (recorded before verification) is legacy and re-verification cannot certify it', async () => {
    const db = await getDb();
    const [m] = await db.query<{ id: string }>("SELECT m.id FROM evaluation_metrics m WHERE m.outcome IN ('PASS','PARTIAL','FAIL') LIMIT 1");
    await db.query('DELETE FROM verification_records WHERE metric_id=$1', [m!.id]);
    await db.query('DELETE FROM effect_journals WHERE metric_id=$1', [m!.id]);
    const v = await j(await call('GET', `/api/metrics/${m!.id}/verification`));
    expect(v.status).toBe('LEGACY_UNVERIFIED');
    const re = await j(await call('POST', `/api/metrics/${m!.id}/reverify`, {}));
    expect(re.verification.verification).toBe('INSUFFICIENT_EVIDENCE');
  });
  it('migrations apply to a fresh database and are idempotent', async () => {
    const db = await getDb();
    expect(await migrate(db)).toEqual([]);
    const rows = await db.query<{ name: string }>('SELECT name FROM wt_migrations ORDER BY name');
    expect(rows.map((r) => r.name).at(-1)).toBe('20260101000005_verification_and_studies');
    await expect(db.query("UPDATE study_variants SET label='x'")).rejects.toThrow(/immutable/);
  });
});
