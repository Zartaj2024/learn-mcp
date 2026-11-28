import { McpServer } from "@modelcontextprotocol/server";
import type { Db } from "./db";
import { registerSalesTools } from "./sales";
import type { AuthIdentity } from "./types";

/**
 * Build a fresh MCP server for one request. The database client and identity
 * come from the request, so no tenant data is kept in Worker memory.
 */
export function createServer(identity: AuthIdentity | null, db: Db): McpServer {
  const server = new McpServer(
    {
      name: "learn-mcp-step-05",
      version: "1.0.0",
    },
    {
      instructions:
        "Signed-in users explore Stockroom's Neon sales database through read-only tools. Every query is fixed, parameterized and scoped to the company in the verified OAuth token.",
    },
  );

  registerSalesTools(server, identity, db);
  return server;
}
