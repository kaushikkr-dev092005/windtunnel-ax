# Operator guide: verification and controlled studies

All endpoints below sit behind the same authorization boundary as the rest of `/api` (an admin token on production, open in local mode), except `GET /api/public/demo/false-pass`.

## Run it locally (no keys)

```bash
npm ci
npm run dev            # http://localhost:5173, PGlite database in .data/pglite
npm run demo:ax        # starts the dev server if needed, seeds every controlled study, prints the URLs
npm run verify:ax      # offline: 17 direct cases + 16-cell matrix, exit 0/1/2
npm run verify:ax -- --json
```

Open `/app/ax` (Verification lab). The landing page section "Can you trust this PASS?" calls the public demo endpoint.

## Endpoints

| Method and path | Purpose | Status codes |
|---|---|---|
| `POST /api/studies/plan` `{kind, params}` | Preview: cells, upper bound, provider calls (always 0), max sandbox requests, storage bound, price ($0), exclusions. Creates nothing. | 200, 400 |
| `POST /api/studies` `{workspaceId, kind, params?, title?, idempotencyKey?}` | Create a study idempotently. Over-budget plans (more than 400 cells) are rejected. Trials cannot create studies. | 201, 200 (reused), 403, 404, 413 |
| `GET /api/studies?workspaceId=` | List. | 200 |
| `GET /api/studies/:id` | Report, outcome, comparability check, progress. | 200, 404 |
| `POST /api/studies/:id/execute` `{max?, cellKey?}` | Execute or resume up to `max` pending cells (atomic claims; safe from several clients). | 200, 409 (cancelled) |
| `POST /api/studies/:id/cancel` | Cancel; pending cells become NOT_RUN. | 200, 409 |
| `GET /api/studies/:id/cells/:key` | Full evidence for one cell (calls, journal, verification, context manifest, passages). | 200, 404 |
| `GET /api/studies/:id/report.md`, `report.json` | Sanitized exports. | 200 |
| `POST /api/studies/:id/accept` `{mode: "version" \| "patch"}` | Human review of a promoted tournament winner. `version` rechecks the base hash and creates a new immutable documentation version. | 201, 200, 409 |
| `POST /api/studies/:id/fixtures` `{variant}` | Save a surviving mutation or counterexample as a regression fixture. | 201 |
| `GET /api/workspaces/:id/fixtures`, `PATCH /api/fixtures/:id` | List and edit regression fixtures. | 200, 404 |
| `GET /api/metrics/:id/verification` | Verification record and effect journal of an ordinary run. | 200 |
| `POST /api/metrics/:id/reverify` | Recompute from stored evidence only. Never re-runs the agent. | 200 |
| `POST /api/ax/demo/seed` | Create and run every demo study (idempotent). | 201 |
| `GET /api/public/demo/false-pass` | Public, read-only: two controlled cases computed on request. Writes nothing. | 200 |

Example:

```bash
curl -s -X POST localhost:5173/api/studies/plan -H 'content-type: application/json' -d '{"kind":"context","params":{"budgets":[256,512]}}'
# {"kind":"context","estimate":{"cells":9,"upperBoundCells":9,"providerCalls":0,"maxRequests":90,...}}
```

Study kinds and their main parameters: `false_pass` (`includeVariants`), `counterfactual`, `fault`, `dependency`, `mutation` (`seed`, `operators`), `context` (`budgets`), `migration`, `answerability`, `compile` (`dev`, `holdout`, `policies`, `pins`, `autoProtect`, `maxTokens`, `maxRequestOverhead`, `maxCandidates`, `content`), `tournament` (`dev`, `holdout`, `policies`, `candidates`, `manual`, `baseVersionId`, `simulateMissing`).

## PR check

`public/pr-check.mjs` keeps its exit behaviour (0 acceptable, 1 regression, 2 incomplete). `--strict-verification` adds: exit 1 for a head-side false pass or an added side effect, exit 2 when a head attempt is unverifiable. Failure takes precedence. The workflow example pins the script by SHA-256; regenerate the pin when the script changes:

```bash
curl -fsSL "$WT_URL/pr-check.mjs" | sha256sum
```

## Limits and retention

- Studies run only SIMULATED scripted policies and CONTROLLED cases in the in-process sandbox. There is no live-model study mode.
- At most 400 cells per study, 40 calls stored per cell, 200 rows per journal list (truncation marks the journal PARTIAL), size-bounded JSON columns.
- Studies, cells, variants and fixtures are deleted with their workspace (visitor trials expire after 24 hours and cannot create studies).
- Secrets are redacted before storage: standard and custom auth header names, credential query parameters, sandbox keys.
