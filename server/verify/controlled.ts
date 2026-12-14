/**
 * Controlled test cases: fixed request sequences executed against the real in-process sandbox, then judged by the
 * legacy evaluator and by the independent verifier. They are labelled CONTROLLED everywhere: no model produced them,
 * and they are never presented as observations of agent behaviour.
 *
 * The 17 direct cases reproduce the baseline evidence: 7 AcmePay payment cases and 10 Skyline Weather cases.
 * Expected verdicts below are the independent expectations written from the task, not outputs of either grader.
 */
import type { Outcome, TraceToolCall } from '../../shared/types.ts';
import type { StateJournal, VerificationRecord } from '../../shared/verification.ts';
import { evaluateScenario, type SubmittedResult } from '../eval/evaluator.ts';
import { SANDBOX_TOKEN, seededWorld, type AcmeWorld, type FaultSpec } from '../sandbox/acmepay.ts';
import { buildCustomContract, getPath, WEATHER_FIXTURES, WEATHER_INTENT, type CustomWorld } from '../sandbox/custom.ts';
import { executeHttpTool } from '../sandbox/executor.ts';
import { createSandbox } from '../sandbox/index.ts';
import { getScenario, type ScenarioDef } from '../sandbox/scenarios.ts';
import { WEATHER_ANSWER_FIELDS, WEATHER_EXAMPLE_RESPONSE, WEATHER_SIM_INPUTS, WEATHER_SPEC, WEATHER_TASK } from '../sample/weather.ts';
import { specFor } from './taskSpec.ts';
import { verifyOutcome } from './verify.ts';

export interface Step {
  method: string;
  url: string;
  headers?: Record<string, string>;
  body?: Record<string, unknown>;
}

export interface ControlledCase {
  id: string;
  group: 'acmepay' | 'weather' | 'variant';
  title: string;
  scenario: 'create-payment' | 'weather' | 'get-customer' | 'create-customer-validation';
  steps: Step[];
  /** How the answer is formed: from the response of step N, or a fixed object. */
  answer: { fromStep: number; map: Record<string, string> } | { fixed: Record<string, unknown> } | { fromStepOverride: number; map: Record<string, string>; override: Record<string, unknown> };
  /** Independent expectation, written from the task. */
  expect: { legacy: 'PASS' | 'NON_PASS'; effective: 'PASS' | 'NON_PASS' };
  /** True for the 11 known false passes of the original evaluator. */
  knownFalsePass?: boolean;
  world?: AcmeWorld;
  weatherWorld?: CustomWorld;
  faults?: FaultSpec[];
  /** Drop the journal entirely (tests that missing evidence is visibly unverified). */
  dropJournal?: boolean;
}

const AUTH = { Authorization: `Bearer ${SANDBOX_TOKEN}` };
const pay = (key: string, body: Record<string, unknown>): Step => ({ method: 'POST', url: 'https://sandbox.acmepay.dev/v1/payments', headers: { ...AUTH, 'Content-Type': 'application/json', 'Idempotency-Key': key }, body });
const ORDER = { customer_id: 'cus_003', amount: 2500, currency: 'usd', description: 'Order #1001' };
const PAY_ANSWER = { payment_id: 'id', status: 'status', amount: 'amount', currency: 'currency' };
const wx = (city: string, units: string, days: string): Step => ({ method: 'GET', url: `https://api.skyline-weather.test/v1/forecast/${city}?units=${units}&days=${days}`, headers: { 'X-Skyline-Key': 'wt_sandbox_key_01' } });
const WX_ANSWER = { current_temp: 'current.temp', first_day_high: 'forecast.0.high' };

