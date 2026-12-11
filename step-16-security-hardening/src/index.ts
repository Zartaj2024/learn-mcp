import { requireMcpAuth } from "@better-auth/mcp";
import { createMcpHandler } from "agents/mcp/server";
import { env } from "cloudflare:workers";
import { createAuth, type AuthEnv, type AuthInstance } from "./auth";
import { pgDb, type Db } from "./db";
import { d1Directory } from "./directory";
import { selectEmbedder } from "./embeddings";
import { chooseCompanyPage, consentPage, htmlResponse, signInPage } from "./pages";
import { connectionStringFor, tenantDb, type RouterEnv } from "./router";
import { createServer } from "./server";
import { kvSettingsCache } from "./settings-cache";
import { resolveTenant, SHARED_BINDING, tenantKey } from "./tenancy";
import type { TenantContext } from "./types";
import { getUserState, UserState } from "./durable-objects";
import {
  auditToolCall,
  findForbiddenInputField,
  forbiddenFieldResponse,
  scopeAllows,
} from "./security";
import {
  confirmationSecretProblem,
  DESTRUCTIVE_TOOLS,
  gateDestructiveCall,
} from "./confirmation";
import { inputRequired } from "@modelcontextprotocol/server";
import { processDlqMessage, processImportMessage, ORDER_IMPORTS_DLQ, type ImportMessage, type TenantEnvelope } from "./imports";
import type { ReportParams } from "./reports";
import { handleTaskRpc } from "./tasks";
import { handleEventRpc, processEventMessage } from "./events";

/** Queue name for step 15 event fan-out (one consumer, like every other queue). */
export const EVENTS_QUEUE = "learn-mcp-step-16-events";

interface WorkerEnv extends AuthEnv, RouterEnv {
  AUTH_DB: D1Database;
  SETTINGS: KVNamespace;
  /** Workers AI, for turn-the-question-into-a-vector calls (bge-m3). */
  AI: Ai;
  DATABASE_URL: string;
  ENTERPRISE_DATABASE_URL?: string;
  /** Durable Object namespace for per-user state. */
  USER_STATE: DurableObjectNamespace;
  /** Cloudflare Queue producer+consumer for background order imports. */
  ORDER_IMPORTS: Queue;
  /** Cloudflare Queue for event fan-out after the outbox commit. */
  EVENTS: Queue;
  /** Cloudflare Workflow binding for durable sales-report runs. */
  SALES_REPORT: Workflow<ReportParams>;
  /** Set to "1" only by tests, so no remote AI binding is touched. */
  TEST_EMBEDDER?: string;
  /** HMAC key for sealed confirmation state. Required in production. */
  REQUEST_STATE_SECRET: string;
}

interface McpExtra extends Record<string, unknown> {
  tenant: TenantContext;
  db: Db;
  userState: DurableObjectNamespace;
}

