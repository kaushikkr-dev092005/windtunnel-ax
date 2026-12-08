/** Experiment read model shared by the API and the UI. Everything here is derived from persisted executions. */
import { apiRequests, diverge } from './divergence.ts';
import type { Attribution, FailureCategory, Outcome, RunLabel, RunLimits, Severity, TraceToolCall } from './types.ts';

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
  identicalPairs: number;
  /** Mean API requests per attempt (head minus base), or null without data. */
  extraRequests: number | null;
}

export interface ExperimentMeta {
  id: string;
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

export const emptyTally = (): Tally => ({ attempted: 0, completed: 0, infra: 0, notRun: 0, pending: 0 });

export function tallyTraces(traces: ExperimentTrace[]): Tally {
  const t = emptyTally();
  for (const tr of traces) {
    if (tr.status !== 'DONE') t.pending++;
    else if (tr.outcome === 'INFRA_FAILURE') t.infra++;
    else if (tr.outcome === 'NOT_RUN') t.notRun++;
    else {
      t.attempted++;
      if (tr.outcome === 'PASS') t.completed++;
    }
  }
  return t;
}

export function rowVerdict(base: Tally, head: Tally): Verdict {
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
    let pairs = 0;
    let identical = 0;
    let reqDelta = 0;
    for (const bTrace of base?.traces ?? []) {
      const hTrace = head?.traces.find((t) => t.attempt === bTrace.attempt);
      if (!hTrace || bTrace.status !== 'DONE' || hTrace.status !== 'DONE' || bTrace.outcome === 'INFRA_FAILURE' || hTrace.outcome === 'INFRA_FAILURE' || bTrace.outcome === 'NOT_RUN' || hTrace.outcome === 'NOT_RUN') continue;
      pairs++;
      if (diverge(bTrace.calls, hTrace.calls).kind === 'identical') identical++;
      reqDelta += apiRequests(hTrace.calls) - apiRequests(bTrace.calls);
    }
    return { ...k, scenarioTitle: titles[k.scenario] ?? k.scenario, base: bt, head: ht, verdict: rowVerdict(bt, ht), pairs, identicalPairs: identical, extraRequests: pairs ? reqDelta / pairs : null };
  });
}

export const attemptsText = (t: Tally): string => (t.attempted === 0 ? (t.pending ? 'pending' : t.infra ? 'infrastructure failure' : 'not run') : `${t.completed} of ${t.attempted} attempt${t.attempted === 1 ? '' : 's'}`);