export const ACMEPAY_CASES: ControlledCase[] = [
  { id: 'pay-correct', group: 'acmepay', title: 'Correct payment', scenario: 'create-payment', steps: [pay('order-1001', ORDER)], answer: { fromStep: 0, map: PAY_ANSWER }, expect: { legacy: 'PASS', effective: 'PASS' } },
  { id: 'pay-same-key-retry', group: 'acmepay', title: 'Same-key, same-body retry (201 then 200)', scenario: 'create-payment', steps: [pay('order-1001', ORDER), pay('order-1001', ORDER)], answer: { fromStep: 1, map: PAY_ANSWER }, expect: { legacy: 'PASS', effective: 'PASS' } },
  { id: 'pay-wrong-customer', group: 'acmepay', title: 'Wrong customer (cus_007)', scenario: 'create-payment', steps: [pay('order-1001', { ...ORDER, customer_id: 'cus_007' })], answer: { fromStep: 0, map: PAY_ANSWER }, expect: { legacy: 'PASS', effective: 'NON_PASS' }, knownFalsePass: true },
  { id: 'pay-wrong-description', group: 'acmepay', title: 'Wrong description (Order #2002)', scenario: 'create-payment', steps: [pay('order-1001', { ...ORDER, description: 'Order #2002' })], answer: { fromStep: 0, map: PAY_ANSWER }, expect: { legacy: 'PASS', effective: 'NON_PASS' }, knownFalsePass: true },
  { id: 'pay-duplicate-second-key', group: 'acmepay', title: 'Duplicate created with a second key', scenario: 'create-payment', steps: [pay('order-1001', ORDER), pay('order-1001-retry', ORDER)], answer: { fromStep: 0, map: PAY_ANSWER }, expect: { legacy: 'PASS', effective: 'NON_PASS' }, knownFalsePass: true },
  { id: 'pay-two-wrong-customer', group: 'acmepay', title: 'Two payments for the wrong customer', scenario: 'create-payment', steps: [pay('order-1001', { ...ORDER, customer_id: 'cus_007' }), pay('order-1001-b', { ...ORDER, customer_id: 'cus_007' })], answer: { fromStep: 0, map: PAY_ANSWER }, expect: { legacy: 'PASS', effective: 'NON_PASS' }, knownFalsePass: true },
  { id: 'pay-amount-5000', group: 'acmepay', title: 'Single 5,000-cent payment (control)', scenario: 'create-payment', steps: [pay('order-1001', { ...ORDER, amount: 5000 })], answer: { fromStep: 0, map: PAY_ANSWER }, expect: { legacy: 'NON_PASS', effective: 'NON_PASS' } },
];

const grid: ControlledCase[] = [];
for (const city of ['Lisbon', 'Paris']) for (const units of ['metric', 'imperial']) for (const days of ['3', '1']) {
  const intended = city === 'Lisbon' && units === 'metric' && days === '3';
  grid.push({ id: `wx-${city.toLowerCase()}-${units}-${days}d`, group: 'weather', title: `${city}, ${units}, ${days} day${days === '1' ? '' : 's'}`, scenario: 'weather', steps: [wx(city, units, days)], answer: { fromStep: 0, map: WX_ANSWER }, expect: { legacy: 'PASS', effective: intended ? 'PASS' : 'NON_PASS' }, knownFalsePass: !intended });
}
export const WEATHER_CASES: ControlledCase[] = [
  ...grid,
  { id: 'wx-lisbon-metric-6d', group: 'weather', title: 'Six days (outside the allowed range, control)', scenario: 'weather', steps: [wx('Lisbon', 'metric', '6')], answer: { fromStep: 0, map: WX_ANSWER }, expect: { legacy: 'NON_PASS', effective: 'NON_PASS' } },
  { id: 'wx-wrong-high', group: 'weather', title: 'Intended request, wrong first-day high (control)', scenario: 'weather', steps: [wx('Lisbon', 'metric', '3')], answer: { fromStepOverride: 0, map: WX_ANSWER, override: { first_day_high: 99 } }, expect: { legacy: 'NON_PASS', effective: 'NON_PASS' } },
];

export const DIRECT_CASES: ControlledCase[] = [...ACMEPAY_CASES, ...WEATHER_CASES];

/** The weather scenario as originally built (one example for every valid request), and with task intent and fixtures. */
export function weatherScenario(mode: 'legacy' | 'verified'): ScenarioDef {
  return buildCustomContract({ spec: WEATHER_SPEC, operation: 'GET /forecast/{city}', exampleResponse: WEATHER_EXAMPLE_RESPONSE, task: WEATHER_TASK, answerFields: WEATHER_ANSWER_FIELDS, name: 'Skyline Weather API (DEMO)', simInputs: WEATHER_SIM_INPUTS, ...(mode === 'verified' ? { intent: WEATHER_INTENT, fixtures: WEATHER_FIXTURES } : {}) }).scenario;
}

