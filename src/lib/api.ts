/** Typed fetch wrapper. The admin token (if the deployment requires one) lives only in sessionStorage. */

export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly details?: unknown;
  constructor(status: number, code: string, message: string, details?: unknown) {
    super(message);
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

const TOKEN_KEY = 'wt.adminToken';
export const getToken = (): string => sessionStorage.getItem(TOKEN_KEY) ?? '';
export const setToken = (t: string): void => (t ? sessionStorage.setItem(TOKEN_KEY, t) : sessionStorage.removeItem(TOKEN_KEY));

function headers(json: boolean, anonymous = false): HeadersInit {
  const h: Record<string, string> = {};
  if (json) h['content-type'] = 'application/json';
  const t = anonymous ? '' : getToken();
  if (t) h.authorization = `Bearer ${t}`;
  return h;
}

async function toError(res: Response): Promise<ApiError> {
  let body: { error?: { code?: string; message?: string; details?: unknown } } = {};
  try {
    body = (await res.json()) as typeof body;
  } catch {
    /* non-JSON error */
  }
  return new ApiError(res.status, body.error?.code ?? 'HTTP_ERROR', body.error?.message ?? `Request failed (${res.status})`, body.error?.details);
}

export async function api<T>(path: string, init: { method?: string; body?: unknown; signal?: AbortSignal; anonymous?: boolean } = {}): Promise<T> {
  const res = await fetch(path, { method: init.method ?? 'GET', headers: headers(init.body !== undefined, init.anonymous), body: init.body === undefined ? undefined : JSON.stringify(init.body), signal: init.signal });
  if (!res.ok) throw await toError(res);
  return (await res.json()) as T;
}

/** POSTs and reads a Server-Sent-Events stream (EventSource cannot POST). Resolves when the stream ends. */
export async function streamSse<E>(path: string, body: unknown, onEvent: (e: E) => void, signal?: AbortSignal, anonymous = false): Promise<void> {
  const res = await fetch(path, { method: 'POST', headers: headers(true, anonymous), body: JSON.stringify(body), signal });
  if (!res.ok) throw await toError(res);
  if (!res.body) throw new ApiError(500, 'NO_STREAM', 'The server did not return a stream.');
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let buf = '';
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    let i: number;
    while ((i = buf.indexOf('\n\n')) >= 0) {
      const block = buf.slice(0, i);
      buf = buf.slice(i + 2);
      const line = block.split('\n').find((l) => l.startsWith('data: '));
      if (line) onEvent(JSON.parse(line.slice(6)) as E);
    }
  }
}

export function download(path: string, filename: string): void {
  void fetch(path, { headers: headers(false) })
    .then(async (r) => {
      if (!r.ok) throw await toError(r);
      return r.blob();
    })
    .then((b) => {
      const a = document.createElement('a');
      a.href = URL.createObjectURL(b);
      a.download = filename;
      a.click();
      URL.revokeObjectURL(a.href);
    })
    .catch((e: unknown) => alert((e as Error).message));
}
