import { describe, expect, it } from "vitest";
import type { QueryRow } from "../../src/db";
import { deterministicTestEmbedder } from "../../src/embeddings";
import type { TenantContext } from "../../src/types";
import {
  assertTenantQueries,
  callTool,
  dedicatedTenant,
  FakeCache,
  FakeDb,
  FakeDirectory,
  sharedTenant,
  textOf,
} from "./helpers";

const dependencies = {
  directory: new FakeDirectory(),
  cache: new FakeCache(),
  embedder: deterministicTestEmbedder(),
};

function member(tenant: TenantContext): TenantContext {
  return { ...tenant, role: "member" };
}

const passagesFor = (orgId: string) => (text: string): QueryRow[] => {
  if (text.includes("FROM sales.policy_passages")) {
    return [
      {
        documentId: "discounts",
        source: "discounts.md",
        title: "Discount policy",
        line: 1,
        content: `Standard discounts for ${orgId} are limited to 10 percent.`,
        similarity: 0.81234,
      },
    ];
  }
  return [];
};

describe("search_sales_policy", () => {
  it("returns citations from the signed-in company's own transaction", async () => {
    const db = new FakeDb(passagesFor(sharedTenant.orgId));
    const payload = await callTool(
      sharedTenant,
      db,
      "search_sales_policy",
      { question: "What is the discount for a new customer?" },
      1,
      dependencies,
    );

    expect(payload.result?.isError).not.toBe(true);
    expect(payload.result?.structuredContent?.abstained).toBe(false);
    expect(payload.result?.structuredContent?.threshold).toBe(
      dependencies.embedder.threshold,
    );
    const passages = payload.result?.structuredContent?.passages as Array<{
      documentId: string;
      line: number;
      similarity: number;
    }>;
    expect(passages).toHaveLength(1);
    expect(passages[0]).toMatchObject({
      documentId: "discounts",
      line: 1,
      similarity: 0.8123,
    });
    expect(textOf(payload)).toContain("discounts.md line 1");

    assertTenantQueries(db, sharedTenant.orgId);
    const search = db.calls.find((call) =>
      call.text.includes("FROM sales.policy_passages"),
    );
    expect(search?.params[1]).toBe(sharedTenant.orgId);
  });

  it("abstains when no passage is close enough", async () => {
    const db = new FakeDb(() => []);
    const payload = await callTool(
      sharedTenant,
      db,
      "search_sales_policy",
      { question: "What is the capital of France?" },
      2,
      dependencies,
    );

    expect(payload.result?.isError).not.toBe(true);
    expect(payload.result?.structuredContent?.abstained).toBe(true);
    expect(payload.result?.structuredContent?.passages).toEqual([]);
    expect(textOf(payload)).toContain("do not cover");
    assertTenantQueries(db, sharedTenant.orgId);
  });

  it("never searches another company's passages", async () => {
    const db = new FakeDb(passagesFor(sharedTenant.orgId));

    await callTool(
      sharedTenant,
      db,
      "search_sales_policy",
      { question: "What is the discount for a new customer?" },
      3,
      dependencies,
    );
    await callTool(
      dedicatedTenant,
      db,
      "search_sales_policy",
      { question: "What is the discount for a new customer?" },
      4,
      dependencies,
    );

    const searches = db.calls.filter((call) =>
      call.text.includes("FROM sales.policy_passages"),
    );
    expect(searches).toHaveLength(2);
    expect(searches[0]?.tenant).toBe(sharedTenant.orgId);
    expect(searches[0]?.params[1]).toBe(sharedTenant.orgId);
    expect(searches[1]?.tenant).toBe(dedicatedTenant.orgId);
    expect(searches[1]?.params[1]).toBe(dedicatedTenant.orgId);
    expect(searches.every((call) => call.params[1] !== "org-other")).toBe(true);
  });

  it("refuses a call with no verified identity", async () => {
    const db = new FakeDb(() => []);
    const payload = await callTool(
      null,
      db,
      "search_sales_policy",
      { question: "Anything" },
      5,
      dependencies,
    );

    expect(payload.result?.isError).toBe(true);
    expect(textOf(payload)).toContain("Sign in");
    expect(db.calls).toHaveLength(0);
  });
});

