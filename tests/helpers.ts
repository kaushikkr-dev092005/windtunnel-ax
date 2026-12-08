import { runAgent, type AgentRunResult } from '../server/agent/runner.ts';
import { ScriptedAdapter } from '../server/agent/scripted.ts';
import { evaluateScenario, type ScenarioEvaluation } from '../server/eval/evaluator.ts';
import { parseDocumentation, renderSnapshot } from '../server/ingest/parse.ts';
import { DEFAULT_LIMITS, SIMULATED_SPEC } from '../server/models/registry.ts';
import { SCENARIOS, type ScenarioDef } from '../server/sandbox/scenarios.ts';
import type { DocPage, ParsedDocumentation } from '../shared/types.ts';

export function parsePages(pages: DocPage[]): ParsedDocumentation {
  return parseDocumentation(pages);
}

export async function runScripted(doc: ParsedDocumentation, scenario: ScenarioDef): Promise<{ run: AgentRunResult; evaluation: ScenarioEvaluation }> {
  const run = await runAgent({
    adapter: new ScriptedAdapter(SIMULATED_SPEC, doc, scenario),
    scenario,
    snapshot: renderSnapshot(doc.passages),
    validPassageIds: new Set(doc.passages.map((p) => p.id)),
    limits: DEFAULT_LIMITS,
    signal: new AbortController().signal,
    isCancelled: async () => false,
    onEvent: () => undefined,
    modelKey: SIMULATED_SPEC.key,
    modelRunId: 'test',
  });
  return { run, evaluation: evaluateScenario(scenario, run.calls, run.final, run.termination) };
}

export async function runAllScripted(doc: ParsedDocumentation): Promise<Record<string, ScenarioEvaluation>> {
  const out: Record<string, ScenarioEvaluation> = {};
  for (const s of SCENARIOS) out[s.slug] = (await runScripted(doc, s)).evaluation;
  return out;
}
