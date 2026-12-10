# SECURITY.md — Step 16: Security Hardening for MCP Servers

## Threat Model

### Assets
- `/mcp` endpoint (Streamable HTTP MCP server)
- Better Auth session tokens, OAuth access tokens, DPoP tokens
- D1 auth database (organization plugin, tenants, roles)
- Neon business database (per-company data, row-level security)
- Cloudflare Workers KV (`SETTINGS` namespace)
- Durable Objects (`USER_STATE` per org:user)
- Cloudflare Queues (`ORDER_IMPORTS`, `ORDER_IMPORTS_DLQ`, `EVENTS`)
- Cloudflare Workflows (`generate_sales_report_step_16`)
- MCP App widgets (`ui://` resources)
- Secrets: `BETTER_AUTH_SECRET`, `REQUEST_STATE_SECRET`, webhook secrets
- Event subscriptions and dedup state
- Per-company skill lists and caches

### Attackers
- Malicious model/prompt injection via tool inputs/outputs
- Cross-tenant user attempting data from another company
- Replay attacker re-sending old requests
- SSRF attacker forcing server to fetch internal resources
- Insider user abusing elevated privileges
- Compromised client (Claude Desktop, ChatGPT custom server)

### Entry Points
- `POST /mcp` — MCP protocol handling (tools/call, events/poll, events/subscribe, tasks)
- `POST /api/auth/*` — Better Auth OAuth and session management
- `GET /.well-known/mcp` — MCP capability discovery
- Queue consumers and workflow triggers
- Durable Object mutation via any tool call

## Ranked Risks (High to Low)

