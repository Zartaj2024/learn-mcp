# Tenancy decision record: Stockroom's multi-tenant MCP server

This is the decision record for step 8. It explains the three isolation models,
the choice this server makes, where the tenant context comes from, every place
company data is touched, and the tests that prove one company cannot reach
another. Step 8 adds semantic search: policy passages and product embeddings
live in the same tables, under the same row-level security, so a search can
never return another company's text or another company's vector.

## Decision

- **Most companies: shared schema with row-level security (RLS).** They live in
  the same Neon database and the same `sales`/`staging` tables. Every row has an
  `org_id`, and every transaction sets `app.tenant_id`. RLS is enabled and
  forced on every business table, and the Worker uses a connector role without
  `BYPASSRLS`.
- **Enterprise companies: one dedicated Neon database each.** The company gets
  its own Neon project (or branch), its own `app_connector` role, its own
  Hyperdrive config and its own database binding. The same numbered migrations
  run against it, so the schema is identical.
- **One tenant context per request.** `{ orgId, userId, role, tier }` is
  resolved once from the verified token. The company comes only from the token,
  never from tool input. Membership and role are re-read from D1 on every
  request.
- **One router.** Tool code calls the same data helpers no matter which tier the
  company uses. It never checks `tier` and never opens a connection itself.

## Comparing the three isolation models

| | Shared tables + RLS (pool) | Schema per tenant (bridge) | Database/project per tenant (silo) |
| --- | --- | --- | --- |
| Isolation | Logical: one missing policy or `WHERE` can expose rows | Logical: a missing `search_path` can expose the wrong schema | Physical: a connection string decides everything |
| Cost | Lowest: one database, one pool | Medium: one database, many schemas | Highest: one project/branch, role, pool and backup per tenant |
| Migrations | One run for everyone | One run with a loop over schemas | One run per database; needs a fan-out script |
| Noisy neighbours | Shared CPU, storage and connections; use per-company limits | Shared database resources, separate schemas | Isolated resources; the enterprise tenant pays for them |
| Backups and restore | One restore affects everyone | One database restore affects everyone | Restore one tenant without touching the others |
| Compliance | Good with forced RLS, but data is co-located | Better separation, still one database | Easiest to explain to an enterprise auditor |
| Operational complexity | Lowest | Medium | Highest |
| Best fit | Many small and mid-size companies | A middle tier that needs stronger separation | A few large or regulated customers |

A separate deployment per customer is also possible, but every update ships many
times and the per-customer cost grows quickly. It is not used here.

## Why this choice

Stockroom signs many small distributors on a shared plan and one large retailer
that insists on its own database. Shared tables keep the small plan cheap and
simple, while the enterprise tier gets physical isolation without a fork of the
code. The tools, the tenant context and the helpers are identical in both tiers,
so a later feature cannot accidentally be shared-only or enterprise-only.

The risk of shared tables is a missing policy or a `WHERE` clause that forgets
the company. The step 6 controls remain in force and are extended here:

- `org_id` is on every business row and in every primary key.
- RLS is `ENABLE`d and `FORCE`d, with both `USING` and `WITH CHECK`.
- The company is set with `set_config('app.tenant_id', $1, true)` inside the
  transaction only, so a pooled connection never carries it to the next caller.
- With no setting, `current_setting('app.tenant_id', true)` is null and the
  policy matches nothing: the query fails closed.
- The connector role can read and write business rows but cannot change the
  schema and has no `BYPASSRLS`.
- Hyperdrive query caching is disabled on both configs.

## Where the tenant comes from

1. The MCP client sends the access token to `/mcp`.
2. Better Auth verifies the token and returns its claims.
3. `resolveIdentity` (step 6) reads `sub` and the company claim
   (`https://learn-mcp.dev/org`) and re-reads the caller's role from the D1
   `member` table. A removed member, a demoted admin or a token for a company
   the user does not belong to is refused.
4. `resolveTenant` reads `public.tenants` in the shared control plane. A company
   with no row is `shared`; a row with `tier = 'dedicated'` supplies the
   database binding.
5. The router turns the context into a database client:

   ```text
   shared    -> HYPERDRIVE              -> shared Neon database, RLS
   dedicated -> HYPERDRIVE_ENTERPRISE   -> that company's Neon database
   ```

6. Every tool, resource or prompt handler receives the resulting client and the
   tenant context. No handler accepts an `org_id` or `user_id` argument.

