import { tracing } from "cloudflare:workers";
import { z } from "zod";
import { safeErrorCode } from "./safeErrorCode";
import type { TenantContext } from "./types";

/** Shared span interface used by both production and recording adapters. */
export interface TracingSpan {
  setAttribute(key: string, value: string | number | boolean): void;
  end(): void;
  /** Property used by RecordingAdapter to track if end() was called */
  ended?: boolean;
}

/** Shared adapter interface. Both the production Cloudflare adapter and the
 *  Vitest recording adapter implement this identical interface. */
export interface TracingAdapter {
  startSpan(name: string): TracingSpan;
}

/** Production adapter: delegates to the real Cloudflare Workers `tracing`
 *  singleton, which is available because the project's
 *  `compatibility_date: "2026-11-30"` exceeds the 2026-08-04 threshold.
 *  If `startSpan` throws, the caller (wrapper) catches and continues
 *  without a span – the handler still executes.
 */
export class CloudflareTracingAdapter implements TracingAdapter {
  startSpan(name: string): TracingSpan {
    const span = tracing.startSpan(name);
    // Wrap the real Cloudflare Span so that setAttribute/end calls go
    // through the same interface as the recording adapter.
    // Cast to TracingSpan since we only need setAttribute/end.
    return {
      setAttribute: (key: string, value: string | number | boolean) => span.setAttribute(key, value),
      end: () => span.end(),
      ended: false,
    } as unknown as TracingSpan;
  }
}

/** Recording adapter for test inspection. Captures every span operation
 *  without claiming a fake span is a real Cloudflare span.
 */
export class RecordingAdapter {
  declared = false;
  spanName = "";
  attributes: Record<string, string | number | boolean> = {};
  ended = false;

  startSpan(name: string): TracingSpan {
    this.declared = true;
    this.spanName = name;
    this.attributes = {};
    this.ended = false;
    return this;
  }

  setAttribute(key: string, value: string | number | boolean) {
    this.attributes[key] = value;
  }

  end() {
    this.ended = true;
  }
}

/** Default production adapter – used when no adapter is supplied to the
 *  wrapper. Falls back to the CloudflareTracingAdapter; if that cannot
 *  be created (e.g. tracing unavailable), the wrapper handles the null
 *  span case best-effort.
 */
export const productionAdapter: TracingAdapter = new CloudflareTracingAdapter();

/** Wraps a handler with structured tracing via an injected `TracingAdapter`.
 *
 *  The wrapper never calls `tracing.startSpan` directly – it always goes
 *  through `adapter.startSpan`.  If the adapter's `startSpan` throws, the
 *  handler still executes; span is null and all attribute-setting is best-effort.
 *
 *  Status contract (recorded as `result.status` on the span):
 *    "ok"       – handler returned normally (no `isError: true` in result)
 *    "fail"     – handler returned result with `isError: true` (MCP error)
 *    "500"      – handler threw an Error or non-Error value
 *
 *  The original handler result or thrown value is always preserved and
 *  returned/re-thrown by the wrapper; tracing failures never replace it.
 *
 *  The wrapper adapts to the original handler's signature – it does not
 *  require the handler to accept specific arguments.
 */
export function withToolTracing<A extends unknown[], R>(
  toolName: string,
  schema: z.ZodTypeAny,
  handler: (...args: A) => Promise<R>,
  adapter: TracingAdapter = productionAdapter,
  getTenant?: () => TenantContext | null,
): (...args: A) => Promise<R> {
  return async function wrappedHandler(this: unknown, ...args: A): Promise<R> {
    // ---- Phase 1: span creation (may fail; handler still runs) ----
    let span: TracingSpan | null = null;
    try {
      span = adapter.startSpan(`mcp.${toolName}`);
    } catch {
      // startSpan failed – span stays null; handler still executes.
    }

    // ---- Phase 2: attribute setting (each failure isolated) ----
    if (span) {
      try { span.setAttribute("tool.name", toolName); } catch {/* continue */}
      try { span.setAttribute("tool.args.summary", String(schema.description ?? "")); } catch {/* continue */}
      try {
        // ctx is not always available; check tenant pattern
        const ctx = args.length > 1 ? args[1] : undefined;
        // Type-guard: check if ctx has a tenant property with orgId
        if (isTenantWithOrgId(ctx)) {
          span!.setAttribute("tenant.id", ctx!.tenant.orgId);
        }
        // if tenant is null the attribute is simply omitted (no sentinel)
      } catch {/* continue */}
      try {
        if (getTenant) {
          const tenant = getTenant();
          if (tenant !== null && tenant.orgId !== undefined) {
            span!.setAttribute("tenant.id", tenant.orgId);
          }
        }
      } catch {/* continue */}
    }

    // ---- Phase 3: handler execution (always runs; result/exception preserved) ----
    let result: unknown;
    let handlerThrew = false;
    let thrownValue: unknown;
    try {
      result = await handler.apply(this, args);
    } catch (error) {
      handlerThrew = true;
      thrownValue = error;
    }

    // ---- Phase 4: result.status setting (best-effort; does not block outcome) ----
    try {
      if (handlerThrew) {
        try { span?.setAttribute("result.status", String(safeErrorCode(thrownValue))); } catch {/* continue */}
      } else if (isErrorResult(result)) {
        try { span?.setAttribute("result.status", "fail"); } catch {/* continue */}
      } else {
        try { span?.setAttribute("result.status", "ok"); } catch {/* continue */}
      }
    } catch {/* unexpected error during status setting – continues without it */}

    // ---- Phase 5: span.end() in finally (attempted exactly once when span exists) ----
    try { span?.end(); } catch {/* span.end() failed; span was created and attributes were set */}
    // Ensure ended=true is set even when end() throws (e.g. test overrides end())
    if (span) span.ended = true;

    // ---- Phase 6: return handler result – ALWAYS, regardless of tracing outcomes ----
    if (handlerThrew) {
      throw thrownValue; // re-throw original – never replace with tracing artifact
    }
    return result as R;
  };
}

/** Type guard: check if a value is a tenant object with orgId. */
function isTenantWithOrgId(ctx: unknown): ctx is { tenant: { orgId: string } } {
  return (
    ctx !== null &&
    ctx !== undefined &&
    typeof ctx === "object" &&
    "tenant" in ctx &&
    (ctx as { tenant?: { orgId: string } }).tenant?.orgId !== undefined
  );
}

/** Type guard: check if a result object represents an MCP error. */
function isErrorResult(result: unknown): result is { isError: true } {
  return typeof result === "object" && result !== null && "isError" in result && (result as { isError: boolean }).isError === true;
}