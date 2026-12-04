import { McpServer } from "@modelcontextprotocol/server";
import type { Db } from "./db";
import { registerProductionTools } from "./orders";
import { registerSalesTools } from "./sales";
import type { AuthIdentity } from "./types";

/**
 * Build a fresh MCP server for one request. The database client and identity
 * come from the request, so no tenant data is kept in Worker memory.
 */
export function createServer(identity: AuthIdentity | null, db: Db): McpServer {
  const server = new McpServer(
    {
      name: "learn-mcp-step-06",
      version: "1.0.0",
    },
    {
      instructions:
        "Signed-in users use Stockroom's Neon sales database through fixed, parameterized tools. Reads are paged and summarized; writes run in a transaction. The company comes only from the verified OAuth token, and Postgres row-level security enforces it as a second guard.",
    },
  );

  registerSalesTools(server, identity, db);
  registerProductionTools(server, identity, db);
  return server;
}
