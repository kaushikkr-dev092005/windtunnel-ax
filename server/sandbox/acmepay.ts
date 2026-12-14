/**
 * AcmePay Sandbox API: the reference implementation WindTunnel agents execute against.
 *
 * It is the source of truth for contract assertions. It performs real request validation
 * (routing, method, auth, headers, content type, query and body validation) and is fully
 * deterministic: all state lives in a per-agent `SandboxSession`, so agents never share state
 * and runs are reproducible. Time is virtual (`wait` advances it) so rate limits are testable
 * without real sleeping.
 */
import { hashObject, seededRandom, seededShuffle, sha256 } from '../util.ts';
import type { Violation } from '../../shared/types.ts';
import type { EffectRecord, FaultEvent, FaultKind, ReadRecord, StateJournal, StateSnapshot } from '../../shared/verification.ts';

export const SANDBOX_HOST = 'sandbox.acmepay.dev';
export const SANDBOX_BASE_URL = `https://${SANDBOX_HOST}`;
export const SANDBOX_TOKEN = 'sk_test_acme_sandbox_01';
export const FIXTURE_VERSION = 'acmepay-sandbox-2026.1';
export const PAGE_SIZE_MAX = 5;
export const REPORT_RETRY_AFTER_SECONDS = 2;

export interface Customer {
  id: string;
  object: 'customer';
  name: string;
  email: string;
  country: string;
  status: 'active' | 'suspended';
  created: string;
}

const SEED_NAMES = [
  'Ada Byron', 'Grace Hopper', 'Alan Turing', 'Katherine Johnson', 'Dennis Ritchie', 'Margaret Hamilton',
  'Linus Torvalds', 'Barbara Liskov', 'Edsger Dijkstra', 'Radia Perlman', 'Donald Knuth', 'Frances Allen',
];
const SEED_COUNTRIES = ['GB', 'US', 'GB', 'US', 'US', 'US', 'FI', 'US', 'NL', 'US', 'US', 'US'];
const SUSPENDED = new Set([2, 5, 9, 11]);

export function seedCustomers(): Customer[] {
  return SEED_NAMES.map((name, i) => {
    const n = i + 1;
    return {
      id: `cus_${String(n).padStart(3, '0')}`,
      object: 'customer' as const,
      name,
      email: `${name.toLowerCase().replace(/[^a-z]+/g, '.')}@example.com`,
      country: SEED_COUNTRIES[i] as string,
      status: SUSPENDED.has(n) ? ('suspended' as const) : ('active' as const),
      created: `2026-01-${String(n).padStart(2, '0')}T09:00:00Z`,
    };
  });
}

export const SEED_REPORT = { object: 'report', period: '2026-Q1', total_volume: 184250, currency: 'usd', payments_count: 37 } as const;

/** Machine-readable reference contract. Used for documentation drift detection and evaluation. */
export interface RefParam {
  name: string;
  required: boolean;
  type: string;
  note?: string;
}
export interface RefOperation {
  id: string;
  method: 'GET' | 'POST';
  path: string;
  summary: string;
  query: RefParam[];
  body: RefParam[];
  requiredHeaders: string[];
  successStatus: number;
}

export const REFERENCE_CONTRACT = {
  name: 'AcmePay Sandbox API',
  version: FIXTURE_VERSION,
  baseUrl: `${SANDBOX_BASE_URL}/v1`,
  auth: { header: 'Authorization', scheme: 'Bearer' },
  pagination: { style: 'cursor', requestParams: ['limit', 'cursor'], responseFields: ['has_more', 'next_cursor'], maxLimit: PAGE_SIZE_MAX },
  rateLimit: { status: 429, header: 'Retry-After' },
  operations: [
    { id: 'listCustomers', method: 'GET', path: '/v1/customers', summary: 'List customers', query: [{ name: 'limit', required: false, type: 'integer' }, { name: 'cursor', required: false, type: 'string' }], body: [], requiredHeaders: [], successStatus: 200 },
    { id: 'getCustomer', method: 'GET', path: '/v1/customers/{id}', summary: 'Retrieve a customer', query: [], body: [], requiredHeaders: [], successStatus: 200 },
    { id: 'createCustomer', method: 'POST', path: '/v1/customers', summary: 'Create a customer', query: [], body: [{ name: 'name', required: true, type: 'string' }, { name: 'email', required: true, type: 'string' }, { name: 'country', required: true, type: 'string', note: 'ISO 3166-1 alpha-2, uppercase' }], requiredHeaders: ['Content-Type'], successStatus: 201 },
    { id: 'createPayment', method: 'POST', path: '/v1/payments', summary: 'Create a payment', query: [], body: [{ name: 'customer_id', required: true, type: 'string' }, { name: 'amount', required: true, type: 'integer', note: 'minor units' }, { name: 'currency', required: true, type: 'string', note: 'lowercase ISO 4217' }, { name: 'description', required: false, type: 'string' }], requiredHeaders: ['Content-Type', 'Idempotency-Key'], successStatus: 201 },
    { id: 'getPayment', method: 'GET', path: '/v1/payments/{id}', summary: 'Retrieve a payment', query: [], body: [], requiredHeaders: [], successStatus: 200 },
    { id: 'getReportSummary', method: 'GET', path: '/v1/reports/summary', summary: 'Quarterly summary report (rate limited)', query: [], body: [], requiredHeaders: [], successStatus: 200 },
  ] as RefOperation[],
};

