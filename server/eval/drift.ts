/**
 * Documentation drift: deterministic comparison between what the documentation says
 * (extracted with source evidence) and the reference API contract. Each drift item is an
 * evidence-backed documentation defect that agent failures can later be attributed to.
 */
import type { DriftItem, EvidenceRef, ExtractedEndpoint, ExtractedFact, ParsedDocumentation } from '../../shared/types.ts';
import { REFERENCE_CONTRACT, type RefOperation } from '../sandbox/acmepay.ts';

const PAGINATION_PARAM_NAMES = new Set(['page', 'per_page', 'page_size', 'pagesize', 'offset', 'skip', 'page_number', 'starting_after', 'ending_before', 'size', 'count']);

const FORMAT_HINTS: Record<string, { re: RegExp; text: string }> = {
  'POST /v1/payments#amount': { re: /minor|cents|smallest|integer/i, text: '`amount` is an integer in minor currency units (for example `2500` for 25.00).' },
  'POST /v1/payments#currency': { re: /lowercase|lower-case|lower case/i, text: '`currency` is a lowercase three-letter ISO 4217 code (for example `usd`).' },
  'POST /v1/customers#country': { re: /alpha-?2|3166|two-letter|2-letter|uppercase/i, text: '`country` is an uppercase two-letter ISO 3166-1 alpha-2 code (for example `GB`).' },
};

function templateKey(path: string): string {
  return path.replace(/\{[^}]+\}/g, '{id}').replace(/\/+$/, '') || '/';
}

function candidatePaths(path: string): string[] {
  const t = templateKey(path);
  return t.startsWith('/v1') ? [t] : [t, `/v1${t}`];
}

function refKey(op: RefOperation): string {
  return `${op.method} ${templateKey(op.path)}`;
}

const segs = (p: string): string[] => p.split('/').filter(Boolean);

function headerFacts(facts: ExtractedFact[], kind: ExtractedFact['kind']): ExtractedFact[] {
  return facts.filter((f) => f.kind === kind);
}

function similarity(a: string, b: string): number {
  if (!a || !b) return 0;
  const dp = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array<number>(b.length).fill(0)]);
  for (let j = 1; j <= b.length; j++) (dp[0] as number[])[j] = j;
  for (let i = 1; i <= a.length; i++) for (let j = 1; j <= b.length; j++) (dp[i] as number[])[j] = Math.min((dp[i - 1] as number[])[j]! + 1, (dp[i] as number[])[j - 1]! + 1, (dp[i - 1] as number[])[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1));
  return 1 - (dp[a.length] as number[])[b.length]! / Math.max(a.length, b.length);
}

function first<T>(a: T[], n = 3): T[] {
  return a.slice(0, n);
}

