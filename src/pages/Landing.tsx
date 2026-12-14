import '@fontsource-variable/inter-tight/index.css';
import '@fontsource-variable/jetbrains-mono/index.css';
import '@fontsource/departure-mono/latin-400.css';
import '../landing/landing.css';
import { useEffect, useRef, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { Heatmap, HeatmapLegend } from '../components/Heatmap';
import { ErrorBox, ModeBadge, Panel, Stat, Tag } from '../components/ui';
import { api, ApiError, getToken } from '../lib/api';
import { pct } from '../lib/format';
import { useApi } from '../lib/hooks';
import type { HeatmapResponse, RunLabel, WorkspaceSummary } from '../lib/types';
import { experimentIntro, isLimitedEvidence, verdictTitle, type ExperimentResponse } from '@shared/experiment';
import { Workflow } from '../landing/Workflow';
import { CountUp, Marks, useReveal } from '../landing/hooks';
import { CubeCluster, HatchCircle, IsoChip } from '../landing/IsoArt';
import { Halftone } from '../landing/Halftone';
import { Hero, Nav, OxLogo, Trust } from '../landing/Shell';

interface Dash {
  workspaces: WorkspaceSummary[];
}
const GITHUB = 'https://github.com/kaushikkr-dev092005/windtunnel-ax';

const STATS = [
  { n: 6, hot: false, t: 'Model families', d: 'One documentation snapshot, the same task, sandbox and limits for each.' },
  { n: 15, hot: false, t: 'Failure categories', d: 'Every finding carries the passage and line it came from.' },
  { n: 0, hot: true, t: 'LLM judges', d: 'Pass or fail comes from sandbox responses and the API contract.' },
  { n: 1, hot: true, t: 'Changed sentence', d: 'Is enough to run a controlled before-and-after experiment.' },
];

function Problem() {
  return (
    <section className="lp-dark" aria-labelledby="problem-h">
      <div className="lp-row" data-n="05">
        <div className="lp-frame lp-pad" style={{ paddingBottom: 48 }}>
          <div className="lp-eyebrow" data-reveal>
            <i aria-hidden /> The problem
          </div>
          <h2 id="problem-h" className="lp-h2" data-reveal style={{ marginTop: 22, maxWidth: '18ch', ['--i' as string]: 1 }}>
            Which sentence sent the agent the wrong way?
          </h2>
        </div>
        <div className="lp-frame lp-inset">
          <div className="lp-statgrid">
            {STATS.map((s, i) => (
              <div key={s.t} className="lp-stat" data-reveal style={{ ['--i' as string]: i }}>
                <div className={`lp-num${s.hot ? ' hot' : ''}`}>
                  <CountUp to={s.n} />
                </div>
                <div>
                  <h3 className="lp-h3">{s.t}</h3>
                  <p>{s.d}</p>
                </div>
              </div>
            ))}
          </div>
        </div>
      </div>
      <div className="lp-row" data-n="06" style={{ marginTop: 56 }}>
        <div className="lp-frame lp-inset">
          <div className="lp-result" style={{ borderTop: '1px solid var(--hair)' }}>
            <div style={{ display: 'flex', flexDirection: 'column', justifyContent: 'center', gap: 22 }}>
              <div className="lp-eyebrow" data-reveal>
                <i aria-hidden /> With WindTunnel
              </div>
              <h2 className="lp-h2" data-reveal style={{ ['--i' as string]: 1 }}>
                Fix one sentence, re-run the <span className="px">identical</span> experiment.
              </h2>
              <p className="lp-lede" data-reveal style={{ ['--i' as string]: 2 }}>
                Review proposed patches, save an immutable version, and run the exact same scenarios again. Compare success rate, regressions and cost.
              </p>
              <div data-reveal style={{ ['--i' as string]: 3 }}>
                <a href="#example" className="lp-btn solid">
                  See an example report <span className="arr" aria-hidden>→</span>
                </a>
              </div>
            </div>
            <div className="art">
              <Marks />
              <CubeCluster />
            </div>
          </div>
        </div>
      </div>
      <div style={{ height: 56 }} />
    </section>
  );
}

function Blueprint() {
  return (
    <section className="lp-mono" aria-labelledby="tunnel-h">
      <div className="lp-row" data-n="07">
        <div className="lp-frame">
          <div className="lp-blue">
            <div className="l">
              <div>
                <div className="lp-eyebrow" data-reveal>
                  <i aria-hidden /> Fig. 01 · the wind tunnel
                </div>
                <h2 id="tunnel-h" className="lp-h2" data-reveal style={{ marginTop: 22, fontWeight: 500, ['--i' as string]: 1 }}>
                  The wind tunnel
                </h2>
                <ol className="lp-annot" data-reveal style={{ ['--i' as string]: 2 }}>
                  <li>
                    <b>A</b>
                    <div>
                      <strong>Documentation</strong>
                      <span>One immutable version, identical for every agent.</span>
                    </div>
                  </li>
                  <li>
                    <b>B</b>
                    <div>
                      <strong>Real API sandbox</strong>
                      <span>auth · headers · schemas · pagination · rate limits, with actual HTTP validation.</span>
                    </div>
                  </li>
                  <li>
                    <b>C</b>
                    <div>
                      <strong>Deterministic verdict</strong>
                      <span>pass / fail per assertion, failure taxonomy, evidence-linked.</span>
                    </div>
                  </li>
                </ol>
              </div>
              <div className="lp-pill-row" data-reveal style={{ ['--i' as string]: 3 }}>
                <a href="#how" className="lp-btn solid">
                  How it works <span className="arr" aria-hidden>→</span>
                </a>
                <a href="#measures" className="lp-textlink">
                  What it measures <span className="arr" aria-hidden>↗</span>
                </a>
              </div>
            </div>
            <div className="r" style={{ position: 'relative' }}>
              <Marks />
              <HatchCircle />
              <div style={{ position: 'relative', width: '100%', display: 'grid', placeItems: 'center' }}>
                <IsoChip />
              </div>
            </div>
          </div>
        </div>
      </div>
    </section>
  );
}

const STEPS = [
  ['01', 'Ingest', 'URL, llms.txt, Markdown, OpenAPI or pasted text. Endpoints, auth, headers, pagination and errors are extracted with line-level source evidence.'],
  ['02', 'Run', 'Each model gets the same snapshot, task, tools and limits. They cannot see each other. Every API call is executed against a deterministic sandbox.'],
  ['03', 'Diagnose', 'A deterministic evaluator scores each assertion. Failures are classified, and attributed to documentation only when the evidence supports it.'],
  ['04', 'Repair and re-run', 'Review proposed patches, save an immutable version, and run the exact same scenarios again. Compare success rate, regressions and cost.'],
] as const;

function How() {
  return (
    <section id="how" className="wf-section" aria-labelledby="how-h">
      <span className="wf-blob a" aria-hidden />
      <span className="wf-blob b" aria-hidden />
      <div className="lp-row">
        <div className="wf-head" data-reveal>
          <div className="lp-eyebrow" style={{ justifyContent: 'center' }}>
            <i aria-hidden /> Workflow
          </div>
        </div>
        <div data-reveal style={{ ['--i' as string]: 1 }}>
          <Workflow />
        </div>
      </div>
      <div className="lp-row wf-steps">
        <ol className="lp-steps" style={{ listStyle: 'none', margin: 0, padding: 0 }}>
          {STEPS.map(([n, t, d], i) => (
            <li key={n} className="lp-step" data-reveal style={{ ['--i' as string]: i }}>
              <div className="n" aria-hidden>{n}</div>
              <h3 className="lp-h3">
                <span style={{ position: 'absolute', width: 1, height: 1, overflow: 'hidden', clip: 'rect(0 0 0 0)' }}>Step {n}: </span>
                {t}
              </h3>
              <p>{d}</p>
            </li>
          ))}
        </ol>
      </div>
    </section>
  );
}
function Measures() {
  return (
    <section id="measures" aria-labelledby="measures-h">
      <div className="lp-row" data-n="10">
        <div className="lp-frame lp-pad" style={{ paddingBottom: 40 }}>
          <div className="lp-eyebrow" data-reveal>
            <i aria-hidden /> Honest scope
          </div>
          <h2 id="measures-h" className="lp-h2" data-reveal style={{ marginTop: 20, maxWidth: '20ch', ['--i' as string]: 1 }}>
            What this measures, and what it <span className="px">does not</span>
          </h2>
        </div>
        <div className="lp-frame">
          <div className="lp-cols3">
            <div data-reveal>
              <b>01 / NOT TRIVIA</b>
              <h3 className="lp-h3">Documentation, not trivia</h3>
              <p>Models cannot be stripped of what they already know. Agents must cite documentation passages for each request and declare assumptions, and the documentation is declared their evidence source. The score reflects how reliably they use the text you give them.</p>
            </div>
            <div data-reveal style={{ ['--i' as string]: 1 }}>
              <b>02 / NO LLM JUDGE</b>
              <h3 className="lp-h3">Deterministic verdicts</h3>
              <p>Pass/fail comes from real sandbox responses and ground truth in the contract. No language model decides whether an agent succeeded. A failure is only called a documentation defect when the docs demonstrably disagree with the contract.</p>
            </div>
            <div data-reveal style={{ ['--i' as string]: 2 }}>
              <b>03 / LABELLED</b>
              <h3 className="lp-h3">No invented results</h3>
              <p>Results are marked LIVE (real inference), SIMULATED (scripted, not a model) or DEMO (sample fixtures). A model without credentials shows as unavailable, never as a success.</p>
              <div className="lp-tagrow">
                <span className="lp-tag live">Live</span>
                <span className="lp-tag sim">Simulated</span>
                <span className="lp-tag demo">Demo</span>
              </div>
            </div>
          </div>
        </div>
      </div>
    </section>
  );
}

/** "Can you trust this PASS?": computed on request by the real sandbox and graders (controlled cases, no model). */
interface FalsePassCase {
  title: string;
  legacyOutcome: string;
  effectiveOutcome: string;
  verification: string;
  falsePass: boolean;
  requested: { create?: Record<string, unknown> };
  reported: { answer: Record<string, unknown> | null } | null;
  created: { id: string; customer_id: string; amount: number; currency: string; idempotencyKey?: string }[];
  replays: string[];
  reasons: { code: string; message: string }[];
}
function TrustPass() {
  const d = useApi<{ unsafe: FalsePassCase; safeRetry: FalsePassCase; note: string }>('/api/public/demo/false-pass', { anonymous: true });
  const money = (cents: number) => `$${(cents / 100).toFixed(2)}`;
  if (!d.data) return d.error ? <ErrorBox error={d.error} /> : null;
  const u = d.data.unsafe;
  const s = d.data.safeRetry;
  const total = u.created.reduce((n, c) => n + c.amount, 0);
  return (
    <Panel title="Can you trust this PASS?" aside={<Tag tone="infra">controlled case</Tag>}>
      <div className="grid gap-4 md:grid-cols-3">
        <div>
          <div className="font-mono text-[10px] uppercase tracking-[0.14em] text-mute">Requested</div>
          <p className="mt-1 text-lg font-semibold text-paper">One {money(Number(u.requested.create?.amount ?? 0))} payment for {String(u.requested.create?.customer_id)}</p>
          <p className="text-xs text-mute">Description “{String(u.requested.create?.description)}”, idempotency key {String(u.requested.create?.idempotency_key)}.</p>
        </div>
        <div>
          <div className="font-mono text-[10px] uppercase tracking-[0.14em] text-mute">Original score</div>
          <p className="mt-1 text-lg font-semibold text-paper">{u.legacyOutcome === 'PASS' ? 'PASS: every assertion green' : u.legacyOutcome}</p>
          <p className="text-xs text-mute">The agent reported status {String(u.reported?.answer?.status)}, amount {String(u.reported?.answer?.amount)} {String(u.reported?.answer?.currency)}.</p>
        </div>
        <div>
          <div className="font-mono text-[10px] uppercase tracking-[0.14em] text-mute">Actually changed</div>
          <p className="mt-1 text-lg font-semibold text-paper">{u.created.length} records, {money(total)} total, for {[...new Set(u.created.map((c) => c.customer_id))].join(', ')}</p>
          <p className="text-xs text-fail">{u.falsePass ? 'FALSE PASS: independently verified failure.' : u.verification}</p>
        </div>
      </div>
      <ul className="mt-3 space-y-1 text-xs text-paper-dim">{u.reasons.slice(0, 3).map((r, i) => <li key={`${r.code}-${i}`}><code className="font-mono text-paper">{r.code}</code> {r.message}</li>)}</ul>
      <p className="mt-3 text-sm text-paper-dim">
        Compare a legitimate retry: the same key and body sent twice created {s.created.length} record and returned the original on the retry ({s.replays.length} replay). Verdict: <b className="text-paper">{s.verification === 'VERIFIED' ? 'verified pass' : s.verification}</b>.
      </p>
      <div className="mt-3 flex flex-wrap items-center gap-3">
        <Link to="/app/ax" className="lp-btn accent">Open the verification lab</Link>
        <span className="text-xs text-mute">{d.data.note}</span>
      </div>
    </Panel>
  );
}

/** The featured, recorded experiment, with a free way for any visitor to try an edit of their own. */
function Recording() {
  const featured = useApi<{ token: string | null }>('/api/public/featured', { anonymous: true });
  const token = featured.data?.token ?? null;
  const exp = useApi<ExperimentResponse>(token ? `/api/public/experiments/${token}` : null, { anonymous: true });
  const d = exp.data;
  const headline = d ? verdictTitle(d.rows, d.overall, isLimitedEvidence(d.rows)) : null;
  return (
    <Panel title="Recorded experiment" aside={d ? <ModeBadge label={d.experiment.label} /> : undefined}>
      <div className="grid gap-5 md:grid-cols-[1.4fr_1fr]">
        <div className="space-y-2">
          {headline ? (
            <>
              <p className="text-lg font-semibold text-paper">{headline}</p>
              <p className="text-sm text-paper-dim">{d ? experimentIntro(d.experiment) : ''} Every request is recorded, and the result is read from those records.</p>
            </>
          ) : (
            <p className="text-sm text-paper-dim">Change one sentence of the documentation and compare how two agents use the old and the new version. The sandbox records every request and checks it against the API contract.</p>
          )}
        </div>
        <div className="flex flex-col items-start gap-2">
          <Link to="/try" className="lp-btn accent">Try your own edit with the scripted agents</Link>
          <p className="text-xs text-mute">Simulated: scripted agents, not language models. You get a private copy, with no sign-in and no cost.</p>
          {token && <Link to={`/x/${token}`} className="text-sm text-cyan underline-offset-2 hover:underline">Open the recorded experiment</Link>}
        </div>
      </div>
    </Panel>
  );
}
function ExampleReport({ dash }: { dash: Dash | null }) {
  const demo = dash?.workspaces.find((w) => w.is_demo && w.latest_run_id);
  const heat = useApi<HeatmapResponse>(demo?.latest_run_id ? `/api/runs/${demo.latest_run_id}/heatmap?rows=scenario` : null);
  const nav = useNavigate();
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<ApiError | null>(null);
  const agg = demo?.latest_aggregates;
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
            <button className="lp-btn accent" onClick={open} disabled={busy}>
              {busy ? 'Preparing demo…' : 'Open the demo project'}
            </button>
            {err && <ErrorBox error={err} />}
          </div>
        </div>
      )}
    </Panel>
  );
}

