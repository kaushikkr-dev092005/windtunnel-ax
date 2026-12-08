import { useNavigate, Link } from 'react-router-dom';
import { useState } from 'react';
import { Logo } from '../components/Shell';
import { Heatmap, HeatmapLegend } from '../components/Heatmap';
import { Button, ErrorBox, LinkButton, ModeBadge, Panel, Stat } from '../components/ui';
import { api, ApiError } from '../lib/api';
import { pct } from '../lib/format';
import { useApi } from '../lib/hooks';
import type { HeatmapResponse, RunAggregates, RunLabel, WorkspaceSummary } from '../lib/types';

const MODELS = [
  ['Claude', 'Anthropic'],
  ['GPT', 'OpenAI'],
  ['Gemini', 'Google'],
  ['DeepSeek', 'DeepSeek'],
  ['Kimi', 'Moonshot AI'],
  ['Qwen', 'Alibaba'],
] as const;

function Tunnel() {
  return (
    <svg viewBox="0 0 960 300" className="w-full" role="img" aria-label="One documentation snapshot flows through six independent model agents into a deterministic API sandbox and evaluator.">
      <defs>
        <marker id="arr" viewBox="0 0 8 8" refX="7" refY="4" markerWidth="6" markerHeight="6" orient="auto">
          <path d="M0 0L8 4L0 8z" fill="#35e0d0" />
        </marker>
      </defs>
      <rect x="10" y="110" width="150" height="80" fill="#111315" stroke="#2a2f33" />
      <text x="85" y="142" textAnchor="middle" fill="#ece7dd" fontSize="13" fontWeight="600">Documentation</text>
      <text x="85" y="162" textAnchor="middle" fill="#8a9096" fontSize="10" fontFamily="ui-monospace,monospace">one immutable version</text>
      {MODELS.map(([n, p], i) => {
        const y = 12 + i * 46;
        return (
          <g key={n}>
            <path d={`M160 150 C 215 150, 215 ${y + 20}, 270 ${y + 20}`} stroke="#35e0d0" strokeOpacity="0.55" fill="none" markerEnd="url(#arr)" />
            <rect x="274" y={y} width="170" height="40" fill="#0d0f10" stroke="#2a2f33" />
            <text x="288" y={y + 18} fill="#ece7dd" fontSize="12" fontWeight="600">{n}</text>
            <text x="288" y={y + 32} fill="#8a9096" fontSize="9" fontFamily="ui-monospace,monospace">{p}</text>
            <path d={`M444 ${y + 20} C 500 ${y + 20}, 500 150, 556 150`} stroke="#35e0d0" strokeOpacity="0.55" fill="none" markerEnd="url(#arr)" />
          </g>
        );
      })}
      <rect x="560" y="95" width="170" height="110" fill="#111315" stroke="#35e0d0" strokeOpacity="0.6" />
      <text x="645" y="130" textAnchor="middle" fill="#ece7dd" fontSize="13" fontWeight="600">Real API sandbox</text>
      <text x="645" y="150" textAnchor="middle" fill="#8a9096" fontSize="10" fontFamily="ui-monospace,monospace">auth · headers · schemas</text>
      <text x="645" y="166" textAnchor="middle" fill="#8a9096" fontSize="10" fontFamily="ui-monospace,monospace">pagination · rate limits</text>
      <text x="645" y="188" textAnchor="middle" fill="#35e0d0" fontSize="10" fontFamily="ui-monospace,monospace">actual HTTP validation</text>
      <path d="M730 150 H 790" stroke="#35e0d0" strokeOpacity="0.55" markerEnd="url(#arr)" />
      <rect x="794" y="95" width="156" height="110" fill="#111315" stroke="#f2b441" strokeOpacity="0.6" />
      <text x="872" y="130" textAnchor="middle" fill="#ece7dd" fontSize="13" fontWeight="600">Deterministic verdict</text>
      <text x="872" y="150" textAnchor="middle" fill="#8a9096" fontSize="10" fontFamily="ui-monospace,monospace">pass / fail per assertion</text>
      <text x="872" y="166" textAnchor="middle" fill="#8a9096" fontSize="10" fontFamily="ui-monospace,monospace">failure taxonomy</text>
      <text x="872" y="188" textAnchor="middle" fill="#f2b441" fontSize="10" fontFamily="ui-monospace,monospace">evidence-linked</text>
    </svg>
  );
}

