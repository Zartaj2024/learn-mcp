# Architecture Check Rules — Step 17

## Rule 1: Tenant-Scoped Data Access
**Only the tenant module may open a database transaction and set the `app.tenant_id` configuration.** No tool, resource, or helper outside the tenant module may import the D1 database driver, Neon client, or pg pool directly.

**Check:** `scripts/check-architecture.sh` greps all `.ts` files for `new pg.` or `db.exec` or `db.prepare` outside `src/tenancy.ts` and `src/db.ts`. Any match fails.

## Rule 2: KV Keys Are Org-Prefixed
**All Cloudflare Workers KV keys must begin with `org:<orgId>:`.** This applies to notes, config caches, and any other KV storage. The tenant helper `orgKey(prefix)` must be used to construct keys.

**Check:** `scripts/check-architecture.sh` verifies no bare `kv.put` or `kv.get` calls without the `org:` prefix in their key argument.

## Rule 3: Auth Tools Use Elicitation with requestState
**Every destructive Better Auth tool ( OAuth registration, password reset, email change, role/tenants migration ) must seal its `requestState` via HMAC, binding it to the company (`orgId`), user (`userId`), tool name, arguments, and an expiry.** No destructive operation may proceed without a validated `requestState`.

**Check:** `scripts/check-architecture.sh` checks that all `elicit` calls include a `requestState` object with `orgId`, `userId`, `tool`, and `expires` fields, and that `confirmationPhrase` is present on relevant tools.

## Rule 4: Observability: No PII in Logs
**Before any log statement, data must pass through `sanitizeForLog()`.** Values containing secrets, tokens, or user PII must be redacted. The `safeErrorCode` utility must map server error codes to client-safe codes before logging.

**Check:** `scripts/check-architecture.sh` verifies that every `addEvent` or `console.log` call either uses `sanitizeForLog()` or passes a string literal — no raw template interpolation of request bodies or auth secrets.

## Rule 5: Structured Tracing Across All Tools
**Every MCP tool entry and exit must include an OpenTelemetry span with the attributes `tool.name`, `tool.args.summary`, `tenant.id`, and `result.status`.** Spans must be ended in a `finally` block so that failed tools still produce a completed span.

**Check:** `scripts/check-architecture.sh` greps for `startSpan`/`endSpan` patterns around tool entry/exit and confirms the four required attributes are set.

## Rule 6: Cross-Tenant Tests Pass Independently
**The test suite must include a cross-tenant test matrix that verifies no tenant can read or write another tenant's business data.** At least one test per tool must assert isolation via a different `orgId`.

**Check:** `scripts/check-architecture.sh` runs `npm run test:tenancy:live` and confirms all 10 tenancy tests pass. Failure of any cross-tenant assertion causes the architecture check to fail.

---

## DRG (Dr. Gilsdorf) Drill

Run the following to validate the architecture:

```bash
# 1. Type-check the server
npm run typecheck:server

# 2. Run the architecture validator
bash scripts/check-architecture.sh

# 3. Run the full test suite (including tenancy)
npm test

# 4. Run the tenancy live test
npm run test:tenancy:live
```

All four must pass without modifications to code outside the scope of a single rule.