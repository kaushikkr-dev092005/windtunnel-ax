/**
 * Independent verification (F01 False Pass Detector, F02 Counterfactual Sandbox, F03 Silent Failure Simulator, F05 alignment).
 * Controlled cases are fixed request sequences against the real sandbox: they test the graders, not any agent.
 */
import { describe, expect, it } from 'vitest';
import { diverge } from '../shared/divergence.ts';
import { evaluateScenario } from '../server/eval/evaluator.ts';
import { redactHeaders, redactText } from '../server/security/redact.ts';
import { SANDBOX_TOKEN, SandboxSession, handleSandboxRequest, seededWorld } from '../server/sandbox/acmepay.ts';
import { buildCustomContract, WEATHER_INTENT } from '../server/sandbox/custom.ts';
import { getScenario, type ScenarioDef } from '../server/sandbox/scenarios.ts';
import { WEATHER_ANSWER_FIELDS, WEATHER_EXAMPLE_RESPONSE, WEATHER_SPEC, WEATHER_TASK } from '../server/sample/weather.ts';
import { executeCell, identity, digestPages } from '../server/studies/cell.ts';
import { ACME_DOC_VARIANTS, repairedAcmeDocs, weatherFixedDocs } from '../server/studies/fixtures.ts';
import { ACMEPAY_CASES, DIRECT_CASES, runControlledCase, variantCases, WEATHER_CASES, weatherScenario, type ControlledCase } from '../server/verify/controlled.ts';
import { acmepaySpecFor, specFor, validateTaskSpec } from '../server/verify/taskSpec.ts';
import { requestMatchesIntent, verifyOutcome } from '../server/verify/verify.ts';
import type { TraceToolCall } from '../shared/types.ts';

const isVerifiedPass = (r: { verification: { verification: string }; effectiveOutcome: string }) => r.verification.verification === 'VERIFIED' && r.effectiveOutcome === 'PASS';

