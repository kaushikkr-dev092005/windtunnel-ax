/** Experiment read model shared by the API and the UI. Everything here is derived from persisted executions. */
import { apiRequests, diverge, failedRequests } from './divergence.ts';
import type { Attribution, FailureCategory, Outcome, RunLabel, RunLimits, Severity, TraceToolCall } from './types.ts';
import type { Verification } from './verification.ts';

export interface ExperimentFinding {
  category: FailureCategory;
  severity: Severity;
  attribution: Attribution;
  failedAssertion: string;
  actualAction: string;
  expectedBehavior: string;
  suggestedFix: string;
  recovered: boolean;
  confidence: number;
}

export interface ExperimentTrace {
  metricId: string;
  runId: string;
  attempt: number;
  /** `owner` = recorded by the experiment's author. `public_replay` = added later through "Run again". */
  origin: 'owner' | 'public_replay';
  status: 'PENDING' | 'RUNNING' | 'DONE';
  outcome: Outcome;
  requestCount: number;
  latencyMs: number;
  inputTokens: number;
  outputTokens: number;
  completedAt: string | null;
  finalAnswer: unknown;
  assumptions: string[];
  error: { kind: string; message: string } | null;
  assertions: { id: string; description: string; passed: boolean; level: string; expected: string; actual: string }[];
  calls: TraceToolCall[];
  findings: ExperimentFinding[];
  /** Independent verification. Absent for attempts recorded before verification existed (LEGACY_UNVERIFIED). */
  verification?: Verification;
  effectiveOutcome?: Outcome;
  falsePass?: boolean;
  /** New records this attempt committed (from the effect journal), when known. */
  effects?: number | null;
}

export interface ExperimentCell {
  variant: 'base' | 'head';
  modelKey: string;
  modelId: string;
  mode: 'LIVE' | 'SIMULATED';
  scenario: string;
  traces: ExperimentTrace[];
  unavailableReason: string | null;
}

export interface Tally {
  /** Attempts that produced a verdict (pass, partial or fail). Infrastructure problems are excluded. */
  attempted: number;
  /** Attempts where the agent completed the task. */
  completed: number;
  infra: number;
  notRun: number;
  pending: number;
  /** Attempts whose result could not be independently checked (excluded from verified comparisons). */
  unresolved: number;
  /** Legacy passes proven wrong by verification. Never counted as completed. */
  falsePasses: number;
  /** Attempts recorded before verification existed: scored on their original outcome and labelled as such. */
  legacy: number;
}

export type Verdict = 'IMPROVED' | 'REGRESSED' | 'NO_DIFFERENCE' | 'MIXED' | 'INCONCLUSIVE';

export interface ExperimentRow {
  modelKey: string;
  modelId: string;
  mode: 'LIVE' | 'SIMULATED';
  scenario: string;
  scenarioTitle: string;
  base: Tally;
  head: Tally;
  verdict: Verdict;
  /** Attempt pairs (same attempt number in both variants) with an identical request sequence. */
  pairs: number;
  matchedBasePasses: number;
  matchedHeadPasses: number;
  excludedPairs: number;
  identicalPairs: number;
  /** Pairs excluded because one side could not be independently verified. */
  unresolvedPairs: number;
  /** Pairs scored on original outcomes because they predate verification. */
  legacyPairs: number;
  /** False passes among the paired attempts (either side). */
  falsePasses: number;
  /** Pairs where both sides passed but the replacement committed more records (an added side effect). */
  newSideEffectPairs: number;
  /** Mean API requests per attempt (head minus base), or null without data. */
  extraRequests: number | null;
  /** Over matched pairs: pairs where the replacement used fewer / more API requests than the original. */
  fewerRequestPairs: number;
  moreRequestPairs: number;
  /** Failed API requests (HTTP status 400 or above) in the original minus the replacement, summed over matched pairs. */
  failedRemoved: number;
  /** The per-pair failedRemoved value when every matched pair has the same one, otherwise null. */
  failedRemovedEach: number | null;
}

