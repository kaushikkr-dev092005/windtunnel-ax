import { useEffect, useMemo, useState } from 'react';
import { useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { DiffView } from '../components/DiffView';
import { Button, ErrorBox, Field, ModeBadge, PageHeader, Panel, Spinner, Tag, cx, inputCls } from '../components/ui';
import { api, ApiError } from '../lib/api';
import { MODEL_LABELS, MODEL_ORDER } from '../lib/format';
import { useApi } from '../lib/hooks';
import type { DriftItem, SettingsResponse, VersionFull } from '../lib/types';

interface Project {
  workspace: { id: string; name: string };
  contractKind: 'acmepay' | 'custom' | 'none';
  scenarios: { slug: string; title: string; exercises: string[] }[];
  versions: { id: string; version_number: number; change_note: string }[];
}

/** Turns "GET /v1/clients/{id}" → "GET /v1/customers/{id}" into the same edit on the quoted text. */
export function suggestReplacement(original: string, d: DriftItem): string {
  const from = d.fixes?.length ? d.fixes : staleSegments(d);
  let out = original;
  for (const f of from) out = out.replace(new RegExp(`${/[A-Za-z0-9_]/.test(f.from[0] ?? '') ? '(?<![A-Za-z0-9_])' : ''}${f.from.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}${/[A-Za-z0-9_]/.test(f.from.at(-1) ?? '') ? '(?![A-Za-z0-9_])' : ''}`, 'g'), f.to);
  return out;
}
function staleSegments(d: DriftItem): { from: string; to: string }[] {
  const dp = (d.documented ?? '').split(' ')[1]?.split('/').filter(Boolean) ?? [];
  const ap = d.actual.split(' ')[1]?.split('/').filter(Boolean) ?? [];
  return dp.flatMap((seg, i) => (ap[i] && seg !== ap[i] && !seg.startsWith('{') ? [{ from: `/${seg}`, to: `/${ap[i]}` }] : []));
}

/** Extends a one-line evidence range to the whole code fence it sits in, so the "sentence" includes its example. */
function spanFor(lines: string[], evidenceLines: number[]): [number, number] {
  const start = Math.min(...evidenceLines);
  let end = Math.max(...evidenceLines);
  let fences = 0;
  for (let i = 0; i < end; i++) if (/^\s*(```|~~~)/.test(lines[i] ?? '')) fences++;
  if (fences % 2 === 1) {
    for (let i = end; i < lines.length; i++) {
      end = i + 1;
      if (/^\s*(```|~~~)/.test(lines[i] ?? '')) break;
    }
  }
  return [start, Math.min(end, start + 39)];
}

