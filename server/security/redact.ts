/** Secret redaction for logs, traces and persisted tool calls. */

const SECRET_HEADERS = new Set([
  'authorization',
  'proxy-authorization',
  'x-api-key',
  'api-key',
  'cookie',
  'set-cookie',
  'x-auth-token',
]);

const TEXT_PATTERNS: RegExp[] = [
  /\bsk-[A-Za-z0-9_-]{16,}\b/g,
  /\bsk_(?:live|test)_[A-Za-z0-9_]{6,}\b/g,
  /\bwt_sandbox_key_[A-Za-z0-9_]+\b/g,
  /\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi,
  /\bAIza[0-9A-Za-z_-]{20,}\b/g,
  /\bghp_[A-Za-z0-9]{20,}\b/g,
  /\bxox[abp]-[A-Za-z0-9-]{10,}\b/g,
];

/** Credential-looking query parameters in URLs (api_key=..., token=...). */
const URL_SECRET_PARAM = /([?&](?:api[_-]?key|apikey|key|token|access_token|auth|signature|sig)=)[^&#\s"]+/gi;

export function redactText(s: string): string {
  let out = s;
  for (const re of TEXT_PATTERNS) out = out.replace(re, '[REDACTED]');
  return out.replace(URL_SECRET_PARAM, '$1[REDACTED]');
}

/** Custom authentication header names (X-Skyline-Key, X-Acme-Token, ...) are treated as secrets too. */
const SECRET_HEADER_NAME = /(key|token|secret|auth|signature|session|password)/i;

export function redactHeaders(headers: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(headers)) {
    if (SECRET_HEADERS.has(k.toLowerCase()) || (SECRET_HEADER_NAME.test(k) && !/^idempotency-key$/i.test(k))) {
      // Keep the scheme (useful for diagnosis), drop the credential.
      const scheme = /^(Bearer|Basic|Token|Digest)\s/i.exec(v)?.[1];
      out[k] = scheme ? `${scheme} [REDACTED]` : '[REDACTED]';
    } else {
      out[k] = redactText(v);
    }
  }
  return out;
}

const SECRET_KEYS = /^(password|secret|token|api[_-]?key|authorization|card_number|cvc)$/i;

/** Deep-redacts obvious secret fields and secret-looking strings. */
export function redactValue<T>(value: T, depth = 0): T {
  if (depth > 8) return '[TRUNCATED]' as unknown as T;
  if (typeof value === 'string') return redactText(value) as unknown as T;
  if (Array.isArray(value)) return value.map((v) => redactValue(v, depth + 1)) as unknown as T;
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = SECRET_KEYS.test(k) ? '[REDACTED]' : redactValue(v, depth + 1);
    }
    return out as T;
  }
  return value;
}
