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

    // Step 15: event subscriptions, dedup and threshold state are per user.
    if (path === "/events/subscriptions") {
      if (request.method === "GET") {
        return Response.json({ subscriptions: await this.subscriptions() });
      }
      return new Response("Method not allowed", { status: 405 });
    }

    if (path === "/events/subscribe") {
      if (request.method === "POST") {
        return this.subscribe(await request.json());
      }
      return new Response("Method not allowed", { status: 405 });
    }

    if (path === "/events/unsubscribe") {
      if (request.method === "POST") {
        return this.unsubscribe(await request.json());
      }
      return new Response("Method not allowed", { status: 405 });
    }

    if (path === "/events/delivered") {
      if (request.method === "POST") {
        return this.markDelivered(await request.json());
      }
      return new Response("Method not allowed", { status: 405 });
    }

    if (path === "/events/threshold") {
      if (request.method === "GET") {
        return Response.json({ lastSent: await this.storage.get("lastThreshold") });
      }
      if (request.method === "POST") {
        const body = (await request.json()) as { month?: string };
        if (typeof body.month !== "string") {
          return Response.json({ error: "invalid_input" }, { status: 400 });
        }
        await this.storage.put("lastThreshold", {
          month: body.month,
          at: Date.now(),
        });
        return Response.json({ ok: true });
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

  /** All event subscriptions held by this user (scoped to this DO's identity). */
  private async subscriptions(): Promise<EventSubscription[]> {
    return ((await this.storage.get("eventSubscriptions")) ?? []) as EventSubscription[];
  }

  /**
   * Store one subscription. The webhook URL and secret live only here, so the
   * Worker never needs a separate subscription table and the queue consumer
   * reads them from the same object at delivery time.
   */
  private async subscribe(body: unknown): Promise<Response> {
    const input = z
      .object({
        name: z.enum(["order.created", "sales.threshold_reached"]),
        arguments: z.record(z.string(), z.unknown()).default({}),
        mode: z.enum(["poll", "webhook"]),
        url: z.string().url().optional(),
        secret: z.string().min(16).optional(),
      })
      .safeParse(body);
    if (!input.success) {
      return Response.json({ error: "invalid_input" }, { status: 400 });
    }
    const { name, arguments: args, mode, url, secret } = input.data;
    if (mode === "webhook" && (!url || !secret)) {
      return Response.json(
        { error: "webhook_requires_url_and_secret" },
        { status: 400 },
      );
    }
    const key = `${name}:${JSON.stringify(args)}`;
    const all = (await this.subscriptions()).filter((s) => s.key !== key);
    const subscription: EventSubscription = {
      key,
      name,
      arguments: args,
      mode,
      ...(url ? { url } : {}),
      ...(secret ? { secret } : {}),
      createdAt: Date.now(),
    };
    all.push(subscription);
    await this.storage.put("eventSubscriptions", all.slice(-50));
    return Response.json({ subscription });
  }

  private async unsubscribe(body: unknown): Promise<Response> {
    const input = z.object({ key: z.string().min(1) }).safeParse(body);
    if (!input.success) {
      return Response.json({ error: "invalid_input" }, { status: 400 });
    }
    const all = await this.subscriptions();
    const kept = all.filter((s) => s.key !== input.data.key);
    if (kept.length === all.length) {
      return Response.json({ error: "unknown_subscription" }, { status: 404 });
    }
    await this.storage.put("eventSubscriptions", kept);
    return Response.json({ removed: true });
  }

  /**
   * Return true only for the first delivery of an event ID to a subscription.
   * The key is the subscription, so two subscriptions that match the same
   * event (for example a month filter and no filter) both receive it. Keeps
   * the last 500 IDs so a client that receives a duplicate can ignore it.
   */
  private async markDelivered(body: unknown): Promise<Response> {
    const input = z
      .object({
        eventId: z.string().min(1),
        key: z.string().min(1).default("event"),
        mark: z.boolean().default(true),
      })
      .safeParse(body);
    if (!input.success) {
      return Response.json({ error: "invalid_input" }, { status: 400 });
    }
    const seenKey = `${input.data.key}:${input.data.eventId}`;
    const seen = ((await this.storage.get("seenEventIds")) ?? []) as string[];
    if (seen.includes(seenKey)) {
      return Response.json({ duplicate: true });
    }
    if (input.data.mark) {
      seen.push(seenKey);
      await this.storage.put("seenEventIds", seen.slice(-500));
    }
    return Response.json({ duplicate: false });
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

/** One event subscription, stored in the owning user's Durable Object. */
export interface EventSubscription {
  key: string;
  name: string;
  arguments: Record<string, unknown>;
  mode: "poll" | "webhook";
  url?: string;
  secret?: string;
  createdAt: number;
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
