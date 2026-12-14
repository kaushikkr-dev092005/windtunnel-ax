/** Sanitized study exports (Markdown and JSON). Built from persisted evidence; secrets were redacted at execution. */
import { redactValue } from '../security/redact.ts';

type Study = { study: { id: string; kind: string; title: string; label: string; status: string; planHash: string; plan: { factors: string[]; notes: string[]; estimate: Record<string, unknown> } }; report: Record<string, unknown>; outcome: Record<string, unknown> | null; comparability: { issues: string[] }; progress: { total: number; done: number } };
type Row = { key: string; tags: Record<string, string>; status: string; outcome: string | null; effective: string | null; verification: string | null; falsePass: boolean; verifiedPass: boolean; requests: number | null; failed: number | null; statuses: number[]; reasons: string[] };

const cellText = (r: Row) => (r.status !== 'DONE' ? 'pending' : r.falsePass ? 'FALSE PASS' : r.verifiedPass ? 'verified pass' : r.verification === 'INSUFFICIENT_EVIDENCE' ? 'unverified' : r.outcome === 'NOT_RUN' ? 'not run' : r.outcome === 'INFRA_FAILURE' ? 'infrastructure' : `not passed (${r.effective ?? r.outcome})`);

export function studyMarkdown(s: Study): string {
  const out: string[] = [];
  out.push(`## WindTunnel AX study: ${s.study.title}`, '');
  out.push(`**${s.study.label}** · kind \`${s.study.kind}\` · status ${s.study.status} · ${s.progress.done}/${s.progress.total} cells · plan \`${s.study.planHash.slice(0, 12)}\``, '');
  out.push(`> ${s.study.label === 'CONTROLLED' ? 'Controlled test cases: fixed request sequences, not agent behaviour.' : 'Scripted policies (SIMULATED), not language models. These observations do not generalise to live models.'}`, '');
  out.push(`Declared factors: ${s.study.plan.factors.join(', ')}. ${s.comparability.issues.length ? `**Comparability issues:** ${s.comparability.issues.join('; ')}` : 'All other dimensions are identical across cells.'}`, '');
  for (const n of s.study.plan.notes) out.push(`- ${n}`);
  if (s.outcome) {
    out.push('', '### Result', '');
    for (const k of ['reason', 'claim', 'winner', 'promoted', 'acceptable']) if (s.outcome[k] !== undefined && s.outcome[k] !== null) out.push(`- **${k}**: ${String(s.outcome[k])}`);
  }
  const rows = (s.report.rows ?? []) as Row[];
  out.push('', '### Cells', '', '| Cell | Factors | Result | Requests (failed) | Status path |', '|---|---|---|---|---|');
  for (const r of rows) out.push(`| \`${r.key}\` | ${Object.entries(r.tags).filter(([k]) => !['title'].includes(k)).map(([k, v]) => `${k}=${v}`).join(', ')} | ${cellText(r)}${r.reasons.length ? ` (${r.reasons.join(', ')})` : ''} | ${r.requests ?? '-'} (${r.failed ?? '-'}) | ${r.statuses.join(' → ') || '-'} |`);
  out.push('', '_Verified pass = the legacy grader passed and the independent verifier confirmed the committed state. FALSE PASS = the legacy grader passed but the verifier proved a violation._');
  return out.join('\n');
}

export function studyJson(s: Study): unknown {
  return redactValue({ ...s, exportedFormat: 'windtunnel-ax-study-1' });
}
