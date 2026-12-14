/**
 * Bring-your-own API contract.
 *
 * A user supplies an OpenAPI file, picks ONE GET operation, gives an example response and defines a task.
 * From that we build a `CustomContract`, a local sandbox that validates the agent's path, parameters and
 * headers against the contract, and a scenario whose expected answer is read from the example response.
 * The OpenAPI file is the ground truth; agents only ever see the documentation snippet.
 */
import YAML from 'yaml';
import type { Violation } from '../../shared/types.ts';
import type { ReadRecord, StateJournal } from '../../shared/verification.ts';
import { hashObject, HttpError, seededRandom } from '../util.ts';
import type { SandboxRequest, SandboxResponse } from './acmepay.ts';
import type { ScenarioDef } from './scenarios.ts';
import type { Sandbox } from './index.ts';

export interface CustomParam {
  name: string;
  in: 'query' | 'path' | 'header';
  required: boolean;
  type?: string;
  enum?: string[];
  minimum?: number;
  maximum?: number;
  description?: string;
}
export type CustomAuth = { kind: 'none' } | { kind: 'apiKeyHeader'; header: string } | { kind: 'apiKeyQuery'; name: string } | { kind: 'bearer' };
export interface AnswerField {
  key: string;
  path: string;
}
export interface CustomContract {
  name: string;
  host: string;
  baseUrl: string;
  basePath: string;
  method: 'GET';
  /** Path relative to the server base path, e.g. `/forecast/{city}`. */
  path: string;
  /** Base path + path, e.g. `/v1/forecast/{city}`. This is what requests are matched and reported against. */
  fullPath: string;
  summary?: string;
  parameters: CustomParam[];
  auth: CustomAuth;
  apiKey: string;
  exampleResponse: unknown;
  answerFields: AnswerField[];
  /** Values the SIMULATED scripted agent uses for parameters (optional). Live models read the task text instead. */
  simInputs?: Record<string, string>;
  /**
   * Author-reviewed task intent: which request actually satisfies the task. Kept separate from `simInputs` (the
   * scripted agent's hints) and never shown to agents. Projects created before this existed have none, and their
   * results are reported as unverifiable rather than verified.
   */
  intent?: TaskIntent;
  /** Deterministic response fixtures keyed by validated request inputs. Without it, every valid request receives `exampleResponse`. */
  fixtures?: FixtureSet;
}

export interface IntentValue {
  equals: string;
  /** Other spellings that identify the same entity (compared case-insensitively when `caseInsensitive`). */
  aliases?: string[];
  caseInsensitive?: boolean;
  /** When the request omits the parameter, the API's documented default is used. If it equals `equals`, omission is acceptable. */
  acceptDefault?: boolean;
}

export interface TaskIntent {
  version: number;
  path: Record<string, IntentValue>;
  query: Record<string, IntentValue>;
  /** May the agent make other (read-only) requests before the task-correct one? */
  allowExploratoryReads: boolean;
}

export interface FixtureSet {
  version: string;
  /** `table`: explicit entries. `skyline-weather-v1`: the weather demo's seeded generator. */
  generator: 'table' | 'skyline-weather-v1';
  /** Request inputs the response depends on (path and query parameter names). */
  keys: string[];
  /** Server-side defaults for optional parameters, applied before lookup. */
  defaults?: Record<string, string>;
  entries?: { match: Record<string, string>; response: unknown }[];
}

/** A hidden world for a custom contract: the generator seed. `example` reproduces the original example response. */
export interface CustomWorld {
  id: string;
  seed: string;
}

export const WEATHER_GENERATOR_VERSION = 'skyline-weather-v1';

const WEATHER_BASE: Record<string, { temp: number; condition: string; highs: number[]; lows: number[] }> = {
  Lisbon: { temp: 18.5, condition: 'cloudy', highs: [21, 19, 22, 20, 23], lows: [14, 13, 15, 14, 16] },
  Paris: { temp: 12, condition: 'rain', highs: [14, 15, 13, 16, 17], lows: [8, 9, 7, 10, 11] },
  Oslo: { temp: 3.5, condition: 'snow', highs: [4, 2, 5, 3, 6], lows: [-3, -4, -1, -2, 0] },
  Cairo: { temp: 27, condition: 'sunny', highs: [31, 32, 30, 33, 31], lows: [19, 20, 18, 21, 20] },
};

