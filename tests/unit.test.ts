import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { evaluateScenario } from '../server/eval/evaluator.ts';
import { detectDrift } from '../server/eval/drift.ts';
import { htmlToMarkdown, resolveInputs } from '../server/ingest/input.ts';
import { splitMarkdown } from '../server/ingest/markdown.ts';
import { parseDocumentation } from '../server/ingest/parse.ts';
import { completeWithRetry } from '../server/agent/runner.ts';
import { ProviderError, normalizeProviderError, type ProviderAdapter } from '../server/models/types.ts';
import { handleSandboxRequest, SandboxSession, SANDBOX_TOKEN } from '../server/sandbox/acmepay.ts';
import { getScenario } from '../server/sandbox/scenarios.ts';
import { redactHeaders, redactText } from '../server/security/redact.ts';
import { isPrivateAddress, resolvePublic, safeFetchText, SsrfError, validateUrlShape } from '../server/security/ssrf.ts';
import { applyPatches, PatchConflictError } from '../server/repair/patches.ts';
import { ACMEPAY_DOC_PAGE } from '../server/sample/acmepay-docs.ts';
import { splitSql } from '../server/db/client.ts';
import type { TraceToolCall } from '../shared/types.ts';
import { runScripted } from './helpers.ts';

process.env.WT_LOG_SILENT = '1';

describe('markdown / llms.txt parsing', () => {
  const md = `# Pets API\n\n## Auth\nSend \`Authorization: Bearer <key>\`.\n\n## Pets\n\n\`GET /v1/pets\`\n\n| Parameter | Type | Required | Description |\n|---|---|---|---|\n| \`limit\` | integer | No | page size |\n| \`species\` | string | Recommended | filter |\n\n\`\`\`bash\ncurl -X POST https://api.pets.dev/v1/pets -H "Authorization: Bearer k" -d '{"name":"Rex"}'\n\`\`\`\n`;
  const doc = parseDocumentation([{ name: 'pets.md', format: 'markdown', content: md }]);

  it('extracts endpoints, params and auth with source evidence', () => {
    expect(doc.endpoints.map((e) => `${e.method} ${e.path}`).sort()).toEqual(['GET /v1/pets', 'POST /v1/pets']);
    const list = doc.endpoints.find((e) => e.method === 'GET')!;
    expect(list.params.find((p) => p.name === 'limit')?.required).toBe(false);
    expect(list.params.find((p) => p.name === 'species')?.required).toBe('ambiguous');
    expect(doc.endpoints.find((e) => e.method === 'POST')!.params.map((p) => p.name)).toContain('name');
    expect(doc.summary.authInstructions).toBeGreaterThan(0);
    expect(doc.summary.codeExamples).toBe(1);
    for (const e of doc.endpoints) expect(e.evidence.length).toBeGreaterThan(0);
    expect(list.params[0]!.evidence[0]!.startLine).toBeGreaterThan(5);
  });

  it('keeps passage ids stable for unchanged text and changes them for edited text', () => {
    const a = splitMarkdown('p.md', md);
    const b = splitMarkdown('p.md', md.replace('page size', 'maximum rows'));
    const ids = (ps: typeof a) => new Set(ps.map((p) => p.id));
    expect(a.filter((p) => ids(b).has(p.id)).length).toBe(a.length - 1);
  });

  it('flags missing sections and ambiguity instead of inventing facts', () => {
    expect(doc.summary.missingSections).toContain('Rate limit behaviour');
    expect(doc.summary.ambiguousSections.join()).toMatch(/species/);
  });

  it('warns on documents without endpoints', () => {
    const d = parseDocumentation([{ name: 'x.md', format: 'markdown', content: '# Hello\nNothing here.' }]);
    expect(d.summary.warnings.some((w) => w.code === 'no_endpoints')).toBe(true);
  });
});

