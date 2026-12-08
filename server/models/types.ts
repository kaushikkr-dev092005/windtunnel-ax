/** Provider-independent agent <-> model contract. Adapters translate this to each vendor SDK. */
import type { ModelKey } from '../../shared/types.ts';

export interface ToolSpec {
  name: string;
  description: string;
  /** JSON Schema (object). */
  schema: Record<string, unknown>;
}

export interface ToolCall {
  id: string;
  name: string;
  args: Record<string, unknown>;
}

export interface ToolResult {
  callId: string;
  name: string;
  content: string;
  isError: boolean;
}

export type AgentMessage =
  | { role: 'user'; text: string }
  | { role: 'assistant'; text: string; toolCalls: ToolCall[]; /** Provider-native content, replayed verbatim to the same adapter. */ raw?: unknown }
  | { role: 'tool'; results: ToolResult[] };

export interface TurnRequest {
  system: string;
  messages: AgentMessage[];
  tools: ToolSpec[];
  maxOutputTokens: number;
  signal: AbortSignal;
}

export interface TurnResult {
  text: string;
  toolCalls: ToolCall[];
  usage: { inputTokens: number; outputTokens: number };
  stopReason: string;
  raw?: unknown;
}

export type ProviderErrorKind = 'AUTH' | 'RATE_LIMIT' | 'TIMEOUT' | 'UNAVAILABLE' | 'MODEL_NOT_FOUND' | 'BAD_REQUEST' | 'CANCELLED' | 'UNKNOWN';

export class ProviderError extends Error {
  readonly kind: ProviderErrorKind;
  readonly retryable: boolean;
  readonly status?: number;
  readonly retryAfterMs?: number;
  constructor(kind: ProviderErrorKind, message: string, opts: { status?: number; retryAfterMs?: number } = {}) {
    super(message);
    this.name = 'ProviderError';
    this.kind = kind;
    this.status = opts.status;
    this.retryAfterMs = opts.retryAfterMs;
    this.retryable = kind === 'RATE_LIMIT' || kind === 'UNAVAILABLE';
  }
}

export type Sdk = 'anthropic' | 'openai' | 'gemini' | 'openrouter' | 'scripted';

export interface ModelSpec {
  key: ModelKey | string;
  family: ModelKey | 'reference';
  displayName: string;
  provider: string;
  sdk: Sdk;
  modelId: string;
  timeoutMs: number;
  maxInputTokens: number;
  maxOutputTokens: number;
  retry: { maxRetries: number; baseDelayMs: number };
}

export interface ProviderAdapter {
  readonly spec: ModelSpec;
  complete(req: TurnRequest): Promise<TurnResult>;
}

export function normalizeProviderError(err: unknown): ProviderError {
  if (err instanceof ProviderError) return err;
  const e = err as { status?: number; statusCode?: number; name?: string; message?: string; code?: string; headers?: Record<string, string> | Headers; error?: { message?: string } };
  const status = e.status ?? e.statusCode;
  const message = e.error?.message ?? e.message ?? String(err);
  const hdr = (n: string): string | undefined => {
    const h = e.headers;
    if (!h) return undefined;
    return typeof (h as Headers).get === 'function' ? ((h as Headers).get(n) ?? undefined) : (h as Record<string, string>)[n];
  };
  const ra = Number(hdr('retry-after'));
  const retryAfterMs = Number.isFinite(ra) && ra > 0 ? ra * 1000 : undefined;
  if (e.name === 'AbortError' || e.name === 'APIUserAbortError') return new ProviderError('CANCELLED', 'Request aborted');
  if (e.name === 'TimeoutError' || e.name === 'APIConnectionTimeoutError') return new ProviderError('TIMEOUT', message);
  if (status === 401 || status === 403) return new ProviderError('AUTH', message, { status });
  if (status === 404) return new ProviderError('MODEL_NOT_FOUND', message, { status });
  if (status === 429) return new ProviderError('RATE_LIMIT', message, { status, retryAfterMs });
  if (status === 408) return new ProviderError('TIMEOUT', message, { status });
  if (status !== undefined && status >= 500) return new ProviderError('UNAVAILABLE', message, { status, retryAfterMs });
  if (status !== undefined && status >= 400) return new ProviderError('BAD_REQUEST', message, { status });
  if (e.code && /ECONNRESET|ETIMEDOUT|ENOTFOUND|ECONNREFUSED|EAI_AGAIN|UND_ERR/.test(String(e.code))) return new ProviderError('UNAVAILABLE', message);
  if (/fetch failed|network|socket/i.test(message)) return new ProviderError('UNAVAILABLE', message);
  return new ProviderError('UNKNOWN', message);
}
