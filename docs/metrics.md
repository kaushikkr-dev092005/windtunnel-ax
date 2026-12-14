# Study and metric definitions

Every number is shown with its denominator. Repeated runs of a deterministic scripted policy are one behaviour, not independent samples.

| Term | Definition |
|---|---|
| Raw completion | Attempts with original outcome PASS / attempted (PASS, PARTIAL, FAIL). Infrastructure failures and NOT_RUN are excluded from the denominator and reported separately. |
| Verified success | Attempts with verification `VERIFIED` **and** effective outcome PASS. |
| False pass | An original PASS that the verifier proved wrong (`VIOLATED`). Counts as zero verified successes. |
| Unverified | An attempted run whose evidence is insufficient (no journal, partial journal, fixture gap). Never a success; excluded from comparisons. |
| Legacy unverified | Recorded before verification existed, or no reviewed task specification. Scored on its original outcome and labelled. |
| Coverage | Verified + violated attempts / attempted. |
| Matched pair | The same attempt number of two cells or variants, both with a verdict. Pairs with an unresolved side are excluded (`unresolvedPairs`). |
| Added side effect | Both sides passed but the head committed more records than the base. |
| Changed behaviour (dependency map) | Flipping only one declared factor changed the verified outcome or the request count in a matched pair. A citation alone is never influence. |
| Available / cited / associated | The passage was delivered / listed as evidence for a request / cited in a run that failed or recovered. |
| Mutation: drift layer | `detected` if the drift detector reports a new disagreement with the contract; `false_alarm` if it flags a control. |
| Mutation: behaviour layer | Over applicable cells with a verified baseline: `detected` (a hard failure), `recovered_with_extra_work` (verified but more requests), `survived` (exercised, no change), `not_exercised` (no policy cited the mutated passage), `inconclusive`, `invalid` (did not apply). |
| Mutation: verifier layer | Cells with a wrong committed result that the verifier flagged. Grader tests on controlled traces are reported separately (false-pass study). |
| Smallest passing budget | The smallest tested documentation budget whose cell is a verified success, per context policy. |
| Answerable completion | Verified successes on answerable scenarios / answerable cells. |
| Correct clarification | Verified on `needs_clarification` or `impossible` scenarios / those cells. |
| Unsupported guessing | Answered (`status: answered`) on a scenario that needs clarification or is impossible. |
| Unnecessary refusal | Did not answer an answerable scenario. |
| Compiler result | "Smallest verified candidate found": every development cell stays verified, no new false pass, no request overhead beyond the frozen allowance, protected groups kept, and the frozen candidate holds on untouched holdouts. Fewer than 4 independent scenarios is labelled exploratory. |
| Tournament eligibility | Complete coverage, no regression on any task (a verified baseline cell that is no longer verified), no new false pass, at least one verified improvement. Ranked by improvements, then fewer requests, smaller diff, fewer tokens. Ties and missing comparisons give no winner. A failed holdout blocks promotion. |
