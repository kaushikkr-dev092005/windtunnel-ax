/**
 * SSRF defences for server-side URL fetching:
 *  - http/https only, no URL credentials, restricted ports
 *  - DNS is resolved by us, every resolved address must be public
 *  - the TCP connection is pinned to the validated address (defeats DNS rebinding / TOCTOU)
 *  - redirects are followed manually and re-validated per hop
 */
import { lookup as dnsLookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import { Agent, fetch as undiciFetch } from 'undici';

export type SsrfCode = 'BAD_SCHEME' | 'BAD_URL' | 'BAD_PORT' | 'PRIVATE_ADDRESS' | 'DNS_FAILED' | 'REDIRECT_LIMIT' | 'TOO_LARGE' | 'BAD_CONTENT_TYPE' | 'HTTP_ERROR' | 'TIMEOUT';

export class SsrfError extends Error {
  readonly code: SsrfCode;
  constructor(code: SsrfCode, message: string) {
    super(message);
    this.code = code;
  }
}

function ipv4ToInt(ip: string): number {
  return ip.split('.').reduce((acc, o) => (acc << 8) + Number(o), 0) >>> 0;
}
const V4_BLOCKS: [string, number][] = [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12],
  ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.88.99.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24],
  ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4],
];

export function isPrivateIPv4(ip: string): boolean {
  const n = ipv4ToInt(ip);
  return V4_BLOCKS.some(([base, bits]) => {
    const mask = bits === 0 ? 0 : (~0 << (32 - bits)) >>> 0;
    return (n & mask) === (ipv4ToInt(base) & mask);
  });
}

