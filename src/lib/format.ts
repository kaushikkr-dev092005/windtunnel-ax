export const pct = (n: number | null | undefined, digits = 1): string => (n === null || n === undefined ? '—' : `${(n * 100).toFixed(digits)}%`);

export const signedPct = (n: number | null | undefined): string => (n === null || n === undefined ? '—' : `${n >= 0 ? '+' : ''}${(n * 100).toFixed(1)} pts`);

export function ms(n: number | null | undefined): string {
  if (n === null || n === undefined) return '—';
  if (n < 1000) return `${Math.round(n)} ms`;
  return `${(n / 1000).toFixed(n < 10_000 ? 2 : 1)} s`;
}

export const num = (n: number | null | undefined): string => (n === null || n === undefined ? '—' : n.toLocaleString('en-US'));

export const usd = (n: number | null | undefined): string => (n === null || n === undefined ? 'n/a' : `$${n < 0.01 && n > 0 ? n.toFixed(4) : n.toFixed(2)}`);

export function when(iso: string | null | undefined): string {
  if (!iso) return '—';
  const d = new Date(iso);
  return d.toLocaleString(undefined, { year: 'numeric', month: 'short', day: '2-digit', hour: '2-digit', minute: '2-digit' });
}

export function ago(iso: string | null | undefined): string {
  if (!iso) return '—';
  const s = Math.max(0, (Date.now() - new Date(iso).getTime()) / 1000);
  if (s < 60) return `${Math.floor(s)}s ago`;
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
  return `${Math.floor(s / 86400)}d ago`;
}

export const titleCase = (s: string): string => s.toLowerCase().replace(/_/g, ' ').replace(/^\w/, (c) => c.toUpperCase());

export const MODEL_LABELS: Record<string, { name: string; provider: string }> = {
  claude: { name: 'Claude', provider: 'Anthropic' },
  gpt: { name: 'GPT', provider: 'OpenAI' },
  gemini: { name: 'Gemini', provider: 'Google' },
  deepseek: { name: 'DeepSeek', provider: 'DeepSeek' },
  kimi: { name: 'Kimi', provider: 'Moonshot AI' },
  qwen: { name: 'Qwen', provider: 'Alibaba' },
  'doc-follower': { name: 'Doc-follower', provider: 'scripted · not a model' },
  'doc-explorer': { name: 'Doc-explorer', provider: 'scripted · not a model' },
};
export const MODEL_ORDER = ['claude', 'gpt', 'gemini', 'deepseek', 'kimi', 'qwen', 'doc-follower', 'doc-explorer'];