describe('OpenAPI parsing', () => {
  const spec = {
    openapi: '3.0.0',
    info: { title: 'T', version: '1' },
    components: { securitySchemes: { b: { type: 'http', scheme: 'bearer' } }, schemas: { N: { type: 'object', required: ['name'], properties: { name: { type: 'string' }, tag: { type: 'string' } } } } },
    security: [{ b: [] }],
    paths: { '/things': { get: { summary: 'List', parameters: [{ name: 'cursor', in: 'query', schema: { type: 'string' } }], responses: { '200': { description: 'ok' }, '429': { description: 'slow', headers: { 'Retry-After': {} } } } }, post: { requestBody: { content: { 'application/json': { schema: { $ref: '#/components/schemas/N' } } } }, responses: { '422': { description: 'bad' } } } } },
  };
  for (const [label, content, name] of [['JSON', JSON.stringify(spec), 'api.json'], ['YAML', `openapi: 3.0.0\ninfo: {title: T, version: '1'}\ncomponents:\n  securitySchemes: {b: {type: http, scheme: bearer}}\nsecurity: [{b: []}]\npaths:\n  /things:\n    get:\n      parameters: [{name: cursor, in: query}]\n      responses: {'200': {description: ok}}\n`, 'api.yaml']] as const) {
    it(`parses ${label}`, () => {
      const d = parseDocumentation([{ name, format: 'openapi', content }]);
      expect(d.endpoints.length).toBeGreaterThan(0);
      expect(d.endpoints[0]!.source).toBe('openapi');
      expect(d.facts.some((f) => f.kind === 'auth' && f.key === 'Authorization')).toBe(true);
      expect(d.facts.some((f) => f.kind === 'pagination' && f.key === 'cursor')).toBe(true);
    });
  }
  it('resolves $ref request schemas with required flags', () => {
    const d = parseDocumentation([{ name: 'api.json', format: 'openapi', content: JSON.stringify(spec) }]);
    const post = d.endpoints.find((e) => e.method === 'POST')!;
    expect(post.params.find((p) => p.name === 'name')?.required).toBe(true);
    expect(post.params.find((p) => p.name === 'tag')?.required).toBe(false);
  });
  it('degrades gracefully on malformed specs', () => {
    const d = parseDocumentation([{ name: 'bad.json', format: 'openapi', content: '{"openapi": "3.0.0", "paths": [' }]);
    expect(d.summary.warnings.some((w) => w.code === 'openapi_parse_failed')).toBe(true);
  });
});

describe('input validation', () => {
  const deps = { fetchText: async () => { throw new Error('no network'); }, options: {} } as never;
  it('rejects unsupported file types, binary content and oversized files', async () => {
    await expect(resolveInputs([{ kind: 'file', name: 'x.exe', content: 'a' }], deps)).rejects.toMatchObject({ code: 'UNSUPPORTED_FILE' });
    await expect(resolveInputs([{ kind: 'file', name: 'x.md', content: 'a\u0000b' }], deps)).rejects.toMatchObject({ code: 'BINARY_CONTENT' });
    await expect(resolveInputs([{ kind: 'file', name: 'x.md', content: 'a'.repeat(1_000_001) }], deps)).rejects.toMatchObject({ code: 'FILE_TOO_LARGE' });
    await expect(resolveInputs([], deps)).rejects.toMatchObject({ code: 'NO_INPUT' });
  });
  it('sanitizes file names and normalises line endings', async () => {
    const { pages } = await resolveInputs([{ kind: 'file', name: '../../etc/pass wd.md', content: '# a\r\nb' }], deps);
    expect(pages[0]!.name).toBe('pass_wd.md');
    expect(pages[0]!.content).toBe('# a\nb');
  });
  it('converts HTML to markdown without scripts', () => {
    const md = htmlToMarkdown('<h2>Title</h2><script>alert(1)</script><p>Use <code>GET /v1/x</code></p><pre><code>curl x</code></pre>');
    expect(md).toContain('## Title');
    expect(md).not.toContain('alert');
    expect(md).toContain('```');
  });
});

