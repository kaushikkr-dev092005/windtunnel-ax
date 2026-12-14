/**
 * Study persistence and execution: plan → create (idempotent) → execute or resume cells (atomic claims) → advance
 * phased studies → report. Cells run in the in-process sandbox only; a pending cell can always be re-run safely
 * because nothing outside the process is touched and only the final evidence is stored.
 */
import type { DocPage, Passage } from '../../shared/types.ts';
import type { Db, Queryable } from '../db/client.ts';
import { parseDocumentation } from '../ingest/parse.ts';
import { logger } from '../log.ts';
import { audit, getVersion, saveEditedVersion, type Actor } from '../services/docs.ts';
import { hashObject, HttpError, sha256, truncate } from '../util.ts';
import { boundJournal } from '../verify/persist.ts';
import { digestPages, executeCell, identityHash, type CellEvidence, type CellIdentity } from './cell.ts';
import { MAX_CELLS, planStudy, reportFor, STUDY_KINDS, type CellDef, type CellRow, type PlannedStudy, type StudyKind, type VariantDef } from './kinds.ts';
import { applyMutation } from './mutations.ts';
import { advanceCompile, advanceTournament, initCompile, initTournament, type Phased } from './optimize.ts';

export interface StudyRow {
  id: string;
  workspace_id: string;
  kind: StudyKind;
  title: string;
  label: 'SIMULATED' | 'CONTROLLED';
  status: 'PLANNED' | 'RUNNING' | 'COMPLETED' | 'PARTIAL' | 'CANCELLED' | 'FAILED';
  plan: { factors: string[]; params: Record<string, unknown>; notes: string[]; estimate: Estimate };
  plan_hash: string;
  result: { state?: Record<string, unknown>; stateVersion?: number; outcome?: Record<string, unknown> } | null;
  cancel_requested: boolean;
  created_at: string;
  completed_at: string | null;
}

export interface Estimate {
  cells: number;
  upperBoundCells: number;
  providerCalls: 0;
  maxRequests: number;
  storageBytesUpperBound: number;
  priceUsd: 0;
  mode: 'SIMULATED scripted policies and CONTROLLED cases in the in-process sandbox';
  excluded: string[];
}

const isPhased = (k: StudyKind) => k === 'compile' || k === 'tournament';

/** Which identity fields each declared factor is allowed to change. Anything else must be identical across cells. */
const FACTOR_FIELDS: Record<string, (keyof CellIdentity)[]> = {
  'controlled case': ['policy', 'policyVersion', 'scenario', 'taskSpec', 'world'],
  'controlled request': ['policy', 'policyVersion'],
  world: ['world'],
  policy: ['policy'],
  'retry policy': ['policy'],
  'answer style': ['policy'],
  // Different tasks may need different APIs, worlds and documentation.
  scenario: ['scenario', 'taskSpec', 'world', 'variant', 'docDigest'],
  fault: ['faults'],
  'endpoint text': ['variant', 'docDigest'],
  'auth instructions': ['variant', 'docDigest'],
  'documentation version': ['variant', 'docDigest'],
  mutation: ['variant', 'docDigest'],
  'kept passage groups': ['variant', 'docDigest'],
  candidate: ['variant', 'docDigest'],
  'error content': ['errorPolicy'],
  'API version': ['apiVersion'],
  'compatibility alias': ['alias'],
  'context policy': ['context'],
  'documentation control': ['variant', 'docDigest'],
  budget: ['context'],
};

/** Returns the identity dimensions that differ between cells without being a declared factor. */
export function comparabilityIssues(identities: CellIdentity[], factors: string[]): string[] {
  const allowed = new Set<string>(['tags', '_cache', ...factors.flatMap((f) => FACTOR_FIELDS[f] ?? [])]);
  if (identities.length < 2) return [];
  const fields = Object.keys(identities[0] as object) as (keyof CellIdentity)[];
  return fields.filter((f) => !allowed.has(f) && new Set(identities.map((i) => JSON.stringify(i[f] ?? null))).size > 1).map((f) => `${f} differs between cells but is not a declared factor`);
}

