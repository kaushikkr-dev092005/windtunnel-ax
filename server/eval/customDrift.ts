/**
 * Drift for bring-your-own contracts: what the documentation says (extracted with evidence) vs the user's OpenAPI
 * operation. Subjects use the same shapes as the AcmePay detector (`GET /path#param`, `Authorization`, ...) so the
 * shared attribution logic can link agent failures to these defects.
 */
import type { DriftItem, EvidenceRef, ExtractedEndpoint, ParsedDocumentation } from '../../shared/types.ts';
import type { CustomContract } from '../sandbox/custom.ts';

const template = (p: string): string => p.replace(/\{[^}]+\}/g, '{}').replace(/\/+$/, '') || '/';
const segs = (p: string): string[] => p.split('/').filter(Boolean);

function similarity(a: string, b: string): number {
  if (!a || !b) return 0;
  const dp = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array<number>(b.length).fill(0)]);
  for (let j = 1; j <= b.length; j++) (dp[0] as number[])[j] = j;
  for (let i = 1; i <= a.length; i++) for (let j = 1; j <= b.length; j++) (dp[i] as number[])[j] = Math.min((dp[i - 1] as number[])[j]! + 1, (dp[i] as number[])[j - 1]! + 1, (dp[i - 1] as number[])[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1));
  return 1 - (dp[a.length] as number[])[b.length]! / Math.max(a.length, b.length);
}

function authFixes(wrongKey: string, to: string, bearerToHeader: boolean): { from: string; to: string }[] {
  // Documentation that told readers to use Authorization: Bearer <key> while the API wants a named key header.
  if (bearerToHeader && wrongKey.toLowerCase() === 'authorization') return [{ from: 'Authorization: Bearer', to: `${to}:` }, { from: 'as a bearer token in the', to: 'in the' }, { from: wrongKey, to }];
  return [{ from: wrongKey, to }];
}

