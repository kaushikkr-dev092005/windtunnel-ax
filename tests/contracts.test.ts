import { describe, expect, it } from 'vitest';
import { detectCustomDrift } from '../server/eval/customDrift.ts';
import { parseDocumentation } from '../server/ingest/parse.ts';
import { applyPatches, generateFixPatches } from '../server/repair/patches.ts';
import { buildCustomContract, createCustomSandbox, getPath, leafPaths, listGetOperations, parseSpec } from '../server/sandbox/custom.ts';
import { WEATHER_ANSWER_FIELDS, WEATHER_DOCS, WEATHER_EXAMPLE_RESPONSE, WEATHER_SIM_INPUTS, WEATHER_SPEC, WEATHER_TASK } from '../server/sample/weather.ts';
import { apiRequests, describeFields, diverge } from '../shared/divergence.ts';
import { rowVerdict, overallVerdict, tallyTraces, type ExperimentRow, type ExperimentTrace } from '../shared/experiment.ts';
import type { TraceToolCall } from '../shared/types.ts';
import { runScripted } from './helpers.ts';

const build = () => buildCustomContract({ spec: WEATHER_SPEC, operation: 'GET /forecast/{city}', exampleResponse: WEATHER_EXAMPLE_RESPONSE, task: WEATHER_TASK, answerFields: WEATHER_ANSWER_FIELDS, simInputs: WEATHER_SIM_INPUTS });
const KEY = 'wt_sandbox_key_01';
const ask = (path: string, headers: Record<string, string> = { 'X-Skyline-Key': KEY }, method = 'GET') => {
  const sb = createCustomSandbox(build().contract);
  return sb.handle({ method, url: `https://api.skyline-weather.test${path}`, headers });
};

describe('OpenAPI contract builder', () => {
  it('lists GET operations with parameters and auth, and resolves $ref parameters', () => {
    const ops = listGetOperations(parseSpec(WEATHER_SPEC));
    expect(ops).toHaveLength(1);
    expect(ops[0]!.parameters.map((p) => `${p.in}:${p.name}:${p.required}`)).toEqual(['path:city:true', 'query:units:true', 'query:days:false']);
    const spec = { openapi: '3.0.0', paths: { '/x': { get: { parameters: [{ $ref: '#/components/parameters/Q' }], responses: {} } } }, components: { parameters: { Q: { name: 'q', in: 'query', required: true, schema: { type: 'string' } } } } };
    expect(listGetOperations(parseSpec(JSON.stringify(spec)))[0]!.parameters[0]).toMatchObject({ name: 'q', required: true });
  });
  it('rejects unsupported security schemes, missing operations, bad answer fields and tiny tasks', () => {
    const cookie = JSON.stringify({ openapi: '3.0.0', components: { securitySchemes: { c: { type: 'apiKey', in: 'cookie', name: 's' } } }, security: [{ c: [] }], paths: { '/x': { get: { responses: {} } } } });
    expect(() => buildCustomContract({ spec: cookie, operation: 'GET /x', exampleResponse: { a: 1 }, task: 'Fetch the value of a.', answerFields: [{ key: 'a', path: 'a' }] })).toThrow(/not supported/);
    expect(() => buildCustomContract({ spec: WEATHER_SPEC, operation: 'GET /nope', exampleResponse: {}, task: WEATHER_TASK, answerFields: WEATHER_ANSWER_FIELDS })).toThrow(/not a GET operation/);
    expect(() => buildCustomContract({ spec: WEATHER_SPEC, operation: 'GET /forecast/{city}', exampleResponse: WEATHER_EXAMPLE_RESPONSE, task: WEATHER_TASK, answerFields: [{ key: 'x', path: 'current' }] })).toThrow(/does not point to a value/);
    expect(() => buildCustomContract({ spec: WEATHER_SPEC, operation: 'GET /forecast/{city}', exampleResponse: WEATHER_EXAMPLE_RESPONSE, task: 'short', answerFields: WEATHER_ANSWER_FIELDS })).toThrow(/Describe the task/);
    expect(() => parseSpec('just: text')).toThrow(/not an OpenAPI/);
  });
  it('derives the expected answer from the example response', () => {
    const { scenario } = build();
    expect(scenario.expected).toEqual({ current_temp: 18.5, first_day_high: 21 });
    expect(getPath(WEATHER_EXAMPLE_RESPONSE, 'forecast[1].low')).toBe(13);
    expect(leafPaths(WEATHER_EXAMPLE_RESPONSE)).toContain('current.condition');
  });
});

