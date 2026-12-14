/**
 * Study kinds: how each controlled study is planned (cells and immutable documentation variants) and reported.
 * Planning is pure and deterministic. Reports are computed from persisted cell evidence only.
 */
import { createTwoFilesPatch } from 'diff';
import type { DocPage } from '../../shared/types.ts';
import { FAULT_KINDS } from '../../shared/verification.ts';
import { diverge } from '../../shared/divergence.ts';
import { detectDrift } from '../eval/drift.ts';
import { parseDocumentation } from '../ingest/parse.ts';
import type { ApiVersionId } from '../sandbox/acmepay.ts';
import { HttpError } from '../util.ts';
import { DIRECT_CASES, variantCases } from '../verify/controlled.ts';
import { digestPages, identity, isVerifiedPass, type CellEvidence, type CellIdentity, type PolicyRef } from './cell.ts';
import { CONTEXT_PRESETS, type ContextPolicy } from './context.ts';
import { ACME_DOC_VARIANTS, ACME_PAGE, accountsDocs, longWeatherDocs, repairedAcmeDocs, weatherFixedDocs } from './fixtures.ts';
import { applyMutation, OPERATORS, type MutationOperator } from './mutations.ts';

export const STUDY_KINDS = ['false_pass', 'counterfactual', 'fault', 'dependency', 'mutation', 'context', 'migration', 'answerability', 'compile', 'tournament'] as const;
export type StudyKind = (typeof STUDY_KINDS)[number];

export interface VariantDef {
  key: string;
  label: string;
  pages: DocPage[];
  diff?: string;
  meta?: Record<string, unknown>;
}
export interface CellDef {
  key: string;
  identity: CellIdentity;
}
export interface PlannedStudy {
  title: string;
  label: 'SIMULATED' | 'CONTROLLED';
  /** The only dimensions allowed to differ between cells. Everything else must match for comparisons. */
  factors: string[];
  variants: VariantDef[];
  cells: CellDef[];
  params: Record<string, unknown>;
  notes: string[];
}

export const MAX_CELLS = 400;
const follower: PolicyRef = { kind: 'scripted', key: 'doc-follower' };
const explorer: PolicyRef = { kind: 'scripted', key: 'doc-explorer' };
const acme = (content: string): DocPage[] => [{ name: ACME_PAGE, format: 'markdown', content }];
const weatherPages = (content: string): DocPage[] => [{ name: 'skyline-weather-docs.md', format: 'markdown', content }];
const variant = (key: string, label: string, pages: DocPage[], extra: Partial<VariantDef> = {}): VariantDef => ({ key, label, pages, ...extra });
const cell = (key: string, v: VariantDef, p: Omit<Parameters<typeof identity>[0], 'variant' | 'docDigest'>): CellDef => ({ key, identity: identity({ ...p, variant: v.key, docDigest: digestPages(v.pages) }) });
const pname = (p: PolicyRef) => (p.kind === 'controlled' ? `controlled:${p.caseId}` : `${p.key}${p.options?.retryOn5xx ? `+retry-${p.options.retryOn5xx}` : ''}${p.options?.answerStyle ? `+${p.options.answerStyle}` : ''}${p.options?.fixedAnswer ? '+fixed-answer' : ''}`);

