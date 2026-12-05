import { McpServer } from "@modelcontextprotocol/server";
import { registerCompanyTools } from "./companies";
import type { Db } from "./db";
import type { MembershipDirectory } from "./directory";
import { registerProductionTools } from "./orders";
import { registerSalesTools } from "./sales";
import type { SettingsCache } from "./settings-cache";
import type { TenantContext } from "./types";

/** The auth-side services the company tools need. */
export interface CompanyDependencies {
  directory: MembershipDirectory;
  cache: SettingsCache;
}

/**
 * Build a fresh MCP server for one request. The tenant context and database
 * client come from the request, so no tenant data is kept in Worker memory.
 * Tool code receives only the tenant-aware client; it never learns whether the
 * company is on the shared or a dedicated database.
 */
export function createServer(
  tenant: TenantContext | null,
  db: Db,
  dependencies: CompanyDependencies,
): McpServer {
  const server = new McpServer(
    {
      name: "learn-mcp-step-07",
      version: "1.0.0",
    },
    {
      instructions:
        "Signed-in users use Stockroom's multi-tenant sales database through fixed, parameterized tools. The company, user and role come only from the verified OAuth token and are re-checked on every request. Shared companies use shared tables with row-level security; an enterprise company uses its own database behind the same tools. No tool accepts a company or user ID, and no tool can switch the company a token speaks for.",
    },
  );

  registerSalesTools(server, tenant, db);
  registerProductionTools(server, tenant, db);
  registerCompanyTools(
    server,
    tenant,
    db,
    dependencies.directory,
    dependencies.cache,
  );
  return server;
}