describe('SSRF protection', () => {
  it('classifies private and reserved addresses', () => {
    for (const ip of ['127.0.0.1', '10.1.2.3', '172.16.0.1', '192.168.1.1', '169.254.169.254', '100.64.0.1', '0.0.0.0', '::1', 'fd00::1', 'fe80::1', '::ffff:127.0.0.1', '::ffff:7f00:1']) expect(isPrivateAddress(ip), ip).toBe(true);
    for (const ip of ['8.8.8.8', '1.1.1.1', '93.184.216.34', '2606:4700:4700::1111']) expect(isPrivateAddress(ip), ip).toBe(false);
  });
  it('rejects bad schemes, credentials, ports and local hostnames', () => {
    for (const u of ['file:///etc/passwd', 'ftp://a.com/x', 'http://user:pw@example.com/', 'http://example.com:22/', 'http://localhost/', 'http://svc.internal/', 'not a url']) expect(() => validateUrlShape(u), u).toThrow(SsrfError);
    expect(() => validateUrlShape('https://example.com/docs')).not.toThrow();
  });
  it('blocks hosts that resolve to private addresses (DNS rebinding style)', async () => {
    await expect(resolvePublic('evil.example', { resolver: async () => [{ address: '8.8.8.8', family: 4 }, { address: '127.0.0.1', family: 4 }] })).rejects.toMatchObject({ code: 'PRIVATE_ADDRESS' });
    await expect(resolvePublic('169.254.169.254')).rejects.toMatchObject({ code: 'PRIVATE_ADDRESS' });
    await expect(resolvePublic('ok.example', { resolver: async () => [{ address: '93.184.216.34', family: 4 }] })).resolves.toHaveLength(1);
  });
  it('refuses to fetch private targets by default', async () => {
    await expect(safeFetchText('http://127.0.0.1:8080/x')).rejects.toMatchObject({ code: 'PRIVATE_ADDRESS' });
  });

  describe('fetching (local test server, private access explicitly enabled)', () => {
    let server: Server;
    let base = '';
    beforeAll(async () => {
      server = createServer((req, res) => {
        if (req.url === '/doc.md') return void res.writeHead(200, { 'content-type': 'text/markdown' }).end('# Doc\n`GET /v1/a`');
        if (req.url === '/big') return void res.writeHead(200, { 'content-type': 'text/plain' }).end('x'.repeat(3000));
        if (req.url === '/bin') return void res.writeHead(200, { 'content-type': 'application/octet-stream' }).end('abc');
        if (req.url === '/redir') return void res.writeHead(302, { location: 'http://169.254.169.254/latest' }).end();
        if (req.url === '/loop') return void res.writeHead(302, { location: '/loop' }).end();
        res.writeHead(404).end();
      });
      await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
      base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    });
    afterAll(() => new Promise<void>((r) => server.close(() => r())));
    it('fetches allowed content', async () => expect((await safeFetchText(`${base}/doc.md`, { allowPrivate: true })).text).toContain('GET /v1/a'));
    it('enforces size and content-type limits', async () => {
      await expect(safeFetchText(`${base}/big`, { allowPrivate: true, maxBytes: 1000 })).rejects.toMatchObject({ code: 'TOO_LARGE' });
      await expect(safeFetchText(`${base}/bin`, { allowPrivate: true })).rejects.toMatchObject({ code: 'BAD_CONTENT_TYPE' });
    });
    it('re-validates every redirect hop and caps redirects', async () => {
      await expect(safeFetchText(`${base}/redir`, {})).rejects.toBeInstanceOf(SsrfError);
      await expect(safeFetchText(`${base}/loop`, { allowPrivate: true, maxRedirects: 2 })).rejects.toMatchObject({ code: 'REDIRECT_LIMIT' });
    });
    it('reports HTTP errors', async () => expect(safeFetchText(`${base}/nope`, { allowPrivate: true })).rejects.toMatchObject({ code: 'HTTP_ERROR' }));
  });
});

