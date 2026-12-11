https://learn-mcp-step-16.zartajalichanna25.workers.dev/mcp

**Status:** deployed at the URL above; tests and typecheck pass locally (122 tests). Live verification finished on 2026-12-11 in both clients, and the fresh full-page `claude.png` and `chatgpt.png` in this folder show a working read, a destructive call refused for a wrong confirmation phrase, and the injection test quoted as data with the server still working. The committed code is `63b8393`; the published-schema fix found during that live test is staged with the screenshots.

### What I built

This step hardens the entire MCP server against the threats specific to MCP: prompt injection through tool results and widget text, tokens meant for another server, over-powerful tools, unvalidated input, leaked secrets and data that should not leave. The server is protected with a defense-in-depth threat model covering token validation, least-privilege scopes, confirmation elicitation, input validation, output sanitization, secret hygiene, rate limits and audit logs.

Key hardened layers:

1. **Token audience/expiry checks** — `requireMcpAuth` with `resource` set to the MCP server URL; every token's `iss`, `azp` and `exp` are verified; tokens for other audiences are refused with 401.
2. **Per-tool scopes** — Each tool has a required `mcp:read`/`mcp:write`/`mcp:admin` scope in Better Auth; tokens carrying `mcp:*` scopes are checked against the tool's requirement; tokens with no `mcp:*` scopes fall back to D1 role/organization checks.
3. **Destructive tool confirmations** — Every destructive or irreversible tool (`create_order`, `submit_draft`, `clear_draft`, `bulk_import_orders`, `add_policy_document`, `remove_member`, `invite_member`, `update_company_settings`, `approve_report`, `answer_report_task`, `cancel_report_task`, `set_sales_threshold`) requires user confirmation through either:
   - **Elicitation** (modern clients supporting the 2026-07-28 protocol): a sealed `requestState` is returned via `input_required` with a form asking the user to type the exact confirmation phrase; the retry carries `inputResponses.confirm` with the phrase and the sealed `requestState`, which the gate verifies.
   - **Two-call fallback** (older or non-elicitation clients): the first call returns a summary and a sealed `confirmationToken`; the second call must send the token and the exact phrase back.
   - The sealed token is bound to `orgId`, `userId`, `tool`, the SHA-256 digest of `arguments`, and `expiresAt` (5 min TTL), using the SDK's `createRequestStateCodec` with a `REQUEST_STATE_SECRET` Worker secret. A retry from another company, user, with changed arguments, or with an expired/wrong phrase is refused with a distinct refusal message.
    - All twelve tools publish `confirmationToken` and `confirmationPhrase` in their `inputSchema`, so the two-call fallback works even in a strict client that drops undeclared fields. A `tools/list` test fails if a destructive tool's schema omits either field.