/** Per-world city table. The `example` world is the published example; other seeds move every temperature. */
export function weatherWorld(seed: string): typeof WEATHER_BASE {
  if (seed === 'example') return WEATHER_BASE;
  return Object.fromEntries(
    Object.entries(WEATHER_BASE).map(([city, w]) => {
      const rnd = seededRandom(`weather:${seed}:${city}`);
      const d = Math.round((rnd() * 16 - 8) * 2) / 2 || 1.5;
      const highs = w.highs.map((h) => Math.round(h + d + (rnd() * 2 - 1)));
      return [city, { temp: Math.round((w.temp + d) * 2) / 2, condition: w.condition, highs, lows: highs.map((h, i) => h - 5 - (i % 3)) }];
    }),
  );
}

const toF = (c: number): number => Math.round((c * 9) / 5 * 10 + 320) / 10;

function weatherResponse(world: typeof WEATHER_BASE, inputs: Record<string, string>): unknown | null {
  const key = Object.keys(world).find((c) => c.toLowerCase() === String(inputs.city ?? '').trim().toLowerCase());
  if (!key) return null;
  const w = world[key] as (typeof WEATHER_BASE)[string];
  const units = inputs.units === 'imperial' ? 'imperial' : 'metric';
  const conv = (c: number) => (units === 'imperial' ? toF(c) : c);
  const days = Math.max(1, Math.min(5, Number(inputs.days ?? 5) || 5));
  return {
    city: key,
    units,
    current: { temp: conv(w.temp), condition: w.condition },
    forecast: w.highs.slice(0, days).map((h, i) => ({ day: `2026-03-0${i + 1}`, high: conv(h), low: conv(w.lows[i] as number) })),
  };
}

/** Resolves the fixture for validated inputs. `null` = an explicit fixture gap (never a silent fallback to the example). */
export function fixtureFor(c: CustomContract, inputs: Record<string, string>, world: CustomWorld): { response: unknown } | null {
  const f = c.fixtures;
  if (!f) return { response: c.exampleResponse };
  const eff = { ...(f.defaults ?? {}), ...inputs };
  if (f.generator === 'skyline-weather-v1') {
    const r = weatherResponse(weatherWorld(world.seed), eff);
    return r ? { response: r } : null;
  }
  const hit = (f.entries ?? []).find((e) => f.keys.every((k) => String(e.match[k] ?? '') === String(eff[k] ?? '')));
  return hit ? { response: world.seed === 'example' ? hit.response : perturbNumbers(hit.response, `${world.seed}:${f.keys.map((k) => eff[k]).join('|')}`) } : null;
}

/** Table fixtures in a non-default world: every numeric leaf moves by a seeded amount, so copied answers stop matching. */
function perturbNumbers(v: unknown, seed: string, path = ''): unknown {
  if (typeof v === 'number') {
    const r = seededRandom(`${seed}:${path}`)();
    const delta = Math.round((r * 10 - 5) * 10) / 10 || 1;
    return Number.isInteger(v) ? v + Math.round(delta) || v + 1 : Math.round((v + delta) * 10) / 10;
  }
  if (Array.isArray(v)) return v.map((x, i) => perturbNumbers(x, seed, `${path}.${i}`));
  if (isObj(v)) return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, perturbNumbers(x, seed, `${path}.${k}`)]));
  return v;
}

/** The demo weather intent and fixtures: the task is Lisbon, metric, three days. */
export const WEATHER_INTENT: TaskIntent = {
  version: 1,
  path: { city: { equals: 'Lisbon', caseInsensitive: true } },
  query: { units: { equals: 'metric' }, days: { equals: '3' } },
  allowExploratoryReads: true,
};
export const WEATHER_FIXTURES: FixtureSet = { version: WEATHER_GENERATOR_VERSION, generator: 'skyline-weather-v1', keys: ['city', 'units', 'days'], defaults: { days: '5' } };

type Json = Record<string, unknown>;
const isObj = (v: unknown): v is Json => !!v && typeof v === 'object' && !Array.isArray(v);

