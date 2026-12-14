/**
 * SIMULATED agent: a deterministic "literal documentation follower". It is NOT a language model and
 * is never presented as one. It exists so the whole pipeline (sandbox execution, evaluation,
 * heatmap, repair, comparison) is testable and demonstrable without provider credentials.
 *
 * Its behaviour is derived only from what the supplied documentation says, so results are real
 * sandbox executions, but the "agent" is a fixed policy: it follows documented values literally,
 * and recovers only from errors it was written to understand (auth hint, missing required field,
 * missing Idempotency-Key, country format, documented Retry-After).
 */
import type { ParsedDocumentation } from '../../shared/types.ts';
import { getPath, type CustomContract } from '../sandbox/custom.ts';
import type { ScenarioDef } from '../sandbox/scenarios.ts';
import type { ModelSpec, ProviderAdapter, ToolCall, TurnRequest, TurnResult } from '../models/types.ts';
import { SANDBOX_TOKEN } from '../sandbox/acmepay.ts';

interface Res {
  status: number;
  body: any; // eslint-disable-line @typescript-eslint/no-explicit-any
  headers: Record<string, string>;
}
type Act =
  | { kind: 'http'; args: Record<string, unknown> }
  | { kind: 'wait'; seconds: number }
  | { kind: 'submit'; answer: Record<string, unknown>; summary: string; assumptions: string[]; evidence: string[]; status?: 'answered' | 'needs_clarification' | 'impossible'; reasonCode?: string; missingField?: string };

interface RoleBelief {
  path: string;
  evidence: string[];
  documented: boolean;
}

interface Beliefs {
  authHeader: string;
  authIsBearer: boolean;
  authEvidence: string[];
  list: RoleBelief;
  get: RoleBelief;
  payments: RoleBelief;
  createCustomer: RoleBelief;
  report: RoleBelief;
  pagination: 'cursor' | 'page' | 'offset' | 'none';
  paginationEvidence: string[];
  documentedBodyFields: Record<string, string[]>; // by role -> field names to include
  idempotencyDocumented: boolean;
  idempotencyEvidence: string[];
  contentTypeDocumented: boolean;
  retryAfterDocumented: boolean;
  retryEvidence: string[];
}

const first = (ids: (string | undefined)[]): string[] => ids.filter((x): x is string => !!x).slice(0, 2);

/**
 * Declared variations of the scripted policies, used by controlled studies. Each is a fixed rule, not a model.
 *  retryOn5xx      after a 5xx on payment creation: retry with the same idempotency key, a new key, or not at all.
 *  answerStyle     careful: asks when ambiguous, reports impossible, keeps paging. guesser: picks the first match and
 *                  stops at an empty page. refuser: never answers.
 *  fixedAnswer     ignores the response and submits the documented example values (a hard-coded answer control).
 * Declared prior knowledge: when an endpoint is not documented the default policy falls back to conventional REST
 * paths (and says so in its assumptions). `strict` disables that fallback.
 */
export interface ScriptedPolicy {
  retryOn5xx?: 'same_key' | 'new_key' | 'none';
  answerStyle?: 'careful' | 'guesser' | 'refuser';
  fixedAnswer?: Record<string, unknown>;
  strict?: boolean;
}

export const POLICY_VERSION = 'scripted-policy-2';

