import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import type { Db } from "../../src/db";
import { resolveTenant } from "../../src/tenancy";
import { ORG_CLAIM } from "../../src/types";

interface TenantRow {
  tier: string;
  database_binding: string | null;
}

/** Only the control-plane query reaches this fake. */
class RegistryDb implements Db {
  constructor(private readonly rows: Record<string, TenantRow>) {}

  async query<T>(_text: string, params: unknown[] = []): Promise<T[]> {
    const row = this.rows[String(params[0])];
    return (row ? [row] : []) as T[];
  }

  async transaction<T>(
    _orgId: string,
    _fn: (tx: Db) => Promise<T>,
  ): Promise<T> {
    throw new Error("The tenant registry is not read inside a tenant transaction.");
  }
}

const authDb = (env as unknown as { AUTH_DB: D1Database }).AUTH_DB;

async function seedMember(
  orgId: string,
  userId: string,
  role: string,
): Promise<void> {
  const now = new Date().toISOString();
  await authDb
    .prepare(
      `INSERT INTO "user" ("id", "name", "email", "emailVerified", "createdAt", "updatedAt")
       VALUES (?, ?, ?, 1, ?, ?)`,
    )
    .bind(userId, "Test User", `${userId}@example.test`, now, now)
    .run();
  await authDb
    .prepare(
      `INSERT INTO "organization" ("id", "name", "slug", "createdAt")
       VALUES (?, ?, ?, ?)`,
    )
    .bind(orgId, "Test Company", `company-${orgId}`, now)
    .run();
  await authDb
    .prepare(
      `INSERT INTO "member" ("id", "organizationId", "userId", "role", "createdAt")
       VALUES (?, ?, ?, ?, ?)`,
    )
    .bind(`member-${orgId}-${userId}`, orgId, userId, role, now)
    .run();
}

function claims(userId: string, orgId: string): Record<string, unknown> {
  return { sub: userId, [ORG_CLAIM]: orgId };
}

describe("tenant context resolution", () => {
  it("defaults a company with no registry row to the shared tier", async () => {
    const orgId = crypto.randomUUID();
    const userId = crypto.randomUUID();
    await seedMember(orgId, userId, "member");

    const tenant = await resolveTenant(
      authDb,
      new RegistryDb({}),
      claims(userId, orgId),
    );

    expect(tenant).toEqual({
      userId,
      orgId,
      role: "member",
      tier: "shared",
      databaseBinding: "HYPERDRIVE",
    });
  });

  it("routes a registered enterprise company to its dedicated binding", async () => {
    const orgId = crypto.randomUUID();
    const userId = crypto.randomUUID();
    await seedMember(orgId, userId, "admin");

    const tenant = await resolveTenant(
      authDb,
      new RegistryDb({
        [orgId]: {
          tier: "dedicated",
          database_binding: "HYPERDRIVE_ENTERPRISE",
        },
      }),
      claims(userId, orgId),
    );

    expect(tenant?.tier).toBe("dedicated");
    expect(tenant?.databaseBinding).toBe("HYPERDRIVE_ENTERPRISE");
  });

  it("re-reads the current role on every call", async () => {
    const orgId = crypto.randomUUID();
    const userId = crypto.randomUUID();
    await seedMember(orgId, userId, "admin");
    const registry = new RegistryDb({});

    const before = await resolveTenant(
      authDb,
      registry,
      claims(userId, orgId),
    );
    expect(before?.role).toBe("admin");

    await authDb
      .prepare(
        `UPDATE "member" SET "role" = 'member'
         WHERE "organizationId" = ? AND "userId" = ?`,
      )
      .bind(orgId, userId)
      .run();

    const after = await resolveTenant(
      authDb,
      registry,
      claims(userId, orgId),
    );
    expect(after?.role).toBe("member");
  });

  it("refuses a token after the member is removed", async () => {
    const orgId = crypto.randomUUID();
    const userId = crypto.randomUUID();
    await seedMember(orgId, userId, "member");
    const registry = new RegistryDb({});

    expect(
      await resolveTenant(authDb, registry, claims(userId, orgId)),
    ).not.toBeNull();

    await authDb
      .prepare(
        `DELETE FROM "member"
         WHERE "organizationId" = ? AND "userId" = ?`,
      )
      .bind(orgId, userId)
      .run();

    expect(
      await resolveTenant(authDb, registry, claims(userId, orgId)),
    ).toBeNull();
  });

  it("refuses a token that names a company the user does not belong to", async () => {
    const ownOrg = crypto.randomUUID();
    const otherOrg = crypto.randomUUID();
    const userId = crypto.randomUUID();
    await seedMember(ownOrg, userId, "admin");

    const tenant = await resolveTenant(
      authDb,
      new RegistryDb({}),
      claims(userId, otherOrg),
    );
    expect(tenant).toBeNull();
  });

  it("refuses claims that do not include a company", async () => {
    const orgId = crypto.randomUUID();
    const userId = crypto.randomUUID();
    await seedMember(orgId, userId, "admin");

    expect(
      await resolveTenant(authDb, new RegistryDb({}), { sub: userId }),
    ).toBeNull();
  });

  it("refuses an unknown role even when a membership row exists", async () => {
    const orgId = crypto.randomUUID();
    const userId = crypto.randomUUID();
    await seedMember(orgId, userId, "guest");

    expect(
      await resolveTenant(
        authDb,
        new RegistryDb({}),
        claims(userId, orgId),
      ),
    ).toBeNull();
  });
});
