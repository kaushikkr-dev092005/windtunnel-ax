import { useRef } from 'react';
import { useInViewClass, usePointerVars } from './hooks';

/* Isometric projection helpers. x/y run along the two ground axes, z is up. */
const C = Math.cos(Math.PI / 6);
type V = readonly [number, number];
const P = (x: number, y: number, z: number): V => [(x - y) * C, (x + y) * 0.5 - z];
const pts = (a: V[]): string => a.map(([x, y]) => `${x.toFixed(1)},${y.toFixed(1)}`).join(' ');

interface Faces {
  top: V[];
  left: V[];
  right: V[];
  back: [V, V][];
}
function box(cx: number, cy: number, cz: number, w: number, d: number, h: number): Faces {
  const x0 = cx - w / 2;
  const x1 = cx + w / 2;
  const y0 = cy - d / 2;
  const y1 = cy + d / 2;
  const z0 = cz;
  const z1 = cz + h;
  return {
    top: [P(x0, y0, z1), P(x1, y0, z1), P(x1, y1, z1), P(x0, y1, z1)],
    left: [P(x0, y1, z1), P(x1, y1, z1), P(x1, y1, z0), P(x0, y1, z0)],
    right: [P(x1, y0, z1), P(x1, y1, z1), P(x1, y1, z0), P(x1, y0, z0)],
    back: [
      [P(x0, y0, z0), P(x1, y0, z0)],
      [P(x0, y0, z0), P(x0, y1, z0)],
      [P(x0, y0, z0), P(x0, y0, z1)],
    ],
  };
}

function Poly({ points, fill, stroke, sw = 1, d = 0 }: { points: V[]; fill: string; stroke: string; sw?: number; d?: number }) {
  return <polygon className="draw" pathLength={1} points={pts(points)} fill={fill} stroke={stroke} strokeWidth={sw} strokeLinejoin="round" style={{ '--d': `${d}s` } as React.CSSProperties} />;
}
function Line({ a, b, stroke, sw = 1, d = 0, dash, op = 1 }: { a: V; b: V; stroke: string; sw?: number; d?: number; dash?: string; op?: number }) {
  return <line className={dash ? undefined : 'draw'} pathLength={1} x1={a[0]} y1={a[1]} x2={b[0]} y2={b[1]} stroke={stroke} strokeWidth={sw} strokeDasharray={dash} opacity={op} style={{ '--d': `${d}s` } as React.CSSProperties} />;
}
function Solid({ f, fills, stroke, d = 0, hidden = false }: { f: Faces; fills: [string, string, string]; stroke: string; d?: number; hidden?: boolean }) {
  return (
    <g>
      {hidden && f.back.map(([a, b], i) => <Line key={i} a={a} b={b} stroke={stroke} dash="3 4" op={0.4} />)}
      <Poly points={f.left} fill={fills[1]} stroke={stroke} d={d} />
      <Poly points={f.right} fill={fills[2]} stroke={stroke} d={d + 0.1} />
      <Poly points={f.top} fill={fills[0]} stroke={stroke} d={d + 0.2} />
    </g>
  );
}
const par = (n: number, m = n * 0.6): React.CSSProperties => ({ transform: `translate(calc(var(--mx, 0) * ${n}px), calc(var(--my, 0) * ${m}px))` });