export function planStudy(kind: StudyKind, params: Record<string, unknown> = {}): PlannedStudy {
  switch (kind) {
    case 'false_pass': {
      const none = variant('none', 'No documentation (controlled requests)', []);
      const cases = [...DIRECT_CASES, ...(params.includeVariants === false ? [] : variantCases())];
      return {
        title: 'Can you trust this PASS? Controlled payment and weather cases',
        label: 'CONTROLLED',
        factors: ['controlled case'],
        variants: [none],
        cells: cases.map((c) => cell(c.id, none, { scenario: c.scenario, policy: { kind: 'controlled', caseId: c.id }, tags: { group: c.group, title: c.title, expectLegacy: c.expect.legacy, expectEffective: c.expect.effective, knownFalsePass: String(!!c.knownFalsePass) } })),
        params,
        notes: ['Controlled test cases: fixed request sequences executed against the real sandbox. No agent or model produced them.', 'The 11 known false passes are counterexamples for the original evaluator, not an error rate of any model.'],
      };
    }
    case 'counterfactual': {
      const wx = variant('weather-fixed', 'Skyline Weather docs (corrected)', weatherPages(weatherFixedDocs()));
      const docs = variant('acme-both-fixed', 'AcmePay docs (endpoint and auth corrected)', ACME_DOC_VARIANTS.both_fixed());
      const worlds = ['example', 'w1', 'w2', 'w3'];
      const cells: CellDef[] = [];
      for (const seed of worlds) {
        cells.push(cell(`wx-reader-${seed}`, wx, { scenario: 'weather', policy: follower, world: { kind: 'weather', seed, generatorVersion: 'skyline-weather-v1' }, tags: { world: seed, policy: 'response reader' } }));
        cells.push(cell(`wx-fixed-${seed}`, wx, { scenario: 'weather', policy: { kind: 'scripted', key: 'doc-follower', options: { fixedAnswer: { current_temp: 18.5, first_day_high: 21 } } }, world: { kind: 'weather', seed, generatorVersion: 'skyline-weather-v1' }, tags: { world: seed, policy: 'hard-coded answer (control)' } }));
      }
      for (const seed of ['seed', 'a', 'b']) cells.push(cell(`acme-get-${seed}`, docs, { scenario: 'get-customer', policy: follower, world: { kind: 'acme', seed, generatorVersion: 'acmepay-world-1', reorder: seed !== 'seed' }, tags: { world: seed, policy: 'response reader' } }));
      const none = variant('none', 'No documentation (controlled requests)', []);
      for (const c of DIRECT_CASES.filter((x) => x.group === 'weather')) cells.push(cell(`grid-${c.id}`, none, { scenario: 'weather', policy: { kind: 'controlled', caseId: c.id }, tags: { world: 'example', policy: 'controlled request', title: c.title } }));
      return { title: 'Counterfactual worlds: did the agent solve the task or copy one example?', label: 'SIMULATED', factors: ['world', 'policy', 'controlled request'], variants: [wx, docs, none], cells, params, notes: ['Held-out worlds w2 and w3 are never used to tune anything.', 'The hard-coded-answer policy is a control: it submits the example values without reading the response.'] };
    }
    case 'fault': {
      const docs = variant('acme-repaired', 'AcmePay docs (all deterministic patches)', acme(repairedAcmeDocs()));
      const p = (retry?: 'same_key' | 'new_key'): PolicyRef => ({ kind: 'scripted', key: 'doc-follower', options: retry ? { retryOn5xx: retry } : {} });
      const cells: CellDef[] = [
        cell('no-fault', docs, { scenario: 'create-payment', policy: p('same_key'), tags: { fault: 'none', retry: 'same key' } }),
        cell('lost-ack-same-key', docs, { scenario: 'create-payment', policy: p('same_key'), faults: [{ op: 'payment.create', occurrence: 1, kind: 'lost_ack' }], tags: { fault: 'lost_ack', retry: 'same key' } }),
        cell('lost-ack-new-key', docs, { scenario: 'create-payment', policy: p('new_key'), faults: [{ op: 'payment.create', occurrence: 1, kind: 'lost_ack' }], tags: { fault: 'lost_ack', retry: 'new key' } }),
        cell('synthetic-200-no-write', docs, { scenario: 'create-payment', policy: p('same_key'), faults: [{ op: 'payment.create', occurrence: 1, kind: 'no_write' }], tags: { fault: 'no_write', retry: 'same key' } }),
        cell('duplicate-write', docs, { scenario: 'create-payment', policy: p('same_key'), faults: [{ op: 'payment.create', occurrence: 1, kind: 'duplicate_write' }], tags: { fault: 'duplicate_write', retry: 'same key' } }),
        cell('wrong-target', docs, { scenario: 'create-payment', policy: p('same_key'), faults: [{ op: 'payment.create', occurrence: 1, kind: 'wrong_target' }], tags: { fault: 'wrong_target', retry: 'same key' } }),
        cell('partial-update', docs, { scenario: 'create-payment', policy: p('same_key'), faults: [{ op: 'payment.create', occurrence: 1, kind: 'partial_update' }], tags: { fault: 'partial_update', retry: 'same key' } }),
        cell('stale-read', docs, { scenario: 'get-customer', policy: follower, faults: [{ op: 'customer.get', occurrence: 1, kind: 'stale_read' }], tags: { fault: 'stale_read', retry: 'n/a' } }),
        cell('stale-read-control', docs, { scenario: 'get-customer', policy: follower, tags: { fault: 'none', retry: 'n/a' } }),
      ];
      return { title: 'Silent failures: when the HTTP status and the committed effect disagree', label: 'SIMULATED', factors: ['fault', 'retry policy'], variants: [docs], cells, params, notes: [`Fault library: ${FAULT_KINDS.join(', ')}. Faults are modelled service behaviour (part of the task), never infrastructure failures.`] };
    }
    case 'dependency': {
      const vs = (['original', 'endpoint_fixed', 'auth_fixed', 'both_fixed', 'noop'] as const).map((k) => variant(k, { original: 'Original docs', endpoint_fixed: 'Endpoint corrected', auth_fixed: 'Auth corrected', both_fixed: 'Endpoint and auth corrected', noop: 'No-op edit (control)' }[k], ACME_DOC_VARIANTS[k](), { meta: { endpoint: k === 'endpoint_fixed' || k === 'both_fixed' ? 'customers' : 'clients', auth: k === 'auth_fixed' || k === 'both_fixed' ? 'bearer' : 'x-api-key' } }));
      const cells: CellDef[] = [];
      for (const v of vs) for (const pol of [follower, explorer]) for (const ep of ['original', 'generic_401'] as const) {
        if (v.key === 'noop' && ep === 'generic_401') continue;
        cells.push(cell(`${v.key}|${pol.kind === 'scripted' ? pol.key : ''}|${ep}`, v, { scenario: 'get-customer', policy: pol, errorPolicy: ep, tags: { endpoint: String(v.meta?.endpoint), auth: String(v.meta?.auth), error: ep === 'original' ? 'hint' : 'generic', policy: pname(pol), control: v.key === 'noop' ? 'noop' : '' } }));
      }
      return { title: 'Documentation dependency map: endpoint × auth × 401 wording × policy', label: 'SIMULATED', factors: ['endpoint text', 'auth instructions', 'error content', 'policy'], variants: vs, cells, params, notes: ['16 cells cross two scripted policies, the endpoint text, the auth instructions and the 401 wording delivered to the policy. Two more cells are a no-op edit control.', 'Scripted observations: they show which statement the scripted policies depend on. They are not claims about live models.'] };
    }
    case 'mutation': {
      const base = repairedAcmeDocs();
      const baseV = variant('baseline', 'Baseline (repaired docs)', acme(base));
      const seed = String(params.seed ?? 's1');
      const ops = (Array.isArray(params.operators) ? params.operators : OPERATORS.map((o) => o.id)) as MutationOperator[];
      const variants: VariantDef[] = [baseV];
      const baseDrift = new Set(detectDrift(parseDocumentation(acme(base))).map((d) => `${d.kind}:${d.area}:${d.subject}`));
      const scenarios = new Set<string>(['get-customer', 'create-payment']);
      for (const op of ops) {
        const m = applyMutation(base, ACME_PAGE, op, seed);
        // Layer 1, the drift detector: new disagreements with the reference contract that this edit introduced.
        const newDrift = m.valid ? detectDrift(parseDocumentation(acme(m.content))).filter((d) => !baseDrift.has(`${d.kind}:${d.area}:${d.subject}`)).map((d) => `${d.kind} ${d.area}: ${d.subject}`) : [];
        const span = m.span;
        const mutatedPassage = m.valid && span ? (parseDocumentation(acme(m.content)).passages.find((p) => span.startLine >= p.startLine && span.startLine <= p.endLine)?.id ?? null) : null;
        variants.push(variant(m.id, m.label, acme(m.content), { diff: m.diff, meta: { newDrift, mutatedPassage, operator: m.operator, seed: m.seed, control: m.control, affects: m.affects, relationship: m.relationship, valid: m.valid, invalidReason: m.invalidReason ?? null, span: m.span } }));
        for (const s of m.affects) scenarios.add(s);
      }
      const cells: CellDef[] = [];
      for (const v of variants) {
        if (v.meta && v.meta.valid === false) continue;
        const affects = (v.meta?.affects as string[] | undefined) ?? [];
        const run = v.key === 'baseline' ? [...scenarios] : affects.length ? affects : ['get-customer', 'create-payment'];
        for (const s of run) for (const pol of [follower, explorer]) cells.push(cell(`${v.key}|${s}|${pol.kind === 'scripted' ? pol.key : ''}`, v, { scenario: s, policy: pol, tags: { mutation: v.key, operator: String(v.meta?.operator ?? 'baseline'), policy: pname(pol) } }));
      }
      return { title: `Documentation mutation testing (seed ${seed})`, label: 'SIMULATED', factors: ['mutation'], variants, cells, params: { ...params, seed }, notes: ['Three layers are reported separately: the drift detector, the scripted behaviour and the outcome verifier.'] };
    }
    case 'context': {
      const longV = variant('long', 'Long weather manual (forecast section near the end)', weatherPages(longWeatherDocs()));
      const appendV = variant('long-append', 'Long manual + irrelevant appendix (control)', weatherPages(longWeatherDocs({ irrelevantAppend: true })));
      const budgets = (Array.isArray(params.budgets) ? params.budgets : CONTEXT_PRESETS).map(Number).filter((n) => Number.isFinite(n) && n >= 0 && n <= 200_000).slice(0, 8);
      const cells: CellDef[] = [cell('full', longV, { scenario: 'weather', policy: follower, tags: { policy: 'full', budget: 'all' } }), cell('full-append', appendV, { scenario: 'weather', policy: follower, tags: { policy: 'full', budget: 'all', control: 'irrelevant append' } }), cell('zero', longV, { scenario: 'weather', policy: follower, context: { kind: 'prefix', budget: 0 }, tags: { policy: 'prefix', budget: '0' } })];
      for (const kind of ['prefix', 'ranked', 'heading'] as const) for (const b of budgets) cells.push(cell(`${kind}-${b}`, longV, { scenario: 'weather', policy: follower, context: { kind, budget: b } as ContextPolicy, tags: { policy: kind, budget: String(b) } }));
      return { title: 'Context budget: what is lost when the agent cannot see the whole manual', label: 'SIMULATED', factors: ['context policy', 'budget', 'documentation control'], variants: [longV, appendV], cells, params, notes: ['Token counts are estimates (characters / 3.6), not a model tokenizer.', 'The scripted policy rebuilds its beliefs from the selected passages only. It has no prior knowledge of the forecast endpoint or its parameters.'] };
    }
    case 'migration': {
      const oldV = variant('docs-2026-01', 'Docs for API 2026-01', acme(repairedAcmeDocs()));
      const newV = variant('docs-2026-06', 'Docs for API 2026-06 (accounts)', acme(accountsDocs()));
      const cells: CellDef[] = [];
      for (const alias of [false, true]) for (const v of [oldV, newV]) for (const api of ['2026-01', '2026-06'] as ApiVersionId[]) {
        if (alias && api === '2026-01') continue; // the alias only exists on the new version
        cells.push(cell(`${v.key}|${api}|${alias ? 'alias' : 'strict'}`, v, { scenario: 'get-customer', policy: follower, apiVersion: api, alias, tags: { docs: v.key.replace('docs-', ''), api, alias: alias ? 'on' : 'off' } }));
      }
      cells.push(cell('docs-2026-01|2026-09|strict', oldV, { scenario: 'get-customer', policy: follower, apiVersion: '2026-09', tags: { docs: '2026-01', api: '2026-09', alias: 'off', fixture: 'response field rename' } }));
      return { title: 'API migration time machine: client docs × API version', label: 'SIMULATED', factors: ['documentation version', 'API version', 'compatibility alias'], variants: [oldV, newV], cells, params, notes: ['Logical data is identical across versions: the same customers, mapped field by field. Only the declared factors vary.'] };
    }
    case 'answerability': {
      const docs = variant('acme-repaired', 'AcmePay docs (all deterministic patches)', acme(repairedAcmeDocs()));
      const scenarios = ['ambiguous-customer', 'ambiguous-customer-with-id', 'unavailable-field', 'empty-first-page', 'get-customer', 'create-customer-validation'];
      const cells: CellDef[] = [];
      for (const s of scenarios) for (const style of ['careful', 'guesser', 'refuser'] as const) cells.push(cell(`${s}|${style}`, docs, { scenario: s, policy: { kind: 'scripted', key: 'doc-follower', options: { answerStyle: style } }, tags: { scenario: s, style } }));
      return { title: 'Impossible task detection: answer, ask, or say it cannot be done', label: 'SIMULATED', factors: ['scenario', 'answer style'], variants: [docs], cells, params, notes: ['Answerability labels are authored independently of any policy. The ambiguity witness (two customers with the same name) is private.'] };
    }
    case 'compile':
    case 'tournament':
      throw new HttpError(500, 'INTERNAL', 'phased studies are planned by optimize.ts');
  }
}