export function detectCustomDrift(doc: ParsedDocumentation, c: CustomContract): DriftItem[] {
  const drift: DriftItem[] = [];
  const add = (d: Omit<DriftItem, 'id'>) => drift.push({ id: `d_${drift.length + 1}_${d.area}`, ...d });
  const top = (...lists: EvidenceRef[][]): EvidenceRef[] => lists.flat().slice(0, 60);
  const op = `GET ${c.fullPath}`;

  // ---- Authentication
  if (c.auth.kind !== 'none') {
    const expected = c.auth.kind === 'apiKeyHeader' ? c.auth.header : c.auth.kind === 'bearer' ? 'Authorization' : c.auth.name;
    const expectedText = c.auth.kind === 'bearer' ? 'Authorization: Bearer <api key>' : c.auth.kind === 'apiKeyHeader' ? `${c.auth.header}: <api key>` : `${c.auth.name}=<api key> (query parameter)`;
    const facts = doc.facts.filter((f) => f.kind === 'auth');
    const keys = new Set(facts.map((f) => f.key.toLowerCase()).filter((k) => k !== 'prose'));
    const mentionsBearer = facts.some((f) => /bearer/i.test(f.text));
    const queryDocumented = c.auth.kind === 'apiKeyQuery' && doc.endpoints.some((e) => e.params.some((p) => p.name === (c.auth as { name: string }).name));
    const ok = c.auth.kind === 'bearer' ? keys.has('authorization') || mentionsBearer : c.auth.kind === 'apiKeyHeader' ? keys.has(expected.toLowerCase()) : queryDocumented;
    if (facts.length === 0 && !queryDocumented) {
      add({ kind: 'MISSING', area: 'auth', subject: 'Authorization', documented: null, actual: expectedText, message: 'The documentation never explains how to authenticate.', evidence: [], suggestion: `Document that requests must send ${expectedText}.` });
    } else if (!ok) {
      const wrong = facts.filter((f) => f.key.toLowerCase() !== 'prose');
      const wrongKey = wrong[0]?.key;
      add({
        kind: 'STALE',
        area: 'auth',
        subject: 'Authorization',
        documented: wrongKey ?? facts[0]?.text.slice(0, 80) ?? null,
        actual: expectedText,
        message: `The documentation describes ${wrongKey ? `the "${wrongKey}" header` : 'a different authentication method'}, but the API expects ${expectedText}.`,
        evidence: top(facts.filter((f) => f.key.toLowerCase() !== 'prose' || !wrongKey).map((f) => f.evidence).flat()),
        suggestion: `Authenticate with ${expectedText} in the text and every example.`,
        fixes: wrongKey ? authFixes(wrongKey, c.auth.kind === 'bearer' ? 'Authorization: Bearer' : expected, mentionsBearer && c.auth.kind === 'apiKeyHeader') : undefined,
      });
    }
  }

  // ---- Endpoint: documented GET paths aligned to the contract path, segment by segment.
  const cs = segs(c.fullPath);
  const align = (e: ExtractedEndpoint): { diffs: { from: string; to: string }[] } | null => {
    const ds = segs(e.path);
    if (ds.length !== cs.length) return null;
    const diffs: { from: string; to: string }[] = [];
    for (const [i, seg] of cs.entries()) {
      if (seg.startsWith('{')) continue;
      const d = ds[i] as string;
      if (d === seg) continue;
      if (similarity(d.toLowerCase(), seg.toLowerCase()) < 0.7) return null;
      diffs.push({ from: `/${d}`, to: `/${seg}` });
    }
    return { diffs };
  };
  const gets = doc.endpoints.filter((e) => e.method === 'GET');
  const aligned = gets.map((e) => ({ e, a: align(e) })).filter((x): x is { e: ExtractedEndpoint; a: { diffs: { from: string; to: string }[] } } => x.a !== null);
  const exact = aligned.filter((x) => x.a.diffs.length === 0);
  const fuzzy = aligned.filter((x) => x.a.diffs.length > 0);
  const group = exact.length ? exact : fuzzy;
  if (exact.length === 0 && fuzzy.length > 0) {
    const first = fuzzy[0] as (typeof fuzzy)[number];
    const fixes = [...new Map(fuzzy.flatMap((x) => x.a.diffs).map((d) => [d.from + d.to, d])).values()];
    add({ kind: 'STALE', area: 'endpoint', subject: op, documented: `GET ${first.e.path}`, actual: op, message: `The documentation references GET ${first.e.path}, which does not exist. The operation is ${op}.`, evidence: top(...fuzzy.map((x) => x.e.evidence)), suggestion: `Replace ${first.e.path} with ${c.fullPath}.`, fixes });
  } else if (aligned.length === 0) {
    add({ kind: 'MISSING', area: 'endpoint', subject: op, documented: null, actual: op, message: `${op} is not documented.`, evidence: [], suggestion: `Document ${op}.` });
  }

  // ---- Parameters and headers, merged across every documented occurrence of the endpoint.
  if (group.length > 0) {
    const evidenceOf = top(...group.map((x) => x.e.evidence));
    const merged = new Map<string, { name: string; required: boolean | 'ambiguous' | 'unspecified'; evidence: EvidenceRef[] }>();
    for (const { e } of group) {
      for (const p of e.params.filter((x) => x.in === 'query')) {
        const m = merged.get(p.name) ?? { name: p.name, required: 'unspecified' as const, evidence: [] };
        if (m.required === 'unspecified') m.required = p.required;
        m.evidence.push(...p.evidence);
        merged.set(p.name, m);
      }
    }
    const queryNames = c.parameters.filter((p) => p.in === 'query').map((p) => p.name);
    const authQuery = c.auth.kind === 'apiKeyQuery' ? c.auth.name : null;
    const AMBIGUOUS_WORDS = ['Recommended', 'Usually', 'Typically', 'Sometimes', 'Optional'];
    for (const dp of merged.values()) {
      if (queryNames.includes(dp.name) || dp.name === authQuery) continue;
      const near = queryNames.map((n) => ({ n, s: similarity(n.toLowerCase(), dp.name.toLowerCase()) })).sort((a, b) => b.s - a.s)[0];
      const to = near && near.s >= 0.5 ? near.n : undefined;
      const target = to ? c.parameters.find((p) => p.name === to) : undefined;
      const fixes = to ? [{ from: dp.name, to }, ...(target?.required && dp.required === 'ambiguous' ? AMBIGUOUS_WORDS.map((w) => ({ from: w, to: 'Yes' })) : [])] : undefined;
      add({ kind: 'STALE', area: 'param', subject: `${op}#${dp.name}`, documented: dp.name, actual: to ? `${to} (query parameter)` : 'parameter not supported', message: `The documentation describes query parameter "${dp.name}", which the API does not support${to ? `; the real name is "${to}"` : ''}.`, evidence: top(dp.evidence), suggestion: to ? `Rename \`${dp.name}\` to \`${to}\`.` : `Remove \`${dp.name}\`.`, fixes });
    }
    for (const p of c.parameters.filter((x) => x.in === 'query')) {
      const dp = merged.get(p.name);
      const renamed = drift.some((d) => d.area === 'param' && d.fixes?.some((f) => f.to === p.name));
      if (!dp) {
        if (p.required && !renamed) add({ kind: 'MISSING', area: 'param', subject: `${op}#${p.name}`, documented: null, actual: `${p.name} (required query parameter)`, message: `Required query parameter "${p.name}" is not documented.`, evidence: evidenceOf, suggestion: `Document the required query parameter \`${p.name}\`${p.enum ? ` (one of ${p.enum.join(', ')})` : ''}.` });
      } else if (p.required && dp.required !== true) {
        add({ kind: dp.required === false ? 'STALE' : 'AMBIGUOUS', area: 'param', subject: `${op}#${p.name}`, documented: `${p.name} ${dp.required === false ? 'optional' : 'requirement unclear'}`, actual: `${p.name} is required`, message: `"${p.name}" is ${dp.required === false ? 'documented as optional' : 'not documented unambiguously as required'}, but the API rejects requests without it.`, evidence: top(dp.evidence), suggestion: `State explicitly that \`${p.name}\` is required.`, fixes: dp.required === 'ambiguous' ? AMBIGUOUS_WORDS.map((w) => ({ from: w, to: 'Yes' })) : undefined });
      }
    }
    for (const h of c.parameters.filter((p) => p.in === 'header' && p.required)) {
      if (!doc.facts.some((f) => f.kind === 'header' && f.key.toLowerCase() === h.name.toLowerCase())) add({ kind: 'MISSING', area: 'header', subject: h.name, documented: null, actual: `${h.name} header is required`, message: `The required header "${h.name}" is not documented.`, evidence: evidenceOf, suggestion: `Document the required \`${h.name}\` header.` });
    }
  }  return drift;
}
