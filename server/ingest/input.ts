/** Turns user-supplied inputs (URL, uploaded files, pasted text) into validated documentation pages. */
import type { DocPage, IngestWarning } from '../../shared/types.ts';
import { safeFetchText, SsrfError, type SafeFetchOptions } from '../security/ssrf.ts';
import { detectFormat } from './parse.ts';

export type IngestInput =
  | { kind: 'url'; url: string; crawl?: 'none' | 'links' }
  | { kind: 'file'; name: string; content: string }
  | { kind: 'paste'; name?: string; content: string };

export const INGEST_LIMITS = {
  maxFiles: 25,
  maxFileBytes: 1_000_000,
  maxTotalBytes: 4_000_000,
  maxCrawlPages: 10,
};

export class IngestError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

const ALLOWED_EXT = /\.(md|markdown|mdx|txt|json|ya?ml)$/i;

export function sanitizeName(name: string): string {
  const base = name.split(/[\\/]/).pop() ?? name;
  return base.replace(/[^A-Za-z0-9._-]+/g, '_').slice(0, 120) || 'document.md';
}

export function htmlToMarkdown(html: string): string {
  let s = html
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<(script|style|noscript|svg|nav|footer|header)\b[\s\S]*?<\/\1>/gi, '');
  s = s.replace(/<pre[^>]*>\s*(?:<code[^>]*>)?([\s\S]*?)(?:<\/code>)?\s*<\/pre>/gi, (_m, code: string) => `\n\n\`\`\`\n${decodeEntities(code.replace(/<[^>]+>/g, ''))}\n\`\`\`\n\n`);
  s = s.replace(/<h([1-6])[^>]*>([\s\S]*?)<\/h\1>/gi, (_m, l: string, t: string) => `\n\n${'#'.repeat(Number(l))} ${t.replace(/<[^>]+>/g, '').trim()}\n\n`);
  s = s.replace(/<tr[^>]*>([\s\S]*?)<\/tr>/gi, (_m, row: string) => {
    const cells = [...row.matchAll(/<t[hd][^>]*>([\s\S]*?)<\/t[hd]>/gi)].map((c) => (c[1] as string).replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim());
    return cells.length ? `\n| ${cells.join(' | ')} |` : '';
  });
  s = s.replace(/<\/thead>/gi, (_m) => '\n|---|');
  s = s.replace(/<li[^>]*>([\s\S]*?)<\/li>/gi, (_m, t: string) => `\n- ${t.replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim()}`);
  s = s.replace(/<code[^>]*>([\s\S]*?)<\/code>/gi, '`$1`');
  s = s.replace(/<a\s[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi, '[$2]($1)');
  s = s.replace(/<(br|\/p|\/div|\/section|\/table)\s*\/?>/gi, '\n').replace(/<[^>]+>/g, '');
  return decodeEntities(s).replace(/\n{3,}/g, '\n\n').trim();
}

function decodeEntities(s: string): string {
  return s
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&');
}

function extractLinks(text: string, base: URL): URL[] {
  const out: URL[] = [];
  const seen = new Set<string>();
  const push = (href: string) => {
    try {
      const u = new URL(href, base);
      u.hash = '';
      if (!/^https?:$/.test(u.protocol)) return;
      if (seen.has(u.toString())) return;
      seen.add(u.toString());
      out.push(u);
    } catch {
      /* ignore bad link */
    }
  };
  for (const m of text.matchAll(/\[[^\]]*\]\(([^)\s]+)\)/g)) push(m[1] as string);
  for (const m of text.matchAll(/href=["']([^"']+)["']/gi)) push(m[1] as string);
  return out;
}

export interface FetchDeps {
  fetchText: typeof safeFetchText;
  options: SafeFetchOptions;
}

export const defaultFetchDeps = (): FetchDeps => ({
  fetchText: safeFetchText,
  options: { allowPrivate: process.env.WT_ALLOW_PRIVATE_FETCH === '1' },
});

