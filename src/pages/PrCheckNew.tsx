import { useEffect, useState } from 'react';
import { useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { Button, ErrorBox, Field, ModeBadge, PageHeader, Panel, Spinner, Tag, cx, inputCls } from '../components/ui';
import { api, ApiError } from '../lib/api';
import { MODEL_LABELS, MODEL_ORDER } from '../lib/format';
import { useApi } from '../lib/hooks';
import type { SettingsResponse } from '../lib/types';

interface Project {
  workspace: { id: string; name: string };
  contractKind: 'acmepay' | 'custom' | 'none';
  scenarios: { slug: string; title: string }[];
  versions: { id: string; version_number: number }[];
}

export function PrCheckNew() {
  const { workspaceId } = useParams();
  const [sp] = useSearchParams();
  const nav = useNavigate();
  const project = useApi<Project>(`/api/workspaces/${workspaceId}`);
  const settings = useApi<SettingsResponse>('/api/settings');
  const [versionId, setVersionId] = useState(sp.get('version') ?? '');
  const [diff, setDiff] = useState('');
  const [pr, setPr] = useState<{ number: number; title: string; description: string } | null>(null);
  const [models, setModels] = useState<string[]>([]);
  const [scenarios, setScenarios] = useState<string[]>([]);
  const [attempts, setAttempts] = useState(1);
  const [confirm, setConfirm] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<ApiError | null>(null);

  useEffect(() => {
    if (project.data && !versionId) setVersionId(project.data.versions[0]?.id ?? '');
  }, [project.data, versionId]);
  useEffect(() => {
    if (project.data && scenarios.length === 0) setScenarios(project.data.scenarios.slice(0, 6).map((s) => s.slug));
  }, [project.data, scenarios.length]);
  useEffect(() => {
    if (!settings.data || models.length > 0) return;
    const live = settings.data.models.filter((m) => m.mode === 'LIVE' && m.status !== 'UNAVAILABLE').map((m) => String(m.key));
    setModels(live.length >= 2 ? live.slice(0, 2) : live.length === 1 ? [live[0] as string] : ['doc-follower']);
  }, [settings.data, models.length]);

  if (project.loading || settings.loading) return <Spinner />;
  if (project.error) return <ErrorBox error={project.error} />;
  const p = project.data as Project;
  const s = settings.data as SettingsResponse;
  const ordered = [...s.models].sort((a, b) => MODEL_ORDER.indexOf(String(a.key)) - MODEL_ORDER.indexOf(String(b.key)));
  const liveSelected = models.filter((k) => s.models.find((m) => String(m.key) === k)?.mode === 'LIVE');
  const toggle = (k: string) => setModels((cur) => (cur.includes(k) ? cur.filter((x) => x !== k) : cur.length >= 2 ? [...cur.slice(1), k] : [...cur, k]));

  const loadExample = async () => {
    const r = await api<{ pr: { number: number; title: string; description: string; diff: string } }>('/api/demo/pr-example');
    setDiff(r.pr.diff);
    setPr({ number: r.pr.number, title: r.pr.title, description: r.pr.description });
    setVersionId(p.versions.at(-1)?.id ?? versionId); // the example diff applies to the original version (the oldest)
    setScenarios(p.scenarios.map((x) => x.slug).filter((x) => ['list-customers', 'get-customer', 'create-payment', 'create-customer-validation'].includes(x)));
  };

  const submit = async () => {
    setBusy(true);
    setError(null);
    try {
      const r = await api<{ id: string }>('/api/experiments', { method: 'POST', body: { kind: 'pr', versionId, models, scenarios, attempts, replayBudget: 0, confirmLive: confirm, diff, title: pr ? `PR #${pr.number}: ${pr.title}` : undefined, idempotencyKey: crypto.randomUUID() } });
      nav(`/app/experiments/${r.id}?autostart=1`);
    } catch (e) {
      setError(e as ApiError);
      setBusy(false);
    }
  };

  return (
    <>
      <PageHeader eyebrow={`Project Â· ${p.workspace.name}`} title="Documentation PR check">
        <Tag tone="cyan">before and after, per task</Tag>
      </PageHeader>
      <p className="-mt-3 mb-6 max-w-3xl text-sm text-paper-dim">
        Paste the unified diff of a documentation pull request. WindTunnel applies it to a documentation version, runs the same tasks on both texts, and reports which tasks regressed or recovered, the changed line responsible, and the trace behind each result.
      </p>
      <div className="grid gap-6 lg:grid-cols-[1.5fr_1fr]">
        <div className="space-y-6">
          <Panel title="1 Â· The pull request diff" aside={p.contractKind === 'acmepay' ? <Button small onClick={() => void loadExample()}>Load example PR</Button> : undefined}>
            {pr && (
              <div className="mb-3 border border-ink-600 bg-ink-900 p-3 text-sm">
                <div className="font-semibold">#{pr.number} {pr.title}</div>
                <p className="text-xs text-paper-dim">{pr.description}</p>
              </div>
            )}
            <Field label="Unified diff (git diff / diff -u)">
              <textarea className={cx(inputCls, 'h-72 font-mono text-xs')} value={diff} onChange={(e) => setDiff(e.target.value)} spellCheck={false} placeholder={'--- a/docs.md\n+++ b/docs.md\n@@ -10,3 +10,3 @@\n-old line\n+new line'} aria-label="Unified diff" />
            </Field>
            <Field label="Apply to documentation version">
              <select className={inputCls} value={versionId} onChange={(e) => setVersionId(e.target.value)}>
                {p.versions.map((v) => <option key={v.id} value={v.id}>v{v.version_number}</option>)}
              </select>
            </Field>
          </Panel>
          <Panel title="2 Â· Tasks and agents">
            <ul className="mb-4 grid gap-2 md:grid-cols-2">
              {p.scenarios.map((sc) => (
                <li key={sc.slug}>
                  <label className="flex cursor-pointer items-start gap-3 border border-ink-700 bg-ink-900 p-3 hover:border-ink-500">
                    <input type="checkbox" checked={scenarios.includes(sc.slug)} onChange={() => setScenarios((c) => (c.includes(sc.slug) ? c.filter((x) => x !== sc.slug) : [...c, sc.slug]))} className="mt-1 accent-[#35e0d0]" />
                    <span className="text-sm">{sc.title}</span>
                  </label>
                </li>
              ))}
            </ul>
            <ul className="grid gap-2 md:grid-cols-2">
              {ordered.map((m) => {
                const k = String(m.key);
                const off = m.status === 'UNAVAILABLE';
                return (
                  <li key={k}>
                    <label className={cx('flex items-start gap-3 border p-3', off ? 'cursor-not-allowed border-ink-700 opacity-60' : models.includes(k) ? 'cursor-pointer border-cyan/60 bg-cyan/5' : 'cursor-pointer border-ink-700 bg-ink-900')}>
                      <input type="checkbox" disabled={off} checked={models.includes(k)} onChange={() => toggle(k)} className="mt-1 accent-[#35e0d0]" />
                      <div>
                        <div className="flex items-center gap-2 font-semibold">{MODEL_LABELS[k]?.name ?? k}{m.mode === 'SIMULATED' && <ModeBadge label="SIMULATED" />}</div>
                        <div className="font-mono text-[11px] text-mute">{m.modelId}</div>
                      </div>
                    </label>
                  </li>
                );
              })}
            </ul>
          </Panel>
        </div>
        <Panel title="3 Â· Run" className="h-fit">
          <div className="space-y-3 text-sm">
            <Field label="Attempts per model">
              <select className={inputCls} value={attempts} onChange={(e) => setAttempts(Number(e.target.value))}>{[1, 2, 3].map((n) => <option key={n}>{n}</option>)}</select>
            </Field>
            <p className="text-paper-dim">{2 * attempts * models.length * scenarios.length} units: before and after Ã— {models.length} model(s) Ã— {scenarios.length} task(s) Ã— {attempts} attempt(s).</p>
            {liveSelected.length > 0 && (
              <label className="flex items-start gap-2 border border-amber/40 bg-amber/5 p-3">
                <input type="checkbox" checked={confirm} onChange={(e) => setConfirm(e.target.checked)} className="mt-1 accent-[#f2b441]" />
                <span>I understand this makes billable inference calls.</span>
              </label>
            )}
            {error && <ErrorBox error={error} />}
            <Button variant="primary" className="w-full" disabled={busy || !diff.trim() || models.length === 0 || scenarios.length === 0 || (liveSelected.length > 0 && !confirm)} onClick={submit}>{busy ? 'Applying diffâ€¦' : 'Check this PR'}</Button>
            <p className="text-xs text-mute">The diff is applied to a copy. External repositories are never modified. For CI, see <code className="font-mono">/pr-check.mjs</code> and the example GitHub workflow in the README.</p>
          </div>
        </Panel>
      </div>
    </>
  );
}