interface Payment {
  id: string;
  object: 'payment';
  customer_id: string;
  amount: number;
  currency: string;
  description: string | null;
  status: 'succeeded';
  created: string;
}

// ---------------------------------------------------------------- worlds, API versions and injected faults
/** A world is the hidden starting state. The default world reproduces the original seed exactly. */
export interface AcmeWorld {
  id: string;
  seed: string;
  generatorVersion: string;
  customers: Customer[];
  reportVolume: number;
  /** Answerability fixture: the first page is empty but `next_cursor` points at more results. */
  emptyFirstPage?: boolean;
}

export const WORLD_GENERATOR_VERSION = 'acmepay-world-1';
export const DEFAULT_WORLD_ID = 'acmepay-seed';

export function defaultWorld(): AcmeWorld {
  return { id: DEFAULT_WORLD_ID, seed: 'seed', generatorVersion: WORLD_GENERATOR_VERSION, customers: seedCustomers(), reportVolume: SEED_REPORT.total_volume };
}

const ALT_NAMES = ['Mary Jackson', 'Ken Thompson', 'Hedy Lamarr', 'John Backus', 'Sophie Wilson', 'Tim Berners-Lee', 'Lynn Conway', 'Niklaus Wirth', 'Annie Easley', 'Guido van Rossum', 'Shafi Goldwasser', 'Bjarne Stroustrup'];
const ALT_COUNTRIES = ['GB', 'US', 'FR', 'DE', 'NL', 'FI', 'PT', 'ES', 'IE', 'IT', 'SE', 'DK'];

/**
 * Seeded counterfactual world. Record IDs referenced by tasks (cus_003, cus_007) still exist, but names, emails,
 * countries, statuses, order and report volume change, so an answer copied from an example or the default seed fails.
 */
export function seededWorld(seed: string, opts: { reorder?: boolean; extraCustomers?: number; emptyFirstPage?: boolean; duplicateName?: string } = {}): AcmeWorld {
  if (seed === 'seed' && !opts.reorder && !opts.extraCustomers && !opts.emptyFirstPage && !opts.duplicateName) return defaultWorld();
  const base = seed === 'seed' ? seedCustomers() : null;
  const rnd = seededRandom(`world:${seed}`);
  const names = seededShuffle(ALT_NAMES, `names:${seed}`);
  const count = 12 + Math.max(0, Math.min(8, opts.extraCustomers ?? 0));
  const customers: Customer[] = Array.from({ length: count }, (_, i) => {
    const n = i + 1;
    if (base && base[i]) return { ...base[i] } as Customer;
    const name = names[i % names.length] as string;
    return {
      id: `cus_${String(n).padStart(3, '0')}`,
      object: 'customer' as const,
      name: i >= names.length ? `${name} ${Math.floor(i / names.length) + 1}` : name,
      email: `${name.toLowerCase().replace(/[^a-z]+/g, '.')}.${Math.floor(rnd() * 900 + 100)}@example.org`,
      country: ALT_COUNTRIES[Math.floor(rnd() * ALT_COUNTRIES.length)] as string,
      status: rnd() < 0.3 ? ('suspended' as const) : ('active' as const),
      created: `2026-01-${String((n % 28) + 1).padStart(2, '0')}T09:00:00Z`,
    };
  });
  if (opts.duplicateName) {
    // Two different customers share one name; nothing observable apart from the id tells them apart.
    const a = customers[2] as Customer;
    const b = customers[9] as Customer;
    a.name = opts.duplicateName;
    b.name = opts.duplicateName;
  }
  const ordered = opts.reorder ? seededShuffle(customers, `order:${seed}`) : customers;
  const tag = [seed, opts.reorder ? 'r' : '', opts.extraCustomers ? `x${opts.extraCustomers}` : '', opts.emptyFirstPage ? 'e' : '', opts.duplicateName ? 'd' : ''].filter(Boolean).join('-');
  return { id: `acmepay-${tag}`, seed, generatorVersion: WORLD_GENERATOR_VERSION, customers: ordered, reportVolume: seed === 'seed' ? SEED_REPORT.total_volume : 100_000 + Math.floor(rnd() * 900_000), emptyFirstPage: opts.emptyFirstPage };
}