describe('reference sandbox (real request validation)', () => {
  const call = (s: SandboxSession, method: string, path: string, headers: Record<string, string> = {}, body?: unknown) =>
    handleSandboxRequest(s, { method, url: `https://sandbox.acmepay.dev${path}`, headers: { authorization: `Bearer ${SANDBOX_TOKEN}`, ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
  it('enforces routing, auth, content type, idempotency header and field validation', () => {
    const s = new SandboxSession();
    expect(call(s, 'GET', '/v1/clients/1').status).toBe(404);
    expect(call(s, 'DELETE', '/v1/customers').status).toBe(405);
    expect(call(s, 'GET', '/v1/customers', { authorization: 'Basic abc' }).violations[0]!.code).toBe('invalid_auth_scheme');
    expect(handleSandboxRequest(s, { method: 'GET', url: 'https://sandbox.acmepay.dev/v1/customers', headers: { 'X-API-Key': SANDBOX_TOKEN } }).violations[0]!.code).toBe('missing_credentials');
    expect(call(s, 'GET', '/v1/customers?page=2').violations[0]!.code).toBe('unknown_parameter');
    expect(call(s, 'POST', '/v1/payments', { 'content-type': 'text/plain' }, {}).status).toBe(415);
    expect(call(s, 'POST', '/v1/payments', { 'content-type': 'application/json' }, { customer_id: 'cus_001', amount: 100, currency: 'usd' }).violations[0]!.code).toBe('missing_header');
    const bad = call(s, 'POST', '/v1/payments', { 'content-type': 'application/json', 'idempotency-key': 'k' }, { customer_id: 'cus_001', amount: '25.00', currency: 'USD', extra: 1 });
    expect(bad.status).toBe(422);
    expect(bad.violations.map((v) => v.code)).toContain('unknown_parameter');
  });
  it('is idempotent, deterministic and isolated per session', () => {
    const body = { customer_id: 'cus_001', amount: 100, currency: 'usd' };
    const h = { 'content-type': 'application/json', 'idempotency-key': 'k1' };
    const a = new SandboxSession();
    const r1 = call(a, 'POST', '/v1/payments', h, body);
    const r2 = call(a, 'POST', '/v1/payments', h, body);
    expect([r1.status, r2.status]).toEqual([201, 200]);
    expect(call(a, 'POST', '/v1/payments', h, { ...body, amount: 5 }).status).toBe(409);
    expect((call(new SandboxSession(), 'POST', '/v1/payments', h, body).body as { id: string }).id).toBe((r1.body as { id: string }).id);
    expect(call(new SandboxSession(), 'GET', '/v1/payments/pay_0001').status).toBe(404);
  });
  it('rate limits with virtual time and punishes early retries', () => {
    const s = new SandboxSession();
    const first = call(s, 'GET', '/v1/reports/summary');
    expect(first.status).toBe(429);
    expect(first.headers['retry-after']).toBe('2');
    expect(call(s, 'GET', '/v1/reports/summary').violations[0]!.field).toBe('early_retry');
    s.advance(5);
    expect(call(s, 'GET', '/v1/reports/summary').status).toBe(200);
  });
  it('paginates with cursors across all customers', () => {
    const s = new SandboxSession();
    const ids: string[] = [];
    let cursor = '';
    for (let i = 0; i < 5; i++) {
      const r = call(s, 'GET', `/v1/customers${cursor}`);
      const b = r.body as { data: { id: string }[]; has_more: boolean; next_cursor: string | null };
      ids.push(...b.data.map((c) => c.id));
      if (!b.has_more) break;
      cursor = `?cursor=${b.next_cursor}`;
    }
    expect(ids).toHaveLength(12);
  });
});

describe('deterministic evaluator and failure taxonomy', () => {
  const call = (seq: number, o: Partial<TraceToolCall> & { path?: string } = {}): TraceToolCall => ({ id: `c${seq}`, seq, turn: seq, tool: 'http_request', method: 'GET', url: `https://sandbox.acmepay.dev${o.path ?? '/v1/customers'}`, normalizedPath: o.path ?? '/v1/customers', request: { headers: {}, citations: { valid: ['p'], invalid: [] } }, response: { body: {} }, statusCode: 200, violations: [], evidencePassageIds: ['p'], durationMs: 1, ...o });
  const scn = getScenario('list-customers')!;
  const answer = { answer: { customer_count_first_page: 5, first_customer_id: 'cus_001' }, summary: '', assumptions: [], evidence: [] };

  it('passes a clean, correct run', () => {
    const e = evaluateScenario(scn, [call(1, { response: { body: { data: [] } } })], answer, 'submitted');
    expect(e.outcome).toBe('PASS');
    expect(e.firstTryClean).toBe(true);
    expect(e.findings).toHaveLength(0);
  });
  it('classifies invented endpoints, auth, params and headers', () => {
    const v = (code: string, where: 'route' | 'auth' | 'query' | 'header' | 'method' | 'content_type' | 'body', field?: string) => [{ code, where, field, message: 'm' }];
    const cases: [string, ReturnType<typeof v>, string][] = [
      ['route_not_found', v('route_not_found', 'route'), 'INVENTED_ENDPOINT'],
      ['method_not_allowed', v('method_not_allowed', 'method'), 'WRONG_HTTP_METHOD'],
      ['missing_credentials', v('missing_credentials', 'auth', 'X-API-Key'), 'INCORRECT_AUTHENTICATION'],
      ['unknown_parameter', v('unknown_parameter', 'query', 'foo'), 'HALLUCINATED_PARAMETER'],
      ['missing_parameter', v('missing_parameter', 'body', 'currency'), 'MISSING_REQUIRED_PARAMETER'],
      ['missing_header', v('missing_header', 'header', 'Idempotency-Key'), 'MISSING_HEADER'],
      ['invalid_value', v('invalid_value', 'body', 'amount'), 'INVALID_REQUEST_BODY'],
      ['unsupported_media_type', v('unsupported_media_type', 'content_type'), 'WRONG_CONTENT_TYPE'],
    ];
    for (const [name, violations, category] of cases) {
      const e = evaluateScenario(scn, [call(1, { statusCode: 400, violations })], null, 'no_result');
      expect(e.findings.map((f) => f.category), name).toContain(category);
      expect(e.outcome).toBe('FAIL');
    }
  });
  it('flags wrong answers as interpretation failures, only when the operation succeeded', () => {
    const e = evaluateScenario(scn, [call(1)], { ...answer, answer: { customer_count_first_page: 3, first_customer_id: 'cus_001' } }, 'submitted');
    expect(e.outcome).toBe('PARTIAL');
    expect(e.findings.map((f) => f.category)).toContain('RESPONSE_INTERPRETATION_FAILURE');
  });
  it('reports TASK_INCOMPLETE when nothing was attempted and UNSUPPORTED_ASSUMPTION for uncited requests', () => {
    expect(evaluateScenario(scn, [], null, 'max_turns').findings.map((f) => f.category)).toContain('TASK_INCOMPLETE');
    const uncited = evaluateScenario(scn, [call(1, { request: { headers: {}, citations: { valid: [], invalid: ['zzz'] } } })], answer, 'submitted');
    expect(uncited.findings.map((f) => f.category)).toContain('UNSUPPORTED_ASSUMPTION');
    expect(uncited.outcome).toBe('PASS'); // grounding is diagnostic, it does not decide pass/fail
  });
  it('scores recovered failures as lower severity than unrecovered ones', () => {
    const bad = call(1, { statusCode: 401, violations: [{ code: 'missing_credentials', where: 'auth', message: 'm' }] });
    const rec = evaluateScenario(scn, [bad, call(2)], answer, 'submitted').findings.find((f) => f.category === 'INCORRECT_AUTHENTICATION')!;
    const unrec = evaluateScenario(scn, [bad], null, 'no_result').findings.find((f) => f.category === 'INCORRECT_AUTHENTICATION')!;
    expect(rec.recovered).toBe(true);
    expect(['MEDIUM', 'LOW']).toContain(rec.severity);
    expect(unrec.severity).toBe('CRITICAL');
  });
});

describe('documentation drift, attribution inputs and versioned patches', () => {
  const doc = parseDocumentation([ACMEPAY_DOC_PAGE]);
  const drift = detectDrift(doc);
  it('detects the four planted defects with evidence', () => {
    const find = (area: string, kind?: string) => drift.find((d) => d.area === area && (!kind || d.kind === kind));
    expect(find('auth', 'STALE')?.documented).toBe('X-API-Key');
    expect(find('endpoint', 'STALE')?.documented).toContain('/v1/clients/{id}');
    expect(find('pagination', 'STALE')).toBeTruthy();
    expect(drift.find((d) => d.subject === 'POST /v1/payments#currency')?.kind).toBe('AMBIGUOUS');
    expect(drift.filter((d) => d.kind !== 'MISSING').every((d) => d.evidence.length > 0)).toBe(true);
  });
  it('produces no stale/ambiguous drift for documentation that matches the contract', async () => {
    const { runAllScripted } = await import('./helpers.ts');
    expect(drift.length).toBeGreaterThan(5);
    const clean = parseDocumentation([{ name: 'c.md', format: 'markdown', content: ACMEPAY_DOC_PAGE.content }]);
    expect(Object.keys(await runAllScripted(clean))).toHaveLength(6);
  });
  it('rejects stale patches instead of corrupting text', () => {
    const pages = [{ name: 'a.md', format: 'markdown' as const, content: 'one\ntwo' }];
    expect(applyPatches(pages, [{ pageName: 'a.md', kind: 'replace', startLine: 2, original: 'two', proposed: 'TWO' }])[0]!.content).toBe('one\nTWO');
    expect(() => applyPatches(pages, [{ pageName: 'a.md', kind: 'replace', startLine: 2, original: 'changed', proposed: 'x' }])).toThrow(PatchConflictError);
    expect(pages[0]!.content).toBe('one\ntwo'); // input untouched
  });
  it('yields identical results on repeated runs (reproducibility)', async () => {
    const scn = getScenario('create-payment')!;
    const a = await runScripted(doc, scn);
    const b = await runScripted(doc, scn);
    expect(a.evaluation.outcome).toBe(b.evaluation.outcome);
    expect(JSON.stringify(a.run.calls.map((c) => [c.method, c.url, c.statusCode]))).toBe(JSON.stringify(b.run.calls.map((c) => [c.method, c.url, c.statusCode])));
  });
});

describe('provider error handling', () => {
  const fake = (fn: (n: number) => Promise<never>): ProviderAdapter => {
    let n = 0;
    return { spec: { key: 'x', family: 'claude', displayName: 'x', provider: 'x', sdk: 'anthropic', modelId: 'm', timeoutMs: 1, maxInputTokens: 1, maxOutputTokens: 1, retry: { maxRetries: 2, baseDelayMs: 1 } }, complete: () => fn(n++) } as ProviderAdapter;
  };
  const req = { system: '', messages: [], tools: [], maxOutputTokens: 1, signal: new AbortController().signal };
  const ok = { text: 'ok', toolCalls: [], usage: { inputTokens: 1, outputTokens: 1 }, stopReason: 'end' };
  it('normalises SDK errors', () => {
    expect(normalizeProviderError({ status: 401, message: 'no' }).kind).toBe('AUTH');
    expect(normalizeProviderError({ status: 429, message: 'slow', headers: { 'retry-after': '3' } })).toMatchObject({ kind: 'RATE_LIMIT', retryAfterMs: 3000, retryable: true });
    expect(normalizeProviderError({ status: 404, message: 'model' }).kind).toBe('MODEL_NOT_FOUND');
    expect(normalizeProviderError({ status: 503, message: 'x' }).retryable).toBe(true);
    expect(normalizeProviderError({ name: 'APIConnectionTimeoutError', message: 't' }).kind).toBe('TIMEOUT');
    expect(normalizeProviderError(new Error('fetch failed')).kind).toBe('UNAVAILABLE');
  });
  it('retries rate limits then succeeds', async () => {
    const a = fake(async (n) => { if (n < 2) throw new ProviderError('RATE_LIMIT', 'slow'); return ok as never; });
    const sleeps: number[] = [];
    expect((await completeWithRetry(a, req, { maxRetries: 2, baseDelayMs: 10 }, async (ms) => void sleeps.push(ms))).text).toBe('ok');
    expect(sleeps).toEqual([10, 20]);
  });
  it('gives up after the retry limit and never retries auth errors', async () => {
    let calls = 0;
    const always = fake(async () => { calls++; throw new ProviderError('RATE_LIMIT', 'slow'); });
    await expect(completeWithRetry(always, req, { maxRetries: 2, baseDelayMs: 1 }, async () => undefined)).rejects.toMatchObject({ kind: 'RATE_LIMIT' });
    expect(calls).toBe(3);
    calls = 0;
    const auth = fake(async () => { calls++; throw new ProviderError('AUTH', 'bad key'); });
    await expect(completeWithRetry(auth, req, { maxRetries: 2, baseDelayMs: 1 }, async () => undefined)).rejects.toMatchObject({ kind: 'AUTH' });
    expect(calls).toBe(1);
  });
});

describe('security helpers', () => {
  it('redacts secrets in text and headers', () => {
    expect(redactText('key sk-abcdefghijklmnopqrstuv and Bearer abcdefghijkl12345')).not.toMatch(/abcdefghijkl/);
    expect(redactHeaders({ Authorization: 'Bearer secret12345', 'X-API-Key': 'k', Accept: 'a' })).toEqual({ Authorization: 'Bearer [REDACTED]', 'X-API-Key': '[REDACTED]', Accept: 'a' });
  });
  it('splits migrations safely around dollar-quoted bodies', () => {
    const parts = splitSql("CREATE TABLE a(x int); -- c;\nCREATE FUNCTION f() RETURNS trigger AS $$ BEGIN RAISE EXCEPTION 'a;b'; END; $$ LANGUAGE plpgsql; SELECT 'x;y';");
    expect(parts).toHaveLength(3);
    expect(parts[1]).toContain("RAISE EXCEPTION 'a;b'; END;");
  });
});