describe("find_products", () => {
  it("searches descriptions by meaning inside the company", async () => {
    const db = new FakeDb((text) => {
      if (text.includes("description_embedding <=>")) {
        return [
          {
            productId: "P-1",
            name: "Freezer",
            description: "A cold cabinet for vaccines.",
            similarity: 0.73456,
          },
        ];
      }
      return [];
    });

    const payload = await callTool(
      sharedTenant,
      db,
      "find_products",
      { query: "something for keeping vaccines cold" },
      6,
      dependencies,
    );

    expect(payload.result?.isError).not.toBe(true);
    const products = payload.result?.structuredContent?.products as Array<{
      productId: string;
      similarity: number;
    }>;
    expect(products[0]).toMatchObject({ productId: "P-1", similarity: 0.7346 });
    assertTenantQueries(db, sharedTenant.orgId);
    expect(db.calls[0]?.params[1]).toBe(sharedTenant.orgId);
  });
});

describe("add_policy_document", () => {
  it("splits, embeds and replaces a document for an admin in one transaction", async () => {
    const db = new FakeDb(() => []);
    const payload = await callTool(
      sharedTenant,
      db,
      "add_policy_document",
      {
        documentId: "returns-eu",
        title: "EU returns",
        content: "1. Refunds within 14 days.\n\n2. Opened items need approval.",
      },
      7,
      dependencies,
    );

    expect(payload.result?.isError).not.toBe(true);
    expect(payload.result?.structuredContent).toMatchObject({
      documentId: "returns-eu",
      title: "EU returns",
      passages: 2,
      model: "deterministic-test-embedder",
    });

    const document = db.calls.find((call) =>
      call.text.includes("INSERT INTO sales.policy_documents"),
    );
    expect(document?.params[0]).toBe(sharedTenant.orgId);
    expect(
      db.calls.filter((call) =>
        call.text.includes("INSERT INTO sales.policy_passages"),
      ),
    ).toHaveLength(2);
    expect(
      db.calls.some((call) =>
        call.text.includes("DELETE FROM sales.policy_passages"),
      ),
    ).toBe(true);
    assertTenantQueries(db, sharedTenant.orgId);
  });

  it("refuses a member before touching the database", async () => {
    const db = new FakeDb(() => []);
    const payload = await callTool(
      member(sharedTenant),
      db,
      "add_policy_document",
      {
        documentId: "returns-eu",
        title: "EU returns",
        content: "1. Refunds within 14 days.",
      },
      8,
      dependencies,
    );

    expect(payload.result?.isError).toBe(true);
    expect(textOf(payload).toLowerCase()).toContain("admin");
    expect(db.calls).toHaveLength(0);
    expect(db.transactions).toHaveLength(0);
  });
});

describe("deterministic test embedder", () => {
  it("returns 1024 finite numbers, the same on every run", async () => {
    const embedder = deterministicTestEmbedder();
    const [first] = await embedder.embed(["discounts for new customers"]);
    const [second] = await embedder.embed(["discounts for new customers"]);

    expect(first).toHaveLength(1024);
    expect(first.every((value) => Number.isFinite(value))).toBe(true);
    expect(first).toEqual(second);
  });

  it("ranks a related rule above an unrelated one", async () => {
    const embedder = deterministicTestEmbedder(0);
    const [question] = await embedder.embed(["How many days for a refund?"]);
    const [related] = await embedder.embed([
      "Refunds are issued within 10 business days.",
    ]);
    const [unrelated] = await embedder.embed([
      "A padded office chair for long work sessions.",
    ]);

    const dot = (a: number[], b: number[]) =>
      a.reduce((sum, value, index) => sum + value * b[index], 0);
    expect(dot(question, related)).toBeGreaterThan(dot(question, unrelated));
  });
});
