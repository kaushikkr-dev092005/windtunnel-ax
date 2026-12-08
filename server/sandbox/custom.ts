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
import { HttpError } from '../util.ts';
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
}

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

export function createCustomSandbox(c: CustomContract): Sandbox {
  let clock = 0;
  const re = pathRegex(c.fullPath);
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
    handle(req: SandboxRequest): SandboxResponse {
      clock += 0.1;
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
      return respond(200, c.exampleResponse);
    },
  };
}