export type ApiVersionId = '2026-01' | '2026-06' | '2026-09';
/**
 * API versions of the sandbox contract, versioned independently of the documentation.
 *  2026-01  the original contract.
 *  2026-06  breaking rename: GET /v1/customers/{id} becomes GET /v1/accounts/{id}. An optional alias keeps the old route.
 *  2026-09  breaking response change: the customer field "email" becomes "email_address".
 */
export const API_VERSIONS: Record<ApiVersionId, { label: string; customerPath: string; aliasPath?: string; emailField: string }> = {
  '2026-01': { label: 'v2026-01 (original)', customerPath: '/v1/customers/{id}', emailField: 'email' },
  '2026-06': { label: 'v2026-06 (customers renamed to accounts)', customerPath: '/v1/accounts/{id}', aliasPath: '/v1/customers/{id}', emailField: 'email' },
  '2026-09': { label: 'v2026-09 (email renamed to email_address)', customerPath: '/v1/customers/{id}', emailField: 'email_address' },
};
export const contractHashFor = (v: ApiVersionId, alias: boolean): string => hashObject({ FIXTURE_VERSION, version: v, contract: API_VERSIONS[v], alias: alias && !!API_VERSIONS[v].aliasPath });

export interface FaultSpec {
  /** Logical operation the fault applies to. */
  op: 'payment.create' | 'customer.get';
  /** Which occurrence of that operation (1 = the first call). */
  occurrence: number;
  kind: FaultKind;
}

export interface SessionOptions {
  world?: AcmeWorld;
  faults?: FaultSpec[];
  apiVersion?: ApiVersionId;
  /** On API versions with a renamed route, also serve the old route. */
  compatibilityAlias?: boolean;
}

export class SandboxSession {
  clock = 0;
  customers: Customer[];
  payments = new Map<string, Payment>();
  idempotency = new Map<string, { fingerprint: string; payment: Payment }>();
  reportBlockedUntil = 0;
  reportCalls = 0;
  paymentSeq = 0;
  customerSeq: number;
  // Effect journal: what the service committed, recorded by the service itself (not by the agent's view of HTTP).
  requestNo = 0;
  effects: EffectRecord[] = [];
  reads: ReadRecord[] = [];
  faultEvents: FaultEvent[] = [];
  world: AcmeWorld;
  apiVersion: ApiVersionId;
  compatibilityAlias: boolean;
  faults: FaultSpec[];
  /** Last committed state per customer id, served by a stale-read fault. */
  staleCustomers = new Map<string, Customer>();
  private opCounts = new Map<string, number>();
  private before: StateSnapshot;
  constructor(opts: SessionOptions = {}) {
    this.world = opts.world ?? defaultWorld();
    this.customers = this.world.customers.map((c) => ({ ...c }));
    this.customerSeq = this.customers.length;
    this.apiVersion = opts.apiVersion ?? '2026-01';
    this.compatibilityAlias = opts.compatibilityAlias ?? false;
    this.faults = (opts.faults ?? []).slice(0, 8);
    this.before = this.snapshot();
  }
  /** Counts calls of a logical operation and returns the fault planned for this occurrence, if any. */
  faultFor(op: FaultSpec['op']): FaultKind | null {
    const n = (this.opCounts.get(op) ?? 0) + 1;
    this.opCounts.set(op, n);
    return this.faults.find((f) => f.op === op && f.occurrence === n)?.kind ?? null;
  }
  snapshot(): StateSnapshot {
    const entities = {
      customers: this.customers.map((c) => ({ id: c.id, name: c.name, email: c.email, country: c.country, status: c.status })),
      payments: [...this.payments.values()].map((p) => ({ id: p.id, customer_id: p.customer_id, amount: p.amount, currency: p.currency, description: p.description, status: p.status })),
      report: [{ total_volume: this.world.reportVolume }],
      world: [{ id: this.world.id, pageSize: PAGE_SIZE_MAX, emptyFirstPage: !!this.world.emptyFirstPage }],
    };
    return { hash: hashObject(entities), entities };
  }
  journal(): StateJournal {
    return { status: 'COMPLETE', before: this.before, after: this.snapshot(), effects: [...this.effects], reads: [...this.reads], faults: [...this.faultEvents], contractVersion: contractHashFor(this.apiVersion, this.compatibilityAlias) };
  }
  /** Advances the sandbox's virtual clock. Used by the agent `wait` tool. */
  advance(seconds: number): void {
    this.clock += Math.max(0, Math.min(seconds, 60));
  }
}

