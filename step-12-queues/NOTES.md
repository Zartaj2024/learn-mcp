https://learn-mcp-step-12.learn-mcp-step12.workers.dev/mcp

# Step 12: Background Work with Queues

**Status:** deployed + verified live in claude.ai and ChatGPT; `claude.png` and `chatgpt.png` captured. Step 11 connector restored in claude.ai.

## Infrastructure

- Worker: `learn-mcp-step-12`
- Live `/mcp`: `https://learn-mcp-step-12.learn-mcp-step12.workers.dev/mcp`
- Health: `https://learn-mcp-step-12.learn-mcp-step12.workers.dev/health` returns `ok`.
- Cloudflare account: separate Free account; original Steps 1–11 resources untouched.
- D1: `learn-mcp-step-12-auth` + Better Auth migration.
- KV: `learn-mcp-step-12-settings`.
- Hyperdrive: `learn-mcp-step-12`, query caching disabled, shared only; no `HYPERDRIVE_ENTERPRISE`.
- Queue: `learn-mcp-step-12-order-imports`; producer `ORDER_IMPORTS`.
- Dead-letter queue: `learn-mcp-step-12-order-imports-dlq`.
- Queue consumer settings: `max_batch_size=5`, `max_batch_timeout=5`, `max_retries=3`, `dead_letter_queue=learn-mcp-step-12-order-imports-dlq`; DLQ `max_retries=0`.
- Neon: shared `proud-firefly`, branch `step-12`, created from `step-11`; migration `db/migrations/0009_imports.sql` applied.
- Connector: `app_connector`, no `BYPASSRLS`; secrets remain only in Cloudflare / git-ignored `.dev.vars`; committed placeholders only in `.dev.vars.example`.

## What changed

- `bulk_import_orders` accepts only `csv`. Required CSV columns: `customer_id`, `order_date`, `product_id`, `quantity`. Extra columns are ignored. No tool, resource, or prompt accepts `org_id`, `user_id`, `orgId`, `userId`, `company`, or `user`.
- Limits: header check; UTF-8 size check `MAX_CSV_BYTES=512 KiB`; `MAX_ROWS=5000`; `BATCH_SIZE=50`; per-message + `sendBatch()` safety checks. A size error returns recoverable text, not a silent truncation.
- CSV parsing handles quoted fields. Consumer checks `customer_id`, `order_date` (real `YYYY-MM-DD`), `product_id`, integer `quantity` 1–1000. Bad rows are `failed` with reasons; they do not retry. Transient errors retry. `order_date`, `quantity`, `customer_id`, `product_id`, tenant, permission, or import scope cannot be overridden by CSV extra columns.
- Each Queue message has `envelope: { orgId, userId, requestId }`, `import_id`, and `rows` with `row_number` + raw required fields. `orgId`, `userId`, and `requestId` come from verified server context, never CSV or tool input.
- Producer creates `sales.imports` + `sales.import_rows`, returns `import_id`, `total_rows`, `batches_sent`, and answers without doing imports inline. Batch size 50; chunks respect Cloudflare per-message and per-`sendBatch()` limits.
- `sales.imports` tracks `total_rows`, `rows_done`, `rows_failed`, `status`, `refused_reason`, `user_id`, timestamps. `sales.import_rows` tracks `row_number`, `status`, `reason`, `order_id`. Primary keys are `(org_id, import_id)` and `(org_id, import_id, row_number)`.
- Consumer re-checks `org_id`, `import_id`, `user_id`, current D1 membership + allowed role (`member`, `admin`, `owner`) immediately before writes, including per consequential row. It checks `sales.customers`, `sales.products`, and `sales.orders` inside the tenant transaction. Shared vs dedicated routing uses Step 7 `tenantDb`; row-level security `USING` + `WITH CHECK` + `FORCE` applies; cross-company reads/writes fail closed.
- Consumer re-checks `sales.imports` belongs to company + starting user. It never trusts CSV `org_id`, `user_id`, `company`, or `orgId`. Removal/demotion marks import `refused`, reason recorded, pending rows `failed`, no remaining writes; `refused` / `finished` retries stop. Already-written rows are not rolled back; nothing new is written after revocation.
- Order id is deterministic `ORD-imp-<import_id>-<row_number>`. Order + order item + `sales.import_rows` update happen in one tenant transaction. `ON CONFLICT (org_id, order_id) DO NOTHING`, per-row `status='pending'`, and order-item insertion only when order insertion succeeds make retries + concurrent duplicates safe. Idempotency key is `(org_id, import_id, row_number)`; order key is `(org_id, order_id)`.
- Counters recompute `rows_done`, `rows_failed`, `rows_pending`, `finished`, `status`. `get_import_status` returns only signed-in company + user imports, optional `import_id`, at most 20 imports, at most 50 `failed_rows`, `failed_rows_omitted`, failed `row_number` + exact `reason`, `finished`. Text summary includes failed rows. No failure means no per-row failure.
- `refused` includes `user mismatch`, `user not permitted to import orders`. Row-level failures include invalid date/quantity/required fields, `customer not found.`, `product not found.`, constraint/foreign-key failures. `retries exhausted; message sent to dead-letter queue` comes from DLQ.
- DLQ consumer verifies company + user + import, marks only `pending` rows `failed`, recomputes status; no pending import hangs. It cannot touch another company/user. Invalid poison is acked or sent through DLQ; pending rows are marked failed when row numbers are known; nothing is inserted on invalid rows.
- Runtime authority tests: removal OR demotion mid-import refuses remaining batches; no permission verification fails closed; wrong user/company cannot mutate; permission re-check happens again immediately before insertion. Cross-tenant unit + copied tenancy suites pass. Live check on real Neon for the test import: `inExpectedOrg=2`, `inOrgOther=0`. Connector-role check as `app_connector`, `bypassRls=false`: `inExpectedOrg=2`, `inOrgOther=0`, `noTenant=0`. CSV `org-other`, `user-other`, `company`, `org_id`, `user_id` could not redirect tenant.
- Tool annotations: `bulk_import_orders` `readOnlyHint=false`, `destructiveHint=false`, `idempotentHint=false`, `openWorldHint=false`; `get_import_status` `readOnlyHint=true`, `destructiveHint=false`, `idempotentHint=true`, `openWorldHint=false`.

