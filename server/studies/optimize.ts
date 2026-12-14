/**
 * Phased studies: the minimum documentation compiler (F10) and the repair tournament (F11).
 *
 * Both freeze their selection criteria, scenarios and policies before searching, select on development scenarios,
 * then evaluate the frozen choice exactly once on untouched holdout scenarios. A failed holdout blocks promotion.
 * Neither ever modifies documentation by itself: accepting a result is a separate, human action.
 */
import type { DocPage, Passage } from '../../shared/types.ts';
import { detectDrift } from '../eval/drift.ts';
import { estimateTokens, parseDocumentation } from '../ingest/parse.ts';
import { applyPatches, generatePatches } from '../repair/patches.ts';
import { ACMEPAY_FLAWED_DOCS } from '../sample/acmepay-docs.ts';
import { hashObject, HttpError, sha256 } from '../util.ts';
import { digestPages, identity, isVerifiedPass, type CellIdentity, type PolicyRef } from './cell.ts';
import { ACME_PAGE, compileFixtureDocs, fixEndpoint } from './fixtures.ts';
import { pageDiff, type CellDef, type CellRow, type PlannedStudy, type VariantDef } from './kinds.ts';

const acme = (content: string): DocPage[] => [{ name: ACME_PAGE, format: 'markdown', content }];
const pol = (key: string): PolicyRef => ({ kind: 'scripted', key: key === 'doc-explorer' ? 'doc-explorer' : 'doc-follower' });
const mk = (key: string, v: VariantDef, scenario: string, policy: PolicyRef, tags: Record<string, string>): CellDef => ({ key, identity: identity({ scenario, policy, variant: v.key, docDigest: digestPages(v.pages), tags }) });
const list = (v: unknown, d: string[]): string[] => (Array.isArray(v) && v.length ? v.map(String).slice(0, 6) : d);

export interface Phased {
  state: Record<string, unknown>;
  variants: VariantDef[];
  cells: CellDef[];
  result?: Record<string, unknown>;
}

// ================================================================ F10 minimum documentation compiler
export const PROTECT_RE = /idempoten|retry|retry-after|rate limit|minor unit|smallest currency unit|permission|warning|irreversible|\|\s*yes\s*\|/i;

interface Group {
  key: string;
  passages: string[];
  tokens: number;
  protected: boolean;
  reason: string | null;
}

function groupsOf(passages: Passage[], pins: string[], autoProtect: boolean): Group[] {
  const out = new Map<string, Group>();
  for (const p of passages) {
    const key = p.headingPath.slice(0, 3).join(' › ') || '(introduction)';
    const g = out.get(key) ?? { key, passages: [], tokens: 0, protected: false, reason: null };
    g.passages.push(p.id);
    g.tokens += estimateTokens(p.content);
    const pinned = pins.find((x) => key.toLowerCase().includes(x.toLowerCase()));
    if (pinned && !g.protected) Object.assign(g, { protected: true, reason: `pinned by the author ("${pinned}")` });
    else if (autoProtect && !g.protected && PROTECT_RE.test(p.content)) Object.assign(g, { protected: true, reason: `mandatory material (${(PROTECT_RE.exec(p.content)?.[0] ?? '').trim()})` });
    if (p.headingPath.length <= 1) Object.assign(g, { protected: true, reason: g.reason ?? 'document title and base URL' });
    out.set(key, g);
  }
  return [...out.values()];
}

const pagesFor = (passages: Passage[], keep: Set<string>): DocPage[] => acme(passages.filter((p) => keep.has(p.id)).map((p) => p.content).join('\n\n') + '\n');