/** Monochrome isometric "exploded" stack: documentation on top, six agents, the sandbox underneath. */
export function IsoChip() {
  const ref = useRef<HTMLDivElement>(null);
  useInViewClass(ref);
  usePointerVars(ref);
  const line = '#2b2b2b';
  const slabs = [
    { z: 0, h: 16, fills: ['#e2e2df', '#d3d3cf', '#c4c4c0'] as [string, string, string] },
    { z: 52, h: 16, fills: ['#ebebe8', '#dcdcd8', '#cdcdc9'] as [string, string, string] },
    { z: 104, h: 12, fills: ['#f5f5f3', '#e6e6e3', '#d7d7d3'] as [string, string, string] },
  ];
  const W = 176;
  const corners = [[-W / 2, -W / 2], [W / 2, -W / 2], [W / 2, W / 2], [-W / 2, W / 2]] as const;
  return (
    <div ref={ref} style={{ width: '100%', maxWidth: 560 }}>
      <div className="lp-float">
        <svg className="lp-iso" viewBox="-230 -250 460 380" role="img" aria-labelledby="iso-t iso-d">
          <title id="iso-t">Isometric exploded diagram</title>
          <desc id="iso-d">Three stacked slabs. The top slab is the documentation, the middle slab holds six agents, and the bottom slab is the real API sandbox.</desc>
          <g style={par(9)} className="lp-par">
            {slabs.map((s, i) => (
              <g key={i} style={par(i * 5 - 5, i * 3 - 3)} className="lp-par">
                <Solid f={box(0, 0, s.z, W, W, s.h)} fills={s.fills} stroke={line} d={0.15 * (2 - i)} />
              </g>
            ))}
            {/* vertical guides between slabs */}
            {corners.map(([x, y], i) => (
              <g key={i}>
                <Line a={P(x, y, 16)} b={P(x, y, 52)} stroke={line} dash="2 5" op={0.5} />
                <Line a={P(x, y, 68)} b={P(x, y, 104)} stroke={line} dash="2 5" op={0.5} />
              </g>
            ))}
            {/* sandbox slab: contract lines */}
            {[0.25, 0.5, 0.75].map((k, i) => (
              <Line key={i} a={P(-W / 2 + 14, -W / 2 + W * k, 16)} b={P(W / 2 - 14, -W / 2 + W * k, 16)} stroke={line} sw={0.8} d={0.9 + i * 0.1} op={0.7} />
            ))}
            {/* agent slab: six small agent blocks */}
            <g style={par(-2, -1)} className="lp-par">
              {Array.from({ length: 6 }, (_, i) => {
                const gx = (i % 3) - 1;
                const gy = Math.floor(i / 3) - 0.5;
                return <Solid key={i} f={box(gx * 46, gy * 52, 68, 28, 28, 7)} fills={['#fafaf9', '#e4e4e1', '#d2d2ce']} stroke={line} d={0.8 + i * 0.06} />;
              })}
            </g>
            {/* documentation slab: text lines and a raised chip block */}
            {[0.18, 0.3, 0.42, 0.54, 0.66, 0.78].map((k, i) => (
              <Line key={i} a={P(-W / 2 + 14, -W / 2 + W * k, 116)} b={P(i % 2 ? W / 2 - 62 : W / 2 - 40, -W / 2 + W * k, 116)} stroke={line} sw={0.9} d={1.1 + i * 0.07} op={0.75} />
            ))}
            <g style={par(4, 3)} className="lp-par">
              <Solid f={box(50, 40, 116, 42, 42, 9)} fills={['#ffffff', '#ececea', '#dadad7']} stroke={line} d={1.2} />
            </g>
          </g>
        </svg>
      </div>
    </div>
  );
}

/** Concentric hatch circle (fine hairlines), used behind the chip. */
export function HatchCircle() {
  const rings = Array.from({ length: 64 }, (_, i) => 34 + i * 5.4);
  return (
    <svg viewBox="-380 -380 760 760" aria-hidden style={{ position: 'absolute', inset: '-4%', width: '108%', height: '108%', pointerEvents: 'none' }}>
      <defs>
        <mask id="hatchmask">
          <rect x="-380" y="-380" width="760" height="760" fill="#fff" />
          <circle r="196" fill="#000" />
        </mask>
      </defs>
      <g mask="url(#hatchmask)" fill="none" stroke="#8a8a86" strokeWidth="0.55" opacity="0.55">
        {rings.map((r) => (
          <circle key={r} r={r} />
        ))}
      </g>
      <circle r="372" fill="none" stroke="#2b2b2b" strokeWidth="0.8" opacity="0.5" />
      <circle r="196" fill="none" stroke="#2b2b2b" strokeWidth="0.6" opacity="0.35" />
    </svg>
  );
}

