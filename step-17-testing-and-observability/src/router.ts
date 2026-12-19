import { pgDb, type Db } from "./db";
import { SHARED_BINDING } from "./tenancy";
import type { TenantContext } from "./types";

/** The bindings the router may read. Both exist in production and locally. */
export interface RouterEnv {
  HYPERDRIVE?: Hyperdrive;
  HYPERDRIVE_ENTERPRISE?: Hyperdrive;
  DATABASE_URL?: string;
  ENTERPRISE_DATABASE_URL?: string;
}

/**
 * Turn a binding name into a Postgres connection string. Shared companies use
 * the pooled shared config; a dedicated company uses its own Hyperdrive
 * config. Local `wrangler dev` falls back to the matching `.dev.vars` URL.
 */
export function connectionStringFor(env: RouterEnv, binding: string): string {
  if (binding === SHARED_BINDING) {
    return env.HYPERDRIVE?.connectionString ?? env.DATABASE_URL ?? "";
  }
  if (binding === "HYPERDRIVE_ENTERPRISE") {
    return (
      env.HYPERDRIVE_ENTERPRISE?.connectionString ??
      env.ENTERPRISE_DATABASE_URL ??
      ""
    );
  }
  throw new Error(`Unknown tenant database binding: ${binding}`);
}

/**
 * The only place that turns a tenant context into a database client. Tool code
 * receives the result and never learns whether the company is shared or
 * dedicated.
 */
export function tenantDb(env: RouterEnv, tenant: TenantContext): Db {
  return pgDb(connectionStringFor(env, tenant.databaseBinding));
}
