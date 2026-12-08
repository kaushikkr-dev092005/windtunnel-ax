import { useState } from 'react';
import { Button, ErrorBox, Field, ModeBadge, PageHeader, Panel, Spinner, Tag, inputCls } from '../components/ui';
import { api, getToken, setToken } from '../lib/api';
import { MODEL_LABELS, MODEL_ORDER, ms, num } from '../lib/format';
import { useApi } from '../lib/hooks';
import type { SettingsResponse } from '../lib/types';

interface PreflightResult {
  key: string;
  status: string;
  reason?: string;
  liveChecked: boolean;
  latencyMs?: number;
  toolCalled?: boolean;
}

export function Settings() {
  const s = useApi<SettingsResponse>('/api/settings');
  const [token, setTok] = useState(getToken());
  const [results, setResults] = useState<Record<string, PreflightResult>>({});
  const [busy, setBusy] = useState<string | null>(null);
  const [err, setErr] = useState<Error | null>(null);

  const preflight = async (keys: string[], live: boolean) => {
    setBusy(live ? 'live' : 'cred');
    setErr(null);
    try {
      const r = await api<{ results: PreflightResult[] }>('/api/settings/preflight', { method: 'POST', body: { models: keys, live } });
      setResults((cur) => ({ ...cur, ...Object.fromEntries(r.results.map((x) => [x.key, x])) }));
      if (live) s.reload();
    } catch (e) {
      setErr(e as Error);
    } finally {
      setBusy(null);
    }
  };

  if (s.loading) return <Spinner />;
  if (s.error && !s.data) return <ErrorBox error={s.error} onRetry={s.reload} />;
  const d = s.data as SettingsResponse;
  const live = d.models.filter((m) => m.mode === 'LIVE');
  const usable = live.filter((m) => m.status !== 'UNAVAILABLE').map((m) => String(m.key));

  return (
    <>
      <PageHeader eyebrow="Configuration" title="Settings" />
      {err && <div className="mb-4"><ErrorBox error={err} /></div>}

      <Panel
        title="Model availability (preflight)"
        pad={false}
        className="mb-6"
        aside={
          <>
            <Button small onClick={() => void preflight(live.map((m) => String(m.key)), false)} disabled={busy !== null}>Re-check credentials</Button>
            <Button small variant="amber" onClick={() => void preflight(usable, true)} disabled={busy !== null || usable.length === 0} title="Makes one tiny billable call per configured model">Verify live (1 tiny call each)</Button>
          </>
        }
      >
        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead>
              <tr className="border-b border-ink-700 text-left font-mono text-[10px] uppercase tracking-[0.14em] text-mute">
                <th className="px-4 py-2 font-normal">Family</th><th className="px-2 py-2 font-normal">Provider / SDK</th><th className="px-2 py-2 font-normal">Model ID</th><th className="px-2 py-2 font-normal">Status</th><th className="px-2 py-2 font-normal">Timeout</th><th className="px-2 py-2 font-normal">Tokens (in / out)</th><th className="px-2 py-2 font-normal">Retries</th><th className="px-2 py-2 font-normal">Pricing</th>
              </tr>
            </thead>
            <tbody>
              {[...d.models].sort((a, b) => MODEL_ORDER.indexOf(String(a.key)) - MODEL_ORDER.indexOf(String(b.key))).map((m) => {
                const r = results[String(m.key)];
                return (
                  <tr key={String(m.key)} className="border-b border-ink-800 align-top">
                    <td className="px-4 py-3 font-medium">{MODEL_LABELS[String(m.key)]?.name ?? m.key} {m.mode === 'SIMULATED' && <ModeBadge label="SIMULATED" />}</td>
                    <td className="px-2 py-3 text-xs text-paper-dim">{m.provider}<div className="font-mono text-[10px] text-mute">{m.sdk}</div></td>
                    <td className="px-2 py-3 font-mono text-xs">{m.modelId}<div className="text-[10px] text-mute">{m.mode === 'LIVE' ? `catalogue: ${m.catalogue.replace('_', ' ')}` : 'not a model'}</div></td>
                    <td className="max-w-[280px] px-2 py-3">
                      <Tag tone={m.status === 'AVAILABLE' ? 'pass' : m.status === 'CONFIGURED' ? 'cyan' : 'neutral'}>{m.status.toLowerCase()}</Tag>
                      <div className="mt-1 text-xs text-mute">{r?.reason ?? m.reason}</div>
                      {r?.liveChecked && r.status === 'AVAILABLE' && <div className="mt-1 font-mono text-[11px] text-pass">live call ok · {ms(r.latencyMs)} · tool calling {r.toolCalled ? 'works' : 'not exercised'}</div>}
                      {m.verifiedLiveAt && <div className="font-mono text-[10px] text-mute">verified {new Date(m.verifiedLiveAt).toLocaleString()}</div>}
                    </td>
                    <td className="px-2 py-3 font-mono text-xs">{ms(m.timeoutMs)}</td>
                    <td className="px-2 py-3 font-mono text-xs">{m.mode === 'LIVE' ? `${num(m.maxInputTokens)} / ${num(m.maxOutputTokens)}` : '—'}</td>
                    <td className="px-2 py-3 font-mono text-xs">{m.mode === 'LIVE' ? `${m.retry.maxRetries} × ${m.retry.baseDelayMs} ms` : '—'}</td>
                    <td className="px-2 py-3 font-mono text-xs">{m.pricing ? `$${m.pricing.inputPerMTok}/$${m.pricing.outputPerMTok} per M` : <span className="text-mute">unknown</span>}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
        <p className="border-t border-ink-700 p-4 text-xs text-mute">
          Model IDs come from the Netlify AI Gateway catalogue and can be overridden with <code className="font-mono">WT_MODEL_CLAUDE</code>, <code className="font-mono">WT_MODEL_GPT</code>, <code className="font-mono">WT_MODEL_GEMINI</code>, <code className="font-mono">WT_MODEL_DEEPSEEK</code>, <code className="font-mono">WT_MODEL_KIMI</code>, <code className="font-mono">WT_MODEL_QWEN</code>. A model that is not configured is shown as unavailable and is never reported as a success.
        </p>
      </Panel>

      <div className="grid gap-6 lg:grid-cols-2">
        <Panel title="Netlify AI Gateway">
          <ul className="space-y-1.5 text-sm">
            {Object.entries(d.gateway.providers).map(([k, v]) => (
              <li key={k} className="flex items-center justify-between"><span className="font-mono text-xs">{k}</span><Tag tone={v ? 'pass' : 'neutral'}>{v ? 'credentials present' : 'not configured'}</Tag></li>
            ))}
          </ul>
          <p className="mt-3 text-xs text-mute">
            On a deployed Netlify site (after its first production deploy) the Gateway injects <code className="font-mono">ANTHROPIC_API_KEY</code>, <code className="font-mono">OPENAI_API_KEY</code>, <code className="font-mono">GEMINI_API_KEY</code> and <code className="font-mono">OPENROUTER_API_KEY</code> plus base URLs. Keys never reach the browser. <a className="text-cyan hover:underline" href={d.gateway.docs} target="_blank" rel="noreferrer">AI Gateway docs</a>
          </p>
        </Panel>

        <Panel title="Database">
          <div className="flex items-center gap-2"><Tag tone={d.database.localOnly ? 'amber' : 'pass'}>{d.database.driver}</Tag><span className="text-sm text-paper-dim">{d.database.description}</span></div>
          {d.database.localOnly && <p className="mt-2 border-l-2 border-amber pl-3 text-xs text-amber">Local PGlite fallback: real PostgreSQL in WASM for local development and tests. Deployed sites use Netlify Database.</p>}
          <p className="mt-3 text-xs text-mute">{d.database.branching}</p>
        </Panel>

        <Panel title="Default execution limits (per agent, per scenario)">
          <dl className="grid grid-cols-2 gap-3 font-mono text-xs">
            {Object.entries(d.defaults).map(([k, v]) => (<div key={k}><dt className="text-[10px] uppercase tracking-wider text-mute">{k}</dt><dd className="text-paper">{v}</dd></div>))}
          </dl>
          <p className="mt-3 text-xs text-mute">Adjust per run on the launch screen. Live runs always require explicit confirmation of the estimate. Nothing re-runs automatically.</p>
        </Panel>

        <Panel title="Sandbox">
          <dl className="space-y-1 font-mono text-xs">
            <div><dt className="inline text-mute">host </dt><dd className="inline">{d.sandbox.host}</dd></div>
            <div><dt className="inline text-mute">fixtures </dt><dd className="inline">{d.sandbox.fixtureVersion}</dd></div>
            <div><dt className="inline text-mute">agent tools </dt><dd className="inline">{d.sandbox.tools.join(', ')}</dd></div>
            <div><dt className="inline text-mute">public endpoint </dt><dd className="inline">{d.sandbox.publicEndpoint}</dd></div>
          </dl>
          <p className="mt-3 text-xs text-mute">{d.sandbox.note} Agents have no network access beyond this sandbox, and no production credentials exist in any agent context.</p>
        </Panel>

        <Panel title="Access">
          <p className="mb-3 text-sm text-paper-dim">{d.security.adminTokenRequired ? 'This deployment requires an admin token.' : 'No admin token is configured (WT_ADMIN_TOKEN). The API is open: fine locally, but on production state-changing requests are refused until a token is set.'}</p>
          <Field label="Admin token (kept in this browser tab only)">
            <input type="password" className={inputCls} value={token} onChange={(e) => setTok(e.target.value)} autoComplete="off" />
          </Field>
          <Button small className="mt-2" onClick={() => { setToken(token); s.reload(); }}>Save for this session</Button>
        </Panel>
      </div>
    </>
  );
}
