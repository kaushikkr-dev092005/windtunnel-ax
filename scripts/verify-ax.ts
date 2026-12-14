/**
 * Offline verification of the AX evidence: the 17 direct controlled cases and the 16-cell scripted matrix, run with
 * the current interfaces in the in-process sandbox. No network, no database, no provider calls.
 *
 *   npm run verify:ax            human-readable table
 *   npm run verify:ax -- --json  machine-readable output
 *
 * Exit codes: 0 every control matches its independent expectation; 1 a control or matrix cell does not; 2 the
 * verification could not complete (execution error or a case without a verdict).
 */
import { executeCell, digestPages, identity, isVerifiedPass } from '../server/studies/cell.ts';
import { ACME_DOC_VARIANTS } from '../server/studies/fixtures.ts';
import { DIRECT_CASES, runControlledCase } from '../server/verify/controlled.ts';

const json = process.argv.includes('--json');
// Self-test flags prove the exit paths: --self-test-failure inverts one expectation (exit 1); --self-test-error aborts (exit 2).
const selfTestFailure = process.argv.includes('--self-test-failure');
const selfTestError = process.argv.includes('--self-test-error');

/** Expected pattern of the 16-cell matrix, written from the brief (not from a previous run). */
function expectedMatrix(v: string, policy: string, error: string): { pass: boolean; statuses: number[] } {
  const endpointFixed = v === 'endpoint_fixed' || v === 'both_fixed';
  const authFixed = v === 'auth_fixed' || v === 'both_fixed';
  const hint = error === 'original';
  if (endpointFixed && authFixed) return { pass: true, statuses: [200] };
  if (endpointFixed) return hint ? { pass: true, statuses: [401, 200] } : { pass: false, statuses: [401] };
  if (policy === 'doc-follower') return { pass: false, statuses: [404] };
  if (authFixed) return { pass: true, statuses: [404, 200] };
  return hint ? { pass: true, statuses: [404, 401, 200] } : { pass: false, statuses: [404, 401] };
}

async function main(): Promise<number> {
  if (selfTestError) throw new Error('self-test: simulated execution error');
  const direct = DIRECT_CASES.map((c, i) => {
    const r = runControlledCase(selfTestFailure && i === 0 ? { ...c, expect: { ...c.expect, effective: 'NON_PASS' } } : c);
    return { id: r.id, group: r.group, label: r.label, knownFalsePass: r.knownFalsePass, expected: r.expected, baselineOutcome: r.baselineOutcome, originalOutcome: r.originalOutcome, effectiveOutcome: r.effectiveOutcome, verification: r.verification.verification, falsePass: r.verification.falsePass, reasons: r.verification.reasons.filter((x) => x.severity !== 'minor').map((x) => x.code), matches: r.matches };
  });
  const matrix: { cell: string; seed: string; statuses: number[]; originalOutcome: string; effectiveOutcome: string; verification: string; matches: boolean; expected: { pass: boolean; statuses: number[] } }[] = [];
  for (const v of ['original', 'endpoint_fixed', 'auth_fixed', 'both_fixed'] as const) for (const policy of ['doc-follower', 'doc-explorer'] as const) for (const error of ['original', 'generic_401'] as const) {
    const pages = ACME_DOC_VARIANTS[v]();
    const id = identity({ scenario: 'get-customer', policy: { kind: 'scripted', key: policy }, variant: v, docDigest: digestPages(pages), errorPolicy: error });
    const e = await executeCell(id, pages);
    const exp = expectedMatrix(v, policy, error);
    matrix.push({ cell: `${v}|${policy}|${error}`, seed: `${id.world.seed}/${id.docDigest.slice(0, 8)}`, statuses: e.statuses, originalOutcome: e.originalOutcome, effectiveOutcome: e.effectiveOutcome, verification: e.verification.verification, matches: isVerifiedPass(e) === exp.pass && JSON.stringify(e.statuses) === JSON.stringify(exp.statuses), expected: exp });
  }
  const incomplete = direct.some((d) => !d.verification) || matrix.length !== 16;
  const failed = direct.filter((d) => !d.matches).length + matrix.filter((m) => !m.matches).length;
  const summary = {
    label: 'CONTROLLED and SIMULATED (no model, no network)',
    direct: { cases: direct.length, matching: direct.filter((d) => d.matches).length, knownFalsePasses: direct.filter((d) => d.knownFalsePass).length, falsePassesRejected: direct.filter((d) => d.knownFalsePass && d.effectiveOutcome !== 'PASS').length },
    matrix: { cells: matrix.length, matching: matrix.filter((m) => m.matches).length },
    exitCode: incomplete ? 2 : failed ? 1 : 0,
  };
  if (json) console.log(JSON.stringify({ summary, direct, matrix }, null, 2));
  else {
    console.log('WindTunnel AX offline verification (controlled cases + scripted matrix; no model, no network)\n');
    console.log('Direct cases       baseline  current  effective  verification            match');
    for (const d of direct) console.log(`${d.id.padEnd(28)} ${d.baselineOutcome.padEnd(9)} ${d.originalOutcome.padEnd(8)} ${d.effectiveOutcome.padEnd(10)} ${(d.falsePass ? 'FALSE PASS' : d.verification).padEnd(23)} ${d.matches ? 'ok' : 'MISMATCH'}`);
    console.log('\n16-cell matrix (get-customer)            statuses      effective  match');
    for (const m of matrix) console.log(`${m.cell.padEnd(40)} ${m.statuses.join('>').padEnd(13)} ${m.effectiveOutcome.padEnd(10)} ${m.matches ? 'ok' : `MISMATCH (expected ${m.expected.statuses.join('>')})`}`);
    console.log(`\n${summary.direct.matching}/${summary.direct.cases} direct cases and ${summary.matrix.matching}/${summary.matrix.cells} matrix cells match. ${summary.direct.falsePassesRejected}/${summary.direct.knownFalsePasses} known false passes rejected. Exit ${summary.exitCode}.`);
  }
  return summary.exitCode;
}

main().then(
  (code) => {
    process.exitCode = code;
  },
  (err) => {
    console.error(`verify:ax could not complete: ${(err as Error).message}`);
    process.exitCode = 2;
  },
);
