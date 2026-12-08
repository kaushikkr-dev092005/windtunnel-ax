import { useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { Button, Empty, ErrorBox, LinkButton, ModeBadge, PageHeader, Panel, Spinner, Tag } from '../components/ui';
import { download } from '../lib/api';
import { ago, pct, when } from '../lib/format';
import { useApi } from '../lib/hooks';
import type { RunAggregates, RunLabel, VersionSummary } from '../lib/types';

interface ExperimentItem {
  id: string;
  kind: 'sentence' | 'pr';
  title: string;
  label: RunLabel;
  attempts: number;
  created_at: string;
  published_at: string | null;
  share_token: string | null;
  base_number: number;
  head_number: number;
  active_runs: number;
}

interface ProjectData {
  workspace: { id: string; name: string; is_demo: boolean };
  contractKind: 'acmepay' | 'custom' | 'none';
  contract: { name: string; operation: string } | null;
  experiments: ExperimentItem[];
  versions: VersionSummary[];
  runs: { id: string; version_id: string; version_number: number; status: string; label: RunLabel; aggregates: RunAggregates | null; created_at: string; models: { key: string }[] }[];
}

export function Project() {
  const { workspaceId } = useParams();
  const p = useApi<ProjectData>(`/api/workspaces/${workspaceId}`, { pollMs: 4000 });
  const audit = useApi<{ entries: { id: number; actor: string; action: string; detail: Record<string, unknown>; created_at: string }[] }>(`/api/audit?workspaceId=${workspaceId}`);
  const nav = useNavigate();
  const [pick, setPick] = useState<string[]>([]);

  if (p.loading) return <Spinner />;
  if (p.error && !p.data) return <ErrorBox error={p.error} onRetry={p.reload} />;
  const { workspace, versions, runs, contractKind, contract, experiments } = p.data as ProjectData;
  const latest = versions[0];

  const toggle = (id: string) => setPick((cur) => (cur.includes(id) ? cur.filter((x) => x !== id) : [...cur, id].slice(-2)));

  return (
    <>
      <PageHeader eyebrow={<>Project {workspace.is_demo && <ModeBadge label="DEMO" />} {contract && <Tag title="Findings are computed against this OpenAPI operation">contract: {contract.operation}</Tag>} {contractKind === 'none' && <Tag tone="amber" title="Nothing to execute against">no reference contract</Tag>}</>} title={workspace.name}>
        {latest && <LinkButton to={`/app/versions/${latest.id}/repair`}>Repair studio</LinkButton>}
        {contractKind !== 'none' && latest && <LinkButton to={`/app/p/${workspace.id}/experiment/new?version=${latest.id}`}>Test a sentence</LinkButton>}
        {contractKind !== 'none' && latest && <LinkButton to={`/app/p/${workspace.id}/pr-check?version=${latest.id}`}>PR check</LinkButton>}
        <LinkButton to={`/app/p/${workspace.id}/launch${latest ? `?version=${latest.id}` : ''}`} variant="primary">Launch evaluation</LinkButton>
      </PageHeader>

      <div className="grid gap-6 lg:grid-cols-2">
        <Panel title="Documentation versions (immutable)" pad={false}>
          <ul>
            {versions.map((v) => (
              <li key={v.id} className="flex flex-wrap items-center justify-between gap-2 border-b border-ink-800 px-4 py-3">
                <div>
                  <div className="flex items-center gap-2">
                    <Tag tone="cyan">v{v.version_number}</Tag>
                    <span className="text-sm text-paper">{v.change_note || 'No note'}</span>
                  </div>
                  <div className="mt-1 font-mono text-[11px] text-mute">
                    {v.summary?.endpoints ?? 0} endpoints · {v.summary?.passages ?? 0} passages · {v.run_count} run{v.run_count === 1 ? '' : 's'} · {when(v.created_at)}
                  </div>
                </div>
                <div className="flex gap-1.5">
                  <LinkButton small to={`/app/versions/${v.id}/repair`}>Open</LinkButton>
                  <LinkButton small to={`/app/p/${workspace.id}/launch?version=${v.id}`}>Run</LinkButton>
                  <Button small onClick={() => download(`/api/versions/${v.id}/export?format=markdown`, `docs-v${v.version_number}.md`)}>Export</Button>
                </div>
              </li>
            ))}
          </ul>
        </Panel>

        <Panel
          title="Evaluation runs"
          pad={false}
          aside={
            <Button small variant="primary" disabled={pick.length !== 2} onClick={() => {
              const [a, b] = pick.map((id) => runs.find((r) => r.id === id)).sort((x, y) => +new Date(x!.created_at) - +new Date(y!.created_at));
              nav(`/app/compare?base=${a!.id}&head=${b!.id}`);
            }}>
              Compare selected ({pick.length}/2)
            </Button>
          }
        >
          {runs.length === 0 ? (
            <div className="p-4"><Empty title="No runs yet">Launch an evaluation to see where agents fail.</Empty></div>
          ) : (
            <ul>
              {runs.map((r) => (
                <li key={r.id} className="flex items-center gap-3 border-b border-ink-800 px-4 py-3">
                  <input type="checkbox" aria-label={`Select run for comparison`} checked={pick.includes(r.id)} onChange={() => toggle(r.id)} className="accent-[#35e0d0]" />
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <Tag tone="cyan">v{r.version_number}</Tag>
                      <ModeBadge label={r.label} />
                      <Tag tone={r.status === 'COMPLETED' ? 'pass' : r.status === 'FAILED' || r.status === 'CANCELLED' ? 'fail' : r.status === 'PARTIAL' ? 'amber' : 'cyan'}>{r.status.toLowerCase()}</Tag>
                      {r.aggregates && <span className="font-mono text-sm text-paper">{pct(r.aggregates.successRate)}</span>}
                      <span className="font-mono text-[11px] text-mute">{r.aggregates ? `${r.aggregates.passed}/${r.aggregates.attempted}` : ''}</span>
                    </div>
                    <div className="mt-0.5 font-mono text-[11px] text-mute">{r.models.map((m) => m.key).join(', ')} · {ago(r.created_at)}</div>
                  </div>
                  <Link className="font-mono text-xs text-cyan hover:underline" to={r.status === 'QUEUED' || r.status === 'RUNNING' ? `/app/runs/${r.id}/live` : `/app/runs/${r.id}`}>
                    {r.status === 'QUEUED' ? 'start' : r.status === 'RUNNING' ? 'watch' : 'report'}
                  </Link>
                </li>
              ))}
            </ul>
          )}
        </Panel>
      </div>

      <div className="mt-6">
        <Panel title={`Experiments (${experiments.length})`} pad={false}>
          {experiments.length === 0 ? (
            <div className="p-4"><Empty title="No experiments yet">Change one sentence of the documentation, or check a documentation pull request, and see whether agents complete the same task.</Empty></div>
          ) : (
            <ul>
              {experiments.map((x) => (
                <li key={x.id} className="flex flex-wrap items-center gap-3 border-b border-ink-800 px-4 py-3 text-sm">
                  <Tag tone="cyan">{x.kind === 'sentence' ? 'sentence' : 'PR'}</Tag>
                  <Link to={`/app/experiments/${x.id}`} className="min-w-0 flex-1 truncate text-paper hover:text-cyan">{x.title}</Link>
                  <Tag>v{x.base_number} → v{x.head_number}</Tag>
                  <ModeBadge label={x.label} />
                  {x.active_runs > 0 && <Tag tone="amber">running</Tag>}
                  {x.published_at && <Tag tone="infra">shared</Tag>}
                  <span className="font-mono text-[11px] text-mute">{ago(x.created_at)}</span>
                </li>
              ))}
            </ul>
          )}
        </Panel>
      </div>
      <div className="mt-6">
        <Panel title="Audit trail (document edits and evaluation launches)">
          {audit.data?.entries.length ? (
            <ul className="space-y-1 font-mono text-xs text-paper-dim">
              {audit.data.entries.slice(0, 12).map((e) => (
                <li key={e.id}>
                  <span className="text-mute">{when(e.created_at)}</span> · <span className="text-paper">{e.action}</span> · {e.actor}
                </li>
              ))}
            </ul>
          ) : (
            <p className="text-sm text-mute">No entries.</p>
          )}
        </Panel>
      </div>
    </>
  );
}