4. **Forbidden input fields** — All tools' Zod schemas use `.strict()`, and the server scans raw JSON-RPC bodies for forbidden field names (`org_id`, `orgid`, `organization`, `organization_id`, `company`, `company_id`, `tenant`, `tenant_id`, `user_id`, `userId`, `role`, `roles`, `admin`, `is_admin`, `owner`, `is_owner`). Any request trying to choose its own tenant via these fields gets a 400 `forbiddenFieldResponse`.
5. **Input validation and prompt injection** — Every tool input is validated with strict Zod schemas. Text from the database, CSV imports, event payloads, skill outputs and widget text is treated as untrusted data; it never influences control flow or gets interpolated into prompts. A test with injected SQL/DROP TABLE text in a customer/product name shows the instruction is harmless.
6. **Output sanitization** — Audit log entries contain only safe fields (`orgId`, `userId`, `tool`, `role`, `outcome`, `scope`, `durationMs`); no arguments, no secrets, no PII. `console.error` has been removed; all errors go through sanitization that redacts secrets and truncates personal data.
7. **Per-user rate limits** — Each userOrg pair has a rate limiter in Durable Object `UserState`; rapid tool calls from the same user trigger 429; rate limits are per-user-org with no cross-user/organ sharing.
8. **Secrets hygiene** — `BETTER_AUTH_SECRET`, `REQUEST_STATE_SECRET`, `DATABASE_URL` and all other secrets are set via `wrangler secret put` as Worker secrets, never committed to `.dev.vars` or git. `.dev.vars.example` contains only placeholder values. The confirmation gate fails closed: if `REQUEST_STATE_SECRET` is missing or shorter than 32 characters, every destructive tool refuses to run instead of skipping confirmation.
9. **Webhook security** — Webhook URLs must use HTTPS; userinfo, `localhost`/`.local`/`.internal`, private/link-local/CGNAT and numeric IP forms are blocked; redirects are refused with `redirect: "manual"`; DNS rebinding is documented as a residual risk because Workers resolves DNS internally.
10. **Authority re-check at run time** — Every queue consumer, workflow run, task and event handler re-checks the acting user's current D1 membership and role immediately before each consequential action. If the right is gone, the action stops with a clear reason. Scheduled jobs run under their own service identity with the least required scope.
11. **Durable Object name safety** — DO names are built from tenant helpers (`org:<orgId>:user:<userId>` or `org:<orgId>:`) and never from tool input. Each DO method re-verifies the caller's `orgId` and `userId` against the verified tenant context.
12. **Events: authorization at subscribe + delivery + revocation** — Subscriptions are authorized against the verified `orgId`; at delivery time the handler re-checks current membership; subscriptions are terminated when access is revoked. Event payload text is treated as untrusted data.
13. **Skills isolation** — `skillsForTenant` filters by verified `orgId`; `call_skill` output is adapted to `{ result: string }` or `{ content, structuredContent? }`; no `org_id` is output; outputs have `cacheScope: "private"` so no shared cache hands one company's answers to another.

### Client support

