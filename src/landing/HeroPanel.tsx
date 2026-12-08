import { useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { api } from '../lib/api';
import { useReducedMotion } from './hooks';

/** The grey diagram panel: faint grid, concentric rings, floating feature cards around a central tile. */
const W = 1030;
const H = 430;
const CONNECT = {
  down: 'M515 124 L515 184',
  left: 'M516 242 C516 292 486 308 422 308',
  right: 'M516 242 C516 292 546 308 612 308',
};

function Dots({ kind }: { kind: 'sentence' | 'api' | 'pr' }) {
  return (
    <span className="ox-dots" aria-hidden>
      <i />
      <i />
      <i />
      <b data-k={kind} />
    </span>
  );
}

function Glyph({ kind }: { kind: 'sentence' | 'api' | 'pr' }) {
  return (
    <svg width="13" height="13" viewBox="0 0 13 13" aria-hidden className="ox-glyph">
      {kind === 'sentence' && <path d="M2 3.5h9M2 6.5h9M2 9.5h5" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round" fill="none" />}
      {kind === 'api' && <path d="M4.5 3L1.5 6.5l3 3.5M8.5 3l3 3.5-3 3.5" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round" strokeLinejoin="round" fill="none" />}
      {kind === 'pr' && (
        <>
          <circle cx="3" cy="3" r="1.6" stroke="currentColor" strokeWidth="1.1" fill="none" />
          <circle cx="3" cy="10" r="1.6" stroke="currentColor" strokeWidth="1.1" fill="none" />
          <circle cx="10" cy="10" r="1.6" stroke="currentColor" strokeWidth="1.1" fill="none" />
          <path d="M3 4.6v3.8M10 8.4V6a2 2 0 00-2-2H6.5" stroke="currentColor" strokeWidth="1.1" fill="none" strokeLinecap="round" />
        </>
      )}
    </svg>
  );
}

export function HeroPanel() {
  const nav = useNavigate();
  const [busy, setBusy] = useState(false);
  const still = useReducedMotion();
  const sentence = async () => {
    setBusy(true);
    try {
      const r = await api<{ workspaceId: string; versionId: string }>('/api/demo/seed', { method: 'POST' });
      nav(`/app/p/${r.workspaceId}/experiment/new?version=${r.versionId}`);
    } catch {
      nav('/app');
    }
  };
  const xs = Array.from({ length: 9 }, (_, i) => i * 129);
  const ys = Array.from({ length: 6 }, (_, i) => i * 86);
  return (
    <div className="ox-panel">
      <svg className="ox-panel-bg" viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none" aria-hidden>
        <g stroke="#e4e4e8" strokeWidth="1" fill="none">
          {xs.map((x) => (
            <line key={`x${x}`} x1={x} y1="0" x2={x} y2={H} />
          ))}
          {ys.map((y) => (
            <line key={`y${y}`} x1="0" y1={y} x2={W} y2={y} />
          ))}
        </g>
        <g stroke="#dcdce1" strokeWidth="1" fill="none">
          <ellipse cx="515" cy="215" rx="505" ry="330" />
          <ellipse cx="515" cy="215" rx="330" ry="215" />
          <ellipse cx="515" cy="215" rx="170" ry="120" strokeDasharray="2 5" />
        </g>
        <g stroke="#cfcfd5" strokeWidth="1.2" fill="none">
          <path d={CONNECT.down} />
          <path d={CONNECT.left} />
          <path d={CONNECT.right} />
        </g>
        <circle cx="332" cy="100" r="5" fill="#d8d8dd" />
        <circle cx="332" cy="100" r="9" fill="none" stroke="#e6e6ea" />
        <circle cx="618" cy="211" r="5" fill="#d8d8dd" />
        <circle cx="618" cy="211" r="9" fill="none" stroke="#e6e6ea" />
        {[[514, 154], [688, 154], [332, 264], [514, 268]].map(([x, y]) => (
          <circle key={`${x}-${y}`} cx={x} cy={y} r="4.5" fill="#e8830a" />
        ))}
        {!still &&
          [CONNECT.down, CONNECT.left, CONNECT.right].map((d, i) => (
            <circle key={d} r="3.4" fill="#e8830a" opacity="0">
              <animateMotion dur="5s" begin={`${i * 1.2}s`} repeatCount="indefinite" path={d} keyPoints="0;1;1" keyTimes="0;0.4;1" calcMode="linear" />
              <animate attributeName="opacity" dur="5s" begin={`${i * 1.2}s`} repeatCount="indefinite" values="0;1;1;0;0" keyTimes="0;0.03;0.37;0.4;1" />
            </circle>
          ))}
      </svg>

      <button type="button" className="ox-fcard" style={{ left: '40.4%', top: '18.6%', width: '19.2%' }} onClick={() => void sentence()} disabled={busy}>
        <Dots kind="sentence" />
        <span className="row">
          <Glyph kind="sentence" />
          {busy ? 'Preparing…' : 'Change one sentence'}
        </span>
      </button>
      <Link to="/app/contract" className="ox-fcard" style={{ left: '21.3%', top: '66.3%', width: '19.7%' }}>
        <Dots kind="api" />
        <span className="row">
          <Glyph kind="api" />
          Bring your own API
        </span>
      </Link>
      <Link to="/app" className="ox-fcard" style={{ left: '59.4%', top: '66.3%', width: '19.7%' }}>
        <Dots kind="pr" />
        <span className="row">
          <Glyph kind="pr" />
          Docs PR check
        </span>
      </Link>

      <div className="ox-tile" style={{ left: '46.9%', top: '42.8%' }} role="img" aria-label="WindTunnel: one documentation snapshot, six agents, one verdict">
        <svg width="40" height="34" viewBox="0 0 40 34" aria-hidden>
          {Array.from({ length: 5 }, (_, r) =>
            Array.from({ length: 6 }, (_, c) => <rect key={`${r}${c}`} x={c * 6.6 + 1} y={r * 6.6 + 1} width="4.6" height="4.6" fill={(r + c) % 5 === 0 ? '#e8830a' : (r * 3 + c) % 4 === 0 ? '#c9c9cf' : '#e3e3e7'} />),
          )}
        </svg>
      </div>
    </div>
  );
}
