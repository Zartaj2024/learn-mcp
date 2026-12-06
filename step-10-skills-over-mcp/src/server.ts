import { McpServer } from "@modelcontextprotocol/server";
import { registerCompanyTools } from "./companies";
import type { Db } from "./db";
import type { MembershipDirectory } from "./directory";
import type { Embedder } from "./embeddings";
import { registerProductionTools } from "./orders";
import { registerRetrievalTools } from "./retrieval";
import { registerSalesTools } from "./sales";
import { registerSkills } from "./skills";
import type { SettingsCache } from "./settings-cache";
import type { TenantContext } from "./types";
import { registerWidgetResources } from "./widgets";

/** The services the tools need, built once per request from the Worker's env. */
export interface CompanyDependencies {
  directory: MembershipDirectory;
  cache: SettingsCache;
  /** bge-m3 in production, a deterministic stand-in in tests. */
  embedder: Embedder;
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
      name: "learn-mcp-step-10",
      version: "1.0.0",
    },
    {
      instructions:
        "Signed-in users use Stockroom's multi-tenant sales database through fixed, parameterized tools. The company, user and role come only from the verified OAuth token and are re-checked on every request. Shared companies use shared tables with row-level security; an enterprise company uses its own database behind the same tools. Policy and product searches run by meaning with pgvector inside that company's own rows, always return a document and line (or a product and its description) so answers can be cited, and abstain when nothing is close enough instead of guessing. list_orders, get_sales_summary and show_order_form also return interactive MCP Apps widgets (an orders table, a sales chart and an order form) built once with the standard @modelcontextprotocol/ext-apps APIs, so the same screen works in Claude and ChatGPT; every tool the widget calls is the same tenant-scoped tool the model uses. list_skills and call_skill provide Skills over MCP: reusable procedures (shared and per-company) that the model can discover and invoke. No tool accepts a company or user ID, and no tool can switch the company a token speaks for.",
    },
  );

  registerSalesTools(server, tenant, db);
  registerProductionTools(server, tenant, db);
  registerWidgetResources(server);
  registerCompanyTools(
    server,
    tenant,
    db,
    dependencies.directory,
    dependencies.cache,
  );
  registerRetrievalTools(server, tenant, db, dependencies.embedder);
  registerSkills(server, tenant);
  return server;
}
