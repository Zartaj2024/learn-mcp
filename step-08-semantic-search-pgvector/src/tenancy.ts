import type { Db } from "./db";
import { resolveIdentity } from "./identity";
import type {
  AuthIdentity,
  TenantContext,
  TenantEnvelope,
  TenantTier,
} from "./types";

export const SHARED_BINDING = "HYPERDRIVE";
export const DEFAULT_DEDICATED_BINDING = "HYPERDRIVE_ENTERPRISE";

interface TenantRow {
  [column: string]: unknown;
  tier: string;
  database_binding: string | null;
}

/**
 * Resolve the caller once per request. Membership and role come from D1 on
 * every call, so a removed member or demoted admin loses access immediately.
 * The tier comes from the control-plane `public.tenants` table; a company with
 * no row is on the shared tier.
 */
export async function resolveTenant(
  authDb: D1Database,
  registry: Db,
  claims: Record<string, unknown>,
): Promise<TenantContext | null> {
  const identity = await resolveIdentity(authDb, claims);
  if (identity === null) return null;

  const rows = await registry.query<TenantRow>(
    "SELECT tier, database_binding FROM public.tenants WHERE org_id = $1",
    [identity.orgId],
  );
  const tier: TenantTier = rows[0]?.tier === "dedicated" ? "dedicated" : "shared";
  const databaseBinding =
    tier === "dedicated"
      ? (rows[0]?.database_binding ?? DEFAULT_DEDICATED_BINDING)
      : SHARED_BINDING;

  return { ...identity, tier, databaseBinding };
}

export function isAdmin(identity: AuthIdentity): boolean {
  return identity.role === "admin" || identity.role === "owner";
}

/** KV key and cache prefix, for example `org:<orgId>:settings`. */
export function tenantKey(
  tenant: Pick<TenantContext, "orgId">,
  ...parts: string[]
): string {
  return ["org", tenant.orgId, ...parts].join(":");
}

/**
 * Durable Object name. A tenant context includes the user, so the default is
 * per-user state (`org:<orgId>:user:<userId>:...`). Pass only an `orgId` for
 * company-wide state (`org:<orgId>:...`). Two companies can never share a name.
 */
export function tenantObjectName(
  tenant: Pick<TenantContext, "orgId"> & Partial<Pick<TenantContext, "userId">>,
  ...parts: string[]
): string {
  const userPart = tenant.userId ? ["user", tenant.userId] : [];
  return ["org", tenant.orgId, ...userPart, ...parts].join(":");
}

export function tenantEnvelope(
  tenant: Pick<TenantContext, "orgId" | "userId">,
  requestId: string = crypto.randomUUID(),
): TenantEnvelope {
  return { orgId: tenant.orgId, userId: tenant.userId, requestId };
}