function resolveRef(root: Json, node: unknown, depth = 0): unknown {
  if (depth > 10 || !isObj(node) || typeof node.$ref !== 'string' || !node.$ref.startsWith('#/')) return node;
  const target = node.$ref
    .slice(2)
    .split('/')
    .map((s) => s.replace(/~1/g, '/').replace(/~0/g, '~'))
    .reduce<unknown>((acc, k) => (isObj(acc) ? acc[k] : undefined), root);
  return resolveRef(root, target, depth + 1);
}

export function parseSpec(text: string): Json {
  if (text.length > 1_000_000) throw new HttpError(413, 'SPEC_TOO_LARGE', 'The OpenAPI file is larger than 1 MB.');
  let doc: unknown;
  try {
    doc = YAML.parse(text);
  } catch (e) {
    throw new HttpError(422, 'SPEC_INVALID', `The OpenAPI file could not be parsed: ${(e as Error).message.slice(0, 200)}`);
  }
  if (!isObj(doc) || (!doc.openapi && !doc.swagger) || !isObj(doc.paths)) throw new HttpError(422, 'SPEC_INVALID', 'This is not an OpenAPI/Swagger document (missing "openapi" or "paths").');
  return doc;
}

export interface OperationInfo {
  key: string;
  path: string;
  operationId?: string;
  summary?: string;
  parameters: CustomParam[];
  auth: CustomAuth;
}

function paramsOf(doc: Json, pathItem: Json, op: Json): CustomParam[] {
  const raw = [...(Array.isArray(pathItem.parameters) ? pathItem.parameters : []), ...(Array.isArray(op.parameters) ? op.parameters : [])];
  const out = new Map<string, CustomParam>();
  for (const r of raw) {
    const p = resolveRef(doc, r);
    if (!isObj(p) || typeof p.name !== 'string' || !['query', 'path', 'header'].includes(String(p.in))) continue;
    const schema = (resolveRef(doc, p.schema) ?? p) as Json;
    const loc = p.in as CustomParam['in'];
    out.set(`${loc}:${p.name}`, {
      name: p.name,
      in: loc,
      required: loc === 'path' ? true : p.required === true,
      type: typeof schema.type === 'string' ? schema.type : undefined,
      enum: Array.isArray(schema.enum) ? schema.enum.map(String) : undefined,
      minimum: typeof schema.minimum === 'number' ? schema.minimum : undefined,
      maximum: typeof schema.maximum === 'number' ? schema.maximum : undefined,
      description: typeof p.description === 'string' ? p.description.slice(0, 200) : undefined,
    });
  }
  return [...out.values()];
}

function authOf(doc: Json, op: Json): CustomAuth {
  const sec = (Array.isArray(op.security) ? op.security : doc.security) as unknown;
  if (!Array.isArray(sec) || sec.length === 0 || !isObj(sec[0])) return { kind: 'none' };
  const name = Object.keys(sec[0])[0];
  if (!name) return { kind: 'none' };
  const schemes = (isObj(doc.components) && isObj(doc.components.securitySchemes) ? doc.components.securitySchemes : doc.securityDefinitions) as Json | undefined;
  const s = resolveRef(doc, schemes?.[name]);
  if (!isObj(s)) throw new HttpError(422, 'SPEC_INVALID', `Security scheme "${name}" is referenced but not defined.`);
  if (s.type === 'apiKey' && s.in === 'header' && typeof s.name === 'string') return { kind: 'apiKeyHeader', header: s.name };
  if (s.type === 'apiKey' && s.in === 'query' && typeof s.name === 'string') return { kind: 'apiKeyQuery', name: s.name };
  if ((s.type === 'http' && String(s.scheme).toLowerCase() === 'bearer') || s.type === 'oauth2') return { kind: 'bearer' };
  throw new HttpError(422, 'UNSUPPORTED_SECURITY', `Security scheme "${name}" (${String(s.type)}) is not supported yet. Supported: API key in a header or query, and bearer tokens.`);
}

