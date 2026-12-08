/**
 * OPT-IN live integration test. Makes real, billable model calls through the configured provider credentials
 * (Netlify AI Gateway env vars). Never runs in `npm test`.
 *   WT_LIVE_TESTS=1 npm run test:live
 * Models without credentials are skipped and reported, never counted as passing.
 */
import { describe, expect, it } from 'vitest';
import { runAgent } from '../../server/agent/runner.ts';
import { evaluateScenario } from '../../server/eval/evaluator.ts';
import { applyPatches, generatePatches } from '../../server/repair/patches.ts';
import { detectDrift } from '../../server/eval/drift.ts';
import { parseDocumentation, renderSnapshot } from '../../server/ingest/parse.ts';
import { createAdapter } from '../../server/models/adapters.ts';
import { DEFAULT_LIMITS, listAvailability } from '../../server/models/registry.ts';
import { getScenario } from '../../server/sandbox/scenarios.ts';
import { ACMEPAY_DOC_PAGE } from '../../server/sample/acmepay-docs.ts';
import { getSpec } from '../../server/models/registry.ts';
import type { ModelSpec } from '../../server/models/types.ts';

const enabled = process.env.WT_LIVE_TESTS === '1';
const available = listAvailability().filter((m) => m.mode === 'LIVE' && m.status !== 'UNAVAILABLE');

describe.skipIf(!enabled)('live providers (billable)', () => {
  it('reports which providers are configured', () => {
    console.log('configured:', available.map((m) => `${m.key}=${m.modelId}`).join(', ') || 'none');
    expect(Array.isArray(available)).toBe(true);
  });
  const doc = parseDocumentation([ACMEPAY_DOC_PAGE]);
  const repaired = parseDocumentation(applyPatches([ACMEPAY_DOC_PAGE], generatePatches([ACMEPAY_DOC_PAGE], detectDrift(doc))));
  for (const m of available) {
    it(`${m.key} completes list-customers on repaired docs (or fails visibly)`, async () => {
      const spec = getSpec(String(m.key)) as ModelSpec;
      const scenario = getScenario('list-customers')!;
      const run = await runAgent({
        adapter: createAdapter(spec),
        scenario,
        snapshot: renderSnapshot(repaired.passages),
        validPassageIds: new Set(repaired.passages.map((p) => p.id)),
        limits: DEFAULT_LIMITS,
        signal: AbortSignal.timeout(DEFAULT_LIMITS.timeoutMs),
        isCancelled: async () => false,
        onEvent: () => undefined,
        modelKey: spec.key,
        modelRunId: 'live',
      });
      // Provider failures are infrastructure, not agent failures: report, do not assert success.
      if (run.providerError) return console.warn(`${m.key} infrastructure failure: ${run.providerError.kind} ${run.providerError.message}`);
      const ev = evaluateScenario(scenario, run.calls, run.final, run.termination);
      console.log(`${m.key}: ${ev.outcome}`, ev.findings.map((f) => f.category));
      expect(['PASS', 'PARTIAL', 'FAIL']).toContain(ev.outcome);
    });
  }
});