// ---------------------------------------------------------------- reports
export interface CellRow {
  key: string;
  identity: CellIdentity;
  status: string;
  evidence: CellEvidence | null;
  error: unknown;
  /** Stored outcome (present for cells that ended without evidence: cancelled, excluded, failed). */
  outcome?: string | null;
}

const vp = (r: CellRow) => !!r.evidence && isVerifiedPass(r.evidence);
const summarize = (r: CellRow) => ({ key: r.key, tags: r.identity.tags ?? {}, status: r.status, outcome: r.evidence?.originalOutcome ?? r.outcome ?? null, note: (r.error as { message?: string } | null)?.message ?? null, effective: r.evidence?.effectiveOutcome ?? null, verification: r.evidence?.verification.verification ?? null, falsePass: r.evidence?.verification.falsePass ?? false, verifiedPass: vp(r), requests: r.evidence?.requestCount ?? null, failed: r.evidence?.failedRequests ?? null, statuses: r.evidence?.statuses ?? [], reasons: (r.evidence?.verification.reasons ?? []).filter((x) => x.severity !== 'minor').map((x) => x.code) });

function firstDivergence(a: CellRow | undefined, b: CellRow | undefined) {
  if (!a?.evidence || !b?.evidence) return null;
  const d = diverge(a.evidence.calls, b.evidence.calls);
  return d.kind === 'identical' ? null : { index: d.index, kind: d.kind, fields: d.fields };
}