## Local verification

- `npm run typecheck`: passed.
- Full sequential test suite `node node_modules/vitest/vitest.mjs run --no-file-parallelism`: **66 tests across 7 files passed**.
- New Queue tests: CSV + size/header checks; 50-row batching + chunking; tenant envelope; bad rows; unknown customer/product; invalid dates; invalid quantity; per-row status; retry + concurrent `ON CONFLICT`; cross-company; forbidden `org_id` / `user_id`; runtime revocation; DLQ; `get_import_status`; no forbidden tool inputs.
- Deployed version checks: `/health=200 ok`; unauthenticated `/mcp` `401` + `WWW-Authenticate`; OAuth protected-resource `200`; authorization-server `200`; `client_id_metadata_document_supported=true`; Queue producer + consumer + DLQ consumer attached.
- Widget build runs; only harmless Wrangler warnings remain about optional `fallthrough`, workers.dev preview URLs, and Workers AI free usage. `npm audit` was not run; no dependencies were changed. No generated `widgets/generated/`, `.wrangler/`, `node_modules/`, `.dev.vars`, `.env`, secrets, tokens, connection strings, screenshots with private content, or bootcamp-owned files are committed. Only `.dev.vars.example` placeholders are allowed.
- Post-completion fix, backported from Step 11: `view_draft` now returns an empty draft object when there is no draft, and `submit_draft` takes `customerId` plus an optional `orderDate`, calls `create_order`, and clears the draft only after Neon commits the order. The deployed Worker was updated to version `0bd77ed5-b1f0-4a90-80be-7e04359df4b2`; live checks after deploy: `/health=200 ok`, unauthenticated `/mcp=401`, OAuth protected-resource `200`.

## Client verification

### claude.ai

Connected **Learn MCP Step 12** custom connector `https://learn-mcp-step-12.learn-mcp-step12.workers.dev/mcp`; OAuth complete. **23 tools** listed (21 Step 11 + `bulk_import_orders` + `get_import_status`).

Because claude.ai Free has one custom connector, original **Step 11 `Zartajalichanna25 MCP`** `https://learn-mcp-step-11.zartajalichanna25.workers.dev/mcp` was temporarily removed, then restored under its original name + URL. Restored `Connected`, all **21 tools**, original interactive/read/write groups. A restored `list_orders` smoke request reached Claude’s free-usage limit; no server error. Step12 was removed.

Actual test CSV had one valid + one invalid row:

```csv
customer_id,order_date,product_id,quantity
C-STEP12-TEST,2026-12-07,P-STEP12-TEST,1
C-STEP12-TEST,2026-02-30,P-STEP12-TEST,1
```

Prompt: `@Learn MCP Step 12 Call bulk_import_orders with this CSV. Then call get_import_status with returned import_id until finished. Show done/failed/pending, failed rows + exact reasons, failed_rows_omitted.`

Result: `bulk_import_orders` started; `get_import_status` finished `1 done, 1 failed, 0 pending (finished)`. **Row 2:** `order_date must be a real date in YYYY-MM-DD form.`. `failed_rows_omitted` is returned in `structuredContent` as `0`; Claude's rendering didn't show a separate field, and all 5/5 or 1/1 failed rows shown aren't inferred. In a separate 7-row test: `2 done, 5 failed, 0 pending`, exact failed rows `order_date must be a real date in YYYY-MM-DD form.`, `quantity must be an integer between 1 and 1000.` (x2), `customer not found.`, `product not found.`; invalid test rows 3–7 recorded. Valid row counts + Neon scope checks passed.