export function initCompile(params: Record<string, unknown>): { plan: PlannedStudy; phased: Phased } {
  const content = typeof params.content === 'string' && params.content.length > 20 ? params.content : compileFixtureDocs();
  const dev = list(params.dev, ['get-customer', 'create-payment', 'list-customers']);
  const holdout = list(params.holdout, ['create-customer-validation']);
  if (dev.some((d) => holdout.includes(d))) throw new HttpError(400, 'OVERLAPPING_SPLIT', 'Development and holdout scenarios must be disjoint.');
  const policies = list(params.policies, ['doc-follower']);
  const pins = list(params.pins, ['Quarterly summary']);
  const autoProtect = params.autoProtect !== false;
  const maxTokens = typeof params.maxTokens === 'number' ? params.maxTokens : null;
  const passages = parseDocumentation(acme(content)).passages;
  const groups = groupsOf(passages, pins, autoProtect);
  const baseV: VariantDef = { key: 'full', label: 'Full documentation (frozen baseline)', pages: acme(content) };
  const cells: CellDef[] = [];
  for (const s of [...dev, ...holdout]) for (const p of policies) cells.push(mk(`full|${s}|${p}`, baseV, s, pol(p), { phase: holdout.includes(s) ? 'holdout-baseline' : 'baseline', scenario: s, policy: p }));
  const frozen = { dev, holdout, policies, pins, autoProtect, maxTokens, maxRequestOverhead: Number(params.maxRequestOverhead ?? 0), maxCandidates: Math.min(60, Number(params.maxCandidates ?? 40)) };
  const plan: PlannedStudy = { title: 'Minimum documentation compiler', label: 'SIMULATED', factors: ['kept passage groups'], variants: [baseV], cells, params: { ...params, ...frozen, content: undefined }, notes: ['Criteria, scenarios, policies and protected groups are frozen before the search starts.', 'Result wording: "smallest verified candidate found". A greedy search does not prove global minimality.'] };
  return { plan, phased: { state: { phase: 'baseline', frozen, groups, order: groups.filter((g) => !g.protected).map((g) => g.key), index: 0, kept: groups.map((g) => g.key), history: [], candidates: 0, contentHash: sha256(content) }, variants: [baseV], cells } };
}

export function advanceCompile(state: Record<string, unknown>, rows: CellRow[], allPassages: () => Passage[]): Phased {
  const s = structuredClone(state) as { phase: string; frozen: { dev: string[]; holdout: string[]; policies: string[]; maxTokens: number | null; maxRequestOverhead: number; maxCandidates: number }; groups: Group[]; order: string[]; index: number; kept: string[]; history: Record<string, unknown>[]; candidates: number; current?: string; final?: string };
  const passages = allPassages();
  const byKey = (k: string) => rows.find((r) => r.key === k);
  const keepSet = (groups: string[]) => new Set(s.groups.filter((g) => groups.includes(g.key)).flatMap((g) => g.passages));
  const tokensOf = (groups: string[]) => s.groups.filter((g) => groups.includes(g.key)).reduce((n, g) => n + g.tokens, 0);
  const evalCandidate = (prefix: string, scenarios: string[]) => {
    const problems: string[] = [];
    for (const sc of scenarios) for (const p of s.frozen.policies) {
      const b = byKey(`full|${sc}|${p}`);
      const c = byKey(`${prefix}|${sc}|${p}`);
      if (!c?.evidence) problems.push(`${sc}/${p}: no evidence`);
      else if (b?.evidence && isVerifiedPass(b.evidence) && !isVerifiedPass(c.evidence)) problems.push(`${sc}/${p}: no longer verified (${c.evidence.verification.reasons.filter((r) => r.severity !== 'minor').map((r) => r.code).join(', ') || c.evidence.effectiveOutcome})`);
      else if (c.evidence.verification.falsePass) problems.push(`${sc}/${p}: false pass`);
      else if (b?.evidence && c.evidence.requestCount > b.evidence.requestCount + s.frozen.maxRequestOverhead) problems.push(`${sc}/${p}: ${c.evidence.requestCount - b.evidence.requestCount} extra request(s)`);
    }
    return problems;
  };
  const candidateCells = (key: string, groups: string[], scenarios: string[], phase: string): Phased => {
    const v: VariantDef = { key, label: `${groups.length} of ${s.groups.length} groups`, pages: pagesFor(passages, keepSet(groups)), meta: { groups } };
    const cells = scenarios.flatMap((sc) => s.frozen.policies.map((p) => mk(`${key}|${sc}|${p}`, v, sc, pol(p), { phase, scenario: sc, policy: p })));
    return { state: s, variants: [v], cells };
  };

  if (s.phase === 'baseline') {
    const broken = s.frozen.dev.flatMap((sc) => s.frozen.policies.filter((p) => !byKey(`full|${sc}|${p}`)?.evidence || !isVerifiedPass(byKey(`full|${sc}|${p}`)!.evidence!)).map((p) => `${sc}/${p}`));
    const protectedTokens = tokensOf(s.groups.filter((g) => g.protected).map((g) => g.key));
    if (s.frozen.maxTokens !== null && protectedTokens > s.frozen.maxTokens) return { state: { ...s, phase: 'done' }, variants: [], cells: [], result: compileResult(s, passages, rows, { acceptable: false, reason: `Impossible threshold: protected material alone is ${protectedTokens} tokens, above the ${s.frozen.maxTokens}-token limit.` }) };
    s.history.push({ step: 'baseline', note: broken.length ? `baseline not verified for ${broken.join(', ')}; those cells do not constrain the search` : 'baseline verified on every development cell' });
    s.phase = 'search';
  }
  if (s.phase === 'search') {
    if (s.current) {
      const groups = (s.history.at(-1) as { groups: string[] }).groups;
      const problems = evalCandidate(s.current, s.frozen.dev);
      const last = s.history.at(-1) as Record<string, unknown>;
      last.accepted = problems.length === 0;
      last.problems = problems;
      if (!problems.length) s.kept = groups;
      s.current = undefined;
      s.index++;
    }
    while (s.index < s.order.length && s.candidates < s.frozen.maxCandidates) {
      const drop = s.order[s.index] as string;
      if (!s.kept.includes(drop)) {
        s.index++;
        continue;
      }
      const groups = s.kept.filter((g) => g !== drop);
      s.candidates++;
      const key = `c${s.candidates}`;
      s.current = key;
      s.history.push({ step: key, removed: drop, groups, tokens: tokensOf(groups) });
      return candidateCells(key, groups, s.frozen.dev, 'search');
    }
    // Freeze the selected candidate, then evaluate it once on untouched holdouts.
    s.phase = 'holdout';
    s.final = 'final';
    if (s.frozen.maxTokens !== null && tokensOf(s.kept) > s.frozen.maxTokens) return { state: { ...s, phase: 'done' }, variants: [], cells: [], result: compileResult(s, passages, rows, { acceptable: false, reason: `No candidate found under ${s.frozen.maxTokens} tokens while keeping every scenario verified.` }) };
    return candidateCells('final', s.kept, s.frozen.holdout, 'holdout');
  }
  if (s.phase === 'holdout') {
    const problems = evalCandidate('final', s.frozen.holdout);
    s.phase = 'done';
    return { state: s, variants: [], cells: [], result: compileResult(s, passages, rows, { acceptable: problems.length === 0, reason: problems.length ? `Holdout failed: ${problems.join('; ')}. The candidate is not promoted.` : null, holdoutProblems: problems }) };
  }
  return { state: s, variants: [], cells: [] };
}