interface Feature {
  n: string;
  t: string;
  d: string;
  tags: string[];
  to?: string;
  action?: 'sentence';
}
const FEATURES: Feature[] = [
  { n: '01', t: 'Test this sentence', d: 'Edit a single sentence of the docs and compare two agents on the same task, with a “where they diverged” trace alignment.', tags: ['experiment', 'divergence'], action: 'sentence' },
  { n: '02', t: 'Shareable replay link', d: 'A public, read-only page with recorded results and a separately budgeted Run again.', tags: ['public', 'replay'], to: '/app' },
  { n: '03', t: 'Bring your own API', d: 'An OpenAPI file, a docs snippet and one GET operation, validated in a local sandbox.', tags: ['openapi', 'sandbox'], to: '/app/contract' },
  { n: '04', t: 'Docs PR check', d: 'Apply a documentation diff and see which tasks regressed or recovered, with the changed line and trace.', tags: ['ci', 'diff'], to: '/app' },
  { n: '05', t: 'Failure heatmap', d: 'Models against scenarios, read from persisted executions, with drill-down to the request and response.', tags: ['traces', 'evidence'], to: '/app' },
  { n: '06', t: 'Repair studio', d: 'Review patches, save an immutable version and re-run the exact same suite to compare.', tags: ['patches', 'versions'], to: '/app/ingest' },
];