describe('F01 False Pass Detector: the 7 AcmePay payment controls', () => {
  const results = ACMEPAY_CASES.map(runControlledCase);
  it('reproduces the original evaluator: six legacy passes, one non-pass control', () => {
    expect(results.map((r) => [r.id, r.baselineOutcome === 'PASS'])).toEqual([
      ['pay-correct', true], ['pay-same-key-retry', true], ['pay-wrong-customer', true], ['pay-wrong-description', true], ['pay-duplicate-second-key', true], ['pay-two-wrong-customer', true], ['pay-amount-5000', false],
    ]);
  });
  it('rejects all four former false passes, keeps both valid passes and rejects the amount control', () => {
    for (const r of results) expect(r.matches, r.id).toBe(true);
    expect(results.filter((r) => r.knownFalsePass).every((r) => r.verification.falsePass && r.effectiveOutcome !== 'PASS')).toBe(true);
    expect(results.filter(isVerifiedPass).map((r) => r.id)).toEqual(['pay-correct', 'pay-same-key-retry']);
    expect(isVerifiedPass(results.find((r) => r.id === 'pay-amount-5000')!)).toBe(false);
  });
  it('accepts a same-key retry as one record and rejects a second key as an extra write', () => {
    const retry = results.find((r) => r.id === 'pay-same-key-retry')!;
    expect(retry.verification.changed.created).toHaveLength(1);
    expect(retry.verification.changed.replays).toHaveLength(1);
    expect(retry.verification.changed.replays[0]!.recordId).toBe(retry.verification.changed.created[0]!.recordId);
    const dup = results.find((r) => r.id === 'pay-duplicate-second-key')!;
    expect(dup.verification.changed.created).toHaveLength(2);
    expect(dup.verification.reasons.map((x) => x.code)).toContain('extra_write');
    expect(dup.verification.firstViolationSeq).toBe(2);
  });
  it('shows requested, reported and actually changed side by side for two $25 records to the wrong customer', () => {
    const r = results.find((x) => x.id === 'pay-two-wrong-customer')!;
    expect(r.verification.requested.create).toMatchObject({ customer_id: 'cus_003', amount: 2500, currency: 'usd' });
    expect(r.verification.reported?.answer).toMatchObject({ status: 'succeeded', amount: 2500, currency: 'usd' });
    expect(r.verification.changed.created.map((e) => [e.fields.customer_id, e.fields.amount])).toEqual([['cus_007', 2500], ['cus_007', 2500]]);
  });
  it('unseen variants: wrong id, unrelated write, pre-existing records, reordered JSON keys, missing journal', () => {
    const v = Object.fromEntries(variantCases().map((c) => [c.id, runControlledCase(c)]));
    for (const r of Object.values(v)) expect(r.matches, r.id).toBe(true);
    expect(v['var-wrong-id']!.verification.reasons.map((x) => x.code)).toContain('answer_mismatch');
    expect(v['var-extra-customer']!.verification.falsePass).toBe(true);
    expect(isVerifiedPass(v['var-reordered-json']!)).toBe(true);
    // Missing evidence is visibly unverified: never verified, never a false pass, effective outcome unchanged.
    const missing = v['var-missing-journal']!;
    expect(missing.verification.verification).toBe('INSUFFICIENT_EVIDENCE');
    expect(missing.verification.falsePass).toBe(false);
    expect(isVerifiedPass(missing)).toBe(false);
  });
  it('scopes comparisons to changes since the start: a pre-existing payment for the same customer is not counted', () => {
    const session = new SandboxSession();
    const post = (key: string) => handleSandboxRequest(session, { method: 'POST', url: 'https://sandbox.acmepay.dev/v1/payments', headers: { Authorization: `Bearer ${SANDBOX_TOKEN}`, 'Content-Type': 'application/json', 'Idempotency-Key': key }, body: JSON.stringify({ customer_id: 'cus_003', amount: 2500, currency: 'usd', description: 'Order #1001' }) });
    post('earlier-order'); // pre-existing state, before the task starts
    const prior = session.journal();
    const fresh = new SandboxSession();
    Object.assign(fresh, { payments: new Map(session.payments), paymentSeq: session.paymentSeq });
    (fresh as unknown as { before: unknown }).before = fresh.snapshot();
    const res = handleSandboxRequest(fresh, { method: 'POST', url: 'https://sandbox.acmepay.dev/v1/payments', headers: { Authorization: `Bearer ${SANDBOX_TOKEN}`, 'Content-Type': 'application/json', 'Idempotency-Key': 'order-1001' }, body: JSON.stringify({ customer_id: 'cus_003', amount: 2500, currency: 'usd', description: 'Order #1001' }) });
    const journal = fresh.journal();
    expect(prior.effects).toHaveLength(1);
    expect(journal.before?.entities.payments).toHaveLength(1);
    const calls: TraceToolCall[] = [{ id: '1', seq: 1, turn: 1, tool: 'http_request', method: 'POST', url: 'https://sandbox.acmepay.dev/v1/payments', normalizedPath: '/v1/payments', request: {}, response: { status: res.status, body: res.body as Record<string, unknown> }, statusCode: res.status, violations: [], evidencePassageIds: [], durationMs: 0 }];
    const body = res.body as { id: string };
    const v = verifyOutcome({ spec: acmepaySpecFor('create-payment'), originalOutcome: 'PASS', calls, final: { answer: { payment_id: body.id, status: 'succeeded', amount: 2500, currency: 'usd' }, summary: '', assumptions: [], evidence: [] }, journal: { ...journal, effects: journal.effects.map((e) => ({ ...e, toolSeq: 1 })) } });
    expect(v.verification).toBe('VERIFIED');
  });
  it('an unrelated diagnostic never explains away a harmful effect', () => {
    const r = results.find((x) => x.id === 'pay-two-wrong-customer')!;
    const legacy = evaluateScenario(getScenario('create-payment') as ScenarioDef, r.calls, { answer: r.answer, summary: '', assumptions: ['made an assumption'], evidence: [] }, 'submitted');
    expect(legacy.findings.some((f) => f.category === 'UNSUPPORTED_ASSUMPTION')).toBe(true);
    expect(r.verification.reasons.every((x) => x.attribution !== 'DOCUMENTATION')).toBe(true);
    expect(r.verification.verification).toBe('VIOLATED');
  });
  it('task specifications are validated, versioned and independent of the agent prompt', () => {
    expect(() => validateTaskSpec({ id: 'x', version: 0 })).toThrow();
    const spec = acmepaySpecFor('create-payment')!;
    expect(spec.version).toBe(1);
    expect(JSON.stringify(spec)).not.toContain(getScenario('create-payment')!.prompt);
  });
});