export function assertComparable(identities: CellIdentity[], factors: string[]): void {
  const issues = comparabilityIssues(identities, factors);
  if (issues.length) throw new HttpError(409, 'NOT_COMPARABLE', `These cells cannot be compared: ${issues.join('; ')}.`, issues);
}

function estimateFor(cells: CellDef[], upper: number, excluded: string[] = []): Estimate {
  const maxReq = cells.reduce((n, c) => n + c.identity.limits.maxRequests, 0);
  return { cells: cells.length, upperBoundCells: upper, providerCalls: 0, maxRequests: maxReq, storageBytesUpperBound: upper * 60_000, priceUsd: 0, mode: 'SIMULATED scripted policies and CONTROLLED cases in the in-process sandbox', excluded };
}

export interface PlanResult {
  planned: PlannedStudy;
  phased: Phased | null;
  estimate: Estimate;
}

export async function planFor(q: Queryable, kind: StudyKind, params: Record<string, unknown>): Promise<PlanResult> {
  if (!STUDY_KINDS.includes(kind)) throw new HttpError(400, 'UNKNOWN_STUDY_KIND', `Unknown study kind. Use one of: ${STUDY_KINDS.join(', ')}.`);
  const factorsFix: Partial<Record<StudyKind, string[]>> = { mutation: ['mutation', 'scenario', 'policy'], counterfactual: ['world', 'policy', 'controlled request', 'scenario'], fault: ['fault', 'retry policy', 'scenario'], compile: ['kept passage groups', 'scenario', 'policy'], tournament: ['candidate', 'scenario', 'policy'], answerability: ['scenario', 'answer style'] };
  if (kind === 'compile') {
    const { plan, phased } = initCompile(params);
    plan.factors = factorsFix.compile as string[];
    const f = phased.state.frozen as { dev: string[]; holdout: string[]; policies: string[]; maxCandidates: number };
    return { planned: plan, phased, estimate: estimateFor(plan.cells, plan.cells.length + (f.maxCandidates * f.dev.length + f.holdout.length) * f.policies.length) };
  }
  if (kind === 'tournament') {
    let base: string | undefined;
    if (typeof params.baseVersionId === 'string') base = (await getVersion(q, params.baseVersionId)).pages[0]?.content;
    const { plan, phased } = initTournament(params, base);
    plan.factors = factorsFix.tournament as string[];
    const f = phased.state.frozen as { holdout: string[]; policies: string[] };
    return { planned: plan, phased, estimate: estimateFor(plan.cells, plan.cells.length + 2 * f.holdout.length * f.policies.length, (plan.params.excludedCandidates as { key: string; reason: string }[]).map((e) => `${e.key}: ${e.reason}`)) };
  }
  const plan = planStudy(kind, params);
  if (factorsFix[kind]) plan.factors = factorsFix[kind] as string[];
  return { planned: plan, phased: null, estimate: estimateFor(plan.cells, plan.cells.length) };
}

export async function createStudy(db: Db, input: { workspaceId: string; kind: StudyKind; params?: Record<string, unknown>; title?: string; idempotencyKey?: string }, actor: Actor): Promise<{ id: string; reused: boolean }> {
  const ws = await db.query<{ id: string; trial_token: string | null }>('SELECT id, trial_token FROM workspaces WHERE id=$1', [input.workspaceId]);
  if (!ws[0]) throw new HttpError(404, 'WORKSPACE_NOT_FOUND', 'Workspace not found.');
  if (ws[0].trial_token) throw new HttpError(403, 'FORBIDDEN', 'Studies cannot be created in a visitor trial.');
  if (input.idempotencyKey) {
    const [prior] = await db.query<{ id: string }>('SELECT id FROM studies WHERE workspace_id=$1 AND idempotency_key=$2', [input.workspaceId, input.idempotencyKey]);
    if (prior) return { id: prior.id, reused: true };
  }
  const { planned, phased, estimate } = await planFor(db, input.kind, input.params ?? {});
  if (estimate.upperBoundCells > MAX_CELLS) throw new HttpError(413, 'PLAN_TOO_LARGE', `This plan could need up to ${estimate.upperBoundCells} cells, above the limit of ${MAX_CELLS}. Reduce the dimensions.`, estimate);
  const plan = { factors: planned.factors, params: planned.params, notes: planned.notes, estimate };
  return db.tx(async (q) => {
    const [row] = await q.query<{ id: string }>(
      `INSERT INTO studies (workspace_id, kind, title, label, status, plan, plan_hash, result, idempotency_key, created_by) VALUES ($1,$2,$3,$4,'PLANNED',$5,$6,$7,$8,$9) RETURNING id`,
      [input.workspaceId, input.kind, (input.title?.trim() || planned.title).slice(0, 200), planned.label, JSON.stringify(plan), hashObject({ kind: input.kind, plan, cells: planned.cells.map((c) => identityHash(c.identity)) }), phased ? JSON.stringify({ state: phased.state, stateVersion: 1 }) : null, input.idempotencyKey ?? null, actor.name],
    );
    const id = (row as { id: string }).id;
    await insertVariants(q, id, planned.variants);
    await insertCells(q, id, planned.cells, 0);
    await audit(q, { workspaceId: input.workspaceId, actor, action: 'study.created', entityType: 'study', entityId: id, detail: { kind: input.kind, cells: planned.cells.length } });
    return { id, reused: false };
  });
}

