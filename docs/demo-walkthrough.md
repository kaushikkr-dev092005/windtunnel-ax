# Two-minute demonstration

Setup: `npm run demo:ax` (no paid keys). Every result below is computed by the sandbox and graders when you open it; nothing is hard-coded in the frontend. Recordings, scripted policies (SIMULATED) and controlled fault injections (CONTROLLED) are labelled on screen.

| Time | Where | What to show |
|---|---|---|
| 0–15 s | `/` → "Can you trust this PASS?" | The request: one $25.00 payment for `cus_003`. The original score: PASS. What actually changed: 2 records, $50.00 total, for `cus_007`. FALSE PASS. |
| 15–35 s | `/app/ax` → F01 study → "Two payments for the wrong customer" → Inspect | The failed invariants (`wrong_effect_fields`, `extra_write`). "First failed invariant" jumps to the request. Then inspect "Same-key, same-body retry": one record and one replay, verified. |
| 35–55 s | F02 study | The request grid: only Lisbon/metric/3 days passes; Paris and imperial fail even though the old grader passed all eight. The hard-coded answer passes the example world and fails w1–w3 ("fixture-dependent"). |
| 55–75 s | F04 study | Corrected endpoint, stale auth: 401 → 200 with the helpful 401, stuck at 401 with "Authentication failed." Same docs. Then both fixed: 200 first time under either wording. |
| 75–100 s | F11 tournament | The candidate that fixes lookup but renames the payments route is rejected with its smallest counterexample; the eligible winner held on the holdout. Show the compiler holdout study whose holdout blocks promotion. |
| 100–120 s | Project → PR check, or `examples/github-docs-check.yml` | The verification column in the PR report, and the conditions that block: exit 1 for a regression (or, with `--strict-verification`, a false pass or added side effect), exit 2 for incomplete evidence. Reproduce a controlled case with `npm run verify:ax`. |