`TENANCY.md` uses the same names as the code: `TenantContext`,
`tenantKey()`, `tenantObjectName()` and `TenantEnvelope`.

## Every place company data is touched

| Place | What it holds | How it gets the tenant |
| --- | --- | --- |
| Tools (`list_orders`, `get_sales_summary`, `create_order`, `describe_schema`, `answer_business_question`, `compare_designs`) | Orders, customers, products, settings | `TenantContext.orgId` is passed to the data helpers; every SQL statement also filters `org_id` and runs inside `forTenant` |
| Retrieval tools (`search_sales_policy`, `find_products`, `add_policy_document`) | Policy passages, their `vector(1024)` embeddings, product descriptions and `description_embedding` | The question or query is embedded outside the database; the SQL runs inside `forTenant` and filters `org_id`; `add_policy_document` is admin-only and replaces one document's passages in a single transaction |
| Company tools (`list_my_companies`, `get_company_settings`, `update_company_settings`, `invite_member`, `remove_member`) | Membership and company settings | Company and user come from the context; admin checks use the role re-read from D1; settings use `tenantKey(ctx, "settings")` |
| Resources | None in this step's code | If a resource is added, it must read the context from the request, never from its URI |
| Prompts | None in this step's code | If a prompt is added, it must use the same context; prompts never take a company ID |
| KV (`SETTINGS`) | Cached company settings | Key is `org:<orgId>:settings`, built by `tenantKey()`; updates delete the key; entries expire after 60 seconds |
| D1 (`AUTH_DB`) | Users, companies, members, invitations, OAuth data | The verified token's `sub` and company claim select the rows; role is re-read on every call |
| Shared control plane (`public.tenants`) | `org_id`, `tier`, database binding | Read once per request before the router picks a database; no customer rows |
| Logs | One structured line per `/mcp` call | Starts with `tenant: "org:<orgId>"` and includes role, tier and binding, so `wrangler tail` shows which database the call used |
| Future queue messages, Workflow runs, tasks and events | Background work | `TenantEnvelope` (`orgId`, `userId`, `requestId`) is carried with every message and re-checked by the handler |

## Semantic search under the same fence

- `sales.policy_documents` and `sales.policy_passages` carry `org_id`, and both
  have RLS enabled and forced with `USING` and `WITH CHECK`.
- `sales.products` gains `description` and `description_embedding vector(1024)`.
  The embedding is another column on a row that was already tenant-scoped, so
  the existing policy covers it too.
- The embedded question never carries a company: the tool receives only the
  text, embeds it, and passes the verified `orgId` to the query helper.
- Similarity search uses `<=>` over the tenant's rows only. A company with no
  passage above the threshold gets `abstained: true`; it never falls back to
  another company's text.
- `add_policy_document` refuses a non-admin before opening a transaction, and
  the write is checked by the same `WITH CHECK` policy as every other row.
- The live isolation suite writes a temporary passage for company B and proves
  company A cannot see it, then removes the probe.

## Company life

- **Create:** Better Auth's session hook creates a personal company and its
  admin membership on first sign-in, before a token can be issued.
- **Invite:** `invite_member` (admin only) records a pending invitation in D1.
  No email is sent in this teaching step.
- **Work in another company:** `list_my_companies` shows every company the user
  belongs to and marks the current one. To switch, the user signs out and
  reconnects, then chooses the company at the company step. No tool changes the
  company a token speaks for.
- **Remove:** `remove_member` (admin only) deletes the membership and refuses to
  remove the last admin. The removed member's next request fails the D1
  membership check.
- **Close:** deliberately not a tool here. Closing a company is destructive and
  needs the sealed elicitation confirmation added in step 16; until then it is
  an auth-admin action, not something the model can do from a prompt.

## Optional per-company single sign-on

Per-company SSO is documented rather than enabled in this step. The shape is:
install `@better-auth/sso`, register one provider per company with the
company's `organizationId` as its reference, and let the sign-in flow choose the
provider from that company. The SSO plugin proves who the user is; the tenant
layer here still re-checks that the user is a member of the company and reads
their current role. If someone belongs to two companies, the company chosen at
connect time (bound into the token) decides which one the token speaks for; SSO
does not silently switch it.

## Proof: cross-tenant tests

The fast suite runs on every `npm test`. The live suite runs against both real
Neon databases with the connector role.

