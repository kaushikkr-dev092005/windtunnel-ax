/**
 * Controlled execution layer. Every API operation an agent performs goes through here:
 * input validation, host allow-listing (sandbox only), secret redaction, request recording.
 * Model output is never executed as code or shell; it is parsed as data for one HTTP tool.
 */
import type { TraceToolCall, Violation } from '../../shared/types.ts';
import { redactHeaders, redactText, redactValue } from '../security/redact.ts';
import { truncate } from '../util.ts';
import type { Sandbox } from './index.ts';

const METHODS = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE']);
const FORBIDDEN_HEADERS = new Set(['host', 'content-length', 'connection', 'transfer-encoding', 'cookie']);
const MAX_BODY = 20_000;
const MAX_RESPONSE_FOR_AGENT = 6_000;

export interface HttpToolArgs {
  method?: unknown;
  url?: unknown;
  headers?: unknown;
  query?: unknown;
  json_body?: unknown;
  raw_body?: unknown;
  evidence?: unknown;
}

export interface ToolExecution {
  trace: Omit<TraceToolCall, 'id' | 'seq' | 'turn'>;
  /** What the agent sees. Bounded in size. */
  agentView: string;
  isError: boolean;
}

function blocked(code: string, message: string, args: HttpToolArgs, violation: Violation | null, started: number): ToolExecution {
  const response = { error: { code, message } };
  return {
    trace: {
      tool: 'http_request',
      method: typeof args.method === 'string' ? args.method.toUpperCase() : undefined,
      url: typeof args.url === 'string' ? truncate(args.url, 300) : undefined,
      normalizedPath: undefined,
      request: redactValue({ method: args.method, url: args.url }) as Record<string, unknown>,
      response,
      statusCode: 0,
      violations: violation ? [violation] : [],
      evidencePassageIds: [],
      durationMs: Math.round(performance.now() - started),
    },
    agentView: JSON.stringify({ status: 0, ...response }),
    isError: true,
  };
}

export function executeHttpTool(session: Sandbox, args: HttpToolArgs, validPassageIds: ReadonlySet<string>): ToolExecution {
  const started = performance.now();
  const method = typeof args.method === 'string' ? args.method.toUpperCase() : '';
  if (!METHODS.has(method)) return blocked('invalid_tool_input', 'method must be one of GET, POST, PUT, PATCH, DELETE', args, null, started);
  if (typeof args.url !== 'string' || args.url.length === 0 || args.url.length > 2048) return blocked('invalid_tool_input', 'url must be a non-empty string (max 2048 chars)', args, null, started);

  let target: URL;
  try {
    target = new URL(args.url.startsWith('/') ? `https://${session.host}${args.url}` : args.url);
  } catch {
    return blocked('invalid_tool_input', 'url is not a valid URL', args, null, started);
  }
  if (!/^https?:$/.test(target.protocol) || target.hostname !== session.host) {
    return blocked(
      'blocked_by_policy',
      `Requests are only permitted to the sandbox host ${session.host}. "${target.hostname}" is outside the sandbox and was not contacted.`,
      args,
      { code: 'blocked_host', where: 'route', field: target.hostname, message: `host ${target.hostname} is not the sandbox host` },
      started,
    );
  }
  target.protocol = 'https:';

  if (args.query && typeof args.query === 'object' && !Array.isArray(args.query)) {
    for (const [k, v] of Object.entries(args.query as Record<string, unknown>)) {
      if (v === null || v === undefined) continue;
      if (['string', 'number', 'boolean'].includes(typeof v)) target.searchParams.set(k, String(v));
    }
  }

  const headers: Record<string, string> = {};
  if (args.headers && typeof args.headers === 'object' && !Array.isArray(args.headers)) {
    const entries = Object.entries(args.headers as Record<string, unknown>).slice(0, 30);
    for (const [k, v] of entries) {
      if (typeof v !== 'string' || v.length > 2048 || !/^[A-Za-z0-9-]+$/.test(k) || FORBIDDEN_HEADERS.has(k.toLowerCase())) continue;
      headers[k] = v;
    }
  }

  let body: string | undefined;
  if (args.json_body !== undefined && args.json_body !== null) {
    body = typeof args.json_body === 'string' ? args.json_body : JSON.stringify(args.json_body);
  } else if (typeof args.raw_body === 'string') {
    body = args.raw_body;
  }
  if (body !== undefined && body.length > MAX_BODY) return blocked('invalid_tool_input', `request body larger than ${MAX_BODY} characters`, args, null, started);
  if (body !== undefined && method === 'GET') {
    // fetch() forbids GET bodies; mirror that so agents learn the same lesson.
    return blocked('invalid_tool_input', 'GET requests cannot have a body', args, null, started);
  }

  const res = session.handle({ method, url: target.toString(), headers, body });
  const evidence = Array.isArray(args.evidence) ? args.evidence.filter((e): e is string => typeof e === 'string').map((e) => e.replace(/^\[?passage:/, '').replace(/\]$/, '')).slice(0, 10) : [];

  const visibleHeaders = Object.fromEntries(Object.entries(res.headers).filter(([k]) => ['content-type', 'retry-after', 'allow', 'www-authenticate', 'idempotent-replayed'].includes(k)));
  const agentPayload = truncate(JSON.stringify({ status: res.status, headers: visibleHeaders, body: res.body }), MAX_RESPONSE_FOR_AGENT);
  const sanitizedBody = body === undefined ? undefined : (() => { try { return redactValue(JSON.parse(body)) as unknown; } catch { return truncate(body, 2000); } })();

  return {
    trace: {
      tool: 'http_request',
      method,
      url: redactText(target.toString()),
      normalizedPath: res.normalizedPath,
      request: { method, url: redactText(target.toString()), headers: redactHeaders(headers), body: sanitizedBody, citations: { valid: evidence.filter((e) => validPassageIds.has(e)), invalid: evidence.filter((e) => !validPassageIds.has(e)) } },
      response: { status: res.status, headers: visibleHeaders, body: res.body as Record<string, unknown>, ...(res.trueResponse ? { delivered: 'rewritten_by_error_policy', true: { status: res.trueResponse.status, body: res.trueResponse.body } } : {}) },
      statusCode: res.status,
      violations: res.violations,
      evidencePassageIds: evidence.filter((e) => validPassageIds.has(e)),
      durationMs: Math.round(performance.now() - started),
    },
    agentView: agentPayload,
    isError: res.status >= 400,
  };
}

export function citedUnknownPassages(args: HttpToolArgs, validPassageIds: ReadonlySet<string>): string[] {
  const ev = Array.isArray(args.evidence) ? args.evidence.filter((e): e is string => typeof e === 'string') : [];
  return ev.map((e) => e.replace(/^\[?passage:/, '').replace(/\]$/, '')).filter((e) => !validPassageIds.has(e));
}