function compileResult(s: { frozen: { dev: string[]; holdout: string[]; policies: string[] }; groups: Group[]; kept: string[]; history: Record<string, unknown>[]; candidates: number }, passages: Passage[], rows: CellRow[], verdict: { acceptable: boolean; reason: string | null; holdoutProblems?: string[] }): Record<string, unknown> {
  const keep = new Set(s.groups.filter((g) => s.kept.includes(g.key)).flatMap((g) => g.passages));
  const original = passages.map((p) => p.content).join('\n\n') + '\n';
  const reduced = passages.filter((p) => keep.has(p.id)).map((p) => p.content).join('\n\n') + '\n';
  const kept = s.groups.filter((g) => s.kept.includes(g.key));
  const independent = s.frozen.dev.length + s.frozen.holdout.length;
  const anchor = (h: string) => h.toLowerCase().replace(/[^a-z0-9 -]/g, '').trim().replace(/\s+/g, '-');
  const llms = [`# ${passages[0]?.headingPath[0] ?? 'Documentation'}`, '', '> Reduced documentation package generated by WindTunnel AX. Every link points into reduced.md.', '', '## Sections', ...kept.filter((g) => g.key.includes('›')).map((g) => `- [${g.key.split(' › ').at(-1)}](reduced.md#${anchor(g.key.split(' › ').at(-1) as string)})`)].join('\n');
  const inconsistent = detectDrift(parseDocumentation(acme(passages.filter((p) => s.groups.some((g) => g.protected && g.passages.includes(p.id))).map((p) => p.content).join('\n\n')))).filter((d) => d.kind === 'AMBIGUOUS').map((d) => d.message);
  return {
    acceptable: verdict.acceptable,
    promoted: verdict.acceptable,
    reason: verdict.reason,
    claim: verdict.acceptable ? 'Smallest verified candidate found (greedy group removal; not proven globally minimal).' : 'No acceptable package.',
    exploratory: independent < 4,
    exploratoryNote: independent < 4 ? `Only ${independent} independent scenarios: treat the result as exploratory.` : null,
    tokens: { original: estimateTokens(original), reduced: estimateTokens(reduced), method: 'estimate: ceil(characters / 3.6)' },
    hashes: { original: sha256(original), reduced: sha256(reduced) },
    manifest: s.groups.map((g) => ({ group: g.key, passages: g.passages.length, tokens: g.tokens, kept: s.kept.includes(g.key), protected: g.protected, reason: g.protected ? g.reason : s.kept.includes(g.key) ? (s.history.find((h) => h.removed === g.key && h.accepted === false) ? `removing it broke: ${((s.history.find((h) => h.removed === g.key) as { problems?: string[] }).problems ?? []).join('; ')}` : 'not tried') : 'removed: every development cell stayed verified' })),
    history: s.history,
    candidatesEvaluated: s.candidates,
    coverage: { dev: s.frozen.dev, holdout: s.frozen.holdout, policies: s.frozen.policies, cells: rows.length },
    reviewProtected: inconsistent,
    exports: verdict.acceptable ? { 'reduced.md': reduced, 'llms.txt': llms } : null,
  };
}

