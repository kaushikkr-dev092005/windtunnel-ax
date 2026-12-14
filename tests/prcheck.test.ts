import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { Readable } from 'node:stream';
import { createTwoFilesPatch } from 'diff';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { resetRateLimits } from '../server/api/http.ts';
import { handleApi } from '../server/api/router.ts';
import { getDb, resetDbForTests } from '../server/db/client.ts';
import { WEATHER_DOCS } from '../server/sample/weather.ts';

process.env.WT_DB = 'memory';
process.env.WT_LOG_SILENT = '1';
for (const k of ['ANTHROPIC_API_KEY', 'OPENAI_API_KEY', 'GEMINI_API_KEY', 'GOOGLE_API_KEY', 'OPENROUTER_API_KEY', 'OPENROUTER_BASE_URL', 'CONTEXT']) delete process.env[k];
const TOKEN = 'ci-admin-token-0123456789';
process.env.WT_ADMIN_TOKEN = TOKEN;

const WORKFLOW = 'examples/github-docs-check.yml';
const auth = { authorization: `Bearer ${TOKEN}` };
const call = (method: string, path: string, body?: unknown) =>
  handleApi(new Request(`http://localhost${path}`, { method, headers: { ...auth, ...(body ? { 'content-type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined }));
const j = async <T = any>(r: Response): Promise<T> => (await r.json()) as T; // eslint-disable-line @typescript-eslint/no-explicit-any

/** Serves the API over real HTTP, plus the static check script, the way a deployed site does. */
function serve(): Promise<{ server: Server; url: string }> {
  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://localhost');
    if (url.pathname === '/pr-check.mjs') {
      res.setHeader('content-type', 'text/javascript');
      res.end(readFileSync('public/pr-check.mjs'));
      return;
    }
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const body = chunks.length ? Buffer.concat(chunks) : undefined;
    const headers = new Headers();
    for (const [k, v] of Object.entries(req.headers)) if (typeof v === 'string') headers.set(k, v);
    const out = await handleApi(new Request(url, { method: req.method, headers, body: req.method === 'GET' || req.method === 'HEAD' ? undefined : body }));
    res.writeHead(out.status, Object.fromEntries(out.headers));
    if (out.body) Readable.fromWeb(out.body as never).pipe(res);
    else res.end();
  });
  server.listen(0, '127.0.0.1');
  return once(server, 'listening').then(() => ({ server, url: `http://127.0.0.1:${(server.address() as { port: number }).port}` }));
}

/** The check step of the example workflow, with its secrets and expressions filled in and shell syntax split into argv. */
function workflowCommand(values: Record<string, string>): string[] {
  const wf = parse(readFileSync(WORKFLOW, 'utf8')) as { jobs: { windtunnel: { env: Record<string, string>; steps: { name?: string; run?: string }[] } } };
  const step = wf.jobs.windtunnel.steps.find((s) => s.name === 'Check the PR against the same tasks');
  if (!step?.run) throw new Error('the example workflow has no check step');
  const line = step.run
    .replace(/\\\n/g, ' ')
    .replace(/\$\{\{\s*github\.event\.pull_request\.number\s*\}\}/g, '7')
    .replace(/\$\{\{\s*github\.sha\s*\}\}/g, values.sha ?? 'abc123')
    .replace(/\$(WT_[A-Z_0-9]+)/g, (_, name: string) => values[name] ?? '');
  const argv = [...line.matchAll(/"([^"]*)"|(\S+)/g)].map((m) => m[1] ?? m[2] ?? '');
  expect(argv.slice(0, 2)).toEqual(['node', 'pr-check.mjs']);
  return argv.slice(2);
}

async function runCli(args: string[], env: Record<string, string> = {}): Promise<{ code: number | null; out: string; err: string }> {
  const child = spawn(process.execPath, ['public/pr-check.mjs', ...args], { env: { ...process.env, ...env } });
  let out = '';
  let err = '';
  child.stdout.on('data', (d) => (out += d));
  child.stderr.on('data', (d) => (err += d));
  const [code] = (await once(child, 'close')) as [number | null];
  return { code, out, err };
}

let site: { server: Server; url: string };
let weatherVersion = '';
let weatherWorkspace = '';
let fixedVersion = '';

const FIXED = readFileSync('examples/weather-docs-pr.diff', 'utf8');

beforeAll(async () => {
  await getDb();
  resetRateLimits();
  site = await serve();
  const w = await j(await call('POST', '/api/demo/weather'));
  weatherVersion = w.versionId;
  weatherWorkspace = w.workspaceId;
}, 60_000);
afterAll(async () => {
  site?.server.close();
  delete process.env.WT_ADMIN_TOKEN;
  await resetDbForTests();
});

describe('docs PR check on a team\'s own API (weather project)', () => {
  it('resolves tasks from the selected documentation version, not the global AcmePay list', async () => {
    const weather = await j(await call('GET', `/api/versions/${weatherVersion}/scenarios`));
    expect(weather).toMatchObject({ contractKind: 'custom', scenarios: [{ slug: 'custom-task' }] });
    const seed = await j(await call('POST', '/api/demo/seed'));
    const acme = await j(await call('GET', `/api/versions/${seed.versionId}/scenarios`));
    expect(acme.contractKind).toBe('acmepay');
    expect(acme.scenarios.length).toBeGreaterThanOrEqual(4);
    expect(acme.scenarios.some((s: { slug: string }) => s.slug === 'custom-task')).toBe(false);
  });

  it('the example workflow, run as written, checks the weather PR without naming a scenario', async () => {
    const argv = workflowCommand({ WT_URL: site.url, WT_VERSION_ID: weatherVersion });
    expect(argv).not.toContain('--scenarios');
    const diffIndex = argv.indexOf('--diff');
    argv[diffIndex + 1] = 'examples/weather-docs-pr.diff';
    const { code, out, err } = await runCli(argv.filter((a) => a !== '--out' && a !== 'report.md'), { WT_ADMIN_TOKEN: TOKEN });
    expect(code, err + out).toBe(0);
    expect(out).toContain('WindTunnel AX');
    expect(out).toMatch(/custom-task|Skyline|forecast/i);
    expect(out).toMatch(/improved/i);
    expect(err).not.toMatch(/regressed/);
  }, 120_000);

  it('exits 1 when a docs PR regresses the weather task', async () => {
    // Save the repaired docs as their own version, then propose the reverse change.
    const fixedDocs = WEATHER_DOCS
      .replace('Send your API key as a bearer token in the `Authorization` header.', 'Send your API key in the `X-Skyline-Key` header.')
      .replaceAll('-H "Authorization: Bearer YOUR_KEY"', '-H "X-Skyline-Key: YOUR_KEY"')
      .replaceAll('/v1/forecasts/', '/v1/forecast/')
      .replace('| `unit` | string | Recommended |', '| `units` | string | Yes |')
      .replace('?unit=metric', '?units=metric');
    const ing = await j(await call('POST', '/api/ingest', { workspaceId: weatherWorkspace, name: 'Skyline Weather API (DEMO)', inputs: [{ kind: 'file', name: 'skyline-weather-docs.md', content: fixedDocs }] }));
    fixedVersion = ing.versionId;
    expect(fixedVersion).not.toBe(weatherVersion);
    const reverse = createTwoFilesPatch('a/docs/skyline-weather-docs.md', 'b/docs/skyline-weather-docs.md', fixedDocs, WEATHER_DOCS, '', '', { context: 3 }).replace(/^=+\n/, '');
    const dir = (await import('node:fs')).mkdtempSync('wt-pr-');
    const file = `${dir}/reverse.diff`;
    (await import('node:fs')).writeFileSync(file, reverse);
    try {
      const argv = workflowCommand({ WT_URL: site.url, WT_VERSION_ID: fixedVersion, sha: 'regress' });
      argv[argv.indexOf('--diff') + 1] = file;
      const { code, err, out } = await runCli(argv.filter((a) => a !== '--out' && a !== 'report.md'), { WT_ADMIN_TOKEN: TOKEN });
      expect(code, err + out).toBe(1);
      expect(err).toMatch(/regressed/);
    } finally {
      (await import('node:fs')).rmSync(dir, { recursive: true, force: true });
    }
  }, 120_000);

  it('opt-in strict verification: the weather PR is fully verified (exit 0) and the report shows the verification column', async () => {
    const argv = workflowCommand({ WT_URL: site.url, WT_VERSION_ID: weatherVersion, sha: 'strict' });
    argv[argv.indexOf('--diff') + 1] = 'examples/weather-docs-pr.diff';
    const { code, out, err } = await runCli([...argv.filter((a) => a !== '--out' && a !== 'report.md'), '--strict-verification'], { WT_ADMIN_TOKEN: TOKEN });
    expect(code, err + out).toBe(0);
    expect(out).toContain('| Verification |');
  }, 120_000);

  it('strict verification: a head-side false pass exits 1, an unverifiable attempt exits 2, and failure wins', async () => {
    const trace = (over: Record<string, unknown>) => ({ metricId: 'm', runId: 'r', attempt: 1, origin: 'owner', status: 'DONE', outcome: 'PASS', requestCount: 1, latencyMs: 0, inputTokens: 0, outputTokens: 0, completedAt: null, finalAnswer: null, assumptions: [], error: null, assertions: [], calls: [], findings: [], ...over });
    const view = (head: Record<string, unknown>[]) => ({
      experiment: { id: 'e', models: [{ key: 'doc-follower' }], scenarios: [{ slug: 's' }], attempts: 1 },
      rows: [{ modelKey: 'doc-follower', scenario: 's', verdict: 'NO_DIFFERENCE', pairs: 1, excludedPairs: 0, unresolvedPairs: 0, newSideEffectPairs: 0 }],
      cells: [{ variant: 'base', modelKey: 'doc-follower', scenario: 's', traces: [trace({ verification: 'VERIFIED', effectiveOutcome: 'PASS' })] }, ...head.map((h) => ({ variant: 'head', modelKey: 'doc-follower', scenario: 's', traces: [trace(h)] }))],
      pendingUnits: [],
    });
    const serveView = async (v: unknown) => {
      const s = createServer((req, res) => res.end(req.method === 'POST' ? JSON.stringify({ id: 'e' }) : req.url?.endsWith('.md') ? 'report' : JSON.stringify(v)));
      s.listen(0, '127.0.0.1');
      await once(s, 'listening');
      return { s, url: `http://127.0.0.1:${(s.address() as { port: number }).port}` };
    };
    const cases: [Record<string, unknown>[], number][] = [
      [[{ verification: 'VIOLATED', falsePass: true, effectiveOutcome: 'FAIL' }], 1],
      [[{ verification: 'INSUFFICIENT_EVIDENCE', effectiveOutcome: 'PASS' }], 2],
      [[{ verification: 'VIOLATED', falsePass: true }, { verification: 'INSUFFICIENT_EVIDENCE' }], 1],
      [[{ verification: 'VERIFIED', effectiveOutcome: 'PASS' }], 0],
    ];
    for (const [head, expected] of cases) {
      const { s, url } = await serveView(view(head));
      try {
        const r = await runCli(['--url', url, '--version', weatherVersion, '--diff', 'examples/weather-docs-pr.diff', '--scenarios', 's', '--strict-verification']);
        expect(r.code, JSON.stringify(head) + r.err).toBe(expected);
        // Without the flag, the existing exit behaviour is unchanged.
        expect((await runCli(['--url', url, '--version', weatherVersion, '--diff', 'examples/weather-docs-pr.diff', '--scenarios', 's'])).code).toBe(0);
      } finally {
        s.close();
      }
    }
  }, 60_000);
  it('exits 2 with a clear message when the version has no contract and no scenarios are named', async () => {
    const ing = await j(await call('POST', '/api/ingest', { name: 'No contract', inputs: [{ kind: 'paste', content: WEATHER_DOCS }] }));
    const { code, err } = await runCli(['--url', site.url, '--version', ing.versionId, '--diff', 'examples/weather-docs-pr.diff'], { WT_ADMIN_TOKEN: TOKEN });
    expect(code).toBe(2);
    expect(err).toMatch(/no API contract/);
  }, 60_000);

  it('the example pins a script the site really serves', async () => {
    const wf = parse(readFileSync(WORKFLOW, 'utf8')) as { jobs: { windtunnel: { env: Record<string, string> } } };
    const pin = wf.jobs.windtunnel.env.WT_PR_CHECK_SHA256;
    const served = Buffer.from(await (await fetch(`${site.url}/pr-check.mjs`)).arrayBuffer());
    expect(createHash('sha256').update(served).digest('hex')).toBe(pin);
    expect(readFileSync(WORKFLOW, 'utf8')).not.toContain('<your-org>');
    expect(FIXED).toContain('skyline-weather-docs.md');
  });
});
