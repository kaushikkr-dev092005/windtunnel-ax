/** The API surface (mounted by the Netlify Function at /api/*). Framework-free so tests call it directly. */
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { MODEL_KEYS, type DocPage } from '../../shared/types.ts';
import { TOOLS } from '../agent/runner.ts';
import { checkSchema, getDb, type Db } from '../db/client.ts';
import { logger } from '../log.ts';
import { createAdapter } from '../models/adapters.ts';
import { DEFAULT_LIMITS, getSpec, listAvailability } from '../models/registry.ts';
import { ProviderError, type ModelSpec } from '../models/types.ts';
import { REFERENCE_CONTRACT, SandboxSession, SANDBOX_TOKEN, FIXTURE_VERSION, handleSandboxRequest, SANDBOX_HOST } from '../sandbox/acmepay.ts';
import { SCENARIOS } from '../sandbox/scenarios.ts';
import { ACMEPAY_DOC_PAGE } from '../sample/acmepay-docs.ts';
import { buildHeatmap, compareRuns, dashboard, getFinding, getTrace, listFindings } from '../services/analysis.ts';
import { applyAcceptedPatches, decideAllPatches, decidePatch, exportVersion, getVersion, ingestDocumentation, listPatches, listVersions, previewAccepted, saveEditedVersion, suggestPatches, type Actor } from '../services/docs.ts';
import { cancelRun, claimUnit, createRun, estimateRun, getEvents, getRun, getRunDetail, listRuns, runClaimedUnit, type UnitDeps } from '../services/runs.ts';
import { estimateTokens, renderSnapshot } from '../ingest/parse.ts';
import { createCustomProject, getContractKind, getCustomContract, getPassages } from '../services/docs.ts';
import { addAttempt, assertPublicRun, buildExperimentResponse, createExperiment, experimentMarkdown, getExperimentRow, getPublishedRow, listExperiments, publishExperiment, unpublishExperiment } from '../services/experiments.ts';
import { assertTrialRun, createTrial, createTrialExperiment, describeTrial, getTrialExperiment, getTrialWorkspace } from '../services/trials.ts';
import { buildCustomContract, getPath, leafPaths, listGetOperations, parseSpec, WEATHER_FIXTURES, WEATHER_INTENT } from '../sandbox/custom.ts';
import { WEATHER_ANSWER_FIELDS, WEATHER_DOCS, WEATHER_EXAMPLE_RESPONSE, WEATHER_SIM_INPUTS, WEATHER_SPEC, WEATHER_TASK } from '../sample/weather.ts';
import { ACMEPAY_EXAMPLE_PR } from '../sample/acmepay-pr.ts';
import { hashObject, HttpError, isUuid } from '../util.ts';
import { authorize, clientKey, errorResponse, json, rateLimit, readJson, SECURITY_HEADERS } from './http.ts';
import { studyRoutes } from './studyRoutes.ts';

export interface ApiDeps {
  db?: Db;
  unitDeps?: UnitDeps;
}

type Ctx = { req: Request; url: URL; params: string[]; db: Db; actor: Actor; requestId: string; deps: ApiDeps };
type Handler = (c: Ctx) => Promise<Response> | Response;
interface Route {
  method: string;
  re: RegExp;
  handler: Handler;
  limit?: { key: string; perMinute: number };
}

const uuid = z.string().refine(isUuid, 'must be a UUID');
const inputSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('url'), url: z.string().url().max(2048), crawl: z.enum(['none', 'links']).optional() }),
  z.object({ kind: z.literal('file'), name: z.string().min(1).max(200), content: z.string().max(1_500_000) }),
  z.object({ kind: z.literal('paste'), name: z.string().max(200).optional(), content: z.string().min(1).max(1_500_000) }),
]);
const limitsSchema = z
  .object({ maxTurns: z.number(), maxRequests: z.number(), maxOutputTokens: z.number(), maxInputTokens: z.number(), timeoutMs: z.number(), maxRetries: z.number(), concurrency: z.number(), maxScenarios: z.number() })
  .partial();

function parse<T extends z.ZodType>(schema: T, data: unknown): z.infer<T> {
  const r = schema.safeParse(data);
  if (!r.success) throw new HttpError(400, 'INVALID_REQUEST', 'The request is not valid.', r.error.issues.slice(0, 8).map((i) => ({ path: i.path.join('.'), message: i.message })));
  return r.data;
}

const id = (c: Ctx, i = 0): string => {
  const v = c.params[i] as string;
  if (!isUuid(v)) throw new HttpError(400, 'INVALID_ID', 'Malformed identifier.');
  return v;
};

// ---------------------------------------------------------------- verified-model memory (persisted via audit_log)
async function verifiedModels(db: Db): Promise<Record<string, string>> {
  const rows = await db.query<{ entity_id: string; created_at: string }>("SELECT DISTINCT ON (entity_id) entity_id, created_at FROM audit_log WHERE action='preflight.verified' AND created_at > now() - interval '24 hours' ORDER BY entity_id, created_at DESC");
  return Object.fromEntries(rows.map((r) => [r.entity_id, new Date(r.created_at).toISOString()]));
}

