import { DurableObject } from "cloudflare:workers";
import { z } from "zod";

/**
 * UserState is a Durable Object, one per signed-in user, that holds a draft
 * order and a rate-limit counter. Every request for the same user ID reaches
 * the same object, so reads and writes are strongly consistent.
 *
 * The object is named from the verified company and user IDs
 * (`org:<orgId>:user:<userId>`), never from tool input, so users can never
 * reach another user's draft or rate-limit counter.
 */
export class UserState extends DurableObject<Env> {
  private storage: DurableObjectStorage;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.storage = ctx.storage;
  }

  /** Handle an HTTP request from the Worker. */
  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const path = url.pathname;

    if (path === "/draft") {
      if (request.method === "GET") {
        return this.viewDraft();
      }
      if (request.method === "POST") {
        return this.addToDraft(await request.json());
      }
      if (request.method === "DELETE") {
        return this.clearDraft();
      }
      return new Response("Method not allowed", { status: 405 });
    }

    if (path === "/submit") {
      if (request.method === "POST") {
        return this.submitDraft();
      }
      return new Response("Method not allowed", { status: 405 });
    }

    if (path === "/rate-limit") {
      if (request.method === "POST") {
        return this.checkRateLimit();
      }
      return new Response("Method not allowed", { status: 405 });
    }

    return new Response("Not found", { status: 404 });
  }

  /** Alarm handler: clears drafts left untouched for 24 hours. */
  async alarm(): Promise<void> {
    await this.storage.delete("draft");
    await this.storage.delete("draftUpdatedAt");
  }

  /** View the current draft order. */
  private async viewDraft(): Promise<Response> {
    const draft = (await this.storage.get("draft")) as DraftOrder | null;
    // An empty draft is normal, so always return a draft object. MCP clients
    // validate the structured output, and null/undefined fails that check.
    return Response.json({
      draft: draft ?? { lines: [], updatedAt: null },
    });
  }

  /** Add a product line to the draft order. */
  private async addToDraft(body: unknown): Promise<Response> {
    // Check rate limit first
    const rateLimitCheck = await this.checkRateLimitInternal();
    if (!rateLimitCheck.allowed) {
      return Response.json(
        {
          error: "rate_limited",
          message: rateLimitCheck.message,
        },
        { status: 429 },
      );
    }

    const input = z
      .object({
        productId: z.string().min(1),
        quantity: z.number().int().min(1).max(1000),
      })
      .safeParse(body);

    if (!input.success) {
      return Response.json({ error: "invalid_input" }, { status: 400 });
    }

    const { productId, quantity } = input.data;
    const draft = (await this.storage.get("draft")) as DraftOrder | null;
    const now = Date.now();

    const newDraft: DraftOrder = {
      ...draft,
      lines: [
        ...(draft?.lines ?? []).filter((l) => l.productId !== productId),
        { productId, quantity },
      ],
      updatedAt: now,
    };

    await this.storage.put("draft", newDraft);
    await this.storage.put("draftUpdatedAt", now);

    // Set an alarm to clear the draft after 24 hours
    await this.storage.setAlarm(now + 24 * 60 * 60 * 1000);

    return Response.json({ draft: newDraft });
  }

  /** Clear the draft order. */
  private async clearDraft(): Promise<Response> {
    await this.storage.delete("draft");
    await this.storage.delete("draftUpdatedAt");
    return Response.json({ cleared: true });
  }

  /** Submit the draft order, creating it in Neon via create_order. */
  private async submitDraft(): Promise<Response> {
    const rateLimitCheck = await this.checkRateLimitInternal();
    if (!rateLimitCheck.allowed) {
      return Response.json(
        {
          error: "rate_limited",
          message: rateLimitCheck.message,
        },
        { status: 429 },
      );
    }

    const draft = (await this.storage.get("draft")) as DraftOrder | null;
    if (!draft || draft.lines.length === 0) {
      return Response.json(
        {
          error: "empty_draft",
          message:
            "Your draft is empty. Add a product before submitting it.",
        },
        { status: 400 },
      );
    }

    // The Worker creates the order in Neon and clears the draft only after the
    // order is saved, so a failed submit leaves the draft intact for a retry.
    return Response.json({
      submitted: true,
      draft,
      message: "Draft is ready to write to Neon.",
    });
  }

  /** Check and increment the per-user rate limit (20 write calls per minute). */
  private async checkRateLimitInternal(): Promise<{
    allowed: boolean;
    message: string;
  }> {
    const now = Date.now();
    const windowStart = now - 60 * 1000; // 1 minute window

    const windowData = (await this.storage.get("rateLimitWindow")) as
      | { start: number; count: number }
      | null;

    let count = 0;
    let start = now;

    if (windowData && windowData.start > windowStart) {
      // Still in the current window
      start = windowData.start;
      count = windowData.count;
    }

    if (count >= 20) {
      const retryAfter = Math.ceil((start + 60 * 1000 - now) / 1000);
      return {
        allowed: false,
        message: `Rate limit exceeded. You can make ${20} write calls per minute. Try again in ${retryAfter} seconds.`,
      };
    }

    await this.storage.put("rateLimitWindow", { start, count: count + 1 });
    return { allowed: true, message: "OK" };
  }

  /** Public rate-limit check for the Worker to call before write tools. */
  private async checkRateLimit(): Promise<Response> {
    const result = await this.checkRateLimitInternal();
    return Response.json(result);
  }
}

interface DraftOrder {
  lines: Array<{ productId: string; quantity: number }>;
  updatedAt: number;
}

/** Environment bindings for the Durable Object. */
export interface Env {
  USER_STATE: DurableObjectNamespace;
}

/** Get the Durable Object stub for a user, named from org and user IDs. */
export function getUserState(userState: DurableObjectNamespace, orgId: string, userId: string) {
  const id = userState.idFromName(`org:${orgId}:user:${userId}`);
  return userState.get(id);
}

/** Zod schema for the add_to_draft tool input. */
export const addToDraftSchema = z.object({
  productId: z.string().min(1).max(100),
  quantity: z.number().int().min(1).max(1000),
});

/** Zod schema for the submit_draft tool input. */
export const submitDraftSchema = z.object({
  customerId: z.string().min(1).max(100),
  /** Defaults to today in the Worker when omitted. */
  orderDate: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/)
    .optional(),
});

/** Zod schema for the clear_draft tool input. */
export const clearDraftSchema = z.object({});

/** Zod schema for the view_draft tool input. */
export const viewDraftSchema = z.object({});