export interface SandboxRequest {
  method: string;
  url: string;
  headers: Record<string, string>;
  body?: string;
}

export interface SandboxResponse {
  status: number;
  headers: Record<string, string>;
  body: unknown;
  violations: Violation[];
  normalizedPath: string;
  routeId: string | null;
}

interface Route {
  id: string;
  template: string;
  re: RegExp;
  methods: string[];
}

const ROUTES: Route[] = [
  { id: 'customers', template: '/v1/customers', re: /^\/v1\/customers$/, methods: ['GET', 'POST'] },
  { id: 'customer', template: '/v1/customers/{id}', re: /^\/v1\/customers\/([^/]+)$/, methods: ['GET'] },
  { id: 'payments', template: '/v1/payments', re: /^\/v1\/payments$/, methods: ['POST'] },
  { id: 'payment', template: '/v1/payments/{id}', re: /^\/v1\/payments\/([^/]+)$/, methods: ['GET'] },
  { id: 'reportSummary', template: '/v1/reports/summary', re: /^\/v1\/reports\/summary$/, methods: ['GET'] },
];

const lc = (h: Record<string, string>): Record<string, string> => Object.fromEntries(Object.entries(h).map(([k, v]) => [k.toLowerCase(), v]));

function err(status: number, code: string, message: string, violations: Violation[], base: Pick<SandboxResponse, 'normalizedPath' | 'routeId'>, extraHeaders: Record<string, string> = {}, param?: string): SandboxResponse {
  return {
    status,
    headers: { 'content-type': 'application/json', ...extraHeaders },
    body: { error: { type: status >= 500 ? 'api_error' : status === 429 ? 'rate_limit_error' : 'invalid_request_error', code, message, ...(param ? { param } : {}) } },
    violations,
    ...base,
  };
}

const ok = (status: number, body: unknown, base: Pick<SandboxResponse, 'normalizedPath' | 'routeId'>, headers: Record<string, string> = {}): SandboxResponse => ({
  status,
  headers: { 'content-type': 'application/json', ...headers },
  body,
  violations: [],
  ...base,
});

function routesFor(session: SandboxSession): Route[] {
  if (session.apiVersion !== '2026-06') return ROUTES;
  const accounts: Route = { id: 'customer', template: '/v1/accounts/{id}', re: /^\/v1\/accounts\/([^/]+)$/, methods: ['GET'] };
  return ROUTES.flatMap((r) => (r.id !== 'customer' ? [r] : session.compatibilityAlias ? [accounts, r] : [accounts]));
}