export interface ExperimentMeta {
  id: string;
  workspaceId: string;
  kind: 'sentence' | 'pr';
  title: string;
  label: RunLabel;
  attempts: number;
  limits: RunLimits;
  baseVersion: { id: string; number: number };
  headVersion: { id: string; number: number };
  models: { key: string; modelId: string; mode: 'LIVE' | 'SIMULATED' }[];
  scenarios: { slug: string; title: string }[];
  target: { page: string; startLine: number; endLine: number } | null;
  originalText: string | null;
  replacementText: string | null;
  context: { before: string[]; after: string[]; firstLine: number } | null;
  diffText: string | null;
  changedLines: ChangedHunk[] | null;
  createdAt: string;
  publishedAt: string | null;
  fixtureHash: string;
  scenarioSetHash: string;
}

export interface ChangedHunk {
  page: string;
  oldStart: number;
  newStart: number;
  removed: { line: number; text: string }[];
  added: { line: number; text: string }[];
}

export interface ExperimentResponse {
  experiment: ExperimentMeta;
  cells: ExperimentCell[];
  rows: ExperimentRow[];
  overall: Verdict;
  /** Units still to execute (owner view). */
  pendingUnits: { runId: string; modelRunId: string; modelKey: string; scenario: string }[];
  replay: { budget: number; used: number; remaining: number; dailyRemaining: number; inProgress: boolean };
  /** PR checks: per scenario, whether it touches a changed line. */
  affected: Record<string, { touchesChange: boolean; lines: string[] }>;
  shareToken?: string | null;
}

export const emptyTally = (): Tally => ({ attempted: 0, completed: 0, infra: 0, notRun: 0, pending: 0, unresolved: 0, falsePasses: 0, legacy: 0 });

/** The outcome a comparison may use: the effective outcome when verified, the original one for legacy attempts, null when unresolved. */
export function scoredOutcome(t: Pick<ExperimentTrace, 'outcome' | 'verification' | 'effectiveOutcome'>): Outcome | null {
  if (!t.verification || t.verification === 'LEGACY_UNVERIFIED') return t.outcome;
  if (t.verification === 'INSUFFICIENT_EVIDENCE') return ['PASS', 'PARTIAL', 'FAIL'].includes(t.outcome) ? null : t.outcome;
  return t.effectiveOutcome ?? t.outcome;
}

export function tallyTraces(traces: ExperimentTrace[]): Tally {
  const t = emptyTally();
  for (const tr of traces) {
    if (tr.status !== 'DONE') t.pending++;
    else if (tr.outcome === 'INFRA_FAILURE') t.infra++;
    else if (tr.outcome === 'NOT_RUN') t.notRun++;
    else {
      const s = scoredOutcome(tr);
      if (tr.falsePass) t.falsePasses++;
      if (!tr.verification || tr.verification === 'LEGACY_UNVERIFIED') t.legacy++;
      if (s === null) t.unresolved++;
      else {
        t.attempted++;
        if (s === 'PASS') t.completed++;
      }
    }
  }
  return t;
}

export function rowVerdict(base: Pick<Tally, 'attempted' | 'completed'>, head: Pick<Tally, 'attempted' | 'completed'>): Verdict {
  if (base.attempted === 0 || head.attempted === 0) return 'INCONCLUSIVE';
  const b = base.completed / base.attempted;
  const h = head.completed / head.attempted;
  if (Math.abs(h - b) < 1e-9) return 'NO_DIFFERENCE';
  return h > b ? 'IMPROVED' : 'REGRESSED';
}

export function overallVerdict(rows: ExperimentRow[]): Verdict {
  const v = new Set(rows.map((r) => r.verdict));
  if (v.has('IMPROVED') && v.has('REGRESSED')) return 'MIXED';
  if (v.has('REGRESSED')) return 'REGRESSED';
  if (v.has('IMPROVED')) return 'IMPROVED';
  if (v.size > 0 && [...v].every((x) => x === 'NO_DIFFERENCE')) return 'NO_DIFFERENCE';
  return 'INCONCLUSIVE';
}

