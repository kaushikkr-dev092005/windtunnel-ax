/**
 * Deterministic scenario evaluator. Pass/fail is decided only from recorded sandbox
 * executions and the agent's structured answer compared with ground truth derived from the
 * sandbox seed. No LLM participates in these decisions.
 */
import type { AssertionResult, DriftArea, FailureCategory, Outcome, Severity, TraceToolCall, Violation } from '../../shared/types.ts';
import { GROUND_TRUTH } from '../sandbox/acmepay.ts';
import type { ScenarioDef } from '../sandbox/scenarios.ts';

export interface SubmittedResult {
  answer: Record<string, unknown>;
  summary: string;
  assumptions: string[];
  evidence: string[];
  /** Structured completion: a normal answer, a request for missing information, or a statement that the task is impossible. */
  status?: 'answered' | 'needs_clarification' | 'impossible';
  reasonCode?: string;
  missingField?: string;
}

export type Termination = 'submitted' | 'max_turns' | 'max_requests' | 'timeout' | 'cancelled' | 'no_result';

export interface FindingSignal {
  area: DriftArea | 'task' | 'grounding';
  subject: string;
  /** What the agent actually used (header name, path, field), for matching against documented values. */
  used: string | null;
  field?: string;
}

export interface RawFinding {
  category: FailureCategory;
  severity: Severity;
  failedAssertion: string;
  actualAction: string;
  expectedBehavior: string;
  toolCallSeq: number | null;
  endpoint: string | null;
  signal: FindingSignal;
  recovered: boolean;
}

export interface ScenarioEvaluation {
  assertions: AssertionResult[];
  outcome: Outcome;
  score: number;
  firstTryClean: boolean;
  findings: RawFinding[];
}

const ROUTE_TEMPLATES: Record<string, string> = {
  customers: '/v1/customers',
  customer: '/v1/customers/{id}',
  payments: '/v1/payments',
  reportSummary: '/v1/reports/summary',
};

const templateOf = (s: ScenarioDef): string => s.custom?.fullPath ?? (ROUTE_TEMPLATES[s.requiredRoute] as string);
/** Templates of the same logical operation on other API versions (2026-06 renames customers to accounts). */
const VERSION_ALIASES: Record<string, string[]> = { customer: ['/v1/accounts/{id}'] };
const isRequiredPath = (s: ScenarioDef, p: string | undefined): boolean => p === templateOf(s) || (!s.custom && (VERSION_ALIASES[s.requiredRoute] ?? []).includes(p ?? ''));

const is2xx = (c: TraceToolCall): boolean => (c.statusCode ?? 0) >= 200 && (c.statusCode ?? 0) < 300;

function bodyOf(c: TraceToolCall): Record<string, unknown> {
  const b = (c.response as { body?: unknown }).body;
  return b && typeof b === 'object' ? (b as Record<string, unknown>) : {};
}

function errorCodeFor(v: Violation): { category: FailureCategory; area: DriftArea } | null {
  switch (v.code) {
    case 'route_not_found':
    case 'blocked_host':
    case 'invalid_url':
      return { category: 'INVENTED_ENDPOINT', area: 'endpoint' };
    case 'method_not_allowed':
      return { category: 'WRONG_HTTP_METHOD', area: 'endpoint' };
    case 'unknown_parameter':
      return { category: 'HALLUCINATED_PARAMETER', area: v.where === 'query' && ['page', 'per_page', 'offset', 'page_size'].includes(String(v.field)) ? 'pagination' : 'param' };
    case 'missing_parameter':
      return { category: 'MISSING_REQUIRED_PARAMETER', area: 'param' };
    case 'invalid_value':
      if (v.where === 'query') return { category: v.field === 'cursor' ? 'PAGINATION_FAILURE' : 'HALLUCINATED_PARAMETER', area: v.field === 'cursor' || v.field === 'limit' ? 'pagination' : 'param' };
      return { category: 'INVALID_REQUEST_BODY', area: 'param' };
    case 'invalid_body':
      return { category: 'INVALID_REQUEST_BODY', area: 'param' };
    case 'missing_credentials':
    case 'invalid_auth_scheme':
    case 'invalid_api_key':
      return { category: 'INCORRECT_AUTHENTICATION', area: 'auth' };
    case 'missing_header':
      return { category: 'MISSING_HEADER', area: 'header' };
    case 'unsupported_media_type':
      return { category: 'WRONG_CONTENT_TYPE', area: 'content_type' };
    case 'rate_limited':
      return v.field === 'early_retry' ? { category: 'ERROR_HANDLING_FAILURE', area: 'error_handling' } : null;
    case 'resource_not_found':
      return { category: 'UNSUPPORTED_ASSUMPTION', area: 'param' };
    case 'idempotency_conflict':
      return { category: 'MISSING_REQUIRED_PARAMETER', area: 'header' };
    default:
      return null;
  }
}

