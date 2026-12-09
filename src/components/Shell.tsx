import { NavLink, Outlet, useLocation } from 'react-router-dom';
import { useState } from 'react';
import { OxLogo } from '../landing/Shell';
import '../pages/contract.css';
import { cx } from './ui';
import { useApi } from '../lib/hooks';

interface Health {
  ok: boolean;
  db: { driver: string; description: string; schema: string };
}

const NAV = [
  { to: '/app', label: 'Projects', end: true },
  { to: '/app/ingest', label: 'Ingest docs' },
  { to: '/app/contract', label: 'Bring your API' },
  { to: '/app/compare', label: 'Compare runs' },
  { to: '/app/settings', label: 'Settings' },
];

export function Logo({ className }: { className?: string }) {
  return (
    <span className={cx('inline-flex items-center gap-2.5', className)}>
      <svg width="22" height="22" viewBox="0 0 32 32" aria-hidden>
        <rect width="32" height="32" fill="#16191b" stroke="#2a2f33" />
        <path d="M5 10h15c3 0 3 4 0 4M5 16h21M5 22h13c3 0 3-4 0-4" stroke="#35e0d0" strokeWidth="2" strokeLinecap="round" fill="none" />
      </svg>
      <span className="font-mono text-sm font-semibold tracking-[0.08em] text-paper">
        WINDTUNNEL<span className="text-cyan"> AX</span>
      </span>
    </span>
  );
}

export function Shell() {
  const contract = useLocation().pathname.replace(/\/$/, '') === '/app/contract';
  const [menu, setMenu] = useState(false);
  const health = useApi<Health>('/api/health');
  const dbDown = health.error || (health.data && !health.data.ok);
  return (
    <div className={cx("flex min-h-full flex-col md:flex-row", contract && "contract-shell")}>
      <aside className="flex shrink-0 flex-col border-b border-ink-700 bg-ink-900 md:w-56 md:border-b-0 md:border-r">
        <div className="border-b border-ink-700 px-4 py-4">
          <NavLink to="/" aria-label="WindTunnel AX home">
            {contract ? <OxLogo /> : <Logo />}
          </NavLink>
          {contract && <button className="contract-menu" aria-controls="workspace-nav" aria-expanded={menu} onClick={() => setMenu(!menu)}>Navigation {menu ? "−" : "+"}</button>}
        </div>
        <nav id="workspace-nav" data-open={menu} className="flex gap-1 overflow-x-auto p-2 md:flex-col" aria-label="Primary">
          {NAV.map((n) => (
            <NavLink onClick={() => setMenu(false)} key={n.to} to={n.to} end={n.end} className={({ isActive }) => cx('whitespace-nowrap border-l-2 px-3 py-2 text-sm', isActive ? 'border-cyan bg-ink-800 text-paper' : 'border-transparent text-paper-dim hover:bg-ink-800 hover:text-paper')}>
              {n.label}
            </NavLink>
          ))}
        </nav>
        <div className="mt-auto hidden border-t border-ink-700 p-4 font-mono text-[10px] leading-relaxed text-mute md:block">
          <div className="mb-1 uppercase tracking-[0.14em]">Database</div>
          {health.data ? (
            <div className={dbDown ? 'text-fail' : 'text-paper-dim'}>
              <span className={cx('mr-1.5 inline-block h-1.5 w-1.5 rounded-full', dbDown ? 'bg-fail' : 'bg-pass')} />
              {health.data.db.description}
            </div>
          ) : (
            <div>checking…</div>
          )}
        </div>
      </aside>
      <main className="min-w-0 flex-1 bg-ink-950">
        {dbDown && health.data && (
          <div role="alert" className="border-b border-fail/50 bg-fail/10 px-6 py-3 text-sm text-fail">
            Database not ready: {health.data.db.schema}. Apply migrations (<code className="font-mono">npm run db:migrate</code> locally; Netlify applies <code className="font-mono">netlify/database/migrations</code> during deploys).
          </div>
        )}
        <div className="mx-auto max-w-[1400px] px-5 py-6 md:px-8">
          <Outlet />
        </div>
      </main>
    </div>
  );
}
