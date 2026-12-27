# Step 17: Observability

From AGENTS.md: from here on coding agents write most of your changes and nobody can read every line. Observability ensures every change is visible, every failure is diagnosable, and no secrets or PII leak into public logs.

## Structured Logging

- **`sanitizeForLog(value: unknown): unknown`** �?" Recursively redacts secrets, tokens, and PII from any value before it reaches a logger. Use it on every `addEvent`/`console.log` call.
- **`safeErrorCode(error: unknown): number`** �?" Maps thrown error values to client-safe HTTP status codes. Recognises `NotFoundError` and `ValidationError` from both `errors.ts` and `orders.ts` hierarchies. Never log raw error stacks in production.
- **Never log raw request bodies, verification tokens, or `confirmationPhrase` values.** Use `sanitizeForLog()` first.

### Example

```ts
import { sanitizeForLog, safeErrorCode } from "./errors";

app.on("error", (err) => {
  const safeCode = safeErrorCode(err);
  const safeMsg = sanitizeForLog(err.message);
  addEvent("error", { code: safeCode, message: safeMsg });
});
```

## Cloudflare Logs, Traces, and Metrics

- **Logs:** `addEvent("logs", { ... })` sends structured entries to Cloudflare Logs. Use `sanitizeForLog()` on all values.
- **Traces:** Every MCP tool registration must be wrapped with `withToolTracing(...)` (`src/tracing.ts`). The production adapter uses Cloudflare Workers tracing (`import { tracing } from "cloudflare:workers"` and `tracing.startSpan(name)`) to create one span per tool call.
- **Metrics:** Increment counters via `addEvent("metrics", { name: "...", value: 1 })` for request counts, error rates, and tenant-specific metrics.

### Span Lifecycle (actual implementation)

For each wrapped tool call, `withToolTracing(toolName, schema, handler, adapter, getTenant?)`:

1. Creates a span named `mcp.${toolName}` via `adapter.startSpan(...)` (best-effort; if span creation fails, the handler still executes).
2. Sets attributes (best-effort, each isolated): `tool.name`, `tool.args.summary` (from `schema.description ?? ""`), and `tenant.id` when `getTenant()` returns a non-null tenant (`tenant.orgId`). No sentinel tenant ID is recorded when tenant is null.
3. Executes the original handler and preserves its original return value or thrown value.
4. Sets `result.status` (best-effort):
   - `"ok"` for a successful (non-error) result
   - `"fail"` for a returned MCP error result (`isError === true`)
   - `String(safeErrorCode(error))` for a thrown exception
5. Attempts `span.end()` once after status setting (final cleanup step before returning/rethrowing). End/attribute/tracing failures are isolated and never replace the handler outcome.

### Span Attributes (Required per Tool)

| Attribute | Value |
| --- | --- |
| `tool.name` | The MCP tool name (e.g., `"get-reports"`) |
| `tool.args.summary` | The tool schema description (`schema.description`) |
| `tenant.id` | The resolved tenant org ID (`tenant.orgId`) when a non-null tenant exists. Omitted when tenant is null; no sentinel value such as "unauthenticated" is permitted. |
| `result.status` | `"ok"` on success, `"fail"` on returned MCP error (`isError === true`), `String(safeErrorCode(error))` on thrown exception (never `"error"`) |

## Diagnosis Playbook

Common issues and their quick fixes:

| Symptom | Likely Cause | Fix |
| --- | --- | --- |
| `addEvent` entries missing from Logs | Log/event call not executed in the request path, or log emission failed | Confirm the code path runs and log values are sanitized/serializable |
| `safeErrorCode` returns `500` for a known app error | Error class not recognized by the mapper | Add/confirm the error class mapping in `src/safeErrorCode.ts` (it recognizes `NotFoundError`/`ValidationError` from `errors.ts` and `orders.ts`) |
| KV reads returning `null` | Key missing or org prefix mismatch | Use `orgKey(prefix)` helper; ensure tenant is set before reads |
| Traces missing `tenant.id` | Tenant resolver returned `null` (or no tenant context) or resolver threw | Pass `() => tenant` to `withToolTracing(...)`; tenant ID is intentionally omitted when tenant is null. Resolver/tracing failures are isolated and do not fail the handler. |
| Traces missing `result.status` or attributes | Span creation/attribute/end call failed (best-effort tracing) | Inspect Worker logs/runtime errors; tracing failures are isolated so the tool result may still succeed. Verify wrapper usage and adapter/runtime tracing availability. |

## Checklist Separation

The submission checklist is split into two categories:

- **Architecture checks** (run via `scripts/check-architecture.sh`): tenant scoping, KV prefixing, elicitation sealing, span attributes.
- **Functional checks** (run via `npm test` + `npm run test:tenancy:live`): tool correctness, data validation, cross-tenant isolation.

Do not merge these categories �?" each has its own rubric and grading criteria.

## withToolTracing Migration Snippet

When adding tracing to a tool registration, wrap the handler with `withToolTracing(...)` and pass the tenant resolver from the enclosing registration scope:

```ts
import { withToolTracing, productionAdapter } from "./tracing";

server.registerTool(
  "my_tool",
  {
    description: "Describe what the tool does.",
    inputSchema: myToolSchema,
    // ...annotations/outputSchema/etc.
  },
  withToolTracing(
    "my_tool",
    myToolSchema,
    async (input) => {
      // handler logic; return normal result or MCP error result
      return { content: [{ type: "text", text: "ok" }] };
    },
    productionAdapter,
    () => tenant,
  ),
);
```

Notes (from `src/tracing.ts` / `src/safeErrorCode.ts`):
- `result.status` is `"ok"` on success, `"fail"` for returned MCP errors (`isError === true`), and `String(safeErrorCode(error))` for thrown exceptions.
- `safeErrorCode(...)` maps `NotFoundError` to `404`, `ValidationError` to `400`, and unknown `Error`/non-`Error` values to `500`.
- Tracing is best-effort: span/attribute/end failures do not replace handler results or thrown values.
