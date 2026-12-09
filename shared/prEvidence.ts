import { createTwoFilesPatch } from 'diff';
import { diverge } from './divergence.ts';
import type { ExperimentResponse, ExperimentTrace } from './experiment.ts';
import type { TraceToolCall } from './types.ts';

function block(value: string, language = '') {
  let longest = 2;
  for (const match of value.matchAll(/`+/g)) longest = Math.max(longest, match[0].length);
  const fence = '`'.repeat(longest + 1);
  return [fence + language, value, fence].join('\n');
}

function request(call?: TraceToolCall) {
  if (!call) return '(sequence ended)';
  return `${call.method ?? call.tool} ${call.url ?? ''} ${JSON.stringify(call.request)} → ${call.statusCode ?? 'completed'}`;
}

const evaluated = (t: ExperimentTrace) => t.status === 'DONE' && t.outcome !== 'INFRA_FAILURE' && t.outcome !== 'NOT_RUN';

/** Build from the saved, redacted traces. No inference or extra fetch is required. */
export function prEvidence(data: ExperimentResponse, url: string) {
  const e = data.experiment;
  const file = e.target?.page ?? 'docs';
  // Include the actual file coordinates for a selected span.
  const original = e.originalText ?? '';
  const replacement = e.replacementText ?? '';
  const diff = e.diffText ?? createTwoFilesPatch(file, file, original + '\n', replacement + '\n', undefined, undefined, { context: Infinity })
    .replace(/^@@ -(\d+)(,\d+)? \+(\d+)(,\d+)? @@/gm, (_, a, ac, b, bc) => {
      const offset = (e.target?.startLine ?? 1) - 1;
      return `@@ -${Number(a) + offset}${ac ?? ''} +${Number(b) + offset}${bc ?? ''} @@`;
    });
  const out = ['## WindTunnel AX documentation check', '', `[Public report](${url}) · ${e.label}`, '', block(diff, 'diff')];
  for (const row of data.rows) {
    out.push('', `**${row.modelId}** · ${row.scenarioTitle}`, '',
      `Original: ${row.matchedBasePasses}/${row.pairs} passed. Replacement: ${row.matchedHeadPasses}/${row.pairs} passed. Excluded pairs: ${row.excludedPairs}.`);
    const cells = data.cells.filter(c => c.modelKey === row.modelKey && c.scenario === row.scenario);
    const head = cells.find(c => c.variant === 'head');
    let changed = false;
    for (const before of cells.find(c => c.variant === 'base')?.traces ?? []) {
      const after = head?.traces.find(t => t.attempt === before.attempt && t.origin === before.origin);
      if (!after || !evaluated(before) || !evaluated(after)) continue;
      const a = before.calls.filter(c => c.tool === 'http_request');
      const b = after.calls.filter(c => c.tool === 'http_request');
      const { index } = diverge(a, b);
      if (index === null) continue;
      out.push('', `Attempt ${before.attempt}, first differing request (#${index + 1}). ${before.outcome} → ${after.outcome}.`,
        block('Original: ' + request(a[index]) + '\nReplacement: ' + request(b[index])));
      changed = true;
      break;
    }
    if (!changed) out.push(row.pairs ? 'Identical request sequences in all evaluated pairs.' : 'No evaluated pair.');
  }
  return out.join('\n');
}