// One handler for the Worker module; it builds a fresh McpServer per request
// from the tenant context and database client supplied by that authenticated
// call. Nothing tenant-specific is kept in module memory.
const mcpHandler = createMcpHandler((ctx) => {
  const extra = (ctx.authInfo?.extra ?? {}) as Partial<McpExtra>;
  const workerEnv = env as unknown as WorkerEnv;
  const tenant = extra.tenant ?? null;
  const db =
    extra.db ??
    (tenant === null
      ? pgDb(connectionStringFor(workerEnv, SHARED_BINDING))
      : tenantDb(workerEnv, tenant));

  return createServer(tenant, db, {
    directory: d1Directory(workerEnv.AUTH_DB),
    cache: kvSettingsCache(workerEnv.SETTINGS),
    embedder: selectEmbedder(workerEnv),
    userState: workerEnv.USER_STATE,
    orderImports: workerEnv.ORDER_IMPORTS,
    events: workerEnv.EVENTS,
    authDb: workerEnv.AUTH_DB,
    salesReport: workerEnv.SALES_REPORT,
    requestStateSecret: workerEnv.REQUEST_STATE_SECRET,
  });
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

/** Read the tool name, raw arguments and any MRTR answers without consuming the body. */
async function readToolCall(request: Request): Promise<{
  id?: string | number | null;
  tool?: string;
  args?: unknown;
  inputResponses?: Record<string, unknown>;
  requestState?: string;
  clientSupportsElicitation: boolean;
}> {
  try {
    const text = await request.clone().text();
    if (!text) return { clientSupportsElicitation: false };
    const body = JSON.parse(text) as {
      id?: string | number | null;
      method?: string;
      params?: {
        name?: string;
        arguments?: unknown;
        inputResponses?: Record<string, unknown>;
        requestState?: string;
        _meta?: Record<string, unknown>;
      };
    };
    if (body?.method !== "tools/call") {
      return { clientSupportsElicitation: false };
    }
    const tool =
      typeof body.params?.name === "string" ? body.params.name : undefined;
    const capabilities = body.params?._meta?.[
      "io.modelcontextprotocol/clientCapabilities"
    ] as { elicitation?: unknown } | undefined;
    return {
      id: body.id ?? null,
      tool,
      args: body.params?.arguments,
      inputResponses: body.params?.inputResponses,
      requestState:
        typeof body.params?.requestState === "string"
          ? body.params.requestState
          : undefined,
      // The form-mode elicitation result is only valid on the 2026-07-28
      // revision, so older clients take the two-call fallback even if they
      // claim some elicitation support.
      clientSupportsElicitation:
        capabilities?.elicitation !== undefined &&
        request.headers.get("mcp-protocol-version") === "2026-07-28",
    };
  } catch {
    // The SDK answers malformed JSON; here we only add the security checks.
    return { clientSupportsElicitation: false };
  }
}

/** A JSON-RPC result for the first confirmation call, or a refused retry. */
function confirmationResponse(
  id: string | number | null | undefined,
  text: string,
  isError?: boolean,
): Response {
  return new Response(
    JSON.stringify({
      jsonrpc: "2.0",
      id: id ?? null,
      result: {
        content: [{ type: "text", text }],
        ...(isError ? { isError: true } : {}),
      },
    }),
    { status: 200, headers: { "content-type": "application/json" } },
  );
}

/**
 * The form-mode elicitation result for a modern client. The client shows the
 * form, then retries with inputResponses and the sealed requestState.
 */
function elicitationResponse(
  id: string | number | null | undefined,
  message: string,
  phrase: string,
  requestState: string,
): Response {
  const request = inputRequired.elicit({
    message,
    requestedSchema: {
      type: "object",
      properties: {
        phrase: {
          type: "string",
          title: "Confirmation phrase",
          description: `Type ${phrase} exactly to approve this action.`,
        },
      },
      required: ["phrase"],
    },
  });
  return new Response(
    JSON.stringify({
      jsonrpc: "2.0",
      id: id ?? null,
      result: {
        resultType: "input_required",
        inputRequests: { confirm: request },
        requestState,
      },
    }),
    { status: 200, headers: { "content-type": "application/json" } },
  );
}

function tooManyRequests(retryAfterSeconds: number): Response {
  return new Response(
    JSON.stringify({
      jsonrpc: "2.0",
      error: {
        code: -32000,
        message:
          "Rate limit exceeded. Try again in a few seconds; no data was changed.",
      },
      id: null,
    }),
    {
      status: 429,
      headers: {
        "content-type": "application/json",
        "retry-after": String(retryAfterSeconds),
      },
    },
  );
}

export default {
  async fetch(request: Request, env: WorkerEnv, ctx: ExecutionContext) {
    const path = new URL(request.url).pathname;

    // Durable Objects are reached by the tools through the USER_STATE
    // namespace, named from the verified tenant. There is deliberately no
    // public HTTP route into a DO: an earlier scaffold routed every request
    // to `org:default:user:default`, which would have crossed tenants.
    if (path.startsWith("/mcp/durable-object/")) {
      return new Response("Not found", { status: 404 });
    }

    if (path === "/mcp") {
      const auth = getAuth();
      const protectedHandler = requireMcpAuth(
        auth,
        async (authorizedRequest, claims) => {
          // The control plane lives in the shared database. Reading it does
          // not touch business data, so it runs outside a tenant transaction.
          const registry = pgDb(connectionStringFor(env, SHARED_BINDING));
          const tenant = await resolveTenant(
            env.AUTH_DB,
            registry,
            claims as Record<string, unknown>,
          );
          if (tenant === null) {
            return rpcForbidden(
              "Your access token has no active company membership.",
            );
          }

          // The router picks the shared or the dedicated database. Everything
          // below this line, including every tool, is tier-unaware.
          const db = tenantDb(env, tenant);

          // One structured line per call makes it possible to confirm which
          // database a company's queries reached in `wrangler tail`.
          console.log(
            JSON.stringify({
              event: "mcp.request",
              tenant: tenantKey(tenant),
              userId: tenant.userId,
              role: tenant.role,
              tier: tenant.tier,
              databaseBinding: tenant.databaseBinding,
            }),
          );

          const scopes =
            typeof claims.scope === "string"
              ? claims.scope.split(" ").filter(Boolean)
              : [];

          // Step 16 checks run before the MCP handler sees the call:
          // 1. no tenant identifiers in input,
          // 2. the token's scopes cover the tool,
          // 3. the per-user rate limit has room.
          const call = await readToolCall(authorizedRequest);
          if (call.tool !== undefined) {
            const forbidden = findForbiddenInputField(call.args);
            if (forbidden !== null) return forbiddenFieldResponse(forbidden);
            if (!scopeAllows(call.tool, scopes)) {
              return rpcForbidden(
                `This access token is missing the scope required for ${call.tool}.`,
              );
            }
            const limiter = getUserState(
              env.USER_STATE,
              tenant.orgId,
              tenant.userId,
            );
            const limited = await limiter.fetch(
              "https://durable-object/rate-limit",
            );
            if (limited.status === 429) return tooManyRequests(5);
            if (DESTRUCTIVE_TOOLS.has(call.tool)) {
              const secretProblem = confirmationSecretProblem(
                env.REQUEST_STATE_SECRET,
              );
              if (secretProblem !== null) {
                return confirmationResponse(
                  call.id,
                  `This server cannot confirm a destructive action: ${secretProblem} Set REQUEST_STATE_SECRET as a Worker secret and try again.`,
                  true,
                );
              }
              const gate = await gateDestructiveCall({
                secret: env.REQUEST_STATE_SECRET,
                tool: call.tool,
                tenant: { orgId: tenant.orgId, userId: tenant.userId },
                args: call.args,
                allowElicitation: call.clientSupportsElicitation,
                inputResponses: call.inputResponses,
                requestState: call.requestState,
              });
              if (gate.action === "elicit") {
                return elicitationResponse(
                  call.id,
                  gate.message,
                  gate.phrase,
                  gate.requestState,
                );
              }
              if (gate.action === "stop") {
                return confirmationResponse(call.id, gate.text, gate.isError);
              }
            }
          }
          const startedAt = Date.now();

          // Events and Tasks methods are served before the ordinary MCP
          // handler. Both require the verified tenant context above.
          const eventResponse = await handleEventRpc(authorizedRequest, {
            tenant,
            db,
            userState: env.USER_STATE,
            authDb: env.AUTH_DB,
          });
          if (eventResponse !== null) return eventResponse;

          const taskResponse = await handleTaskRpc(authorizedRequest, {
            tenant,
            db,
            workflow: env.SALES_REPORT,
            authDb: env.AUTH_DB,
          });
          if (taskResponse !== null) return taskResponse;

          const mcpResponse = await mcpHandler.fetch(authorizedRequest, {
            authInfo: {
              token: bearerToken(authorizedRequest),
              clientId:
                typeof claims.client_id === "string" ? claims.client_id : "",
              scopes,
              extra: { tenant, db },
            },
          });
          if (call.tool !== undefined) {
            auditToolCall({
              tool: call.tool,
              orgId: tenant.orgId,
              userId: tenant.userId,
              role: tenant.role,
              outcome: mcpResponse.ok ? "ok" : "error",
              scope: scopes.join(" "),
              durationMs: Date.now() - startedAt,
            });
          }
          return mcpResponse;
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

  /** Consumer for the order-imports queues and the event fan-out queue. */
  async queue(batch: MessageBatch, env: WorkerEnv, _ctx: ExecutionContext) {
    if (batch.queue === EVENTS_QUEUE) {
      for (const message of batch.messages) {
        const body = (message.body ?? {}) as {
          orgId?: string;
          userId?: string;
          requestId?: string;
        };
        if (!body.orgId) {
          message.ack();
          continue;
        }
        try {
          const registry = pgDb(connectionStringFor(env, SHARED_BINDING));
          const tenantRows = await registry.query<{ tier: string; database_binding: string | null }>(
            "SELECT tier, database_binding FROM public.tenants WHERE org_id = $1",
            [body.orgId],
          );
          const tier = tenantRows[0]?.tier === "dedicated" ? "dedicated" : "shared";
          const tenant: TenantContext = {
            orgId: body.orgId,
            userId: "service",
            role: "member",
            tier,
            databaseBinding:
              tier === "dedicated"
                ? (tenantRows[0]?.database_binding ?? "HYPERDRIVE_ENTERPRISE")
                : SHARED_BINDING,
          };
          await processEventMessage(body.orgId, tenantDb(env, tenant), {
            userState: env.USER_STATE,
            authDb: env.AUTH_DB,
          });
          message.ack();
        } catch (error) {
          console.error(JSON.stringify({ event: "event.queue.error", orgId: body.orgId, error: String(error) }));
          message.retry();
        }
      }
      return;
    }

    const isDlq = batch.queue === ORDER_IMPORTS_DLQ;
    // Our two consumers; route by queue name.
    const handler = isDlq ? processDlqMessage : processImportMessage;

    for (const message of batch.messages) {
      const body = (message.body ?? {}) as Partial<ImportMessage>;
      const envelope = (body.envelope ?? {}) as Partial<TenantEnvelope>;
      const orgId = typeof envelope.orgId === "string" ? envelope.orgId : "";
      const userId = typeof envelope.userId === "string" ? envelope.userId : "";
      const requestId = typeof envelope.requestId === "string" ? envelope.requestId : "";

      try {
        if (!orgId || !userId || !requestId || !body.import_id || !Array.isArray(body.rows)) {
          message.ack(); // invalid message; don't retry poison
          continue;
        }

        // Re-resolve which database this company uses (shared vs dedicated).
        const registry = pgDb(connectionStringFor(env, SHARED_BINDING));
        const tenantRows = await registry.query<{ tier: string; database_binding: string | null }>(
          "SELECT tier, database_binding FROM public.tenants WHERE org_id = $1",
          [orgId],
        );
        const tier = tenantRows[0]?.tier === "dedicated" ? "dedicated" : "shared";
        const databaseBinding =
          tier === "dedicated"
            ? (tenantRows[0]?.database_binding ?? "HYPERDRIVE_ENTERPRISE")
            : SHARED_BINDING;

        const tenant: TenantContext = {
          orgId,
          userId,
          role: "member",
          tier: tier === "dedicated" ? "dedicated" : "shared",
          databaseBinding,
        };
        const db = tenantDb(env, tenant);

        await handler(body as ImportMessage, {
          tenant,
          db,
          authDb: env.AUTH_DB,
        });
        message.ack();
      } catch (error) {
        console.error(JSON.stringify({ event: "queue.error", queue: batch.queue, importId: body.import_id, error: String(error) }));
        if (isDlq || handler === processDlqMessage) {
          // Don't retry DLQ indefinitely
          message.ack();
        } else {
          message.retry();
        }
      }
    }
  },
} satisfies ExportedHandler<WorkerEnv>;

export { UserState };
export { SalesReportWorkflow } from "./reports";

