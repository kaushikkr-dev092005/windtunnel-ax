import { useEffect, useMemo, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { Heatmap, HeatmapLegend } from '../components/Heatmap';
import { TraceView } from '../components/TraceView';
import { Button, ErrorBox, LinkButton, ModeBadge, PageHeader, Panel, SEVERITY_TONE, Spinner, Stat, Tag, cx, inputCls } from '../components/ui';
import { MODEL_LABELS, ms, num, pct, usd, when } from '../lib/format';
import { useApi } from '../lib/hooks';
import { FAILURE_CATEGORIES } from '@shared/types';
import type { FindingDTO, HeatmapResponse, RunDetail, RunRow, TraceResponse, VersionSummary } from '../lib/types';

type Cell = HeatmapResponse['cells'][number];
const SEVERITIES = ['CRITICAL', 'HIGH', 'MEDIUM', 'LOW'];
const ATTRIBUTIONS = ['DOC_DEFECT', 'MODEL_BEHAVIOR', 'SANDBOX_DEFECT', 'INFRASTRUCTURE', 'EVALUATION_UNCERTAINTY'];

function Drawer({ cell, rowLabel, runId, versionId, onClose }: { cell: Cell; rowLabel: string; runId: string; versionId: string; onClose: () => void }) {
  const [idx, setIdx] = useState(0);
  useEffect(() => setIdx(0), [cell.rowId, cell.modelKey]);
  const metricId = cell.metricIds[idx];
  const trace = useApi<TraceResponse>(metricId ? `/api/metrics/${metricId}/trace` : null);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && onClose();
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);
  return (
    <div className="fixed inset-0 z-30 flex justify-end" role="dialog" aria-modal="true" aria-label="Execution details">
      <button className="absolute inset-0 bg-black/60" aria-label="Close details" onClick={onClose} />
      <aside className="relative z-10 h-full w-full max-w-3xl overflow-y-auto border-l border-ink-600 bg-ink-900 p-5">
        <div className="mb-4 flex items-start justify-between gap-4">
          <div>
            <div className="font-mono text-[10px] uppercase tracking-[0.14em] text-mute">{MODEL_LABELS[cell.modelKey]?.name ?? cell.modelKey} × {rowLabel}</div>
          </div>
          <Button small onClick={onClose}>Close (Esc)</Button>
        </div>
        {cell.metricIds.length > 1 && (
          <div className="mb-4 flex flex-wrap gap-1.5">
            {cell.metricIds.map((id, i) => (
              <Button key={id} small variant={i === idx ? 'primary' : 'ghost'} onClick={() => setIdx(i)}>Execution {i + 1}</Button>
            ))}
          </div>
        )}
        {trace.loading && <Spinner />}
        {trace.error && <ErrorBox error={trace.error} />}
        {trace.data && <TraceView data={trace.data} runId={runId} versionId={versionId} />}
      </aside>
    </div>
  );
}