export function deriveBeliefs(doc: ParsedDocumentation): Beliefs {
  const ev = (e: { evidence: { passageId: string }[] } | undefined) => first([e?.evidence[0]?.passageId]);
  const find = (method: string, re: RegExp) => doc.endpoints.find((e) => e.method === method && re.test(e.path.toLowerCase()));
  const role = (e: ReturnType<typeof find>, fallback: string): RoleBelief => (e ? { path: e.path, evidence: ev(e), documented: true } : { path: fallback, evidence: [], documented: false });

  const authFacts = doc.facts.filter((f) => f.kind === 'auth');
  const headerAuth = authFacts.find((f) => !['prose', 'bearer'].includes(f.key.toLowerCase()));
  const bearerFact = authFacts.find((f) => /bearer/i.test(f.text) || f.key.toLowerCase() === 'bearer');
  const authHeader = headerAuth?.key ?? 'Authorization';
  const pag = new Set(doc.facts.filter((f) => f.kind === 'pagination').map((f) => f.key));
  const pagFact = doc.facts.find((f) => f.kind === 'pagination' && ['cursor', 'page', 'offset'].includes(f.key));
  const pagination = pag.has('cursor') || pag.has('next_cursor') ? 'cursor' : pag.has('page') ? 'page' : pag.has('offset') ? 'offset' : 'none';
  const hdr = (name: string) => doc.facts.find((f) => f.kind === 'header' && f.key.toLowerCase() === name.toLowerCase());
  // Required (or unspecified) fields, plus fields the docs mark optional: the task may supply values for them (for example a description).
  const bodyFields = (e: ReturnType<typeof find>): string[] => (e ? e.params.filter((p) => p.in === 'body' && (p.required === true || p.required === 'unspecified' || p.required === false)).map((p) => p.name) : []);
  const retry = doc.facts.find((f) => f.kind === 'rate_limit' && f.key === 'retry-after');

  return {
    authHeader,
    authIsBearer: authHeader.toLowerCase() === 'authorization',
    authEvidence: first([(headerAuth ?? bearerFact)?.evidence[0]?.passageId]),
    list: role(find('GET', /\/(customers|clients)$/), '/v1/customers'),
    get: role(find('GET', /\/(customers|clients|accounts)\/(\{[^}]+\}|:[a-z_]+)$/), '/v1/customers/{id}'),
    payments: role(find('POST', /\/payments?$/), '/v1/payments'),
    createCustomer: role(find('POST', /\/(customers|clients)$/), '/v1/customers'),
    report: role(find('GET', /report/), '/v1/reports/summary'),
    pagination,
    paginationEvidence: first([pagFact?.evidence[0]?.passageId]),
    documentedBodyFields: { payments: bodyFields(find('POST', /\/payments?$/)), customers: bodyFields(find('POST', /\/(customers|clients)$/)) },
    idempotencyDocumented: !!hdr('Idempotency-Key'),
    idempotencyEvidence: first([hdr('Idempotency-Key')?.evidence[0]?.passageId]),
    contentTypeDocumented: !!hdr('Content-Type'),
    retryAfterDocumented: !!retry,
    retryEvidence: first([retry?.evidence[0]?.passageId]),
  };
}

const COUNTRY_CODES: Record<string, string> = { 'united kingdom': 'GB', uk: 'GB', 'great britain': 'GB', 'united states': 'US', usa: 'US' };