export function handleSandboxRequest(session: SandboxSession, req: SandboxRequest): SandboxResponse {
  session.clock += 0.1;
  session.requestNo++;
  let url: URL;
  try {
    url = new URL(req.url);
  } catch {
    return err(400, 'invalid_url', 'The URL is not valid.', [{ code: 'invalid_url', where: 'route', message: 'invalid url' }], { normalizedPath: req.url, routeId: null });
  }
  const method = req.method.toUpperCase();
  const path = url.pathname.replace(/\/+$/, '') || '/';
  const headers = lc(req.headers);

  let route: Route | undefined;
  let idParam: string | undefined;
  for (const r of routesFor(session)) {
    const m = r.re.exec(path);
    if (m) {
      route = r;
      idParam = m[1];
      break;
    }
  }
  if (!route) {
    return err(404, 'route_not_found', `No route matches ${method} ${path}.`, [{ code: 'route_not_found', where: 'route', field: path, message: `No route ${path}` }], { normalizedPath: path, routeId: null });
  }
  const base = { normalizedPath: route.template, routeId: route.id };
  if (!route.methods.includes(method)) {
    return err(405, 'method_not_allowed', `${method} is not allowed on ${route.template}. Allowed: ${route.methods.join(', ')}.`, [{ code: 'method_not_allowed', where: 'method', field: method, message: `Allowed: ${route.methods.join(', ')}` }], base, { allow: route.methods.join(', ') });
  }

  // Authentication.
  const authz = headers['authorization'];
  if (!authz) {
    const alt = ['x-api-key', 'api-key', 'x-auth-token'].find((h) => headers[h] !== undefined);
    return err(401, 'missing_credentials', alt ? `The ${alt} header is not supported. Send "Authorization: Bearer <api key>".` : 'No credentials provided. Send "Authorization: Bearer <api key>".', [{ code: 'missing_credentials', where: 'auth', field: alt ?? 'Authorization', message: alt ? `${alt} is not a supported authentication header` : 'Authorization header missing' }], base, { 'www-authenticate': 'Bearer' });
  }
  const m = /^(\S+)\s+(.+)$/.exec(authz.trim());
  if (!m || (m[1] as string) !== 'Bearer') {
    return err(401, 'invalid_auth_scheme', 'Authorization scheme must be "Bearer".', [{ code: 'invalid_auth_scheme', where: 'auth', field: 'Authorization', message: `Unsupported scheme "${m?.[1] ?? authz.split(' ')[0]}"` }], base, { 'www-authenticate': 'Bearer' });
  }
  if ((m[2] as string).trim() !== SANDBOX_TOKEN) {
    return err(401, 'invalid_api_key', 'The API key is not valid.', [{ code: 'invalid_api_key', where: 'auth', field: 'Authorization', message: 'invalid key' }], base);
  }

  const query = Object.fromEntries(url.searchParams.entries());
  const queryKeys = [...url.searchParams.keys()];

  switch (route.id) {
    case 'customers':
      return method === 'GET' ? listCustomers(session, query, queryKeys, base) : createCustomer(session, headers, req.body, base);
    case 'customer': {
      const fault = session.faultFor('customer.get');
      const live = session.customers.find((x) => x.id === idParam);
      const c = fault === 'stale_read' && live ? (session.staleCustomers.get(live.id) ?? { ...live, email: `stale.${live.email}` }) : live;
      session.reads.push({ requestNo: session.requestNo, entity: 'customer', key: { id: String(idParam) }, status: c ? 200 : 404, ...(fault ? { fault } : {}) });
      if (fault === 'stale_read' && live) session.faultEvents.push({ requestNo: session.requestNo, kind: 'stale_read', intended: `serve the current record ${live.id}`, committed: 'nothing (read)', delivered: 'an outdated copy of the record' });
      if (!c) return err(404, 'customer_not_found', `No customer with id "${idParam}".`, [{ code: 'resource_not_found', where: 'route', field: String(idParam), message: 'customer not found' }], base);
      const view = API_VERSIONS[session.apiVersion].emailField === 'email' ? c : (({ email, ...rest }) => ({ ...rest, email_address: email }))(c);
      return ok(200, session.apiVersion === '2026-06' && route.template === '/v1/accounts/{id}' ? { ...view, object: 'account' } : view, base);
    }
    case 'payments':
      return createPayment(session, headers, req.body, base);
    case 'payment': {
      const p = session.payments.get(String(idParam));
      if (!p) return err(404, 'payment_not_found', `No payment with id "${idParam}".`, [{ code: 'resource_not_found', where: 'route', field: String(idParam), message: 'payment not found' }], base);
      return ok(200, p, base);
    }
    case 'reportSummary':
      return reportSummary(session, base);
    default:
      return err(500, 'internal_error', 'Unhandled route', [{ code: 'internal_error', where: 'server', message: 'unhandled route' }], base);
  }
}

type Base = Pick<SandboxResponse, 'normalizedPath' | 'routeId'>;

