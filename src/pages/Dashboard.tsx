import { Link, useNavigate } from 'react-router-dom';
import { useState } from 'react';
import { Button, Empty, ErrorBox, LinkButton, ModeBadge, PageHeader, Panel, Spinner, Stat, Tag } from '../components/ui';
import { api, ApiError } from '../lib/api';
import { ago, pct } from '../lib/format';
import { useApi } from '../lib/hooks';
import type { RunLabel, WorkspaceSummary } from '../lib/types';

interface DashboardData {
  workspaces: WorkspaceSummary[];
  activeRuns: { id: string; workspace_id: string; status: string; label: RunLabel; created_at: string; workspace_name: string }[];
  criticalFailures: number;
  recentChanges: { id: string; version_number: number; change_note: string; created_at: string; created_by: string; workspace_name: string; workspace_id: string }[];
}

export function Dashboard() {
  const d = useApi<DashboardData>('/api/dashboard', { pollMs: 5000 });
  const nav = useNavigate();
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<ApiError | null>(null);

  const seed = async () => {
    setBusy(true);
    setErr(null);
    try {
      const r = await api<{ workspaceId: string }>('/api/demo/seed', { method: 'POST' });
      nav(`/app/p/${r.workspaceId}`);
    } catch (e) {
      setErr(e as ApiError);
      setBusy(false);
    }
  };

  if (d.loading) return <Spinner />;
  if (d.error && !d.data) return <ErrorBox error={d.error} onRetry={d.reload} />;
  const data = d.data as DashboardData;
  const withRuns = data.workspaces.filter((w) => w.latest_aggregates);
  const attempted = withRuns.reduce((n, w) => n + (w.latest_aggregates?.attempted ?? 0), 0);
  const passed = withRuns.reduce((n, w) => n + (w.latest_aggregates?.passed ?? 0), 0);

  return (
    <>
      <PageHeader eyebrow="Laboratory" title="Documentation projects">
        <Button onClick={seed} disabled={busy}>{busy ? 'Preparing…' : 'Load demo project'}</Button>
        <LinkButton to="/app/ingest" variant="primary">New project</LinkButton>
      </PageHeader>
      {err && <div className="mb-4"><ErrorBox error={err} /></div>}

      <div className="mb-6 grid grid-cols-2 gap-6 md:grid-cols-4">
        <Stat label="Projects" value={data.workspaces.length} />
        <Stat label="Active evaluations" value={data.activeRuns.length} tone={data.activeRuns.length ? 'cyan' : undefined} />
        <Stat label="Critical / high failures" value={data.criticalFailures} sub="unrecovered, latest run per project" tone={data.criticalFailures ? 'fail' : undefined} />
        <Stat label="Cross-model task success" value={attempted ? pct(passed / attempted) : '—'} sub={attempted ? `${passed} of ${attempted} attempted tasks, latest runs` : 'no completed runs yet'} tone="cyan" />
      </div>

      <div className="grid gap-6 lg:grid-cols-[2fr_1fr]">
        <Panel title="Projects" pad={false}>
          {data.workspaces.length === 0 ? (
            <div className="p-4">
              <Empty title="No projects yet" action={<LinkButton to="/app/ingest" variant="primary">Ingest documentation</LinkButton>}>
                Submit a documentation URL, llms.txt, Markdown, OpenAPI file or pasted text, or load the demo project to see the full workflow without credentials.
              </Empty>
            </div>
          ) : (
            <table className="w-full text-sm">
              <thead>
                <tr className="border-b border-ink-700 text-left font-mono text-[10px] uppercase tracking-[0.14em] text-mute">
                  <th className="px-4 py-2 font-normal">Project</th>
                  <th className="px-2 py-2 font-normal">Versions</th>
                  <th className="px-2 py-2 font-normal">Runs</th>
                  <th className="px-2 py-2 font-normal">Latest success</th>
                </tr>
              </thead>
              <tbody>
                {data.workspaces.map((w) => (
                  <tr key={w.id} className="border-b border-ink-800 hover:bg-ink-800/60">
                    <td className="px-4 py-3">
                      <Link to={`/app/p/${w.id}`} className="font-medium text-paper hover:text-cyan">{w.name}</Link>
                      <div className="mt-0.5 flex gap-1.5">{w.is_demo && <ModeBadge label="DEMO" />}</div>
                    </td>
                    <td className="px-2 py-3 font-mono text-paper-dim">{w.versions}</td>
                    <td className="px-2 py-3 font-mono text-paper-dim">{w.runs}</td>
                    <td className="px-2 py-3">
                      {w.latest_aggregates ? (
                        <span className="inline-flex items-center gap-2">
                          <span className="font-mono text-paper">{pct(w.latest_aggregates.successRate)}</span>
                          {w.latest_label && <ModeBadge label={w.latest_label} />}
                          {w.latest_run_id && <Link className="font-mono text-xs text-cyan hover:underline" to={`/app/runs/${w.latest_run_id}`}>report</Link>}
                        </span>
                      ) : (
                        <span className="text-mute">not run</span>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </Panel>

        <div className="space-y-6">
          <Panel title="Active evaluations">
            {data.activeRuns.length === 0 ? (
              <p className="text-sm text-mute">Nothing is running.</p>
            ) : (
              <ul className="space-y-2">
                {data.activeRuns.map((r) => (
                  <li key={r.id} className="flex items-center justify-between gap-2 text-sm">
                    <span className="truncate">{r.workspace_name}</span>
                    <span className="flex items-center gap-2">
                      <ModeBadge label={r.label} />
                      <Link className="font-mono text-xs text-cyan hover:underline" to={`/app/runs/${r.id}/live`}>{r.status === 'QUEUED' ? 'start' : 'watch'}</Link>
                    </span>
                  </li>
                ))}
              </ul>
            )}
          </Panel>
          <Panel title="Recent documentation changes">
            {data.recentChanges.length === 0 ? (
              <p className="text-sm text-mute">No versions yet.</p>
            ) : (
              <ul className="space-y-3">
                {data.recentChanges.map((c) => (
                  <li key={c.id} className="text-sm">
                    <div className="flex items-center gap-2">
                      <Tag tone="cyan">v{c.version_number}</Tag>
                      <Link to={`/app/p/${c.workspace_id}`} className="truncate text-paper hover:text-cyan">{c.workspace_name}</Link>
                    </div>
                    <div className="mt-0.5 text-xs text-mute">{c.change_note || 'No note'} · {c.created_by} · {ago(c.created_at)}</div>
                  </li>
                ))}
              </ul>
            )}
          </Panel>
        </div>
      </div>
    </>
  );
}