// ================================================================ F11 repair tournament
interface Candidate {
  key: string;
  label: string;
  origin: 'deterministic' | 'manual' | 'example_only' | 'prose_only' | 'combined' | 'rewrite' | 'fixture_regressing' | 'baseline';
  content: string;
}

export function tournamentCandidates(base: string, manual?: { label?: string; content?: string }): { candidates: Candidate[]; excluded: { key: string; reason: string }[] } {
  const pages = acme(base);
  const drift = detectDrift(parseDocumentation(pages));
  const endpointDrift = drift.filter((d) => d.area === 'endpoint' && d.kind === 'STALE');
  const out: Candidate[] = [{ key: 'baseline', label: 'Unchanged baseline (control)', origin: 'baseline', content: base }];
  const excluded: { key: string; reason: string }[] = [];
  const tryAdd = (c: Candidate) => {
    const dupe = out.find((x) => sha256(x.content) === sha256(c.content));
    if (dupe) excluded.push({ key: c.key, reason: `identical content to ${dupe.key}` });
    else out.push(c);
  };
  try {
    tryAdd({ key: 'targeted', label: 'Targeted endpoint patch (deterministic)', origin: 'deterministic', content: (applyPatches(pages, generatePatches(pages, endpointDrift))[0] as DocPage).content });
  } catch (e) {
    excluded.push({ key: 'targeted', reason: (e as Error).message });
  }
  if (base.includes('`GET /v1/clients/{id}`')) tryAdd({ key: 'prose_only', label: 'Prose-only: endpoint line', origin: 'prose_only', content: base.replace('`GET /v1/clients/{id}`', '`GET /v1/customers/{id}`') });
  if (base.includes('/v1/clients/cus_001')) tryAdd({ key: 'example_only', label: 'Example-only: curl URL', origin: 'example_only', content: base.replace('/v1/clients/cus_001', '/v1/customers/cus_001') });
  try {
    tryAdd({ key: 'combined', label: 'Combined: every deterministic patch', origin: 'combined', content: (applyPatches(pages, generatePatches(pages, drift))[0] as DocPage).content });
  } catch (e) {
    excluded.push({ key: 'combined', reason: (e as Error).message });
  }
  try {
    const fixed = fixEndpoint(base);
    const s = fixed.indexOf('### Retrieve a customer');
    const e = fixed.indexOf('### Create a customer');
    if (s >= 0 && e > s) tryAdd({ key: 'rewrite', label: 'Redundant rewrite of the section', origin: 'rewrite', content: `${fixed.slice(0, s)}### Retrieve a customer\n\nUse this endpoint to look up one customer. It returns the full customer object. It is a read-only call and is safe to repeat. Pass the customer id in the path.\n\n\`GET /v1/customers/{id}\`\n\nRetrieves a single customer by id. The customer id is the value returned when the customer was created, for example \`cus_001\`.\n\n\`\`\`bash\ncurl https://sandbox.acmepay.dev/v1/customers/cus_001 \\\n  -H "X-API-Key: sk_test_acme_sandbox_01"\n\`\`\`\n\nThe response contains the id, name, email, country and status of the customer.\n\n${fixed.slice(e)}` });
    if (fixed.includes('`POST /v1/payments`')) tryAdd({ key: 'regressing', label: 'Fixes lookup, renames the payments route (fixture)', origin: 'fixture_regressing', content: fixed.replace('`POST /v1/payments`', '`POST /v1/payment`').replace('curl -X POST https://sandbox.acmepay.dev/v1/payments', 'curl -X POST https://sandbox.acmepay.dev/v1/payment') });
  } catch (e) {
    excluded.push({ key: 'rewrite', reason: (e as Error).message });
  }
  if (manual?.content && manual.content.length > 10) tryAdd({ key: 'manual', label: manual.label?.slice(0, 80) || 'Manual edit', origin: 'manual', content: manual.content });
  return { candidates: out, excluded };
}

