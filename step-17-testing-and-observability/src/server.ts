import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { withToolTracing, productionAdapter } from "./tracing";
import { registerCompanyTools } from "./companies";
import type { Db } from "./db";
import type { MembershipDirectory } from "./directory";
import type { Embedder } from "./embeddings";
import { NotFoundError, ValidationError } from "./errors";
import {
  confirmationFields,
  confirmationPrompt,
  confirmationRefusal,
  mintConfirmation,
  verifyConfirmation,
} from "./confirmation";
import { createOrder, registerProductionTools } from "./orders";
import { registerRetrievalTools } from "./retrieval";
import { registerSalesTools } from "./sales";
import { registerSkills } from "./skills";
import type { SettingsCache } from "./settings-cache";
import type { TenantContext } from "./types";
import { registerWidgetResources } from "./widgets";
import { registerImportTools } from "./imports";
import { registerReportTools, type ReportParams } from "./reports";
import { registerTaskTools } from "./tasks";
import { enqueueEvents, registerEventTools } from "./events";
import {
  addToDraftSchema,
  clearDraftSchema,
  submitDraftSchema,
  viewDraftSchema,
  getUserState,
} from "./durable-objects";

/** The services the tools need, built once per request from the Worker's env. */
export interface CompanyDependencies {
  directory: MembershipDirectory;
  cache: SettingsCache;
  /** bge-m3 in production, a deterministic stand-in in tests. */
  embedder: Embedder;
  /** Durable Object namespace for per-user state. */
  userState?: DurableObjectNamespace;
  /** Cloudflare Queue producer for background order imports. */
  orderImports?: Queue;
  /** Cloudflare Queue producer for event fan-out. */
  events?: Queue;
  /** D1 auth DB for permission re-checks. */
  authDb?: D1Database;
  /** Cloudflare Workflow binding for durable sales-report runs. */
  salesReport?: Workflow<ReportParams>;
  /** HMAC key for sealed confirmation state (REQUEST_STATE_SECRET). */
  requestStateSecret?: string;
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
      name: "learn-mcp-step-17",
      version: "1.0.0",
    },
    {
      instructions:
        "Signed-in users use Stockroom's multi-tenant sales database through fixed, parameterized tools. The company, user and role come only from the verified OAuth token and are re-checked on every request. Shared companies use shared tables with row-level security; an enterprise company uses its own database behind the same tools. Policy and product searches run by meaning with pgvector inside that company's own rows, always return a document and line (or a product and its description) so answers can be cited, and abstain when nothing is close enough instead of guessing. list_orders, get_sales_summary and show_order_form also return interactive MCP Apps widgets (an orders table, a sales chart and an order form) built once with the standard @modelcontextprotocol/ext-apps APIs, so the same screen works in Claude and ChatGPT; every tool the widget calls is the same tenant-scoped tool the model uses. list_skills and call_skill provide Skills over MCP: reusable procedures (shared and per-company) that the model can discover and invoke. start_sales_report starts a durable Cloudflare Workflow that builds a year-end report in retry-safe steps, saves it, and waits for an admin's approval event; get_report_status checks a run and approve_report lets an admin approve it, and only runs belonging to the signed-in company are visible. Long jobs are also exposed as MCP Tasks: generate_sales_report returns a durable task handle, get_report_task reads real Workflow progress and the finished report, answer_report_task confirms or declines the report when the task is input_required, and cancel_report_task terminates the Workflow behind a task. The plain start_sales_report and get_report_status tools stay as the fallback for clients without the Tasks extension. No tool accepts a company or user ID, and no tool can switch the company a token speaks for. Two business events, order.created and sales.threshold_reached, are published for clients that support the MCP Events extension; list_recent_events returns the same events for clients that do not, and set_sales_threshold lets an admin change the monthly threshold that triggers the second event.",
    },
  );

  registerSalesTools(server, tenant, db);
  registerProductionTools(server, tenant, db, dependencies.events, dependencies.requestStateSecret);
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
  registerDraftTools(server, tenant, db, dependencies.userState, dependencies.events, dependencies.requestStateSecret);
  registerImportTools(server, tenant, db, {
    orderImports: dependencies.orderImports,
    authDb: dependencies.authDb,
  });
  registerReportTools(server, tenant, db, {
    workflow: dependencies.salesReport,
    authDb: dependencies.authDb,
  });
  registerTaskTools(server, tenant, db, {
    workflow: dependencies.salesReport,
    authDb: dependencies.authDb,
  });
  registerEventTools(server, tenant, db, {
    userState: dependencies.userState,
    authDb: dependencies.authDb,
  });
  // Advertise the Events extension in server/discover. Registering the
  // capability on the SDK server (rather than rewriting the discover response)
  // works for every transport and is merged with the built-in capabilities.
  server.server.registerCapabilities({
    extensions: { "io.modelcontextprotocol/events": { listChanged: true } },
  });
  return server;
}