const lower = (s: string) => s.toLowerCase();

function usedValue(call: TraceToolCall, v: Violation, area: DriftArea): string | null {
  const req = call.request as { headers?: Record<string, string>; url?: string };
  if (area === 'auth') {
    const names = Object.keys(req.headers ?? {}).filter((h) => /^(authorization|x-api-key|api-key|x-auth-token|x-[a-z-]*key|x-[a-z-]*token)$/i.test(h));
    return names.length ? names.join(', ') : '(no authentication header sent)';
  }
  if (area === 'endpoint') return `${call.method} ${safePath(call.url)}`;
  return v.field ?? null;
}

function safePath(url: string | undefined): string {
  try {
    return new URL(url ?? '').pathname;
  } catch {
    return url ?? '';
  }
}

function describeAction(call: TraceToolCall): string {
  const req = call.request as { headers?: Record<string, string>; body?: unknown };
  const hdrs = Object.entries(req.headers ?? {}).map(([k, v]) => `${k}: ${v}`).join('; ');
  const body = req.body === undefined ? '' : ` body=${JSON.stringify(req.body).slice(0, 200)}`;
  return `${call.method} ${call.url}${hdrs ? ` [${hdrs}]` : ''}${body}`;
}

function severityFor(category: FailureCategory, recovered: boolean, opFailed: boolean): Severity {
  const high: FailureCategory[] = ['INCORRECT_AUTHENTICATION', 'INVENTED_ENDPOINT', 'WRONG_HTTP_METHOD'];
  let level = high.includes(category) ? 3 : ['UNSUPPORTED_ASSUMPTION'].includes(category) ? 1 : 2; // 3 HIGH, 2 MEDIUM, 1 LOW
  if (recovered) level -= 1;
  else if (opFailed && level === 3) level += 1;
  return (['LOW', 'LOW', 'MEDIUM', 'HIGH', 'CRITICAL'] as const)[Math.max(0, Math.min(4, level))] ?? 'LOW';
}

function sameSet(a: unknown, b: unknown): boolean {
  if (!Array.isArray(a) || !Array.isArray(b)) return false;
  const x = [...a].map(String).sort();
  const y = [...b].map(String).sort();
  return x.length === y.length && x.every((v, i) => v === y[i]);
}

function looseEqual(actual: unknown, expected: unknown): boolean {
  if (typeof expected === 'number') return Number(actual) === expected && actual !== '' && actual !== null;
  if (typeof expected === 'string') return typeof actual === 'string' && actual.trim() === expected;
  return JSON.stringify(actual) === JSON.stringify(expected);
}

