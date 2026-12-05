# Step 07 notes — multi-tenant MCP servers and databases

## What changed from Step 6

Step 7 keeps Step 6's Better Auth (D1) and Neon sales schema, and makes tenancy the
architecture of the whole server:

- The Worker is renamed `learn-mcp-step-07` and deploys beside the earlier steps.
- One tenant context — `{ orgId, userId, role, tier }` — is resolved once per
  `/mcp` request from the verified token and passed to every tool.
- Membership and role are re-read from D1 on every request, so a removed member or
  a demoted admin loses access on the next call.
- Shared-tier companies use shared tables with row-level security (Step 6).
- The enterprise company uses its own Neon project, its own connector role and its
  own Hyperdrive config, behind the same tools.
- Five company tools are added: `list_my_companies`, `get_company_settings`,
  `update_company_settings`, `invite_member` and `remove_member`.
- Per-company settings are cached in KV under `org:<orgId>:settings` for 60 seconds.
- Tenant helpers are added for KV keys, Durable Object names and background
  envelopes.
- A `tests/tenancy/` suite and a live tenancy script prove isolation.

No tool accepts a company ID, user ID or SQL from the model. The company comes only
from the token chosen when the user connects, and there is no switch-company tool.

## Isolation models and the decision

`TENANCY.md` compares the three models:

1. Shared tables with row-level security (pool).
2. A schema per tenant (bridge).
3. A database or Neon project per tenant (silo).

The server uses shared tables with RLS for most companies and a dedicated Neon
project for an enterprise tier. Shared tables keep the small plan cheap; the
enterprise database gives physical isolation without forking the code. The tools,
tenant context and helpers are identical in both tiers.

## Tenant context

`src/tenancy.ts` resolves the caller:

1. `resolveIdentity` reads `sub` and the company claim
   (`https://learn-mcp.dev/org`) from the verified token.
2. It re-reads the caller's role from the D1 `member` table.
3. `resolveTenant` reads `public.tenants` from the shared control plane. A company
   with no row is `shared`; a row with `tier = 'dedicated'` supplies the database
   binding.
4. The result is `{ userId, orgId, role, tier, databaseBinding }`.

The helper functions are:

- `tenantKey(ctx, ...parts)` → `org:<orgId>:...` for KV and cache keys.
- `tenantObjectName(ctx, ...parts)` → `org:<orgId>:user:<userId>:...` for
  per-user Durable Objects, or `org:<orgId>:...` when no user is supplied.
- `tenantEnvelope(ctx, requestId)` → `{ orgId, userId, requestId }` for later
  queue messages, Workflow runs, tasks and events.

## Tenant router

`src/router.ts` is the only place that turns a tenant context into a database
client:

```text
shared    -> HYPERDRIVE              -> shared Neon database, RLS
dedicated -> HYPERDRIVE_ENTERPRISE   -> the enterprise Neon project
```

Company tools and sales tools receive only the resulting `Db`; they never check
`tier` and never open a connection. `public.tenants` holds routing metadata only
(`org_id`, `tier`, `database_binding`), not customer rows.

## Database changes

`db/migrations/0007_multi_tenancy.sql` adds:

- `public.tenants` (`org_id` primary key, `tier`, `database_binding`) with
  `SELECT` for `app_connector` and no write access.
- `sales.company_settings` (`org_id` primary key, currency, fiscal year start
  month, sales threshold, `updated_at`, `updated_by`) with RLS enabled and forced,
  and the same `current_setting('app.tenant_id', true)` policy as every other
  sales table.

The migration runner was split into `scripts/migrations-lib.ts` so the same
numbered files run against every database:

- `npm run db:migrate` — one database.
- `npm run db:migrate:tenants` — the shared database and every enterprise
  database.
- `npm run db:tenants` — register the shared and enterprise companies in
  `public.tenants`.
- `npm run db:seed` — copy the demo data into one company in one database.
- `npm run test:tenancy:live` — run the live isolation checks.

## Company tools

- `list_my_companies` (read-only) lists the caller's memberships in D1 and marks
  the current company. It tells the user to reconnect to work in another company.
- `get_company_settings` (read-only) reads the cache, then the database, then
  defaults, and caches the result per company.
- `update_company_settings` (admin only) updates the row and deletes the cache.
- `invite_member` (admin only) records an invitation in D1. No email is sent.
- `remove_member` (admin only) deletes the membership and refuses to remove the
  last admin. The removed member's next request fails the D1 membership check.

## Verification

### Local checks

- `npm run typecheck` passes.
- `npm test` passes 40 tests across 5 files.

The cross-tenant suite in `tests/tenancy/`:

- `helpers.test.ts`: KV keys start with `org:<orgId>`, Durable Object names are
  per company (and optionally per user), envelopes carry the company and user, and
  shared/dedicated companies route to different connection strings.
- `context.test.ts`: a company with no registry row is shared; a registered
  enterprise company is dedicated; the role is re-read on every call; a removed
  member, a wrong company and an unknown role are refused.