export function initTournament(params: Record<string, unknown>, baseContent?: string): { plan: PlannedStudy; phased: Phased } {
  const base = baseContent ?? ACMEPAY_FLAWED_DOCS;
  const dev = list(params.dev, ['get-customer', 'create-payment', 'list-customers']);
  const holdout = list(params.holdout, ['create-customer-validation', 'paginate-customers']);
  if (dev.some((d) => holdout.includes(d))) throw new HttpError(400, 'OVERLAPPING_SPLIT', 'Development and holdout scenarios must be disjoint.');
  const policies = list(params.policies, ['doc-follower', 'doc-explorer']);
  const { candidates: all, excluded } = tournamentCandidates(base, params.manual as { label?: string; content?: string } | undefined);
  const only = Array.isArray(params.candidates) ? new Set(['baseline', ...params.candidates.map(String)]) : null;
  const candidates = all.filter((c) => !only || only.has(c.key));
  const variants: VariantDef[] = candidates.map((c) => ({ key: c.key, label: c.label, pages: acme(c.content), diff: c.key === 'baseline' ? undefined : pageDiff(acme(base), acme(c.content)), meta: { origin: c.origin, diffLines: c.key === 'baseline' ? 0 : pageDiff(acme(base), acme(c.content)).split('\n').filter((l) => /^[+-](?![+-])/.test(l)).length, tokens: estimateTokens(c.content), introducesDrift: detectDrift(parseDocumentation(acme(c.content))).filter((d) => !detectDrift(parseDocumentation(acme(base))).some((b) => b.subject === d.subject && b.kind === d.kind)).map((d) => `${d.kind} ${d.subject}`) } }));
  const missing = typeof params.simulateMissing === 'string' ? params.simulateMissing : null;
  const cells: CellDef[] = [];
  for (const v of variants) for (const sc of dev) for (const p of policies) {
    const c = mk(`${v.key}|${sc}|${p}`, v, sc, pol(p), { phase: 'dev', candidate: v.key, scenario: sc, policy: p });
    if (missing === v.key && cells.every((x) => x.identity.tags?.candidate !== v.key)) (c as CellDef & { skip?: string }).skip = 'excluded by plan: simulated missing comparison';
    cells.push(c);
  }
  const frozen = { dev, holdout, policies, tieBreak: ['fewer requests', 'smaller diff', 'fewer tokens'], baseHash: sha256(base) };
  return {
    plan: { title: 'Repair tournament', label: 'SIMULATED', factors: ['candidate'], variants, cells, params: { ...params, ...frozen, excludedCandidates: excluded }, notes: ['Eligibility: complete coverage, no regression on any task, no new false pass, at least one verified improvement. Ranking among eligible: more improvements, then fewer requests, a smaller diff and fewer tokens. No averaging.', 'A model-assisted rewriting adapter is not enabled (off by default); all candidates are deterministic or manual.'] },
    phased: { state: { phase: 'dev', frozen }, variants, cells },
  };
}