// ---------------------------------------------------------------- sandbox (public HTTP surface of the reference API)
const sandboxSessions = new Map<string, { session: SandboxSession; touched: number }>();
function sandboxSession(key: string | null): SandboxSession {
  if (!key) return new SandboxSession();
  const now = Date.now();
  for (const [k, v] of sandboxSessions) if (now - v.touched > 15 * 60_000) sandboxSessions.delete(k);
  if (sandboxSessions.size > 200) sandboxSessions.clear();
  const s = sandboxSessions.get(key) ?? { session: new SandboxSession(), touched: now };
  s.touched = now;
  sandboxSessions.set(key, s);
  return s.session;
}

async function sandboxRoute(c: Ctx): Promise<Response> {
  const sub = c.url.pathname.replace('/api/sandbox/acmepay', '') || '/';
  if (sub === '/contract') return json({ contract: REFERENCE_CONTRACT, fixture: FIXTURE_VERSION, sandboxToken: SANDBOX_TOKEN, note: 'Sandbox key for the AcmePay Sandbox API. It protects no real data.' });
  const body = c.req.method === 'GET' || c.req.method === 'HEAD' ? undefined : (await c.req.text()).slice(0, 20_000);
  const headers: Record<string, string> = {};
  c.req.headers.forEach((v, k) => (headers[k] = v));
  const res = handleSandboxRequest(sandboxSession(c.req.headers.get('x-sandbox-session')), { method: c.req.method, url: `https://${SANDBOX_HOST}${sub}${c.url.search}`, headers, body });
  return new Response(JSON.stringify(res.body), { status: res.status, headers: { ...res.headers, ...SECURITY_HEADERS, 'x-sandbox': 'acmepay-reference' } });
}

