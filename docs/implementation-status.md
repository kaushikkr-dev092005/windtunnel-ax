# WindTunnel AX implementation status

Brief: `WindTunnel_AX_Implementation_Prompt.md` (11 features, milestones A to F). All milestones are implemented; remaining gaps are listed at the end.

## Baseline (frozen before any change)

- Commit `23dd588146271515fdee174ac32e52772976fcc1` on `master`, clean working tree. All work since is uncommitted, local only.
- Node v26.14.0, npm 11.21.3.
- `npm ci` installs; it exits 1 only because npm 11 reports unapproved install scripts (esbuild, protobufjs).
- Before changes: `npm run typecheck` pass, `npm test` 117/117, `npm run build` pass.
- The companion files `WindTunnel_AX_Probe.mjs` and `WindTunnel_AX_Results.json` were not present. The 33 baseline cases are reproduced natively: `server/verify/controlled.ts` (17 direct cases, run through both the original evaluator on the original sandbox behaviour and the current one) and `scripts/verify-ax.ts` (plus the 16-cell matrix). There is therefore no frozen external observation to compare against; the "baseline" column in `verify:ax` is the original evaluator re-run on the original single-example weather contract.

## Frozen versus current (direct cases)

| Group | Baseline (original evaluator) | Current effective verdict |
|---|---|---|
| 7 AcmePay | 6 PASS (4 of them false), 1 non-pass | 2 verified (correct, same-key retry), 5 non-pass, 4 flagged FALSE PASS |
| 10 Weather | 8 PASS (7 false), 2 non-pass | 1 verified (Lisbon/metric/3), 9 non-pass |
| Total | 11 known false passes | 11/11 rejected; 3 valid cases verified; 3 controls rejected; 0 unverified |

Observed change on the current checkout: 6 of the 7 weather false passes no longer receive a legacy PASS at all, because the sandbox now returns a real Paris or imperial response instead of the Lisbon example. The remaining 5 legacy passes are flagged FALSE PASS by the verifier.

## Commands run (final)

| Command | Result |
|---|---|
| `npm run typecheck` | pass |
| `npm test` | 171 passed, 0 failed, 0 skipped (10 files) |
| `npm run build` | pass (exit 0; chunk-size warning only) |
| `npm run test:e2e` (Playwright, Chromium) | 21 passed, 0 failed, 0 skipped |
| `npm run smoke` (dev server running) | SMOKE OK |
| `npm run verify:ax` | 17/17 direct, 16/16 matrix, exit 0; `--self-test-failure` exit 1, `--self-test-error` exit 2 (tested) |
| `npm run test:postgres` (PostgreSQL 17.12 in Docker) | 10 files, 171 passed, plus upgrade check: 11/11 |
| Live-model suite (`test:live`) | not run (billable) |

Database coverage: in-memory PGlite (unit tests), on-disk PGlite and the Netlify Database local emulation through the dev server (browser tests, smoke), and a disposable standalone PostgreSQL 17.12 server in Docker: `npm run test:postgres` runs every test file on a fresh database (171/171 passed) plus an upgrade check (migrations 0001-0004 with data, then 0005; old rows kept, cascade and idempotency verified).

## Decisions

- Verification is additive (`verification_records`, `effect_journals`); the outcome CHECK constraint and union are unchanged. Legacy PASS + proven violation = FALSE PASS with a non-passing effective outcome.
- The verifier is authoritative only for answerability tasks, intent-bound custom GET tasks, and for the fixed-seed answer check in a non-default world.
- Studies run SIMULATED scripted policies and CONTROLLED cases only. Live models stay behind the existing confirmed run and experiment flows.
- The public demo (`/api/public/demo/false-pass`) computes two fixed controlled cases per request and writes nothing.
- `tsconfig.json` now sets `erasableSyntaxOnly` so that server code runs directly under Node for `verify:ax` (constructor parameter properties were rewritten; no behaviour change).

## Remaining gaps

- F04: the dependency view is a matrix plus per-factor effect table and per-cell replay; there is no graphical passage → request → response → effect flow chart. Two-factor interactions are visible in the matrix but not summarised.
- F05: conflicting statements are not automatically paired and shown side by side with file/version/line spans; the stepper shows the passages each request cited with their line spans.
- F02/F07: uncertainty for sparse live samples and cost curves are not shown because studies never run live models.
- F08: the second fixture (`2026-09`, email field rename) is a response-field change; enum and pagination contract changes are not modelled.
- F10/F11 operate on single-page documentation (the AcmePay fixture). Multi-page projects are not supported by the compiler or the tournament.
- Live-model studies are not built: studies run scripted policies and controlled cases only. With the remaining Netlify credits a live study could not be paid for.
- Production (deploy 6b1facef, Dec 14): live and verified. Two console errors seen there only: (1) Netlify's injected "Powered by Netlify" badge iframe runs an inline script that the site's CSP blocks (platform injection, not app code; the CSP was deliberately not weakened); (2) small font subsets were inlined as data: URLs and blocked by the CSP (also present in the previous deploy). (2) is fixed in the build config but needs one more production deploy (15 credits).