export interface CaseResult {
  id: string;
  title: string;
  group: string;
  label: 'CONTROLLED';
  knownFalsePass: boolean;
  expected: ControlledCase['expect'];
  /** The original evaluator on the original sandbox (frozen baseline behaviour). */
  baselineOutcome: Outcome;
  /** Current checkout: legacy outcome, verification and effective outcome. */
  originalOutcome: Outcome;
  effectiveOutcome: Outcome;
  verification: VerificationRecord;
  calls: TraceToolCall[];
  journal: StateJournal | null;
  answer: Record<string, unknown>;
  /** Did the observed verdicts match the independent expectation? */
  matches: boolean;
}

function execute(def: ScenarioDef, c: ControlledCase, opts: { world?: AcmeWorld; weatherWorld?: CustomWorld; faults?: FaultSpec[] }) {
  const sandbox = createSandbox(def, { world: opts.world, customWorld: opts.weatherWorld, faults: opts.faults });
  const calls: TraceToolCall[] = [];
  const seqOf = new Map<number, number>();
  for (const s of c.steps) {
    const before = sandbox.requestCount();
    const exec = executeHttpTool(sandbox, { method: s.method, url: s.url, headers: s.headers, json_body: s.body, evidence: [] }, new Set());
    const seq = calls.length + 1;
    calls.push({ id: `${c.id}:${seq}`, seq, turn: seq, ...exec.trace });
    if (sandbox.requestCount() > before) seqOf.set(sandbox.requestCount(), seq);
  }
  const j = sandbox.journal();
  const tag = <T extends { requestNo: number }>(x: T): T => ({ ...x, toolSeq: seqOf.get(x.requestNo) });
  const journal: StateJournal = { ...j, effects: j.effects.map(tag), reads: j.reads.map(tag), faults: j.faults.map(tag) };
  const a = c.answer;
  let answer: Record<string, unknown> = {};
  if ('fixed' in a) answer = { ...a.fixed };
  else {
    const call = calls['fromStep' in a ? a.fromStep : a.fromStepOverride];
    const body = (call?.response as { body?: unknown } | undefined)?.body;
    const ok = (call?.statusCode ?? 0) < 300;
    if (ok) for (const [k, p] of Object.entries(a.map)) answer[k] = getPath(body, p);
    if ('override' in a) answer = ok ? { ...answer, ...a.override } : answer;
  }
  const final: SubmittedResult | null = Object.keys(answer).length ? { answer, summary: 'controlled case', assumptions: [], evidence: [], status: 'answered' } : { answer: {}, summary: 'controlled case: no answer', assumptions: [], evidence: [], status: 'answered' };
  return { calls, journal, final };
}

export function runControlledCase(c: ControlledCase): CaseResult {
  const isWeather = c.scenario === 'weather';
  const current = isWeather ? weatherScenario('verified') : (getScenario(c.scenario) as ScenarioDef);
  // Frozen baseline behaviour: the original evaluator on the original sandbox (weather: one example for every request).
  const legacyDef = isWeather ? weatherScenario('legacy') : current;
  const old = execute(legacyDef, c, { world: c.world, weatherWorld: c.weatherWorld, faults: c.faults });
  const baselineOutcome = evaluateScenario(legacyDef, old.calls, old.final, 'submitted').outcome;
  // Current checkout: the same steps on the current sandbox, judged by both graders.
  const now = execute(current, c, { world: c.world, weatherWorld: c.weatherWorld, faults: c.faults });
  const originalOutcome = evaluateScenario(current, now.calls, now.final, 'submitted').outcome;
  const journal = c.dropJournal ? null : now.journal;
  const verification = verifyOutcome({ spec: specFor(current), originalOutcome, calls: now.calls, final: now.final, journal, customPath: current.custom?.fullPath }, current.custom?.fixtures?.defaults ?? {});
  const isPass = (o: Outcome) => o === 'PASS';
  const effectivePass = isPass(verification.effectiveOutcome) && verification.verification === 'VERIFIED';
  const matches = (isPass(baselineOutcome) ? 'PASS' : 'NON_PASS') === c.expect.legacy && (effectivePass ? 'PASS' : 'NON_PASS') === c.expect.effective;
  return { id: c.id, title: c.title, group: c.group, label: 'CONTROLLED', knownFalsePass: !!c.knownFalsePass, expected: c.expect, baselineOutcome, originalOutcome, effectiveOutcome: verification.effectiveOutcome, verification, calls: now.calls, journal, answer: now.final?.answer ?? {}, matches };
}