### Fast suite (`test/` and `tests/tenancy/`)

- `tests/tenancy/helpers.test.ts`: keys start with `org:<orgId>`, Durable Object
  names are per company (and optionally per user), the envelope carries the
  company and user, and shared/dedicated companies route to different
  connection strings.
- `tests/tenancy/context.test.ts`: a company with no registry row is shared; a
  registered enterprise company is dedicated; the role is re-read on every call;
  a removed member, a wrong company and an unknown role are refused.
- `tests/tenancy/tools.test.ts`: no tool has an org/user input; there is no
  resource or prompt surface that could address another company; a guessed
  customer/order from another company returns the same not-found error; an
  `orgId`/`userId` smuggled into arguments is ignored; a member cannot change
  settings or members; an admin can; KV settings are per company.
- `tests/tenancy/rls.test.ts`: a query with its `WHERE` clause removed still
  returns only the transaction's company; no tenant returns nothing; a write
  aimed at another company is rejected; the tenant does not survive the
  transaction.
- `tests/tenancy/retrieval.test.ts`: `search_sales_policy` cites document and
  line from the caller's own transaction, abstains when nothing is close
  enough, never searches another company's passages, and refuses an
  unauthenticated call; `find_products` searches descriptions inside the
  company; `add_policy_document` splits, embeds and replaces a document for an
  admin and refuses a member before touching the database; the deterministic
  test embedder returns 1,024 finite numbers and ranks a related rule above an
  unrelated one.
- `test/stateless.test.ts`: the original step 6 tool tests, updated for the
  tenant context, the five company tools and the three retrieval tools.

Result: **49 tests passed** across 6 files.

### Live suite (`npm run test:tenancy:live`)

Run with the connector role against the shared company and the dedicated
enterprise company:

| Check | Shared | Dedicated |
| --- | --- | --- |
| Company A reads its own orders | PASS (14) | PASS (14) |
| A query with no `WHERE` returns only A | PASS | PASS |
| Company A cannot read company B by ID | PASS (0 rows) | PASS (0 rows) |
| Company A cannot read company B's policy passage | PASS (0 probe rows) | PASS (0 probe rows) |
| Company A can read its own policy passages | PASS (15) | PASS (15) |
| No tenant set returns no rows | PASS | PASS |
| Company A cannot write a row for another company | PASS (policy rejected) | PASS (policy rejected) |
| The other tier's company is absent from this database | PASS (0 rows) | PASS (0 rows) |
| The connector can read `public.tenants` | PASS (2 tenants) | PASS (0 tenants) |

Result: **18/18 live checks passed** for 2 databases. The dedicated database's
registry is empty because routing metadata lives only in the shared control
plane, and the shared database holds no enterprise rows.

## How to confirm which database a company's queries reached

1. Watch the Worker's structured log:

   ```bash
   npx wrangler tail learn-mcp-step-08 --format json
   ```

   Each `/mcp` call logs `tenant: "org:<orgId>"`, `tier` and
   `databaseBinding`. `HYPERDRIVE` means the shared database;
   `HYPERDRIVE_ENTERPRISE` means the company's own database.

2. Read the control plane:

   ```sql
   SELECT org_id, tier, database_binding
   FROM public.tenants
   ORDER BY tier, org_id;
   ```

3. Check Hyperdrive analytics in the Cloudflare dashboard for each config. The
   shared config (`learn-mcp-step-08`) serves pooled companies; the enterprise
   config (`learn-mcp-step-08-enterprise`) serves only that company.

4. The enterprise company's data exists only in its own Neon project. The shared
   company's `org_id` cannot be found in the enterprise database, and the
   enterprise company's `org_id` cannot be found in the shared database.

## Migration and seed commands

```bash
npm run db:role             # once per database: create app_connector
npm run db:migrate:tenants  # apply the same numbered files to every database
npm run db:tenants          # register shared/dedicated rows in public.tenants
# Seed the shared company with its own SEED_ORG_ID, then repeat against the
# enterprise owner URL with SEED_ORG_ID set to the enterprise company.
npm run db:seed
npm run embed               # split policies into passages and embed them, plus product descriptions
npm run eval:retrieval      # fast, deterministic, no network; used by CI
npm run eval:retrieval -- --real  # bge-m3 against the real Neon rows
npm run test:tenancy:live
```
