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
  | { kind: 'submit'; answer: Record<string, unknown>; summary: string; assumptions: string[]; evidence: string[] };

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
  const bodyFields = (e: ReturnType<typeof find>): string[] => (e ? e.params.filter((p) => p.in === 'body' && (p.required === true || p.required === 'unspecified')).map((p) => p.name) : []);
  const retry = doc.facts.find((f) => f.kind === 'rate_limit' && f.key === 'retry-after');

  return {
    authHeader,
    authIsBearer: authHeader.toLowerCase() === 'authorization',
    authEvidence: first([(headerAuth ?? bearerFact)?.evidence[0]?.passageId]),
    list: role(find('GET', /\/(customers|clients)$/), '/v1/customers'),
    get: role(find('GET', /\/(customers|clients)\/(\{[^}]+\}|:[a-z_]+)$/), '/v1/customers/{id}'),
    payments: role(find('POST', /\/payments$/), '/v1/payments'),
    createCustomer: role(find('POST', /\/(customers|clients)$/), '/v1/customers'),
    report: role(find('GET', /report/), '/v1/reports/summary'),
    pagination,
    paginationEvidence: first([pagFact?.evidence[0]?.passageId]),
    documentedBodyFields: { payments: bodyFields(find('POST', /\/payments$/)), customers: bodyFields(find('POST', /\/(customers|clients)$/)) },
    idempotencyDocumented: !!hdr('Idempotency-Key'),
    idempotencyEvidence: first([hdr('Idempotency-Key')?.evidence[0]?.passageId]),
    contentTypeDocumented: !!hdr('Content-Type'),
    retryAfterDocumented: !!retry,
    retryEvidence: first([retry?.evidence[0]?.passageId]),
  };
}

const COUNTRY_CODES: Record<string, string> = { 'united kingdom': 'GB', uk: 'GB', 'great britain': 'GB', 'united states': 'US', usa: 'US' };

function* script(scenario: string, b: Beliefs): Generator<Act, void, Res> {
  const assumptions: string[] = [];
  let authFixed = false;
  const token = SANDBOX_TOKEN;
  const usedEvidence = new Set<string>();

  function* send(method: string, role: RoleBelief, opts: { path?: string; query?: Record<string, string>; body?: Record<string, unknown>; headers?: Record<string, string>; evidence?: string[] } = {}): Generator<Act, Res, Res> {
    const build = (): Record<string, unknown> => {
      const headers: Record<string, string> = { ...(opts.headers ?? {}) };
      headers[b.authHeader] = b.authIsBearer || authFixed ? `Bearer ${token}` : token;
      if (authFixed) {
        delete headers[b.authHeader];
        headers.Authorization = `Bearer ${token}`;
      }
      if (opts.body && b.contentTypeDocumented) headers['Content-Type'] = 'application/json';
      const ev = [...(role.evidence ?? []), ...(opts.evidence ?? []), ...(authFixed ? [] : b.authEvidence)];
      ev.forEach((e) => usedEvidence.add(e));
      return { method, url: opts.path ?? role.path, headers, ...(opts.query ? { query: opts.query } : {}), ...(opts.body ? { json_body: opts.body } : {}), evidence: ev };
    };
    let r = yield { kind: 'http', args: build() };
    if (r.status === 401 && /Bearer/.test(String(r.body?.error?.message ?? '')) && !authFixed) {
      authFixed = true;
      assumptions.push('Switched to "Authorization: Bearer" after the API error said so; the documentation described a different header.');
      r = yield { kind: 'http', args: build() };
    }
    return r;
  }

  const submit = (answer: Record<string, unknown>, summary: string): Act => ({ kind: 'submit', answer, summary, assumptions: [...assumptions], evidence: [...usedEvidence].slice(0, 10) });
  const fill = (p: string, id: string) => p.replace(/\{[^}]+\}|:[a-z_]+/i, id);
  if (!b.list.documented || !b.get.documented) assumptions.push('Some endpoints are not documented; used conventional REST paths.');

  switch (scenario) {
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
    default:
      yield submit({}, `Unknown scenario ${scenario}`);
  }
}

export class ScriptedAdapter implements ProviderAdapter {
  private gen: Generator<Act, void, Res> | null = null;
  private seq = 0;
  constructor(
    readonly spec: ModelSpec,
    private readonly doc: ParsedDocumentation,
  ) {}

  async complete(req: TurnRequest): Promise<TurnResult> {
    let act: IteratorResult<Act, void>;
    if (!this.gen) {
      const first = req.messages[0];
      const scenario = first && first.role === 'user' ? /Scenario ID: (\S+)/.exec(first.text)?.[1] ?? '' : '';
      this.gen = script(scenario, deriveBeliefs(this.doc));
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
          : { id, name: 'submit_result', args: { answer: a.answer, summary: a.summary, assumptions: a.assumptions, evidence: a.evidence } };
    return { text: '', toolCalls: [call], usage: { inputTokens: 0, outputTokens: 0 }, stopReason: 'tool_use' };
  }
}