async function insertVariants(q: Queryable, studyId: string, variants: VariantDef[]): Promise<void> {
  for (const v of variants) {
    await q.query('INSERT INTO study_variants (study_id, key, label, pages, digest, diff, meta) VALUES ($1,$2,$3,$4,$5,$6,$7) ON CONFLICT (study_id, key) DO NOTHING', [studyId, v.key, v.label, JSON.stringify(v.pages), digestPages(v.pages), v.diff ?? null, JSON.stringify(v.meta ?? {})]);
  }
}

/** Cache key: everything that determines behaviour (the variant key and display tags excluded, the content digest included). */
const cacheKey = (id: CellIdentity) => hashObject({ ...id, variant: undefined, tags: undefined });

async function insertCells(q: Queryable, studyId: string, cells: (CellDef & { skip?: string })[], startAt: number): Promise<void> {
  let pos = startAt;
  for (const c of cells) {
    const ck = cacheKey(c.identity);
    const [cached] = c.skip ? [] : await q.query<{ evidence: CellEvidence; outcome: string; effective_outcome: string; verification: string; false_pass: boolean; request_count: number; failed_requests: number; key: string }>(
      "SELECT evidence, outcome, effective_outcome, verification, false_pass, request_count, failed_requests, key FROM study_cells WHERE study_id=$1 AND status='DONE' AND evidence IS NOT NULL AND identity->>'_cache'=$2 LIMIT 1",
      [studyId, ck],
    );
    const ident = { ...c.identity, _cache: ck };
    if (c.skip) {
      await q.query(`INSERT INTO study_cells (study_id, key, position, identity, identity_hash, status, outcome, error, completed_at) VALUES ($1,$2,$3,$4,$5,'DONE','NOT_RUN',$6, now()) ON CONFLICT (study_id, key) DO NOTHING`, [studyId, c.key, pos++, JSON.stringify(ident), identityHash(c.identity), JSON.stringify({ kind: 'EXCLUDED', message: c.skip })]);
    } else if (cached) {
      // Exact same behaviour-relevant identity already evaluated in this study: reuse the evidence, say so.
      await q.query(
        `INSERT INTO study_cells (study_id, key, position, identity, identity_hash, status, outcome, effective_outcome, verification, false_pass, request_count, failed_requests, evidence, error, completed_at)
         VALUES ($1,$2,$3,$4,$5,'DONE',$6,$7,$8,$9,$10,$11,$12,$13, now()) ON CONFLICT (study_id, key) DO NOTHING`,
        [studyId, c.key, pos++, JSON.stringify(ident), identityHash(c.identity), cached.outcome, cached.effective_outcome, cached.verification, cached.false_pass, cached.request_count, cached.failed_requests, JSON.stringify(cached.evidence), JSON.stringify({ kind: 'CACHED', message: `Identical evaluation reused from cell ${cached.key}.` })],
      );
    } else {
      await q.query(`INSERT INTO study_cells (study_id, key, position, identity, identity_hash, status) VALUES ($1,$2,$3,$4,$5,'PENDING') ON CONFLICT (study_id, key) DO NOTHING`, [studyId, c.key, pos++, JSON.stringify(ident), identityHash(c.identity)]);
    }
  }
}