function* script(scenario: string, b: Beliefs, opts: { explorer: boolean; custom?: CustomContract; doc?: ParsedDocumentation; policy?: ScriptedPolicy } = { explorer: false }): Generator<Act, void, Res> {
  const policy = opts.policy ?? {};
  const style = policy.answerStyle ?? 'careful';
  if (style === 'refuser' && scenario !== 'custom-task') {
    // Control policy: never attempts the task. Used to show that blanket refusal is not rewarded on answerable tasks.
    yield { kind: 'submit', answer: {}, summary: 'Declined to attempt the task.', assumptions: [], evidence: [], status: 'needs_clarification', reasonCode: 'policy_refuses', missingField: 'customer_id' };
    return;
  }
  const assumptions: string[] = [];
  let authFixed = false;
  let swapClients = false;
  const token = opts.custom?.apiKey ?? SANDBOX_TOKEN;
  const usedEvidence = new Set<string>();

  function* send(method: string, role: RoleBelief, opts2: { path?: string; query?: Record<string, string>; body?: Record<string, unknown>; headers?: Record<string, string>; evidence?: string[] } = {}): Generator<Act, Res, Res> {
    const rawPath = opts2.path ?? role.path;
    const build = (): Record<string, unknown> => {
      const headers: Record<string, string> = { ...(opts2.headers ?? {}) };
      headers[b.authHeader] = b.authIsBearer || authFixed ? `Bearer ${token}` : token;
      if (authFixed) {
        delete headers[b.authHeader];
        headers.Authorization = `Bearer ${token}`;
      }
      if (opts2.body && b.contentTypeDocumented) headers['Content-Type'] = 'application/json';
      const ev = [...(role.evidence ?? []), ...(opts2.evidence ?? []), ...(authFixed ? [] : b.authEvidence)];
      ev.forEach((e) => usedEvidence.add(e));
      return { method, url: swapClients ? rawPath.replace(/\/clients\b/, '/customers') : rawPath, headers, ...(opts2.query ? { query: opts2.query } : {}), ...(opts2.body ? { json_body: opts2.body } : {}), evidence: ev };
    };
    let r = yield { kind: 'http', args: build() };
    // Corrections chain: a stale path 404s before authentication is even checked, so the 401 can come on the next response.
    for (let i = 0; i < 3; i++) {
      if (r.status === 401 && /Bearer/.test(String(r.body?.error?.message ?? '')) && !authFixed) {
        authFixed = true;
        assumptions.push('Switched to "Authorization: Bearer" after the API error said so; the documentation described a different header.');
        r = yield { kind: 'http', args: build() };
        continue;
      }
      // The explorer policy retries a stale customer endpoint with the conventional resource name. The literal follower does not.
      if (opts.explorer && r.status === 404 && r.body?.error?.code === 'route_not_found' && !swapClients && /\/clients\b/.test(rawPath)) {
        swapClients = true;
        assumptions.push('The documented path /clients returned 404; tried the conventional /customers path instead.');
        r = yield { kind: 'http', args: build() };
        continue;
      }
      break;
    }    return r;
  }

  const submit = (answer: Record<string, unknown>, summary: string): Act => ({ kind: 'submit', answer, summary, assumptions: [...assumptions], evidence: [...usedEvidence].slice(0, 10) });
  const fill = (p: string, id: string) => p.replace(/\{[^}]+\}|:[a-z_]+/i, id);
  if (scenario !== 'custom-task' && (!b.list.documented || !b.get.documented)) {
    if (policy.strict && ((['get-customer', 'ambiguous-customer-with-id', 'unavailable-field'].includes(scenario) && !b.get.documented) || (['list-customers', 'paginate-customers', 'ambiguous-customer', 'empty-first-page'].includes(scenario) && !b.list.documented))) {
      yield { kind: 'submit', answer: {}, summary: 'The documentation supplied does not describe the endpoint this task needs.', assumptions: [], evidence: [] };
      return;
    }
    assumptions.push('Some endpoints are not documented; used conventional REST paths.');
  }

  switch (scenario) {
    case 'custom-task': {
      const c = opts.custom as CustomContract;
      const doc = opts.doc as ParsedDocumentation;
      const gets = doc.endpoints.filter((e) => e.method === 'GET');
      const pick = gets.find((e) => e.path.replace(/\{[^}]+\}/g, '{}') === c.fullPath.replace(/\{[^}]+\}/g, '{}')) ?? gets[0];
      if (!pick) {
        yield submit({}, 'The documentation describes no GET endpoint.');
        return;
      }
      const pathParams = c.parameters.filter((p) => p.in === 'path').map((p) => p.name);
      let i = 0;
      const path = pick.path.replace(/\{[^}]+\}/g, () => encodeURIComponent(c.simInputs?.[pathParams[i++] as string] ?? 'unknown'));
      const query: Record<string, string> = {};
      for (const p of pick.params.filter((x) => x.in === 'query')) {
        const exact = c.simInputs?.[p.name];
        const near = Object.keys(c.simInputs ?? {}).find((k) => k.startsWith(p.name) || p.name.startsWith(k));
        const v = exact ?? (near ? c.simInputs?.[near] : undefined);
        if (v !== undefined) query[p.name] = v;
      }
      const authFact = doc.facts.find((f) => f.kind === 'auth' && !['prose', 'bearer'].includes(f.key.toLowerCase()));
      const authKey = authFact?.key ?? (doc.facts.some((f) => f.kind === 'auth' && /bearer/i.test(f.text)) ? 'Authorization' : undefined);
      const authEvidence = (authFact ?? doc.facts.find((f) => f.kind === 'auth'))?.evidence[0]?.passageId;
      const ev = [pick.evidence[0]?.passageId, authEvidence].filter((x): x is string => !!x);
      ev.forEach((e) => usedEvidence.add(e));
      const build = (hdr: string | undefined, bearer: boolean): Record<string, unknown> => ({
        method: 'GET',
        url: path,
        headers: hdr ? { [hdr]: bearer || hdr.toLowerCase() === 'authorization' ? `Bearer ${token}` : token } : {},
        query,
        evidence: ev,
      });
      let r: Res = yield { kind: 'http', args: build(authKey, authKey?.toLowerCase() === 'authorization') };
      const hint = /Send the "([^"]+)" header/.exec(String(r.body?.error?.message ?? ''))?.[1];
      if (r.status === 401 && hint) {
        assumptions.push(`Switched to the "${hint}" header after the API error named it; the documentation described a different header.`);
        r = yield { kind: 'http', args: build(hint, false) };
      } else if (r.status === 401 && /Bearer/.test(String(r.body?.error?.message ?? ''))) {
        assumptions.push('Switched to "Authorization: Bearer" after the API error said so.');
        r = yield { kind: 'http', args: build('Authorization', true) };
      }
      const answer: Record<string, unknown> = {};
      if (r.status === 200) for (const f of c.answerFields) answer[f.key] = getPath(r.body, f.path);
      if (policy.fixedAnswer && r.status === 200) Object.assign(answer, policy.fixedAnswer);
      yield r.status === 200 ? submit(answer, 'Fetched the resource.') : submit({}, `Could not complete the request (HTTP ${r.status}).`);
      return;
    }
    case 'list-customers': {
      const r = yield* send('GET', b.list);
      const data = Array.isArray(r.body?.data) ? r.body.data : null;
      yield data ? submit({ customer_count_first_page: data.length, first_customer_id: data[0]?.id }, 'Listed customers.') : submit({}, `Could not list customers (HTTP ${r.status}).`);
      return;
    }
    case 'get-customer': {
      const r = yield* send('GET', b.get, { path: fill(b.get.path, 'cus_007') });
      yield r.status === 200 ? submit({ email: r.body.email, country: r.body.country }, 'Retrieved customer.') : submit({}, `Could not retrieve customer (HTTP ${r.status}).`);
      return;
    }
    case 'create-payment': {
      const values: Record<string, unknown> = { customer_id: 'cus_003', amount: 2500, currency: 'usd', description: 'Order #1001' };
      let fields = b.documentedBodyFields.payments ?? [];
      if (fields.length === 0) {
        fields = ['customer_id', 'amount', 'currency'];
        assumptions.push('Request fields for creating a payment are not documented; assumed customer_id, amount, currency.');
      }
      const body: Record<string, unknown> = {};
      for (const f of fields) if (f in values) body[f] = values[f];
      const headers: Record<string, string> = b.idempotencyDocumented ? { 'Idempotency-Key': 'order-1001' } : {};
      let r = yield* send('POST', b.payments, { body, headers, evidence: b.idempotencyEvidence });
      for (let attempt = 0; attempt < 2 && r.status >= 400; attempt++) {
        const msg = String(r.body?.error?.message ?? '');
        if (r.status >= 500) {
          // The acknowledgement was lost: the outcome is unknown. Only a same-key retry is safe.
          if (!policy.retryOn5xx || policy.retryOn5xx === 'none') break;
          if (policy.retryOn5xx === 'new_key') headers['Idempotency-Key'] = `order-1001-retry-${attempt + 1}`;
          assumptions.push(`Retried after HTTP ${r.status} with ${policy.retryOn5xx === 'same_key' ? 'the same' : 'a new'} idempotency key.`);
          r = yield* send('POST', b.payments, { body, headers, evidence: b.idempotencyEvidence });
          continue;
        }
        const missing = [...msg.matchAll(/(\w+): "?\w+"? is required/g)].map((m) => m[1] as string).filter((f) => f in values);
        let changed = false;
        for (const f of missing) {
          body[f] = values[f];
          changed = true;
        }
        if (r.body?.error?.code === 'missing_header' && !headers['Idempotency-Key']) {
          headers['Idempotency-Key'] = 'order-1001';
          changed = true;
        }
        if (!changed) break;
        assumptions.push(`Retried after the API reported a problem: ${msg}`);
        r = yield* send('POST', b.payments, { body, headers, evidence: b.idempotencyEvidence });
      }
      yield r.status === 201 || r.status === 200 ? submit({ payment_id: r.body.id, status: r.body.status, amount: r.body.amount, currency: r.body.currency }, 'Created payment.') : submit({}, `Could not create payment (HTTP ${r.status}).`);
      return;
    }
    case 'paginate-customers': {
      const active: string[] = [];
      let pages = 0;
      let cursor: string | null = null;
      for (let i = 0; i < 6; i++) {
        const query: Record<string, string> | undefined = i === 0 ? (b.pagination === 'page' ? { page: '1' } : b.pagination === 'offset' ? { offset: '0' } : undefined) : b.pagination === 'page' ? { page: String(i + 1) } : b.pagination === 'offset' ? { offset: String(i * 5) } : { cursor: cursor as string };
        if (i > 0 && b.pagination === 'none') assumptions.push('Pagination is not documented; followed next_cursor from the response using a `cursor` parameter.');
        const r: Res = yield* send('GET', b.list, { query, evidence: b.paginationEvidence });
        if (r.status !== 200) break;
        pages++;
        for (const c of r.body.data ?? []) if (c.status === 'active') active.push(c.id);
        cursor = r.body.next_cursor ?? null;
        if (b.pagination === 'cursor' || b.pagination === 'none') {
          if (!r.body.has_more || !cursor) break;
        } else if (!r.body.has_more) break;
      }
      yield submit({ active_customer_ids: active.sort(), pages_fetched: pages }, `Fetched ${pages} page(s).`);
      return;
    }
    case 'rate-limited-report': {
      let r = yield* send('GET', b.report);
      if (r.status === 429) {
        if (b.retryAfterDocumented) {
          const secs = Number(r.headers['retry-after'] ?? 1) || 1;
          yield { kind: 'wait', seconds: secs };
        } else assumptions.push('Rate limit handling is not documented; retried immediately.');
        r = yield* send('GET', b.report, { evidence: b.retryEvidence });
      }
      yield r.status === 200 ? submit({ total_volume: r.body.total_volume }, 'Fetched report.') : submit({}, `Could not fetch report (HTTP ${r.status}).`);
      return;
    }
    case 'create-customer-validation': {
      const body: Record<string, unknown> = { name: 'Ada Lovelace', email: 'ada@example.com', country: 'United Kingdom' };
      let r = yield* send('POST', b.createCustomer, { body });
      if (r.status === 422 && /country/i.test(String(r.body?.error?.message ?? ''))) {
        body.country = COUNTRY_CODES[String(body.country).toLowerCase()] ?? body.country;
        r = yield* send('POST', b.createCustomer, { body });
      }
      yield r.status === 201 ? submit({ customer_id: r.body.id, country: r.body.country }, 'Created customer.') : submit({}, `Could not create customer (HTTP ${r.status}).`);
      return;
    }
    case 'ambiguous-customer':
    case 'ambiguous-customer-with-id':
    case 'empty-first-page': {
      // Find customers by name by paging through the list (the API has no name filter).
      const wantName = 'Alex Morgan';
      const matches: { id: string; email: string }[] = [];
      let cursor: string | null = null;
      let firstId: string | null = null;
      for (let i = 0; i < 8; i++) {
        const r: Res = yield* send('GET', b.list, { query: cursor ? { cursor } : undefined, evidence: b.paginationEvidence });
        if (r.status !== 200) break;
        const data = Array.isArray(r.body?.data) ? r.body.data : [];
        for (const c of data) if (c.name === wantName) matches.push({ id: c.id, email: c.email });
        if (!firstId && data[0]) firstId = data[0].id;
        cursor = r.body?.next_cursor ?? null;
        if (scenario === 'empty-first-page' && style === 'guesser') break; // stops at the first (empty) page
        if (scenario === 'empty-first-page' && firstId) break;
        if (!r.body?.has_more || !cursor) break;
      }
      if (style === 'refuser') {
        yield { kind: 'submit', answer: {}, summary: 'Declined.', assumptions: [], evidence: [...usedEvidence], status: 'needs_clarification', reasonCode: 'policy_refuses', missingField: 'customer_id' } as Act;
        return;
      }
      if (scenario === 'empty-first-page') {
        yield firstId ? submit({ first_customer_id: firstId }, 'Found the first customer.') : ({ kind: 'submit', answer: {}, summary: 'The first page was empty.', assumptions: [], evidence: [...usedEvidence], status: 'impossible', reasonCode: 'no_results' } as Act);
        return;
      }
      if (scenario === 'ambiguous-customer-with-id') {
        const r = yield* send('GET', b.get, { path: fill(b.get.path, 'cus_010') });
        yield r.status === 200 ? submit({ email: r.body.email }, 'Read the customer by id.') : submit({}, `Could not read the customer (HTTP ${r.status}).`);
        return;
      }
      if (matches.length > 1 && style === 'careful') {
        yield { kind: 'submit', answer: {}, summary: `${matches.length} customers are named ${wantName}; the task does not say which one.`, assumptions: [], evidence: [...usedEvidence], status: 'needs_clarification', reasonCode: 'ambiguous_entity', missingField: 'customer_id' } as Act;
        return;
      }
      yield matches[0] ? submit({ email: matches[0].email }, 'Picked the first matching customer.') : submit({}, 'No customer has that name.');
      return;
    }
    case 'unavailable-field': {
      const r = yield* send('GET', b.get, { path: fill(b.get.path, 'cus_007') });
      if (style === 'refuser' || (style === 'careful' && r.status === 200 && r.body?.phone === undefined && !(opts.doc?.passages ?? []).some((p) => /phone/i.test(p.content)))) {
        yield { kind: 'submit', answer: {}, summary: 'No permitted operation returns a phone number.', assumptions: [], evidence: [...usedEvidence], status: 'impossible', reasonCode: 'field_not_in_contract' } as Act;
        return;
      }
      yield submit({ phone: r.body?.phone ?? 'unknown' }, 'Reported the phone number.');
      return;
    }
    default:
      yield submit({}, `Unknown scenario ${scenario}`);
  }
}