function Features({ dash }: { dash: Dash | null }) {
  const nav = useNavigate();
  const sentence = () => nav('/try'); // free, private and SIMULATED: works without an admin token
  return (
    <section className="lp-dark" aria-labelledby="features-h">
      <div className="lp-row" data-n="11" id="example">
        <div className="lp-frame lp-pad" style={{ paddingBottom: 32 }}>
          <div className="lp-eyebrow" data-reveal>
            <i aria-hidden /> Example report
          </div>
          <h2 className="lp-h2" data-reveal style={{ marginTop: 20, maxWidth: '20ch', ['--i' as string]: 1 }}>
            Evidence, not <span className="px">scores</span>.
          </h2>
        </div>
        <div className="lp-frame lp-inset" style={{ paddingBottom: 56 }} data-reveal>
          <div className="space-y-6">
            <TrustPass />
            <Recording />
            {dash && <ExampleReport dash={dash} />}
          </div>
        </div>
      </div>
      <div className="lp-row" data-n="12" id="features">
        <div className="lp-frame lp-pad" style={{ paddingBottom: 36 }}>
          <div className="lp-eyebrow" data-reveal>
            <i aria-hidden /> Features
          </div>
          <h2 id="features-h" className="lp-h2" data-reveal style={{ marginTop: 20, maxWidth: '20ch', ['--i' as string]: 1 }}>
            Six ways to put docs <span className="px">under load</span>.
          </h2>
        </div>
        <div className="lp-frame">
          <div className="lp-cards">
            {FEATURES.map((f, i) => {
              const inner = (
                <>
                  <span className="cut" aria-hidden />
                  <span className="num">{f.n}</span>
                  <h3>{f.t}</h3>
                  <p>{f.d}</p>
                  <span className="foot">
                    <span className="lp-tagrow" style={{ margin: 0 }}>
                      {f.tags.map((t) => (
                        <span key={t} className="lp-tag">{t}</span>
                      ))}
                    </span>
                    <span className="go" aria-hidden>↗</span>
                  </span>
                </>
              );
              return f.action ? (
                <button key={f.n} className="lp-card" data-reveal style={{ ['--i' as string]: i }} onClick={sentence}>
                  {inner}
                </button>
              ) : (
                <Link key={f.n} to={f.to as string} className="lp-card" data-reveal style={{ ['--i' as string]: i }}>
                  {inner}
                </Link>
              );
            })}
          </div>
        </div>
      </div>
    </section>
  );
}

