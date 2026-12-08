/** OpenAPI 3.x / Swagger 2 parsing into passages (one per operation) and structured extraction. */
import YAML from 'yaml';
import type { EvidenceRef, ExtractedEndpoint, ExtractedFact, ExtractedParam, IngestWarning, Passage } from '../../shared/types.ts';
import { passageId } from './markdown.ts';

type Json = Record<string, unknown>;
const HTTP_METHODS = ['get', 'post', 'put', 'patch', 'delete'] as const;

export class OpenApiParseError extends Error {}

export function looksLikeOpenApi(name: string, content: string): boolean {
  if (/\.(json|ya?ml)$/i.test(name)) return /(^|\n)\s*"?(openapi|swagger)"?\s*:/.test(content.slice(0, 4000));
  return false;
}

function resolveRef(root: Json, node: unknown, depth = 0): unknown {
  if (depth > 12 || !node || typeof node !== 'object') return node;
  const ref = (node as Json).$ref;
  if (typeof ref === 'string' && ref.startsWith('#/')) {
    const target = ref
      .slice(2)
      .split('/')
      .map((s) => s.replace(/~1/g, '/').replace(/~0/g, '~'))
      .reduce<unknown>((acc, k) => (acc && typeof acc === 'object' ? (acc as Json)[k] : undefined), root);
    return resolveRef(root, target, depth + 1);
  }
  return node;
}

function findLine(text: string, needle: string, from = 0): number {
  const idx = text.indexOf(needle);
  if (idx < 0) return from + 1;
  return text.slice(0, idx).split('\n').length;
}

export interface OpenApiResult {
  passages: Passage[];
  endpoints: ExtractedEndpoint[];
  facts: ExtractedFact[];
  warnings: IngestWarning[];
}

