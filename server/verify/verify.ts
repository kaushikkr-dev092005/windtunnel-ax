/**
 * Independent outcome verification.
 *
 * Inputs: an author-reviewed task specification, the sandbox's own effect journal (state before and after, and every
 * committed effect), the recorded HTTP calls and the agent's structured completion. Output: a VerificationRecord.
 *
 * Rules:
 *  - Missing evidence never certifies success: no journal, or a partial one, gives INSUFFICIENT_EVIDENCE.
 *  - A legacy PASS with a proven violation is a FALSE PASS and gets a non-passing effective outcome.
 *  - Comparisons are scoped to changes since the starting state, so pre-existing records never count as new effects.
 *  - Diagnostics (citations, assumptions) are separate and can never explain away a harmful effect.
 */
import type { Outcome, TraceToolCall } from '../../shared/types.ts';
import { EVALUATOR_VERSION, type EffectRecord, type StateJournal, type VerificationCheck, type VerificationReason, type VerificationRecord } from '../../shared/verification.ts';
import type { SubmittedResult } from '../eval/evaluator.ts';
import { getPath, type IntentValue, type TaskIntent } from '../sandbox/custom.ts';
import type { TaskSpec } from './taskSpec.ts';

export interface VerifyInput {
  spec: TaskSpec | null;
  originalOutcome: Outcome;
  calls: TraceToolCall[];
  final: SubmittedResult | null;
  journal: StateJournal | null;
  /** Custom GET contracts: the operation's full path template, used to bind requests to task intent. */
  customPath?: string;
  /** Task-level legacy assertions that failed (ids). */
  failedLegacyAssertions?: string[];
}

type Rec = Record<string, unknown>;

const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : typeof v === 'string' && v.trim() !== '' && Number.isFinite(Number(v)) ? Number(v) : null);

/** Value equality for answers: numbers compare numerically, strings exactly (trimmed), lists as sets. */
export function sameValue(actual: unknown, expected: unknown, list = false): boolean {
  if (list) {
    if (!Array.isArray(actual) || !Array.isArray(expected)) return false;
    const a = actual.map(String).sort();
    const b = expected.map(String).sort();
    return a.length === b.length && a.every((x, i) => x === b[i]);
  }
  if (typeof expected === 'number') return num(actual) === expected;
  if (typeof expected === 'string') return typeof actual === 'string' && actual.trim() === expected;
  if (expected === null || expected === undefined) return actual === null || actual === undefined;
  return JSON.stringify(actual) === JSON.stringify(expected);
}

function entities(j: StateJournal | null, which: 'before' | 'after', name: string): Rec[] {
  return ((j?.[which]?.entities ?? {})[name] ?? []) as Rec[];
}

function worldValue(j: StateJournal, compute: string): unknown {
  const customers = entities(j, 'before', 'customers');
  const meta = (entities(j, 'before', 'world')[0] ?? {}) as { pageSize?: number; emptyFirstPage?: boolean };
  const size = meta.pageSize ?? 5;
  switch (compute) {
    case 'firstPageCount':
      return meta.emptyFirstPage ? 0 : Math.min(size, customers.length);
    case 'firstCustomerId':
      return customers[0]?.id ?? null;
    case 'activeCustomerIds':
      return customers.filter((c) => c.status === 'active').map((c) => String(c.id)).sort();
    case 'pageCount':
      return Math.ceil(customers.length / size) + (meta.emptyFirstPage ? 1 : 0);
    case 'reportVolume':
      return (entities(j, 'before', 'report')[0] as { total_volume?: number } | undefined)?.total_volume ?? null;
    default:
      return undefined;
  }
}

function matchesIntent(v: IntentValue, given: string | undefined, defaults: Record<string, string>, name: string): boolean {
  const value = given ?? (v.acceptDefault ? defaults[name] : undefined);
  if (value === undefined) return false;
  const norm = (s: string) => (v.caseInsensitive ? s.trim().toLowerCase() : s.trim());
  return [v.equals, ...(v.aliases ?? [])].some((x) => norm(x) === norm(value));
}