export function isPrivateAddress(ip: string): boolean {
  const kind = isIP(ip);
  if (kind === 4) return isPrivateIPv4(ip);
  if (kind !== 6) return true; // unparsable: treat as unsafe
  const lower = ip.toLowerCase();
  // IPv4-mapped / embedded forms such as ::ffff:127.0.0.1 or ::ffff:7f00:1
  const mapped = /^(?:::ffff:|::|64:ff9b::)(\d+\.\d+\.\d+\.\d+)$/.exec(lower);
  if (mapped) return isPrivateIPv4(mapped[1] as string);
  const hexMapped = /^(?:::ffff:|64:ff9b::)([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(lower);
  if (hexMapped) {
    const hi = parseInt(hexMapped[1] as string, 16);
    const lo = parseInt(hexMapped[2] as string, 16);
    return isPrivateIPv4(`${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`);
  }
  if (lower === '::' || lower === '::1') return true;
  const first = parseInt(lower.split(':')[0] || '0', 16);
  if ((first & 0xfe00) === 0xfc00) return true; // fc00::/7 unique local
  if ((first & 0xffc0) === 0xfe80) return true; // fe80::/10 link local
  if ((first & 0xff00) === 0xff00) return true; // multicast
  if (lower.startsWith('2001:db8')) return true; // documentation
  if (lower.startsWith('2002:')) return true; // 6to4 (embedded v4 not validated: refuse)
  return false;
}

export interface ResolvedAddress {
  address: string;
  family: 4 | 6;
}
export type Resolver = (host: string) => Promise<ResolvedAddress[]>;

export const defaultResolver: Resolver = async (host) => {
  const r = await dnsLookup(host, { all: true, verbatim: true });
  return r.map((a) => ({ address: a.address, family: a.family === 6 ? 6 : 4 }));
};

export interface SafeFetchOptions {
  timeoutMs?: number;
  maxBytes?: number;
  maxRedirects?: number;
  allowedPorts?: number[];
  /** Test/dev escape hatch. Never enable in production deployments. */
  allowPrivate?: boolean;
  resolver?: Resolver;
  accept?: string;
}

const DEFAULT_PORTS = [80, 443, 8080, 8443];

export function validateUrlShape(raw: string, opts: SafeFetchOptions = {}): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new SsrfError('BAD_URL', 'The URL is not valid.');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new SsrfError('BAD_SCHEME', 'Only http and https URLs are supported.');
  if (url.username || url.password) throw new SsrfError('BAD_URL', 'URLs with embedded credentials are not allowed.');
  const port = url.port ? Number(url.port) : url.protocol === 'https:' ? 443 : 80;
  if (!(opts.allowedPorts ?? DEFAULT_PORTS).includes(port) && !opts.allowPrivate) throw new SsrfError('BAD_PORT', `Port ${port} is not allowed.`);
  const host = url.hostname.toLowerCase();
  if (!opts.allowPrivate && (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal') || host.endsWith('.lan'))) {
    throw new SsrfError('PRIVATE_ADDRESS', 'Local hostnames are not allowed.');
  }
  return url;
}

export async function resolvePublic(host: string, opts: SafeFetchOptions = {}): Promise<ResolvedAddress[]> {
  const bare = host.replace(/^\[|\]$/g, '');
  const addrs: ResolvedAddress[] = isIP(bare) ? [{ address: bare, family: isIP(bare) === 6 ? 6 : 4 }] : await (opts.resolver ?? defaultResolver)(bare).catch(() => {
    throw new SsrfError('DNS_FAILED', `Could not resolve host "${host}".`);
  });
  if (addrs.length === 0) throw new SsrfError('DNS_FAILED', `Host "${host}" has no addresses.`);
  if (!opts.allowPrivate) {
    for (const a of addrs) if (isPrivateAddress(a.address)) throw new SsrfError('PRIVATE_ADDRESS', 'The host resolves to a private or reserved address.');
  }
  return addrs;
}

const TEXT_TYPES = /^(text\/(plain|markdown|x-markdown|html|yaml|x-yaml|xml)|application\/(json|yaml|x-yaml|xhtml\+xml|vnd\.oai\.openapi(\+json|\+yaml)?|openapi\+(json|yaml)))\b/i;

export interface FetchedText {
  url: string;
  status: number;
  contentType: string;
  text: string;
  bytes: number;
}

export async function safeFetchText(rawUrl: string, opts: SafeFetchOptions = {}): Promise<FetchedText> {
  const maxBytes = opts.maxBytes ?? 2 * 1024 * 1024;
  const maxRedirects = opts.maxRedirects ?? 3;
  let current = rawUrl;
  for (let hop = 0; hop <= maxRedirects; hop++) {
    const url = validateUrlShape(current, opts);
    const addrs = await resolvePublic(url.hostname, opts);
    const pinned = addrs[0] as ResolvedAddress;
    const agent = new Agent({
      connect: {
        lookup: (_host, options, cb) => {
          // Always connect to the address we validated, never re-resolve.
          if ((options as { all?: boolean }).all) (cb as unknown as (e: null, a: ResolvedAddress[]) => void)(null, [pinned]);
          else cb(null, pinned.address, pinned.family);
        },
      },
      headersTimeout: opts.timeoutMs ?? 10_000,
      bodyTimeout: opts.timeoutMs ?? 10_000,
    });
    let res;
    try {
      res = await undiciFetch(url, {
        method: 'GET',
        redirect: 'manual',
        dispatcher: agent,
        signal: AbortSignal.timeout(opts.timeoutMs ?? 10_000),
        headers: { accept: opts.accept ?? 'text/markdown, text/plain, text/html, application/json, application/yaml;q=0.9', 'user-agent': 'WindTunnelAX/0.1 (+documentation-ingest)' },
      });
    } catch (err) {
      await agent.close().catch(() => undefined);
      if ((err as Error).name === 'TimeoutError' || (err as Error).name === 'AbortError') throw new SsrfError('TIMEOUT', 'The request timed out.');
      throw new SsrfError('HTTP_ERROR', `Fetch failed: ${(err as Error).message}`);
    }
    try {
      if (res.status >= 300 && res.status < 400) {
        const loc = res.headers.get('location');
        if (!loc) throw new SsrfError('HTTP_ERROR', `Redirect without Location (${res.status}).`);
        current = new URL(loc, url).toString();
        await res.body?.cancel();
        continue;
      }
      if (!res.ok) {
        await res.body?.cancel();
        throw new SsrfError('HTTP_ERROR', `The server responded with HTTP ${res.status}.`);
      }
      const contentType = res.headers.get('content-type') ?? '';
      if (!TEXT_TYPES.test(contentType)) {
        await res.body?.cancel();
        throw new SsrfError('BAD_CONTENT_TYPE', `Unsupported content type "${contentType || 'unknown'}".`);
      }
      const declared = Number(res.headers.get('content-length') ?? 0);
      if (declared > maxBytes) {
        await res.body?.cancel();
        throw new SsrfError('TOO_LARGE', `Response is larger than ${maxBytes} bytes.`);
      }
      const chunks: Uint8Array[] = [];
      let total = 0;
      if (res.body) {
        for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
          total += chunk.byteLength;
          if (total > maxBytes) throw new SsrfError('TOO_LARGE', `Response exceeded ${maxBytes} bytes.`);
          chunks.push(chunk);
        }
      }
      const text = new TextDecoder('utf-8', { fatal: false }).decode(Buffer.concat(chunks));
      return { url: url.toString(), status: res.status, contentType, text, bytes: total };
    } finally {
      await agent.close().catch(() => undefined);
    }
  }
  throw new SsrfError('REDIRECT_LIMIT', `Too many redirects (limit ${maxRedirects}).`);
}