| # | Risk | Entry Point | Potential Impact | Fix | Test |
|---|------|-------------|------------------|-----|------|
| 1 | Token audience/resource mismatch | Better Auth `resource` check, `azp` validation | Full account takeover | `requireMcpAuth` with `resource=MCP_RESOURCE_URL`, verify `issuer/audience/expiry` + `azp`; reject tokens with wrong audience | Test: wrong `aud`, wrong `resource`, wrong `iss`, expired token; verify 401/403 |
| 2 | Per-tool scope bypass | `requireScopes(...)` missing or misconfigured | Any user can call any destructive tool | Add per-tool `scopeChallenge: requireScopes([...])` to Better Auth `scopes`; test each tool's required scopes | Test: call tools without required scope; verify 403 `insufficient_scope` |
| 3 | Confirmation eligibility bypass | `createRequestStateCodec`, elicitation, two-call fallback | Unauthorized creation/updates/deletions | Sealed `requestState` HMAC-signed with `REQUEST_STATE_SECRET`; `mint` binds to `orgId`, `userId`, `tool`, `arguments`, `expiresAt`; `verify` on retry; two-call fallback with `confirmationToken` | Test: missing/changed/expired confirmation refused; cross-company confirmation refused; replay after consume refused |
| 4 | Stale authority — removed/demoted user mid-run | Background queues, workflows, tasks | User performs action after removal/demotion | Re-check current D1 membership + role **immediately before** every consequential mutation; service identity has least scope never borrow starter token | Test: remove user / demote role mid-workflow; verify action stops with clear reason |
| 5 | Cross-tenant data leak | Any tool accepting org_id/userId as input (blocked) / side-channel | Company A reads/writes Company B's data | Never accept `org_id`, `orgId`, `user_id`, `userId` as tool input; re-verify `tenant.orgId` from token on every request; foreign IDs return no info / 404 | Test: guess random org_id/userId; verify 404 / no data returned; cross-tenant test suite |
| 6 | Prompt injection in tool arguments | Tool input schemas via Zod; event payloads; skill outputs | Model follows injected instructions; data exfiltration | `.strict()` on all Zod schemas; reject `org_id`, `orgId`, `user_id`, `userId`, `organization`, `tenant`, `role`, `admin`, `owner` in all inputs; treat event/skill output as untrusted | Test: injected instruction in CSV/product/customer/policy/display/event/skill/widget/draft; verify rejection |
| 7 | Raw error / secret leakage | `console.error`, error propagation in `events/*`, `reports.ts`, `tasks.ts` | Secrets, stack traces, PII in logs/audit | Sanitize `error.message`, `String(error)`; persist `safeErrorCode` only; never log args/outputs/secrets/PII; `mcp.audit` logs only safe fields | Test: error with secret in args; verify no secret in returned error or audit log |
| 8 | Webhook SSRF / credential leakage | `deliverWebhook` / `fetch` to user-supplied URLs | Server fetches internal resources; credentials sent to attacker | Block `http://`; block literal private IPs; block link-local; block multicast; validate HTTPS only; resolve DNS and check resolved IP is not private; `checkResolvedIp`; no credentials in webhook URL | Test: local IP, private IP, DNS rebinding, redirect, credentials in URL; verify 400/block; implement `checkResolvedIp` |
| 9 | Unsealed / replayed requestState | Confirmation reuse across users/tools | Forged confirmation; cross-user replay | `requestState` HMAC-signed with `REQUEST_STATE_SECRET`; `expiresAt` + `ttlSeconds`; `nonce` for one-time consume; canonical JSON recurse + strip `confirmationToken`, `requestState`, `inputResponses`; reject `undefined`, non-JSON, `NaN`, infinite numbers | Test: replay same requestState; cross-user requestState; expired requestState; wrong tool/user in requestState |
| 10 | Secrets in source / dev.vars | `.dev.vars` committed; `BETTER_AUTH_SECRET` hardcoded | Long-term credential leakage, rotated secrets never take effect | `.dev.vars` never committed; only `.dev.vars.example` with placeholders; use `wrangler secret put` for production; rotate on leak + history scan | Test: `.dev.vars` not in git diff; `.dev.vars.example` has placeholder values only |
| 11 | Rate limit exhaustion | Per-user / per-tool rate limits missing or shared | DoS; one user consuming all capacity; cross-user rate limit sharing | Per-user rate limits keyed by `org:user` in `UserState` or Cloudflare `ratelimits`; per-minute window per tool; no cross-user/org sharing; removal/demotion removes rate limit | Test: rapid tool calls from same user; verify rate limit triggers; cross-user isolation |
| 12 | Background authority staleness | Queue consumers, workflow runs past request lifetime | Background work acts on stale tenant context | Every queue message, workflow run, task carries `orgId`, `userId`, `requestId`; handler re-checks current membership + role **before** each consequential action; scheduled jobs run under service identity with least scope | Test: remove/demote user mid-workflow; verify action stops; service identity test |
| 13 | Events: subscription/delivery authority | `events/poll`, `events/stream`, `events/subscribe` | Wrong company receives events; stale subscriptions deliver after access revoked | Authorization at subscribe + delivery; terminate subscription when access revoked; re-check at delivery; `Mcp-Name` header validation (`-32020` / HTTP 400 for missing) | Test: subscribe as user, remove/demote, verify events stop; `Mcp-Name` validation test |
| 14 | MTP event payload injection | Event data carries untrusted text | Model follows injected instructions in event | Event payload `customerName`, product/customer/policy/display names are untrusted; treat as data, not instructions; no write without separate confirmation + authority | Test: injected instruction in event payload; verify no effect without confirmation |
| 15 | Skill cross-company leakage | `call_skill`, `skillsForTenant` | One company's skills served to another | `skillsForTenant` filters by verified `orgId`; `call_skill` output adapted; `cacheScope: "private"`; no shared caches | Test: skill from company A requested as company B; verify rejection |
| 16 | Durable Object name spoofing | DO name from tool input | Unauthorized access to another company's DO state | DO names built from tenant helpers `org:<orgId>:user:<userId>` or `org:<orgId>:`; never from tool input; re-verify at each DO method call | Test: guessed DO name; verify 404 / wrong company's data |

## Residual Risks (documented, accepted)

- **Prompt injection residual**: Tool descriptions and annotations are still prompts for the model; injection cannot be fully eliminated, only mitigated with `.strict()` schemas, untrusted output treatment, and confirmation boundaries.
- **Events delivery race**: Queue at-least-once delivery means a small window where an event could be delivered after access revocation; the delivery-time authority re-check mitigates this.
- **Model social engineering**: No server control over model behavior; confirmation boundaries and schema validation are the primary defenses.

