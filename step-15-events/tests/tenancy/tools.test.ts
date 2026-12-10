import { describe, expect, it } from "vitest";
import type { QueryRow } from "../../src/db";
import { deterministicTestEmbedder } from "../../src/embeddings";
import type { CompanySettings } from "../../src/settings-cache";
import type { TenantContext } from "../../src/types";
import {
  assertTenantQueries,
  callTool,
  dedicatedTenant,
  FakeCache,
  FakeDb,
  FakeDirectory,
  rpc,
  sharedTenant,
  textOf,
} from "./helpers";

const settingsRow: QueryRow = {
  currency: "USD",
  fiscalYearStartMonth: 1,
  salesThreshold: "0.00",
  updatedAt: "2026-12-04T00:00:00.000Z",
};

function salesDb(): FakeDb {
  return new FakeDb((text) => {
    if (text.includes('AS "orderId"')) {
      return [
        {
          orderId: "ORD-A-1",
          orderDate: "2026-02-02",
          customer: "A Customer",
          lines: 1,
          total: "20.00",
        },
      ];
    }
    if (text.includes('AS "bucket"')) {
      return [{ bucket: "2026-02", orders: 1, revenue: "20.00" }];
    }
    if (text.includes("FROM sales.company_settings")) return [settingsRow];
    if (text.includes("INSERT INTO sales.company_settings")) return [settingsRow];
    if (text.includes("FROM sales.orders")) return [{ month: "2026-02" }];
    return [];
  });
}

function dependencies(directory = new FakeDirectory(), cache = new FakeCache()) {
  return { directory, cache, embedder: deterministicTestEmbedder() };
}

function member(tenant: TenantContext): TenantContext {
  return { ...tenant, role: "member" };
}

describe("no tool accepts a tenant identity", () => {
  it("has no org or user input on any tool", async () => {
    const payload = await rpc(
      sharedTenant,
      salesDb(),
      "tools/list",
      {},
      0,
      dependencies(),
    );
    const tools = payload.result?.tools ?? [];
    expect(tools.length).toBeGreaterThanOrEqual(11);

    const forbidden = new Set([
      "org",
      "orgId",
      "org_id",
      "tenant",
      "tenantId",
      "tenant_id",
      "userId",
      "user_id",
    ]);

    for (const tool of tools) {
      const properties =
        (tool.inputSchema as { properties?: Record<string, unknown> })
          ?.properties ?? {};
      for (const key of Object.keys(properties)) {
        expect(forbidden.has(key)).toBe(false);
      }
    }
  });

  it("serves only fixed widget resources and no prompt surface that could address another company", async () => {
    const listed = await rpc(
      sharedTenant,
      salesDb(),
      "resources/list",
      {},
      98,
      dependencies(),
    );
    const resources =
      (listed.result as
        | { resources?: Array<{ uri: string; name?: string }> }
        | undefined)?.resources ?? [];

    // The widgets are the same three URIs for every company. Their content is
    // built into the Worker, so listing them cannot reveal or select a tenant.
    expect(resources.map((resource) => resource.uri).sort()).toEqual([
      "ui://stockroom/event-feed.html",
      "ui://stockroom/order-form.html",
      "ui://stockroom/orders-table.html",
      "ui://stockroom/sales-chart.html",
      "ui://stockroom/task-status.html",
    ]);
    for (const resource of resources) {
      expect(resource.uri).not.toContain(sharedTenant.orgId);
      expect(resource.uri).not.toContain(sharedTenant.userId);
    }

    // Resource templates can expand a URI from input, so there must be none.
    // Prompts must also stay absent: a prompt could otherwise bake in a company.
    for (const [method, listKey] of [
      ["resources/templates/list", "resourceTemplates"],
      ["prompts/list", "prompts"],
    ] as const) {
      const payload = await rpc(
        sharedTenant,
        salesDb(),
        method,
        {},
        99,
        dependencies(),
      );
      const result = payload.result as Record<string, unknown> | undefined;
      const items = result?.[listKey];
      expect(Array.isArray(items) ? items.length : 0).toBe(0);
    }
  });

  it("advertises the Events extension in server/discover", async () => {
    const payload = await rpc(
      sharedTenant,
      salesDb(),
      "server/discover",
      {
        _meta: {
          "io.modelcontextprotocol/protocolVersion": "2026-07-28",
          "io.modelcontextprotocol/clientCapabilities": {
            extensions: { "io.modelcontextprotocol/events": {} },
          },
        },
      },
      98,
      dependencies(),
      {
        "mcp-protocol-version": "2026-07-28",
        "mcp-method": "server/discover",
      },
    );
    const result = payload.result as unknown as {
      capabilities?: { extensions?: Record<string, unknown> };
    };
    expect(
      result.capabilities?.extensions?.["io.modelcontextprotocol/events"],
    ).toEqual({ listChanged: true });
  });
});

