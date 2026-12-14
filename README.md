# WindTunnel AX

[Live site](https://windtunnel-ax.netlify.app) · [View recorded experiment](https://windtunnel-ax.netlify.app/x/h2rA0jiS7JU8W0mVydItScJN)

Claude Haiku 4.5 and GPT-4.1 mini each retrieved the customer in **3/3 attempts on both versions**. Correcting the endpoint reduced sandbox requests from **three to two in every matched pair**. All six pairs were evaluated. The public report opens on the edit and first differing request, with no sign-in or inference required.

[Postal lookup case study](public/case-studies/postal-lookup.html) · [Recorded local results](public/case-studies/postal-lookup-recording.json). The simulated agent made zero requests on either version. The case study includes the original Zippopotam.us passage, the proposed clarification, and the pending maintainer decision.

Adversarial documentation testing for AI coding agents. Six model families receive the same API documentation snapshot and the same integration tasks, make real requests against a deterministic API sandbox, and a deterministic evaluator checks every request against the API contract. Failures are classified, linked to documentation evidence, repaired in a versioned editor, and re-run on identical scenarios.

## Can you trust this PASS? (independent verification and controlled studies)

The original evaluator judges a task from HTTP responses and the agent's answer. It gave a perfect score to a run that created **two $25 payments for the wrong customer**. WindTunnel now also records what the sandbox actually committed (an effect journal) and checks it against an author-reviewed task specification. Both verdicts are kept: a legacy pass that the committed state disproves is shown as **FALSE PASS** and counts as zero verified successes.

```bash
npm run verify:ax      # offline: 17 controlled cases + 16 scripted cells; exit 0 / 1 failed control / 2 incomplete
npm run demo:ax        # seeds every controlled study and prints the URLs (no keys, no provider calls)
WT_PG_ADMIN_URL=postgres://postgres:postgres@127.0.0.1:55432/postgres npm run test:postgres   # every suite on a disposable PostgreSQL
```

Then open `/app/ax`. Eleven features, all SIMULATED (scripted policies) or CONTROLLED (fixed request sequences) in the in-process sandbox:

| | Feature | Question |
|---|---|---|
| F01 | False Pass Detector | Did a successful-looking answer conceal an incorrect operation? |
| F02 | Counterfactual Sandbox | Did the agent solve the task or copy one example? (seeded worlds, task intent, fixture tables) |
| F03 | Silent Failure Simulator | Lost acknowledgements, synthetic 200s, duplicate and partial writes, stale reads |
| F04 | Documentation Dependency Map | The 16-cell endpoint × auth × 401 wording × policy experiment |
| F05 | Agent Confusion Replay | Step through requests, delivered vs true responses, committed effects and failed invariants |
| F06 | Documentation Mutation Testing | Drift detector, behaviour and verifier layers with denominators |
| F07 | Context Budget Simulator | Full, prefix, ranked and heading-aware context at 512 to 4,096 estimated tokens |
| F08 | API Migration Time Machine | Old/new docs × old/new API, with and without a compatibility alias |
| F09 | Impossible Task Detection | Answer, ask for the missing input, or say the task is impossible |
| F10 | Minimum Documentation Compiler | Smallest verified candidate found, frozen and checked on holdouts |
| F11 | Repair Tournament | Candidate edits ranked by safety, then requests, diff size and tokens; human acceptance only |

Read: [architecture](docs/architecture-ax.md) · [operator guide and API](docs/operator-guide.md) · [metric definitions](docs/metrics.md) · [two-minute demo](docs/demo-walkthrough.md) · [example export](docs/example-export.md) · [implementation status](docs/implementation-status.md). These are controlled observations of scripted policies, not error rates of live models.
## Website demo

[![WindTunnel AX homepage with links to the six recorded comparisons and the free scripted trial](docs/images/homepage.png)](https://windtunnel-ax.netlify.app)

<details>
<summary>See the first differing request and the weather contract workspace</summary>

**Recorded comparison.** On Claude’s first attempt, the original endpoint returned 404. The corrected path reached the customer endpoint immediately. After correcting the auth header, both attempts finished successfully.

[![Claude’s side-by-side traces showing GET /v1/clients/cus_007 and GET /v1/customers/cus_007, with three requests on the original and two on the replacement](docs/images/recorded-comparison.png)](https://windtunnel-ax.netlify.app/x/h2rA0jiS7JU8W0mVydItScJN)

**Bring your API.** Loading the weather example fills the contract and task. The overview shows the selected forecast endpoint and the answer fields the sandbox will check.

[![Weather contract workspace showing the OpenAPI editor and the test overview for a three-day Lisbon forecast](docs/images/weather-contract.png)](https://windtunnel-ax.netlify.app/app/contract)

</details>

## Local setup

Install Git and Node.js with npm. The project has been tested with Node.js 26. From a terminal, run:

```bash
git clone https://github.com/kaushikkr-dev092005/windtunnel-ax.git
cd windtunnel-ax
npm ci
npm run dev
```

Open the local URL printed by Vite (usually [localhost:5173](http://localhost:5173)). The scripted demo runs locally without provider keys or a linked Netlify account. On Windows PowerShell, use `npm.cmd` if script execution is restricted.

**Run your first comparison**

1. On the homepage, choose **Try your own edit** to open a private copy of the sample documentation.
2. Keep the suggested customer-endpoint fix or edit it, then choose **Run both agents on both versions**.
3. Open **Show me where they diverged** to compare the requests and responses. Each scripted agent runs three attempts on each version.

To try your own contract, open [Bring your API](http://localhost:5173/app/contract), choose **Load weather example**, then **Create project with this contract**. Choose **Run an evaluation** when you’re ready to test it.

**Verify the installation**

```bash
npm test                       # Unit and integration tests
npm run build                  # Type-check and create the production build
npx playwright install chromium
npm run test:e2e               # Browser workflows
```

With the dev server running, `npm run smoke` exercises the scripted evaluation, repair and comparison over HTTP. See [Netlify setup](#netlify-setup) for deployment and live model configuration.

## What is real and what is not

| Label | Meaning |
|---|---|
| **LIVE** | Real model inference through Netlify AI Gateway. Only appears when provider credentials are present. |
| **SIMULATED** | The built-in scripted "doc-follower": a fixed policy that follows documented values literally. **Not a language model.** Its sandbox requests and responses are real; it exists so the whole pipeline works without credentials. |
| **DEMO** | The fictional *AcmePay Sandbox API* sample project with deliberately flawed documentation. |

Models without credentials are shown as **unavailable** and recorded as `NOT_RUN`. They are never counted as successes and never simulated. Provider/timeouts/rate-limit failures are `INFRA_FAILURE` and excluded from the success rate.

## Netlify setup

- **Deploy**: `netlify.toml` builds with `npm run build` and publishes `dist`. The API is one function, `netlify/functions/api.mts`, at `/api/*`. The production CSP is written to `dist/_headers` by a Vite plugin.
- **Database**: Netlify Database (Postgres). Migrations are in `netlify/database/migrations` and are applied by the platform before a deploy is published and on every deploy preview. Deploy previews get their own database branch, as documented by Netlify. Documentation versions are **application-level immutable rows** (enforced by triggers) and are independent of database branches: editing documentation never creates a branch.
- **AI Gateway**: On a deployed site that has had one production deploy, Netlify injects `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `GEMINI_API_KEY`, `OPENROUTER_API_KEY` and the matching base URLs. The adapters use the official SDKs, which read them. Claude uses `@anthropic-ai/sdk`, GPT uses `openai`, Gemini uses `@google/genai`, and DeepSeek, Kimi and Qwen use the `openai` SDK against OpenRouter model IDs. Nothing is read from the browser.
- **Required on production**: set `WT_ADMIN_TOKEN`. Without it, state-changing requests are refused (503 `ADMIN_TOKEN_REQUIRED`) so a public URL cannot spend your credits. Enter the token in **Settings** (kept in `sessionStorage` only). `WT_ALLOW_OPEN_API=1` overrides this for a private demo.
- See `.env.example` for model ID overrides (`WT_MODEL_<FAMILY>`), `WT_DISABLE_MODELS`, and `WT_PRICING_JSON`.

Default model IDs (`claude-sonnet-4-6`, `gpt-4.1`, `gemini-3.5-flash`, `deepseek/deepseek-v4-flash`, `moonshotai/kimi-k2.6`, `qwen/qwen3-235b-a22b-2507`) were listed in the [AI Gateway catalogue](https://docs.netlify.com/build/ai-gateway/overview/) when this was built. Availability is never assumed: **Settings → Verify live** makes one tiny call per configured model, and run creation records every unavailable model as such.

### Local development

`npm run dev` runs Vite with `@netlify/vite-plugin` (environment variables, AI Gateway and **Netlify Database emulation**; link a site with `npx netlify init` to inherit its variables and gateway keys). `/api/*` is served in-process by the same `handleApi` as the production function, because the functions emulator re-bundled on every request (7 to 17 s each) on the development machine. `npm run dev:netlify` uses the Netlify CLI emulator instead. With no `NETLIFY_DB_URL`, the app uses PGlite (real Postgres compiled to WASM) in `.data/`, and says so in Settings.

## Architecture

```
shared/types.ts             types shared by browser and server
server/
  ingest/                   URL/file/paste input, Markdown+llms.txt parser, OpenAPI parser (passages with stable ids + line ranges)
  security/                 SSRF-safe fetch (pinned IPs, per-hop validation), secret redaction
  sandbox/                  AcmePay reference API (real validation), scenarios, controlled HTTP tool executor
  models/                   provider-independent adapter interface, 4 SDK adapters, registry + availability
  agent/                    one agent loop for every model; scripted SIMULATED agent
  eval/                     deterministic evaluator, drift detector (docs vs contract), attribution
  repair/                   deterministic patch generation/application
  services/                 documentation versions, runs/units, heatmap/compare read models
  api/                      router, auth boundary, rate limiting, SSE
  db/                       Netlify Database / Postgres / PGlite client, transactions, migrations
netlify/functions/api.mts   thin function wrapper
src/                        React + Tailwind UI
```

### Key decisions

- **Deterministic truth.** Pass/fail comes from sandbox responses and ground truth derived from the sandbox seed. No LLM judges success. Task-level assertions decide the outcome (`PASS` / `PARTIAL` / `FAIL`); grounding assertions (citations, declared assumptions) only produce diagnostic findings.
- **Documentation attribution needs evidence.** A *drift detector* compares what the documentation says (extracted with passage/line evidence) with the reference contract: stale, ambiguous or missing facts. A failure is attributed to documentation (`DOC_DEFECT`, with `STALE_DOCUMENTATION` or `DOCUMENTATION_AMBIGUITY` as root cause) only when a drift item matches it. Otherwise it is `MODEL_BEHAVIOR`, or `EVALUATION_UNCERTAINTY` when most models fail without any detected drift. Confidence rises with the number of distinct models failing the same signal. Infrastructure failures are never attributed to anyone.
- **Independence.** Each (model, scenario) unit gets a fresh sandbox session and conversation; nothing is shared. Unit order is shuffled per scenario with a seed derived from the run id and stored.
- **Execution model.** The browser fans out one streaming `POST /api/runs/:id/execute` per unit (concurrency from run limits). A unit is claimed atomically (`PENDING→RUNNING`), so duplicates are rejected with 409, each unit is bounded by the timeout, and tool calls are persisted as they happen. Units that never report back are marked `INFRA_FAILURE` (`UNIT_LOST`) so runs cannot hang. This fits function time limits and survives a closed tab (resume continues pending units).
- **Reproducibility.** A run stores the documentation version, scenario set hash, sandbox fixture hash, limits and model config. The compare screen refuses to call runs comparable when scenario or fixture hashes differ and warns on model/config differences. Success rate is `PASS / attempted`, where attempted excludes infra failures and unavailable models.
- **Cost control.** Runs are created by explicit action; live models need an explicit confirmation of the estimate; limits cap turns, requests, tokens, timeout, retries, concurrency and scenarios; cancel is supported; nothing reruns after a doc edit. Cost is only shown when pricing is supplied (`WT_PRICING_JSON`); the Gateway bills in credits and rates are not guessed.
- **Safety.** Model output is data for one HTTP tool; it is never executed. Agents can only reach `sandbox.acmepay.dev`, which is resolved in-process. Secrets are redacted in traces and logs. Zod validates request bodies, SQL is parameterised, bodies are size-limited, per-route rate limits apply (best effort, per function instance), and edits and evaluation launches are written to `audit_log`.

### Planted defects in the demo documentation

Incorrect auth header (`X-API-Key`), ambiguous required field (`currency` "Recommended"), misleading pagination (`page`/`per_page`), and an outdated endpoint (`/v1/clients/{id}`). It also lacks `Retry-After` handling and 422 documentation. The scripted agent scores 3 of 6 before repair and 6 of 6 after accepting the generated patches. These numbers come from persisted runs, not from fixtures.

## Experiments: test one sentence, share it, bring your own API

**Test this sentence** (`/app/p/:id/experiment/new`). Start from the stale customer endpoint already in the AcmePay docs (detected automatically), edit one replacement, pick up to two models and 1 to 5 attempts, and run. The task, sandbox fixtures, model IDs and limits are held fixed: the replacement is stored as a new immutable documentation version and each variant runs through the same engine. The result page shows the changed lines, "2 of 3 attempts" style counts, and a **Show me where they diverged** button that aligns the two traces up to the first differing request (path, query, headers or body), shows both responses, and says whether each agent completed the task. Outcomes that match but cost a different number of requests are reported ("1.0 fewer request/attempt"), and an edit that changes nothing is reported as **No difference**, with how many attempt pairs had identical traces.

When task completion is equal, the headline is chosen from the request counts of the matched attempt pairs instead of from completion alone. For example: *Both models still passed. The edit removed one failed request in all six comparisons.* (failed request = an API response with status 400 or above; `efficiencyHeadline` in `shared/experiment.ts`). It says "This edit made no measurable difference" only when the request sequences really are identical.

**Test the next suspect.** A finished experiment offers *Test the next suspect*: it reopens the builder on the edited documentation with the same models, task and attempts, and proposes the next detected defect (a stale endpoint first, then the authentication text, changing only the authentication instructions and their example). Running the two in sequence shows how a team uses WindTunnel twice: first to find wasted work, then to test the next explanation. `tests/followup.test.ts` does exactly this with the scripted agents. A live version uses billable models, so it is run from the lab after ticking the billing confirmation; it has not been run for this repository, so no live outcome is claimed here.

**Shareable, replayable link.** After an experiment finishes, **Create public link** publishes `/x/<token>`, backed by Netlify Database. The page is read-only, opens on the changed sentence and the two traces, and needs no admin token (`/api/public/*` is the only unauthenticated surface besides health and the sandbox). Recorded results are labelled with model ID, timestamp and attempt count, and they are never overwritten. **Run again** is separately budgeted: each experiment has a replay budget set by its author (0 to 10), a site-wide daily cap (`WT_PUBLIC_REPLAYS_PER_DAY`, default 20), pinned model IDs (a changed model ID refuses the replay instead of silently mixing results), and visitors can only execute units of replay runs. Replays add attempts (3 → 4 of 4) instead of replacing the recorded ones. Unpublishing revokes the link.

**Try your own edit (public, free, Simulated).** `/try` gives each visitor an isolated copy of the sample documentation (a private workspace behind an unguessable token, deleted after 24 hours), opens on the editable sentence, and runs the two scripted agents against the old and new text. It needs no admin token because it lives under `/api/public/trials`, and it cannot reach a paid model: the models, task, attempt count and replay budget are fixed on the server, and only the replacement text comes from the visitor. Limits: 4 new trials per minute per client, `WT_PUBLIC_TRIALS_PER_DAY` (default 300) per day, 5 experiments per trial. The landing page and the recorded experiment link to it (*Try your own edit with the scripted agents*).

**Bring your own API contract** (`/app/contract`). Provide an OpenAPI file and a documentation snippet, select one GET operation, give an example response and define the task and answer fields (paths into the example response). Agents run against a local sandbox that validates path, query parameters (unknown, required, enum, type, range), required headers and authentication (API key in header or query, or bearer) against your operation, and answers are checked against values from your example. The OpenAPI file is the ground truth and is never shown to agents. Findings and drift are computed against **your** contract: documentation with no contract attached now yields no findings and cannot be run (previously it was compared against the AcmePay contract, producing unrelated findings). A second demo API, "Skyline Weather", is included (`Load the weather example`).

**Documentation PR check** (`/app/p/:id/pr-check`, `public/pr-check.mjs` served at `/pr-check.mjs`, `examples/github-docs-check.yml`). Paste a unified diff; it is applied to a documentation version (rejected if it does not apply cleanly), and the same tasks run on both texts. The report lists changed lines, each task's verdict (regressed, improved, no difference), whether the task touched a changed line (via the passages its requests cited), and links to the traces. `Load example PR` applies a bundled diff that fixes the stale customer endpoint (recovery) and renames `/v1/payments` to `/v1/payment` (regression). The CLI exits 1 for an observed regression, 2 when it cannot evaluate every requested pair or finish the check, and 0 for a fully evaluated run without regressions. Regression takes precedence when both conditions occur. There is no GitHub App or webhook; CI calls the API with an admin token.

The CLI resolves its tasks from the documentation version you name (`GET /api/versions/:id/scenarios`): the AcmePay set for the sample project, or the one task of a bring-your-own-contract project. It no longer reads the global AcmePay list, which a custom project rejects. The example workflow downloads the script from your own site and checks it against a pinned SHA-256 (no third-party URL, no placeholder). `tests/prcheck.test.ts` runs the workflow's check step as written against the Skyline Weather project over real HTTP with an admin token set (`examples/weather-docs-pr.diff`: exit 0; the reverse change: exit 1; a version without a contract: exit 2).

Two scripted agents (always labelled SIMULATED, never AI models) make all of this usable without credentials: the *doc-follower* follows the docs literally, and the *doc-explorer* additionally retries a stale `/clients` path with `/customers`. The latter exists to show one agent following a stale example while another recovers.

### Experiment limits
- A "sentence" is a span of at most 40 lines; the replacement is one editable text.
- Bring-your-own-contract supports one GET operation per project and one task. Request bodies, pagination for custom contracts, and rate limits are not modelled.
## Landing page

`/` is a separate, light design (white card on a halftone backdrop, grey diagram panel, workflow section, honest scope, features, CTA). The in-app screens keep the dark lab theme. Design tokens are the CSS variables on `.lp` in `src/landing/landing.css` (accent orange `#e8830a`, text orange `#b35f00` for contrast on white). Fonts are self-hosted (`@fontsource*`) because the production CSP is `default-src 'self'`. The "Works with" strip lists integrations, not customers, and every number on the page is a product fact or comes from `/api/dashboard`. Motion respects `prefers-reduced-motion`. Lighthouse was not measured.
## Testing

- `tests/unit.test.ts`: parsers, SSRF, sandbox, evaluator taxonomy, drift, patches, retry and error normalisation.
- `tests/integration.test.ts`: migrations, immutability triggers, transactions, orchestration under provider auth/rate-limit/timeout failures, partial completion, duplicate requests, cancellation (before and mid-flight), lost units, API boundary, failed database connection.
- `tests/e2e.api.test.ts`: full API workflow on real Postgres.
- `tests/browser/workflow.spec.ts`: the ten-step workflow through the real UI.
- `tests/experiments.test.ts`, `tests/contracts.test.ts`: sentence experiments, public link and replay budget, divergence alignment, weather contract, PR checks.
- `tests/verify.test.ts`, `tests/studies.test.ts`, `tests/browser/ax.spec.ts`: independent verification (17 controlled cases, unseen variants, faults, replay alignment, redaction, `verify:ax` exit codes), all controlled studies through the API, determinism, caching, concurrency, cancellation, migrations, and the verification lab in a browser.
- `tests/trials.test.ts`, `tests/browser/try.spec.ts`: the public Simulated trial (isolation, caps, expiry, no admin token).
- `tests/prcheck.test.ts`, `tests/followup.test.ts`: the CI check on a custom contract and the two-step endpoint-then-auth experiment.
- `tests/browser/features.spec.ts`: sentence experiment, divergence view, public link in a fresh browser context, replay, weather contract and PR check through the real UI.
- `tests/live`: opt-in billable provider checks.

## Limits and what remains

- **Contracts.** Execution targets either the built-in AcmePay contract or one user-supplied GET operation (see above). Generating a full sandbox from an arbitrary OpenAPI spec (POST bodies, pagination, rate limits), and permitting user-configured external test environments (with authorization safeguards), are not implemented.
- **Model-assisted patch rewriting and the optional LLM "ambiguity explainer" are not implemented.** Patches are deterministic. The deterministic evaluator remains the only source of truth either way.
- Netlify function time limits for the Request/Response function style were not verified in documentation; the per-unit timeout is configurable (default 45 s). Rate limiting and the sandbox session cache are per function instance.
- The scripted agent stays labelled SIMULATED everywhere; its tokens and cost are reported as `n/a`.