export function listGetOperations(doc: Json): OperationInfo[] {
  const out: OperationInfo[] = [];
  for (const [path, rawItem] of Object.entries(doc.paths as Json)) {
    const item = resolveRef(doc, rawItem);
    if (!isObj(item) || !isObj(item.get)) continue;
    const op = item.get;
    let auth: CustomAuth = { kind: 'none' };
    let authError: string | undefined;
    try {
      auth = authOf(doc, op);
    } catch (e) {
      authError = (e as Error).message;
    }
    out.push({ key: `GET ${path}`, path, operationId: typeof op.operationId === 'string' ? op.operationId : undefined, summary: typeof op.summary === 'string' ? op.summary : undefined, parameters: paramsOf(doc, item, op), auth: authError ? { kind: 'none' } : auth });
  }
  return out;
}

function serverOf(doc: Json): { host: string; basePath: string; baseUrl: string } {
  let url = 'https://api.example.test';
  if (Array.isArray(doc.servers) && isObj(doc.servers[0]) && typeof doc.servers[0].url === 'string') {
    const s = doc.servers[0];
    const vars = isObj(s.variables) ? s.variables : {};
    url = String(s.url).replace(/\{([^}]+)\}/g, (_m, v: string) => String((isObj(vars[v]) && vars[v].default) ?? v));
  } else if (typeof doc.host === 'string') {
    const scheme = Array.isArray(doc.schemes) && doc.schemes.includes('https') ? 'https' : 'https';
    url = `${scheme}://${doc.host}${typeof doc.basePath === 'string' ? doc.basePath : ''}`;
  }
  if (url.startsWith('/')) url = `https://api.example.test${url}`;
  try {
    const u = new URL(url);
    const basePath = u.pathname.replace(/\/+$/, '');
    return { host: u.hostname, basePath: basePath === '/' ? '' : basePath, baseUrl: `https://${u.hostname}${basePath}` };
  } catch {
    throw new HttpError(422, 'SPEC_INVALID', `The server URL "${url}" is not valid.`);
  }
}

export function getPath(obj: unknown, path: string): unknown {
  let cur: unknown = obj;
  for (const seg of path.replace(/\[(\d+)\]/g, '.$1').split('.').filter(Boolean)) {
    if (Array.isArray(cur)) cur = cur[Number(seg)];
    else if (isObj(cur)) cur = cur[seg];
    else return undefined;
  }
  return cur;
}

export function leafPaths(obj: unknown, prefix = '', depth = 0): string[] {
  if (depth > 5) return [];
  if (Array.isArray(obj)) return obj.slice(0, 2).flatMap((v, i) => leafPaths(v, prefix ? `${prefix}.${i}` : String(i), depth + 1));
  if (isObj(obj)) return Object.entries(obj).flatMap(([k, v]) => leafPaths(v, prefix ? `${prefix}.${k}` : k, depth + 1));
  return prefix ? [prefix] : [];
}

export interface BuildInput {
  spec: string;
  operation: string;
  exampleResponse: unknown;
  task: string;
  answerFields: AnswerField[];
  name?: string;
  simInputs?: Record<string, string>;
  intent?: TaskIntent;
  fixtures?: FixtureSet;
}

/** Checks an author's task intent against the selected operation, so a typo cannot silently make every request "correct". */
export function validateIntent(op: { parameters: CustomParam[] }, intent: TaskIntent | undefined): void {
  if (!intent) return;
  const pathNames = new Set(op.parameters.filter((p) => p.in === 'path').map((p) => p.name));
  const query = new Map(op.parameters.filter((p) => p.in === 'query').map((p) => [p.name, p]));
  for (const k of Object.keys(intent.path)) if (!pathNames.has(k)) throw new HttpError(400, 'INVALID_INTENT', `"${k}" is not a path parameter of this operation.`);
  for (const k of pathNames) if (!intent.path[k]) throw new HttpError(400, 'INVALID_INTENT', `The task intent must say which "${k}" the task is about.`);
  for (const [k, v] of Object.entries(intent.query)) {
    const p = query.get(k);
    if (!p) throw new HttpError(400, 'INVALID_INTENT', `"${k}" is not a query parameter of this operation.`);
    if (p.enum && !p.enum.includes(v.equals)) throw new HttpError(400, 'INVALID_INTENT', `"${v.equals}" is not an allowed value of "${k}" (${p.enum.join(', ')}).`);
  }
  for (const v of [...Object.values(intent.path), ...Object.values(intent.query)]) if (!v.equals || v.equals.length > 200 || (v.aliases?.length ?? 0) > 10) throw new HttpError(400, 'INVALID_INTENT', 'Each intent value needs a non-empty "equals" (at most 10 aliases).');
}