describe('custom sandbox validates path, parameters and headers against the contract', () => {
  it('accepts a valid request and replays the example response', () => {
    const r = ask('/v1/forecast/Lisbon?units=metric&days=3');
    expect(r.status).toBe(200);
    expect(r.body).toEqual(WEATHER_EXAMPLE_RESPONSE);
  });
  it('rejects the wrong path, method, auth header and credentials', () => {
    expect(ask('/v1/forecasts/Lisbon?units=metric').violations[0]!.code).toBe('route_not_found');
    expect(ask('/v1/forecast/Lisbon?units=metric', { 'X-Skyline-Key': KEY }, 'POST').status).toBe(405);
    const alt = ask('/v1/forecast/Lisbon?units=metric', { Authorization: `Bearer ${KEY}` });
    expect(alt.status).toBe(401);
    expect((alt.body as { error: { message: string } }).error.message).toContain('X-Skyline-Key');
    expect(ask('/v1/forecast/Lisbon?units=metric', { 'X-Skyline-Key': 'wrong' }).violations[0]!.code).toBe('invalid_api_key');
    expect(ask('/v1/forecast/Lisbon?units=metric', {}).violations[0]!.code).toBe('missing_credentials');
  });
  it('enforces query parameters: unknown, required, enum, range and type', () => {
    expect(ask('/v1/forecast/Lisbon?unit=metric').violations[0]).toMatchObject({ code: 'unknown_parameter', field: 'unit' });
    expect(ask('/v1/forecast/Lisbon').violations[0]).toMatchObject({ code: 'missing_parameter', field: 'units' });
    expect(ask('/v1/forecast/Lisbon?units=kelvin').violations[0]).toMatchObject({ code: 'invalid_value', field: 'units' });
    expect(ask('/v1/forecast/Lisbon?units=metric&days=9').violations[0]).toMatchObject({ code: 'invalid_value', field: 'days' });
    expect(ask('/v1/forecast/Lisbon?units=metric&days=x').violations[0]).toMatchObject({ code: 'invalid_value', field: 'days' });
  });
  it('supports bearer and query-key auth styles', () => {
    const mk = (security: unknown, schemes: unknown) => JSON.stringify({ openapi: '3.0.0', servers: [{ url: 'https://api.t.test' }], components: { securitySchemes: schemes }, security, paths: { '/x': { get: { responses: {} } } } });
    const bearer = buildCustomContract({ spec: mk([{ b: [] }], { b: { type: 'http', scheme: 'bearer' } }), operation: 'GET /x', exampleResponse: { a: 1 }, task: 'Fetch the value of a.', answerFields: [{ key: 'a', path: 'a' }] }).contract;
    const sb = createCustomSandbox(bearer);
    expect(sb.handle({ method: 'GET', url: 'https://api.t.test/x', headers: { Authorization: `Bearer ${bearer.apiKey}` } }).status).toBe(200);
    expect(sb.handle({ method: 'GET', url: 'https://api.t.test/x', headers: { Authorization: `Token ${bearer.apiKey}` } }).violations[0]!.code).toBe('invalid_auth_scheme');
    const q = buildCustomContract({ spec: mk([{ k: [] }], { k: { type: 'apiKey', in: 'query', name: 'key' } }), operation: 'GET /x', exampleResponse: { a: 1 }, task: 'Fetch the value of a.', answerFields: [{ key: 'a', path: 'a' }] }).contract;
    const sq = createCustomSandbox(q);
    expect(sq.handle({ method: 'GET', url: `https://api.t.test/x?key=${q.apiKey}`, headers: {} }).status).toBe(200);
    expect(sq.handle({ method: 'GET', url: 'https://api.t.test/x', headers: {} }).violations[0]!.code).toBe('missing_credentials');
  });
});