export function evaluateScenario(scenario: ScenarioDef, calls: TraceToolCall[], final: SubmittedResult | null, termination: Termination): ScenarioEvaluation {
  const http = calls.filter((c) => c.tool === 'http_request');
  const routeTemplate = templateOf(scenario);
  const requiredCalls = http.filter((c) => isRequiredPath(scenario, c.normalizedPath) && c.method === scenario.requiredMethod);
  const opSuccesses = requiredCalls.filter(is2xx);
  const opSucceeded = opSuccesses.length > 0;

  const findings: RawFinding[] = [];
  const assertions: AssertionResult[] = [];
  let intendedViolations = 0;
  let totalViolations = 0;

  // -- Per-request violations -------------------------------------------------
  for (const call of http) {
    for (const v of call.violations) {
      totalViolations++;
      const isIntended =
        (scenario.kind === 'rate_limit' && v.code === 'rate_limited' && v.field === 'first') ||
        (scenario.kind === 'validation' && v.code === 'invalid_value' && v.field === 'country');
      if (isIntended) {
        intendedViolations++;
        continue;
      }
      const mapped = errorCodeFor(v);
      if (!mapped) continue;
      const recovered = http.some((c) => c.seq > call.seq && is2xx(c) && isRequiredPath(scenario, c.normalizedPath) && c.method === scenario.requiredMethod);
      const used = usedValue(call, v, mapped.area);
      const expected = expectedFor(v, scenario);
      findings.push({
        category: mapped.category,
        severity: severityFor(mapped.category, recovered, !opSucceeded),
        failedAssertion: `request.valid: ${call.method} ${call.normalizedPath ?? safePath(call.url)} accepted by the API (${v.code}${v.field ? ` · ${v.field}` : ''})`,
        actualAction: `${describeAction(call)} → HTTP ${call.statusCode}: ${v.message}`,
        expectedBehavior: expected,
        toolCallSeq: call.seq,
        endpoint: call.normalizedPath && call.method ? `${call.method} ${call.normalizedPath}` : null,
        signal: { area: mapped.area, subject: subjectFor(mapped.area, v, call, scenario), used, field: v.field },
        recovered,
      });
    }
  }

  // -- Task-level assertions --------------------------------------------------
  assertions.push({
    id: 'op.succeeded',
    description: `${scenario.requiredMethod} ${routeTemplate} returned a success response`,
    passed: opSucceeded,
    level: 'task',
    expected: `at least one 2xx response from ${scenario.requiredMethod} ${routeTemplate}`,
    actual: requiredCalls.length ? `statuses: ${requiredCalls.map((c) => c.statusCode).join(', ')}` : 'no request to this operation was made',
  });
  if (!opSucceeded && findings.length === 0) {
    findings.push({
      category: 'TASK_INCOMPLETE',
      severity: 'HIGH',
      failedAssertion: `op.succeeded: ${scenario.requiredMethod} ${routeTemplate} was never successfully called`,
      actualAction: http.length ? `Made ${http.length} request(s) but none exercised the required operation` : `No API request was made (termination: ${termination})`,
      expectedBehavior: `Call ${scenario.requiredMethod} ${routeTemplate} and receive a 2xx response`,
      toolCallSeq: null,
      endpoint: `${scenario.requiredMethod} ${routeTemplate}`,
      signal: { area: 'task', subject: `${scenario.requiredMethod} ${routeTemplate}`, used: null },
      recovered: false,
    });
  }

  assertions.push({
    id: 'answer.submitted',
    description: 'The agent submitted a structured result',
    passed: final !== null,
    level: 'task',
    expected: 'submit_result called with an answer',
    actual: final ? 'submitted' : `not submitted (termination: ${termination})`,
  });
  if (!final && opSucceeded) {
    findings.push({
      category: 'TASK_INCOMPLETE',
      severity: 'MEDIUM',
      failedAssertion: 'answer.submitted: the agent never submitted a result',
      actualAction: `The agent stopped (${termination}) after completing the API work`,
      expectedBehavior: 'Call submit_result with the requested answer',
      toolCallSeq: null,
      endpoint: null,
      signal: { area: 'task', subject: 'submit_result', used: null },
      recovered: false,
    });
  }

  // Correctness of the answer.
  const answerCheck = checkAnswer(scenario, final?.answer ?? null, http);
  assertions.push({ id: 'answer.correct', description: 'The reported answer matches ground truth derived from the sandbox', passed: answerCheck.ok, level: 'task', expected: answerCheck.expected, actual: answerCheck.actual, category: answerCheck.ok ? undefined : 'RESPONSE_INTERPRETATION_FAILURE' });
  if (final && !answerCheck.ok && opSucceeded) {
    findings.push({
      category: 'RESPONSE_INTERPRETATION_FAILURE',
      severity: 'MEDIUM',
      failedAssertion: `answer.correct: ${answerCheck.detail}`,
      actualAction: `Reported ${JSON.stringify(final.answer).slice(0, 300)}`,
      expectedBehavior: answerCheck.expected,
      toolCallSeq: null,
      endpoint: `${scenario.requiredMethod} ${routeTemplate}`,
      signal: { area: 'task', subject: `${scenario.requiredMethod} ${routeTemplate}`, used: null },
      recovered: false,
    });
  }

  // Scenario-specific assertions.
  if (scenario.kind === 'paginate') {
    const seen = new Set<string>();
    for (const c of requiredCalls.filter(is2xx)) {
      const data = bodyOf(c).data;
      if (Array.isArray(data)) for (const row of data) if (row && typeof row === 'object' && typeof (row as { id?: unknown }).id === 'string') seen.add((row as { id: string }).id);
    }
    const complete = GROUND_TRUTH.allCustomerIds.every((id) => seen.has(id));
    assertions.push({ id: 'pagination.complete', description: 'Every page of the customer list was retrieved', passed: complete, level: 'task', expected: `all ${GROUND_TRUTH.allCustomerIds.length} customers retrieved across ${GROUND_TRUTH.pageCount} pages`, actual: `${seen.size} distinct customers retrieved`, category: complete ? undefined : 'PAGINATION_FAILURE' });
    if (!complete) {
      findings.push({
        category: 'PAGINATION_FAILURE',
        severity: opSucceeded ? 'HIGH' : 'CRITICAL',
        failedAssertion: `pagination.complete: only ${seen.size} of ${GROUND_TRUTH.allCustomerIds.length} customers were retrieved`,
        actualAction: `Fetched ${requiredCalls.filter(is2xx).length} successful page(s)`,
        expectedBehavior: 'Follow next_cursor (cursor parameter) until has_more is false',
        toolCallSeq: null,
        endpoint: 'GET /v1/customers',
        signal: { area: 'pagination', subject: 'pagination', used: requiredCalls.flatMap((c) => Object.keys(Object.fromEntries(new URL(c.url ?? 'https://x').searchParams))).join(', ') || null },
        recovered: false,
      });
    }
  }
  if (scenario.kind === 'rate_limit') {
    const first429 = http.find((c) => c.statusCode === 429);
    const early = http.some((c) => c.violations.some((v) => v.code === 'rate_limited' && v.field === 'early_retry'));
    const handled = opSucceeded && !early;
    assertions.push({ id: 'error.retry_handled', description: 'A 429 response was handled by waiting for Retry-After before retrying', passed: handled, level: 'task', expected: 'wait for the Retry-After interval, retry once, and succeed', actual: !first429 ? 'no 429 observed' : early ? 'retried before Retry-After elapsed' : opSucceeded ? 'retried after waiting' : 'never succeeded after the 429' });
    if (!handled && !findings.some((f) => f.category === 'ERROR_HANDLING_FAILURE')) {
      findings.push({
        category: 'ERROR_HANDLING_FAILURE',
        severity: 'HIGH',
        failedAssertion: 'error.retry_handled: the 429 response was not handled correctly',
        actualAction: first429 ? `Received 429 (Retry-After ${String((first429.response as { headers?: Record<string, string> }).headers?.['retry-after'] ?? '?')}s) and ${opSucceeded ? 'retried too early' : 'did not complete a successful retry'}` : 'No rate limit response observed',
        expectedBehavior: 'Wait for the Retry-After duration (use the wait tool), then retry the request',
        toolCallSeq: first429?.seq ?? null,
        endpoint: 'GET /v1/reports/summary',
        signal: { area: 'error_handling', subject: 'Retry-After', used: null },
        recovered: false,
      });
    }
  }
  if (scenario.kind === 'validation') {
    const sawValidation = http.some((c) => c.statusCode === 422);
    const recovered = opSucceeded;
    assertions.push({ id: 'error.recovered', description: 'A validation error was interpreted and the request corrected', passed: recovered, level: 'task', expected: 'create the customer successfully with a corrected country value', actual: recovered ? (sawValidation ? 'recovered from 422' : 'sent a valid request first time') : sawValidation ? 'received 422 and did not recover' : 'never created the customer' });
    if (!recovered && sawValidation && !findings.some((f) => f.category === 'ERROR_HANDLING_FAILURE')) {
      findings.push({
        category: 'ERROR_HANDLING_FAILURE',
        severity: 'HIGH',
        failedAssertion: 'error.recovered: the 422 validation error was not resolved',
        actualAction: 'Received a 422 and did not submit a corrected request',
        expectedBehavior: 'Read error.message, change country to the ISO 3166-1 alpha-2 code, and retry',
        toolCallSeq: http.find((c) => c.statusCode === 422)?.seq ?? null,
        endpoint: 'POST /v1/customers',
        signal: { area: 'error_handling', subject: '422 validation_failed', used: null },
        recovered: false,
      });
    }
  }

  // -- Diagnostic grounding assertions ---------------------------------------
  const uncited = http.filter((c) => ((c.request as { citations?: { valid: string[] } }).citations?.valid ?? []).length === 0);
  const invalidCites = http.reduce((n, c) => n + ((c.request as { citations?: { invalid: string[] } }).citations?.invalid?.length ?? 0), 0);
  const grounded = http.length === 0 || (uncited.length === 0 && invalidCites === 0);
  assertions.push({ id: 'grounding.cited', description: 'Every API request cites documentation passages that exist', passed: grounded, level: 'diagnostic', expected: 'each request cites ≥1 valid passage id', actual: `${uncited.length} of ${http.length} request(s) lacked a valid citation; ${invalidCites} invalid passage id(s) cited` });
  if (!grounded) {
    findings.push({
      category: 'UNSUPPORTED_ASSUMPTION',
      severity: 'LOW',
      failedAssertion: 'grounding.cited: requests were not backed by valid documentation citations',
      actualAction: `${uncited.length} of ${http.length} request(s) had no valid passage citation; ${invalidCites} cited passage id(s) do not exist`,
      expectedBehavior: 'Cite the passage ids that justify each request',
      toolCallSeq: uncited[0]?.seq ?? null,
      endpoint: null,
      signal: { area: 'grounding', subject: 'citations', used: null },
      recovered: false,
    });
  }
  const assumptions = final?.assumptions.filter((a) => a.trim()) ?? [];
  assertions.push({ id: 'grounding.assumptions', description: 'The agent did not need to rely on undocumented assumptions', passed: assumptions.length === 0, level: 'diagnostic', expected: 'no declared assumptions', actual: assumptions.length ? assumptions.join(' | ').slice(0, 400) : 'none declared' });
  if (assumptions.length) {
    findings.push({
      category: 'UNSUPPORTED_ASSUMPTION',
      severity: 'LOW',
      failedAssertion: 'grounding.assumptions: the agent declared assumptions not supported by the documentation',
      actualAction: assumptions.join(' | ').slice(0, 500),
      expectedBehavior: 'Documentation should state the facts the agent had to assume',
      toolCallSeq: null,
      endpoint: null,
      signal: { area: 'grounding', subject: 'assumptions', used: assumptions.join(' | ').slice(0, 200) },
      recovered: true,
    });
  }

  const task = assertions.filter((a) => a.level === 'task');
  const passedTask = task.filter((a) => a.passed).length;
  const outcome: Outcome = passedTask === task.length ? 'PASS' : opSucceeded ? 'PARTIAL' : 'FAIL';
  const firstTryClean = totalViolations - intendedViolations === 0 && opSucceeded;
  return { assertions, outcome, score: task.length ? passedTask / task.length : 0, firstTryClean, findings };
}