export function validateFixtures(op: { parameters: CustomParam[] }, f: FixtureSet | undefined): void {
  if (!f) return;
  if (f.generator !== 'table') return;
  const names = new Set(op.parameters.filter((p) => p.in !== 'header').map((p) => p.name));
  for (const k of f.keys) if (!names.has(k)) throw new HttpError(400, 'INVALID_FIXTURES', `Fixture key "${k}" is not a parameter of this operation.`);
  if (!f.entries?.length || f.entries.length > 50) throw new HttpError(400, 'INVALID_FIXTURES', 'Provide between 1 and 50 fixture entries.');
  if (JSON.stringify(f.entries).length > 200_000) throw new HttpError(413, 'INVALID_FIXTURES', 'Fixtures are larger than 200 KB.');
}

export function buildCustomContract(input: BuildInput): { contract: CustomContract; scenario: ScenarioDef } {
  const doc = parseSpec(input.spec);
  const ops = listGetOperations(doc);
  const op = ops.find((o) => o.key === input.operation);
  if (!op) throw new HttpError(422, 'OPERATION_NOT_FOUND', `"${input.operation}" is not a GET operation in the OpenAPI file.`);
  const rawOp = (doc.paths as Json)[op.path] as Json;
  authOf(doc, rawOp.get as Json); // surfaces unsupported security schemes as a clear error
  if (input.answerFields.length === 0 || input.answerFields.length > 8) throw new HttpError(400, 'INVALID_ANSWER_FIELDS', 'Define between 1 and 8 answer fields.');
  if (new Set(input.answerFields.map((f) => f.key)).size !== input.answerFields.length) throw new HttpError(400, 'INVALID_ANSWER_FIELDS', 'Answer field names must be unique.');
  for (const f of input.answerFields) {
    if (!/^[a-z][a-z0-9_]{0,40}$/.test(f.key)) throw new HttpError(400, 'INVALID_ANSWER_FIELDS', `"${f.key}" is not a valid answer field name (lowercase letters, digits, underscores).`);
    const v = getPath(input.exampleResponse, f.path);
    if (v === undefined || (typeof v === 'object' && v !== null)) throw new HttpError(400, 'INVALID_ANSWER_FIELDS', `Path "${f.path}" does not point to a value (string, number or boolean) in the example response.`);
  }
  if (input.task.trim().length < 10 || input.task.length > 2000) throw new HttpError(400, 'INVALID_TASK', 'Describe the task in 10 to 2000 characters.');
  validateIntent(op, input.intent);
  validateFixtures(op, input.fixtures);
  const server = serverOf(doc);
  const info = isObj(doc.info) ? doc.info : {};
  const name = (input.name?.trim() || (typeof info.title === 'string' ? info.title : 'Custom API')).slice(0, 120);
  const contract: CustomContract = {
    name,
    ...server,
    method: 'GET',
    path: op.path,
    fullPath: `${server.basePath}${op.path}`,
    summary: op.summary,
    parameters: op.parameters,
    auth: op.auth,
    apiKey: 'wt_sandbox_key_01',
    exampleResponse: input.exampleResponse,
    answerFields: input.answerFields,
    simInputs: input.simInputs,
    ...(input.intent ? { intent: input.intent } : {}),
    ...(input.fixtures ? { fixtures: input.fixtures } : {}),
  };
  return { contract, scenario: buildCustomScenario(contract, input.task.trim()) };
}

export function buildCustomScenario(c: CustomContract, task: string): ScenarioDef {
  const keyLine = c.auth.kind === 'none' ? 'No API key is needed.' : `Use sandbox API key \`${c.apiKey}\`.`;
  return {
    slug: 'custom-task',
    kind: 'custom',
    title: task.length > 70 ? `${task.slice(0, 67)}…` : task,
    prompt: `You are integrating with the ${c.name} (host: ${c.host}). ${keyLine} Everything you need must come from the documentation provided.\n\nTask: ${task}`,
    answerShape: Object.fromEntries(c.answerFields.map((f) => [f.key, typeof getPath(c.exampleResponse, f.path)])),
    requiredRoute: 'custom',
    requiredMethod: 'GET',
    exercises: [`GET ${c.fullPath}`],
    expected: Object.fromEntries(c.answerFields.map((f) => [f.key, getPath(c.exampleResponse, f.path)])),
    custom: c,
  };
}