export function detectDrift(doc: ParsedDocumentation): DriftItem[] {
  const drift: DriftItem[] = [];
  const add = (d: Omit<DriftItem, 'id'>) => {
    const id = `d_${drift.length + 1}_${d.area}`;
    drift.push({ id, ...d });
  };
  const ops = REFERENCE_CONTRACT.operations;
  const facts = doc.facts;
  const evOf = (...lists: EvidenceRef[][]): EvidenceRef[] => first(lists.flat(), 60);

  // ---- Authentication -------------------------------------------------
  const authFacts = headerFacts(facts, 'auth');
  const authHeaderKeys = new Set(authFacts.map((f) => f.key.toLowerCase()).filter((k) => k !== 'prose'));
  const hasBearerText = authFacts.some((f) => /bearer/i.test(f.text) || f.key.toLowerCase() === 'bearer');
  const hasAuthorization = authHeaderKeys.has('authorization') || hasBearerText;
  const wrongHeaders = [...authHeaderKeys].filter((k) => k !== 'authorization' && k !== 'bearer');
  if (authFacts.length === 0) {
    add({ kind: 'MISSING', area: 'auth', subject: 'Authorization', documented: null, actual: 'Authorization: Bearer <api key>', message: 'The documentation never explains how to authenticate.', evidence: [], suggestion: 'Add an Authentication section: every request must send `Authorization: Bearer <api key>`.' });
  } else if (wrongHeaders.length > 0 && !hasAuthorization) {
    const wrong = authFacts.filter((f) => wrongHeaders.includes(f.key.toLowerCase()));
    add({ kind: 'STALE', area: 'auth', subject: 'Authorization', documented: authFacts.find((f) => wrongHeaders.includes(f.key.toLowerCase()))?.key ?? wrongHeaders[0] ?? null, actual: 'Authorization: Bearer <api key>', message: `The documentation tells readers to authenticate with ${wrongHeaders.map((h) => `"${h}"`).join(', ')}, but the API only accepts "Authorization: Bearer <api key>".`, evidence: evOf(...wrong.map((f) => f.evidence)), suggestion: 'Replace the authentication header with `Authorization: Bearer <api key>` in the text and every example.' });
  } else if (wrongHeaders.length > 0 && hasAuthorization) {
    const wrong = authFacts.filter((f) => wrongHeaders.includes(f.key.toLowerCase()));
    add({ kind: 'AMBIGUOUS', area: 'auth', subject: 'Authorization', documented: wrongHeaders.join(', '), actual: 'Authorization: Bearer <api key>', message: 'The documentation mentions more than one authentication header. The API accepts only Authorization: Bearer.', evidence: evOf(...wrong.map((f) => f.evidence)), suggestion: 'Remove the unsupported header and keep a single authentication method.' });
  }

  // ---- Endpoints ------------------------------------------------------
  const docEps = doc.endpoints;
  const matchedRef = new Set<string>();
  const unmatchedDoc: ExtractedEndpoint[] = [];
  const pairing = new Map<string, RefOperation>(); // doc endpoint key -> ref op
  for (const e of docEps) {
    const hit = candidatePaths(e.path).map((p) => `${e.method} ${p}`).find((k) => ops.some((o) => refKey(o) === k));
    if (hit) {
      matchedRef.add(hit);
      pairing.set(`${e.method} ${e.path}`, ops.find((o) => refKey(o) === hit) as RefOperation);
    } else unmatchedDoc.push(e);
  }
  const unmatchedRef = ops.filter((o) => !matchedRef.has(refKey(o)));
  for (const e of unmatchedDoc) {
    const dsegs = segs(templateKey(e.path));
    const cands = unmatchedRef.filter((o) => {
      const rs = segs(templateKey(o.path));
      const ds = dsegs[0] === 'v1' ? dsegs : ['v1', ...dsegs];
      return rs.length === ds.length && o.method === e.method && rs.map((s) => s === '{id}').join() === ds.map((s) => s === '{id}').join();
    });
    // Same method and path shape: a rename candidate. Pick the best match by section heading and name similarity.
    const heading = (doc.passages.find((p) => p.id === e.evidence[0]?.passageId)?.headingPath ?? []).join(' ').toLowerCase();
    const scored = cands
      .map((o) => {
        const seg = segs(templateKey(o.path)).filter((s) => s !== 'v1' && s !== '{id}')[0] ?? '';
        const mine = dsegs.filter((s) => s !== 'v1' && !s.startsWith('{'))[0] ?? '';
        return { o, score: (heading.includes(seg) ? 1 : 0) + similarity(seg, mine) };
      })
      .sort((a, b) => b.score - a.score);
    const best = scored[0];
    const sameMethodSiblings = unmatchedDoc.filter((x) => x.method === e.method && segs(templateKey(x.path)).length === dsegs.length);
    if (best && best.score >= 0.6 && (scored.length === 1 || best.score - (scored[1]?.score ?? 0) >= 0.3) && sameMethodSiblings.length === 1) {
      const ref = best.o;
      pairing.set(`${e.method} ${e.path}`, ref);
      matchedRef.add(refKey(ref));
      unmatchedRef.splice(unmatchedRef.indexOf(ref), 1);
      add({ kind: 'STALE', area: 'endpoint', subject: `${ref.method} ${ref.path}`, documented: `${e.method} ${e.path}`, actual: `${ref.method} ${ref.path}`, message: `The documentation references ${e.method} ${e.path}, which does not exist. The matching operation is ${ref.method} ${ref.path}.`, evidence: evOf(e.evidence), suggestion: `Replace ${e.path} with ${ref.path}.` });    } else {
      // Method mismatch on an existing route?
      const sameRoute = ops.find((o) => candidatePaths(e.path).includes(templateKey(o.path)) && o.method !== e.method);
      if (sameRoute) {
        add({ kind: 'STALE', area: 'endpoint', subject: `${sameRoute.method} ${sameRoute.path}`, documented: `${e.method} ${e.path}`, actual: `${sameRoute.method} ${sameRoute.path}`, message: `The documentation uses ${e.method} for ${e.path}; the API expects ${sameRoute.method}.`, evidence: evOf(e.evidence), suggestion: `Use ${sameRoute.method} ${sameRoute.path}.` });
        pairing.set(`${e.method} ${e.path}`, sameRoute);
        matchedRef.add(refKey(sameRoute));
      } else {
        add({ kind: 'STALE', area: 'endpoint', subject: `${e.method} ${e.path}`, documented: `${e.method} ${e.path}`, actual: 'no such operation', message: `The documentation describes ${e.method} ${e.path}, which the API does not implement.`, evidence: evOf(e.evidence), suggestion: 'Remove this endpoint or correct its path.' });
      }
    }
  }
  for (const o of ops) {
    if (!matchedRef.has(refKey(o))) {
      add({ kind: 'MISSING', area: 'endpoint', subject: `${o.method} ${o.path}`, documented: null, actual: `${o.method} ${o.path}`, message: `${o.method} ${o.path} (${o.summary}) is not documented.`, evidence: [], suggestion: `Document ${o.method} ${o.path}.` });
    }
  }

  // ---- Parameters, headers, content types ----------------------------
  for (const e of docEps) {
    const ref = pairing.get(`${e.method} ${e.path}`);
    if (!ref) continue;
    const key = `${ref.method} ${ref.path}`;
    for (const rp of ref.body) {
      const dp = e.params.find((p) => p.name === rp.name && p.in === 'body');
      if (!dp) {
        if (rp.required) add({ kind: 'MISSING', area: 'param', subject: `${key}#${rp.name}`, documented: null, actual: `${rp.name} (required, ${rp.type})`, message: `Required field "${rp.name}" of ${key} is not documented.`, evidence: evOf(e.evidence), suggestion: `Document the required field \`${rp.name}\`.` });
        continue;
      }
      if (rp.required && dp.required === false) {
        add({ kind: 'STALE', area: 'param', subject: `${key}#${rp.name}`, documented: `${rp.name} optional`, actual: `${rp.name} is required`, message: `"${rp.name}" is documented as optional but the API rejects requests without it.`, evidence: evOf(dp.evidence), suggestion: `Mark \`${rp.name}\` as required.` });
      } else if (rp.required && (dp.required === 'ambiguous' || dp.required === 'unspecified')) {
        add({ kind: 'AMBIGUOUS', area: 'param', subject: `${key}#${rp.name}`, documented: dp.required === 'ambiguous' ? `${rp.name} "recommended/usually"` : `${rp.name} (requirement not stated)`, actual: `${rp.name} is required`, message: `The documentation does not say unambiguously that "${rp.name}" is required.`, evidence: evOf(dp.evidence), suggestion: `State explicitly that \`${rp.name}\` is required.` });
      } else {
        const hint = FORMAT_HINTS[`${key}#${rp.name}`];
        if (hint && !hint.re.test(`${dp.description ?? ''}`)) {
          add({ kind: 'AMBIGUOUS', area: 'param', subject: `${key}#${rp.name}`, documented: dp.description ?? null, actual: hint.text, message: `The accepted format of "${rp.name}" is not documented.`, evidence: evOf(dp.evidence), suggestion: hint.text });
        }
      }
    }
    for (const dp of e.params) {
      if (dp.in === 'path') continue;
      const known = dp.in === 'body' ? ref.body.some((r) => r.name === dp.name) : dp.in === 'query' ? ref.query.some((r) => r.name === dp.name) : true;
      if (!known) {
        const isPag = PAGINATION_PARAM_NAMES.has(dp.name.toLowerCase());
        add({ kind: 'STALE', area: isPag ? 'pagination' : 'param', subject: `${key}#${dp.name}`, documented: dp.name, actual: isPag ? 'cursor pagination (limit, cursor)' : 'parameter not supported', message: `The documentation describes ${dp.in} parameter "${dp.name}" for ${key}, which the API does not support.`, evidence: evOf(dp.evidence), suggestion: isPag ? 'Document cursor pagination: `limit` and `cursor`.' : `Remove \`${dp.name}\`.` });
      }
    }
    if (ref.method === 'POST' && ref.requiredHeaders.includes('Content-Type')) {
      const ct = headerFacts(facts, 'header').some((f) => f.key.toLowerCase() === 'content-type');
      if (!ct && !drift.some((d) => d.area === 'content_type')) add({ kind: 'MISSING', area: 'content_type', subject: 'Content-Type', documented: null, actual: 'Content-Type: application/json', message: 'The documentation does not state that request bodies must be sent as application/json.', evidence: evOf(e.evidence), suggestion: 'State that POST bodies are JSON and must include `Content-Type: application/json`.' });
    }
    for (const h of ref.requiredHeaders.filter((x) => x !== 'Content-Type')) {
      const mentioned = headerFacts(facts, 'header').some((f) => f.key.toLowerCase() === h.toLowerCase());
      if (!mentioned && !drift.some((d) => d.area === 'header' && d.subject === h)) add({ kind: 'MISSING', area: 'header', subject: h, documented: null, actual: `${h} header is required on ${key}`, message: `The required header "${h}" for ${key} is not documented.`, evidence: evOf(e.evidence), suggestion: `Document the required \`${h}\` header for ${key}.` });
    }
  }

  // ---- Pagination -----------------------------------------------------
  const pagFacts = headerFacts(facts, 'pagination');
  const pagKeys = new Set(pagFacts.map((f) => f.key));
  const listDocumented = docEps.some((e) => pairing.get(`${e.method} ${e.path}`)?.id === 'listCustomers');
  if (listDocumented) {
    const cursorish = pagKeys.has('cursor') || pagKeys.has('next_cursor');
    const pageish = ['page', 'offset', 'starting_after'].some((k) => pagKeys.has(k));
    if (!cursorish && !pageish) add({ kind: 'MISSING', area: 'pagination', subject: 'pagination', documented: null, actual: 'cursor pagination: limit, cursor, has_more, next_cursor', message: 'List endpoints are paginated but the documentation does not explain how to fetch further pages.', evidence: [], suggestion: 'Document cursor pagination: pass `cursor` from `next_cursor` until `has_more` is false.' });
    else if (!cursorish && pageish) add({ kind: 'STALE', area: 'pagination', subject: 'pagination', documented: [...pagKeys].filter((k) => k !== 'limit').join(', '), actual: 'cursor pagination: limit, cursor, has_more, next_cursor', message: 'The documentation describes page/offset pagination; the API uses cursors.', evidence: evOf(...pagFacts.filter((f) => ['page', 'offset', 'starting_after'].includes(f.key)).map((f) => f.evidence)), suggestion: 'Document cursor pagination: pass `cursor` from `next_cursor` until `has_more` is false.' });
    else if (cursorish && pageish) add({ kind: 'AMBIGUOUS', area: 'pagination', subject: 'pagination', documented: [...pagKeys].join(', '), actual: 'cursor pagination only', message: 'The documentation mixes cursor and page/offset pagination.', evidence: evOf(...pagFacts.filter((f) => ['page', 'offset'].includes(f.key)).map((f) => f.evidence)), suggestion: 'Remove page/offset references.' });
  }

  // ---- Error handling -------------------------------------------------
  const rateFacts = headerFacts(facts, 'rate_limit');
  if (!rateFacts.some((f) => f.key === 'retry-after')) {
    add({ kind: rateFacts.length ? 'AMBIGUOUS' : 'MISSING', area: 'error_handling', subject: 'Retry-After', documented: rateFacts[0]?.text ?? null, actual: 'HTTP 429 with a Retry-After header (seconds); wait, then retry', message: rateFacts.length ? 'Rate limiting is mentioned but the Retry-After header and retry behaviour are not described.' : 'Rate limiting (HTTP 429, Retry-After) is not documented.', evidence: evOf(...rateFacts.map((f) => f.evidence)), suggestion: 'Document that exceeding the rate limit returns 429 with a `Retry-After` header and clients must wait that many seconds before retrying.' });
  }
  const errKeys = new Set(headerFacts(facts, 'error_code').map((f) => f.key));
  if (!errKeys.has('422') && docEps.some((e) => e.method === 'POST')) {
    add({ kind: 'MISSING', area: 'error_handling', subject: '422 validation_failed', documented: null, actual: 'HTTP 422 with error.code=validation_failed and a message naming each invalid field', message: 'Validation errors (HTTP 422) are not documented.', evidence: [], suggestion: 'Document that invalid bodies return 422 with `error.code` `validation_failed` and a message naming each invalid field.' });
  }
  return drift;
}