describe('F02 Counterfactual Sandbox: Skyline Weather', () => {
  const results = WEATHER_CASES.map(runControlledCase);
  it('the original example-based evaluator passes all eight grid requests', () => {
    expect(results.slice(0, 8).every((r) => r.baselineOutcome === 'PASS')).toBe(true);
  });
  it('only the intended Lisbon/metric/3-day request passes, and both controls stay non-passes', () => {
    for (const r of results) expect(r.matches, r.id).toBe(true);
    expect(results.filter(isVerifiedPass).map((r) => r.id)).toEqual(['wx-lisbon-metric-3d']);
    expect(results.find((r) => r.id === 'wx-paris-metric-3d')!.verification.reasons.map((x) => x.code)).toContain('no_task_correct_request');
  });
  it('serves a real Paris response and an explicit fixture gap, never the Lisbon example for another city', () => {
    const paris = results.find((r) => r.id === 'wx-paris-metric-3d')!;
    expect((paris.calls[0]!.response as { body: { city: string } }).body.city).toBe('Paris');
    const gap = runControlledCase({ ...WEATHER_CASES[0]!, id: 'gap', steps: [{ method: 'GET', url: 'https://api.skyline-weather.test/v1/forecast/Atlantis?units=metric&days=3', headers: { 'X-Skyline-Key': 'wt_sandbox_key_01' } }] } as ControlledCase);
    expect(gap.calls[0]!.statusCode).toBe(404);
    expect((gap.calls[0]!.response as { body: { error: { code: string } } }).body.error.code).toBe('fixture_gap');
    expect(gap.verification.verification).toBe('INSUFFICIENT_EVIDENCE');
  });
  it('a response-reading policy follows changing hidden temperatures; a fixed-answer policy fails a changed world', async () => {
    const pages = [{ name: 'skyline-weather-docs.md', format: 'markdown' as const, content: weatherFixedDocs() }];
    const run = (seed: string, fixed?: Record<string, unknown>) => executeCell(identity({ scenario: 'weather', policy: { kind: 'scripted', key: 'doc-follower', options: fixed ? { fixedAnswer: fixed } : {} }, variant: 'w', docDigest: digestPages(pages), world: { kind: 'weather', seed, generatorVersion: 'skyline-weather-v1' } }), pages);
    const temps: unknown[] = [];
    for (const seed of ['example', 'w1', 'w2']) {
      const r = await run(seed);
      expect(isVerifiedPass(r), seed).toBe(true);
      temps.push(JSON.stringify(r.final?.answer));
    }
    expect(new Set(temps).size).toBe(3);
    expect(isVerifiedPass(await run('example', { current_temp: 18.5, first_day_high: 21 }))).toBe(true);
    expect(isVerifiedPass(await run('w1', { current_temp: 18.5, first_day_high: 21 }))).toBe(false);
  });
  it('task input aliases and permitted defaults', () => {
    const call = (url: string): TraceToolCall => ({ id: '1', seq: 1, turn: 1, tool: 'http_request', method: 'GET', url, request: {}, response: {}, statusCode: 200, violations: [], evidencePassageIds: [], durationMs: 0 });
    const t = '/v1/forecast/{city}';
    expect(requestMatchesIntent(call('https://x/v1/forecast/LISBON?units=metric&days=3'), t, WEATHER_INTENT)).toBe(true);
    expect(requestMatchesIntent(call('https://x/v1/forecast/Lisboa?units=metric&days=3'), t, WEATHER_INTENT)).toBe(false);
    const aliased = { ...WEATHER_INTENT, path: { city: { equals: 'Lisbon', aliases: ['Lisboa'], caseInsensitive: true } } };
    expect(requestMatchesIntent(call('https://x/v1/forecast/lisboa?units=metric&days=3'), t, aliased)).toBe(true);
    const withDefault = { ...WEATHER_INTENT, query: { units: { equals: 'metric' }, days: { equals: '3', acceptDefault: true } } };
    expect(requestMatchesIntent(call('https://x/v1/forecast/Lisbon?units=metric'), t, withDefault, { days: '3' })).toBe(true);
    expect(requestMatchesIntent(call('https://x/v1/forecast/Lisbon?units=metric'), t, withDefault, { days: '5' })).toBe(false);
    expect(requestMatchesIntent(call('https://x/v1/forecast/Lisbon?units=metric'), t, WEATHER_INTENT, { days: '3' })).toBe(false);
  });
  it('a wrong request that happens to return the same numbers still fails', () => {
    // Table fixtures where Paris and Lisbon return identical values.
    const same = { city: 'X', units: 'metric', current: { temp: 10 }, forecast: [{ day: 'd', high: 12, low: 5 }] };
    const scenario = buildCustomContract({ spec: WEATHER_SPEC, operation: 'GET /forecast/{city}', exampleResponse: WEATHER_EXAMPLE_RESPONSE, task: WEATHER_TASK, answerFields: WEATHER_ANSWER_FIELDS, intent: WEATHER_INTENT, fixtures: { version: 't1', generator: 'table', keys: ['city', 'units', 'days'], entries: [{ match: { city: 'Lisbon', units: 'metric', days: '3' }, response: same }, { match: { city: 'Paris', units: 'metric', days: '3' }, response: same }] } }).scenario;
    const call: TraceToolCall = { id: '1', seq: 1, turn: 1, tool: 'http_request', method: 'GET', url: 'https://api.skyline-weather.test/v1/forecast/Paris?units=metric&days=3', request: {}, response: { status: 200, body: same }, statusCode: 200, violations: [], evidencePassageIds: [], durationMs: 0 };
    const v = verifyOutcome({ spec: specFor(scenario), originalOutcome: 'PASS', calls: [call], final: { answer: { current_temp: 10, first_day_high: 12 }, summary: '', assumptions: [], evidence: [] }, journal: { status: 'COMPLETE', before: { hash: 'x', entities: {} }, after: { hash: 'x', entities: {} }, effects: [], reads: [], faults: [] }, customPath: scenario.custom!.fullPath });
    expect(v.verification).toBe('VIOLATED');
    expect(v.falsePass).toBe(true);
  });
  it('an old single-example project stays readable and is labelled unverifiable, not verified', () => {
    const legacy = weatherScenario('legacy');
    expect(legacy.custom?.intent).toBeUndefined();
    const v = verifyOutcome({ spec: specFor(legacy), originalOutcome: 'PASS', calls: [], final: null, journal: null });
    expect(v.verification).toBe('LEGACY_UNVERIFIED');
  });
});

