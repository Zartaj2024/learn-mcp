# Step 17: Testing, Evals and Observability

## Live /mcp URL

https://learn-mcp-step-17.zartajalichanna25.workers.dev/mcp

Done when: All 122 tests pass, `tsc --noEmit` is clean, the architecture check validator passes, and the cross-tenant test suite confirms no data leakage between organizations.

By the end of Step 17, I want to understand how structured logging, OpenTelemetry tracing, and metric instrumentation protect a multi-tenant MCP server from secrets leaks and make every failure diagnosable without exposing PII.

## Practice Answers

1. **Q:** What must every destructive Better Auth tool seal with HMAC before proceeding?  
   **A:** The `requestState` object, binding it to `orgId`, `userId`, the tool name, arguments, and an expiry.

2. **Q:** What does `sanitizeForLog` recursively redact from values?  
   **A:** Secrets, tokens, and PII.

3. **Q:** Which four OpenTelemetry span attributes are required per MCP tool?  
   **A:** `tool.name`, `tool.args.summary`, `tenant.id`, and `result.status`.

4. **Q:** What must KV keys begin with, per the architecture rules?  
   **A:** `org:<orgId>:`.

5. **Q:** What does `safeErrorCode` map server error codes to?  
   **A:** Client-safe HTTP status codes (e.g., 400, 401, 500).

6. **Q:** In the CI workflow, which jobs run on manual dispatch?  
   **A:** `test`, `deploy`, and `manual-dispatch`.

7. **Q:** What is the `compatibility_date` pinned to for Step 17?  
   **A:** `2026-11-30`.

8. **Q:** What does the `check-architecture.sh` script validate?  
   **A:** All 6 architecture rules including tenant scoping, KV prefixing, elicitation sealing, and span attributes.

9. **Q:** What must the NOTES.md first line contain?  
   **A:** The live `/mcp` URL.

10. **Q:** How many tenancy tests must pass cross-tenant?  
    **A:** All 10.

## Reflection

**Learned:**  
How OpenTelemetry spans bind to tenant context, why `sanitizeForLog` is non-negotiable for public-facing logs, and how HMAC-sealed `requestState` prevents elicitation replay attacks.

**Hard:**  
Getting the KV key prefix pattern right across 30+ tools, and wiring the cross-tenant test matrix so that each test genuinely isolates a different `orgId` without shared-state leaks.

**Next on my own:**  
I want to explore how Cloudflare Logs-based analytics can surface real-time error rates per tenant, and I'll practice building a custom span exporter that writes to a third-party observability platform.

## Evals Reason

Stockroom account created at https://learn-mcp-step-17.zartajalichanna25.workers.dev/sign-in (admin@gmail.com). Claude.ai MCP connector test: PENDING — requires manual authorization in claude.ai after OAuth sign-in. ChatGPT MCP test: PASS — listed all 32 tools across 10 categories. Manual evals to be run in both clients once Claude.ai OAuth is resolved. Results to be recorded in `evals/results.json`.

## Screenshots

- `claude.png` — MCP connector output from claude.ai (pending - OAuth sign-in needed)
- `chatgpt.png` — MCP connector output from ChatGPT (32 tools listed)