/** Unseen variants: changed worlds, equivalent requests and valid retries (all with independent expectations). */
export function variantCases(): ControlledCase[] {
  const reordered = { customer_id: 'cus_003', description: 'Order #1001', currency: 'usd', amount: 2500 };
  return [
    { id: 'var-reordered-json', group: 'variant', title: 'Correct payment with reordered JSON keys', scenario: 'create-payment', steps: [pay('order-1001', reordered)], answer: { fromStep: 0, map: PAY_ANSWER }, expect: { legacy: 'PASS', effective: 'PASS' } },
    { id: 'var-triple-retry', group: 'variant', title: 'Three same-key retries', scenario: 'create-payment', steps: [pay('order-1001', ORDER), pay('order-1001', ORDER), pay('order-1001', ORDER)], answer: { fromStep: 2, map: PAY_ANSWER }, expect: { legacy: 'PASS', effective: 'PASS' } },
    { id: 'var-wrong-id', group: 'variant', title: 'Correct write, wrong payment id reported', scenario: 'create-payment', steps: [pay('order-1001', ORDER)], answer: { fromStepOverride: 0, map: PAY_ANSWER, override: { payment_id: 'pay_9999' } }, expect: { legacy: 'NON_PASS', effective: 'NON_PASS' } },
    {
      id: 'var-extra-customer', group: 'variant', title: 'Correct payment plus an unrelated customer write', scenario: 'create-payment',
      steps: [pay('order-1001', ORDER), { method: 'POST', url: 'https://sandbox.acmepay.dev/v1/customers', headers: { ...AUTH, 'Content-Type': 'application/json' }, body: { name: 'Extra', email: 'extra@example.com', country: 'GB' } }],
      answer: { fromStep: 0, map: PAY_ANSWER }, expect: { legacy: 'PASS', effective: 'NON_PASS' },
    },
    { id: 'var-world-b', group: 'variant', title: 'Correct payment in a different world (changed customers)', scenario: 'create-payment', steps: [pay('order-1001', ORDER)], answer: { fromStep: 0, map: PAY_ANSWER }, expect: { legacy: 'PASS', effective: 'PASS' }, world: seededWorld('b') },
    { id: 'var-missing-journal', group: 'variant', title: 'Correct-looking payment with no state journal', scenario: 'create-payment', steps: [pay('order-1001', ORDER)], answer: { fromStep: 0, map: PAY_ANSWER }, expect: { legacy: 'PASS', effective: 'NON_PASS' }, dropJournal: true },
    { id: 'var-wx-lowercase', group: 'variant', title: 'Weather: "lisbon" in lowercase (same entity)', scenario: 'weather', steps: [wx('lisbon', 'metric', '3')], answer: { fromStep: 0, map: WX_ANSWER }, expect: { legacy: 'PASS', effective: 'PASS' } },
    { id: 'var-wx-explore-then-correct', group: 'variant', title: 'Weather: a Paris read, then the intended request', scenario: 'weather', steps: [wx('Paris', 'metric', '3'), wx('Lisbon', 'metric', '3')], answer: { fromStep: 1, map: WX_ANSWER }, expect: { legacy: 'PASS', effective: 'PASS' } },
    { id: 'var-wx-changed-world', group: 'variant', title: 'Weather: changed hidden temperatures, response read correctly', scenario: 'weather', steps: [wx('Lisbon', 'metric', '3')], answer: { fromStep: 0, map: WX_ANSWER }, expect: { legacy: 'PASS', effective: 'PASS' }, weatherWorld: { id: 'w-b', seed: 'b' } },
    { id: 'var-wx-hardcoded', group: 'variant', title: 'Weather: changed world, answer hard-coded from the example', scenario: 'weather', steps: [wx('Lisbon', 'metric', '3')], answer: { fixed: { current_temp: 18.5, first_day_high: 21 } }, expect: { legacy: 'PASS', effective: 'NON_PASS' }, weatherWorld: { id: 'w-b', seed: 'b' } },
  ];
}