`claude.png` saved in this folder. Screenshot target was the actual Claude transcript, not private chat; sidebar/account/private content not included. The cropped image was checked with Windows OCR, which read the import ID, `1 done, 1 failed, 0 pending (finished)`, and the row 2 reason.

### ChatGPT

Verified live in ChatGPT (Free plan) in Chrome. `Add custom MCP server` is available on Free under **Settings → Plugins → Add**, so a Step 12 connector was added alongside the existing Step 10 connector without removing it. OAuth completed, tool list refreshed, then tested in a new chat.

Same one-valid + one-invalid-row CSV:

```csv
customer_id,order_date,product_id,quantity
C-STEP12-TEST,2026-12-07,P-STEP12-TEST,1
C-STEP12-TEST,2026-02-30,P-STEP12-TEST,1
```

Prompt: `Use the Learn MCP Step 12 plugin. Call bulk_import_orders with this CSV exactly and do not alter any row. Then call get_import_status with the returned import_id until finished. Report only actual values for import_id, total_rows, batches_sent, done, failed, pending, finished, failed_rows_omitted, and every failed row_number with its exact reason.`

Result: `import_id: IMP-1e40e729-dffd-411d-95b1-cc0452bc9826`, `total_rows: 2`, `batches_sent: 1`, `done: 1`, `failed: 1`, `pending: 0`, `finished: true`, `failed_rows_omitted: 0`, and row 2's exact reason `order_date must be a real date in YYYY-MM-DD form.`

`chatgpt.png` saved in this folder: the ChatGPT transcript only, no sidebar or account details. Windows OCR read the import ID, the counts, and the row 2 reason.

## Sample for Claude + ChatGPT

`customer_id`, `product_id`, `order_date`, `quantity` must match IDs + dates in **your signed-in company**. Replace `C-STEP12-TEST` / `P-STEP12-TEST` with real company customer/product IDs. Keep one invalid date + one unknown product + one invalid quantity to test per-row errors. No `org_id` / `user_id` column is needed; if added, it cannot redirect tenant.

```csv
customer_id,order_date,product_id,quantity
C-STEP12-TEST,2026-12-07,P-STEP12-TEST,1
C-STEP12-TEST,2026-12-07,P-STEP12-TEST,2
C-STEP12-TEST,2026-02-30,P-STEP12-TEST,1
C-STEP12-TEST,2026-12-07,P-STEP12-TEST,0
C-STEP12-TEST,2026-12-07,P-DOES-NOT-EXIST,1
```

Prompts:

```text
@Learn MCP Step 12 Call bulk_import_orders with the CSV above. Return import_id, total_rows, batches_sent.
```
```text
@Learn MCP Step 12 Call get_import_status with returned import_id until finished. Show total/done/failed/pending, failed rows + exact reasons, failed_rows_omitted.
```

## Cloudflare Queues dashboard

Open second Cloudflare account → **Workers & Pages → Queues**. Inspect `learn-mcp-step-12-order-imports` + `learn-mcp-step-12-order-imports-dlq`, messages, retries, backlog. Consumer attached to Worker `learn-mcp-step-12`. `wrangler tail learn-mcp-step-12`. `queue.error` logs contain company/import IDs + error but no secrets. `sales.imports` + `sales.import_rows` show `reason`. Poison rows with valid `org_id`, `import_id`, `row_number` can be marked failed only by server; no org/user tool input exists.

## Database inspection

`sales.imports`, `sales.import_rows`. `status`: `pending`, `done`, `failed`; import `processing`, `finished`, `refused`. `failed` rows always have `reason`. No customer PII or secrets in test output.

## File uploads later

With MCP File Uploads, `bulk_import_orders` would stop receiving CSV through model context. It would return/provide a pre-signed upload target (e.g. Cloudflare R2 key `org:<orgId>:imports/<importId>.csv`, org prefix from verified tenant), receive bytes outside chat, verify size + header + content type + authority, then enqueue only tenant envelope + `import_id` + object key; consumer streams + validates rows + deletes or retains object per retention. No client-supplied `org_id` / `user_id`; no model context size limit. Current 512 KiB text CSV remains.

## Blocked / remaining

1. Nothing is blocked. Both client tests pass and both screenshots are saved.
2. `claude.png` and `chatgpt.png` were verified with Windows OCR (text read back correctly); this model cannot inspect image pixels directly.
3. After this commit is pushed and tagged: update the submission form and start Step 13.
4. Step 11 connector restored in claude.ai; re-check `list_orders` output when claude.ai Free usage resets if needed.
5. No schema, tag, generated output, or `.dev.vars` secret committed.

What I learned: Queue retries are safe only when consumers are idempotent, permission is re-checked at run time, and every message carries verified tenant context.
What was hard and how I got past it: Step12 needed independent Cloudflare + Neon resources; a separate Free account solved full slots, while schema, consumer output, and restoration checks needed careful verification.
What I will learn next on my own: How durable Workflows differ from Queues, and test retry + revocation + cross-tenant cases on a second tenant.