export function ExperimentNew() {
  const { workspaceId } = useParams();
  const [sp] = useSearchParams();
  const nav = useNavigate();
  const project = useApi<Project>(`/api/workspaces/${workspaceId}`);
  const settings = useApi<SettingsResponse>('/api/settings');
  const [versionId, setVersionId] = useState(sp.get('version') ?? '');
  const ver = useApi<{ version: VersionFull }>(versionId ? `/api/versions/${versionId}` : null);
  const [page, setPage] = useState('');
  const [range, setRange] = useState<[number, number]>([1, 1]);
  const [replacement, setReplacement] = useState('');
  const [touched, setTouched] = useState(false);
  const [models, setModels] = useState<string[]>([]);
  const [scenario, setScenario] = useState('');
  const [attempts, setAttempts] = useState(3);
  const [budget, setBudget] = useState(3);
  const [confirm, setConfirm] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<ApiError | null>(null);

  useEffect(() => {
    if (project.data && !versionId) setVersionId(project.data.versions[0]?.id ?? '');
  }, [project.data, versionId]);

  const content = useMemo(() => ver.data?.version.pages.find((p) => p.name === (page || ver.data?.version.pages[0]?.name))?.content ?? '', [ver.data, page]);
  const lines = useMemo(() => content.split('\n'), [content]);
  const stale = useMemo(() => ver.data?.version.parsed.drift.find((d) => d.kind === 'STALE' && d.area === 'endpoint' && d.evidence.length > 0), [ver.data]);

  // Start with the stale endpoint sentence if the documentation has one.
  useEffect(() => {
    if (!ver.data) return;
    const name = ver.data.version.pages[0]?.name ?? '';
    setPage(name);
    if (stale) {
      const evLines = stale.evidence.filter((e) => e.page === name).map((e) => e.startLine);
      if (evLines.length) {
        const ls = (ver.data.version.pages.find((p) => p.name === name)?.content ?? '').split('\n');
        const [s, e] = spanFor(ls, evLines);
        setRange([s, e]);
        setReplacement(suggestReplacement(ls.slice(s - 1, e).join('\n'), stale));
        setTouched(false);
        return;
      }
    }
    setRange([1, 1]);
    setReplacement(lines[0] ?? '');
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ver.data?.version.id]);

  useEffect(() => {
    if (project.data && !scenario) setScenario(project.data.scenarios.find((s) => s.slug === 'get-customer')?.slug ?? project.data.scenarios[0]?.slug ?? '');
  }, [project.data, scenario]);

  useEffect(() => {
    if (!settings.data || models.length > 0) return;
    const live = settings.data.models.filter((m) => m.mode === 'LIVE' && m.status !== 'UNAVAILABLE').map((m) => String(m.key));
    setModels(live.length >= 2 ? live.slice(0, 2) : live.length === 1 ? [live[0] as string, 'doc-follower'] : ['doc-follower', 'doc-explorer']);
  }, [settings.data, models.length]);

  const original = lines.slice(range[0] - 1, range[1]).join('\n');
  const [start, end] = range;
  const valid = start >= 1 && end >= start && end <= lines.length && end - start < 40;
  const unchanged = replacement === original;
  const liveSelected = models.filter((k) => settings.data?.models.find((m) => String(m.key) === k)?.mode === 'LIVE');

  if (project.loading || settings.loading) return <Spinner />;
  if (project.error) return <ErrorBox error={project.error} />;
  if (settings.error) return <ErrorBox error={settings.error} />;
  const p = project.data as Project;
  const s = settings.data as SettingsResponse;
  const ordered = [...s.models].sort((a, b) => MODEL_ORDER.indexOf(String(a.key)) - MODEL_ORDER.indexOf(String(b.key)));
  const toggle = (k: string) => setModels((cur) => (cur.includes(k) ? cur.filter((x) => x !== k) : cur.length >= 2 ? [...cur.slice(1), k] : [...cur, k]));

  const submit = async () => {
    setBusy(true);
    setError(null);
    try {
      const r = await api<{ id: string }>('/api/experiments', { method: 'POST', body: { kind: 'sentence', versionId, models, scenarios: [scenario], attempts, replayBudget: budget, confirmLive: confirm, idempotencyKey: crypto.randomUUID(), sentence: { page, startLine: start, endLine: end, replacement } } });
      nav(`/app/experiments/${r.id}?autostart=1`);
    } catch (e) {
      setError(e as ApiError);
      setBusy(false);
    }
  };

  if (p.contractKind === 'none') return <ErrorBox error="This project has no reference API contract, so agents have nothing to execute against. Attach one first with “Bring your API”." />;

  return (
    <>
      <PageHeader eyebrow={`Project · ${p.workspace.name}`} title="Test this sentence">
        <Tag tone="cyan">one change · two models · same task</Tag>
      </PageHeader>
      <p className="-mt-3 mb-6 max-w-3xl text-sm text-paper-dim">
        This API call failed. Change one sentence in the docs and see whether two coding agents can complete the same task. The task, sandbox fixtures, model IDs and limits stay fixed; only the text below changes.
      </p>

      <div className="grid gap-6 lg:grid-cols-[1.5fr_1fr]">
        <div className="space-y-6">
          <Panel title="1 · The sentence under test" aside={stale && <Button small onClick={() => setTouched(false)}>{`Stale: ${stale.subject}`}</Button>}>
            {stale && !touched && <p className="mb-3 border-l-2 border-amber pl-3 text-xs text-amber">Detected stale text: {stale.message}</p>}
            <div className="mb-3 grid grid-cols-2 gap-3 md:grid-cols-4">
              <Field label="Page">
                <select className={inputCls} value={page} onChange={(e) => setPage(e.target.value)}>
                  {ver.data?.version.pages.map((pg) => <option key={pg.name}>{pg.name}</option>)}
                </select>
              </Field>
              <Field label="From line">
                <input type="number" className={inputCls} min={1} max={lines.length} value={range[0]} onChange={(e) => { setRange([Number(e.target.value), Math.max(range[1], Number(e.target.value))]); setTouched(true); }} />
              </Field>
              <Field label="To line">
                <input type="number" className={inputCls} min={range[0]} max={lines.length} value={range[1]} onChange={(e) => { setRange([range[0], Number(e.target.value)]); setTouched(true); }} />
              </Field>
              <Field label="Docs version">
                <select className={inputCls} value={versionId} onChange={(e) => setVersionId(e.target.value)}>
                  {p.versions.map((v) => <option key={v.id} value={v.id}>v{v.version_number}</option>)}
                </select>
              </Field>
            </div>
            <div className="grid gap-4 md:grid-cols-2">
              <div>
                <div className="mb-1 font-mono text-[11px] uppercase tracking-[0.12em] text-mute">Original (read-only)</div>
                <pre aria-label="Original text" className="h-48 overflow-auto border border-fail/40 bg-fail/5 p-3 font-mono text-xs leading-5 text-paper-dim">{valid ? original : 'Pick a valid line range (at most 40 lines).'}</pre>
              </div>
              <div>
                <label htmlFor="replacement" className="mb-1 block font-mono text-[11px] uppercase tracking-[0.12em] text-mute">One replacement (editable)</label>
                <textarea id="replacement" className="h-48 w-full resize-y border border-pass/40 bg-pass/5 p-3 font-mono text-xs leading-5 text-paper focus:border-cyan focus:outline-none" value={replacement} onChange={(e) => { setReplacement(e.target.value); setTouched(true); }} spellCheck={false} />
              </div>
            </div>
            {valid && !unchanged && <div className="mt-3"><DiffView before={original} after={replacement} context={2} maxHeight="max-h-48" /></div>}
            {unchanged && <p className="mt-2 text-xs text-amber">The replacement equals the original. Edit it to run an experiment.</p>}
          </Panel>

          <Panel title="2 · Task and agents">
            <div className="grid gap-4 md:grid-cols-[1fr_1fr]">
              <Field label="Task (identical for every agent)">
                <select className={inputCls} value={scenario} onChange={(e) => setScenario(e.target.value)}>
                  {p.scenarios.map((sc) => <option key={sc.slug} value={sc.slug}>{sc.title}</option>)}
                </select>
              </Field>
              <div className="grid grid-cols-2 gap-3">
                <Field label="Attempts per model" hint="Counts like “2 of 3”.">
                  <select className={inputCls} value={attempts} onChange={(e) => setAttempts(Number(e.target.value))}>{[1, 2, 3, 4, 5].map((n) => <option key={n}>{n}</option>)}</select>
                </Field>
                <Field label="Public replays" hint="Budget for visitors.">
                  <select className={inputCls} value={budget} onChange={(e) => setBudget(Number(e.target.value))}>{[0, 1, 2, 3, 5, 10].map((n) => <option key={n}>{n}</option>)}</select>
                </Field>
              </div>
            </div>
            <div className="mt-4 mb-1 font-mono text-[11px] uppercase tracking-[0.12em] text-mute">Two models (pick up to two)</div>
            <ul className="grid gap-2 md:grid-cols-2">
              {ordered.map((m) => {
                const k = String(m.key);
                const on = models.includes(k);
                const off = m.status === 'UNAVAILABLE';
                return (
                  <li key={k}>
                    <label className={cx('flex items-start gap-3 border p-3', off ? 'cursor-not-allowed border-ink-700 bg-ink-900 opacity-60' : on ? 'cursor-pointer border-cyan/60 bg-cyan/5' : 'cursor-pointer border-ink-700 bg-ink-900 hover:border-ink-500')}>
                      <input type="checkbox" disabled={off} checked={on} onChange={() => toggle(k)} className="mt-1 accent-[#35e0d0]" />
                      <div className="min-w-0">
                        <div className="flex flex-wrap items-center gap-2"><span className="font-semibold">{MODEL_LABELS[k]?.name ?? k}</span>{m.mode === 'SIMULATED' && <ModeBadge label="SIMULATED" />}</div>
                        <div className="truncate font-mono text-[11px] text-mute">{m.modelId}</div>
                        {off && <div className="mt-1 text-xs text-mute">Unavailable: {m.reason}</div>}
                      </div>
                    </label>
                  </li>
                );
              })}
            </ul>
          </Panel>
        </div>

        <Panel title="3 · Run" className="h-fit">
          <div className="space-y-3 text-sm">
            <p className="text-paper-dim">
              {2 * attempts * models.length * 1} unit{2 * attempts * models.length === 1 ? '' : 's'}: original and replacement × {models.length || 0} model{models.length === 1 ? '' : 's'} × {attempts} attempt{attempts === 1 ? '' : 's'}.
              {liveSelected.length > 0 ? ' Live models make billable calls through Netlify AI Gateway.' : ' No live model is selected: this run uses SIMULATED scripted agents (not AI models), labelled as such everywhere.'}
            </p>
            {liveSelected.length > 0 && (
              <label className="flex items-start gap-2 border border-amber/40 bg-amber/5 p-3 text-paper">
                <input type="checkbox" checked={confirm} onChange={(e) => setConfirm(e.target.checked)} className="mt-1 accent-[#f2b441]" />
                <span>I understand this makes billable inference calls, and that up to {budget} public replay{budget === 1 ? '' : 's'} of {2 * liveSelected.length} calls each may be spent by visitors of the shared link.</span>
              </label>
            )}
            {error && <ErrorBox error={error} />}
            <Button variant="primary" className="w-full" disabled={busy || !valid || unchanged || models.length === 0 || !scenario || (liveSelected.length > 0 && !confirm)} onClick={submit}>
              {busy ? 'Creating…' : 'Run the experiment'}
            </Button>
            <p className="text-xs text-mute">Execution starts on the next screen and can be cancelled. Your original documentation version is never modified: the replacement is stored as a new immutable version.</p>
          </div>
        </Panel>
      </div>
    </>
  );
}
