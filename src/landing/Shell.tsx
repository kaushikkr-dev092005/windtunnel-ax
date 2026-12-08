import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { HeroPanel } from './HeroPanel';
import { Marks } from './hooks';

const GITHUB_CMD = 'npm install && npm run dev';

export const NAV = [
  ['Product', '#top'],
  ['How it works', '#how'],
  ['What it measures', '#measures'],
  ['Features', '#features'],
  ['Example', '#example'],
] as const;

export function OxLogo({ dark = false }: { dark?: boolean }) {
  return (
    <span className="ox-logo" style={dark ? { color: '#ece9e1' } : undefined}>
      <i aria-hidden>
        <svg width="14" height="14" viewBox="0 0 32 32">
          <path d="M5 10h15c3 0 3 4 0 4M5 16h21M5 22h13c3 0 3-4 0-4" stroke="#e8830a" strokeWidth="3" strokeLinecap="round" fill="none" />
        </svg>
      </i>
      WindTunnel <small style={dark ? { color: 'rgba(236,233,225,.6)' } : undefined}>AX</small>
    </span>
  );
}

export function Nav() {
  const [scrolled, setScrolled] = useState(false);
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState('#top');
  useEffect(() => {
    const f = () => setScrolled(window.scrollY > 8);
    f();
    window.addEventListener('scroll', f, { passive: true });
    return () => window.removeEventListener('scroll', f);
  }, []);
  useEffect(() => {
    const io = new IntersectionObserver(
      (entries) => {
        const vis = entries.filter((e) => e.isIntersecting).sort((a, b) => b.intersectionRatio - a.intersectionRatio)[0];
        if (vis) setActive(`#${vis.target.id}`);
      },
      { rootMargin: '-35% 0px -55% 0px', threshold: [0, 0.2, 0.5] },
    );
    NAV.forEach(([, h]) => {
      const el = document.getElementById(h.slice(1));
      if (el) io.observe(el);
    });
    return () => io.disconnect();
  }, []);
  useEffect(() => {
    if (!open) return;
    document.body.style.overflow = 'hidden';
    const esc = (e: KeyboardEvent) => e.key === 'Escape' && setOpen(false);
    window.addEventListener('keydown', esc);
    return () => {
      document.body.style.overflow = '';
      window.removeEventListener('keydown', esc);
    };
  }, [open]);
  return (
    <header className={`ox-nav${scrolled ? ' is-scrolled' : ''}`}>
      <div className="ox-nav-in">
        <Link to="/" aria-label="WindTunnel AX home">
          <OxLogo />
        </Link>
        <nav className="ox-links" aria-label="Primary">
          {NAV.map(([label, href]) => (
            <a key={href} href={href} aria-current={active === href ? 'true' : undefined}>
              {label}
            </a>
          ))}
        </nav>
        <div className="lp-nav-r">
          <Link to="/app" className="ox-outline">
            Open lab
          </Link>
          <button className="lp-burger" aria-label="Open menu" aria-expanded={open} aria-controls="lp-menu" onClick={() => setOpen(true)}>
            <span />
          </button>
        </div>
      </div>
      {open && (
        <div id="lp-menu" className="lp-menu" role="dialog" aria-modal="true" aria-label="Menu" style={{ background: '#fff' }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', height: 46 }}>
            <OxLogo />
            <button className="lp-burger" style={{ display: 'inline-flex' }} aria-label="Close menu" onClick={() => setOpen(false)}>
              <svg width="18" height="18" viewBox="0 0 18 18" aria-hidden><path d="M2 2L16 16M16 2L2 16" stroke="#0e0e0e" strokeWidth="1.2" /></svg>
            </button>
          </div>
          <div style={{ marginTop: 24 }}>
            {NAV.map(([label, href], i) => (
              <a key={href} className="big" href={href} onClick={() => setOpen(false)}>
                <i>{String(i + 1).padStart(2, '0')}</i>
                {label}
              </a>
            ))}
          </div>
          <Link to="/app" className="ox-cta" style={{ marginTop: 'auto' }} onClick={() => setOpen(false)}>
            <span className="main" style={{ flex: 1, justifyContent: 'center', display: 'inline-flex', alignItems: 'center', height: 44, background: '#0c0c0e', color: '#fff' }}>Open lab</span>
          </Link>
        </div>
      )}
    </header>
  );
}

function Arrow() {
  return (
    <svg width="14" height="14" viewBox="0 0 14 14" aria-hidden>
      <path d="M4.5 2.5L9 7l-4.5 4.5" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" fill="none" />
    </svg>
  );
}

export function Hero({ live }: { live: string | null }) {
  const [copied, setCopied] = useState(false);
  const copy = () =>
    void navigator.clipboard?.writeText(GITHUB_CMD).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 1600);
    });
  return (
    <div className="lp-row" id="top">
      <div className="ox-hero">
        <h1 className="ox-h1" data-reveal>
          <span>Your docs work for humans.</span>
          <span>Let's see how they work for AI.</span>
        </h1>
        <p className="ox-sub" data-reveal style={{ ['--i' as string]: 1 }}>
          WindTunnel gives six model families the same API documentation and the same integration tasks, makes them call a real sandbox, and checks every request against the API contract. You see exactly which sentence of your docs sent an agent the wrong way, fix it, and re-run the identical experiment.
        </p>
        <div className="ox-cta" data-reveal style={{ ['--i' as string]: 2 }}>
          <Link to="/app/ingest" className="main">
            Stress-test your documentation
          </Link>
          <Link to="/app/ingest" className="go" aria-label="Stress-test your documentation (arrow)" tabIndex={-1}>
            <Arrow />
          </Link>
        </div>
        <blockquote className="ox-quote" data-reveal style={{ ['--i' as string]: 3, marginInline: 'auto' }}>
          This API call failed. Change one sentence in the docs and see whether two coding agents can complete the same task.
        </blockquote>
        <div className="ox-meta" data-reveal style={{ ['--i' as string]: 4 }}>
          <Link to="/app">Open the demo project</Link>
          <button className="lp-chip" onClick={copy} aria-label={`Copy command ${GITHUB_CMD}`}>
            <span>
              $ <b>{GITHUB_CMD}</b>
            </span>
            <span aria-hidden>{copied ? 'copied' : '⧉'}</span>
          </button>
          {live && <span role="status">{live}</span>}
        </div>
      </div>
      <HeroPanel />
    </div>
  );
}

/** "Works with" strip. These are the integrations the product really uses, not customers. */
const WORKS = ['Anthropic', 'OpenAI', 'Gemini', 'DeepSeek', 'Kimi', 'Qwen'];
export function Trust() {
  return (
    <div className="ox-trust" data-reveal>
      <Marks />
      <div className="lbl">Works with</div>
      <div className="names">
        {WORKS.map((n) => (
          <span key={n}>
            <i aria-hidden />
            {n}
          </span>
        ))}
      </div>
      <div className="more">
        <svg width="14" height="14" viewBox="0 0 14 14" aria-hidden>
          <circle cx="5" cy="4.5" r="2.2" fill="none" stroke="currentColor" />
          <path d="M1 12c.4-2.4 2-3.5 4-3.5s3.6 1.1 4 3.5" fill="none" stroke="currentColor" />
          <circle cx="10.5" cy="5" r="1.7" fill="none" stroke="currentColor" />
        </svg>
        +5 more · Netlify, OpenAPI, llms.txt
      </div>
    </div>
  );
}