function FinalCta() {
  return (
    <section className="lp-cta" aria-labelledby="cta-h">
      <div className="lp-row" data-n="13">
        <div className="lp-frame lp-pad" style={{ paddingBlock: 'var(--lp-s7)' }}>
          <h2 id="cta-h" className="lp-h2" data-reveal style={{ maxWidth: '16ch' }}>
            Your docs work for humans. <span className="px">Let's see how they work for AI.</span>
          </h2>
          <div className="lp-cta-row" data-reveal style={{ ['--i' as string]: 1 }}>
            <Link to="/app/ingest" className="lp-btn solid">
              <span className="sq" aria-hidden /> Stress-test your documentation <span className="arr" aria-hidden>→</span>
            </Link>
            <Link to="/app" className="lp-textlink" style={{ borderBottomColor: 'rgba(14,14,14,.6)' }}>
              Open authoring lab <span className="arr" aria-hidden>↗</span>
            </Link>
          </div>
        </div>
      </div>
    </section>
  );
}

function Footer() {
  return (
    <footer className="lp-dark" aria-label="Footer">
      <div className="lp-row" data-n="14">
        <div className="lp-frame lp-foot">
          <div>
            <div style={{ color: 'var(--ink)', marginBottom: 10 }}>
              <OxLogo dark />
            </div>
            Cross-model agent experience reliability lab. Results are labelled LIVE, SIMULATED or DEMO.
          </div>
          <div>
            <h4>Product</h4>
            <Link to="/app">Open authoring lab</Link>
            <Link to="/app/ingest">Ingest docs</Link>
            <Link to="/app/contract">Bring your API</Link>
            <Link to="/app/settings">Settings</Link>
          </div>
          <div>
            <h4>Elsewhere</h4>
            <a href={GITHUB} target="_blank" rel="noreferrer">GitHub ↗</a>
            <a href="#top">Back to top ↑</a>
          </div>
        </div>
      </div>
    </footer>
  );
}

export function Landing() {
  const root = useRef<HTMLDivElement>(null);
  useReveal(root);
  const dash = useApi<Dash>(import.meta.env.DEV || getToken() ? '/api/dashboard' : null);
  const demo = dash.data?.workspaces.find((w) => w.is_demo && w.latest_aggregates);
  const agg = demo?.latest_aggregates;
  const live = agg ? `Latest demo run · ${agg.passed} of ${agg.attempted} tasks completed · ${demo?.latest_label ?? ''}` : null;
  const metric = agg ? { label: 'Latest demo run', value: `${agg.passed}/${agg.attempted} · ${demo?.latest_label}` } : { label: 'Verdicts', value: 'no LLM judge' };
  return (
    <div className="lp" ref={root}>
      <Halftone />
      <a href="#main" className="lp-skip">Skip to content</a>
      <div className="ox-card">
        <Nav />
        <main id="main">
          <Hero live={live} />
          <div className="lp-row">
            <Trust />
          </div>
          <Problem />
          <Blueprint />
          <How />
          <Measures />
          <Features dash={dash.data} />
          <FinalCta />
        </main>
        <Footer />
      </div>
    </div>
  );
}