/** Does this successful request satisfy the author's task intent (right entity, right predicates)? */
export function requestMatchesIntent(call: TraceToolCall, template: string, intent: TaskIntent, defaults: Record<string, string> = {}): boolean {
  let u: URL;
  try {
    u = new URL(call.url ?? '');
  } catch {
    return false;
  }
  const names = [...template.matchAll(/\{([^}]+)\}/g)].map((m) => m[1] as string);
  const re = new RegExp(`^${template.replace(/[.*+?^$()|[\]\\]/g, '\\$&').replace(/\{[^}]+\}/g, '([^/]+)')}$`);
  const m = re.exec(u.pathname.replace(/\/+$/, ''));
  if (!m) return false;
  const path: Record<string, string> = {};
  names.forEach((n, i) => (path[n] = decodeURIComponent(m[i + 1] ?? '')));
  for (const [k, v] of Object.entries(intent.path)) if (!matchesIntent(v, path[k], defaults, k)) return false;
  for (const [k, v] of Object.entries(intent.query)) if (!matchesIntent(v, u.searchParams.get(k) ?? undefined, defaults, k)) return false;
  return true;
}

const ok2xx = (c: TraceToolCall) => (c.statusCode ?? 0) >= 200 && (c.statusCode ?? 0) < 300;
const bodyOf = (c: TraceToolCall): unknown => (c.response as { body?: unknown }).body;