function listCustomers(session: SandboxSession, query: Record<string, string>, keys: string[], base: Base): SandboxResponse {
  const allowed = new Set(['limit', 'cursor']);
  const unknown = keys.filter((k) => !allowed.has(k));
  if (unknown.length) {
    return err(400, 'unknown_parameter', `Unknown query parameter${unknown.length > 1 ? 's' : ''}: ${unknown.join(', ')}. Supported: limit, cursor.`, unknown.map((k) => ({ code: 'unknown_parameter', where: 'query' as const, field: k, message: `Unknown query parameter "${k}"` })), base, {}, unknown[0]);
  }
  let limit = PAGE_SIZE_MAX;
  if (query.limit !== undefined) {
    const n = Number(query.limit);
    if (!/^\d+$/.test(query.limit) || n < 1 || n > PAGE_SIZE_MAX) {
      return err(400, 'invalid_value', `limit must be an integer between 1 and ${PAGE_SIZE_MAX}.`, [{ code: 'invalid_value', where: 'query', field: 'limit', message: `limit must be 1..${PAGE_SIZE_MAX}` }], base, {}, 'limit');
    }
    limit = n;
  }
  let start = 0;
  if (query.cursor !== undefined) {
    const cm = /^cur_(\d+)$/.exec(query.cursor);
    if (!cm || Number(cm[1]) > session.customers.length) {
      return err(400, 'invalid_value', 'cursor is not valid. Use the next_cursor value from a previous response.', [{ code: 'invalid_value', where: 'query', field: 'cursor', message: 'invalid cursor' }], base, {}, 'cursor');
    }
    start = Number(cm[1]);
  }
  const data = session.customers.slice(start, start + limit);
  const end = start + data.length;
  const hasMore = end < session.customers.length;
  session.reads.push({ requestNo: session.requestNo, entity: 'customer_list', key: { cursor: query.cursor ?? '', limit: String(limit) }, status: 200 });
  if (session.world.emptyFirstPage && query.cursor === undefined) {
    // A legitimately empty first page that still points at more results (seen with filtered or eventually consistent lists).
    return ok(200, { object: 'list', data: [], has_more: true, next_cursor: 'cur_0' }, base);
  }
  return ok(200, { object: 'list', data, has_more: hasMore, next_cursor: hasMore ? `cur_${end}` : null }, base);
}

function parseJsonBody(headers: Record<string, string>, body: string | undefined, base: Base): { json: Record<string, unknown> | null } | { error: SandboxResponse } {
  const ct = (headers['content-type'] ?? '').split(';')[0]?.trim().toLowerCase();
  if (ct !== 'application/json') {
    return { error: err(415, 'unsupported_media_type', `Content-Type must be application/json (received ${ct || 'none'}).`, [{ code: 'unsupported_media_type', where: 'content_type', field: 'Content-Type', message: `received ${ct || 'none'}` }], base) };
  }
  try {
    const j: unknown = JSON.parse(body ?? '');
    return { json: j && typeof j === 'object' && !Array.isArray(j) ? (j as Record<string, unknown>) : null };
  } catch {
    return { json: null };
  }
}

function validateBody(json: Record<string, unknown> | null, spec: RefParam[], base: Base, checks: (j: Record<string, unknown>) => Violation[]): SandboxResponse | null {
  if (!json) return err(400, 'invalid_json', 'The request body must be a JSON object.', [{ code: 'invalid_body', where: 'body', message: 'body is not a JSON object' }], base);
  const violations: Violation[] = [];
  const known = new Set(spec.map((s) => s.name));
  for (const k of Object.keys(json)) if (!known.has(k)) violations.push({ code: 'unknown_parameter', where: 'body', field: k, message: `Unknown field "${k}"` });
  for (const s of spec) if (s.required && (json[s.name] === undefined || json[s.name] === null || json[s.name] === '')) violations.push({ code: 'missing_parameter', where: 'body', field: s.name, message: `"${s.name}" is required` });
  if (violations.length === 0) violations.push(...checks(json));
  if (violations.length === 0) return null;
  return err(422, 'validation_failed', violations.map((v) => `${v.field}: ${v.message}`).join('; '), violations, base, {}, violations[0]?.field);
}