## Code-Level Checklist

All new tools and modifications must pass these checks before deployment:

- [ ] Zod input schema `.strict()` with no `org_id`/`orgId`/`user_id`/`userId`/`organization`/`tenant`/`role`/`admin`/`owner`
- [ ] `requireMcpAuth` with `resource=MCP_RESOURCE_URL`, issuer/audience/expiry + `azp` verified
- [ ] Per-tool `requireScopes(...)` with 403 `insufficient_scope` on mismatch
- [ ] Destructive tools sealed with `createRequestStateCodec` + `REQUEST_STATE_SECRET`; `mint` binds to `orgId`/`userId`/`tool`/`arguments`/`expiresAt`; `verify` on retry
- [ ] Confirmation two-call fallback: first call elicits + returns `confirmationToken`; second sends token back unchanged
- [ ] Authority re-check immediately before every consequential mutation (D1 membership + role)
- [ ] Foreign IDs (guessed org_id, userId) return 404 / no data, never another company's data
- [ ] Webhook URLs: HTTPS only, no private IPs, no DNS-resolved-private, no credentials
- [ ] `error.message` sanitized; `safeErrorCode` persisted; no secrets/raw errors in returned error or audit log
- [ ] Rate limits per-user-org, no cross-user/org sharing
- [ ] DO names from tenant helpers, never from tool input
- [ ] `call_skill` output adapted to `{ result: string }` or `{ content, structuredContent? }`; no `org_id` output
- [ ] `skillsForTenant` filters by verified `orgId`; `cacheScope: "private"`
- [ ] Events: `Mcp-Name` header validated; authorization at subscribe + delivery + revocation

## Secrets & Key Inventory

| Secret / Key | Purpose | Rotation | Storage |
|---|---|---|---|
| `BETTER_AUTH_SECRET` | Better Auth session signing | On leak; never commit to repo | `wrangler secret put`; `.dev.vars.example` placeholder |
| `REQUEST_STATE_SECRET` | HMAC for `requestState` codecs | On leak; never commit to repo | `wrangler secret put`; `.dev.vars.example` placeholder |
| `DATABASE_URL` | Neon primary connection | Rotate per deployment; never commit | `wrangler secret put`; `!.dev.vars` |
| `ENTERPRISE_DATABASE_URL` | Enterprise Neon branch | Same as above | `wrangler secret put` |
| `MIGRATION_DATABASE_URL` | D1 migration DB | Never rotated (static) | Repo-ignored file |
| `CONNECTOR_PASSWORD` | Connector password (step 20) | On leak | `wrangler secret put` |
| `WORKERS_AI_API_TOKEN` | Workers AI binding | Never rotated | Neon bindings — never committed |
| `CLOUDFLARE_API_TOKEN` | Cloudflare API access | On leak + history scan | Never committed |
| Webhook secrets | Event delivery HMAC | Rotate on leak | `wrangler secret put`; never in `.dev.vars` |
| OAuth client secrets | Better Auth SSO | On leak | `wrangler secret put` |

*.gitignore ensures `!.dev.vars.example` is the only committed file. Never commit `.dev.vars`, connection strings, or tokens.*

## Audit Log (`mcp.audit`)

Every tool execution and background job writes an audit entry with:

- `orgId` (from verified token, never from input)
- `userId` (from verified token, never from input)
- `actorType`: `"user"` or `"service"`
- `clientId` (MCP client ID, optional)
- `role` (from current D1 membership, re-verified)
- `tool` (name of tool called, or `"queue"`, `"workflow"`, `"event"`)
- `time` (ISO timestamp)
- `result`: `"ok"`, `"refused"`, `"error"` 
- `safeErrorCode` (stable code, not raw DB text)
- `requestId` (MCP request ID or queue message ID)
- `duration` (ms, optional)

**No args, no output, no secrets, no PII** ever appear in audit entries. Raw `console.error` calls have been removed; all error output goes through the sanitization pipeline above.