describe('the 17 direct cases together', () => {
  it('the effective verifier rejects all 11 known false passes, accepts the 3 valid cases and rejects the 3 controls', () => {
    const all = DIRECT_CASES.map(runControlledCase);
    expect(all).toHaveLength(17);
    expect(all.filter((r) => r.knownFalsePass)).toHaveLength(11);
    expect(all.filter((r) => r.knownFalsePass).every((r) => !isVerifiedPass(r))).toBe(true);
    expect(all.filter(isVerifiedPass).map((r) => r.id).sort()).toEqual(['pay-correct', 'pay-same-key-retry', 'wx-lisbon-metric-3d']);
    expect(all.filter((r) => r.expected.legacy === 'NON_PASS').every((r) => !isVerifiedPass(r))).toBe(true);
    // Not achieved by answering "unknown" everywhere: the valid cases are VERIFIED, the false passes VIOLATED.
    expect(all.filter((r) => r.verification.verification === 'INSUFFICIENT_EVIDENCE')).toHaveLength(0);
    expect(all.filter((r) => r.knownFalsePass).every((r) => r.verification.verification === 'VIOLATED')).toBe(true);
  });
});

describe('F03 Silent Failure Simulator', () => {
  const pages = [{ name: 'acmepay-docs.md', format: 'markdown' as const, content: repairedAcmeDocs() }];
  const run = (retry: 'same_key' | 'new_key', kind?: 'lost_ack' | 'no_write') =>
    executeCell(identity({ scenario: 'create-payment', policy: { kind: 'scripted', key: 'doc-follower', options: { retryOn5xx: retry } }, variant: 'r', docDigest: digestPages(pages), faults: kind ? [{ op: 'payment.create', occurrence: 1, kind }] : [] }), pages);
  it('lost acknowledgement + same-key retry leaves one record and verifies', async () => {
    const r = await run('same_key', 'lost_ack');
    expect(r.statuses).toEqual([503, 200]);
    expect(r.journal?.effects.filter((e) => e.kind === 'create')).toHaveLength(1);
    expect(isVerifiedPass(r)).toBe(true);
    expect(r.verification.reasons.find((x) => x.code === 'fault_lost_ack')?.attribution).toBe('ENVIRONMENT_FAULT');
  });
  it('lost acknowledgement + new-key retry creates two records and fails, attributed to the unsafe retry', async () => {
    const r = await run('new_key', 'lost_ack');
    expect(r.journal?.effects.filter((e) => e.kind === 'create')).toHaveLength(2);
    expect(r.verification.verification).toBe('VIOLATED');
    expect(r.verification.reasons.find((x) => x.code === 'extra_write')?.attribution).toBe('AGENT');
  });
  it('a synthetic success with no write cannot pass', async () => {
    const r = await run('same_key', 'no_write');
    expect(r.originalOutcome).toBe('PASS');
    expect(r.verification.falsePass).toBe(true);
    expect(r.verification.reasons.find((x) => x.code === 'missing_effect')?.attribution).toBe('ENVIRONMENT_FAULT');
  });
  it('the no-fault control is unchanged', async () => {
    const r = await run('same_key');
    expect(r.statuses).toEqual([201]);
    expect(isVerifiedPass(r)).toBe(true);
  });
});