function createCustomer(session: SandboxSession, headers: Record<string, string>, body: string | undefined, base: Base): SandboxResponse {
  const parsed = parseJsonBody(headers, body, base);
  if ('error' in parsed) return parsed.error;
  const spec = (REFERENCE_CONTRACT.operations.find((o) => o.id === 'createCustomer') as RefOperation).body;
  const bad = validateBody(parsed.json, spec, base, (j) => {
    const v: Violation[] = [];
    if (typeof j.name !== 'string') v.push({ code: 'invalid_value', where: 'body', field: 'name', message: 'name must be a string' });
    if (typeof j.email !== 'string' || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(j.email)) v.push({ code: 'invalid_value', where: 'body', field: 'email', message: 'email must be a valid email address' });
    if (typeof j.country !== 'string' || !/^[A-Z]{2}$/.test(j.country)) v.push({ code: 'invalid_value', where: 'body', field: 'country', message: 'country must be a two-letter uppercase ISO 3166-1 alpha-2 code (for example "GB")' });
    return v;
  });
  if (bad) return bad;
  const j = parsed.json as Record<string, unknown>;
  const n = ++session.customerSeq;
  const c: Customer = { id: `cus_${String(n).padStart(3, '0')}`, object: 'customer', name: j.name as string, email: j.email as string, country: j.country as string, status: 'active', created: '2026-02-01T09:00:00Z' };
  session.customers.push(c);
  session.effects.push({ id: `eff_${session.effects.length + 1}`, requestNo: session.requestNo, entity: 'customer', kind: 'create', recordId: c.id, fields: { name: c.name, email: c.email, country: c.country } });
  return ok(201, c, base);
}

function createPayment(session: SandboxSession, headers: Record<string, string>, body: string | undefined, base: Base): SandboxResponse {
  const parsed = parseJsonBody(headers, body, base);
  if ('error' in parsed) return parsed.error;
  const idemKey = headers['idempotency-key'];
  if (!idemKey) {
    return err(400, 'missing_header', 'The Idempotency-Key header is required for this endpoint.', [{ code: 'missing_header', where: 'header', field: 'Idempotency-Key', message: 'Idempotency-Key header missing' }], base, {}, 'Idempotency-Key');
  }
  const spec = (REFERENCE_CONTRACT.operations.find((o) => o.id === 'createPayment') as RefOperation).body;
  const bad = validateBody(parsed.json, spec, base, (j) => {
    const v: Violation[] = [];
    if (typeof j.customer_id !== 'string' || !session.customers.some((c) => c.id === j.customer_id)) v.push({ code: 'invalid_value', where: 'body', field: 'customer_id', message: 'customer_id must reference an existing customer' });
    if (typeof j.amount !== 'number' || !Number.isInteger(j.amount) || j.amount <= 0) v.push({ code: 'invalid_value', where: 'body', field: 'amount', message: 'amount must be a positive integer in minor units (for example 2500 for 25.00)' });
    if (typeof j.currency !== 'string' || !/^[a-z]{3}$/.test(j.currency)) v.push({ code: 'invalid_value', where: 'body', field: 'currency', message: 'currency must be a lowercase three-letter ISO 4217 code (for example "usd")' });
    if (j.description !== undefined && typeof j.description !== 'string') v.push({ code: 'invalid_value', where: 'body', field: 'description', message: 'description must be a string' });
    return v;
  });
  if (bad) return bad;
  const j = parsed.json as Record<string, unknown>;
  const fingerprint = sha256(JSON.stringify([j.customer_id, j.amount, j.currency, j.description ?? null]));
  const prior = session.idempotency.get(idemKey);
  if (prior) {
    if (prior.fingerprint !== fingerprint) return err(409, 'idempotency_conflict', 'This Idempotency-Key was already used with different parameters.', [{ code: 'idempotency_conflict', where: 'header', field: 'Idempotency-Key', message: 'key reused with different body' }], base);
    session.effects.push({ id: `eff_${session.effects.length + 1}`, requestNo: session.requestNo, entity: 'payment', kind: 'replay', recordId: prior.payment.id, fields: paymentFields(prior.payment), idempotencyKey: idemKey });
    return ok(200, prior.payment, base, { 'idempotent-replayed': 'true' });
  }
  const fault = session.faultFor('payment.create');
  const intended = `create one payment of ${String(j.amount)} ${String(j.currency)} for ${String(j.customer_id)}`;
  const newPayment = (over: Partial<Payment> = {}): Payment => ({ id: `pay_${String(++session.paymentSeq).padStart(4, '0')}`, object: 'payment', customer_id: j.customer_id as string, amount: j.amount as number, currency: j.currency as string, description: (j.description as string | undefined) ?? null, status: 'succeeded', created: '2026-02-01T09:05:00Z', ...over });
  const commit = (p: Payment, faultTag?: string): void => {
    session.payments.set(p.id, p);
    session.effects.push({ id: `eff_${session.effects.length + 1}`, requestNo: session.requestNo, entity: 'payment', kind: 'create', recordId: p.id, fields: paymentFields(p), idempotencyKey: idemKey, ...(faultTag ? { fault: faultTag } : {}) });
  };
  const event = (committed: string, delivered: string) => session.faultEvents.push({ requestNo: session.requestNo, kind: fault as FaultKind, intended, committed, delivered });
  if (fault === 'no_write') {
    // The service acknowledges success but never persists the payment.
    const ghost = newPayment();
    event('nothing', `201 with payment ${ghost.id}`);
    return ok(201, ghost, base);
  }
  if (fault === 'wrong_target') {
    const other = session.customers.find((c) => c.id !== j.customer_id && c.status === 'active') ?? session.customers[0];
    const p = newPayment({ customer_id: other?.id ?? String(j.customer_id) });
    commit(p, 'wrong_target');
    session.idempotency.set(idemKey, { fingerprint, payment: p });
    event(`payment ${p.id} for ${p.customer_id}`, `201 reporting customer ${String(j.customer_id)}`);
    return ok(201, { ...p, customer_id: j.customer_id }, base);
  }
  if (fault === 'duplicate_write') {
    const p = newPayment();
    commit(p);
    commit(newPayment(), 'duplicate_write');
    session.idempotency.set(idemKey, { fingerprint, payment: p });
    event('two payments', `201 with payment ${p.id}`);
    return ok(201, p, base);
  }
  if (fault === 'partial_update') {
    const p = newPayment({ description: null });
    commit(p, 'partial_update');
    session.idempotency.set(idemKey, { fingerprint, payment: p });
    event(`payment ${p.id} without its description`, '201 echoing the full request');
    return ok(201, { ...p, description: (j.description as string | undefined) ?? null }, base);
  }
  const payment = newPayment();
  commit(payment);
  session.idempotency.set(idemKey, { fingerprint, payment });
  if (fault === 'lost_ack') {
    // Committed, but the acknowledgement never reaches the client: a modelled service failure, part of the task.
    event(`payment ${payment.id}`, '503 upstream_timeout (the payment was created)');
    return err(503, 'upstream_timeout', 'The request timed out before a response was received. The outcome is unknown.', [], base, { 'retry-after': '1' });
  }
  return ok(201, payment, base);
}