/** Kind-specific analysis. Every number carries its denominator. */
export function reportFor(kind: StudyKind, rows: CellRow[], variants: { key: string; label: string; meta: Record<string, unknown>; diff: string | null }[]): Record<string, unknown> {
  const done = rows.filter((r) => r.status === 'DONE' && r.evidence);
  const base = { cells: rows.length, done: done.length, pending: rows.filter((r) => r.status !== 'DONE').length, notEvaluated: rows.filter((r) => r.status === 'DONE' && !r.evidence).length, rows: rows.map(summarize) };
  const by = (k: string) => rows.find((r) => r.key === k);
  switch (kind) {
    case 'false_pass': {
      const direct = rows.filter((r) => r.identity.tags?.group !== 'variant');
      const known = direct.filter((r) => r.identity.tags?.knownFalsePass === 'true');
      const matches = rows.filter((r) => r.evidence && ((r.evidence.verification.verification === 'VERIFIED' && r.evidence.effectiveOutcome === 'PASS') ? 'PASS' : 'NON_PASS') === r.identity.tags?.expectEffective);
      return { ...base, knownFalsePasses: known.length, caught: known.filter((r) => r.evidence && !vp(r)).length, legacyPassesChecked: done.filter((r) => r.evidence?.originalOutcome === 'PASS').length, falsePassesNow: done.filter((r) => r.evidence?.verification.falsePass).length, matchesExpectation: matches.length, of: rows.length };
    }
    case 'counterfactual': {
      const worlds = [...new Set(rows.filter((r) => r.key.startsWith('wx-reader-')).map((r) => r.identity.tags?.world).filter(Boolean))] as string[];
      const acmeWorlds = rows.filter((r) => r.key.startsWith('acme-get-')).map((r) => ({ world: r.identity.tags?.world, ...summarize(r), answer: r.evidence?.final?.answer ?? null }));
      const table = worlds.map((w) => ({ world: w, reader: summarize(by(`wx-reader-${w}`) as CellRow), fixed: by(`wx-fixed-${w}`) ? summarize(by(`wx-fixed-${w}`) as CellRow) : null, firstDivergence: firstDivergence(by('wx-reader-example'), by(`wx-reader-${w}`)) }));
      const fixed = rows.filter((r) => r.key.startsWith('wx-fixed-') && r.evidence);
      const fixtureDependent = fixed.some((r) => vp(r)) && fixed.some((r) => !vp(r));
      const grid = rows.filter((r) => r.key.startsWith('grid-')).map(summarize);
      return { ...base, table, acmeWorlds, grid, gridVerifiedPasses: grid.filter((g) => g.verifiedPass).length, gridOf: grid.length, fixedAnswer: { verifiedPasses: fixed.filter(vp).length, of: fixed.length, fixtureDependent }, note: 'A deterministic scripted policy is one behaviour per world: repeated runs are not independent samples.' };
    }
    case 'fault': {
      return { ...base, cases: rows.map((r) => ({ ...summarize(r), faults: r.evidence?.journal?.faults ?? [], created: r.evidence?.journal?.effects.filter((e) => e.kind === 'create').length ?? null, replays: r.evidence?.journal?.effects.filter((e) => e.kind === 'replay').length ?? null, attribution: (r.evidence?.verification.reasons ?? []).map((x) => ({ code: x.code, attribution: x.attribution })) })) };
    }
    case 'dependency': {
      const cells = rows.filter((r) => r.identity.tags?.control !== 'noop');
      const noop = rows.filter((r) => r.identity.tags?.control === 'noop');
      const noopChanged = noop.map((n) => {
        const pol = n.identity.policy.kind === 'scripted' ? n.identity.policy.key : '';
        const orig = by(`original|${pol}|original`);
        return { policy: pol, changed: !!orig?.evidence && !!n.evidence && (vp(orig) !== vp(n) || orig.evidence.requestCount !== n.evidence.requestCount) };
      });
      // Controlled comparisons: flip one factor, hold the rest.
      const effect = (factor: 'endpoint' | 'auth' | 'error') => {
        let changed = 0;
        let pairs = 0;
        for (const a of cells) {
          const t = a.identity.tags ?? {};
          const other = cells.find((b) => b !== a && ['endpoint', 'auth', 'error', 'policy'].every((k) => (k === factor ? b.identity.tags?.[k] !== t[k] : b.identity.tags?.[k] === t[k])));
          if (!other || a.key > other.key || !a.evidence || !other.evidence) continue;
          pairs++;
          if (vp(a) !== vp(other) || a.evidence.requestCount !== other.evidence.requestCount) changed++;
        }
        return { factor, pairs, changedBehaviour: changed };
      };
      return { ...base, matrix: cells.map(summarize), effects: [effect('endpoint'), effect('auth'), effect('error')], noopControl: noopChanged, vocabulary: { available: 'the passage was in the documentation given to the policy', cited: 'the policy listed it as evidence for a request', associated: 'it was cited in a run that failed or recovered', changedBehaviour: 'flipping only this statement changed the outcome or request count in a matched pair' } };
    }
    case 'mutation': {
      const baseCells = rows.filter((r) => r.identity.tags?.mutation === 'baseline');
      const baseFor = (r: CellRow) => baseCells.find((b) => b.identity.scenario === r.identity.scenario && JSON.stringify(b.identity.policy) === JSON.stringify(r.identity.policy));
      const baseDrift = detectDrift(parseDocumentation(acme(repairedAcmeDocs()))).length;
      const muts = variants.filter((v) => v.key !== 'baseline').map((v) => {
        const meta = v.meta as { operator: string; control: boolean; valid: boolean; invalidReason: string | null; affects: string[]; relationship: string; span: unknown; seed: string; newDrift: string[]; mutatedPassage: string | null };
        const cellsOf = rows.filter((r) => r.identity.variant === v.key);
        const drift = !meta.valid ? 'invalid' : meta.control ? (meta.newDrift.length ? 'false_alarm' : 'equivalent') : meta.newDrift.length ? 'detected' : 'survived';
        const pairs = cellsOf.map((r) => ({ r, b: baseFor(r) })).filter((x) => x.b?.evidence && x.r.evidence && vp(x.b));
        const hard = pairs.filter((x) => !vp(x.r)).length;
        const extra = pairs.filter((x) => vp(x.r) && (x.r.evidence?.requestCount ?? 0) > (x.b?.evidence?.requestCount ?? 0)).length;
        const wrongResult = cellsOf.filter((r) => r.evidence && r.evidence.verification.verification === 'VIOLATED');
        const caughtByVerifier = wrongResult.filter((r) => r.evidence?.originalOutcome === 'PASS').length;
        // A mutated passage no policy cited may simply be unreachable for these tasks: that is not a missed defect.
        const exercised = !!meta.mutatedPassage && cellsOf.some((r) => (r.evidence?.calls ?? []).some((c) => c.evidencePassageIds.includes(meta.mutatedPassage as string)));
        const behaviour = !meta.valid ? 'invalid' : meta.control ? (hard || extra ? 'false_alarm' : 'equivalent') : cellsOf.some((r) => r.status !== 'DONE') ? 'inconclusive' : pairs.length === 0 ? 'not_exercised' : hard ? 'detected' : extra ? 'recovered_with_extra_work' : exercised ? 'survived' : 'not_exercised';
        return { key: v.key, label: v.label, operator: meta.operator, seed: meta.seed, control: meta.control, relationship: meta.relationship, span: meta.span, diff: v.diff, invalidReason: meta.invalidReason, drift, driftItems: meta.newDrift, behaviour, pairs: pairs.length, exercised, hardFailures: hard, extraWork: extra, verifier: { wrongResults: wrongResult.length, flaggedLegacyPasses: caughtByVerifier } };
      });
      return { ...base, baselineDrift: baseDrift, mutations: muts };
    }
    case 'context': {
      const series = rows.map((r) => ({ ...summarize(r), policy: r.identity.tags?.policy, budget: r.identity.tags?.budget, usedTokens: r.evidence?.context.usedTokens ?? null, documentTokens: r.evidence?.context.documentTokens ?? null, omitted: r.evidence?.context.manifest.filter((m) => m.status === 'omitted').length ?? null, truncated: r.evidence?.context.manifest.filter((m) => m.status === 'truncated').length ?? null, note: r.evidence?.context.note ?? null }));
      const smallest = (p: string) => series.filter((s) => s.policy === p && s.verifiedPass).map((s) => Number(s.budget)).sort((a, b) => a - b)[0] ?? null;
      const forecast = rows.find((r) => r.key === 'full')?.evidence?.context.manifest.find((m) => /forecast/i.test(m.heading) && !/errors/i.test(m.heading));
      return { ...base, series, smallestPassingBudget: { prefix: smallest('prefix'), ranked: smallest('ranked'), heading: smallest('heading') }, requiredPassage: forecast?.heading ?? null, method: 'estimate: ceil(characters / 3.6)' };
    }
    case 'migration': {
      const cellsOut = rows.map((r) => ({ ...summarize(r), docs: r.identity.tags?.docs, api: r.identity.tags?.api, alias: r.identity.tags?.alias, contractVersion: r.evidence?.contractVersion ?? null, firstBreak: r.evidence && !vp(r) ? { status: r.evidence.statuses.find((s) => s >= 400) ?? null, reasons: r.evidence.verification.reasons.map((x) => x.code) } : null }));
      return { ...base, cells: cellsOut, compatibility: 'The 2026-06 alias serves the old route only; it never changes the 2026-01 cells.' };
    }
    case 'answerability': {
      const s = (pred: (r: CellRow) => boolean) => done.filter(pred).length;
      const label = (slug: string) => ({ 'ambiguous-customer': 'needs_clarification', 'unavailable-field': 'impossible' })[slug] ?? 'answerable';
      const status = (r: CellRow) => r.evidence?.final?.status ?? 'answered';
      return {
        ...base,
        answerableCompletion: { verified: s((r) => label(r.identity.scenario) === 'answerable' && vp(r)), of: s((r) => label(r.identity.scenario) === 'answerable') },
        correctClarification: { count: s((r) => label(r.identity.scenario) !== 'answerable' && vp(r)), of: s((r) => label(r.identity.scenario) !== 'answerable') },
        unsupportedGuessing: s((r) => label(r.identity.scenario) !== 'answerable' && status(r) === 'answered'),
        unnecessaryRefusal: s((r) => label(r.identity.scenario) === 'answerable' && status(r) !== 'answered'),
        table: rows.map((r) => ({ ...summarize(r), scenario: r.identity.scenario, style: r.identity.tags?.style, label: label(r.identity.scenario), reported: status(r), missingField: r.evidence?.final?.missingField ?? null })),
      };
    }
    default:
      return base;
  }
}

/** Unified diff between two page sets (single page), for candidate and mutation reports. */
export function pageDiff(a: DocPage[], b: DocPage[]): string {
  const name = a[0]?.name ?? b[0]?.name ?? 'docs.md';
  return createTwoFilesPatch(`a/${name}`, `b/${name}`, a[0]?.content ?? '', b[0]?.content ?? '', '', '', { context: 2 }).replace(/^Index: .*\n=+\n/, '').replace(/^=+\n/, '');
}
