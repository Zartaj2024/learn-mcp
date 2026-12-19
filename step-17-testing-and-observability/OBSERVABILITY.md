# Step 17: Observability

From AGENTS.md: from here on coding agents write most of your changes and nobody can read every line. Observability ensures every change is visible, every failure is diagnosable, and no secrets or PII leak into public logs.

## Structured Logging

- **`sanitizeForLog(value: unknown): unknown`** — Recursively redacts secrets, tokens, and PII from any value before it reaches a logger. Use it on every `addEvent`/`console.log` call.
- **`safeErrorCode(error: Error): number`** — Maps server error codes to client-safe HTTP status codes (e.g., 400 for bad input, 401 for auth failure, 500 for internal). Never log raw error stacks in production.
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
- **Traces:** Every MCP tool must start and end an OpenTelemetry span. Use the `span` binding from the Worker context.
- **Metrics:** Increment counters via `addEvent("metrics", { name: "...", value: 1 })` for request counts, error rates, and tenant-specific metrics.

### Span Attributes (Required per Tool)

| Attribute | Value |
| --- | --- |
| `tool.name` | The MCP tool name (e.g., `"get-reports"`) |
| `tool.args.summary` | The `summary` field from the tool's Zod input schema |
| `tenant.id` | The resolved `orgId` from the verified token |
| `result.status` | `"ok"` or `"fail"` (never `"error"` — use `safeErrorCode` value) |

## Diagnosis Playbook

Common issues and their quick fixes:

| Symptom | Likely Cause | Fix |
| --- | --- | --- |
| `addEvent` entries missing from Logs | Span not ended or `addEvent` called outside request context | Ensure `endSpan()` is in a `finally` block |
| `safeErrorCode` returns `undefined` | Error code not in the mapped enum | Add the error code to `src/errors.ts` mapping |
| KV reads returning `null` | Key missing or org prefix mismatch | Use `orgKey(prefix)` helper; ensure tenant is set before reads |
| Traces showing `status: undefined` | Span attributes set after `startSpan` | Set all attributes before calling `startSpan` |

## Checklist Separation

The submission checklist is split into two categories:

- **Architecture checks** (run via `scripts/check-architecture.sh`): tenant scoping, KV prefixing, elicitation sealing, span attributes.
- **Functional checks** (run via `npm test` + `npm run test:tenancy:live`): tool correctness, data validation, cross-tenant isolation.

Do not merge these categories — each has its own rubric and grading criteria.

## auditToolCall Migration Snippet

When migrating a tool to use structured tracing, add the following pattern:

```ts
import { startSpan, endSpan } from "./tracing";

export async function myTool(args: MyArgs) {
  const span = startSpan({
    name: "my-tool",
    attributes: {
      "tool.name": "my-tool",
      "tool.args.summary": args.summary,
      "tenant.id": args.orgId,
    },
  });
  try {
    const result = await doWork(args);
    endSpan(span, { status: "ok" });
    return result;
  } catch (err) {
    endSpan(span, { status: String(safeErrorCode(err)) });
    throw err;
  }
}
```