- `tools.test.ts`: no tool has an org/user input; there is no resource or prompt
  surface; a guessed customer/order from another company returns the same
  not-found error; an `orgId`/`userId` smuggled into arguments is ignored; a
  member cannot change settings or members; an admin can; KV settings are per
  company.
- `rls.test.ts`: a query with its `WHERE` clause removed still returns only the
  transaction's company; no tenant returns nothing; a write aimed at another
  company is rejected; the tenant does not survive the transaction.
- `test/stateless.test.ts`: the Step 6 tool tests, updated for the tenant context
  and the company tools.

### Live checks

`npm run test:tenancy:live` runs against both Neon databases with the connector
role. All 14 checks pass (7 per database):

- Company A reads its own orders (14 rows in each database).
- A query with no `WHERE` clause returns only company A.
- Company A cannot read company B by ID (0 rows).
- With no tenant set, the policy returns no rows.
- Company A cannot write a row for another company (the policy rejects it).
- The other tier's company is absent from this database.
- The connector can read `public.tenants` (2 rows in shared, 0 in enterprise).

### Deployment

- Worker: `learn-mcp-step-07`
- MCP endpoint: `https://learn-mcp-step-07.zartajalichanna25.workers.dev/mcp`
- Deployment version: `435c66fb-0e53-4f7b-be7b-ef851f0fe0d9`
- Auth D1: `learn-mcp-step-07-auth` (`b69a816e-608b-4e04-bf7b-a5c388d85ade`)
- Settings KV: `learn-mcp-step-07-settings` (`c0ab8e32a6404aa8b72fab263a46bcd7`)
- Shared Hyperdrive: `253d17f8834a42989998991abff1db36`
- Enterprise Hyperdrive: `9075e1e7c3c347d1ae65c82d95224817`
- Worker secrets: `BETTER_AUTH_SECRET`, `DATABASE_URL`,
  `ENTERPRISE_DATABASE_URL` (no values in this file).

Public checks after deployment:

- `GET /health` returned `200` with `ok`.
- `GET /.well-known/oauth-protected-resource/mcp` returned `200`.
- `GET /api/auth/.well-known/oauth-authorization-server` returned `200`.
- Unauthenticated `POST /mcp` returned `401` with a `resource_metadata`
  challenge.

### Client checks

- **claude.ai:** passed. The Free plan allows one custom connector, so the Step 6
  connector was removed and "Learn MCP Step 07" was added at the Worker's `/mcp`
  URL. claude.ai detected OAuth and used its CIMD client
  (`https://claude.ai/oauth/mcp-oauth-client-metadata`); the consent screen was
  approved. The connector's detail page lists the 7 read-only tools and the 4
  write/delete tools. In a chat:
  - `list_orders` returned the shared company's orders (1014, 1013, 1012, 1011,
    1010) after a one-time approval.
  - `get_company_settings` returned the defaults for the current company: USD,
    fiscal year starting in January, sales threshold 0.00.
  - `list_my_companies` returned `Freak@123's company (admin, current)` and
    `Northwind Retail Group (admin)`, and said to reconnect to switch.
  - Cross-company test: asking for `Northwind Retail Group`'s orders while
    connected to the shared company returned the same shared-company orders,
    because `list_orders` has no company parameter and the company comes from the
    token. The model explained that the user must reconnect and choose Northwind.
  - The member-versus-admin refusal was not exercised in claude.ai because this
    test user is an admin of both companies; it is covered by
    `tests/tenancy/tools.test.ts`.
- **Claude Desktop:** passed. The same account showed the connector, and
  `list_orders` returned the same five most recent shared-company orders (1014 to
  1010) with an offer to page further back.
- **ChatGPT developer mode:** passed on chatgpt.com (Free plan, using the new
  Plugins directory). "Add custom MCP server" created "Learn MCP Step 07" from the
  Worker's `/mcp` URL with OAuth. ChatGPT used its own CIMD client
  (`https://chatgpt.com/oauth/client.json`); the consent screen was approved and
  the plugin appeared in Settings → Plugins. In a chat, `list_orders` returned the
  same five most recent shared-company orders (1014 to 1010) plus the pagination
  cursor and `more orders available: true`.

## Known limitations and notes

- The claude.ai account is on the Free plan, which allows one custom connector.
  Adding Step 7 means removing the Step 6 connector from claude.ai; the Step 6
  Worker itself stays deployed.
- Per-company SSO is documented in `TENANCY.md`, not enabled. The shape is to link
  one OIDC provider to the company's organization with `@better-auth/sso`; the
  tenant layer still re-checks membership and role on every call.
- The `inspector-client.json` CIMD URL points at this fork's `main` branch, so it
  resolves after the step is pushed. The MCP Inspector can register through DCR
  until then.
- The Step 7 `README.md` is the bootcamp's file and was not edited; these notes
  are the learner write-up.
