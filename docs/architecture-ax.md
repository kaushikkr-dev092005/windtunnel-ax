# AX verification architecture

One execution and verification path sits behind every feature. Nothing here is a parallel demo application: ordinary runs, experiments, PR checks and controlled studies all execute through the same runner, sandbox, legacy evaluator and independent verifier.

```
task spec (reviewed, versioned)          documentation variant (immutable)
            │                                         │
            ▼                                         ▼
  ┌──────────────────┐   requests    ┌──────────────────────────────┐
  │ agent / scripted │ ────────────► │ sandbox (in-process only)    │
  │ policy / fixed   │ ◄──────────── │  worlds · API versions ·     │
  │ request sequence │  delivered    │  faults · error policy       │
  └──────────────────┘  responses    │  effect journal (own record) │
            │                        └──────────────────────────────┘
            ▼                                         │ before / after / effects / reads / faults
  legacy evaluator ── original outcome                ▼
            └──────────────────────────────► independent verifier ── verification record
                                                                       (effective outcome, false pass, reasons)
```

## Modules

| Path | Responsibility |
|---|---|
| `shared/verification.ts` | Types: effect journal, verification record, verdict labels. |
| `server/sandbox/acmepay.ts` | AcmePay contract, seeded worlds (`seededWorld`), API versions `2026-01`, `2026-06` (accounts rename, optional alias), `2026-09` (email field rename), fault library, effect journal. |
| `server/sandbox/custom.ts` | Bring-your-own GET contracts: task intent, fixture tables, the `skyline-weather-v1` world generator, explicit fixture gaps, read journal. |
| `server/sandbox/index.ts` | `createSandbox(scenario, options)` and the error-delivery policy (`generic_401` rewrites what the agent receives and keeps the true response). |
| `server/agent/runner.ts` | Same loop for every model; records the journal with tool sequence numbers; structured completion status (`answered`, `needs_clarification`, `impossible`). |
| `server/agent/scripted.ts` | SIMULATED policies with declared variations (`ScriptedPolicy`): retry after 5xx, answer style, hard-coded answer control, strict (no conventional-path priors). |
| `server/verify/taskSpec.ts` | Author-reviewed task specifications (zod-validated, versioned). |
| `server/verify/verify.ts` | The independent verifier. |
| `server/verify/controlled.ts` | The 17 direct controlled cases and unseen variants. |
| `server/verify/persist.ts` | Bounded, redacted storage; legacy detection; re-verification from stored evidence. |
| `server/studies/*` | Study planning, cell execution, context policies, mutation operators, compiler and tournament, reports and exports. |
| `server/api/studyRoutes.ts` | Study, verification and public demo endpoints. |
| `src/pages/AxLab.tsx`, `src/pages/StudyView.tsx`, `src/components/Verification.tsx` | Verification lab, study pages, verification panel, replay stepper. |

## Verdict semantics

- **Original outcome**: the legacy evaluator, unchanged (`PASS`, `PARTIAL`, `FAIL`, `NOT_RUN`, `INFRA_FAILURE`). The SQL CHECK constraint and the TypeScript union are untouched; no sixth outcome string exists.
- **Verification**: `VERIFIED`, `VIOLATED`, `INSUFFICIENT_EVIDENCE` (journal missing or partial, fixture gap, no verdict) or `LEGACY_UNVERIFIED` (recorded before verification, or no reviewed task specification).
- **Effective outcome**: a legacy PASS with a proven violation becomes FAIL and is marked FALSE PASS. Insufficient evidence keeps the original outcome but never counts as a verified success. The verifier is authoritative (can turn a legacy non-pass into a pass) only for answerability tasks and intent-bound custom GET tasks, and when the only failing legacy assertion is the fixed-seed answer check in another world.
- Comparisons use the effective outcome for verified attempts, the original outcome for legacy attempts (labelled), and exclude unresolved attempts. Missing evidence never becomes "No difference".

## Storage

Migration `20260101000005_verification_and_studies.sql` is additive: `effect_journals`, `verification_records` (unique per metric, evaluator version and origin), `studies`, `study_variants` (immutable by trigger), `study_cells`, `regression_fixtures`. JSON columns are size-bounded. Everything cascades from the workspace, so trial expiry and workspace deletion remove studies and evidence. Historical scores are never overwritten; re-verification writes a separate `reverification` record.

## How a task provider defines a task

A provider (built-in AcmePay or a bring-your-own GET contract) supplies:

1. **State.** The sandbox exposes `journal()`: a `before` and `after` snapshot of every entity it owns, plus every committed effect (`create` or `replay`) with its record id, sanitized fields and idempotency key, every read with its logical key, and every injected fault. A read-only contract returns empty snapshots and its reads: "nothing changed" is itself complete evidence.
2. **A task specification** (`server/verify/taskSpec.ts`): goal, allowed operations, allowed effects (`none` or `create_one` with exact fields and idempotency key), the answer relation (`record`, `effect`, `world`, `bound_response` or `literal`), an optional read binding, and an answerability label (`answerable`, `needs_clarification` with the missing discriminator, `impossible`) with a private witness.
3. **Fixtures** (custom GET): a table keyed by validated inputs, or a generator. Unsupported inputs return an explicit `fixture_gap`, attributed to the evaluation, never a silent example.
4. **Task intent** (custom GET): the path values and query predicates that make a request task-correct, with aliases and accepted defaults. It is kept apart from the scripted agent's `simInputs`, which never decide success.

## Trade-offs

- Studies are modelled above existing pairwise runs (separate `studies` / `study_cells` tables) because a 16-cell or 50-cell factorial design does not fit the base/head experiment shape. Cells store the same evidence types as metrics (calls, journal, verification).
- Studies run scripted policies and controlled cases only. Live models keep the existing confirmed run and experiment flows; extending studies to live models would need per-cell budget confirmation and was not built.
- The search in the compiler is greedy group removal. It reports "smallest verified candidate found", never a proven minimum.
- Token counts are estimates (characters / 3.6), labelled everywhere.
