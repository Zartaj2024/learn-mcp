import { z } from "zod";

/**
 * Step 16 shared security helpers.
 *
 * - Tenant identifiers never come from tool input, so a request that tries to
 *   send one is refused before the tool runs (defense in depth with the
 *   token-derived tenant context).
 * - Least privilege: a scope map per tool, enforced when the access token
 *   carries mcp:* scopes. The D1 role check stays the second guard.
 * - One structured audit line per tool call, with no arguments and no
 *   secrets or full personal data.
 */

/** Field names an attacker might use to impersonate another company. */
export const FORBIDDEN_INPUT_FIELDS = [
  "org_id",
  "orgid",
  "organization",
  "organization_id",
  "organizationid",
  "company",
  "company_id",
  "companyid",
  "tenant",
  "tenant_id",
  "tenantid",
  "user_id",
  "userid",
  "userId",
  "role",
  "roles",
  "admin",
  "is_admin",
  "owner",
  "is_owner",
] as const;

function normaliseKey(key: string): string {
  return key.replace(/[^a-z0-9]/gi, "").toLowerCase();
}

const forbiddenNormalised = new Set(FORBIDDEN_INPUT_FIELDS.map(normaliseKey));

/**
 * Returns the first forbidden field found in a raw tool call's arguments,
 * or null. Walks nested objects and arrays so a wrapped payload cannot hide
 * a tenant field.
 */
export function findForbiddenInputField(value: unknown): string | null {
  if (Array.isArray(value)) {
    for (const item of value) {
      const found = findForbiddenInputField(item);
      if (found !== null) return found;
    }
    return null;
  }
  if (value === null || typeof value !== "object") return null;
  for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
    if (forbiddenNormalised.has(normaliseKey(key))) return key;
    const found = findForbiddenInputField(child);
    if (found !== null) return found;
  }
  return null;
}

/** JSON-RPC error for a request that tried to choose its own tenant. */
export function forbiddenFieldResponse(field: string): Response {
  return new Response(
    JSON.stringify({
      jsonrpc: "2.0",
      error: {
        code: -32602,
        message: `The field "${field}" is not accepted. The company and user come only from the verified access token.`,
      },
      id: null,
    }),
    { status: 400, headers: { "content-type": "application/json" } },
  );
}

/** The scope each tool needs. Read tools need read; writes need write; admin writes need admin. */
export const TOOL_SCOPES: Readonly<Record<string, "mcp:read" | "mcp:write" | "mcp:admin">> = {
  list_orders: "mcp:read",
  get_sales_summary: "mcp:read",
  show_order_form: "mcp:read",
  create_order: "mcp:write",
  submit_draft: "mcp:write",
  add_to_draft: "mcp:write",
  clear_draft: "mcp:write",
  bulk_import_orders: "mcp:write",
  start_sales_report: "mcp:write",
  generate_sales_report: "mcp:write",
  approve_report: "mcp:admin",
  cancel_report_task: "mcp:write",
  answer_report_task: "mcp:write",
  set_sales_threshold: "mcp:admin",
  add_policy_document: "mcp:admin",
  remove_member: "mcp:admin",
  search_policies: "mcp:read",
  search_products: "mcp:read",
  list_skills: "mcp:read",
  call_skill: "mcp:read",
  list_recent_events: "mcp:read",
};

export function requiredScope(tool: string): "mcp:read" | "mcp:write" | "mcp:admin" {
  return TOOL_SCOPES[tool] ?? "mcp:write";
}

/**
 * True when the token may call the tool. Tokens that carry no mcp:* scopes
 * at all (the authorization server's current default) fall back to the D1
 * role/organization checks; tokens that do carry scopes must include the
 * tool's scope, so a read-only token can never write.
 */
export function scopeAllows(tool: string, scopes: readonly string[]): boolean {
  const mcpScopes = scopes.filter((scope) => scope.startsWith("mcp:"));
  if (mcpScopes.length === 0) return true;
  const needed = requiredScope(tool);
  if (needed === "mcp:read") return mcpScopes.includes("mcp:read") || mcpScopes.includes("mcp:write") || mcpScopes.includes("mcp:admin");
  if (needed === "mcp:write") return mcpScopes.includes("mcp:write") || mcpScopes.includes("mcp:admin");
  return mcpScopes.includes("mcp:admin");
}

const SECRET_KEY = /(secret|token|password|passwd|authorization|cookie|api[-_]?key|connection[-_]?string|private[-_]?key)/i;
const EMAIL = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi;

/**
 * Remove secrets and personal data before anything reaches a log. Applied to
 * every value the audit line carries, so a future field cannot leak by
 * accident.
 */
export function sanitizeForLog(value: unknown, depth = 0): unknown {
  if (depth > 4) return "[truncated]";
  if (typeof value === "string") {
    return value.replace(EMAIL, "[email]").slice(0, 200);
  }
  if (typeof value === "number" || typeof value === "boolean" || value === null) {
    return value;
  }
  if (Array.isArray(value)) {
    return value.slice(0, 20).map((item) => sanitizeForLog(item, depth + 1));
  }
  if (typeof value === "object" && value !== undefined) {
    const out: Record<string, unknown> = {};
    for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
      out[key] = SECRET_KEY.test(key) ? "[redacted]" : sanitizeForLog(child, depth + 1);
    }
    return out;
  }
  return undefined;
}

export interface AuditEntry {
  tool: string;
  orgId: string;
  userId: string;
  role: string;
  outcome: "ok" | "error";
  scope?: string;
  durationMs?: number;
}

/** One line per tool call: who, what, when and the result, never the arguments. */
export function auditToolCall(entry: AuditEntry): void {
  console.log(
    JSON.stringify(
      sanitizeForLog({
        event: "mcp.audit",
        at: new Date().toISOString(),
        tool: entry.tool,
        orgId: entry.orgId,
        userId: entry.userId,
        role: entry.role,
        outcome: entry.outcome,
        scope: entry.scope,
        durationMs: entry.durationMs,
      }),
    ),
  );
}

/** Zod helper: reject unknown keys so a client cannot smuggle extra fields. */
export function strictObject<T extends z.ZodRawShape>(shape: T) {
  return z.object(shape).strict();
}