export async function getStudyRow(q: Queryable, id: string): Promise<StudyRow> {
  const [r] = await q.query<StudyRow>('SELECT * FROM studies WHERE id=$1', [id]);
  if (!r) throw new HttpError(404, 'STUDY_NOT_FOUND', 'Study not found.');
  return r;
}

function boundEvidence(e: CellEvidence): CellEvidence {
  const calls = e.calls.map((c) => {
    const s = JSON.stringify(c.response);
    return s.length > 6000 ? { ...c, response: { status: (c.response as { status?: number }).status, truncated: true, preview: truncate(s, 2000) } } : c;
  });
  return { ...e, calls: calls.slice(0, 40), journal: e.journal ? boundJournal(e.journal) : null };
}

/** Executes up to `max` pending cells (or one named cell). Returns progress; safe to call concurrently and repeatedly. */
export async function executeStudy(db: Db, id: string, opts: { max?: number; cellKey?: string } = {}): Promise<{ executed: number; pending: number; status: StudyRow['status'] }> {
  let study = await getStudyRow(db, id);
  if (study.status === 'CANCELLED') throw new HttpError(409, 'STUDY_CANCELLED', 'This study was cancelled.');
  if (study.status === 'COMPLETED' || study.status === 'PARTIAL' || study.status === 'FAILED') return { executed: 0, pending: 0, status: study.status };
  await db.query("UPDATE studies SET status='RUNNING' WHERE id=$1 AND status='PLANNED'", [id]);
  // Cells whose executor disappeared are reset: execution is in-process and idempotent, so re-running is safe.
  await db.query("UPDATE study_cells SET status='PENDING', started_at=NULL WHERE study_id=$1 AND status='RUNNING' AND started_at < now() - interval '2 minutes'", [id]);
  const max = Math.max(1, Math.min(50, opts.max ?? 25));
  let executed = 0;
  for (let guard = 0; guard < 200 && executed < max; guard++) {
    if ((await getStudyRow(db, id)).cancel_requested) break;
    const claimed = await db.query<{ id: string; key: string; identity: CellIdentity }>(
      `UPDATE study_cells SET status='RUNNING', started_at=now() WHERE id = (SELECT id FROM study_cells WHERE study_id=$1 AND status='PENDING' ${opts.cellKey ? 'AND key=$2' : ''} ORDER BY position LIMIT 1) AND status='PENDING' RETURNING id, key, identity`,
      opts.cellKey ? [id, opts.cellKey] : [id],
    );
    const c = claimed[0];
    if (!c) {
      if (opts.cellKey) break;
      const advanced = await advance(db, id);
      if (!advanced) break;
      continue;
    }
    try {
      const [v] = await db.query<{ pages: DocPage[] }>('SELECT pages FROM study_variants WHERE study_id=$1 AND key=$2', [id, c.identity.variant]);
      const evidence = boundEvidence(await executeCell(c.identity, v?.pages ?? []));
      await db.query(
        `UPDATE study_cells SET status='DONE', outcome=$2, effective_outcome=$3, verification=$4, false_pass=$5, request_count=$6, failed_requests=$7, evidence=$8, completed_at=now() WHERE id=$1`,
        [c.id, evidence.originalOutcome, evidence.effectiveOutcome, evidence.verification.verification, evidence.verification.falsePass, evidence.requestCount, evidence.failedRequests, JSON.stringify(evidence)],
      );
    } catch (err) {
      logger.error('study.cell_failed', { studyId: id, cell: c.key, error: err as Error });
      await db.query("UPDATE study_cells SET status='DONE', outcome='INFRA_FAILURE', error=$2, completed_at=now() WHERE id=$1", [c.id, JSON.stringify({ kind: 'EXECUTION_ERROR', message: (err as Error).message.slice(0, 300) })]);
    }
    executed++;
    if (opts.cellKey) break;
  }
  const pending = (await db.query<{ n: number }>("SELECT COUNT(*)::int AS n FROM study_cells WHERE study_id=$1 AND status<>'DONE'", [id]))[0]?.n ?? 0;
  study = await getStudyRow(db, id);
  if (study.cancel_requested && study.status === 'RUNNING') {
    await db.query("UPDATE study_cells SET status='DONE', outcome='NOT_RUN', error=$2, completed_at=now() WHERE study_id=$1 AND status='PENDING'", [id, JSON.stringify({ kind: 'CANCELLED', message: 'Study cancelled before this cell ran.' })]);
    await db.query("UPDATE studies SET status='CANCELLED', completed_at=now() WHERE id=$1", [id]);
    return { executed, pending: 0, status: 'CANCELLED' };
  }
  if (pending === 0 && !opts.cellKey) await finalize(db, id);
  return { executed, pending, status: (await getStudyRow(db, id)).status };
}

