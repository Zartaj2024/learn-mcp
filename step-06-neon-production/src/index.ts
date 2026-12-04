import { requireMcpAuth } from "@better-auth/mcp";
import { createMcpHandler } from "agents/mcp/server";
import { env } from "cloudflare:workers";
import { createAuth, type AuthEnv, type AuthInstance } from "./auth";
import { pgDb, type Db } from "./db";
import { resolveIdentity } from "./identity";
import { chooseCompanyPage, consentPage, htmlResponse, signInPage } from "./pages";
import { createServer } from "./server";
import type { AuthIdentity } from "./types";

interface WorkerEnv extends AuthEnv {
  DATABASE_URL: string;
  HYPERDRIVE?: Hyperdrive;
}

interface McpExtra extends Record<string, unknown> {
  identity: AuthIdentity;
  db: Db;
}

/**
 * Hyperdrive supplies a pooled connection string in production. Locally
 * `wrangler dev` gets one from scripts/dev.ts, and `DATABASE_URL` is the
 * fallback for a plain `wrangler dev` with the dev branch.
 */
function connectionString(workerEnv: WorkerEnv): string {
  return workerEnv.HYPERDRIVE?.connectionString ?? workerEnv.DATABASE_URL ?? "";
}

// One handler for the Worker module; it builds a fresh McpServer per request
// from the identity and database client supplied by that authenticated call.
const mcpHandler = createMcpHandler((ctx) => {
  const extra = (ctx.authInfo?.extra ?? {}) as Partial<McpExtra>;
  const db =
    extra.db ?? pgDb(connectionString(env as unknown as WorkerEnv));
  return createServer(extra.identity ?? null, db);
});

let authInstance: AuthInstance | undefined;
function getAuth(): AuthInstance {
  authInstance ??= createAuth(env as unknown as AuthEnv);
  return authInstance;
}

function bearerToken(request: Request): string {
  const header = request.headers.get("authorization") ?? "";
  return header.replace(/^Bearer\s+/i, "");
}

function rpcForbidden(message: string): Response {
  return new Response(
    JSON.stringify({
      jsonrpc: "2.0",
      error: { code: -32001, message },
      id: null,
    }),
    { status: 403, headers: { "content-type": "application/json" } },
  );
}

export default {
  async fetch(request: Request, env: WorkerEnv, ctx: ExecutionContext) {
    const path = new URL(request.url).pathname;

    if (path === "/mcp") {
      const auth = getAuth();
      const protectedHandler = requireMcpAuth(
        auth,
        async (authorizedRequest, claims) => {
          const identity = await resolveIdentity(
            env.AUTH_DB,
            claims as Record<string, unknown>,
          );
          if (identity === null) {
            return rpcForbidden(
              "Your access token has no active company membership.",
            );
          }

          return mcpHandler.fetch(authorizedRequest, {
            authInfo: {
              token: bearerToken(authorizedRequest),
              clientId:
                typeof claims.client_id === "string" ? claims.client_id : "",
              scopes:
                typeof claims.scope === "string" ? claims.scope.split(" ") : [],
              extra: { identity, db: pgDb(connectionString(env)) },
            },
          });
        },
        { resource: env.MCP_RESOURCE_URL },
      );
      return protectedHandler(request);
    }

    if (path === "/health") {
      return new Response("ok", { headers: { "content-type": "text/plain" } });
    }

    if (path === "/sign-in") return htmlResponse(signInPage());
    if (path === "/consent") return htmlResponse(consentPage());
    if (path === "/choose-company") return htmlResponse(chooseCompanyPage());

    if (path.startsWith("/api/auth/") || path.startsWith("/.well-known/")) {
      return getAuth().handler(request);
    }

    return new Response("Not found", { status: 404 });
  },
} satisfies ExportedHandler<WorkerEnv>;
