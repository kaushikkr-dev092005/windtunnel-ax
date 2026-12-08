/**
 * Model registry and availability preflight.
 *
 * Provider access goes through Netlify AI Gateway: Netlify injects the vendor-standard environment
 * variables (ANTHROPIC_API_KEY/_BASE_URL, OPENAI_API_KEY/_BASE_URL, GEMINI_API_KEY/GOOGLE_GEMINI_BASE_URL,
 * OPENROUTER_API_KEY/_BASE_URL) into Functions, and the official SDKs read them. Nothing here
 * invents credentials: with no variables set, models are reported UNAVAILABLE.
 */
import type { ModelAvailability, ModelKey, RunLimits } from '../../shared/types.ts';
import { MODEL_KEYS } from '../../shared/types.ts';
import type { ModelSpec } from './types.ts';

export const DEFAULT_LIMITS: RunLimits = {
  maxTurns: 14,
  maxRequests: 12,
  maxOutputTokens: 1800,
  maxInputTokens: 60_000,
  timeoutMs: 45_000,
  maxRetries: 2,
  concurrency: 3,
  maxScenarios: 6,
};

/**
 * Default model IDs. Each was listed in the Netlify AI Gateway model catalogue
 * (https://docs.netlify.com/build/ai-gateway/overview/) when this project was built.
 * Override per deployment with WT_MODEL_<KEY>; availability is always re-checked at runtime.
 */
const DEFAULTS: Record<ModelKey, Omit<ModelSpec, 'timeoutMs' | 'maxInputTokens' | 'maxOutputTokens' | 'retry'>> = {
  claude: { key: 'claude', family: 'claude', displayName: 'Claude', provider: 'Anthropic', sdk: 'anthropic', modelId: 'claude-sonnet-4-6' },
  gpt: { key: 'gpt', family: 'gpt', displayName: 'GPT', provider: 'OpenAI', sdk: 'openai', modelId: 'gpt-4.1' },
  gemini: { key: 'gemini', family: 'gemini', displayName: 'Gemini', provider: 'Google', sdk: 'gemini', modelId: 'gemini-3.5-flash' },
  deepseek: { key: 'deepseek', family: 'deepseek', displayName: 'DeepSeek', provider: 'DeepSeek (via OpenRouter)', sdk: 'openrouter', modelId: 'deepseek/deepseek-v4-flash' },
  kimi: { key: 'kimi', family: 'kimi', displayName: 'Kimi', provider: 'Moonshot AI (via OpenRouter)', sdk: 'openrouter', modelId: 'moonshotai/kimi-k2.6' },
  qwen: { key: 'qwen', family: 'qwen', displayName: 'Qwen', provider: 'Alibaba (via OpenRouter)', sdk: 'openrouter', modelId: 'qwen/qwen3-235b-a22b-2507' },
};

/** Subset of the AI Gateway catalogue relevant to the six families (snapshot of the documentation page). */
const CATALOGUE = new Set<string>([
  'claude-haiku-4-5', 'claude-opus-4-5', 'claude-opus-4-6', 'claude-opus-4-7', 'claude-sonnet-4-6', 'claude-sonnet-5', 'claude-sonnet-5-5', 'claude-opus-5',
  'gpt-4.1', 'gpt-4.1-mini', 'gpt-4o', 'gpt-4o-mini', 'gpt-5', 'gpt-5-mini', 'gpt-5.1', 'gpt-5.2', 'gpt-5.4', 'gpt-5.4-mini', 'gpt-5.5',
  'gemini-3-flash-preview', 'gemini-3.1-pro-preview', 'gemini-3.1-flash-lite', 'gemini-3.5-flash', 'gemini-3.5-flash-lite', 'gemini-flash-latest',
  'deepseek/deepseek-chat', 'deepseek/deepseek-v3.2', 'deepseek/deepseek-v4-flash', 'deepseek/deepseek-v4-pro', 'deepseek/deepseek-r1-0528',
  'moonshotai/kimi-k2.6', 'moonshotai/kimi-k2.7-code', 'moonshotai/kimi-k3', 'moonshotai/kimi-k3.1-pro',
  'qwen/qwen3-235b-a22b-2507', 'qwen/qwen3-coder', 'qwen/qwen3-next-80b-a3b-instruct', 'qwen/qwen3.5-397b-a17b', 'qwen/qwen3.6-27b', 'qwen/qwen3.8-flash',
]);

export function envOf(): NodeJS.ProcessEnv {
  return process.env;
}

export function getSpec(key: string, env = envOf()): ModelSpec | null {
  if (!(MODEL_KEYS as readonly string[]).includes(key)) return null;
  const d = DEFAULTS[key as ModelKey];
  const override = env[`WT_MODEL_${key.toUpperCase()}`];
  return {
    ...d,
    modelId: override && /^[A-Za-z0-9._:/~-]{1,100}$/.test(override) ? override : d.modelId,
    timeoutMs: Number(env.WT_TIMEOUT_MS) || DEFAULT_LIMITS.timeoutMs,
    maxInputTokens: Number(env.WT_MAX_INPUT_TOKENS) || DEFAULT_LIMITS.maxInputTokens,
    maxOutputTokens: Number(env.WT_MAX_OUTPUT_TOKENS) || DEFAULT_LIMITS.maxOutputTokens,
    retry: { maxRetries: Number(env.WT_MAX_RETRIES ?? DEFAULT_LIMITS.maxRetries), baseDelayMs: 800 },
  };
}