export function parseOpenApi(page: string, text: string): OpenApiResult {
  let doc: Json;
  try {
    doc = (/^\s*[{[]/.test(text) ? JSON.parse(text) : YAML.parse(text)) as Json;
  } catch (err) {
    throw new OpenApiParseError(`Could not parse ${page}: ${(err as Error).message}`);
  }
  if (!doc || typeof doc !== 'object' || (!doc.openapi && !doc.swagger)) throw new OpenApiParseError(`${page} is not an OpenAPI/Swagger document`);
  const paths = (doc.paths ?? {}) as Json;
  if (typeof paths !== 'object') throw new OpenApiParseError(`${page}: "paths" must be an object`);

  const passages: Passage[] = [];
  const endpoints: ExtractedEndpoint[] = [];
  const facts: ExtractedFact[] = [];
  const warnings: IngestWarning[] = [];
  const totalLines = text.split('\n').length;

  const pushPassage = (heading: string[], content: string, startLine: number, endLine: number): Passage => {
    const p: Passage = { id: passageId(page, heading, content, String(passages.length)), page, ordinal: passages.length, headingPath: heading, content, startLine, endLine };
    passages.push(p);
    return p;
  };
  const ev = (p: Passage, quote: string): EvidenceRef => ({ passageId: p.id, page, startLine: p.startLine, endLine: p.endLine, quote: quote.slice(0, 300) });

  const info = (doc.info ?? {}) as Json;
  const servers = Array.isArray(doc.servers) ? (doc.servers as Json[]).map((s) => String(s.url)).join(', ') : '';
  pushPassage(
    ['API overview'],
    `${String(info.title ?? 'Untitled API')} ${String(info.version ?? '')}\n${String(info.description ?? '')}\nservers: ${servers || '(none declared)'}`.trim(),
    1,
    Math.min(totalLines, 12),
  );

  // Security schemes.
  const components = (doc.components ?? {}) as Json;
  const schemes = ((components.securitySchemes ?? doc.securityDefinitions ?? {}) as Json) ?? {};
  const authHeaders = new Set<string>();
  for (const [name, raw] of Object.entries(schemes)) {
    const s = resolveRef(doc, raw) as Json;
    const line = findLine(text, name);
    const desc = JSON.stringify(s);
    const p = pushPassage(['Security', name], `securityScheme ${name}: ${desc}`, line, Math.min(totalLines, line + 6));
    if (s.type === 'http' && String(s.scheme).toLowerCase() === 'bearer') {
      authHeaders.add('Authorization');
      facts.push({ kind: 'auth', key: 'Authorization', text: `HTTP bearer authentication (${name})`, evidence: [ev(p, desc)] });
    } else if (s.type === 'apiKey') {
      const h = String(s.name ?? 'api_key');
      if (s.in === 'header') authHeaders.add(h);
      facts.push({ kind: 'auth', key: h, text: `API key in ${String(s.in)} named ${h}`, evidence: [ev(p, desc)] });
    } else if (s.type === 'oauth2' || s.type === 'openIdConnect') {
      facts.push({ kind: 'auth', key: 'Authorization', text: `${String(s.type)} authentication (${name})`, evidence: [ev(p, desc)] });
    }
  }
  const globalSecurity = Array.isArray(doc.security) && (doc.security as unknown[]).length > 0;

  for (const [path, rawItem] of Object.entries(paths)) {
    const item = resolveRef(doc, rawItem) as Json;
    if (!item || typeof item !== 'object') continue;
    const pathParams = Array.isArray(item.parameters) ? (item.parameters as unknown[]) : [];
    for (const m of HTTP_METHODS) {
      const opRaw = item[m];
      if (!opRaw) continue;
      const op = resolveRef(doc, opRaw) as Json;
      const method = m.toUpperCase();
      const startLine = findLine(text, `"${path}"`) || findLine(text, path);
      const body = YAML.stringify({ [`${method} ${path}`]: op }).trim();
      const p = pushPassage([`${method} ${path}`], `${method} ${path}${op.summary ? ` — ${String(op.summary)}` : ''}\n${body}`, startLine, Math.min(totalLines, startLine + Math.max(3, body.split('\n').length)));

      const params: ExtractedParam[] = [];
      for (const raw of [...pathParams, ...(Array.isArray(op.parameters) ? (op.parameters as unknown[]) : [])]) {
        const prm = resolveRef(doc, raw) as Json;
        if (!prm || typeof prm.name !== 'string') continue;
        const loc = (['query', 'path', 'header'].includes(String(prm.in)) ? prm.in : 'query') as ExtractedParam['in'];
        const schema = resolveRef(doc, prm.schema) as Json | undefined;
        params.push({
          name: prm.name,
          in: loc,
          required: loc === 'path' ? true : prm.required === true ? true : prm.required === false ? false : 'unspecified',
          type: schema?.type ? String(schema.type) : undefined,
          description: prm.description ? String(prm.description).slice(0, 300) : undefined,
          evidence: [ev(p, `${prm.name} (${String(prm.in)})`)],
        });
        if (loc === 'header') facts.push({ kind: 'header', key: prm.name, text: `${prm.name} header ${prm.required ? '(required)' : ''}`, evidence: [ev(p, prm.name)] });
        if (['cursor', 'page', 'offset', 'limit', 'starting_after', 'page_token', 'next_cursor'].includes(prm.name.toLowerCase())) {
          facts.push({ kind: 'pagination', key: prm.name.toLowerCase(), text: `${prm.name} query parameter`, evidence: [ev(p, prm.name)] });
        }
      }

      let bodySchema: unknown;
      const rb = resolveRef(doc, op.requestBody) as Json | undefined;
      const content = (rb?.content ?? {}) as Json;
      const mediaKey = Object.keys(content)[0];
      if (mediaKey) {
        const media = content[mediaKey] as Json;
        const schema = resolveRef(doc, media.schema) as Json | undefined;
        bodySchema = schema;
        const required = new Set(Array.isArray(schema?.required) ? (schema?.required as string[]) : []);
        const props = (schema?.properties ?? {}) as Json;
        for (const [pn, pv] of Object.entries(props)) {
          const ps = resolveRef(doc, pv) as Json;
          params.push({ name: pn, in: 'body', required: required.has(pn), type: ps?.type ? String(ps.type) : undefined, description: ps?.description ? String(ps.description).slice(0, 300) : undefined, evidence: [ev(p, `${pn} in request body`)] });
        }
        facts.push({ kind: 'header', key: 'Content-Type', text: `Content-Type: ${mediaKey}`, evidence: [ev(p, mediaKey)] });
        if (media.example || media.examples) facts.push({ kind: 'code_example', key: 'json', text: JSON.stringify(media.example ?? media.examples).slice(0, 600), evidence: [ev(p, 'request example')] });
      }

      const responses = (op.responses ?? {}) as Json;
      const responseCodes = Object.keys(responses);
      for (const code of responseCodes) {
        if (/^[45]\d\d$/.test(code)) facts.push({ kind: 'error_code', key: code, text: `${method} ${path} may return ${code}`, evidence: [ev(p, `responses.${code}`)] });
        if (code === '429') facts.push({ kind: 'rate_limit', key: '429', text: `${method} ${path} may return 429`, evidence: [ev(p, 'responses.429')] });
        const r = resolveRef(doc, responses[code]) as Json | undefined;
        const headers = (r?.headers ?? {}) as Json;
        for (const hn of Object.keys(headers)) if (/retry-after|ratelimit/i.test(hn)) facts.push({ kind: 'rate_limit', key: hn.toLowerCase(), text: `response header ${hn}`, evidence: [ev(p, hn)] });
      }

      const opSecurity = Array.isArray(op.security) ? (op.security as unknown[]).length > 0 : globalSecurity;
      endpoints.push({ method, path, summary: op.summary ? String(op.summary) : undefined, params, bodySchema, responseCodes, authMentioned: opSecurity, evidence: [ev(p, `${method} ${path}`)], source: 'openapi' });
    }
  }
  if (endpoints.length === 0) warnings.push({ code: 'openapi_no_operations', message: `${page} declares no HTTP operations under "paths"`, page });
  return { passages, endpoints, facts, warnings };
}