export async function resolveInputs(inputs: IngestInput[], deps: FetchDeps = defaultFetchDeps()): Promise<{ pages: DocPage[]; warnings: IngestWarning[] }> {
  if (inputs.length === 0) throw new IngestError('NO_INPUT', 'Provide a URL, a file, or pasted documentation.');
  if (inputs.length > INGEST_LIMITS.maxFiles) throw new IngestError('TOO_MANY_FILES', `At most ${INGEST_LIMITS.maxFiles} inputs are allowed.`);
  const pages: DocPage[] = [];
  const warnings: IngestWarning[] = [];
  const names = new Set<string>();
  let total = 0;

  const addPage = (name: string, rawContent: string, origin?: string) => {
    const content = rawContent.replace(/\r\n?/g, '\n');
    if (content.includes('\u0000')) throw new IngestError('BINARY_CONTENT', `${name} looks like a binary file.`);
    const bytes = Buffer.byteLength(content);
    if (bytes > INGEST_LIMITS.maxFileBytes) throw new IngestError('FILE_TOO_LARGE', `${name} exceeds ${INGEST_LIMITS.maxFileBytes} bytes.`);
    total += bytes;
    if (total > INGEST_LIMITS.maxTotalBytes) throw new IngestError('TOTAL_TOO_LARGE', `Total input exceeds ${INGEST_LIMITS.maxTotalBytes} bytes.`);
    let unique = name;
    for (let i = 2; names.has(unique); i++) unique = name.replace(/(\.[^.]*)?$/, `-${i}$1`);
    names.add(unique);
    pages.push({ name: unique, format: detectFormat(unique, content), content, origin });
  };

  for (const input of inputs) {
    if (input.kind === 'file') {
      const name = sanitizeName(input.name);
      if (!ALLOWED_EXT.test(name)) throw new IngestError('UNSUPPORTED_FILE', `${name}: supported types are .md, .txt, .json, .yaml, .yml`);
      addPage(name, input.content);
    } else if (input.kind === 'paste') {
      const raw = input.content;
      const name = sanitizeName(input.name ?? (/^\s*[{[]/.test(raw) || /(^|\n)(openapi|swagger):/.test(raw) ? 'pasted-spec.yaml' : 'pasted-docs.md'));
      addPage(name, raw);
    } else {
      try {
        const first = await deps.fetchText(input.url, deps.options);
        const isHtml = /html/i.test(first.contentType);
        const baseName = sanitizeName(new URL(first.url).pathname.split('/').filter(Boolean).pop() ?? 'index') || 'index';
        const named = (u: string, html: boolean) => {
          const n = sanitizeName(new URL(u).pathname.split('/').filter(Boolean).pop() ?? 'index');
          return html && !/\.[a-z]+$/i.test(n) ? `${n}.md` : n;
        };
        addPage(isHtml ? named(first.url, true) : baseName === 'index' ? 'index.md' : baseName, isHtml ? htmlToMarkdown(first.text) : first.text, first.url);
        if (input.crawl === 'links') {
          const base = new URL(first.url);
          const prefix = base.pathname.endsWith('/') ? base.pathname : base.pathname.replace(/[^/]*$/, '');
          const links = extractLinks(first.text, base)
            .filter((u) => u.origin === base.origin && u.toString() !== base.toString() && (u.pathname.startsWith(prefix) || /llms/.test(base.pathname)))
            .slice(0, INGEST_LIMITS.maxCrawlPages - 1);
          for (const link of links) {
            try {
              const r = await deps.fetchText(link.toString(), deps.options);
              const html = /html/i.test(r.contentType);
              addPage(named(r.url, html), html ? htmlToMarkdown(r.text) : r.text, r.url);
            } catch (err) {
              warnings.push({ code: 'linked_page_failed', message: `${link.toString()}: ${(err as Error).message}` });
            }
          }
        }
      } catch (err) {
        if (err instanceof SsrfError) throw new IngestError(`URL_${err.code}`, err.message);
        throw err;
      }
    }
  }
  return { pages, warnings };
}