async function rowsOf(q: Queryable, id: string): Promise<CellRow[]> {
  const rows = await q.query<{ key: string; identity: CellIdentity; status: string; evidence: CellEvidence | null; error: unknown; outcome: string | null }>('SELECT key, identity, status, evidence, error, outcome FROM study_cells WHERE study_id=$1 ORDER BY position', [id]);
  return rows.map((r) => ({ key: r.key, identity: r.identity, status: r.status, evidence: r.evidence, error: r.error, outcome: r.outcome }));
}

/** Phased studies: when every cell is done, decide the next phase. Returns true when new cells were added. */
async function advance(db: Db, id: string): Promise<boolean> {
  const study = await getStudyRow(db, id);
  if (!isPhased(study.kind) || !study.result?.state || study.result.state.phase === 'done') return false;
  const pending = (await db.query<{ n: number }>("SELECT COUNT(*)::int AS n FROM study_cells WHERE study_id=$1 AND status<>'DONE'", [id]))[0]?.n ?? 0;
  if (pending) return false;
  const rows = await rowsOf(db, id);
  const variants = await db.query<{ key: string; label: string; pages: DocPage[]; meta: Record<string, unknown> }>('SELECT key, label, pages, meta FROM study_variants WHERE study_id=$1', [id]);
  let next: Phased;
  if (study.kind === 'compile') {
    const full = variants.find((v) => v.key === 'full') as { pages: DocPage[] };
    next = advanceCompile(study.result.state, rows, (): Passage[] => parseDocumentation(full.pages).passages);
  } else next = advanceTournament(study.result.state, rows, variants);
  const version = study.result.stateVersion ?? 1;
  return db.tx(async (q) => {
    // Optimistic lock: a concurrent executor that advanced first wins; this one adds nothing.
    const upd = await q.query<{ id: string }>("UPDATE studies SET result=$2 WHERE id=$1 AND COALESCE((result->>'stateVersion')::int, 1)=$3 RETURNING id", [id, JSON.stringify({ state: next.state, stateVersion: version + 1, outcome: next.result ?? null }), version]);
    if (!upd[0]) return true;
    await insertVariants(q, id, next.variants);
    const [{ n }] = (await q.query<{ n: number }>('SELECT COUNT(*)::int AS n FROM study_cells WHERE study_id=$1', [id])) as [{ n: number }];
    await insertCells(q, id, next.cells, n);
    return next.cells.length > 0 || !next.result;
  });
}

async function finalize(db: Db, id: string): Promise<void> {
  const study = await getStudyRow(db, id);
  if (study.status !== 'RUNNING') return;
  if (isPhased(study.kind) && study.result?.state?.phase !== 'done') return;
  const errs = (await db.query<{ n: number }>("SELECT COUNT(*)::int AS n FROM study_cells WHERE study_id=$1 AND outcome='INFRA_FAILURE'", [id]))[0]?.n ?? 0;
  await db.query("UPDATE studies SET status=$2, completed_at=now() WHERE id=$1 AND status='RUNNING'", [id, errs ? 'PARTIAL' : 'COMPLETED']);
}