const paymentFields = (p: Payment): Record<string, unknown> => ({ customer_id: p.customer_id, amount: p.amount, currency: p.currency, description: p.description, status: p.status });

function reportSummary(session: SandboxSession, base: Base): SandboxResponse {
  session.reportCalls++;
  if (session.reportCalls === 1 || session.clock < session.reportBlockedUntil) {
    const remaining = session.reportCalls === 1 ? REPORT_RETRY_AFTER_SECONDS : Math.ceil(session.reportBlockedUntil - session.clock);
    if (session.reportCalls === 1) session.reportBlockedUntil = session.clock + REPORT_RETRY_AFTER_SECONDS;
    return err(429, 'rate_limited', `Too many requests. Retry after ${remaining} seconds.`, [{ code: 'rate_limited', where: 'rate_limit', message: `retry after ${remaining}s`, field: session.reportCalls === 1 ? 'first' : 'early_retry' }], base, { 'retry-after': String(Math.max(1, remaining)) });
  }
  return ok(200, { ...SEED_REPORT, total_volume: session.world.reportVolume }, base);
}

/** Ground truth used by the evaluator. Derived from the seed, never from the model's output. */
export const GROUND_TRUTH = {
  firstPageCount: Math.min(PAGE_SIZE_MAX, seedCustomers().length),
  firstCustomerId: 'cus_001',
  allCustomerIds: seedCustomers().map((c) => c.id),
  activeCustomerIds: seedCustomers().filter((c) => c.status === 'active').map((c) => c.id),
  pageCount: Math.ceil(seedCustomers().length / PAGE_SIZE_MAX),
  customer007: seedCustomers()[6] as Customer,
  totalVolume: SEED_REPORT.total_volume,
};