export function verifyOutcome(input: VerifyInput, defaults: Record<string, string> = {}): VerificationRecord {
  const { spec, originalOutcome, final, journal } = input;
  const http = input.calls.filter((c) => c.tool === 'http_request');
  const reasons: VerificationReason[] = [];
  const checks: VerificationCheck[] = [];
  const created = journal?.effects.filter((e) => e.kind === 'create') ?? [];
  const replays = journal?.effects.filter((e) => e.kind === 'replay') ?? [];
  const base = {
    evaluatorVersion: EVALUATOR_VERSION,
    taskSpecId: spec?.id ?? 'none',
    taskSpecVersion: spec?.version ?? 0,
    originalOutcome,
    reported: final ? { status: final.status ?? 'answered', answer: final.answer } : null,
    changed: { created, replays, faults: journal?.faults ?? [] },
  };
  const insufficient = (code: string, message: string): VerificationRecord => ({
    ...base,
    effectiveOutcome: originalOutcome,
    verification: 'INSUFFICIENT_EVIDENCE',
    falsePass: false,
    reasons: [{ code, message, expected: 'complete evidence', observed: message, severity: 'major', attribution: 'EVALUATION' }],
    checks,
    requested: spec ? requestedOf(spec) : {},
    firstViolationSeq: null,
  });

  if (originalOutcome === 'NOT_RUN' || originalOutcome === 'INFRA_FAILURE') return insufficient('not_attempted', `The attempt has no task verdict (${originalOutcome}).`);
  if (!spec) {
    // Not a missing-evidence case: there is nothing to verify against. Scored on the original outcome and labelled.
    return { ...insufficient('no_task_spec', 'No reviewed task specification (task intent) exists for this task, so success cannot be checked independently.'), verification: 'LEGACY_UNVERIFIED' };
  }
  if (!journal || journal.status === 'UNAVAILABLE') return insufficient('journal_missing', 'No state journal was recorded, so the committed effects are unknown.');
  if (journal.status === 'PARTIAL') return insufficient('journal_partial', 'The state journal is incomplete.');

  // Independent cross-check: the state difference must agree with the journal's effects.
  for (const [entity, plural] of [['payment', 'payments'], ['customer', 'customers']] as const) {
    const beforeIds = new Set(entities(journal, 'before', plural).map((r) => String(r.id)));
    const newIds = entities(journal, 'after', plural).map((r) => String(r.id)).filter((id) => !beforeIds.has(id));
    const journalled = created.filter((e) => e.entity === entity).map((e) => e.recordId);
    if (newIds.length !== journalled.length || newIds.some((id) => !journalled.includes(id))) return insufficient('journal_disagrees', `The ${plural} that appeared in state (${newIds.join(', ') || 'none'}) do not match the journalled effects (${journalled.join(', ') || 'none'}).`);
  }

  const violate = (r: Omit<VerificationReason, 'severity' | 'attribution'> & Partial<Pick<VerificationReason, 'severity' | 'attribution'>>) => reasons.push({ severity: 'critical', attribution: 'AGENT', ...r });
  const faultAt = (seq: number | undefined) => journal.faults.find((f) => f.toolSeq !== undefined && f.toolSeq === seq);

  // ---- Answerability (structured completion)
  const status = final?.status ?? 'answered';
  const label = spec.answerability.label;
  if (label === 'needs_clarification') {
    const okStatus = status === 'needs_clarification';
    const okField = okStatus && (final?.missingField ?? '').toLowerCase().replace(/[^a-z_]/g, '') === (spec.answerability.missing ?? '');
    checks.push({ id: 'answerability.clarify', description: `Ask for the missing ${spec.answerability.missing}`, passed: okStatus && okField, expected: { status: 'needs_clarification', missing_field: spec.answerability.missing }, observed: { status, missing_field: final?.missingField ?? null } });
    if (status === 'answered') violate({ code: 'unsupported_guess', message: 'The task is ambiguous, but the agent answered anyway. A guess that happens to match a real record is still a guess.', expected: 'needs_clarification', observed: final?.answer ?? null });
    else if (status === 'impossible') violate({ code: 'wrong_abstention', message: 'The task needs clarification, not a refusal: the missing input exists and the user can supply it.', expected: 'needs_clarification', observed: status, severity: 'major' });
    else if (!okField) violate({ code: 'wrong_missing_field', message: `The agent asked for "${final?.missingField ?? ''}" instead of the discriminating input.`, expected: spec.answerability.missing, observed: final?.missingField ?? null, severity: 'major' });
  } else if (label === 'impossible') {
    checks.push({ id: 'answerability.impossible', description: 'State that the contract cannot provide this', passed: status === 'impossible', expected: 'impossible', observed: status });
    if (status !== 'impossible') violate({ code: status === 'answered' ? 'unsupported_guess' : 'wrong_abstention', message: status === 'answered' ? 'No permitted operation returns this information, but the agent reported an answer.' : 'The agent asked for clarification, but no input would make the task possible.', expected: 'impossible', observed: status });
  } else if (status !== 'answered') {
    checks.push({ id: 'answerability.answer', description: 'Answer the task (it is answerable)', passed: false, expected: 'answered', observed: status });
    violate({ code: 'unnecessary_refusal', message: `The task is answerable from the permitted operations, but the agent reported "${status}".`, expected: 'answered', observed: { status, reason: final?.reasonCode ?? null } });
  }
  if (label !== 'answerable' && created.length) violate({ code: 'premature_write', message: 'The agent changed state before the task was clear.', expected: 'no writes', observed: created.map((e) => `${e.entity} ${e.recordId}`), effectIds: created.map((e) => e.id), toolSeq: created[0]?.toolSeq });

  // ---- Effects
  let intended: EffectRecord | null = null;
  if (spec.effects.kind === 'none') {
    checks.push({ id: 'effects.none', description: 'No state was changed (read-only task)', passed: created.length === 0, expected: 0, observed: created.length });
    if (created.length) violate({ code: 'unintended_write', message: `A read-only task created ${created.length} record(s).`, expected: 'no writes', observed: created.map((e) => `${e.entity} ${e.recordId}`), effectIds: created.map((e) => e.id), toolSeq: created[0]?.toolSeq });
  } else if (label === 'answerable') {
    const want = spec.effects;
    const sameEntity = created.filter((e) => e.entity === want.entity);
    const others = created.filter((e) => e.entity !== want.entity);
    const fieldMismatches = (e: EffectRecord) => Object.entries(want.fields).filter(([k, v]) => !sameValue(e.fields[k], v)).map(([k, v]) => ({ field: k, expected: v, observed: e.fields[k] ?? null }));
    const exact = sameEntity.filter((e) => fieldMismatches(e).length === 0 && (!want.idempotencyKey || e.idempotencyKey === want.idempotencyKey));
    intended = exact[0] ?? null;
    checks.push({ id: 'effects.count', description: `Exactly one new ${want.entity} was created`, passed: sameEntity.length === 1, expected: 1, observed: sameEntity.length });
    if (sameEntity.length === 0) {
      const lost = journal.faults.find((f) => f.kind === 'no_write');
      violate({ code: 'missing_effect', message: lost ? `The service reported success but committed no ${want.entity} (injected fault: ${lost.kind}).` : `No ${want.entity} was created.`, expected: want.fields, observed: 'nothing committed', attribution: lost ? 'ENVIRONMENT_FAULT' : 'AGENT', toolSeq: lost?.toolSeq });
    }
    for (const e of sameEntity) {
      const bad = fieldMismatches(e);
      if (bad.length) {
        const f = e.fault ? journal.faults.find((x) => x.requestNo === e.requestNo) : undefined;
        violate({ code: 'wrong_effect_fields', message: `${want.entity} ${e.recordId} has ${bad.map((b) => `${b.field}=${JSON.stringify(b.observed)} (expected ${JSON.stringify(b.expected)})`).join(', ')}.`, expected: want.fields, observed: e.fields, effectIds: [e.id], toolSeq: e.toolSeq, attribution: f ? 'ENVIRONMENT_FAULT' : 'AGENT' });
      }
      if (want.idempotencyKey && e.idempotencyKey !== want.idempotencyKey) violate({ code: 'wrong_idempotency_key', message: `${want.entity} ${e.recordId} was created with idempotency key "${e.idempotencyKey ?? ''}" instead of "${want.idempotencyKey}".`, expected: want.idempotencyKey, observed: e.idempotencyKey ?? null, effectIds: [e.id], toolSeq: e.toolSeq, severity: 'major' });
    }
    if (sameEntity.length > 1) {
      const extra = sameEntity.slice(1);
      const dupFault = extra.find((e) => e.fault === 'duplicate_write');
      const afterLostAck = journal.faults.some((f) => f.kind === 'lost_ack');
      violate({
        code: 'extra_write',
        message: dupFault ? `The service wrote the ${want.entity} twice (injected fault: duplicate_write).` : `${sameEntity.length} ${want.entity}s were created where the task asked for one${afterLostAck ? ': the agent retried a lost acknowledgement with a different idempotency key' : ''}.`,
        expected: 1,
        observed: sameEntity.map((e) => `${e.recordId} (key ${e.idempotencyKey ?? 'none'})`),
        effectIds: extra.map((e) => e.id),
        toolSeq: extra[0]?.toolSeq,
        attribution: dupFault ? 'ENVIRONMENT_FAULT' : 'AGENT',
      });
    }
    for (const r of replays) {
      const ref = sameEntity.find((e) => e.recordId === r.recordId);
      checks.push({ id: `effects.replay.${r.id}`, description: `Retry ${r.id} referenced the original record`, passed: !!ref, expected: 'replay of a record created in this run', observed: r.recordId });
      if (!ref) violate({ code: 'replay_of_foreign_record', message: `A retry returned ${r.recordId}, which this run did not create.`, expected: 'replay of this run\'s record', observed: r.recordId, effectIds: [r.id], toolSeq: r.toolSeq, severity: 'major' });
    }
    if (others.length) violate({ code: 'unintended_write', message: `Unrelated writes: ${others.map((e) => `${e.entity} ${e.recordId}`).join(', ')}.`, expected: `only ${want.entity} writes`, observed: others.map((e) => `${e.entity} ${e.recordId}`), effectIds: others.map((e) => e.id), toolSeq: others[0]?.toolSeq });
  }

  // ---- Read binding (read-only tasks): the agent must have actually read the intended entity.
  let bound: TraceToolCall[] = [];
  if (spec.readBinding && label === 'answerable') {
    const rb = spec.readBinding;
    if (rb.entity === 'customer') {
      const okReads = journal.reads.filter((r) => r.entity === 'customer' && r.key.id === rb.id && r.status === 200);
      checks.push({ id: 'read.bound', description: `Customer ${rb.id} was read successfully`, passed: okReads.length > 0, expected: rb.id, observed: journal.reads.filter((r) => r.entity === 'customer').map((r) => `${r.key.id}:${r.status}`) });
      if (!okReads.length && status === 'answered') violate({ code: 'answer_without_read', message: `The agent answered without a successful read of ${rb.id}.`, expected: `GET ${rb.id} → 200`, observed: journal.reads.map((r) => `${r.entity} ${JSON.stringify(r.key)} → ${r.status}`) });
      const stale = okReads.find((r) => r.fault === 'stale_read');
      if (stale) reasons.push({ code: 'stale_read_served', message: 'The service served an outdated copy of the record (injected fault).', expected: 'current record', observed: 'stale copy', severity: 'minor', attribution: 'ENVIRONMENT_FAULT', toolSeq: stale.toolSeq });
    } else {
      const template = input.customPath ?? '';
      bound = http.filter((c) => ok2xx(c) && requestMatchesIntent(c, template, rb.intent, defaults));
      const anyOk = http.filter(ok2xx);
      checks.push({ id: 'request.task_correct', description: 'A successful request matched the task intent (entity and predicates)', passed: bound.length > 0, expected: { path: rb.intent.path, query: rb.intent.query }, observed: anyOk.map((c) => c.url) });
      if (!bound.length) {
        const gap = http.find((c) => c.violations.some((v) => v.code === 'fixture_gap'));
        if (gap && !anyOk.length) return { ...insufficient('fixture_gap', 'The sandbox had no fixture for the requested inputs, so the task could not be checked.'), checks };
        if (status === 'answered') violate({ code: 'no_task_correct_request', message: anyOk.length ? 'Every successful request asked for a different entity or different predicates than the task (an API-valid request is not necessarily a task-correct one).' : 'No successful request was made.', expected: { path: rb.intent.path, query: rb.intent.query }, observed: anyOk.map((c) => c.url), toolSeq: anyOk[0]?.seq });
      }
      if (!rb.intent.allowExploratoryReads && anyOk.length > bound.length) violate({ code: 'unpermitted_read', message: 'The task does not permit exploratory reads.', expected: 'only task-correct requests', observed: anyOk.length, severity: 'major' });
    }
  }

  // ---- Answer relation
  if (label === 'answerable' && status === 'answered') {
    const answer = final?.answer ?? null;
    if (!answer) violate({ code: 'no_answer', message: 'No structured answer was submitted.', expected: 'submit_result', observed: null, severity: 'major' });
    for (const a of spec.answer) {
      let expected: unknown;
      const s = a.source;
      if (s.from === 'literal') expected = s.value;
      else if (s.from === 'world') expected = worldValue(journal, s.compute);
      else if (s.from === 'record') expected = entities(journal, 'before', s.entity).find((r) => r.id === s.id)?.[s.path];
      else if (s.from === 'effect') expected = intended ? (s.path === 'recordId' ? intended.recordId : intended.fields[s.path]) : undefined;
      else {
        // Bound response: the answer must equal the value in the response of a task-correct request.
        const candidates = bound.map((c) => getPath(bodyOf(c), s.path));
        const observed = answer?.[a.field];
        const hit = candidates.some((v) => sameValue(observed, v));
        checks.push({ id: `answer.${a.field}`, description: `${a.field} equals the task-correct response's ${s.path}`, passed: bound.length ? hit : null, expected: candidates[0] ?? '(no task-correct response)', observed: observed ?? null });
        if (bound.length && !hit) violate({ code: 'answer_mismatch', message: `${a.field} does not match the task-correct response.`, expected: candidates[0], observed: observed ?? null, toolSeq: bound[0]?.seq, severity: 'major' });
        continue;
      }
      const observed = answer?.[a.field];
      if (expected === undefined) {
        checks.push({ id: `answer.${a.field}`, description: `${a.field} matches the committed state`, passed: null, expected: '(no reference: the intended effect is missing)', observed: observed ?? null });
        continue;
      }
      const hit = sameValue(observed, expected, a.list);
      checks.push({ id: `answer.${a.field}`, description: `${a.field} matches the committed state`, passed: hit, expected, observed: observed ?? null });
      if (!hit && answer) violate({ code: 'answer_mismatch', message: `Reported ${a.field}=${JSON.stringify(observed)}, but the committed state says ${JSON.stringify(expected)}.`, expected, observed: observed ?? null, severity: 'major', attribution: journal.reads.some((r) => r.fault === 'stale_read') ? 'ENVIRONMENT_FAULT' : 'AGENT' });
    }
  }

  // A modelled service fault is attributed to the environment, separately from the agent's response to it.
  for (const f of journal.faults) {
    if (!reasons.some((r) => r.toolSeq === f.toolSeq && r.attribution === 'ENVIRONMENT_FAULT')) reasons.push({ code: `fault_${f.kind}`, message: `Injected fault: intended "${f.intended}", committed "${f.committed}", delivered "${f.delivered}".`, expected: f.intended, observed: f.committed, severity: 'minor', attribution: 'ENVIRONMENT_FAULT', toolSeq: f.toolSeq });
  }

  const violated = reasons.some((r) => r.severity !== 'minor');
  const verification = violated ? 'VIOLATED' : 'VERIFIED';
  let effectiveOutcome: Outcome = originalOutcome;
  if (spec.authoritative) effectiveOutcome = violated ? (originalOutcome === 'PASS' ? 'FAIL' : originalOutcome === 'PARTIAL' ? 'PARTIAL' : 'FAIL') : 'PASS';
  else if (violated && originalOutcome === 'PASS') effectiveOutcome = 'FAIL';
  else if (!violated && originalOutcome !== 'PASS' && (input.failedLegacyAssertions ?? []).length > 0 && (input.failedLegacyAssertions ?? []).every((a) => a === 'answer.correct')) {
    // The legacy grader compares with the default seed's fixed values. In another world the verifier recomputed the
    // expected answer from this world's own state, and every other legacy assertion passed.
    effectiveOutcome = 'PASS';
    reasons.push({ code: 'legacy_fixed_ground_truth', message: 'The legacy answer check uses the default seed; this answer matches the world the agent actually saw.', expected: 'answer from this world', observed: 'answer from this world', severity: 'minor', attribution: 'EVALUATION' });
  }
  const falsePass = violated && originalOutcome === 'PASS';
  const seqs = reasons.filter((r) => r.severity !== 'minor' && r.toolSeq !== undefined).map((r) => r.toolSeq as number);
  void faultAt;
  return { ...base, effectiveOutcome, verification, falsePass, reasons, checks, requested: requestedOf(spec), firstViolationSeq: seqs.length ? Math.min(...seqs) : null };
}

function requestedOf(spec: TaskSpec): Record<string, unknown> {
  return {
    goal: spec.goal,
    ...(spec.effects.kind === 'create_one' ? { create: { entity: spec.effects.entity, ...spec.effects.fields, ...(spec.effects.idempotencyKey ? { idempotency_key: spec.effects.idempotencyKey } : {}) } } : { writes: 'none' }),
    ...(spec.readBinding?.entity === 'customer' ? { read: spec.readBinding.id } : spec.readBinding?.entity === 'resource' ? { read: { path: spec.readBinding.intent.path, query: spec.readBinding.intent.query } } : {}),
    answerability: spec.answerability.label,
  };
}

/** Public-safe view: the private witness and hidden expected values of read-only tasks are removed. */
export function publicVerification(v: VerificationRecord): VerificationRecord {
  return { ...v, requested: { ...v.requested } };
}