describe('weather documentation drift, repair and execution', () => {
  const { contract, scenario } = build();
  const pages = [{ name: 'w.md', format: 'markdown' as const, content: WEATHER_DOCS }];
  const doc = parseDocumentation(pages);
  it('finds the three planted defects against the weather contract only', () => {
    const drift = detectCustomDrift(doc, contract);
    expect(drift.map((d) => `${d.kind}:${d.area}`)).toEqual(['STALE:auth', 'STALE:endpoint', 'STALE:param']);
    expect(drift.every((d) => d.evidence.length > 0)).toBe(true);
  });
  it('repairs every occurrence mechanically and the repaired docs have no drift', () => {
    const fixed = applyPatches(pages, generateFixPatches(pages, detectCustomDrift(doc, contract)));
    expect(detectCustomDrift(parseDocumentation(fixed), contract)).toEqual([]);
    expect(fixed[0]!.content).toContain('-H "X-Skyline-Key: YOUR_KEY"');
  });
  it('the scripted agent fails on the stale docs and succeeds on the repaired docs, deterministically', async () => {
    const fixed = parseDocumentation(applyPatches(pages, generateFixPatches(pages, detectCustomDrift(doc, contract))));
    const bad = await runScripted(doc, scenario);
    const good = await runScripted(fixed, scenario);
    expect(bad.evaluation.outcome).toBe('FAIL');
    expect(bad.evaluation.findings.map((f) => f.category)).toContain('INVENTED_ENDPOINT');
    expect(good.evaluation.outcome).toBe('PASS');
    expect(good.evaluation.firstTryClean).toBe(true);
    expect(good.run.final?.answer).toEqual({ current_temp: 18.5, first_day_high: 21 });
  });
});

describe('divergence and verdict logic', () => {
  const call = (seq: number, url: string, status = 200, headers: Record<string, string> = { Authorization: 'Bearer [REDACTED]' }): TraceToolCall => ({ id: String(seq), seq, turn: seq, tool: 'http_request', method: 'GET', url, request: { headers, citations: { valid: [], invalid: [] } }, response: {}, statusCode: status, violations: [], evidencePassageIds: [], durationMs: 1 });
  it('identical sequences do not diverge, even though only the status may differ', () => {
    const a = [call(1, 'https://h/v1/a?x=1&y=2')];
    expect(diverge(a, [call(1, 'https://h/v1/a?y=2&x=1', 404)]).kind).toBe('identical');
  });
  it('finds the first differing action and names the fields', () => {
    const a = [call(1, 'https://h/v1/clients/1', 404), call(2, 'https://h/v1/customers/1')];
    const b = [call(1, 'https://h/v1/customers/1')];
    const d = diverge(a, b);
    expect(d).toMatchObject({ kind: 'different_action', index: 0, common: 0 });
    expect(describeFields(d.fields)).toBe('URL path');
    expect(apiRequests(a) - apiRequests(b)).toBe(1);
    expect(diverge([call(1, 'https://h/a'), call(2, 'https://h/b')], [call(1, 'https://h/a')])).toMatchObject({ kind: 'b_ended', index: 1, common: 1 });
    expect(diverge([call(1, 'https://h/a')], [call(1, 'https://h/a', 200, { 'X-Key': 'k' })]).fields).toEqual(['headers']);
  });
  const trace = (outcome: ExperimentTrace['outcome'], status: ExperimentTrace['status'] = 'DONE'): ExperimentTrace => ({ metricId: 'm', runId: 'r', attempt: 1, origin: 'owner', status, outcome, requestCount: 0, latencyMs: 0, inputTokens: 0, outputTokens: 0, completedAt: null, finalAnswer: null, assumptions: [], error: null, assertions: [], calls: [], findings: [] });
  it('counts attempts honestly: infra failures and pending units never count as success or failure', () => {
    expect(tallyTraces([trace('PASS'), trace('PASS'), trace('FAIL'), trace('INFRA_FAILURE'), trace('NOT_RUN', 'PENDING')])).toEqual({ attempted: 3, completed: 2, infra: 1, notRun: 0, pending: 1, unresolved: 0, falsePasses: 0, legacy: 3 });
  });
  it('verdicts: improved, regressed, no difference, inconclusive, mixed', () => {
    const t = (completed: number, attempted: number) => ({ attempted, completed, infra: 0, notRun: 0, pending: 0 });
    expect(rowVerdict(t(1, 3), t(3, 3))).toBe('IMPROVED');
    expect(rowVerdict(t(3, 3), t(2, 3))).toBe('REGRESSED');
    expect(rowVerdict(t(2, 3), t(2, 3))).toBe('NO_DIFFERENCE');
    expect(rowVerdict(t(0, 0), t(3, 3))).toBe('INCONCLUSIVE');
    const row = (verdict: ExperimentRow['verdict']) => ({ verdict }) as ExperimentRow;
    expect(overallVerdict([row('IMPROVED'), row('REGRESSED')])).toBe('MIXED');
    expect(overallVerdict([row('NO_DIFFERENCE'), row('NO_DIFFERENCE')])).toBe('NO_DIFFERENCE');
    expect(overallVerdict([])).toBe('INCONCLUSIVE');
  });
});
