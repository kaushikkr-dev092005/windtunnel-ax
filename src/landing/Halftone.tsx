import { useEffect, useRef } from 'react';
import { prefersReducedMotion } from './hooks';

/**
 * Full-page halftone backdrop: a warm red/orange/yellow field on the left, a cool tint bottom-right, and a pale dotted
 * texture along the edges. Dot size encodes intensity. The field drifts slowly (about 15 fps, paused off screen or in a
 * hidden tab); under reduced motion one static frame is drawn.
 */
export function Halftone() {
  const ref = useRef<HTMLCanvasElement>(null);

  useEffect(() => {
    const canvas = ref.current;
    const ctx = canvas?.getContext('2d');
    if (!canvas || !ctx) return;
    const reduce = prefersReducedMotion();
    let W = 0;
    let H = 0;
    let dpr = 1;
    let raf = 0;
    let last = 0;
    let visible = true;
    const SP = 9;

    const smooth = (a: number, b: number, x: number) => {
      const t = Math.max(0, Math.min(1, (x - a) / (b - a)));
      return t * t * (3 - 2 * t);
    };
    const blob = (u: number, v: number, cx: number, cy: number, rx: number, ry: number) => Math.exp(-(((u - cx) / rx) ** 2 + ((v - cy) / ry) ** 2));
    const mix = (a: number[], b: number[], t: number) => a.map((x, i) => Math.round(x + ((b[i] as number) - x) * t));

    const resize = () => {
      dpr = Math.min(2, window.devicePixelRatio || 1);
      W = window.innerWidth;
      H = window.innerHeight;
      canvas.width = Math.round(W * dpr);
      canvas.height = Math.round(H * dpr);
      canvas.style.width = `${W}px`;
      canvas.style.height = `${H}px`;
      draw(last);
    };

    function draw(ms: number) {
      const t = reduce ? 0 : ms / 1000;
      ctx!.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx!.clearRect(0, 0, W, H);
      const cols = Math.ceil(W / SP);
      const rows = Math.ceil(H / SP);
      const drift = Math.sin(t * 0.18) * 0.03;
      for (let j = 0; j < rows; j++) {
        const v0 = j / rows;
        for (let i = 0; i < cols; i++) {
          const u0 = i / cols;
          // domain warp so the mass swirls instead of sitting in a symmetric blob
          const u = u0 + 0.035 * Math.sin(v0 * 9 + t * 0.25) + 0.02 * Math.sin(v0 * 23 - t * 0.2);
          const v = v0 + 0.03 * Math.sin(u0 * 7 + t * 0.2);
          const mass = blob(u, v, 0.03 + drift, 0.5, 0.2, 0.4) * 1.1 + blob(u, v, 0.02, 0.18, 0.14, 0.15) * 0.75 + blob(u, v, 0.05, 0.82, 0.14, 0.2) * 0.7;
          // diagonal light bands cut through the mass (white swoops in the reference)
          const band = 0.5 + 0.5 * Math.sin((v * 6.2 + u * 4.4 + t * 0.1) * Math.PI);
          const warm = Math.min(1, mass * (0.5 + 0.62 * band));
          const cool = blob(u, v, 0.99, 0.97 - drift, 0.13, 0.2) * (0.6 + 0.5 * band);
          // pale dotted texture along the edges and the top
          const edge = ((smooth(0.2, 0.0, u0) + smooth(0.8, 1.0, u0)) * 0.34 * (0.55 + 0.45 * Math.sin(i * 0.9 + j * 0.37)) + smooth(0.12, 0, v0) * 0.22) * 0.55;
          const k = i * 12.9898 + j * 78.233;
          const noise = Math.abs((Math.sin(k) * 43758.5453) % 1);
          const field = Math.max(warm, cool * 0.75, edge);
          if (field < 0.05) continue;
          const r = (SP / 2) * Math.min(1, Math.pow(field * 1.3, 0.85)) * (0.9 + 0.1 * noise);
          if (r < 0.45) continue;
          let rgb: number[];
          if (warm >= cool * 0.75 && warm >= edge) {
            // yellow at the top and bottom, orange between, red through the middle
            const c = Math.exp(-(((v0 - 0.46) / 0.24) ** 2));
            rgb = c < 0.5 ? mix([255, 208, 64], [240, 118, 24], c * 2) : mix([240, 118, 24], [214, 36, 26], (c - 0.5) * 2);
          } else if (cool * 0.75 > edge) {
            rgb = mix([204, 218, 242], [104, 148, 226], Math.min(1, cool));
          } else {
            rgb = mix([255, 214, 160], [238, 160, 70], 0.5);
          }
          ctx!.fillStyle = `rgb(${rgb[0]},${rgb[1]},${rgb[2]})`;
          ctx!.beginPath();
          ctx!.arc(i * SP + SP / 2, j * SP + SP / 2, r, 0, Math.PI * 2);
          ctx!.fill();
        }
      }
    }
    const loop = (now: number) => {
      raf = requestAnimationFrame(loop);
      if (!visible || document.hidden || now - last < 66) return;
      last = now;
      draw(now);
    };

    resize();
    window.addEventListener('resize', resize);
    if (!reduce) {
      const io = new IntersectionObserver(([e]) => (visible = !!e?.isIntersecting));
      io.observe(canvas);
      raf = requestAnimationFrame(loop);
      return () => {
        cancelAnimationFrame(raf);
        io.disconnect();
        window.removeEventListener('resize', resize);
      };
    }
    return () => window.removeEventListener('resize', resize);
  }, []);

  return <canvas ref={ref} className="ox-halftone" aria-hidden />;
}
