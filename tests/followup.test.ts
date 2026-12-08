import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { resetRateLimits } from '../server/api/http.ts';
import { handleApi } from '../server/api/router.ts';
import { getDb, resetDbForTests } from '../server/db/client.ts';
import { failedRequests } from '../shared/divergence.ts';
import { efficiencyHeadline, verdictTitle, type ExperimentResponse } from '../shared/experiment.ts';
import { nextSuspect, suggestReplacement } from '../src/lib/suggest.ts';

process.env.WT_DB = 'memory';
process.env.WT_LOG_SILENT = '1';
for (const k of ['ANTHROPIC_API_KEY', 'OPENAI_API_KEY', 'GEMINI_API_KEY', 'GOOGLE_API_KEY', 'OPENROUTER_API_KEY', 'OPENROUTER_BASE_URL', 'WT_ADMIN_TOKEN', 'CONTEXT']) delete process.env[k];

const call = (method: string, path: string, body?: unknown) =>
  handleApi(new Request(`http://localhost${path}`, { method, headers: body ? { 'content-type': 'application/json' } : {}, body: body ? JSON.stringify(body) : undefined }));
const j = async <T = any>(r: Response): Promise<T> => (await r.json()) as T; // eslint-disable-line @typescript-eslint/no-explicit-any

async function runExperiment(versionId: string, sentence: { page: string; startLine: number; endLine: number; replacement: string }, key: string): Promise<ExperimentResponse> {
  const created = await call('POST', '/api/experiments', { kind: 'sentence', versionId, models: ['doc-follower', 'doc-explorer'], scenarios: ['get-customer'], attempts: 3, replayBudget: 0, sentence, idempotencyKey: key });
  expect(created.status, await created.clone().text()).toBe(201);
  const { id } = await j(created);
  const view = await j<ExperimentResponse>(await call('GET', `/api/experiments/${id}`));
  for (const u of view.pendingUnits) {
    const r = await call('POST', `/api/runs/${u.runId}/execute`, { runId: u.runId, modelRunId: u.modelRunId, scenario: u.scenario });
    expect(r.status).toBe(200);
    await r.text();
  }
  return j<ExperimentResponse>(await call('GET', `/api/experiments/${id}`));
}

beforeAll(async () => {
  await getDb();
  resetRateLimits();
});
afterAll(async () => resetDbForTests());

describe('follow-up experiment: find wasted work, then test the next explanation', () => {
  it('fixes the endpoint first, then changes only the authentication text, with the same models and task', async () => {
    const seed = await j(await call('POST', '/api/demo/seed'));
    const v1 = (await j(await call('GET', `/api/versions/${seed.versionId}`))).version;
    const page = v1.pages[0].name as string;
    const lines1 = (v1.pages[0].content as string).split('\n');

    // First experiment: the endpoint.
    const s1 = nextSuspect(v1.parsed.drift, page, lines1)!;
    expect(s1.drift.area).toBe('endpoint');
    const first = await runExperiment(seed.versionId, { page, startLine: s1.startLine, endLine: s1.endLine, replacement: suggestReplacement(lines1.slice(s1.startLine - 1, s1.endLine).join('\n'), s1.drift) }, 'followup-endpoint');
    // The corrected endpoint still costs one 401 per attempt: the authentication text is the next suspect.
    const headFollower = first.cells.find((c) => c.variant === 'head' && c.modelKey === 'doc-follower')!;
    expect(headFollower.traces.every((t) => failedRequests(t.calls) === 1 && t.calls[0]?.statusCode === 401)).toBe(true);

    // Second experiment: start from the corrected endpoint (docs v2) and change only the authentication instructions.
    const v2 = (await j(await call('GET', `/api/versions/${first.experiment.headVersion.id}`))).version;
    const lines2 = (v2.pages[0].content as string).split('\n');
    const s2 = nextSuspect(v2.parsed.drift, page, lines2)!;
    expect(s2.drift.area).toBe('auth');
    const original = lines2.slice(s2.startLine - 1, s2.endLine).join('\n');
    const replacement = suggestReplacement(original, s2.drift);
    expect(original).toContain('X-API-Key');
    expect(replacement).toContain('Authorization: Bearer');
    expect(replacement).not.toContain('X-API-Key');
    const second = await runExperiment(first.experiment.headVersion.id, { page, startLine: s2.startLine, endLine: s2.endLine, replacement }, 'followup-auth');

    // Same models, task and attempts; only the authentication lines changed.
    expect(second.experiment.models.map((m) => m.key)).toEqual(first.experiment.models.map((m) => m.key));
    expect(second.experiment.scenarios).toEqual(first.experiment.scenarios);
    expect(second.experiment.attempts).toBe(first.experiment.attempts);
    expect(second.experiment.scenarioSetHash).toBe(first.experiment.scenarioSetHash);
    expect(second.experiment.fixtureHash).toBe(first.experiment.fixtureHash);
    const v3 = (await j(await call('GET', `/api/versions/${second.experiment.headVersion.id}`))).version;
    const changed = (v3.pages[0].content as string).split('\n').filter((l, i) => l !== lines2[i]);
    expect(changed.length).toBeGreaterThan(0);
    expect(changed.length).toBeLessThanOrEqual(s2.endLine - s2.startLine + 1);

    // Both models already passed after the endpoint fix, so completion is equal. The report looks at the requests instead.
    expect(second.overall).toBe('NO_DIFFERENCE');
    expect(second.rows.every((r) => r.pairs === 3 && r.fewerRequestPairs === 3)).toBe(true);
    expect(efficiencyHeadline(second.rows)).toBe('Both models still passed. The edit removed one failed request in all six comparisons.');
    expect(verdictTitle(second.rows, second.overall, false)).toBe('Both models still passed. The edit removed one failed request in all six comparisons.');
    const md = await (await call('GET', `/api/experiments/${second.experiment.id}/report.md`)).text();
    expect(md).toContain('Both models still passed. The edit removed one failed request in all six comparisons.');
    for (const c of second.cells.filter((x) => x.variant === 'head')) expect(c.traces.every((t) => failedRequests(t.calls) === 0)).toBe(true);
  }, 60_000);
});