/**
 * Register draft-order and rate-limit tools that use the per-user Durable
 * Object. The object is named from the verified company and user IDs, never
 * from tool input, so users can never reach another user's draft or rate limit.
 */
function registerDraftTools(
  server: McpServer,
  tenant: TenantContext | null,
  db: Db,
  userState: DurableObjectNamespace | undefined,
  events?: Queue,
  requestStateSecret?: string,
): void {
  const userObject = tenant && userState
    ? getUserState(userState, tenant.orgId, tenant.userId)
    : null;

  const submitSchema = submitDraftSchema
    .strict()
    .extend(confirmationFields);
  const clearSchema = clearDraftSchema
    .strict()
    .extend(confirmationFields);

  server.registerTool(
    "view_draft",
    {
      title: "View draft order",
      description:
        "Show the contents of the signed-in user's draft order. Use when the user asks to see what's in their draft before submitting.",
      inputSchema: viewDraftSchema,
      outputSchema: z.object({
        draft: z.object({
          lines: z.array(
            z.object({ productId: z.string(), quantity: z.number() }),
          ),
          updatedAt: z.number().nullable(),
        }),
      }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    withToolTracing("view_draft", viewDraftSchema, async () => {
      if (tenant === null || !userObject) {
        return {
          content: [{ type: "text", text: "Sign in before viewing your draft." }],
          isError: true,
        };
      }
      const stub = userObject;
      const res = await stub.fetch("https://durable-object/draft", {
        method: "GET",
      });
      const data = (await res.json()) as {
        draft: {
          lines: Array<{ productId: string; quantity: number }>;
          updatedAt: number | null;
        };
      };
      const lineCount = data.draft.lines.length;
      const updatedAt = data.draft.updatedAt;
      return {
        content: [
          {
            type: "text",
            text:
              lineCount > 0
                ? `Draft order: ${lineCount} line(s), updated ${
                    updatedAt ? new Date(updatedAt).toLocaleString() : "unknown"
                  }.`
                : "Your draft order is empty.",
          },
        ],
        structuredContent: data,
      };
    }, productionAdapter, () => tenant),
  );

  server.registerTool(
    "add_to_draft",
    {
      title: "Add to draft order",
      description:
        "Add a product to the signed-in user's draft order. Use when the user wants to add a product to their draft before submitting. Each call adds one line to the draft.",
      inputSchema: addToDraftSchema,
      outputSchema: z.object({
        draft: z.object({
          lines: z.array(
            z.object({ productId: z.string(), quantity: z.number() }),
          ),
          updatedAt: z.number(),
        }),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    withToolTracing("add_to_draft", addToDraftSchema, async (input) => {
      if (tenant === null || !userObject) {
        return {
          content: [{ type: "text", text: "Sign in before adding to your draft." }],
          isError: true,
        };
      }
      const stub = userObject;
      const res = await stub.fetch("https://durable-object/draft", {
        method: "POST",
        body: JSON.stringify(input),
      });
      if (res.status === 429) {
        const data = (await res.json()) as { message?: string };
        return {
          content: [{ type: "text", text: data.message || "Rate limit exceeded." }],
          isError: true,
        };
      }
      const data = (await res.json()) as {
        draft: { lines: Array<{ productId: string; quantity: number }>; updatedAt: number };
      };
      return {
        content: [
          {
            type: "text",
            text: `Added to draft. Your draft now has ${data.draft.lines.length} line(s).`,
          },
        ],
        structuredContent: data,
      };
    }, productionAdapter, () => tenant),
  );

  server.registerTool(
    "clear_draft",
    {
      title: "Clear draft order",
      description:
        "Clear the signed-in user's draft order. Use when the user wants to start over or cancel their draft.",
      inputSchema: clearSchema,
      outputSchema: z.object({
        cleared: z.boolean(),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    withToolTracing("clear_draft", clearSchema, async (input) => {
      if (tenant === null || !userObject) {
        return {
          content: [{ type: "text", text: "Sign in before clearing your draft." }],
          isError: true,
        };
      }
      const stub = userObject;
      await stub.fetch("https://durable-object/draft", {
        method: "DELETE",
      });
      return {
        content: [{ type: "text", text: "Draft order cleared." }],
        structuredContent: { cleared: true },
      };
    }, productionAdapter, () => tenant),
  );

  server.registerTool(
    "submit_draft",
    {
      title: "Submit draft order",
      description:
        "Submit the signed-in user's draft order. Validates the draft, creates the order in Neon with the existing create_order logic, and clears the draft only after the order is saved. Pass the customer ID and, optionally, the order date (YYYY-MM-DD, defaults to today). Use only when the user is ready to place their order.",
      inputSchema: submitSchema,
      outputSchema: z.object({
        submitted: z.boolean(),
        orderId: z.string(),
        orderDate: z.string(),
        customerId: z.string(),
        lines: z.array(
          z.object({
            productId: z.string(),
            quantity: z.number().int().positive(),
            unitPrice: z.string(),
          }),
        ),
        total: z.string(),
        message: z.string(),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    withToolTracing("submit_draft", submitSchema, async (input) => {
      if (tenant === null || !userObject) {
        return {
          content: [{ type: "text", text: "Sign in before submitting your draft." }],
          isError: true,
        };
      }
      const stub = userObject;
      const res = await stub.fetch("https://durable-object/submit", {
        method: "POST",
      });
      if (res.status === 429) {
        const data = (await res.json()) as { message?: string };
        return {
          content: [{ type: "text", text: data.message || "Rate limit exceeded." }],
          isError: true,
        };
      }
      if (res.status === 400) {
        const data = (await res.json()) as { message?: string };
        return {
          content: [
            {
              type: "text",
              text: data.message || "Your draft is empty. Add a product before submitting it.",
            },
          ],
          isError: true,
        };
      }

      const data = (await res.json()) as {
        draft: { lines: Array<{ productId: string; quantity: number }> };
      };
      try {
        const actor = {
          orgId: tenant.orgId,
          userId: tenant.userId,
          requestId: crypto.randomUUID(),
        };
        const order = await createOrder(
          db,
          tenant.orgId,
          {
            customerId: input.customerId,
            orderDate: input.orderDate ?? new Date().toISOString().slice(0, 10),
            items: data.draft.lines,
          },
          actor,
        );
        await enqueueEvents(events, actor);
        // Clear only after the order is committed in Neon, so a failure keeps
        // the draft for a safe retry.
        await stub.fetch("https://durable-object/draft", {
          method: "DELETE",
        });
        return {
          content: [
            {
              type: "text",
              text: `Created order ${order.orderId} for ${order.customerId} on ${order.orderDate}. Total: ${order.total}. Draft cleared.`,
            },
          ],
          structuredContent: {
            submitted: true,
            ...order,
            message: "Draft submitted and saved as an order.",
          },
        };
      } catch (error) {
        if (error instanceof ValidationError || error instanceof NotFoundError) {
          return {
            content: [{ type: "text", text: error.message }],
            isError: true,
          };
        }
        return {
          content: [
            {
              type: "text",
              text: "Could not create the order. Your draft is still here; check the customer and try again.",
            },
          ],
          isError: true,
        };
      }
    }, productionAdapter, () => tenant),
  );
}