describe("cross-tenant tool attempts", () => {
  it("returns not found for a guessed customer/order belonging to another company", async () => {
    const db = new FakeDb((text) => {
      if (text.includes("SELECT customer_id FROM sales.customers")) return [];
      return [];
    });

    const payload = await callTool(
      sharedTenant,
      db,
      "create_order",
      {
        customerId: "C-B",
        orderDate: "2026-02-03",
        items: [{ productId: "P-B", quantity: 1 }],
      },
      1,
      dependencies(),
    );

    expect(payload.result?.isError).toBe(true);
    expect(textOf(payload)).toBe("Customer or product not found.");
    assertTenantQueries(db, sharedTenant.orgId);
  });

  it("ignores an org_id or user_id smuggled into tool arguments", async () => {
    const db = salesDb();
    const payload = await callTool(
      sharedTenant,
      db,
      "answer_business_question",
      {
        question: "monthly_revenue",
        orgId: dedicatedTenant.orgId,
        org_id: dedicatedTenant.orgId,
        userId: dedicatedTenant.userId,
        user_id: dedicatedTenant.userId,
      },
      2,
      dependencies(),
    );

    expect(payload.result?.isError).not.toBe(true);
    assertTenantQueries(db, sharedTenant.orgId);
    expect(db.calls.every((call) => !call.params.includes(dedicatedTenant.orgId))).toBe(
      true,
    );
    expect(db.calls.every((call) => !call.params.includes(dedicatedTenant.userId))).toBe(
      true,
    );
  });

  it("lists only the caller's companies and tells them to reconnect to switch", async () => {
    const directory = new FakeDirectory({
      [sharedTenant.userId]: [
        {
          orgId: sharedTenant.orgId,
          name: "Acme Distribution",
          role: "admin",
        },
        {
          orgId: "org-acme-europe",
          name: "Acme Europe",
          role: "member",
        },
      ],
    });

    const payload = await callTool(
      sharedTenant,
      salesDb(),
      "list_my_companies",
      {},
      3,
      dependencies(directory),
    );

    expect(payload.result?.isError).not.toBe(true);
    const companies = payload.result?.structuredContent?.companies as Array<{
      orgId: string;
    }>;
    expect(companies.map((company) => company.orgId)).toEqual([
      "org-a",
      "org-acme-europe",
    ]);
    expect(textOf(payload)).toContain("reconnect");
  });
});

describe("role checks are re-read on every request", () => {
  it("refuses settings and membership changes from a member", async () => {
    const db = salesDb();
    const asMember = member(sharedTenant);

    for (const [name, args] of [
      ["update_company_settings", { currency: "EUR" }],
      ["invite_member", { email: "new@example.com", role: "member" }],
      ["remove_member", { identifier: "gone@example.com" }],
    ] as const) {
      const payload = await callTool(
        asMember,
        db,
        name,
        args as Record<string, unknown>,
        4,
        dependencies(),
      );
      expect(payload.result?.isError).toBe(true);
      expect(textOf(payload).toLowerCase()).toContain("admin");
    }
    expect(db.transactions).toHaveLength(0);
  });

  it("lets an admin change settings and clears the company's cached copy", async () => {
    const db = salesDb();
    const cache = new FakeCache();
    const existing: CompanySettings = {
      currency: "USD",
      fiscalYearStartMonth: 1,
      salesThreshold: "0.00",
      updatedAt: "2026-12-04T00:00:00.000Z",
    };
    await cache.put(sharedTenant.orgId, existing);

    const payload = await callTool(
      sharedTenant,
      db,
      "update_company_settings",
      { currency: "EUR", fiscalYearStartMonth: 7, salesThreshold: 1234.5 },
      5,
      dependencies(new FakeDirectory(), cache),
    );

    expect(payload.result?.isError).not.toBe(true);
    expect(payload.result?.structuredContent?.settings).toMatchObject({
      currency: "USD",
      fiscalYearStartMonth: 1,
      salesThreshold: "0.00",
    });
    expect(await cache.get(sharedTenant.orgId)).toBeNull();
    assertTenantQueries(db, sharedTenant.orgId);
  });

  it("lets an admin invite and remove members only inside their company", async () => {
    const directory = new FakeDirectory();
    const deps = dependencies(directory);

    const invited = await callTool(
      sharedTenant,
      salesDb(),
      "invite_member",
      { email: "new@example.com", role: "member" },
      6,
      deps,
    );
    expect(invited.result?.isError).not.toBe(true);
    expect(directory.invites[0]?.organizationId).toBe(sharedTenant.orgId);
    expect(directory.invites[0]?.inviterId).toBe(sharedTenant.userId);

    const removed = await callTool(
      sharedTenant,
      salesDb(),
      "remove_member",
      { identifier: "gone@example.com" },
      7,
      deps,
    );
    expect(removed.result?.isError).not.toBe(true);
    expect(directory.removals[0]?.organizationId).toBe(sharedTenant.orgId);
  });
});

describe("per-company settings cache", () => {
  it("never returns one company's cached settings to another", async () => {
    const cache = new FakeCache();
    const settings: CompanySettings = {
      currency: "PKR",
      fiscalYearStartMonth: 7,
      salesThreshold: "5000.00",
      updatedAt: null,
    };

    await cache.put(sharedTenant.orgId, settings);
    expect(await cache.get(sharedTenant.orgId)).toEqual(settings);
    expect(await cache.get(dedicatedTenant.orgId)).toBeNull();
  });

  it("falls back to database settings, then defaults, within the tenant transaction", async () => {
    const db = salesDb();
    const payload = await callTool(
      sharedTenant,
      db,
      "get_company_settings",
      {},
      8,
      dependencies(),
    );

    expect(payload.result?.isError).not.toBe(true);
    expect(payload.result?.structuredContent?.source).toBe("database");
    expect(payload.result?.structuredContent?.settings).toMatchObject({
      currency: "USD",
    });
    assertTenantQueries(db, sharedTenant.orgId);
  });
});