export function buildRows(cells: ExperimentCell[], titles: Record<string, string>): ExperimentRow[] {
  const keys = new Map<string, { modelKey: string; modelId: string; mode: 'LIVE' | 'SIMULATED'; scenario: string }>();
  for (const c of cells) keys.set(`${c.modelKey}|${c.scenario}`, { modelKey: c.modelKey, modelId: c.modelId, mode: c.mode, scenario: c.scenario });
  return [...keys.values()].map((k) => {
    const find = (v: 'base' | 'head') => cells.find((c) => c.variant === v && c.modelKey === k.modelKey && c.scenario === k.scenario);
    const base = find('base');
    const head = find('head');
    const bt = tallyTraces(base?.traces ?? []);
    const ht = tallyTraces(head?.traces ?? []);
    const attemptNumbers = new Set([...(base?.traces ?? []), ...(head?.traces ?? [])].map(t => t.attempt));
    let matchedBasePasses = 0;
    let matchedHeadPasses = 0;
    let pairs = 0;
    let identical = 0;
    let reqDelta = 0;
    let unresolvedPairs = 0;
    let legacyPairs = 0;
    let falsePasses = 0;
    let newSideEffectPairs = 0;
    let fewer = 0;
    let more = 0;
    const failedDeltas: number[] = [];
    for (const bTrace of base?.traces ?? []) {
      const hTrace = head?.traces.find((t) => t.attempt === bTrace.attempt);
      if (!hTrace || bTrace.status !== 'DONE' || hTrace.status !== 'DONE' || bTrace.outcome === 'INFRA_FAILURE' || hTrace.outcome === 'INFRA_FAILURE' || bTrace.outcome === 'NOT_RUN' || hTrace.outcome === 'NOT_RUN') continue;
      const bs = scoredOutcome(bTrace);
      const hs = scoredOutcome(hTrace);
      if (bTrace.falsePass) falsePasses++;
      if (hTrace.falsePass) falsePasses++;
      // Missing independently required evidence is excluded, never read as `no difference`.
      if (bs === null || hs === null) {
        unresolvedPairs++;
        continue;
      }
      if (!bTrace.verification || !hTrace.verification) legacyPairs++;
      pairs++;
      if (bs === 'PASS') matchedBasePasses++;
      if (hs === 'PASS') matchedHeadPasses++;
      if (bs === 'PASS' && hs === 'PASS' && typeof bTrace.effects === 'number' && typeof hTrace.effects === 'number' && hTrace.effects > bTrace.effects) newSideEffectPairs++;
      if (diverge(bTrace.calls, hTrace.calls).kind === 'identical') identical++;
      const d = apiRequests(hTrace.calls) - apiRequests(bTrace.calls);
      reqDelta += d;
      if (d < 0) fewer++;
      if (d > 0) more++;
      failedDeltas.push(failedRequests(bTrace.calls) - failedRequests(hTrace.calls));
    }
    return { ...k, scenarioTitle: titles[k.scenario] ?? k.scenario, base: bt, head: ht, verdict: rowVerdict({ attempted: pairs, completed: matchedBasePasses }, { attempted: pairs, completed: matchedHeadPasses }), pairs, matchedBasePasses, matchedHeadPasses, excludedPairs: attemptNumbers.size - pairs, unresolvedPairs, legacyPairs, falsePasses, newSideEffectPairs, identicalPairs: identical, extraRequests: pairs ? reqDelta / pairs : null, fewerRequestPairs: fewer, moreRequestPairs: more, failedRemoved: failedDeltas.reduce((a, b) => a + b, 0), failedRemovedEach: failedDeltas.length > 0 && failedDeltas.every((x) => x === failedDeltas[0]) ? (failedDeltas[0] as number) : null };
  });
}

export const attemptsText = (t: Tally): string => (t.attempted === 0 ? (t.pending ? 'pending' : t.infra ? 'infrastructure failure' : 'not run') : `${t.completed} of ${t.attempted} attempt${t.attempted === 1 ? '' : 's'}`);

export function observedScore(r: ExperimentRow): string {
  return `Observed ${r.matchedHeadPasses}/${r.pairs} vs ${r.matchedBasePasses}/${r.pairs} (replacement vs original)`;
}

export const thinEvidence = (r: ExperimentRow) => r.mode === 'LIVE' && r.pairs === 1;