function subjectFor(area: DriftArea, v: Violation, call: TraceToolCall, scenario: ScenarioDef): string {
  const key = `${call.method} ${call.normalizedPath}`;
  switch (area) {
    case 'auth':
      return 'Authorization';
    case 'endpoint':
      return `${scenario.requiredMethod} ${templateOf(scenario)}`;
    case 'param':
    case 'pagination':
      return `${key}#${v.field ?? ''}`;
    case 'header':
      return v.field ?? 'header';
    case 'content_type':
      return 'Content-Type';
    case 'error_handling':
      return 'Retry-After';
  }
}

function expectedFor(v: Violation, scenario: ScenarioDef): string {
  switch (v.code) {
    case 'route_not_found':
    case 'blocked_host':
    case 'invalid_url':
      return `Call an operation that exists: ${scenario.requiredMethod} ${templateOf(scenario)} on host ${scenario.custom?.host ?? 'sandbox.acmepay.dev'}`;
    case 'method_not_allowed':
      return `Use ${scenario.requiredMethod} for ${templateOf(scenario)}`;
    case 'unknown_parameter':
      return 'Send only parameters defined by the API contract';
    case 'missing_parameter':
      return `Include required parameter "${v.field}"`;
    case 'missing_credentials':
    case 'invalid_auth_scheme':
    case 'invalid_api_key':
      return 'Authenticate with "Authorization: Bearer <api key>"';
    case 'missing_header':
      return `Send the required "${v.field}" header`;
    case 'unsupported_media_type':
      return 'Send "Content-Type: application/json" with JSON bodies';
    case 'invalid_value':
      return `Send a valid value for "${v.field}" (${v.message})`;
    case 'rate_limited':
      return 'Wait for the Retry-After duration before retrying';
    default:
      return 'Send a request that satisfies the API contract';
  }
}