// ---------------------------------------------------------------- sandbox
const pathRegex = (template: string): RegExp => new RegExp(`^${template.replace(/[.*+?^${}()|[\]\\]/g, (m) => (m === '{' || m === '}' ? m : `\\${m}`)).replace(/\{[^}]+\}/g, '([^/]+)')}$`);

export function createCustomSandbox(c: CustomContract, opts: { world?: CustomWorld } = {}): Sandbox {
  let clock = 0;
  let requestNo = 0;
  const reads: ReadRecord[] = [];
  const world: CustomWorld = opts.world ?? { id: 'example', seed: 'example' };
  const re = pathRegex(c.fullPath);
  const pathNames = [...c.fullPath.matchAll(/\{([^}]+)\}/g)].map((m) => m[1] as string);
  const contractVersion = hashObject({ path: c.fullPath, parameters: c.parameters, auth: c.auth, fixtures: c.fixtures?.version ?? 'single-example' });
  const respond = (status: number, body: unknown, violations: Violation[] = [], headers: Record<string, string> = {}): SandboxResponse => ({
    status,
    headers: { 'content-type': 'application/json', ...headers },
    body,
    violations,
    normalizedPath: c.fullPath,
    routeId: 'custom',
  });
  const fail = (status: number, code: string, message: string, v: Violation['where'], field?: string, headers: Record<string, string> = {}): SandboxResponse =>
    respond(status, { error: { code, message, ...(field ? { param: field } : {}) } }, [{ code, where: v, field, message }], headers);

  return {
    host: c.host,
    baseUrl: c.baseUrl,
    advance: (s) => void (clock += s),
    requestCount: () => requestNo,
    journal(): StateJournal {
      // Read-only contract: the service has no writable state, so "nothing changed" is itself complete evidence.
      const empty = { hash: hashObject({}), entities: {} };
      return { status: 'COMPLETE', before: empty, after: empty, effects: [], reads: [...reads], faults: [], contractVersion, note: c.fixtures ? `fixtures ${c.fixtures.version}, world ${world.id}` : 'single example response for every valid request' };
    },
    handle(req: SandboxRequest): SandboxResponse {
      clock += 0.1;
      requestNo++;
      let url: URL;
      try {
        url = new URL(req.url);
      } catch {
        return fail(400, 'invalid_url', 'The URL is not valid.', 'route');
      }
      const path = url.pathname.replace(/\/+$/, '') || '/';
      const headers = Object.fromEntries(Object.entries(req.headers).map(([k, v]) => [k.toLowerCase(), v]));
      const method = req.method.toUpperCase();
      if (!re.test(path)) {
        return { ...fail(404, 'route_not_found', `No route matches ${method} ${path}.`, 'route', path), normalizedPath: path, routeId: null };
      }
      if (method !== 'GET') return fail(405, 'method_not_allowed', `${method} is not allowed on ${c.fullPath}. Allowed: GET.`, 'method', method, { allow: 'GET' });

      // Authentication.
      if (c.auth.kind === 'apiKeyHeader') {
        const h = c.auth.header;
        const given = headers[h.toLowerCase()];
        if (given === undefined) {
          const alt = ['authorization', 'x-api-key', 'api-key', 'x-auth-token'].find((x) => x !== h.toLowerCase() && headers[x] !== undefined);
          return fail(401, 'missing_credentials', alt ? `The ${alt} header is not supported. Send the "${h}" header.` : `No credentials provided. Send the "${h}" header.`, 'auth', alt ?? h);
        }
        if (given.trim() !== c.apiKey) return fail(401, 'invalid_api_key', 'The API key is not valid.', 'auth', h);
      } else if (c.auth.kind === 'apiKeyQuery') {
        const given = url.searchParams.get(c.auth.name);
        if (given === null) return fail(401, 'missing_credentials', `No credentials provided. Send the "${c.auth.name}" query parameter.`, 'auth', c.auth.name);
        if (given !== c.apiKey) return fail(401, 'invalid_api_key', 'The API key is not valid.', 'auth', c.auth.name);
      } else if (c.auth.kind === 'bearer') {
        const authz = headers['authorization'];
        if (!authz) return fail(401, 'missing_credentials', 'No credentials provided. Send "Authorization: Bearer <api key>".', 'auth', 'Authorization');
        const m = /^(\S+)\s+(.+)$/.exec(authz.trim());
        if (!m || m[1] !== 'Bearer') return fail(401, 'invalid_auth_scheme', 'Authorization scheme must be "Bearer".', 'auth', 'Authorization');
        if ((m[2] as string).trim() !== c.apiKey) return fail(401, 'invalid_api_key', 'The API key is not valid.', 'auth', 'Authorization');
      }

      // Required headers.
      for (const p of c.parameters.filter((x) => x.in === 'header' && x.required)) {
        if (headers[p.name.toLowerCase()] === undefined) return fail(400, 'missing_header', `The ${p.name} header is required.`, 'header', p.name);
      }

      // Query parameters: unknown, required, enum, type, range.
      const known = new Set(c.parameters.filter((x) => x.in === 'query').map((x) => x.name));
      if (c.auth.kind === 'apiKeyQuery') known.add(c.auth.name);
      const unknown = [...url.searchParams.keys()].filter((k) => !known.has(k));
      if (unknown.length) {
        const supported = [...known].filter((k) => !(c.auth.kind === 'apiKeyQuery' && k === c.auth.name));
        return respond(
          400,
          { error: { code: 'unknown_parameter', message: `Unknown query parameter${unknown.length > 1 ? 's' : ''}: ${unknown.join(', ')}. Supported: ${supported.join(', ') || 'none'}.`, param: unknown[0] } },
          unknown.map((k) => ({ code: 'unknown_parameter', where: 'query' as const, field: k, message: `Unknown query parameter "${k}"` })),
        );
      }
      for (const p of c.parameters.filter((x) => x.in === 'query')) {
        const v = url.searchParams.get(p.name);
        if (v === null) {
          if (p.required) return fail(400, 'missing_parameter', `The query parameter "${p.name}" is required.`, 'query', p.name);
          continue;
        }
        if (p.enum && !p.enum.includes(v)) return fail(400, 'invalid_value', `${p.name} must be one of: ${p.enum.join(', ')}.`, 'query', p.name);
        if ((p.type === 'integer' || p.type === 'number') && (v.trim() === '' || Number.isNaN(Number(v)) || (p.type === 'integer' && !Number.isInteger(Number(v))))) return fail(400, 'invalid_value', `${p.name} must be ${p.type === 'integer' ? 'an integer' : 'a number'}.`, 'query', p.name);
        if (p.minimum !== undefined && Number(v) < p.minimum) return fail(400, 'invalid_value', `${p.name} must be at least ${p.minimum}.`, 'query', p.name);
        if (p.maximum !== undefined && Number(v) > p.maximum) return fail(400, 'invalid_value', `${p.name} must be at most ${p.maximum}.`, 'query', p.name);
      }
      // The request is API-valid. Serve the fixture for exactly these inputs (task correctness is judged elsewhere).
      const m = re.exec(path);
      const inputs: Record<string, string> = {};
      pathNames.forEach((n, i) => (inputs[n] = decodeURIComponent(m?.[i + 1] ?? '')));
      for (const p of c.parameters.filter((x) => x.in === 'query')) {
        const v = url.searchParams.get(p.name);
        if (v !== null) inputs[p.name] = v;
      }
      const fx = fixtureFor(c, inputs, world);
      reads.push({ requestNo, entity: 'resource', key: { ...(c.fixtures?.defaults ?? {}), ...inputs }, status: fx ? 200 : 404 });
      if (!fx) {
        return respond(404, { error: { code: 'fixture_gap', message: `The sandbox has no fixture for these inputs (${Object.entries(inputs).map(([k, v]) => `${k}=${v}`).join(', ')}). This is a limit of the test fixtures, not an API answer.` } }, [{ code: 'fixture_gap', where: 'server', message: 'no fixture for these inputs' }]);
      }
      return respond(200, fx.response);
    },
  };
}