// ---------------------------------------------------------------- SSE
function sse(run: (send: (event: unknown) => void) => Promise<void>, signal?: AbortSignal): Response {
  const enc = new TextEncoder();
  let heartbeat: ReturnType<typeof setInterval> | undefined;
  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      let closed = false;
      const send = (e: unknown) => {
        if (closed) return;
        try {
          controller.enqueue(enc.encode(`data: ${JSON.stringify(e)}\n\n`));
        } catch {
          closed = true;
        }
      };
      heartbeat = setInterval(() => {
        if (!closed) {
          try {
            controller.enqueue(enc.encode(': keep-alive\n\n'));
          } catch {
            closed = true;
          }
        }
      }, 10_000);
      signal?.addEventListener('abort', () => (closed = true));
      try {
        await run(send);
      } catch (err) {
        const e = err instanceof HttpError ? { code: err.code, message: err.message } : { code: 'INTERNAL_ERROR', message: 'Execution failed.' };
        if (!(err instanceof HttpError)) logger.error('sse.failed', { error: err as Error });
        send({ type: 'error', ...e });
      } finally {
        clearInterval(heartbeat);
        send({ type: 'done' });
        if (!closed) controller.close();
      }
    },
    cancel() {
      clearInterval(heartbeat);
    },
  });
  return new Response(stream, { headers: { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-store, no-transform', connection: 'keep-alive', 'x-content-type-options': 'nosniff' } });
}

// ---------------------------------------------------------------- routes
const intentValueSchema = z.object({ equals: z.string().min(1).max(200), aliases: z.array(z.string().max(200)).max(10).optional(), caseInsensitive: z.boolean().optional(), acceptDefault: z.boolean().optional() });
const intentSchema = z.object({ path: z.record(z.string().max(60), intentValueSchema), query: z.record(z.string().max(60), intentValueSchema), allowExploratoryReads: z.boolean().default(true) });

/** The tasks a documentation workspace can be tested against: the AcmePay set, or the one task of a custom contract. */
async function workspaceScenarios(db: Db, workspaceId: string) {
  const kind = await getContractKind(db, workspaceId);
  const custom = kind === 'custom' ? await getCustomContract(db, workspaceId) : null;
  const scenarios = kind === 'acmepay' ? SCENARIOS.map((s) => ({ slug: s.slug, title: s.title, exercises: s.exercises, kind: s.kind })) : custom ? [{ slug: custom.scenario.slug, title: custom.scenario.title, exercises: custom.scenario.exercises, kind: 'custom' }] : [];
  return { kind, custom, scenarios };
}
const routes: Route[] = [
  {
    method: 'GET',
    re: /^\/api\/health$/,
    handler: async ({ db }) => {
      let schema = 'ok';
      try {
        await checkSchema(db);
      } catch (e) {
        schema = (e as Error).message;
      }
      return json({ ok: schema === 'ok', db: { driver: db.driver, description: db.description, schema }, time: new Date().toISOString() }, schema === 'ok' ? 200 : 503);
    },
  },
  {
    method: 'GET',
    re: /^\/api\/settings$/,
    handler: async ({ db }) => {
      const env = process.env;
      const verified = await verifiedModels(db);
      return json({
        models: listAvailability(env, verified),
        defaults: DEFAULT_LIMITS,
        gateway: {
          netlifyAiGatewayInjected: Boolean(env.NETLIFY_AI_GATEWAY_KEY),
          providers: { anthropic: Boolean(env.ANTHROPIC_API_KEY), openai: Boolean(env.OPENAI_API_KEY), gemini: Boolean(env.GEMINI_API_KEY || env.GOOGLE_API_KEY), openrouter: Boolean(env.OPENROUTER_API_KEY && env.OPENROUTER_BASE_URL) },
          docs: 'https://docs.netlify.com/build/ai-gateway/overview/',
        },
        database: { driver: db.driver, description: db.description, localOnly: db.driver === 'pglite', branching: 'Deploy previews receive their own Netlify Database branch automatically. Documentation versions are application-level records and are independent of database branches.' },
        sandbox: { host: SANDBOX_HOST, fixtureVersion: FIXTURE_VERSION, tools: TOOLS.map((t) => t.name), publicEndpoint: '/api/sandbox/acmepay/v1', note: 'Agents can only reach the built-in reference sandbox. External test environments are not enabled.' },
        security: { adminTokenRequired: Boolean(env.WT_ADMIN_TOKEN), openApi: !env.WT_ADMIN_TOKEN, privateFetchAllowed: env.WT_ALLOW_PRIVATE_FETCH === '1' },
        scenarios: SCENARIOS.map((s) => ({ slug: s.slug, title: s.title, exercises: s.exercises, kind: s.kind })),
      });
    },
  },
  {
    method: 'POST',
    re: /^\/api\/settings\/preflight$/,
    limit: { key: 'preflight', perMinute: 6 },
    handler: async ({ req, db, actor }) => {
      const body = parse(z.object({ models: z.array(z.enum(MODEL_KEYS)).min(1).max(6), live: z.boolean().default(false) }), await readJson(req));
      const verified = await verifiedModels(db);
      const results: Record<string, unknown>[] = [];
      for (const key of body.models) {
        const row = listAvailability(process.env, verified).find((m) => m.key === key);
        if (!row || row.status === 'UNAVAILABLE' || !body.live) {
          results.push({ key, status: row?.status ?? 'UNAVAILABLE', reason: row?.reason, liveChecked: false });
          continue;
        }
        const spec = getSpec(key) as ModelSpec;
        const started = Date.now();
        try {
          const ctl = new AbortController();
          const t = setTimeout(() => ctl.abort(), Math.min(spec.timeoutMs, 30_000));
          // Minimal, cheap call: confirms credentials, model id and tool-calling support.
          const res = await createAdapter(spec).complete({ system: 'You are a connectivity check. Call the wait tool with seconds=0.', messages: [{ role: 'user', text: 'Call the wait tool now.' }], tools: [TOOLS[1] as (typeof TOOLS)[number]], maxOutputTokens: 64, signal: ctl.signal });
          clearTimeout(t);
          await db.query("INSERT INTO audit_log (workspace_id, actor, action, entity_type, entity_id, detail) VALUES (NULL,$1,'preflight.verified','model',$2,$3)", [actor.name, key, JSON.stringify({ modelId: spec.modelId, ms: Date.now() - started })]);
          results.push({ key, status: 'AVAILABLE', liveChecked: true, latencyMs: Date.now() - started, toolCalled: res.toolCalls.length > 0, usage: res.usage });
        } catch (e) {
          const pe = e instanceof ProviderError ? e : new ProviderError('UNKNOWN', (e as Error).message);
          results.push({ key, status: 'UNAVAILABLE', liveChecked: true, reason: `${pe.kind}: ${pe.message.slice(0, 300)}` });
        }
      }
      return json({ results });
    },
  },
  { method: 'GET', re: /^\/api\/dashboard$/, handler: async ({ db }) => json(await dashboard(db)) },
  {
    method: 'POST',
    re: /^\/api\/demo\/seed$/,
    limit: { key: 'mutate', perMinute: 20 },
    handler: async ({ db, actor }) => {
      const existing = await db.query<{ id: string }>("SELECT id FROM workspaces WHERE is_demo=true AND name LIKE 'AcmePay Sandbox API%' ORDER BY created_at LIMIT 1");
      if (existing[0]) {
        const v = await db.query<{ id: string }>('SELECT id FROM documentation_versions WHERE workspace_id=$1 ORDER BY version_number LIMIT 1', [existing[0].id]);
        return json({ workspaceId: existing[0].id, versionId: v[0]?.id, created: false });
      }
      const { workspace, version } = await ingestDocumentation(db, { workspaceName: 'AcmePay Sandbox API (DEMO)', title: 'AcmePay Sandbox API docs (DEMO fixture)', kind: 'sample', isDemo: true, inputs: [{ kind: 'file', name: ACMEPAY_DOC_PAGE.name, content: ACMEPAY_DOC_PAGE.content }] }, actor);
      return json({ workspaceId: workspace.id, versionId: version.id, created: true }, 201);
    },
  },
  {
    method: 'POST',
    re: /^\/api\/ingest$/,
    limit: { key: 'ingest', perMinute: 10 },
    handler: async ({ req, db, actor }) => {
      const b = parse(z.object({ workspaceId: uuid.optional(), name: z.string().min(1).max(200).optional(), inputs: z.array(inputSchema).min(1).max(25) }), await readJson(req));
      const first = b.inputs[0];
      const kind = first?.kind === 'url' ? 'url' : first?.kind === 'file' ? 'upload' : 'paste';
      const { workspace, version } = await ingestDocumentation(db, { workspaceId: b.workspaceId, workspaceName: b.name, title: b.name, kind, inputs: b.inputs, sourceUrl: first?.kind === 'url' ? first.url : undefined }, actor);
      return json({ workspaceId: workspace.id, versionId: version.id, summary: version.parsed.summary, drift: version.parsed.drift.length, contractKind: await getContractKind(db, workspace.id) }, 201);
    },
  },
  {
    method: 'GET',
    re: /^\/api\/versions\/([^/]+)\/scenarios$/,
    handler: async (c) => {
      const v = await getVersion(c.db, id(c));
      const { kind, scenarios } = await workspaceScenarios(c.db, v.workspace_id);
      return json({ versionId: v.id, workspaceId: v.workspace_id, contractKind: kind, scenarios });
    },
  },  {
    method: 'GET',
    re: /^\/api\/workspaces\/([^/]+)$/,
    handler: async (c) => {
      const wid = id(c);
      const [ws] = await c.db.query('SELECT * FROM workspaces WHERE id=$1', [wid]);
      if (!ws) throw new HttpError(404, 'WORKSPACE_NOT_FOUND', 'Workspace not found.');
      const { kind, custom, scenarios } = await workspaceScenarios(c.db, wid);
      return json({ workspace: ws, contractKind: kind, contract: custom ? { name: custom.api_name, operation: custom.operation } : null, scenarios, versions: await listVersions(c.db, wid), runs: await listRuns(c.db, wid), experiments: await listExperiments(c.db, wid) });
    },
  },
  {
    method: 'GET',
    re: /^\/api\/versions\/([^/]+)$/,
    handler: async (c) => {
      const v = await getVersion(c.db, id(c));
      return json({ version: v, passages: await getPassages(c.db, v.id) });
    },
  },
  {
    method: 'GET',
    re: /^\/api\/versions\/([^/]+)\/export$/,
    handler: async (c) => {
      const f = z.enum(['markdown', 'llms.txt', 'llms-full.txt', 'openapi']).parse(c.url.searchParams.get('format') ?? 'markdown');
      const out = exportVersion(await getVersion(c.db, id(c)), f);
      return new Response(out.body, { headers: { 'content-type': out.contentType, 'content-disposition': `attachment; filename="${out.filename}"`, ...SECURITY_HEADERS } });
    },
  },
  {
    method: 'POST',
    re: /^\/api\/versions\/([^/]+)\/edit$/,
    limit: { key: 'mutate', perMinute: 30 },
    handler: async (c) => {
      const b = parse(z.object({ pages: z.array(z.object({ name: z.string().min(1).max(200), content: z.string().max(1_500_000) })).min(1).max(25), note: z.string().max(500).default('') }), await readJson(c.req));
      const v = await saveEditedVersion(c.db, id(c), b.pages as unknown as DocPage[], b.note, c.actor);
      return json({ versionId: v.id, versionNumber: v.version_number, summary: v.parsed.summary }, 201);
    },
  },
  {
    method: 'POST',
    re: /^\/api\/versions\/([^/]+)\/patches\/suggest$/,
    limit: { key: 'mutate', perMinute: 30 },
    handler: async (c) => json({ patches: await suggestPatches(c.db, id(c), c.actor) }),
  },
  { method: 'GET', re: /^\/api\/versions\/([^/]+)\/patches$/, handler: async (c) => json({ patches: await listPatches(c.db, id(c)) }) },
  { method: 'GET', re: /^\/api\/versions\/([^/]+)\/preview$/, handler: async (c) => json({ pages: await previewAccepted(c.db, id(c)) }) },
  {
    method: 'POST',
    re: /^\/api\/versions\/([^/]+)\/patches\/decide-all$/,
    limit: { key: 'mutate', perMinute: 30 },
    handler: async (c) => {
      const b = parse(z.object({ decision: z.enum(['ACCEPTED', 'REJECTED']) }), await readJson(c.req));
      return json({ patches: await decideAllPatches(c.db, id(c), b.decision, c.actor) });
    },
  },
  {
    method: 'POST',
    re: /^\/api\/versions\/([^/]+)\/patches\/apply$/,
    limit: { key: 'mutate', perMinute: 30 },
    handler: async (c) => {
      const b = parse(z.object({ note: z.string().max(500).default('') }), await readJson(c.req));
      const v = await applyAcceptedPatches(c.db, id(c), b.note, c.actor);
      return json({ versionId: v.id, versionNumber: v.version_number }, 201);
    },
  },
  {
    method: 'POST',
    re: /^\/api\/patches\/([^/]+)\/decision$/,
    limit: { key: 'mutate', perMinute: 120 },
    handler: async (c) => {
      const b = parse(z.object({ decision: z.enum(['ACCEPTED', 'REJECTED', 'PROPOSED']), approvedText: z.string().max(10_000).optional() }), await readJson(c.req));
      return json({ patch: await decidePatch(c.db, id(c), b.decision, b.approvedText, c.actor) });
    },
  },
  {
    method: 'GET',
    re: /^\/api\/scenarios$/,
    handler: () => json({ scenarios: SCENARIOS.map((s) => ({ slug: s.slug, title: s.title, prompt: s.prompt, exercises: s.exercises, answerShape: s.answerShape })) }),
  },
  {
    method: 'POST',
    re: /^\/api\/runs\/estimate$/,
    handler: async (c) => {
      const b = parse(z.object({ versionId: uuid, models: z.array(z.string()).min(1).max(7), scenarios: z.array(z.string()).min(1).max(6), limits: limitsSchema.optional() }), await readJson(c.req));
      const passages = await getPassages(c.db, b.versionId);
      const avail = listAvailability(process.env, await verifiedModels(c.db)).filter((m) => b.models.includes(String(m.key)));
      return json({ models: avail, estimate: estimateRun(avail, b.scenarios.length, estimateTokens(renderSnapshot(passages)), { ...DEFAULT_LIMITS, ...b.limits }), docTokens: estimateTokens(renderSnapshot(passages)) });
    },
  },
  {
    method: 'POST',
    re: /^\/api\/runs$/,
    limit: { key: 'run', perMinute: 10 },
    handler: async (c) => {
      const b = parse(z.object({ versionId: uuid, models: z.array(z.string()).min(1).max(7), scenarios: z.array(z.string()).min(1).max(6), limits: limitsSchema.optional(), idempotencyKey: z.string().min(8).max(100).optional(), confirmLive: z.boolean().optional() }), await readJson(c.req));
      const { run, reused } = await createRun(c.db, b, c.actor, await verifiedModels(c.db));
      return json({ run, reused }, reused ? 200 : 201);
    },
  },
  {
    method: 'GET',
    re: /^\/api\/runs$/,
    handler: async (c) => {
      const wid = c.url.searchParams.get('workspaceId');
      if (!wid || !isUuid(wid)) throw new HttpError(400, 'INVALID_REQUEST', 'workspaceId is required.');
      const vid = c.url.searchParams.get('versionId');
      return json({ runs: await listRuns(c.db, wid, { versionId: vid && isUuid(vid) ? vid : undefined, since: c.url.searchParams.get('since') ?? undefined, until: c.url.searchParams.get('until') ?? undefined }) });
    },
  },
  { method: 'GET', re: /^\/api\/runs\/([^/]+)$/, handler: async (c) => json(await getRunDetail(c.db, id(c))) },
  {
    method: 'GET',
    re: /^\/api\/runs\/([^/]+)\/events$/,
    handler: async (c) => json({ events: await getEvents(c.db, id(c), Number(c.url.searchParams.get('after') ?? 0) || 0) }),
  },
  {
    method: 'POST',
    re: /^\/api\/runs\/([^/]+)\/execute$/,
    limit: { key: 'execute', perMinute: 120 },
    handler: async (c) => {
      const b = parse(z.object({ modelRunId: uuid, scenario: z.string().max(80) }), await readJson(c.req));
      const runId = id(c);
      // Claim before opening the stream so validation/claim problems are real HTTP status codes.
      const unit = await claimUnit(c.db, runId, b.modelRunId, b.scenario);
      return sse(async (send) => {
        await runClaimedUnit(c.db, unit, send, c.deps.unitDeps);
      }, c.req.signal);
    },
  },
  {
    method: 'POST',
    re: /^\/api\/runs\/([^/]+)\/cancel$/,
    limit: { key: 'mutate', perMinute: 30 },
    handler: async (c) => json({ status: await cancelRun(c.db, id(c), c.actor) }),
  },
  {
    method: 'GET',
    re: /^\/api\/runs\/([^/]+)\/heatmap$/,
    handler: async (c) => {
      const p = c.url.searchParams;
      const rows = z.enum(['scenario', 'endpoint', 'section']).parse(p.get('rows') ?? 'scenario');
      return json(await buildHeatmap(c.db, id(c), rows, { category: p.get('category') || undefined, severity: p.get('severity') || undefined, model: p.get('model') || undefined, scenario: p.get('scenario') || undefined, attribution: p.get('attribution') || undefined }));
    },
  },
  { method: 'GET', re: /^\/api\/metrics\/([^/]+)\/trace$/, handler: async (c) => json(await getTrace(c.db, id(c))) },
  {
    method: 'GET',
    re: /^\/api\/findings$/,
    handler: async (c) => {
      const p = c.url.searchParams;
      const runId = p.get('runId');
      const versionId = p.get('versionId');
      if ((runId && !isUuid(runId)) || (versionId && !isUuid(versionId))) throw new HttpError(400, 'INVALID_ID', 'Malformed identifier.');
      return json({ findings: await listFindings(c.db, { runId: runId ?? undefined, versionId: versionId ?? undefined, category: p.get('category') || undefined, severity: p.get('severity') || undefined, model: p.get('model') || undefined, scenario: p.get('scenario') || undefined, attribution: p.get('attribution') || undefined }) });
    },
  },
  { method: 'GET', re: /^\/api\/findings\/([^/]+)$/, handler: async (c) => json({ finding: await getFinding(c.db, id(c)) }) },
  {
    method: 'GET',
    re: /^\/api\/compare$/,
    handler: async (c) => {
      const [a, b] = [c.url.searchParams.get('base'), c.url.searchParams.get('head')];
      if (!a || !b || !isUuid(a) || !isUuid(b)) throw new HttpError(400, 'INVALID_REQUEST', 'base and head run ids are required.');
      return json(await compareRuns(c.db, a, b));
    },
  },
  {
    method: 'GET',
    re: /^\/api\/audit$/,
    handler: async (c) => {
      const w = c.url.searchParams.get('workspaceId');
      if (!w || !isUuid(w)) throw new HttpError(400, 'INVALID_REQUEST', 'workspaceId is required.');
      return json({ entries: await c.db.query('SELECT id, actor, action, entity_type, entity_id, detail, created_at FROM audit_log WHERE workspace_id=$1 ORDER BY id DESC LIMIT 200', [w]) });
    },
  },
  // ------------------------------------------------------------ bring your own API contract
  {
    method: 'POST',
    re: /^\/api\/contracts\/inspect$/,
    limit: { key: 'inspect', perMinute: 30 },
    handler: async (c) => {
      const b = parse(z.object({ spec: z.string().min(2).max(1_000_000), exampleResponse: z.string().max(200_000).optional() }), await readJson(c.req));
      const ops = listGetOperations(parseSpec(b.spec));
      if (ops.length === 0) throw new HttpError(422, 'NO_GET_OPERATIONS', 'This OpenAPI file has no GET operations. Bring-your-own-contract supports one GET operation per project.');
      let paths: string[] | undefined;
      if (b.exampleResponse) {
        try {
          paths = leafPaths(JSON.parse(b.exampleResponse));
        } catch {
          throw new HttpError(422, 'EXAMPLE_INVALID', 'The example response is not valid JSON.');
        }
      }
      return json({ operations: ops, examplePaths: paths });
    },
  },
  {
    method: 'POST',
    re: /^\/api\/contracts$/,
    limit: { key: 'mutate', perMinute: 20 },
    handler: async (c) => {
      const b = parse(
        z.object({
          name: z.string().max(200).optional(),
          spec: z.string().min(2).max(1_000_000),
          operation: z.string().min(5).max(300),
          docs: z.string().min(10).max(1_000_000),
          docsName: z.string().max(100).optional(),
          exampleResponse: z.string().min(2).max(200_000),
          task: z.string().min(10).max(2000),
          answerFields: z.array(z.object({ key: z.string().max(60), path: z.string().max(200) })).min(1).max(8),
          simInputs: z.record(z.string().max(60), z.string().max(200)).optional(),
          intent: intentSchema.optional(),
          fixtures: z.object({ entries: z.array(z.object({ match: z.record(z.string().max(60), z.string().max(200)), response: z.unknown() })).min(1).max(50), keys: z.array(z.string().max(60)).min(1).max(10), defaults: z.record(z.string().max(60), z.string().max(200)).optional() }).optional(),
        }),
        await readJson(c.req),
      );
      let example: unknown;
      try {
        example = JSON.parse(b.exampleResponse);
      } catch {
        throw new HttpError(422, 'EXAMPLE_INVALID', 'The example response is not valid JSON.');
      }
      const built = buildCustomContract({ spec: b.spec, operation: b.operation, exampleResponse: example, task: b.task, answerFields: b.answerFields, name: b.name, simInputs: b.simInputs, ...(b.intent ? { intent: { ...b.intent, version: 1 } } : {}), ...(b.fixtures ? { fixtures: { version: `table-${hashObject(b.fixtures).slice(0, 12)}`, generator: 'table' as const, ...b.fixtures } } : {}) });
      const { workspace, version } = await createCustomProject(c.db, { name: b.name || built.contract.name, docs: [{ name: b.docsName || 'docs-snippet.md', content: b.docs }], contract: built.contract, scenario: built.scenario, spec: b.spec, operation: b.operation }, c.actor);
      return json({ workspaceId: workspace.id, versionId: version.id, summary: version.parsed.summary, drift: version.parsed.drift, scenario: { slug: built.scenario.slug, title: built.scenario.title, expected: built.scenario.expected } }, 201);
    },
  },
  {
    method: 'GET',
    re: /^\/api\/(?:public\/)?demo\/weather$/,
    handler: () => json({ operations: listGetOperations(parseSpec(WEATHER_SPEC)), examplePaths: leafPaths(WEATHER_EXAMPLE_RESPONSE), name: 'Skyline Weather API (DEMO)', spec: WEATHER_SPEC, docs: WEATHER_DOCS, docsName: 'skyline-weather-docs.md', exampleResponse: JSON.stringify(WEATHER_EXAMPLE_RESPONSE, null, 2), task: WEATHER_TASK, answerFields: WEATHER_ANSWER_FIELDS, simInputs: WEATHER_SIM_INPUTS, intent: { path: WEATHER_INTENT.path, query: WEATHER_INTENT.query, allowExploratoryReads: WEATHER_INTENT.allowExploratoryReads }, operation: 'GET /forecast/{city}' }),
  },
  {
    method: 'POST',
    re: /^\/api\/demo\/weather$/,
    limit: { key: 'mutate', perMinute: 20 },
    handler: async (c) => {
      const existing = await c.db.query<{ id: string }>("SELECT id FROM workspaces WHERE is_demo=true AND contract_kind='custom' AND name LIKE 'Skyline Weather%' ORDER BY created_at LIMIT 1");
      if (existing[0]) {
        const v = await c.db.query<{ id: string }>('SELECT id FROM documentation_versions WHERE workspace_id=$1 ORDER BY version_number LIMIT 1', [existing[0].id]);
        return json({ workspaceId: existing[0].id, versionId: v[0]?.id, created: false });
      }
      const built = buildCustomContract({ spec: WEATHER_SPEC, operation: 'GET /forecast/{city}', exampleResponse: WEATHER_EXAMPLE_RESPONSE, task: WEATHER_TASK, answerFields: WEATHER_ANSWER_FIELDS, name: 'Skyline Weather API (DEMO)', simInputs: WEATHER_SIM_INPUTS, intent: WEATHER_INTENT, fixtures: WEATHER_FIXTURES });
      const { workspace, version } = await createCustomProject(c.db, { name: 'Skyline Weather API (DEMO)', docs: [{ name: 'skyline-weather-docs.md', content: WEATHER_DOCS }], contract: built.contract, scenario: built.scenario, spec: WEATHER_SPEC, operation: 'GET /forecast/{city}', isDemo: true }, c.actor);
      return json({ workspaceId: workspace.id, versionId: version.id, created: true }, 201);
    },
  },
  { method: 'GET', re: /^\/api\/demo\/pr-example$/, handler: () => json({ pr: ACMEPAY_EXAMPLE_PR }) },

  // ------------------------------------------------------------ experiments (test this sentence, PR checks)
  {
    method: 'POST',
    re: /^\/api\/experiments$/,
    limit: { key: 'experiment', perMinute: 10 },
    handler: async (c) => {
      const b = parse(
        z.object({
          kind: z.enum(['sentence', 'pr']),
          versionId: uuid,
          title: z.string().max(200).optional(),
          models: z.array(z.string().max(40)).min(1).max(2),
          scenarios: z.array(z.string().max(80)).min(1).max(6),
          attempts: z.number().int().min(1).max(5).default(1),
          limits: limitsSchema.optional(),
          replayBudget: z.number().int().min(0).max(10).default(3),
          confirmLive: z.boolean().optional(),
          idempotencyKey: z.string().min(8).max(100).optional(),
          sentence: z.object({ page: z.string().max(200), startLine: z.number().int(), endLine: z.number().int(), replacement: z.string().max(6000) }).optional(),
          diff: z.string().max(250_000).optional(),
        }),
        await readJson(c.req),
      );
      const r = await createExperiment(c.db, b, c.actor);
      return json(r, r.reused ? 200 : 201);
    },
  },
  {
    method: 'GET',
    re: /^\/api\/experiments$/,
    handler: async (c) => {
      const w = c.url.searchParams.get('workspaceId');
      if (!w || !isUuid(w)) throw new HttpError(400, 'INVALID_REQUEST', 'workspaceId is required.');
      return json({ experiments: await listExperiments(c.db, w) });
    },
  },
  { method: 'GET', re: /^\/api\/experiments\/([^/]+)$/, handler: async (c) => json(await buildExperimentResponse(c.db, await getExperimentRow(c.db, id(c)), true)) },
  {
    method: 'GET',
    re: /^\/api\/experiments\/([^/]+)\/report\.md$/,
    handler: async (c) => new Response(experimentMarkdown(await buildExperimentResponse(c.db, await getExperimentRow(c.db, id(c)), true)), { headers: { 'content-type': 'text/markdown; charset=utf-8', ...SECURITY_HEADERS } }),
  },
  { method: 'POST', re: /^\/api\/experiments\/([^/]+)\/publish$/, limit: { key: 'mutate', perMinute: 30 }, handler: async (c) => json(await publishExperiment(c.db, id(c), c.actor)) },
  { method: 'POST', re: /^\/api\/experiments\/([^/]+)\/unpublish$/, limit: { key: 'mutate', perMinute: 30 }, handler: async (c) => (await unpublishExperiment(c.db, id(c), c.actor), json({ ok: true })) },
  {
    method: 'POST',
    re: /^\/api\/experiments\/([^/]+)\/attempt$/,
    limit: { key: 'experiment', perMinute: 10 },
    handler: async (c) => json(await addAttempt(c.db, await getExperimentRow(c.db, id(c)), 'owner', c.actor), 201),
  },

  // ------------------------------------------------------------ public, read-only experiment links (no admin token)
  {
    method: 'GET',
    re: /^\/api\/public\/featured$/,
    limit: { key: 'public-read', perMinute: 60 },
    handler: async (c) => {
      const [row] = await c.db.query<{ share_token: string }>(
        "SELECT share_token FROM experiments WHERE idempotency_key=$1 AND published_at IS NOT NULL AND label='LIVE' AND share_token IS NOT NULL ORDER BY published_at DESC LIMIT 1",
        ['homepage-gateway-customer-v1'],
      );
      return json({ token: row?.share_token ?? null });
    },
  },
  {
    method: 'GET',
    re: /^\/api\/public\/experiments\/([^/]+)$/,
    limit: { key: 'public-read', perMinute: 60 },
    handler: async (c) => json(await buildExperimentResponse(c.db, await getPublishedRow(c.db, c.params[0] as string), false)),
  },
  {
    method: 'GET',
    re: /^\/api\/public\/experiments\/([^/]+)\/report\.md$/,
    limit: { key: 'public-read', perMinute: 60 },
    handler: async (c) => new Response(experimentMarkdown(await buildExperimentResponse(c.db, await getPublishedRow(c.db, c.params[0] as string), false)), { headers: { 'content-type': 'text/markdown; charset=utf-8', ...SECURITY_HEADERS } }),
  },
  {
    method: 'POST',
    re: /^\/api\/public\/experiments\/([^/]+)\/replay$/,
    limit: { key: 'public-replay', perMinute: 6 },
    handler: async (c) => {
      const exp = await getPublishedRow(c.db, c.params[0] as string);
      const r = await addAttempt(c.db, exp, 'public_replay', { name: 'public-replay' });
      const fresh = await buildExperimentResponse(c.db, await getExperimentRow(c.db, exp.id), false);
      return json({ ...r, pendingUnits: fresh.pendingUnits, replay: fresh.replay }, r.resumed ? 200 : 201);
    },
  },
  {
    method: 'POST',
    re: /^\/api\/public\/experiments\/([^/]+)\/execute$/,
    limit: { key: 'public-execute', perMinute: 90 },
    handler: async (c) => {
      const b = parse(z.object({ runId: uuid, modelRunId: uuid, scenario: z.string().max(80) }), await readJson(c.req));
      const exp = await getPublishedRow(c.db, c.params[0] as string);
      await assertPublicRun(c.db, exp, b.runId);
      const unit = await claimUnit(c.db, b.runId, b.modelRunId, b.scenario);
      return sse(async (send) => {
        await runClaimedUnit(c.db, unit, send, c.deps.unitDeps);
      }, c.req.signal);
    },
  },
  // ------------------------------------------------------------ public visitor trials: free, isolated, SIMULATED (scripted agents only)
  {
    method: 'POST',
    re: /^\/api\/public\/trials$/,
    limit: { key: 'public-trial', perMinute: 4 },
    handler: async (c) => json(await createTrial(c.db), 201),
  },
  {
    method: 'GET',
    re: /^\/api\/public\/trials\/([^/]+)$/,
    limit: { key: 'public-read', perMinute: 60 },
    handler: async (c) => json(await describeTrial(c.db, await getTrialWorkspace(c.db, c.params[0] as string))),
  },
  {
    method: 'POST',
    re: /^\/api\/public\/trials\/([^/]+)\/experiments$/,
    limit: { key: 'public-trial-experiment', perMinute: 6 },
    handler: async (c) => {
      const b = parse(z.object({ page: z.string().max(200), startLine: z.number().int(), endLine: z.number().int(), replacement: z.string().max(6000) }), await readJson(c.req));
      const ws = await getTrialWorkspace(c.db, c.params[0] as string);
      const r = await createTrialExperiment(c.db, ws, b);
      return json(r, r.reused ? 200 : 201);
    },
  },
  {
    method: 'GET',
    re: /^\/api\/public\/trials\/([^/]+)\/experiments\/([^/]+)$/,
    limit: { key: 'public-read', perMinute: 90 },
    handler: async (c) => {
      const ws = await getTrialWorkspace(c.db, c.params[0] as string);
      return json(await buildExperimentResponse(c.db, await getTrialExperiment(c.db, ws, c.params[1] as string), true));
    },
  },
  {
    method: 'POST',
    re: /^\/api\/public\/trials\/([^/]+)\/experiments\/([^/]+)\/execute$/,
    limit: { key: 'public-execute', perMinute: 90 },
    handler: async (c) => {
      const b = parse(z.object({ runId: uuid, modelRunId: uuid, scenario: z.string().max(80) }), await readJson(c.req));
      const ws = await getTrialWorkspace(c.db, c.params[0] as string);
      const exp = await getTrialExperiment(c.db, ws, c.params[1] as string);
      await assertTrialRun(c.db, exp.id, b.runId);
      const unit = await claimUnit(c.db, b.runId, b.modelRunId, b.scenario);
      return sse(async (send) => {
        await runClaimedUnit(c.db, unit, send, c.deps.unitDeps);
      }, c.req.signal);
    },
  },
  ...studyRoutes,
  { method: '*', re: /^\/api\/sandbox\/acmepay\/.*$/, limit: { key: 'sandbox', perMinute: 240 }, handler: sandboxRoute },
];

export async function handleApi(req: Request, deps: ApiDeps = {}): Promise<Response> {
  const requestId = randomUUID().slice(0, 8);
  const url = new URL(req.url);
  const started = Date.now();
  try {
    const route = routes.find((r) => (r.method === '*' || r.method === req.method) && r.re.test(url.pathname));
    if (!route) {
      if (routes.some((r) => r.re.test(url.pathname))) throw new HttpError(405, 'METHOD_NOT_ALLOWED', 'Method not allowed.');
      throw new HttpError(404, 'NOT_FOUND', 'No such API route.');
    }
    const auth = authorize(req, url.pathname);
    if (route.limit) rateLimit(`${route.limit.key}:${route.re.source}:${clientKey(req)}`, route.limit.perMinute);
    const db = deps.db ?? (await getDb().catch((e: unknown) => {
      logger.error('api.db_unavailable', { requestId, error: e as Error });
      throw new HttpError(503, 'DATABASE_UNAVAILABLE', 'The database is not reachable. Check Netlify Database configuration (NETLIFY_DB_URL) and that migrations were applied.');
    }));
    const params = (route.re.exec(url.pathname) ?? []).slice(1);
    const res = await route.handler({ req, url, params, db, actor: { name: auth.actor }, requestId, deps });
    logger.info('api.request', { requestId, method: req.method, path: url.pathname, status: res.status, ms: Date.now() - started });
    return res;
  } catch (err) {
    const res = errorResponse(err, requestId);
    logger.warn('api.error', { requestId, method: req.method, path: url.pathname, status: res.status, ms: Date.now() - started });
    return res;
  }
}
