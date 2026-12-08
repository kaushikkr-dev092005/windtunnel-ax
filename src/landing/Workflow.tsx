import { useReducedMotion } from './hooks';

/**
 * Workflow diagram: documentation sources fan into a notched card (six agents, one sandbox, one verdict) and the results
 * fan out to the outputs. Fine light-blue line bundles, round icon nodes, dots travelling along the lines.
 * Below 860px it stacks (inputs, card, outputs) and the lines are dropped. Static under reduced motion.
 */
type Kind = 'link' | 'lines' | 'md' | 'braces' | 'grid' | 'flag' | 'diff' | 'arrows';
interface Node {
  label: string;
  kind: Kind;
  color: string;
  x: number;
  y: number;
}
const W = 1000;
const H = 430;
const CARD_L = 272;
const CARD_R = W - 272;
const TY = [182, 204, 226, 248]; // where the bundles meet the card edge

const INPUTS: Node[] = [
  { label: 'URL', kind: 'link', color: '#2f6fed', x: 150, y: 62 },
  { label: 'llms.txt', kind: 'lines', color: '#e8830a', x: 186, y: 146 },
  { label: 'Markdown', kind: 'md', color: '#1c1c1f', x: 186, y: 284 },
  { label: 'OpenAPI', kind: 'braces', color: '#16a34a', x: 150, y: 368 },
];
const OUTPUTS: Node[] = [
  { label: 'Heatmap', kind: 'grid', color: '#e8830a', x: W - 150, y: 62 },
  { label: 'Findings', kind: 'flag', color: '#dc2626', x: W - 186, y: 146 },
  { label: 'Repair patches', kind: 'diff', color: '#7c3aed', x: W - 186, y: 284 },
  { label: 'Comparison', kind: 'arrows', color: '#2f6fed', x: W - 150, y: 368 },
];

function Glyph({ kind, color }: { kind: Kind; color: string }) {
  const p = { stroke: color, strokeWidth: 1.7, strokeLinecap: 'round' as const, strokeLinejoin: 'round' as const, fill: 'none' };
  return (
    <svg width="22" height="22" viewBox="0 0 24 24" aria-hidden>
      {kind === 'link' && <path {...p} d="M10 14a4 4 0 005.7 0l2.6-2.6a4 4 0 00-5.7-5.7L11.5 6.8M14 10a4 4 0 00-5.7 0l-2.6 2.6a4 4 0 005.7 5.7l1.1-1.1" />}
      {kind === 'lines' && <path {...p} d="M5 6h14M5 11h14M5 16h9M5 20h5" />}
      {kind === 'md' && <path {...p} d="M3.5 17V7l4 5 4-5v10M16.5 7v10m0 0l-2.5-2.5m2.5 2.5l2.5-2.5" />}
      {kind === 'braces' && <path {...p} d="M9 4C6.5 4 7 7 7 9s-1.5 3-3 3c1.5 0 3 1 3 3s-.5 5 2 5M15 4c2.5 0 2 3 2 5s1.5 3 3 3c-1.5 0-3 1-3 3s.5 5-2 5" />}
      {kind === 'grid' && (
        <g fill={color}>
          {[0, 1, 2].flatMap((r) => [0, 1, 2].map((c) => <rect key={`${r}${c}`} x={4 + c * 6} y={4 + r * 6} width="4.6" height="4.6" rx="1" opacity={(r + c) % 3 === 0 ? 1 : 0.35} />))}
        </g>
      )}
      {kind === 'flag' && <path {...p} d="M6 21V4m0 1h11l-2.5 4L17 13H6" />}
      {kind === 'diff' && <path {...p} d="M8 4v16M8 4L5 7M8 4l3 3M16 20V4m0 16l-3-3m3 3l3-3" />}
      {kind === 'arrows' && <path {...p} d="M4 9h13l-3-3M20 15H7l3 3" />}
    </svg>
  );
}

const lineD = (n: Node, side: 'in' | 'out', k: number): string => {
  const ty = (TY[Math.min(3, INPUTS.indexOf(n) >= 0 ? INPUTS.indexOf(n) : OUTPUTS.indexOf(n))] as number) + k * 7;
  const ny = n.y + k * 3;
  const nx = n.x + (side === 'in' ? 24 : -24);
  const ex = side === 'in' ? CARD_L : CARD_R;
  const dx = side === 'in' ? 90 : -90;
  return `M${nx},${ny} C${nx + dx},${ny} ${ex - dx * 0.9},${ty} ${ex},${ty}`;
};

export function Workflow() {
  const still = useReducedMotion();
  const pos = (n: Node) => ({ left: `${(n.x / W) * 100}%`, top: `${(n.y / H) * 100}%` });
  return (
    <div className="wf">
      <svg className="wf-lines" viewBox={`0 0 ${W} ${H}`} aria-hidden>
        {[...INPUTS.map((n) => ['in', n] as const), ...OUTPUTS.map((n) => ['out', n] as const)].map(([side, n]) => (
          <g key={n.label} fill="none" stroke="#c9dbf5" strokeWidth="1">
            {[-1, 0, 1].map((k) => (
              <path key={k} d={lineD(n, side, k)} opacity={k === 0 ? 1 : 0.65} />
            ))}
          </g>
        ))}
        {!still &&
          [...INPUTS, ...OUTPUTS].map((n, i) => {
            const side = INPUTS.includes(n) ? 'in' : 'out';
            // inputs travel into the card, outputs travel away from it
            const d = lineD(n, side, 0);
            const rev = side === 'out';
            return (
              <circle key={n.label} r="3.2" fill={n.color} opacity="0">
                <animateMotion dur="6s" begin={`${(i % 4) * 0.6 + (rev ? 2.4 : 0)}s`} repeatCount="indefinite" path={d} keyPoints={rev ? '1;0;0' : '0;1;1'} keyTimes="0;0.4;1" calcMode="linear" />
                <animate attributeName="opacity" dur="6s" begin={`${(i % 4) * 0.6 + (rev ? 2.4 : 0)}s`} repeatCount="indefinite" values="0;1;1;0;0" keyTimes="0;0.03;0.37;0.4;1" />
              </circle>
            );
          })}
      </svg>

      <div className="wf-group">
        {INPUTS.map((n) => (
          <div key={n.label} className="wf-node" style={pos(n)} title={n.label}>
            <Glyph kind={n.kind} color={n.color} />
            <span className="cap">{n.label}</span>
          </div>
        ))}
      </div>

      <div className="wf-cardwrap">
        <div className="wf-card">
          <span className="wf-pill">{'{how it works}'}</span>
          <h2 id="how-h" className="wf-title">
            One snapshot in. Six agents. One verdict.
          </h2>
          <p className="wf-desc">Each model gets the same snapshot, task, tools and limits. They cannot see each other. Every API call is executed against a deterministic sandbox.</p>
          <a href="#example" className="wf-btn">
            See an example report
          </a>
        </div>
      </div>

      <div className="wf-group">
        {OUTPUTS.map((n) => (
          <div key={n.label} className="wf-node" style={pos(n)} title={n.label}>
            <Glyph kind={n.kind} color={n.color} />
            <span className="cap">{n.label}</span>
          </div>
        ))}
      </div>
    </div>
  );
}