function TrySentence() {
  const nav = useNavigate();
  const [busy, setBusy] = useState(false);
  const go = async () => {
    setBusy(true);
    try {
      const r = await api<{ workspaceId: string; versionId: string }>('/api/demo/seed', { method: 'POST' });
      nav(`/app/p/${r.workspaceId}/experiment/new?version=${r.versionId}`);
    } catch {
      nav('/app');
    }
  };
  return (
    <Button onClick={() => void go()} disabled={busy}>
      {busy ? 'Preparing…' : 'Change one sentence'}
    </Button>
  );
}

function ExampleReport() {
  const dash = useApi<{ workspaces: WorkspaceSummary[] }>('/api/dashboard');
  const demo = dash.data?.workspaces.find((w) => w.is_demo && w.latest_run_id);
  const heat = useApi<HeatmapResponse>(demo?.latest_run_id ? `/api/runs/${demo.latest_run_id}/heatmap?rows=scenario` : null);
  const nav = useNavigate();
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<ApiError | null>(null);
  const agg: RunAggregates | null | undefined = demo?.latest_aggregates;

  const open = async () => {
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

  return (
    <Panel
      title="Example report · AcmePay Sandbox API (fictional)"
      aside={
        <>
          <ModeBadge label="DEMO" />
          {demo?.latest_label && <ModeBadge label={demo.latest_label as RunLabel} />}
        </>
      }
    >
      {heat.data && agg ? (
        <div className="space-y-4">
          <div className="grid grid-cols-2 gap-4 md:grid-cols-4">
            <Stat label="Task success" value={pct(agg.successRate)} sub={`${agg.passed} of ${agg.attempted} attempted`} tone="cyan" />
            <Stat label="Findings" value={agg.findings} sub="persisted, evidence-linked" tone="amber" />
            <Stat label="Clean first try" value={pct(agg.firstTryCleanRate)} />
            <Stat label="Infra / not run" value={`${agg.infra} / ${agg.notRun}`} sub="never counted as success" />
          </div>
          <Heatmap data={heat.data} compact />
          <HeatmapLegend />
          <p className="text-xs text-mute">This is the latest persisted run of the demo project. Unavailable models stay empty: results are never filled in.</p>
        </div>
      ) : (
        <div className="grid gap-6 md:grid-cols-[1.2fr_1fr]">
          <p className="text-sm text-paper-dim">
            The demo project is a deliberately flawed fictional API. Documentation fixtures are labelled <b>DEMO</b>. Without provider credentials, you can still run the pipeline with a scripted agent labelled <b>SIMULATED</b>: it makes real requests to the sandbox but is not an AI model. A report appears here after you run it.
          </p>
          <div className="flex flex-col items-start gap-2">
            <Button variant="primary" onClick={open} disabled={busy}>
              {busy ? 'Preparing demo…' : 'Open the demo project'}
            </Button>
            {err && <ErrorBox error={err} />}
          </div>
        </div>
      )}
    </Panel>
  );
}

export function Landing() {
  const featured = useApi<{ token: string | null }>('/api/public/featured', { anonymous: true });
  const report = featured.data?.token;
  return (
    <div className="grid-bg min-h-full">
      <header className="mx-auto flex max-w-[1200px] items-center justify-between px-6 py-5">
        <Logo />
        <nav className="flex items-center gap-5 font-mono text-xs uppercase tracking-wider text-paper-dim">
          <a href="#how" className="hover:text-paper">How it works</a>
          <a href="#honest" className="hover:text-paper">What it measures</a>
          <Link to="/app" className="border border-ink-600 px-3 py-1.5 text-paper hover:border-cyan hover:text-cyan">Open lab</Link>
        </nav>
      </header>

      <section className="mx-auto max-w-[1200px] px-6 pb-10 pt-14">
        <div className="mb-4 font-mono text-[11px] uppercase tracking-[0.2em] text-cyan">Cross-model agent experience reliability lab</div>
        <h1 className="max-w-4xl text-5xl font-semibold leading-[1.05] tracking-tight text-paper md:text-6xl">
          Your docs work for humans.
          <br />
          <span className="text-cyan">Let's see how they work for AI.</span>
        </h1>
        <p className="mt-6 max-w-2xl text-lg text-paper-dim">
          WindTunnel gives six model families the same API documentation and the same integration tasks, makes them call a real sandbox, and checks every request against the API contract. You see exactly which sentence of your docs sent an agent the wrong way, fix it, and re-run the identical experiment.
        </p>
        <blockquote className="mt-6 max-w-2xl border-l-2 border-amber pl-4 text-base text-paper">
          This API call failed. Change one sentence in the docs and see whether two coding agents can complete the same task.
        </blockquote>
        <div className="mt-8 flex flex-wrap items-center gap-3">
          {report && <LinkButton to={`/x/${report}`} variant="primary">View recorded experiment</LinkButton>}
          <LinkButton to="/app/ingest" variant={report ? undefined : "primary"}>Stress-test your documentation</LinkButton>
          <TrySentence />
          <LinkButton to="/app/contract">Bring your own API</LinkButton>
          <LinkButton to="/app">Open the demo project</LinkButton>
        </div>
      </section>

      <section className="mx-auto max-w-[1200px] px-6 pb-14">
        <Panel title="The wind tunnel">
          <Tunnel />
        </Panel>
      </section>

      <section id="how" className="mx-auto grid max-w-[1200px] gap-px border border-ink-700 bg-ink-700 px-0 md:grid-cols-4">
        {[
          ['01', 'Ingest', 'URL, llms.txt, Markdown, OpenAPI or pasted text. Endpoints, auth, headers, pagination and errors are extracted with line-level source evidence.'],
          ['02', 'Run', 'Each model gets the same snapshot, task, tools and limits. They cannot see each other. Every API call is executed against a deterministic sandbox.'],
          ['03', 'Diagnose', 'A deterministic evaluator scores each assertion. Failures are classified, and attributed to documentation only when the evidence supports it.'],
          ['04', 'Repair and re-run', 'Review proposed patches, save an immutable version, and run the exact same scenarios again. Compare success rate, regressions and cost.'],
        ].map(([n, t, d]) => (
          <div key={n} className="bg-ink-900 p-5">
            <div className="font-mono text-xs text-cyan">{n}</div>
            <h3 className="mt-1 text-lg font-semibold">{t}</h3>
            <p className="mt-2 text-sm text-paper-dim">{d}</p>
          </div>
        ))}
      </section>

      <section id="honest" className="mx-auto max-w-[1200px] px-6 py-14">
        <h2 className="text-2xl font-semibold">What this measures, and what it does not</h2>
        <div className="mt-5 grid gap-6 text-sm text-paper-dim md:grid-cols-3">
          <div>
            <h3 className="mb-1 font-semibold text-paper">Documentation, not trivia</h3>
            <p>Models cannot be stripped of what they already know. Agents must cite documentation passages for each request and declare assumptions, and the documentation is declared their evidence source. The score reflects how reliably they use the text you give them.</p>
          </div>
          <div>
            <h3 className="mb-1 font-semibold text-paper">Deterministic verdicts</h3>
            <p>Pass/fail comes from real sandbox responses and ground truth in the contract. No language model decides whether an agent succeeded. A failure is only called a documentation defect when the docs demonstrably disagree with the contract.</p>
          </div>
          <div>
            <h3 className="mb-1 font-semibold text-paper">No invented results</h3>
            <p>Results are marked <b className="text-cyan">LIVE</b> (real inference), <b className="text-amber">SIMULATED</b> (scripted, not a model) or <b className="text-infra">DEMO</b> (sample fixtures). A model without credentials shows as unavailable, never as a success.</p>
          </div>
        </div>
      </section>

      <section className="mx-auto max-w-[1200px] px-6 pb-20">
        <ExampleReport />
      </section>
    </div>
  );
}
