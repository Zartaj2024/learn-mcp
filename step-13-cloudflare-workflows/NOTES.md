https://learn-mcp-step-13.learn-mcp-step12.workers.dev/mcp

# Step 13: Durable Jobs with Cloudflare Workflows

**Status:** deployed + verified live in claude.ai and ChatGPT; `claude.png` and `chatgpt.png` captured.

## Infrastructure

- Worker: `learn-mcp-step-13`
- Live `/mcp`: `https://learn-mcp-step-13.learn-mcp-step12.workers.dev/mcp`
- Health: `https://learn-mcp-step-13.learn-mcp-step12.workers.dev/health` returns `ok`.
- Cloudflare account: second Free account (the first reached its D1 and Hyperdrive limits); the original Steps 1–12 resources are untouched.
- D1: `learn-mcp-step-13-auth` + Better Auth migration.
- KV: `learn-mcp-step-13-settings`.
- Hyperdrive: `learn-mcp-step-13`, query caching disabled, shared only; no `HYPERDRIVE_ENTERPRISE`.
- Workflow: `generate_sales_report` (binding `SALES_REPORT`), class `SalesReportWorkflow`.
- Queues: `learn-mcp-step-13-order-imports` + `learn-mcp-step-13-order-imports-dlq` (consumer settings carried over from the copy of Step 12; report runs do not go through a queue).
- Neon: shared `proud-firefly`, branch `step-13`, created from `step-12`; migrations through `db/migrations/0010_reports.sql` applied.

## What changed

- `SalesReportWorkflow` is a Cloudflare Workflow (`WorkflowEntrypoint`) that runs named steps: `mark-running`, `read-monthly-totals`, `read-top-products`, `read-top-customers`, `read-orders-in-pages`, `save-report`, then `wait-for-approval` via `step.waitForEvent`, then `recheck-authority`, then `publish-report`.
- Every finished step is saved by the engine, failed steps retry with `retries: { limit: 3, delay: "10 seconds", backoff: "exponential" }`, and the run resumes from the last finished step after a crash or redeploy.
- The only write before approval is `save-report`, an upsert keyed by `(org_id, run_id)`, so a retried step rewrites the same row instead of duplicating a report.
- `start_sales_report` creates the run (`rpt-<uuid>`) and inserts the `queued` row, then starts the Workflow with the tenant envelope as params and returns the run ID straight away. It takes only an optional `year`.
- `get_report_status` takes a run ID and returns the status, current step, summary, refusal/error reason, `publishedAt` and `canApprove`, all inside the caller's tenant transaction.
- `approve_report` sends the `report-approved` event to the run and marks it `approved`; only an admin or owner may approve, and only a run of the signed-in company.
- While the run waits, the instance hibernates with no CPU cost until the approval event arrives or the 7-day timeout ends the wait.
- Before publishing, the workflow re-checks authority (approver must still be admin/owner, starter must still be a member); if the right is gone it ends the run as `refused` with a clear reason.
- `db/migrations/0010_reports.sql` adds `sales.reports` (org-scoped, RLS, grants) with status, current step, summary, approver, decision and refusal/error/publish timestamps.

## Local verification

- `npm run typecheck`: passed.
- Full sequential test suite `node node_modules/vitest/vitest.mjs run --no-file-parallelism`: **76 tests across 8 files passed**.
- New Workflow tests: step sequencing, saved-step resume, retry-safe upsert, page reads, summary build, approval wait + timeout, authority re-check, refusal, publish, tenant isolation and forbidden tool inputs.
- Deployed version checks: `/health=200 ok`; unauthenticated `/mcp=401` with `WWW-Authenticate`; OAuth protected-resource and authorization-server metadata `200`; `client_id_metadata_document_supported=true`; Workflow `generate_sales_report` / `SalesReportWorkflow` visible in `wrangler workflows list`.

## Client verification

### claude.ai

