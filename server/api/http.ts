/** HTTP helpers: JSON responses, safe errors, body limits, auth boundary, rate limiting. */
import { timingSafeEqual } from 'node:crypto';
import { logger } from '../log.ts';
import { HttpError } from '../util.ts';

export const SECURITY_HEADERS = {
  'x-content-type-options': 'nosniff',
  'cache-control': 'no-store',
  'referrer-policy': 'same-origin',
} as const;

export function json(data: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json; charset=utf-8', ...SECURITY_HEADERS, ...headers } });
}

export function errorResponse(err: unknown, requestId: string): Response {
  if (err instanceof HttpError) {
    return json({ error: { code: err.code, message: err.message, details: err.details, requestId } }, err.status);
  }
  // Never leak internals: log the detail, return a generic message.
  logger.error('api.unhandled', { requestId, error: err as Error });
  return json({ error: { code: 'INTERNAL_ERROR', message: 'Something went wrong on the server. The error was logged.', requestId } }, 500);
}

export const MAX_BODY_BYTES = 6 * 1024 * 1024;

export async function readJson(req: Request, maxBytes = MAX_BODY_BYTES): Promise<unknown> {
  const declared = Number(req.headers.get('content-length') ?? 0);
  if (declared > maxBytes) throw new HttpError(413, 'BODY_TOO_LARGE', `Request body exceeds ${maxBytes} bytes.`);
  const ct = req.headers.get('content-type') ?? '';
  if (!/application\/json/i.test(ct)) throw new HttpError(415, 'UNSUPPORTED_MEDIA_TYPE', 'Send application/json.');
  const reader = req.body?.getReader();
  if (!reader) throw new HttpError(400, 'EMPTY_BODY', 'A JSON body is required.');
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel();
      throw new HttpError(413, 'BODY_TOO_LARGE', `Request body exceeds ${maxBytes} bytes.`);
    }
    chunks.push(value);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new HttpError(400, 'INVALID_JSON', 'The request body is not valid JSON.');
  }
}

// ------------------------------------------------------------------ auth boundary
export function isProductionContext(env = process.env): boolean {
  return env.CONTEXT === 'production' || env.NODE_ENV === 'production';
}

export interface AuthDecision {
  actor: string;
  readOnlyOk: boolean;
}

/**
 * Authorization boundary.
 *  - WT_ADMIN_TOKEN set      -> every /api request except /api/health and the public sandbox needs `Authorization: Bearer <token>`.
 *  - not set, local/preview  -> open (single-user local mode); reported in /api/settings.
 *  - not set, production     -> state-changing requests are refused until a token is configured.
 */
export function authorize(req: Request, path: string, env = process.env): AuthDecision {
  const token = env.WT_ADMIN_TOKEN;
  const mutating = req.method !== 'GET' && req.method !== 'HEAD' && req.method !== 'OPTIONS';
  if (path === '/api/health' || path.startsWith('/api/sandbox/') || path.startsWith('/api/public/')) return { actor: 'anonymous', readOnlyOk: true };
  if (token) {
    const given = /^Bearer\s+(.+)$/i.exec(req.headers.get('authorization') ?? '')?.[1] ?? '';
    const a = Buffer.from(given);
    const b = Buffer.from(token);
    if (a.length !== b.length || !timingSafeEqual(a, b)) throw new HttpError(401, 'UNAUTHORIZED', 'A valid admin token is required. Enter it in Settings.');
    return { actor: 'admin', readOnlyOk: true };
  }
  if (mutating && isProductionContext(env) && env.WT_ALLOW_OPEN_API !== '1') {
    throw new HttpError(503, 'ADMIN_TOKEN_REQUIRED', 'This deployment has no WT_ADMIN_TOKEN configured, so changes are disabled. Set WT_ADMIN_TOKEN in the Netlify environment variables (or WT_ALLOW_OPEN_API=1 for a private demo).');
  }
  return { actor: 'local', readOnlyOk: true };
}

// ------------------------------------------------------------------ rate limiting (best effort, per function instance)
interface Bucket {
  tokens: number;
  updated: number;
}
const buckets = new Map<string, Bucket>();

export function rateLimit(key: string, limit: number, perMs = 60_000, now = Date.now()): void {
  const b = buckets.get(key) ?? { tokens: limit, updated: now };
  b.tokens = Math.min(limit, b.tokens + ((now - b.updated) / perMs) * limit);
  b.updated = now;
  if (b.tokens < 1) {
    buckets.set(key, b);
    throw new HttpError(429, 'RATE_LIMITED', 'Too many requests. Slow down and retry shortly.', { retryAfterSeconds: Math.ceil(((1 - b.tokens) / limit) * (perMs / 1000)) });
  }
  b.tokens -= 1;
  buckets.set(key, b);
  if (buckets.size > 5000) for (const [k, v] of buckets) if (now - v.updated > perMs * 2) buckets.delete(k);
}

export function clientKey(req: Request): string {
  return req.headers.get('x-nf-client-connection-ip') ?? req.headers.get('x-forwarded-for')?.split(',')[0]?.trim() ?? 'local';
}

export function resetRateLimits(): void {
  buckets.clear();
}