export function experimentIntro(e: ExperimentMeta): string {
  const count = (n: number) => ['zero', 'one', 'two', 'three', 'four', 'five'][n] ?? String(n);
  const agents = (mode: 'LIVE' | 'SIMULATED', label: string) => {
    const n = e.models.filter(m => m.mode === mode).length;
    return n ? `${count(n)} ${label}${n === 1 ? '' : 's'}` : '';
  };
  const who = [agents('LIVE', 'Gateway model'), agents('SIMULATED', 'scripted agent')].filter(Boolean).join(' and ');
  const subject = e.kind === 'pr' ? `the documentation diff across ${count(e.scenarios.length)} task${e.scenarios.length === 1 ? '' : 's'}` : `the edit to ${e.target?.page ?? 'the documentation'} for “${e.scenarios[0]?.title ?? 'the selected task'}”`;
  return `${who.charAt(0).toUpperCase() + who.slice(1)} tested ${subject}, with ${count(e.attempts)} scheduled attempt${e.attempts === 1 ? '' : 's'} per version for each agent and task.`;
}

const WORDS = ['zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten', 'eleven', 'twelve'];
const word = (n: number) => WORDS[n] ?? String(n);
const plural = (n: number, one: string, many = `${one}s`) => (n === 1 ? one : many);

/**
 * Headline for an experiment whose completion rates are equal. Completion alone says "no difference", so the
 * summary looks at request counts and failed requests among the matched pairs before choosing its wording.
 * Returns null when there is nothing to say beyond "no measurable difference".
 */
export function efficiencyHeadline(rows: ExperimentRow[]): string | null {
  const pairs = rows.reduce((n, r) => n + r.pairs, 0);
  if (pairs === 0) return null;
  const fewer = rows.reduce((n, r) => n + r.fewerRequestPairs, 0);
  const more = rows.reduce((n, r) => n + r.moreRequestPairs, 0);
  const failedRemoved = rows.reduce((n, r) => n + r.failedRemoved, 0);
  if (fewer === 0 && more === 0 && failedRemoved === 0) return null;
  const basePasses = rows.reduce((n, r) => n + r.matchedBasePasses, 0);
  const headPasses = rows.reduce((n, r) => n + r.matchedHeadPasses, 0);
  const models = new Set(rows.map((r) => r.modelKey)).size;
  const who = models === 1 ? 'The agent' : models === 2 ? 'Both models' : `All ${word(models)} models`;
  const lead = basePasses === pairs && headPasses === pairs ? `${who} still passed.` : basePasses === 0 && headPasses === 0 ? `${who} still failed.` : 'Task completion was unchanged.';
  const each = new Set(rows.filter((r) => r.pairs > 0).map((r) => r.failedRemovedEach));
  const uniform = each.size === 1 ? ([...each][0] ?? null) : null;
  const all = `in ${pairs === 1 ? 'the comparison' : `all ${word(pairs)} comparisons`}`;
  if (failedRemoved > 0 && fewer === pairs && uniform !== null && uniform > 0) {
    return `${lead} The edit removed ${word(uniform)} failed ${plural(uniform, 'request')} ${all}.`;
  }
  if (failedRemoved > 0) {
    return `${lead} The edit removed ${word(failedRemoved)} failed ${plural(failedRemoved, 'request')} across ${word(pairs)} ${plural(pairs, 'comparison')}.`;
  }
  if (fewer > 0 && more === 0) return `${lead} The edit used fewer API requests in ${fewer === pairs ? all.replace(/^in /, '') : `${word(fewer)} of ${word(pairs)} comparisons`}.`;
  if (more > 0 && fewer === 0) return `${lead} The edit used more API requests in ${more === pairs ? all.replace(/^in /, '') : `${word(more)} of ${word(pairs)} comparisons`}.`;
  return `${lead} Request counts moved both ways: fewer in ${word(fewer)}, more in ${word(more)} of ${word(pairs)} comparisons.`;
}
/** The one-sentence conclusion shown first in a report. `limited` means the evidence is thin or incomplete. */
export function verdictTitle(rows: ExperimentRow[], overall: Verdict, limited: boolean): string {
  if (limited) return 'Results from matched attempts';
  switch (overall) {
    case 'NO_DIFFERENCE':
      return efficiencyHeadline(rows) ?? 'This edit made no measurable difference.';
    case 'IMPROVED':
      return 'The replacement helped.';
    case 'REGRESSED':
      return 'The change made things worse.';
    case 'MIXED':
      return 'Some tasks improved and some regressed.';
    default:
      return 'Not enough finished attempts to say.';
  }
}

export const isLimitedEvidence = (rows: ExperimentRow[]): boolean => rows.some((r) => thinEvidence(r) || r.pairs === 0 || r.excludedPairs > 0);
