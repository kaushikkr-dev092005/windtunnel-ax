/**
 * Visitor trials: a free, isolated, SIMULATED experiment for anonymous visitors.
 * Each visitor gets a private copy of the sample documentation addressed by an unguessable token.
 * Only the scripted agents can run in a trial, so no language-model call and no cost is possible, and nothing
 * a visitor does is visible to another visitor or to the featured, recorded experiment.
 */
import { randomBytes } from 'node:crypto';
import type { Db, Queryable } from '../db/client.ts';
import { ACMEPAY_DOC_PAGE } from '../sample/acmepay-docs.ts';
import { HttpError } from '../util.ts';
import { importPages, type Actor } from './docs.ts';
import { createExperiment, getExperimentRow, type CreateExperimentInput } from './experiments.ts';

export const TRIAL_ACTOR: Actor = { name: 'visitor' };
export const TRIAL_MODELS = ['doc-follower', 'doc-explorer'];
export const TRIAL_SCENARIO = 'get-customer';
export const TRIAL_ATTEMPTS = 3;
const TRIAL_HOURS = 24;
const MAX_EXPERIMENTS_PER_TRIAL = 5;

function dailyTrialCap(): number {
  const raw = process.env.WT_PUBLIC_TRIALS_PER_DAY;
  const n = Number(raw);
  return raw !== undefined && raw !== '' && Number.isFinite(n) && n >= 0 ? n : 300;
}

export interface TrialRow {
  id: string;
  name: string;
  trial_token: string;
  trial_expires_at: string;
}

/** Removes expired trials. Cascades to their versions, experiments, runs and traces. */
export async function purgeExpiredTrials(db: Db): Promise<number> {
  // Children first: some foreign keys (scenarios, versions) have no cascade of their own.
  return db.tx(async (q) => {
    const expired = 'SELECT id FROM workspaces WHERE trial_token IS NOT NULL AND trial_expires_at < now()';
    await q.query(`DELETE FROM experiments WHERE workspace_id IN (${expired})`);
    await q.query(`DELETE FROM evaluation_runs WHERE workspace_id IN (${expired})`);
    const gone = await q.query<{ id: string }>('DELETE FROM workspaces WHERE trial_token IS NOT NULL AND trial_expires_at < now() RETURNING id');
    return gone.length;
  });
}

export async function createTrial(db: Db): Promise<{ token: string; expiresAt: string }> {
  await purgeExpiredTrials(db).catch(() => 0);
  return db.tx(async q => {
    // Serialize quota checks across function instances until the workspace and its expiry commit.
    await q.query("SELECT pg_advisory_xact_lock(hashtext('windtunnel.trial.creation'))");
    const [used] = await q.query<{ n: number }>("SELECT COUNT(*)::int AS n FROM workspaces WHERE trial_token IS NOT NULL AND created_at > now() - interval '1 day'");
    if ((used?.n ?? 0) >= dailyTrialCap()) throw new HttpError(429, 'DAILY_TRIAL_LIMIT', 'The daily limit for free trials has been reached. Try again tomorrow, or read the recorded experiment.');
    const { workspace } = await importPages(q, { workspaceName: 'Visitor copy (SIMULATED)', title: 'AcmePay Sandbox API docs (visitor copy)', kind: 'sample', isDemo: true }, [ACMEPAY_DOC_PAGE], [], TRIAL_ACTOR);
    const token = randomBytes(18).toString('base64url');
    const [row] = await q.query<{ trial_expires_at: string }>(`UPDATE workspaces SET trial_token=$2, trial_expires_at = now() + interval '${TRIAL_HOURS} hours' WHERE id=$1 RETURNING trial_expires_at`, [workspace.id, token]);
    return { token, expiresAt: String(row?.trial_expires_at) };
  });
}

export async function getTrialWorkspace(q: Queryable, token: string): Promise<TrialRow> {
  if (!/^[A-Za-z0-9_-]{16,64}$/.test(token)) throw new HttpError(404, 'TRIAL_NOT_FOUND', 'This trial does not exist or has expired. Start a new one.');
  const [r] = await q.query<TrialRow>('SELECT id, name, trial_token, trial_expires_at FROM workspaces WHERE trial_token=$1 AND trial_expires_at > now()', [token]);
  if (!r) throw new HttpError(404, 'TRIAL_NOT_FOUND', 'This trial does not exist or has expired. Start a new one.');
  return r;
}

export async function describeTrial(q: Queryable, ws: TrialRow): Promise<Record<string, unknown>> {
  const [v] = await q.query<{ id: string; pages: unknown; parsed: { drift?: unknown[] } }>('SELECT id, pages, parsed FROM documentation_versions WHERE workspace_id=$1 ORDER BY version_number LIMIT 1', [ws.id]);
  if (!v) throw new HttpError(404, 'TRIAL_NOT_FOUND', 'This trial has no documentation.');
  const experiments = await q.query('SELECT id, title, created_at FROM experiments WHERE workspace_id=$1 ORDER BY created_at DESC', [ws.id]);
  return {
    token: ws.trial_token,
    expiresAt: ws.trial_expires_at,
    label: 'SIMULATED',
    note: 'Scripted agents run against the sandbox. No language model is called and nothing here costs money.',
    version: { id: v.id, pages: v.pages, parsed: { drift: v.parsed?.drift ?? [] } },
    scenario: TRIAL_SCENARIO,
    models: TRIAL_MODELS,
    attempts: TRIAL_ATTEMPTS,
    experiments,
  };
}

export async function createTrialExperiment(db: Db, ws: TrialRow, sentence: NonNullable<CreateExperimentInput['sentence']>): Promise<{ id: string; reused: boolean }> {
  const [count] = await db.query<{ n: number }>('SELECT COUNT(*)::int AS n FROM experiments WHERE workspace_id=$1', [ws.id]);
  const [v] = await db.query<{ id: string }>('SELECT id FROM documentation_versions WHERE workspace_id=$1 ORDER BY version_number LIMIT 1', [ws.id]);
  if (!v) throw new HttpError(404, 'TRIAL_NOT_FOUND', 'This trial has no documentation.');
  if ((count?.n ?? 0) >= MAX_EXPERIMENTS_PER_TRIAL) throw new HttpError(429, 'TRIAL_EXPERIMENT_LIMIT', `A free trial includes up to ${MAX_EXPERIMENTS_PER_TRIAL} experiments. Start a new trial to continue.`);
  // Models, scenario, attempts and replay budget are fixed server-side. A visitor chooses only the sentence.
  return createExperiment(db, { kind: 'sentence', versionId: v.id, models: TRIAL_MODELS, scenarios: [TRIAL_SCENARIO], attempts: TRIAL_ATTEMPTS, replayBudget: 0, sentence }, TRIAL_ACTOR);
}

/** The experiment must belong to the visitor's own copy. */
export async function getTrialExperiment(q: Queryable, ws: TrialRow, experimentId: string) {
  const exp = await getExperimentRow(q, experimentId).catch(() => null);
  if (!exp || exp.workspace_id !== ws.id) throw new HttpError(404, 'EXPERIMENT_NOT_FOUND', 'Experiment not found in this trial.');
  return exp;
}

export async function assertTrialRun(q: Queryable, experimentId: string, runId: string): Promise<void> {
  const [r] = await q.query<{ id: string }>('SELECT id FROM evaluation_runs WHERE id=$1 AND experiment_id=$2', [runId, experimentId]);
  if (!r) throw new HttpError(403, 'FORBIDDEN', 'This run does not belong to your trial.');
}