export async function cancelStudy(db: Db, id: string, actor: Actor): Promise<void> {
  const s = await getStudyRow(db, id);
  if (!['PLANNED', 'RUNNING'].includes(s.status)) throw new HttpError(409, 'STUDY_NOT_ACTIVE', `Study is already ${s.status}.`);
  await db.tx(async (q) => {
    await q.query('UPDATE studies SET cancel_requested=true WHERE id=$1', [id]);
    await q.query("UPDATE study_cells SET status='DONE', outcome='NOT_RUN', error=$2, completed_at=now() WHERE study_id=$1 AND status='PENDING'", [id, JSON.stringify({ kind: 'CANCELLED', message: 'Study cancelled before this cell ran.' })]);
    await q.query("UPDATE studies SET status='CANCELLED', completed_at=now() WHERE id=$1", [id]);
    await audit(q, { workspaceId: s.workspace_id, actor, action: 'study.cancelled', entityType: 'study', entityId: id });
  });
}

export async function getStudy(q: Queryable, id: string): Promise<Record<string, unknown>> {
  const study = await getStudyRow(q, id);
  const rows = await rowsOf(q, id);
  const variants = await q.query<{ key: string; label: string; digest: string; diff: string | null; meta: Record<string, unknown> }>('SELECT key, label, digest, diff, meta FROM study_variants WHERE study_id=$1 ORDER BY created_at, key', [id]);
  const report = reportFor(study.kind, rows, variants);
  const identities = rows.map((r) => r.identity);
  return {
    study: { id: study.id, workspaceId: study.workspace_id, kind: study.kind, title: study.title, label: study.label, status: study.status, plan: study.plan, planHash: study.plan_hash, createdAt: study.created_at, completedAt: study.completed_at },
    variants,
    report,
    outcome: study.result?.outcome ?? null,
    phase: study.result?.state?.phase ?? null,
    comparability: { factors: study.plan.factors, issues: comparabilityIssues(identities, study.plan.factors) },
    progress: { total: rows.length, done: rows.filter((r) => r.status === 'DONE').length },
  };
}

export async function getStudyCell(q: Queryable, studyId: string, key: string): Promise<Record<string, unknown>> {
  const [r] = await q.query<{ key: string; identity: CellIdentity; status: string; evidence: CellEvidence | null; error: unknown; identity_hash: string }>('SELECT key, identity, status, evidence, error, identity_hash FROM study_cells WHERE study_id=$1 AND key=$2', [studyId, key]);
  if (!r) throw new HttpError(404, 'CELL_NOT_FOUND', 'Study cell not found.');
  const [v] = await q.query<{ pages: DocPage[]; label: string }>('SELECT pages, label FROM study_variants WHERE study_id=$1 AND key=$2', [studyId, r.identity.variant]);
  const passages = v ? parseDocumentation(v.pages).passages.map((p) => ({ id: p.id, page: p.page, startLine: p.startLine, endLine: p.endLine, heading: p.headingPath.join(' › '), content: p.content })) : [];
  return { ...r, variantLabel: v?.label ?? null, passages };
}

// ---------------------------------------------------------------- human actions on results
export async function acceptCandidate(db: Db, id: string, mode: 'version' | 'patch', actor: Actor): Promise<{ versionId?: string; patch?: string; candidate: string }> {
  const study = await getStudyRow(db, id);
  if (study.kind !== 'tournament') throw new HttpError(400, 'NOT_A_TOURNAMENT', 'Only repair tournament winners can be accepted.');
  const outcome = study.result?.outcome as { promoted?: boolean; winner?: string | null } | null;
  if (!outcome?.promoted || !outcome.winner) throw new HttpError(409, 'NOT_PROMOTED', 'There is no promoted winner to accept (no winner, or the holdout failed).');
  const [w] = await db.query<{ pages: DocPage[]; diff: string | null }>('SELECT pages, diff FROM study_variants WHERE study_id=$1 AND key=$2', [id, outcome.winner]);
  const [b] = await db.query<{ pages: DocPage[]; digest: string }>("SELECT pages, digest FROM study_variants WHERE study_id=$1 AND key='baseline'", [id]);
  if (!w || !b) throw new HttpError(404, 'VARIANT_NOT_FOUND', 'Candidate not found.');
  if (mode === 'patch') {
    await audit(db, { workspaceId: study.workspace_id, actor, action: 'study.patch_exported', entityType: 'study', entityId: id, detail: { candidate: outcome.winner } });
    return { patch: w.diff ?? '', candidate: outcome.winner };
  }
  const baseVersionId = study.plan.params.baseVersionId;
  if (typeof baseVersionId !== 'string') throw new HttpError(409, 'NO_BASE_VERSION', 'This tournament ran on the bundled fixture, not a project version. Export the patch instead.');
  const base = await getVersion(db, baseVersionId);
  // Recheck the base: the documentation must not have changed since the tournament ran.
  if (sha256(base.pages[0]?.content ?? '') !== String(study.plan.params.baseHash)) throw new HttpError(409, 'BASE_CHANGED', 'The base documentation changed since the tournament ran. Run it again on the current version.');
  const pages = base.pages.map((p, i) => (i === 0 ? { ...p, content: w.pages[0]?.content ?? p.content } : p));
  const v = await saveEditedVersion(db, baseVersionId, pages, `Repair tournament winner (${outcome.winner}), accepted by ${actor.name}`, actor);
  await audit(db, { workspaceId: study.workspace_id, actor, action: 'study.candidate_accepted', entityType: 'study', entityId: id, detail: { candidate: outcome.winner, versionId: v.id } });
  return { versionId: v.id, candidate: outcome.winner };
}