/** Wireframe isometric cube cluster with a glowing orange core, for the dark "With WindTunnel" block. */
export function CubeCluster() {
  const ref = useRef<HTMLDivElement>(null);
  useInViewClass(ref);
  usePointerVars(ref);
  const line = '#ece9e1';
  const wire = (cx: number, cy: number, cz: number, s: number, d: number, key: string) => {
    const f = box(cx, cy, cz, s, s, s);
    return (
      <g key={key} opacity={0.9}>
        {f.back.map(([a, b], i) => <Line key={i} a={a} b={b} stroke={line} sw={0.8} dash="2 4" op={0.35} />)}
        <Poly points={f.left} fill="rgba(236,233,225,0.04)" stroke={line} sw={0.9} d={d} />
        <Poly points={f.right} fill="rgba(236,233,225,0.02)" stroke={line} sw={0.9} d={d + 0.1} />
        <Poly points={f.top} fill="rgba(236,233,225,0.07)" stroke={line} sw={0.9} d={d + 0.2} />
      </g>
    );
  };
  const grid = [];
  for (let k = -240; k <= 240; k += 40) {
    grid.push(<Line key={`a${k}`} a={P(-240, k, 0)} b={P(240, k, 0)} stroke={line} sw={0.5} op={0.12} dash="1 0" />);
    grid.push(<Line key={`b${k}`} a={P(k, -240, 0)} b={P(k, 240, 0)} stroke={line} sw={0.5} op={0.12} dash="1 0" />);
  }
  const sats: [number, number, number][] = [[-150, -150, 0], [150, -150, 0], [150, 150, 0], [-150, 150, 0]];
  const chain: [number, number][] = [[-100, -100], [-64, -64], [64, -64], [100, -100], [100, 100], [64, 64], [-64, 64], [-100, 100]];
  const core = box(0, 0, 0, 52, 52, 52);
  return (
    <div ref={ref} style={{ width: '100%', maxWidth: 520 }}>
      <div className="lp-float">
        <svg className="lp-iso" viewBox="-260 -200 520 360" role="img" aria-labelledby="cube-t cube-d">
          <title id="cube-t">Isometric cube cluster</title>
          <desc id="cube-d">An orange core cube surrounded by four wireframe cubes, connected by chains of small cubes: one fix flowing out to every agent.</desc>
          <defs>
            <filter id="glow" x="-100%" y="-100%" width="300%" height="300%">
              <feGaussianBlur stdDeviation="16" />
            </filter>
          </defs>
          <g style={par(6)} className="lp-par">
            <g>{grid}</g>
            {sats.map(([x, y, z], i) => wire(x, y, z, 62, 0.2 + i * 0.12, `s${i}`))}
            {chain.map(([x, y], i) => wire(x, y, 0, 14, 0.7 + i * 0.05, `c${i}`))}
            <g style={par(-4, -2)} className="lp-par">
              <circle className="lp-core" cx="0" cy="-26" r="46" fill="#ff5a00" filter="url(#glow)" opacity="0.7" />
              <polygon className="draw fillable" pathLength={1} points={pts(core.left)} fill="#c94400" stroke="#ff8a4d" strokeWidth="1" style={{ '--d': '1s' } as React.CSSProperties} />
              <polygon className="draw fillable" pathLength={1} points={pts(core.right)} fill="#e04b00" stroke="#ff8a4d" strokeWidth="1" style={{ '--d': '1.1s' } as React.CSSProperties} />
              <polygon className="draw fillable" pathLength={1} points={pts(core.top)} fill="#ff5a00" stroke="#ffb184" strokeWidth="1" style={{ '--d': '1.2s' } as React.CSSProperties} />
            </g>
          </g>
        </svg>
      </div>
    </div>
  );
}