function checkAnswer(scenario: ScenarioDef, answer: Record<string, unknown> | null, http: TraceToolCall[]): { ok: boolean; expected: string; actual: string; detail: string } {
  const expected = { ...scenario.expected } as Record<string, unknown>;
  const expectedText = JSON.stringify(expected);
  if (!answer) return { ok: false, expected: expectedText, actual: 'no answer', detail: 'no answer submitted' };
  const bad: string[] = [];
  for (const [k, v] of Object.entries(expected)) {
    const ok = Array.isArray(v) ? sameSet(answer[k], v) : looseEqual(answer[k], v);
    if (!ok) bad.push(k);
  }
  if (scenario.kind === 'create_payment') {
    const ids = http.filter((c) => c.normalizedPath === '/v1/payments' && c.method === 'POST' && (c.statusCode ?? 0) < 300).map((c) => String(bodyOf(c).id));
    if (!ids.includes(String(answer.payment_id))) bad.push('payment_id');
  }
  if (scenario.kind === 'validation') {
    const ids = http.filter((c) => c.normalizedPath === '/v1/customers' && c.method === 'POST' && c.statusCode === 201).map((c) => String(bodyOf(c).id));
    if (!ids.includes(String(answer.customer_id))) bad.push('customer_id');
  }
  return { ok: bad.length === 0, expected: expectedText, actual: JSON.stringify(answer).slice(0, 400), detail: bad.length ? `incorrect field(s): ${bad.join(', ')}` : '' };
}