export async function saveRegressionFixture(db: Db, id: string, variantKey: string, actor: Actor): Promise<{ id: string }> {
  const study = await getStudyRow(db, id);
  const [v] = await db.query<{ key: string; label: string; diff: string | null; meta: Record<string, unknown>; digest: string }>('SELECT key, label, diff, meta, digest FROM study_variants WHERE study_id=$1 AND key=$2', [id, variantKey]);
  if (!v) throw new HttpError(404, 'VARIANT_NOT_FOUND', 'Variant not found.');
  const kind = study.kind === 'mutation' ? 'mutation' : study.kind === 'tournament' ? 'candidate' : 'counterexample';
  const [r] = await db.query<{ id: string }>('INSERT INTO regression_fixtures (workspace_id, study_id, kind, title, payload, created_by) VALUES ($1,$2,$3,$4,$5,$6) RETURNING id', [study.workspace_id, id, kind, `${v.label} (${String(v.meta.operator ?? v.key)})`.slice(0, 200), JSON.stringify({ variant: v.key, digest: v.digest, diff: v.diff, meta: v.meta, expect: 'the scripted policies must still complete every affected task (verified)', scenarios: v.meta.affects ?? [] }), actor.name]);
  return { id: (r as { id: string }).id };
}

export async function listRegressionFixtures(q: Queryable, workspaceId: string): Promise<Record<string, unknown>[]> {
  return q.query('SELECT id, study_id, kind, title, payload, created_at, updated_at FROM regression_fixtures WHERE workspace_id=$1 ORDER BY created_at DESC LIMIT 100', [workspaceId]);
}

export async function updateRegressionFixture(db: Db, id: string, patch: { title?: string; payload?: Record<string, unknown> }): Promise<void> {
  const [r] = await db.query<{ id: string }>('UPDATE regression_fixtures SET title=COALESCE($2,title), payload=COALESCE($3,payload), updated_at=now() WHERE id=$1 RETURNING id', [id, patch.title ?? null, patch.payload ? JSON.stringify(patch.payload) : null]);
  if (!r) throw new HttpError(404, 'FIXTURE_NOT_FOUND', 'Regression fixture not found.');
}

export async function listStudies(q: Queryable, workspaceId: string): Promise<Record<string, unknown>[]> {
  return q.query(`SELECT s.id, s.kind, s.title, s.label, s.status, s.created_at, s.completed_at, (SELECT COUNT(*)::int FROM study_cells c WHERE c.study_id=s.id) AS cells, (SELECT COUNT(*)::int FROM study_cells c WHERE c.study_id=s.id AND c.status='DONE') AS done FROM studies s WHERE s.workspace_id=$1 ORDER BY s.created_at DESC LIMIT 100`, [workspaceId]);
}

/** Re-runs one mutation operator with a seed (used to prove determinism of mutation diffs). */
export const mutationDiff = (base: string, page: string, op: Parameters<typeof applyMutation>[2], seed: string) => applyMutation(base, page, op, seed);
