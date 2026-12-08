import { useEffect, useMemo, useState } from 'react';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { DiffView } from '../components/DiffView';
import { Button, Empty, ErrorBox, LinkButton, ModeBadge, PageHeader, Panel, Spinner, Tag, cx, inputCls } from '../components/ui';
import { api, ApiError, download } from '../lib/api';
import { when } from '../lib/format';
import { useApi } from '../lib/hooks';
import type { DocPage, DriftItem, PatchRow, RunRow, VersionFull, VersionSummary } from '../lib/types';

type View = 'edit' | 'diff';

function PatchCard({ p, focus, onDecide }: { p: PatchRow; focus: boolean; onDecide: (id: string, d: 'ACCEPTED' | 'REJECTED' | 'PROPOSED', text?: string) => Promise<void> }) {
  const [editing, setEditing] = useState(false);
  const [text, setText] = useState(p.approved_text ?? p.proposed_text);
  const final = p.approved_text ?? p.proposed_text;
  const tone = p.status === 'ACCEPTED' ? 'pass' : p.status === 'REJECTED' ? 'fail' : p.status === 'APPLIED' ? 'cyan' : 'neutral';
  const locked = p.status === 'APPLIED';
  return (
    <li id={`patch-${p.id}`} className={cx('border bg-ink-900 p-3', focus ? 'border-amber' : 'border-ink-700')}>
      <div className="mb-1.5 flex flex-wrap items-center gap-2">
        <Tag tone={tone}>{p.status.toLowerCase()}</Tag>
        <span className="font-mono text-[11px] text-mute">{p.page_name}:{p.start_line} · {p.kind === 'insert_after' ? 'insert' : 'replace'}</span>
        {p.finding_ids.length > 0 && <Tag tone="amber" title="Observed agent failures that motivated this change">{p.finding_ids.length} linked failure{p.finding_ids.length > 1 ? 's' : ''}</Tag>}
        {p.finding_ids.length === 0 && <Tag title="No agent has failed on this yet; found by comparing the docs with the contract">static check</Tag>}
      </div>
      <p className="mb-2 text-xs text-paper-dim">{p.reason}</p>
      {p.kind === 'replace' && <div className="mb-1 break-words border-l-2 border-fail/60 pl-2 font-mono text-[11px] text-paper-dim line-through decoration-fail/40">{p.original_text || '(empty)'}</div>}
      {editing ? (
        <textarea className={cx(inputCls, 'h-24 font-mono text-xs')} value={text} onChange={(e) => setText(e.target.value)} aria-label="Edit proposed text" />
      ) : (
        <pre className="whitespace-pre-wrap break-words border-l-2 border-pass/60 pl-2 font-mono text-[11px] text-paper">{final === '' ? '(line removed)' : final}</pre>
      )}
      {!locked && (
        <div className="mt-2 flex flex-wrap gap-1.5">
          {editing ? (
            <>
              <Button small variant="primary" onClick={async () => { await onDecide(p.id, 'ACCEPTED', text); setEditing(false); }}>Accept edited</Button>
              <Button small onClick={() => setEditing(false)}>Cancel</Button>
            </>
          ) : (
            <>
              <Button small variant={p.status === 'ACCEPTED' ? 'primary' : 'ghost'} onClick={() => void onDecide(p.id, 'ACCEPTED', p.approved_text ?? undefined)}>Accept</Button>
              <Button small variant={p.status === 'REJECTED' ? 'danger' : 'ghost'} onClick={() => void onDecide(p.id, 'REJECTED')}>Reject</Button>
              <Button small onClick={() => setEditing(true)}>Edit</Button>
              {p.status !== 'PROPOSED' && <Button small onClick={() => void onDecide(p.id, 'PROPOSED')}>Reset</Button>}
            </>
          )}
        </div>
      )}
      {locked && p.resulting_version_id && <Link className="mt-2 inline-block font-mono text-xs text-cyan hover:underline" to={`/app/versions/${p.resulting_version_id}/repair`}>Applied in a newer version →</Link>}
    </li>
  );
}

