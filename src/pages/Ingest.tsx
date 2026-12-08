import { useRef, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { Button, ErrorBox, Field, LinkButton, PageHeader, Panel, Stat, Tag, cx, inputCls } from '../components/ui';
import { api, ApiError } from '../lib/api';
import type { IngestSummary } from '../lib/types';

type Tab = 'url' | 'upload' | 'paste';
interface Result {
  workspaceId: string;
  versionId: string;
  summary: IngestSummary;
  drift: number;
  contractKind: 'acmepay' | 'custom' | 'none';
}

const ACCEPT = '.md,.markdown,.mdx,.txt,.json,.yaml,.yml';

export function Ingest() {
  const [tab, setTab] = useState<Tab>('url');
  const [name, setName] = useState('');
  const [url, setUrl] = useState('');
  const [crawl, setCrawl] = useState(true);
  const [files, setFiles] = useState<{ name: string; content: string }[]>([]);
  const [paste, setPaste] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<ApiError | Error | null>(null);
  const [result, setResult] = useState<Result | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const nav = useNavigate();

  const onFiles = async (list: FileList | null) => {
    if (!list) return;
    const out: { name: string; content: string }[] = [];
    for (const f of Array.from(list).slice(0, 25)) {
      if (f.size > 1_000_000) {
        setError(new Error(`${f.name} is larger than 1 MB.`));
        continue;
      }
      out.push({ name: f.name, content: await f.text() });
    }
    setFiles(out);
  };

  const submit = async () => {
    setBusy(true);
    setError(null);
    try {
      const inputs =
        tab === 'url'
          ? [{ kind: 'url', url: url.trim(), crawl: crawl ? 'links' : 'none' }]
          : tab === 'upload'
            ? files.map((f) => ({ kind: 'file', name: f.name, content: f.content }))
            : [{ kind: 'paste', content: paste }];
      const r = await api<Result>('/api/ingest', { method: 'POST', body: { name: name.trim() || undefined, inputs } });
      setResult(r);
    } catch (e) {
      setError(e as Error);
    } finally {
      setBusy(false);
    }
  };

  const ready = tab === 'url' ? /^https?:\/\//i.test(url.trim()) : tab === 'upload' ? files.length > 0 : paste.trim().length > 0;

  return (
    <>
      <PageHeader eyebrow="Step 1" title="Submit documentation" />
      <div className="grid gap-6 lg:grid-cols-[1.1fr_1fr]">
        <Panel title="Source">
          <div role="tablist" className="mb-4 flex border-b border-ink-700">
            {(
              [
                ['url', 'URL'],
                ['upload', 'Upload files'],
                ['paste', 'Paste'],
              ] as const
            ).map(([k, l]) => (
              <button key={k} role="tab" aria-selected={tab === k} onClick={() => setTab(k)} className={cx('-mb-px border-b-2 px-4 py-2 text-sm', tab === k ? 'border-cyan text-paper' : 'border-transparent text-mute hover:text-paper')}>
                {l}
              </button>
            ))}
          </div>
          <div className="space-y-4">
            <Field label="Project name" hint="Optional. Defaults to the first page name.">
              <input className={inputCls} value={name} onChange={(e) => setName(e.target.value)} maxLength={200} placeholder="My API docs" />
            </Field>
            {tab === 'url' && (
              <>
                <Field label="Documentation URL" hint="A docs page, llms.txt, llms-full.txt, Markdown file or OpenAPI document. Fetched by the server with SSRF protection (public hosts only, 2 MB limit).">
                  <input className={inputCls} value={url} onChange={(e) => setUrl(e.target.value)} placeholder="https://docs.example.com/llms.txt" inputMode="url" />
                </Field>
                <label className="flex items-start gap-2 text-sm text-paper-dim">
                  <input type="checkbox" checked={crawl} onChange={(e) => setCrawl(e.target.checked)} className="mt-1 accent-[#35e0d0]" />
                  Also fetch pages linked from this document (same host only, at most 10 pages).
                </label>
              </>
            )}
            {tab === 'upload' && (
              <>
                <div className="border border-dashed border-ink-500 p-6 text-center">
                  <input ref={fileRef} type="file" multiple accept={ACCEPT} className="sr-only" id="files" onChange={(e) => void onFiles(e.target.files)} />
                  <Button onClick={() => fileRef.current?.click()}>Choose files</Button>
                  <p className="mt-2 text-xs text-mute">llms.txt, llms-full.txt, Markdown, OpenAPI JSON/YAML. Up to 25 files, 1 MB each.</p>
                </div>
                {files.length > 0 && (
                  <ul className="space-y-1 font-mono text-xs text-paper-dim">
                    {files.map((f) => (
                      <li key={f.name}>{f.name} · {(f.content.length / 1024).toFixed(1)} KB</li>
                    ))}
                  </ul>
                )}
              </>
            )}
            {tab === 'paste' && (
              <Field label="Documentation text" hint="Markdown, llms.txt content, or an OpenAPI spec (JSON/YAML).">
                <textarea className={cx(inputCls, 'h-72 font-mono text-xs')} value={paste} onChange={(e) => setPaste(e.target.value)} spellCheck={false} placeholder="# My API&#10;&#10;`GET /v1/things` ..." />
              </Field>
            )}
            {error && <ErrorBox error={error} />}
            <Button variant="primary" onClick={submit} disabled={busy || !ready}>
              {busy ? 'Parsing…' : 'Ingest and analyse'}
            </Button>
          </div>
        </Panel>

        <Panel title="Ingestion summary">
          {!result ? (
            <div className="space-y-3 text-sm text-paper-dim">
              <p>After ingestion you will see what was extracted, with evidence, and what is missing or ambiguous.</p>
              <p className="border-l-2 border-amber pl-3 text-xs text-amber">
                Documentation that mentions the AcmePay demo API is checked against the built-in AcmePay contract. For any other API, attach your own OpenAPI operation with Bring your API: findings are only ever computed against a contract you provide.
              </p>
            </div>
          ) : (
            <div className="space-y-5">
              <div className="grid grid-cols-3 gap-4">
                <Stat label="Pages" value={result.summary.pages} sub={`${result.summary.passages} passages`} />
                <Stat label="Endpoints" value={result.summary.endpoints} sub={result.summary.methods.join(' · ') || 'none'} tone="cyan" />
                <Stat label="Auth notes" value={result.summary.authInstructions} />
                <Stat label="Code examples" value={result.summary.codeExamples} />
                <Stat label="Error codes" value={result.summary.errorCodes} />
                <Stat label="Contract drift" value={result.contractKind === 'none' ? 'n/a' : result.drift} sub={result.contractKind === 'none' ? 'no reference contract' : 'vs reference contract'} tone={result.contractKind === 'none' ? undefined : result.drift ? 'amber' : 'pass'} />
              </div>
              <div className="flex flex-wrap gap-2">
                <Tag tone={result.summary.hasPaginationDocs ? 'pass' : 'amber'}>pagination {result.summary.hasPaginationDocs ? 'documented' : 'missing'}</Tag>
                <Tag tone={result.summary.hasRateLimitDocs ? 'pass' : 'amber'}>rate limits {result.summary.hasRateLimitDocs ? 'documented' : 'missing'}</Tag>
              </div>
              {result.summary.warnings.length > 0 && (
                <div>
                  <h3 className="mb-1 font-mono text-[10px] uppercase tracking-[0.14em] text-mute">Parsing warnings</h3>
                  <ul className="space-y-1 text-xs text-amber">
                    {result.summary.warnings.map((w, i) => (
                      <li key={i}>⚠ {w.message}</li>
                    ))}
                  </ul>
                </div>
              )}
              {result.summary.ambiguousSections.length > 0 && (
                <div>
                  <h3 className="mb-1 font-mono text-[10px] uppercase tracking-[0.14em] text-mute">Ambiguous sections</h3>
                  <ul className="space-y-1 font-mono text-xs text-paper-dim">
                    {result.summary.ambiguousSections.slice(0, 8).map((s) => (
                      <li key={s}>~ {s}</li>
                    ))}
                  </ul>
                </div>
              )}
              {result.contractKind === 'none' && (
                <div role="status" className="border border-amber/40 bg-amber/5 p-3 text-sm text-amber">
                  No reference API contract is attached to this documentation, so no findings were computed and agents have nothing to execute against. Documentation is only judged against a contract you provide.
                  <div className="mt-2"><LinkButton small variant="amber" to="/app/contract">Bring your API contract</LinkButton></div>
                </div>
              )}
              <div className="flex gap-2">
                {result.contractKind !== 'none' && <Button variant="primary" onClick={() => nav(`/app/p/${result.workspaceId}/launch?version=${result.versionId}`)}>Configure evaluation</Button>}
                <LinkButton to={`/app/p/${result.workspaceId}`}>Open project</LinkButton>
              </div>
              <p className="text-xs text-mute">
                Version saved as immutable v1. <Link to={`/app/versions/${result.versionId}/repair`} className="text-cyan hover:underline">Inspect it in Repair Studio</Link>.
              </p>
            </div>
          )}
        </Panel>
      </div>
    </>
  );
}