export function rankTournament(rows: CellRow[], variants: { key: string; label: string; meta: Record<string, unknown> }[], frozen: { dev: string[]; policies: string[] }) {
  const cellOf = (c: string, sc: string, p: string) => rows.find((r) => r.key === `${c}|${sc}|${p}`);
  const entries = variants.filter((v) => v.key !== 'baseline').map((v) => {
    let complete = true;
    let improvements = 0;
    let requests = 0;
    const regressions: { scenario: string; policy: string; reasons: string[]; statuses: number[] }[] = [];
    let newFalsePasses = 0;
    for (const sc of frozen.dev) for (const p of frozen.policies) {
      const b = cellOf('baseline', sc, p);
      const c = cellOf(v.key, sc, p);
      if (!c?.evidence || !b?.evidence) {
        complete = false;
        continue;
      }
      requests += c.evidence.requestCount;
      const bv = isVerifiedPass(b.evidence);
      const cv = isVerifiedPass(c.evidence);
      if (bv && !cv) regressions.push({ scenario: sc, policy: p, reasons: c.evidence.verification.reasons.filter((r) => r.severity !== 'minor').map((r) => r.code), statuses: c.evidence.statuses });
      if (!bv && cv) improvements++;
      if (c.evidence.verification.falsePass && !b.evidence.verification.falsePass) newFalsePasses++;
    }
    const eligible = complete && regressions.length === 0 && newFalsePasses === 0 && improvements > 0;
    const why = !complete ? 'inconclusive: missing comparison' : regressions.length ? `regresses ${regressions.map((r) => `${r.scenario}/${r.policy}`).join(', ')}` : newFalsePasses ? 'introduces a false pass' : improvements === 0 ? 'no verified improvement' : 'eligible';
    return { key: v.key, label: v.label, origin: v.meta.origin, diffLines: Number(v.meta.diffLines ?? 0), tokens: Number(v.meta.tokens ?? 0), introducesDrift: v.meta.introducesDrift ?? [], complete, improvements, regressions, smallestCounterexample: regressions[0] ?? null, newFalsePasses, requests, eligible, why };
  });
  const elig = entries.filter((e) => e.eligible).sort((a, b) => b.improvements - a.improvements || a.requests - b.requests || a.diffLines - b.diffLines || a.tokens - b.tokens);
  const top = elig[0];
  const second = elig[1];
  const tie = !!top && !!second && top.improvements === second.improvements && top.requests === second.requests && top.diffLines === second.diffLines && top.tokens === second.tokens;
  const anyInconclusive = entries.some((e) => !e.complete);
  return { entries, winner: top && !tie ? top.key : null, tie, outcome: tie ? 'tie' : top ? 'winner' : anyInconclusive && entries.every((e) => !e.eligible) ? 'inconclusive' : 'no_winner' };
}

export function advanceTournament(state: Record<string, unknown>, rows: CellRow[], variants: { key: string; label: string; pages: DocPage[]; meta: Record<string, unknown> }[]): Phased {
  const s = structuredClone(state) as { phase: string; frozen: { dev: string[]; holdout: string[]; policies: string[] }; ranking?: ReturnType<typeof rankTournament>; winner?: string | null };
  if (s.phase === 'dev') {
    const ranking = rankTournament(rows, variants, s.frozen);
    s.ranking = ranking;
    s.winner = ranking.winner;
    if (!ranking.winner) {
      s.phase = 'done';
      return { state: s, variants: [], cells: [], result: { ...ranking, promoted: false, holdout: null, reason: ranking.tie ? 'Tie between eligible candidates under the declared tie-break policy.' : ranking.outcome === 'inconclusive' ? 'Evidence is incomplete: a comparison is missing.' : 'No candidate is safe and improving: no winner.' } };
    }
    s.phase = 'holdout';
    // Freeze the chosen patch, then test it once on untouched holdout scenarios against the baseline.
    const cells: CellDef[] = [];
    for (const key of ['baseline', ranking.winner]) {
      const v = variants.find((x) => x.key === key) as VariantDef;
      for (const sc of s.frozen.holdout) for (const p of s.frozen.policies) cells.push(mk(`holdout:${key}|${sc}|${p}`, v, sc, pol(p), { phase: 'holdout', candidate: key, scenario: sc, policy: p }));
    }
    return { state: s, variants: [], cells };
  }
  if (s.phase === 'holdout') {
    const problems: string[] = [];
    for (const sc of s.frozen.holdout) for (const p of s.frozen.policies) {
      const b = rows.find((r) => r.key === `holdout:baseline|${sc}|${p}`);
      const c = rows.find((r) => r.key === `holdout:${s.winner}|${sc}|${p}`);
      if (!b?.evidence || !c?.evidence) problems.push(`${sc}/${p}: missing evidence`);
      else if (isVerifiedPass(b.evidence) && !isVerifiedPass(c.evidence)) problems.push(`${sc}/${p}: regressed on holdout`);
    }
    s.phase = 'done';
    return { state: s, variants: [], cells: [], result: { ...(s.ranking as object), promoted: problems.length === 0, holdout: { scenarios: s.frozen.holdout, problems }, reason: problems.length ? `Holdout failed: ${problems.join('; ')}.` : 'Winner held on the untouched holdout scenarios. A human must accept it before any version is created.' } };
  }
  return { state: s, variants: [], cells: [] };
}

export const candidateHash = (pages: DocPage[]): string => hashObject(pages);
export type { CellIdentity };