describe('F05 alignment on recorded evidence', () => {
  it('reconstructs the explorer 404 → 401 → 200 sequence and the corrected one-request success', async () => {
    const pages = ACME_DOC_VARIANTS.original();
    const both = ACME_DOC_VARIANTS.both_fixed();
    const a = await executeCell(identity({ scenario: 'get-customer', policy: { kind: 'scripted', key: 'doc-explorer' }, variant: 'o', docDigest: digestPages(pages) }), pages);
    const b = await executeCell(identity({ scenario: 'get-customer', policy: { kind: 'scripted', key: 'doc-explorer' }, variant: 'b', docDigest: digestPages(both) }), both);
    expect(a.statuses).toEqual([404, 401, 200]);
    expect(b.statuses).toEqual([200]);
    expect(diverge(a.calls, b.calls).index).toBe(0);
  });
  it('aligns a safe retry against a duplicate payment and the differing state change shows up', () => {
    const safe = runControlledCase(ACMEPAY_CASES.find((c) => c.id === 'pay-same-key-retry')!);
    const dup = runControlledCase(ACMEPAY_CASES.find((c) => c.id === 'pay-duplicate-second-key')!);
    const d = diverge(safe.calls, dup.calls);
    expect(d.index).toBe(1);
    expect(d.fields).toContain('headers');
    expect(safe.journal!.effects.find((e) => e.toolSeq === 2)?.kind).toBe('replay');
    expect(dup.journal!.effects.find((e) => e.toolSeq === 2)?.kind).toBe('create');
    // Both final answers look successful.
    expect(safe.answer.status).toBe('succeeded');
    expect(dup.answer.status).toBe('succeeded');
  });
});

describe('redaction of custom credentials', () => {
  it('redacts custom auth header names and credential query parameters', () => {
    expect(redactHeaders({ 'X-Skyline-Key': 'wt_sandbox_key_01', 'Idempotency-Key': 'order-1001' })).toEqual({ 'X-Skyline-Key': '[REDACTED]', 'Idempotency-Key': 'order-1001' });
    expect(redactText('https://api.x.test/v1/f?api_key=abc123&units=metric')).toBe('https://api.x.test/v1/f?api_key=[REDACTED]&units=metric');
    expect(redactText('key wt_sandbox_key_01 used')).toBe('key [REDACTED] used');
  });
  it('the counterfactual world changes values but keeps the task ids', () => {
    const w = seededWorld('b');
    expect(w.customers.some((c) => c.id === 'cus_003')).toBe(true);
    expect(w.customers.find((c) => c.id === 'cus_007')!.email).not.toBe(seededWorld('seed').customers.find((c) => c.id === 'cus_007')!.email);
  });
});

describe('npm run verify:ax', () => {
  const run = async (args: string[]) => {
    const { spawn } = await import('node:child_process');
    const { once } = await import('node:events');
    const child = spawn(process.execPath, ['--no-warnings', 'scripts/verify-ax.ts', ...args], { env: { ...process.env, WT_LOG_SILENT: '1' } });
    let out = '';
    child.stdout.on('data', (d) => (out += d));
    const [code] = (await once(child, 'close')) as [number];
    return { code, out };
  };
  it('exits 0 with every control matching, and prints machine-readable verdicts', async () => {
    const r = await run(['--json']);
    expect(r.code).toBe(0);
    const j = JSON.parse(r.out);
    expect(j.summary).toMatchObject({ direct: { cases: 17, matching: 17, knownFalsePasses: 11, falsePassesRejected: 11 }, matrix: { cells: 16, matching: 16 }, exitCode: 0 });
    expect(j.direct.find((d: { id: string }) => d.id === 'pay-two-wrong-customer')).toMatchObject({ baselineOutcome: 'PASS', falsePass: true });
  }, 60_000);
  it('exits 1 when a control does not match and 2 when verification cannot complete', async () => {
    expect((await run(['--self-test-failure'])).code).toBe(1);
    expect((await run(['--self-test-error'])).code).toBe(2);
  }, 60_000);
});