export function RunResults() {
  const { runId } = useParams();
  const nav = useNavigate();
  const detail = useApi<RunDetail>(`/api/runs/${runId}`, { pollMs: 3000, keepPolling: (d) => d.run.status === 'QUEUED' || d.run.status === 'RUNNING' });
  const [rows, setRows] = useState<'scenario' | 'endpoint' | 'section'>('scenario');
  const [f, setF] = useState({ category: '', severity: '', model: '', scenario: '', attribution: '' });
  const [tab, setTab] = useState<'heatmap' | 'findings'>('heatmap');
  const [sel, setSel] = useState<Cell | null>(null);
  const [since, setSince] = useState('');
  const [versionFilter, setVersionFilter] = useState('');

  const q = useMemo(() => {
    const p = new URLSearchParams({ rows });
    Object.entries(f).forEach(([k, v]) => v && p.set(k, v));
    return p.toString();
  }, [rows, f]);
  const active = detail.data?.run.status === 'QUEUED' || detail.data?.run.status === 'RUNNING';
  const heat = useApi<HeatmapResponse>(`/api/runs/${runId}/heatmap?${q}`, { pollMs: 3000, keepPolling: () => Boolean(active) });
  const findings = useApi<{ findings: (FindingDTO & { metricId: string })[] }>(`/api/findings?runId=${runId}${Object.entries(f).filter(([, v]) => v).map(([k, v]) => `&${k}=${encodeURIComponent(v)}`).join('')}`);
  const wid = detail.data?.run.workspace_id;
  const siblings = useApi<{ runs: (RunRow & { version_number: number })[] }>(wid ? `/api/runs?workspaceId=${wid}${versionFilter ? `&versionId=${versionFilter}` : ''}${since ? `&since=${since}` : ''}` : null);
  const versions = useApi<{ versions: VersionSummary[] }>(wid ? `/api/workspaces/${wid}` : null);

  if (detail.loading) return <Spinner />;
  if (detail.error && !detail.data) return <ErrorBox error={detail.error} onRetry={detail.reload} />;
  const d = detail.data as RunDetail;
  const agg = d.run.aggregates;
  const version = versions.data?.versions.find((v) => v.id === d.run.version_id);
  const rowLabel = (cell: Cell) => heat.data?.rows.find((r) => r.id === cell.rowId)?.label ?? cell.rowId;
  const set = (k: keyof typeof f) => (e: React.ChangeEvent<HTMLSelectElement>) => setF({ ...f, [k]: e.target.value });

  return (
    <>
      <PageHeader eyebrow={<>Hallucination heatmap <ModeBadge label={d.run.label} /> {version && <Tag tone="cyan">docs v{version.version_number}</Tag>}</>} title={`Run ${d.run.id.slice(0, 8)} · ${d.run.status.toLowerCase()}`}>
        {active && <LinkButton to={`/app/runs/${d.run.id}/live`} variant="primary">Open control room</LinkButton>}
        {!active && <LinkButton to={`/app/versions/${d.run.version_id}/repair`}>Repair docs</LinkButton>}
        <LinkButton to={`/app/p/${d.run.workspace_id}`}>Project</LinkButton>
      </PageHeader>

      {agg ? (
        <div className="mb-6 grid grid-cols-2 gap-6 md:grid-cols-3 xl:grid-cols-6">
          <Stat label="Task success" value={pct(agg.successRate)} sub={`${agg.passed} of ${agg.attempted} attempted`} tone="cyan" />
          <Stat label="Clean first try" value={pct(agg.firstTryCleanRate)} sub="no contract violations" />
          <Stat label="Findings" value={agg.findings} tone="amber" />
          <Stat label="Infra / not run" value={`${agg.infra} / ${agg.notRun}`} sub="excluded from success rate" />
          <Stat label="Tokens" value={d.run.label === 'SIMULATED' ? 'n/a' : num(agg.inputTokens + agg.outputTokens)} sub={d.run.label === 'SIMULATED' ? 'scripted agent' : `${num(agg.inputTokens)} in · ${num(agg.outputTokens)} out`} />
          <Stat label="Cost / time" value={usd(agg.costUsd)} sub={`${ms(agg.durationMs)} agent time${agg.costUsd === null ? ' · pricing not configured' : ''}`} />
        </div>
      ) : (
        <p className="mb-6 border border-ink-700 p-3 text-sm text-mute">This run has not finished. Showing persisted results so far.</p>
      )}

      <Panel title="Filters" className="mb-4">
        <div className="grid grid-cols-2 gap-3 md:grid-cols-4 xl:grid-cols-8">
          <label className="block"><span className="mb-1 block font-mono text-[10px] uppercase tracking-wider text-mute">Failure category</span>
            <select className={inputCls} value={f.category} onChange={set('category')}><option value="">All</option>{FAILURE_CATEGORIES.map((c) => <option key={c}>{c}</option>)}</select></label>
          <label className="block"><span className="mb-1 block font-mono text-[10px] uppercase tracking-wider text-mute">Severity</span>
            <select className={inputCls} value={f.severity} onChange={set('severity')}><option value="">All</option>{SEVERITIES.map((c) => <option key={c}>{c}</option>)}</select></label>
          <label className="block"><span className="mb-1 block font-mono text-[10px] uppercase tracking-wider text-mute">Attribution</span>
            <select className={inputCls} value={f.attribution} onChange={set('attribution')}><option value="">All</option>{ATTRIBUTIONS.map((c) => <option key={c} value={c}>{c.replace(/_/g, ' ').toLowerCase()}</option>)}</select></label>
          <label className="block"><span className="mb-1 block font-mono text-[10px] uppercase tracking-wider text-mute">Model</span>
            <select className={inputCls} value={f.model} onChange={set('model')}><option value="">All</option>{d.modelRuns.map((m) => <option key={m.model_key} value={m.model_key}>{MODEL_LABELS[m.model_key]?.name ?? m.model_key}</option>)}</select></label>
          <label className="block"><span className="mb-1 block font-mono text-[10px] uppercase tracking-wider text-mute">Scenario</span>
            <select className={inputCls} value={f.scenario} onChange={set('scenario')}><option value="">All</option>{d.scenarios.map((s) => <option key={s.slug} value={s.slug}>{s.slug}</option>)}</select></label>
          <label className="block"><span className="mb-1 block font-mono text-[10px] uppercase tracking-wider text-mute">Docs version</span>
            <select className={inputCls} value={versionFilter} onChange={(e) => setVersionFilter(e.target.value)}><option value="">All</option>{versions.data?.versions.map((v) => <option key={v.id} value={v.id}>v{v.version_number}</option>)}</select></label>
          <label className="block"><span className="mb-1 block font-mono text-[10px] uppercase tracking-wider text-mute">Evaluated since</span>
            <input type="date" className={inputCls} value={since} onChange={(e) => setSince(e.target.value)} /></label>
          <label className="block"><span className="mb-1 block font-mono text-[10px] uppercase tracking-wider text-mute">Run</span>
            <select className={inputCls} value={d.run.id} onChange={(e) => nav(`/app/runs/${e.target.value}`)}>
              {!siblings.data?.runs.some((r) => r.id === d.run.id) && <option value={d.run.id}>{d.run.id.slice(0, 8)} (current)</option>}
              {siblings.data?.runs.map((r) => <option key={r.id} value={r.id}>v{r.version_number} · {r.label} · {when(r.created_at)}</option>)}
            </select></label>
        </div>
        {(f.category || f.severity || f.attribution || f.model || f.scenario) && <Button small className="mt-3" onClick={() => setF({ category: '', severity: '', model: '', scenario: '', attribution: '' })}>Clear filters</Button>}
      </Panel>

      <div className="mb-3 flex flex-wrap items-center justify-between gap-3">
        <div role="tablist" className="flex border border-ink-700">
          {(['heatmap', 'findings'] as const).map((t) => (
            <button key={t} role="tab" aria-selected={tab === t} onClick={() => setTab(t)} className={cx('px-4 py-1.5 text-sm capitalize', tab === t ? 'bg-ink-700 text-paper' : 'text-mute hover:text-paper')}>{t}</button>
          ))}
        </div>
        {tab === 'heatmap' && (
          <div role="tablist" className="flex border border-ink-700" aria-label="Row dimension">
            {(['scenario', 'endpoint', 'section'] as const).map((r) => (
              <button key={r} role="tab" aria-selected={rows === r} onClick={() => setRows(r)} className={cx('px-3 py-1.5 text-xs', rows === r ? 'bg-ink-700 text-paper' : 'text-mute hover:text-paper')}>{r === 'section' ? 'Doc sections' : `${r[0]!.toUpperCase()}${r.slice(1)}s`}</button>
            ))}
          </div>
        )}
      </div>

      {tab === 'heatmap' ? (
        <Panel pad={false}>
          <div className="p-3">
            {heat.loading && !heat.data ? <Spinner /> : heat.error && !heat.data ? <ErrorBox error={heat.error} /> : heat.data && <Heatmap data={heat.data} onSelect={setSel} selectedKey={sel ? `${sel.rowId}|${sel.modelKey}` : null} />}
          </div>
          <div className="border-t border-ink-700 p-3"><HeatmapLegend />
            <p className="mt-2 text-xs text-mute">Every cell is read from persisted executions. Click a cell to inspect the agent trace, the actual API request and response, the failed assertion and the documentation passage involved.</p></div>
        </Panel>
      ) : (
        <Panel pad={false}>
          {findings.loading ? <Spinner /> : findings.data?.findings.length ? (
            <table className="w-full text-sm">
              <thead><tr className="border-b border-ink-700 text-left font-mono text-[10px] uppercase tracking-[0.14em] text-mute"><th className="px-4 py-2 font-normal">Severity</th><th className="px-2 py-2 font-normal">Category</th><th className="px-2 py-2 font-normal">Model</th><th className="px-2 py-2 font-normal">Scenario</th><th className="px-2 py-2 font-normal">Attribution</th><th className="px-2 py-2 font-normal">Conf.</th><th /></tr></thead>
              <tbody>
                {findings.data.findings.map((x) => (
                  <tr key={x.id} className="border-b border-ink-800 hover:bg-ink-800/60">
                    <td className="px-4 py-2"><Tag tone={SEVERITY_TONE[x.severity]}>{x.severity}</Tag></td>
                    <td className="px-2 py-2 font-mono text-xs">{x.category}{x.rootCauseCategory && <div className="text-amber">↳ {x.rootCauseCategory}</div>}</td>
                    <td className="px-2 py-2">{MODEL_LABELS[x.modelKey]?.name ?? x.modelKey}</td>
                    <td className="px-2 py-2 font-mono text-xs text-paper-dim">{x.scenarioSlug}</td>
                    <td className="px-2 py-2 text-xs">{x.attribution.replace(/_/g, ' ').toLowerCase()}{x.recovered && <span className="text-pass"> · recovered</span>}</td>
                    <td className="px-2 py-2 font-mono text-xs">{Math.round(x.confidence * 100)}%</td>
                    <td className="px-2 py-2"><Link className="font-mono text-xs text-cyan hover:underline" to={`/app/runs/${runId}/investigate/${x.metricId}`}>investigate</Link></td>
                  </tr>
                ))}
              </tbody>
            </table>
          ) : <div className="p-6 text-sm text-mute">No findings match.</div>}
        </Panel>
      )}

      {sel && <Drawer cell={sel} rowLabel={rowLabel(sel)} runId={d.run.id} versionId={d.run.version_id} onClose={() => setSel(null)} />}
    </>
  );
}