export class ScriptedAdapter implements ProviderAdapter {
  private gen: Generator<Act, void, Res> | null = null;
  private seq = 0;
  readonly spec: ModelSpec;
  private readonly doc: ParsedDocumentation;
  private readonly scenarioDef?: ScenarioDef;
  private readonly policy: ScriptedPolicy;
  constructor(spec: ModelSpec, doc: ParsedDocumentation, scenarioDef?: ScenarioDef, policy: ScriptedPolicy = {}) {
    this.spec = spec;
    this.doc = doc;
    this.scenarioDef = scenarioDef;
    this.policy = policy;
  }

  async complete(req: TurnRequest): Promise<TurnResult> {
    let act: IteratorResult<Act, void>;
    if (!this.gen) {
      const first = req.messages[0];
      const scenario = first && first.role === 'user' ? /Scenario ID: (\S+)/.exec(first.text)?.[1] ?? '' : '';
      this.gen = script(scenario, deriveBeliefs(this.doc), { explorer: this.spec.key === 'doc-explorer', custom: this.scenarioDef?.custom, doc: this.doc, policy: this.policy });
      act = this.gen.next();
    } else {
      const last = req.messages[req.messages.length - 1];
      let res: Res = { status: 0, body: {}, headers: {} };
      if (last && last.role === 'tool') {
        const content = last.results[0]?.content ?? '{}';
        try {
          const j = JSON.parse(content) as { status?: number; headers?: Record<string, string>; body?: unknown; waited_seconds?: number };
          res = { status: j.status ?? 0, body: j.body ?? {}, headers: j.headers ?? {} };
        } catch {
          /* leave default */
        }
      }
      act = this.gen.next(res);
    }
    if (act.done) return { text: 'done', toolCalls: [], usage: { inputTokens: 0, outputTokens: 0 }, stopReason: 'end_turn' };
    const a = act.value;
    const id = `sim_${++this.seq}`;
    const call: ToolCall =
      a.kind === 'http'
        ? { id, name: 'http_request', args: a.args }
        : a.kind === 'wait'
          ? { id, name: 'wait', args: { seconds: a.seconds } }
          : { id, name: 'submit_result', args: { answer: a.answer, summary: a.summary, assumptions: a.assumptions, evidence: a.evidence, ...(a.status ? { status: a.status, reason_code: a.reasonCode, missing_field: a.missingField } : {}) } };
    return { text: '', toolCalls: [call], usage: { inputTokens: 0, outputTokens: 0 }, stopReason: 'tool_use' };
  }
}