interface Credential {
  ok: boolean;
  reason?: string;
}

export function credentialsFor(spec: ModelSpec, env = envOf()): Credential {
  const need = (names: string[]): Credential => {
    const missing = names.filter((n) => !env[n]);
    return missing.length === 0 ? { ok: true } : { ok: false, reason: `Missing ${missing.join(', ')}. Netlify AI Gateway sets these automatically on a deployed site that has had a production deploy, or when running through the Netlify dev environment linked to a site.` };
  };
  switch (spec.sdk) {
    case 'anthropic':
      return need(['ANTHROPIC_API_KEY']);
    case 'openai':
      return need(['OPENAI_API_KEY']);
    case 'gemini':
      return env.GEMINI_API_KEY || env.GOOGLE_API_KEY ? { ok: true } : need(['GEMINI_API_KEY']);
    case 'openrouter':
      return need(['OPENROUTER_API_KEY', 'OPENROUTER_BASE_URL']);
    case 'scripted':
      return { ok: true };
  }
}

export function pricingFor(modelId: string, env = envOf()): { inputPerMTok: number; outputPerMTok: number } | null {
  // Pricing is only reported when supplied explicitly; the Gateway bills in credits and we do not guess rates.
  if (!env.WT_PRICING_JSON) return null;
  try {
    const table = JSON.parse(env.WT_PRICING_JSON) as Record<string, { input?: number; output?: number }>;
    const p = table[modelId];
    return p && typeof p.input === 'number' && typeof p.output === 'number' ? { inputPerMTok: p.input, outputPerMTok: p.output } : null;
  } catch {
    return null;
  }
}

export function estimateCostUsd(modelId: string, inputTokens: number, outputTokens: number, env = envOf()): number | null {
  const p = pricingFor(modelId, env);
  return p ? (inputTokens * p.inputPerMTok + outputTokens * p.outputPerMTok) / 1_000_000 : null;
}

export const SIMULATED_SPEC: ModelSpec = {
  key: 'doc-follower',
  family: 'reference',
  displayName: 'Doc-follower (scripted)',
  provider: 'WindTunnel scripted agent — not an AI model',
  sdk: 'scripted',
  modelId: 'literal-doc-follower-v1',
  timeoutMs: 20_000,
  maxInputTokens: 1_000_000,
  maxOutputTokens: 0,
  retry: { maxRetries: 0, baseDelayMs: 0 },
};

export const SIMULATED_EXPLORER_SPEC: ModelSpec = {
  ...SIMULATED_SPEC,
  key: 'doc-explorer',
  displayName: 'Doc-explorer (scripted)',
  modelId: 'doc-explorer-v1',
};

/** Scripted agents. They are never models: they exist so the pipeline works without credentials, and are always labelled SIMULATED. */
export const SIMULATED_SPECS: ModelSpec[] = [SIMULATED_SPEC, SIMULATED_EXPLORER_SPEC];
export const isSimulatedKey = (key: string): boolean => SIMULATED_SPECS.some((s) => s.key === key);
export const simulatedSpec = (key: string): ModelSpec => SIMULATED_SPECS.find((s) => s.key === key) ?? SIMULATED_SPEC;
export function listAvailability(env = envOf(), verified: Record<string, string> = {}): ModelAvailability[] {
  const disabled = new Set((env.WT_DISABLE_MODELS ?? '').split(',').map((s) => s.trim()).filter(Boolean));
  const rows: ModelAvailability[] = MODEL_KEYS.map((key) => {
    const spec = getSpec(key, env) as ModelSpec;
    const cred = credentialsFor(spec, env);
    const isDisabled = disabled.has(key);
    const status: ModelAvailability['status'] = isDisabled || !cred.ok ? 'UNAVAILABLE' : verified[key] ? 'AVAILABLE' : 'CONFIGURED';
    return {
      key,
      family: spec.family,
      displayName: spec.displayName,
      provider: spec.provider,
      sdk: spec.sdk,
      modelId: spec.modelId,
      status,
      reason: isDisabled ? 'Disabled by WT_DISABLE_MODELS' : cred.ok ? (verified[key] ? undefined : 'Credentials present; not yet verified with a live call') : cred.reason,
      catalogue: CATALOGUE.has(spec.modelId) ? 'listed' : 'not_listed',
      timeoutMs: spec.timeoutMs,
      maxInputTokens: spec.maxInputTokens,
      maxOutputTokens: spec.maxOutputTokens,
      retry: spec.retry,
      pricing: pricingFor(spec.modelId, env),
      mode: 'LIVE',
      verifiedLiveAt: verified[key],
    };
  });
  for (const s of SIMULATED_SPECS) {
    rows.push({
      key: s.key,
      family: 'reference',
      displayName: s.displayName,
      provider: s.provider,
      sdk: 'scripted',
      modelId: s.modelId,
      status: 'AVAILABLE',
      reason: s.key === 'doc-explorer' ? 'SIMULATED: deterministic agent that follows the documentation but retries a stale customer endpoint with the conventional path. Not model inference.' : 'SIMULATED: deterministic agent that follows the documentation literally. Not model inference.',
      catalogue: 'unknown',
      timeoutMs: s.timeoutMs,
      maxInputTokens: s.maxInputTokens,
      maxOutputTokens: 0,
      retry: s.retry,
      pricing: null,
      mode: 'SIMULATED',
    });
  }  return rows;
}