export function Repair() {
  const { versionId } = useParams();
  const [sp] = useSearchParams();
  const nav = useNavigate();
  const ver = useApi<{ version: VersionFull }>(`/api/versions/${versionId}`);
  const patches = useApi<{ patches: PatchRow[] }>(`/api/versions/${versionId}/patches`);
  const preview = useApi<{ pages: DocPage[] }>(`/api/versions/${versionId}/preview`);
  const wid = ver.data?.version.workspace_id;
  const project = useApi<{ versions: VersionSummary[]; runs: (RunRow & { version_number: number })[] }>(wid ? `/api/workspaces/${wid}` : null);
  const [pageName, setPageName] = useState('');
  const [draft, setDraft] = useState<Record<string, string>>({});
  const [dirty, setDirty] = useState(false);
  const [view, setView] = useState<View>('edit');
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<ApiError | Error | null>(null);
  const [saved, setSaved] = useState<{ id: string; n: number } | null>(null);

  const pages = ver.data?.version.pages ?? [];
  useEffect(() => {
    if (!pageName && pages[0]) setPageName(pages[0].name);
  }, [pages, pageName]);

  // Working text = original + accepted patches (computed by the server so line anchors are exact), until the user types.
  useEffect(() => {
    if (preview.data && !dirty) setDraft(Object.fromEntries(preview.data.pages.map((p) => [p.name, p.content])));
  }, [preview.data, dirty]);

  const original = useMemo(() => Object.fromEntries(pages.map((p) => [p.name, p.content])), [pages]);
  const accepted = patches.data?.patches.filter((p) => p.status === 'ACCEPTED') ?? [];
  const focusDrift = sp.get('drift');

  const decide = async (id: string, decision: 'ACCEPTED' | 'REJECTED' | 'PROPOSED', text?: string) => {
    setErr(null);
    try {
      await api(`/api/patches/${id}/decision`, { method: 'POST', body: { decision, approvedText: text } });
      patches.reload();
      preview.reload();
    } catch (e) {
      setErr(e as Error);
    }
  };
  const suggest = async () => {
    setBusy(true);
    setErr(null);
    try {
      await api(`/api/versions/${versionId}/patches/suggest`, { method: 'POST', body: {} });
      patches.reload();
    } catch (e) {
      setErr(e as Error);
    } finally {
      setBusy(false);
    }
  };
  const bulk = async (decision: 'ACCEPTED' | 'REJECTED') => {
    setErr(null);
    try {
      await api(`/api/versions/${versionId}/patches/decide-all`, { method: 'POST', body: { decision } });
      patches.reload();
      preview.reload();
    } catch (e) {
      setErr(e as Error);
    }
  };
  const save = async () => {
    setBusy(true);
    setErr(null);
    try {
      const r = dirty
        ? await api<{ versionId: string; versionNumber: number }>(`/api/versions/${versionId}/edit`, { method: 'POST', body: { pages: pages.map((p) => ({ name: p.name, content: draft[p.name] ?? p.content })), note: note || 'Manual edit in Repair Studio' } })
        : await api<{ versionId: string; versionNumber: number }>(`/api/versions/${versionId}/patches/apply`, { method: 'POST', body: { note } });
      setSaved({ id: r.versionId, n: r.versionNumber });
    } catch (e) {
      setErr(e as Error);
    } finally {
      setBusy(false);
    }
  };

  if (ver.loading) return <Spinner />;
  if (ver.error) return <ErrorBox error={ver.error} onRetry={ver.reload} />;
  const v = ver.data!.version;
  const drift: DriftItem[] = v.parsed.drift;
  const cur = draft[pageName] ?? original[pageName] ?? '';
  const changedFromOriginal = pages.some((p) => (draft[p.name] ?? p.content) !== p.content);
  const lastRun = project.data?.runs.find((r) => r.version_id === v.id) ?? project.data?.runs[0];
  const hasOpenApi = pages.some((p) => p.format === 'openapi');

  return (
    <>
      <PageHeader eyebrow={<>Documentation repair studio {v.parent_version_id && <Tag>derived from earlier version</Tag>}</>} title={`Version ${v.version_number}`}>
        <Button small onClick={() => download(`/api/versions/${v.id}/export?format=markdown`, `docs-v${v.version_number}.md`)}>Export .md</Button>
        <Button small onClick={() => download(`/api/versions/${v.id}/export?format=llms.txt`, 'llms.txt')}>llms.txt</Button>
        <Button small onClick={() => download(`/api/versions/${v.id}/export?format=llms-full.txt`, 'llms-full.txt')}>llms-full.txt</Button>
        {hasOpenApi && <Button small onClick={() => download(`/api/versions/${v.id}/export?format=openapi`, 'openapi')}>OpenAPI</Button>}
      </PageHeader>

      {saved && (
        <div className="mb-4 flex flex-wrap items-center justify-between gap-3 border border-pass/50 bg-pass/10 p-4" role="status">
          <div>
            <div className="font-semibold text-pass">Saved as immutable version {saved.n}.</div>
            <div className="text-sm text-paper-dim">The original (v{v.version_number}) is unchanged. Nothing is re-run automatically.</div>
          </div>
          <div className="flex gap-2">
            <LinkButton to={`/app/versions/${saved.id}/repair`}>Open v{saved.n}</LinkButton>
            <LinkButton variant="primary" to={`/app/p/${v.workspace_id}/launch?version=${saved.id}${lastRun ? `&repeat=${lastRun.id}` : ''}`}>Run the same suite on v{saved.n}</LinkButton>
          </div>
        </div>
      )}
      {err && <div className="mb-4"><ErrorBox error={err} /></div>}

      <div className="grid gap-5 xl:grid-cols-[minmax(0,1.6fr)_minmax(0,1fr)]">
        <div className="space-y-5">
          <Panel
            title="Document"
            pad={false}
            aside={
              <div role="tablist" className="flex border border-ink-700">
                {(['edit', 'diff'] as const).map((m) => (
                  <button key={m} role="tab" aria-selected={view === m} onClick={() => setView(m)} className={cx('px-3 py-1 text-xs', view === m ? 'bg-ink-700 text-paper' : 'text-mute hover:text-paper')}>{m === 'edit' ? 'Editor' : 'Diff vs original'}</button>
                ))}
              </div>
            }
          >
            {pages.length > 1 && (
              <div className="flex gap-1 overflow-x-auto border-b border-ink-700 p-2">
                {pages.map((p) => (
                  <button key={p.name} onClick={() => setPageName(p.name)} className={cx('whitespace-nowrap border px-2.5 py-1 font-mono text-xs', p.name === pageName ? 'border-cyan text-cyan' : 'border-ink-600 text-paper-dim hover:text-paper')}>{p.name}{(draft[p.name] ?? p.content) !== p.content ? ' •' : ''}</button>
                ))}
              </div>
            )}
            <div className="p-3">
              {view === 'edit' ? (
                <textarea
                  className="h-[60vh] w-full resize-y border border-ink-600 bg-ink-900 p-3 font-mono text-xs leading-5 text-paper focus:border-cyan focus:outline-none"
                  value={cur}
                  spellCheck={false}
                  aria-label={`Edit ${pageName}`}
                  onChange={(e) => {
                    setDirty(true);
                    setDraft({ ...draft, [pageName]: e.target.value });
                  }}
                />
              ) : (
                <DiffView before={original[pageName] ?? ''} after={cur} />
              )}
              <p className="mt-2 text-xs text-mute">The original version is never modified. Accepted patches appear here automatically; typing here makes the next save a manual edit. External URLs and Git repositories are never changed.</p>
            </div>
          </Panel>

          <Panel title="Save as a new immutable version">
            <div className="flex flex-wrap items-end gap-3">
              <label className="block min-w-[260px] flex-1">
                <span className="mb-1 block font-mono text-[11px] uppercase tracking-[0.12em] text-mute">Change note</span>
                <input className={inputCls} value={note} onChange={(e) => setNote(e.target.value)} maxLength={500} placeholder="What changed and why" />
              </label>
              <Button variant="primary" disabled={busy || (!dirty && accepted.length === 0) || (dirty && !changedFromOriginal)} onClick={save}>
                {busy ? 'Saving…' : dirty ? 'Save manual edit as new version' : `Apply ${accepted.length} accepted patch${accepted.length === 1 ? '' : 'es'} as new version`}
              </Button>
              {dirty && <Button onClick={() => { setDirty(false); preview.reload(); }}>Discard manual edits</Button>}
            </div>
          </Panel>

          <Panel title="Detected documentation defects (documentation vs reference contract)">
            {drift.length === 0 ? (
              <p className="text-sm text-pass">No drift detected against the reference contract.</p>
            ) : (
              <ul className="space-y-2">
                {drift.map((d) => (
                  <li key={d.id} className={cx('border bg-ink-900 p-3 text-sm', focusDrift === d.id ? 'border-amber' : 'border-ink-700')}>
                    <div className="flex flex-wrap items-center gap-2">
                      <Tag tone={d.kind === 'STALE' ? 'fail' : d.kind === 'AMBIGUOUS' ? 'amber' : 'infra'}>{d.kind}</Tag>
                      <span className="font-mono text-xs text-paper">{d.area} · {d.subject}</span>
                    </div>
                    <p className="mt-1 text-paper-dim">{d.message}</p>
                    {d.evidence[0] && <p className="mt-1 border-l-2 border-amber pl-2 font-mono text-[11px] text-mute">{d.evidence[0].page}:{d.evidence[0].startLine} · {d.evidence[0].quote}</p>}
                  </li>
                ))}
              </ul>
            )}
          </Panel>
        </div>

        <div className="space-y-5">
          <Panel
            title={`Proposed patches (${patches.data?.patches.length ?? 0})`}
            pad={false}
            aside={
              <>
                <Button small onClick={suggest} disabled={busy}>{patches.data?.patches.length ? 'Refresh' : 'Generate'}</Button>
                <Button small onClick={() => void bulk('ACCEPTED')} disabled={!patches.data?.patches.length}>Accept all</Button>
                <Button small onClick={() => void bulk('REJECTED')} disabled={!patches.data?.patches.length}>Reject all</Button>
              </>
            }
          >
            <div className="max-h-[70vh] overflow-y-auto p-3">
              {patches.loading ? <Spinner /> : patches.data?.patches.length ? (
                <ul className="space-y-2">{patches.data.patches.map((p) => <PatchCard key={p.id} p={p} focus={Boolean(focusDrift) && p.drift_id === focusDrift} onDecide={decide} />)}</ul>
              ) : (
                <Empty title="No patches yet" action={<Button variant="primary" onClick={suggest} disabled={busy}>Generate from detected defects</Button>}>
                  Patches are derived deterministically from where the documentation disagrees with the API contract. Each carries its reason and, when available, the agent failures it addresses.
                </Empty>
              )}
            </div>
          </Panel>

          <Panel title="Version history" pad={false}>
            <ul>
              {project.data?.versions.map((x) => (
                <li key={x.id} className={cx('flex items-center justify-between gap-2 border-b border-ink-800 px-4 py-2.5 text-sm', x.id === v.id && 'bg-ink-800')}>
                  <div className="min-w-0">
                    <div className="flex items-center gap-2"><Tag tone={x.id === v.id ? 'cyan' : 'neutral'}>v{x.version_number}</Tag><span className="truncate">{x.change_note || 'No note'}</span></div>
                    <div className="font-mono text-[10px] text-mute">{when(x.created_at)} · {x.created_by}{x.parent_version_id ? ' · derived' : ''}</div>
                  </div>
                  {x.id !== v.id && <Button small onClick={() => nav(`/app/versions/${x.id}/repair`)}>Open</Button>}
                </li>
              ))}
            </ul>
            {v.parent_version_id && <div className="p-3"><LinkButton small to={`/app/versions/${v.parent_version_id}/repair`}>View original</LinkButton></div>}
          </Panel>
        </div>
      </div>
      {lastRun && <p className="mt-4 text-xs text-mute">Latest run: <Link className="text-cyan hover:underline" to={`/app/runs/${lastRun.id}`}>{lastRun.id.slice(0, 8)}</Link> <ModeBadge label={lastRun.label} /></p>}
    </>
  );
}
