/** Persistence helpers for effect journals and verification records (bounded, redacted, keyed by evaluator version). */
import type { Outcome, TraceToolCall } from '../../shared/types.ts';
import { EVALUATOR_VERSION, type StateJournal, type Verification, type VerificationRecord } from '../../shared/verification.ts';
import type { Queryable } from '../db/client.ts';
import type { ScenarioDef } from '../sandbox/scenarios.ts';
import { redactValue } from '../security/redact.ts';
import { specFor } from './taskSpec.ts';
import { verifyOutcome } from './verify.ts';

const MAX_ROWS = 200;

/** Bounded, redacted copy for storage. Truncation downgrades the journal to PARTIAL so it can never certify success. */
export function boundJournal(j: StateJournal): StateJournal {
  let truncated = false;
  const cap = <T>(xs: T[]): T[] => {
    if (xs.length > MAX_ROWS) truncated = true;
    return xs.slice(0, MAX_ROWS);
  };
  const snap = (s: StateJournal['before']) => (s ? { hash: s.hash, entities: Object.fromEntries(Object.entries(s.entities).map(([k, v]) => [k, cap(v)])) } : null);
  const out: StateJournal = redactValue({ ...j, before: snap(j.before), after: snap(j.after), effects: cap(j.effects), reads: cap(j.reads), faults: cap(j.faults) });
  return truncated ? { ...out, status: 'PARTIAL', note: `${out.note ? `${out.note}; ` : ''}truncated to ${MAX_ROWS} rows per list` } : out;
}

export interface MetricVerification {
  verification: Verification;
  effectiveOutcome: Outcome;
  falsePass: boolean;
  record: VerificationRecord | null;
}

/** Verification for metrics, by metric id. Metrics recorded before verification existed are LEGACY_UNVERIFIED. */
export async function verificationsFor(q: Queryable, metricIds: string[]): Promise<Map<string, MetricVerification>> {
  const out = new Map<string, MetricVerification>();
  if (!metricIds.length) return out;
  const rows = await q.query<{ metric_id: string; verification: Verification; effective_outcome: Outcome; false_pass: boolean; record: VerificationRecord; origin: string }>(
    `SELECT metric_id, verification, effective_outcome, false_pass, record, origin FROM verification_records WHERE metric_id = ANY($1::uuid[]) AND evaluator_version=$2 ORDER BY origin`,
    [metricIds, EVALUATOR_VERSION],
  );
  for (const r of rows) if (!out.has(r.metric_id) || r.origin === 'execution') out.set(r.metric_id, { verification: r.verification, effectiveOutcome: r.effective_outcome, falsePass: r.false_pass, record: r.record });
  return out;
}

export async function journalFor(q: Queryable, metricId: string): Promise<StateJournal | null> {
  const [r] = await q.query<{ journal: StateJournal }>('SELECT journal FROM effect_journals WHERE metric_id=$1', [metricId]);
  return r?.journal ?? null;
}

/**
 * Re-verification from stored evidence only (never re-runs the agent, never calls a model). An old trace without a
 * journal cannot prove what the database contained, so it stays INSUFFICIENT_EVIDENCE.
 */
export async function reverifyMetric(q: Queryable, metricId: string): Promise<VerificationRecord> {
  const [m] = await q.query<{ outcome: Outcome; final_answer: Record<string, unknown> | null; definition: ScenarioDef }>(
    'SELECT m.outcome, m.final_answer, s.definition FROM evaluation_metrics m JOIN test_scenarios s ON s.id=m.scenario_id WHERE m.id=$1',
    [metricId],
  );
  if (!m) throw new Error('metric not found');
  const calls = await q.query<{ seq: number; turn: number; tool_name: string; method: string | null; url: string | null; normalized_path: string | null; status_code: number | null; request: Record<string, unknown>; response: Record<string, unknown>; violations: TraceToolCall['violations'] }>(
    'SELECT seq, turn, tool_name, method, url, normalized_path, status_code, request, response, violations FROM tool_calls WHERE metric_id=$1 ORDER BY seq',
    [metricId],
  );
  const trace: TraceToolCall[] = calls.map((c) => ({ id: `${metricId}:${c.seq}`, seq: c.seq, turn: c.turn, tool: c.tool_name, method: c.method ?? undefined, url: c.url ?? undefined, normalizedPath: c.normalized_path ?? undefined, statusCode: c.status_code ?? undefined, request: c.request, response: c.response, violations: c.violations, evidencePassageIds: [], durationMs: 0 }));
  const journal = await journalFor(q, metricId);
  const v = verifyOutcome({ spec: specFor(m.definition), originalOutcome: m.outcome, calls: trace, final: m.final_answer ? { answer: m.final_answer, summary: '', assumptions: [], evidence: [] } : null, journal, customPath: m.definition.custom?.fullPath }, m.definition.custom?.fixtures?.defaults ?? {});
  await q.query(
    `INSERT INTO verification_records (metric_id, evaluator_version, task_spec_id, task_spec_version, original_outcome, effective_outcome, verification, false_pass, origin, record)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'reverification',$9)
     ON CONFLICT (metric_id, evaluator_version, origin) DO UPDATE SET record=EXCLUDED.record, verification=EXCLUDED.verification, effective_outcome=EXCLUDED.effective_outcome, false_pass=EXCLUDED.false_pass`,
    [metricId, v.evaluatorVersion, v.taskSpecId, v.taskSpecVersion, v.originalOutcome, v.effectiveOutcome, v.verification, v.falsePass, JSON.stringify(v)],
  );
  return v;
}
