import { useEffect, useMemo, useState } from 'react';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { Button, ErrorBox, ModeBadge, PageHeader, Panel, Spinner, Tag, cx, inputCls } from '../components/ui';
import { api, ApiError } from '../lib/api';
import { MODEL_LABELS, MODEL_ORDER, num, usd } from '../lib/format';
import { useApi } from '../lib/hooks';
import type { ModelAvailability, RunLimits, RunRow, SettingsResponse, VersionSummary } from '../lib/types';

interface Estimate {
  estimate: { liveModels: number; units: number; maxInputTokens: number; maxOutputTokens: number; maxCostUsd: number | null; costNote: string };
  docTokens: number;
}

export function LaunchRun() {
  const { workspaceId } = useParams();
  const [sp] = useSearchParams();
  const nav = useNavigate();
  const project = useApi<{ workspace: { name: string }; contractKind: string; scenarios: { slug: string; title: string; exercises: string[] }[]; versions: VersionSummary[]; runs: RunRow[] }>(`/api/workspaces/${workspaceId}`);
  const settings = useApi<SettingsResponse>('/api/settings');
  const [versionId, setVersionId] = useState(sp.get('version') ?? '');
  const [models, setModels] = useState<string[]>([]);
  const [scenarios, setScenarios] = useState<string[]>([]);
  const [limits, setLimits] = useState<Partial<RunLimits>>({});
  const [confirm, setConfirm] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<ApiError | null>(null);
  const [est, setEst] = useState<Estimate | null>(null);

  useEffect(() => {
    if (project.data && !versionId) setVersionId(project.data.versions[0]?.id ?? '');
  }, [project.data, versionId]);
  useEffect(() => {
    if (project.data && scenarios.length === 0) setScenarios(project.data.scenarios.map((s) => s.slug));
  }, [project.data, scenarios.length]);

  // "Run the same suite again": copy models and scenarios from an earlier run so comparisons stay fair.
  const repeat = sp.get('repeat');
  useEffect(() => {
    if (!repeat) return;
    let off = false;
    api<{ run: RunRow }>(`/api/runs/${repeat}`)
      .then((r) => {
        if (off) return;
        setModels(r.run.config.models.map((m) => m.key));
        setScenarios(r.run.config.scenarios);
        setLimits({ ...r.run.config.limits });
      })
      .catch(() => undefined);
    return () => {
      off = true;
    };
  }, [repeat]);

  const avail = useMemo(() => {
    const m = new Map<string, ModelAvailability>();
    settings.data?.models.forEach((x) => m.set(String(x.key), x));
    return m;
  }, [settings.data]);

  // Default selection: every available live model; otherwise the clearly labelled scripted agent.
  useEffect(() => {
    if (!settings.data || models.length > 0) return;
    const live = settings.data.models.filter((m) => m.mode === 'LIVE' && m.status !== 'UNAVAILABLE').map((m) => String(m.key));
    setModels(live.length ? live : ['doc-follower']);
  }, [settings.data, models.length]);
  const liveSelected = models.filter((k) => avail.get(k)?.mode === 'LIVE' && avail.get(k)?.status !== 'UNAVAILABLE');
  const maxScenarios = limits.maxScenarios ?? settings.data?.defaults.maxScenarios ?? 6;

  useEffect(() => {
    if (!versionId || models.length === 0 || scenarios.length === 0) return;
    let off = false;
    api<Estimate>('/api/runs/estimate', { method: 'POST', body: { versionId, models, scenarios, limits } })
      .then((e) => !off && setEst(e))
      .catch(() => !off && setEst(null));
    return () => {
      off = true;
    };
  }, [versionId, models, scenarios, limits]);

  if (project.loading || settings.loading) return <Spinner />;
  if (project.error) return <ErrorBox error={project.error} />;
  if (settings.error) return <ErrorBox error={settings.error} />;
  const s = settings.data as SettingsResponse;
  const p = project.data!;

  const launch = async () => {
    setBusy(true);
    setError(null);
    try {
      const r = await api<{ run: RunRow }>('/api/runs', { method: 'POST', body: { versionId, models, scenarios, limits, confirmLive: confirm, idempotencyKey: crypto.randomUUID() } });
      nav(`/app/runs/${r.run.id}/live?autostart=1`);
    } catch (e) {
      setError(e as ApiError);
      setBusy(false);
    }
  };

  const toggle = (list: string[], set: (v: string[]) => void, k: string) => set(list.includes(k) ? list.filter((x) => x !== k) : [...list, k]);
  const ordered = [...s.models].sort((a, b) => MODEL_ORDER.indexOf(String(a.key)) - MODEL_ORDER.indexOf(String(b.key)));
  const availableLive = ordered.filter((m) => m.mode === 'LIVE' && m.status !== 'UNAVAILABLE').map((m) => String(m.key));

  return (
    <>
      <PageHeader eyebrow={`Project · ${p.workspace.name}`} title="Launch an evaluation" />
      {p.contractKind === 'none' && (
        <div className="mb-6"><ErrorBox error="This project has no reference API contract, so there is nothing to execute against and no findings can be computed. Attach your OpenAPI operation with Bring your API (left menu), or ingest the AcmePay demo documentation." /></div>
      )}
      <div className="grid gap-6 lg:grid-cols-[1.5fr_1fr]">
        <div className="space-y-6">
          <Panel title="1 · Documentation version">
            <select className={inputCls} value={versionId} onChange={(e) => setVersionId(e.target.value)} aria-label="Documentation version">
              {p.versions.map((v) => (
                <option key={v.id} value={v.id}>v{v.version_number} · {v.change_note || 'no note'} · {v.run_count} run(s)</option>
              ))}
            </select>
            <p className="mt-2 text-xs text-mute">The exact stored text of this version is what every agent receives. Re-running an older version is always possible.</p>
          </Panel>

          <Panel
            title="2 · Agents"
            aside={
              <>
                <Button small onClick={() => setModels(availableLive.slice(0, 2))} disabled={availableLive.length === 0}>Smoke test (2 models)</Button>
                <Button small onClick={() => setModels(ordered.filter((m) => m.status !== 'UNAVAILABLE').map((m) => String(m.key)))}>All available</Button>
              </>
            }
          >
            <ul className="grid gap-2 md:grid-cols-2">
              {ordered.map((m) => {
                const k = String(m.key);
                const on = models.includes(k);
                return (
                  <li key={k}>
                    <label className={cx('flex cursor-pointer items-start gap-3 border p-3', on ? 'border-cyan/60 bg-cyan/5' : 'border-ink-700 bg-ink-900 hover:border-ink-500')}>
                      <input type="checkbox" checked={on} onChange={() => toggle(models, setModels, k)} className="mt-1 accent-[#35e0d0]" />
                      <div className="min-w-0 flex-1">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="font-semibold">{MODEL_LABELS[k]?.name ?? k}</span>
                          <Tag tone={m.status === 'UNAVAILABLE' ? 'neutral' : m.status === 'AVAILABLE' ? 'pass' : 'cyan'}>{m.status.toLowerCase()}</Tag>
                          {m.mode === 'SIMULATED' && <ModeBadge label="SIMULATED" />}
                        </div>
                        <div className="truncate font-mono text-[11px] text-mute">{m.provider} · {m.modelId}</div>
                        {m.status === 'UNAVAILABLE' && <div className="mt-1 text-xs text-mute">{on ? 'Will be recorded as UNAVAILABLE in the run (not run, never a success). ' : ''}{m.reason}</div>}
                        {m.mode === 'SIMULATED' && <div className="mt-1 text-xs text-amber">Deterministic scripted agent for pipeline testing. Not an AI model.</div>}
                      </div>
                    </label>
                  </li>
                );
              })}
            </ul>
          </Panel>

          <Panel title={`3 · Scenarios (max ${maxScenarios})`}>
            <ul className="grid gap-2 md:grid-cols-2">
              {p.scenarios.map((sc) => (
                <li key={sc.slug}>
                  <label className="flex cursor-pointer items-start gap-3 border border-ink-700 bg-ink-900 p-3 hover:border-ink-500">
                    <input type="checkbox" checked={scenarios.includes(sc.slug)} onChange={() => toggle(scenarios, setScenarios, sc.slug)} className="mt-1 accent-[#35e0d0]" />
                    <div>
                      <div className="text-sm">{sc.title}</div>
                      <div className="font-mono text-[11px] text-mute">{sc.exercises.join(' · ')}</div>
                    </div>
                  </label>
                </li>
              ))}
            </ul>
          </Panel>

          <Panel title="4 · Execution limits (identical for every agent)">
            <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
              {(
                [
                  ['maxTurns', 'Max turns'],
                  ['maxRequests', 'Max API requests'],
                  ['maxOutputTokens', 'Output tokens / turn'],
                  ['timeoutMs', 'Timeout (ms)'],
                  ['maxRetries', 'Provider retries'],
                  ['concurrency', 'Concurrency'],
                ] as const
              ).map(([k, label]) => (
                <label key={k} className="block">
                  <span className="mb-1 block font-mono text-[10px] uppercase tracking-wider text-mute">{label}</span>
                  <input type="number" className={inputCls} value={limits[k] ?? s.defaults[k]} onChange={(e) => setLimits({ ...limits, [k]: Number(e.target.value) })} />
                </label>
              ))}
            </div>
          </Panel>
        </div>

        <div className="space-y-6">
          <Panel title="Cost and resource estimate">
            {!est ? (
              <p className="text-sm text-mute">Select a version, agents and scenarios.</p>
            ) : (
              <dl className="grid grid-cols-2 gap-3 text-sm">
                <div><dt className="font-mono text-[10px] uppercase tracking-wider text-mute">Live units</dt><dd className="font-mono text-lg">{est.estimate.units}</dd></div>
                <div><dt className="font-mono text-[10px] uppercase tracking-wider text-mute">Docs size</dt><dd className="font-mono text-lg">~{num(est.docTokens)} tok</dd></div>
                <div><dt className="font-mono text-[10px] uppercase tracking-wider text-mute">Max input tokens</dt><dd className="font-mono">{num(est.estimate.maxInputTokens)}</dd></div>
                <div><dt className="font-mono text-[10px] uppercase tracking-wider text-mute">Max output tokens</dt><dd className="font-mono">{num(est.estimate.maxOutputTokens)}</dd></div>
                <div className="col-span-2"><dt className="font-mono text-[10px] uppercase tracking-wider text-mute">Max cost</dt><dd className="font-mono text-lg">{usd(est.estimate.maxCostUsd)}</dd><p className="text-xs text-mute">{est.estimate.costNote}</p></div>
              </dl>
            )}
          </Panel>

          <Panel title="Launch">
            <div className="space-y-4">
              {liveSelected.length > 0 ? (
                <label className="flex items-start gap-2 border border-amber/40 bg-amber/5 p-3 text-sm text-paper">
                  <input type="checkbox" checked={confirm} onChange={(e) => setConfirm(e.target.checked)} className="mt-1 accent-[#f2b441]" />
                  <span>I understand this makes billable inference calls to {liveSelected.length} model{liveSelected.length > 1 ? 's' : ''} through Netlify AI Gateway, up to the limits above.</span>
                </label>
              ) : (
                <p className="text-sm text-paper-dim">No live model is selected. This run will not use AI inference or credits.</p>
              )}
              {error && (
                <div>
                  <ErrorBox error={error} />
                  {error.code === 'DUPLICATE_RUN' && !!(error.details as { runId?: string } | undefined)?.runId && (
                    <Link className="mt-2 inline-block font-mono text-xs text-cyan hover:underline" to={`/app/runs/${(error.details as { runId: string }).runId}/live`}>Open the existing run →</Link>
                  )}
                </div>
              )}
              <Button variant="primary" className="w-full" disabled={busy || !versionId || models.length === 0 || scenarios.length === 0 || scenarios.length > maxScenarios || (liveSelected.length > 0 && !confirm)} onClick={launch}>
                {busy ? 'Creating run…' : 'Create run'}
              </Button>
              <p className="text-xs text-mute">Execution starts on the next screen and can be cancelled at any time. Nothing reruns automatically after you edit documentation.</p>
            </div>
          </Panel>
        </div>
      </div>
    </>
  );
}