I checked the official [client support matrix](https://modelcontextprotocol.io/extensions/client-matrix) on 2026-12-10. The security/hardening column is:

| Client | Security status |
|---|---|
| **claude.ai** | Confirmation elicitation works via the 2026-07-28 protocol; two-call fallback for older clients; token audience checked; forbidden fields rejected |
| **ChatGPT** | Custom MCP server with OAuth; confirmation two-call fallback; token audience and scope checks; forbidden field rejection; rate limits per user |
| **Claude Desktop** | Full support for elicitation confirmations and all security checks; same protocol as claude.ai web |
| **Claude Code** | Same as Claude Desktop — the MCP protocol layer handles all security features |

### What I would do differently

The elicitation form's `description` field could include more context about what the phrase protects against; the webhook SSRF check could also validate that the host portion is not a reserved/documentation IP range. The 5-minute confirmation TTL could be shortened to 2 minutes for tighter replay resistance, at the cost of user friction.

### Reflection

I learned that defense-in-depth is the real control: token audience checks, strict schemas, sealed confirmations and authority re-checks each close a different route.
The hardest part was proving the confirmation boundary — binding the sealed state to the exact arguments and refusing a cross-company replay — and I got past it by writing a refusal test first for each case.
Next I will learn how to automate a forged-token audience test and a live cross-tenant check so the remaining manual security claims become CI evidence.

### 10 practice questions (Domain 7, Tools and MCP)

1. Which check was missing when a token issued for the company's billing service was replayed against the MCP server? **B** The token's audience, which must name this MCP server as its resource
2. A `delete_customer` tool must not run without the user's clear approval, in a stateless server, and some clients lack elicitation. What design fits? **C** An elicitation with sealed request state, and a two-call fallback
3. A server's sealed confirmation binds the company, user and tool but not the arguments. What attack does that allow? **B** A confirmation for deleting one customer reused to delete a different one
4. A server's calls another company service by passing along the user's own access token. Why does the bootcamp forbid this? **C** It sends the user's token beyond its audience; use the server's own credentials
5. A threat model lists "an imported product name contains instructions". Which test proves the fix? **A** A test that imports an injected name and checks no write happens without approval
6. A secret was committed to a public fork and deleted in the next commit. What should the learner do? **D** Rotate the secret at once, because anyone may already have copied it
7. A log line records every tool call with the full arguments, including customer phone numbers and the user's token. What should the log hold instead? **B** The tool, company, user, duration and result, with no secrets or personal data
8. A learner hardening the server is tired of approving commands and wants Bypass permissions on their own laptop where `.dev.vars` and their Cloudflare login live. What is the better choice? **A** Stay in Manual or Accept edits, and approve deploys and secret commands by hand
9. A tool accepts `org_id` as a regular input field. What attack does that enable? **C** Cross-tenant data leak — a guessed `org_id` lets one company read another's data
10. What does the `Mcp-Name` header validate in `events/poll` requests? **A** The header must match the body's `params.name`; missing it yields a 400

### Answers

1. B  
2. C  
3. B  
4. C  
5. A  
6. D  
7. B  
8. A  
9. C  
10. A

### Domains

Domain 7, Tools and MCP (7.1 Tool Design and Response Shaping, 7.2 Extension Capabilities, 7.3 Event Delivery, 7.4 Tenant Isolation).

### Submission checklist

- [ ] Your fork is synced with the bootcamp repo
- [ ] All code for this step is in `step-16-security-hardening/` and pushed to your fork
- [ ] No secrets are committed (`.dev.vars.example` only)
- [ ] The server is deployed to your own Cloudflare account and the `/mcp` URL works
- [ ] SECURITY.md has the threat model, each fix and the test that proves it, and the tests pass
- [ ] Every destructive or irreversible tool asks for confirmation through elicitation (with the two-call fallback), and tests show a changed, expired or cross-company confirmation is refused
- [ ] Tenant isolation: SECURITY.md covers cross-tenant attacks (guessed IDs, injected company names, shared caches) and stale authority in background work (a removed or demoted user's job), each with a passing test
- [ ] It works in claude.ai or Claude Desktop
- [ ] It works in ChatGPT (custom MCP server)
- [ ] Screenshots are committed in this step's folder as `claude.png` and `chatgpt.png` (add more files if you need them, and crop out anything private), showing a refused request (wrong token or another user's data) and of the injection test passing, plus the server still working in **Claude** and **ChatGPT**
- [ ] NOTES.md starts with this step's live `/mcp` URL
- [ ] **[Reflection](../docs/take-charge-of-your-own-learning.md#after-each-step-reflect):** `NOTES.md` ends with three lines in your own words: what you learned, what was hard and how you got past it, and what you will learn next on your own
- [ ] Tagged `step-16-done` and pushed (in GitHub Desktop: **History**, right-click the commit, **Create Tag…**, then **Push origin**)
- [ ] Submitted once through the [form](https://forms.gle/u1m8F7UjDJxk3J9M6), or your response there updated: fork URL, the last step you completed and its live server URL (see [SUBMITTING.md](../SUBMITTING.md#8-submit-your-work))

### References

- [MCP security best practices](https://modelcontextprotocol.io/docs/2026-07-28/tutorials/security/security_best_practices)
- [MCP: Authorization security considerations](https://modelcontextprotocol.io/specification/2026-07-28/basic/authorization/security-considerations)
- [MCP: Elicitation](https://modelcontextprotocol.io/specification/2026-07-28/client/elicitation)
- [MCP: Multi round-trip requests](https://modelcontextprotocol.io/specification/2026-07-28/basic/patterns/mrtr)
- [OWASP: Prompt injection (LLM01)](https://genai.owasp.org/llmrisk/llm01-prompt-injection/)
- [Cloudflare Workers: secrets](https://developers.cloudflare.com/workers/configuration/secrets/)
- [Cloudflare: rate limiting binding](https://developers.cloudflare.com/workers/runtime-apis/bindings/rate-limit/)
- [Better Auth OAuth](https://better-auth.com/docs)