Connected **Learn MCP Step 13** custom connector `https://learn-mcp-step-13.learn-mcp-step12.workers.dev/mcp` with OAuth. Because claude.ai Free allows one custom connector, the Step 11 connector was temporarily removed, the Step 13 connector added, OAuth completed, then the Step 11 connector restored under its original name and URL (restored `Connected`, all 21 tools).

Prompt: `@Learn MCP Step 13 Call start_sales_report with year 2025. Show the returned runId. Then call get_report_status with that runId until the status is awaiting_approval, and show the status, currentStep and totals. Then call approve_report with the same runId, and call get_report_status again to confirm the final status.`

Result: `start_sales_report` started; the run moved `running` → `awaiting_approval` at step `wait-for-approval`; `approve_report` accepted; final `get_report_status` returned `published`. Totals from the published summary: revenue `6634.50`, 14 orders, top product `Laptop`.

`claude.png` saved in this folder: the Claude transcript only, no private chat. The cropped image was checked with Windows OCR, which read the run ID, the status transitions and the final published totals.

### ChatGPT

Added **Learn MCP Step 13** as a custom MCP server (**Settings → Plugins → Add → Add custom MCP server**) with OAuth, kept the existing Step 10 connector active, OAuth completed, tool list refreshed, then tested in a new chat.

Same prompt and same expected flow.

Result: `start_sales_report` started (run `rpt-5530d7b2-f05d-4d19-8c23-3461b12bcd04`); status moved to `awaiting_approval`; approval accepted; final status `published`, published at `2026-12-09T05:21:20.871Z`, revenue `6634.50`, 14 orders, top product `Laptop`.

`chatgpt.png` saved in this folder: the ChatGPT transcript only, no sidebar or account details. The cropped image was checked with Windows OCR.

## Tenant isolation and authority at run time

- Every Workflow run carries the tenant envelope (`orgId`, `userId`, `requestId`) from the verified token, and the Workflow resolves its database through the tenant router with row-level security per transaction.
- `get_report_status` and `approve_report` only ever look a run up inside the caller's company (`org_id = $1 AND run_id = $2`), so another company's run ID is indistinguishable from a missing one.
- Cross-tenant tests pass: `get_report_status` refuses another company's run, and `approve_report` refuses another company's run.
- Authority is re-checked at run time. Live test: the signed-in user was demoted from `admin` to `member`, a new report run was started, it reached `awaiting_approval`, and `approve_report` was refused with "Only an admin or owner of this company can approve a report.". The report was **not** published and the run stayed `awaiting_approval`.

## Cloudflare Workflows dashboard

Open the second Cloudflare account → **Workers & Pages → Workflows**. Inspect the `generate_sales_report` instance, its steps, retries and the sleeping `wait-for-approval` state.

## Database inspection

- `sales.reports` on the `step-13` Neon branch: `org_id`, `run_id`, `user_id`, `year`, `status`, `current_step`, `summary`, `approver_id`, `decided_at`, `refusal_reason`, `error_reason`, `published_at`, `updated_at`.
- Statuses: `queued`, `running`, `awaiting_approval`, `approved`, `published`, `refused`, `failed`.

## Blocked / remaining

1. Nothing is blocked. The Workflow runs, waits, approves and publishes, and the demotion was refused.
2. `claude.png` and `chatgpt.png` were verified with Windows OCR (text read back correctly); this model cannot inspect image pixels directly.
3. After this commit is pushed and tagged: update the submission form and start Step 14.
4. Step 11 connector restored in claude.ai; re-check `list_orders` output when claude.ai Free usage resets if needed.
5. No schema, tag, generated output, or `.dev.vars` secret committed.

What I learned: durable execution saves each finished step's result, so a resumed run skips finished steps and retries only failed ones, while an approval can wait for a person without burning CPU.

What was hard and how I got past it: the first client runs looked like the model was waiting forever, because the run was correctly parked in `awaiting_approval`; the fix was to let the model poll with `get_report_status` and approve with `approve_report` instead of holding one tool call open.

What I will learn next on my own: how step 14 puts the standard MCP Tasks extension on top of this Workflow.
