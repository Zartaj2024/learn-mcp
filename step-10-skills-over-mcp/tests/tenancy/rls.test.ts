import { describe, expect, it } from "vitest";
import type { Db, QueryRow } from "../../src/db";
import { forTenant } from "../../src/db";

interface Row extends QueryRow {
  org_id: string;
  order_id: string;
}

/**
 * A small model of the Postgres policies from 0006/0007. The real proof runs
 * against Neon with the connector role in `npm run test:tenancy:live`; this
 * model keeps the same rules in the fast unit suite so a regression in the
 * transaction wiring is caught on every `npm test`.
 */
class RlsDb implements Db {
  private tenant: string | null = null;

  constructor(private readonly rows: Row[]) {}

  async query<T>(text: string, params: unknown[] = []): Promise<T[]> {
    if (this.tenant === null) return [];

    if (text.trimStart().startsWith("INSERT")) {
      const orgId = String(params[0]);
      if (orgId !== this.tenant) {
        throw new Error("new row violates row-level security policy");
      }
      this.rows.push({ org_id: orgId, order_id: String(params[1]) });
      return [];
    }

    // Deliberately ignore any WHERE clause: the policy alone must filter rows.
    return this.rows.filter((row) => row.org_id === this.tenant) as T[];
  }

  async transaction<T>(orgId: string, fn: (tx: Db) => Promise<T>): Promise<T> {
    const previous = this.tenant;
    this.tenant = orgId;
    try {
      return await fn(this);
    } finally {
      this.tenant = previous;
    }
  }
}

function db(): RlsDb {
  return new RlsDb([
    { org_id: "org-a", order_id: "ORD-A-1" },
    { org_id: "org-a", order_id: "ORD-A-2" },
    { org_id: "org-b", order_id: "ORD-B-1" },
  ]);
}

describe("row-level security contract", () => {
  it("filters a query with no WHERE clause to the transaction's company", async () => {
    const rows = await forTenant(db(), "org-a", (tx) =>
      tx.query<Row>("SELECT * FROM sales.orders"),
    );

    expect(rows.map((row) => row.order_id)).toEqual(["ORD-A-1", "ORD-A-2"]);
    expect(rows.some((row) => row.org_id === "org-b")).toBe(false);
  });

  it("fails closed when no company is set", async () => {
    const rows = await db().query<Row>("SELECT * FROM sales.orders");
    expect(rows).toEqual([]);
  });

  it("blocks a write aimed at another company even with a guessed org_id", async () => {
    const database = db();

    await expect(
      forTenant(database, "org-a", (tx) =>
        tx.query(
          "INSERT INTO sales.orders (org_id, order_id) VALUES ($1, $2)",
          ["org-b", "ORD-B-2"],
        ),
      ),
    ).rejects.toThrow("row-level security");

    const rows = await forTenant(database, "org-b", (tx) =>
      tx.query<Row>("SELECT * FROM sales.orders"),
    );
    expect(rows.map((row) => row.order_id)).toEqual(["ORD-B-1"]);
  });

  it("keeps the company local to one transaction", async () => {
    const database = db();

    await forTenant(database, "org-a", (tx) =>
      tx.query<Row>("SELECT * FROM sales.orders"),
    );

    // The next call starts with no tenant, just like a pooled connection after
    // COMMIT, so the previous company is not still set.
    expect(await database.query<Row>("SELECT * FROM sales.orders")).toEqual([]);
  });
});
