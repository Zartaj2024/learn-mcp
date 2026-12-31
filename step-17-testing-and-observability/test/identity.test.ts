import { describe, expect, it } from "vitest";
import {
  ensurePersonalCompany,
  firstOrganizationId,
  listCompanyMembers,
} from "../src/identity";

interface OrganizationRow {
  id: string;
  name: string;
  slug: string;
  createdAt: string;
}

interface MemberRow {
  id: string;
  organizationId: string;
  userId: string;
  role: string;
  createdAt: string;
}

interface UserRow {
  id: string;
  name: string;
  email: string;
}

class FakeD1Statement {
  constructor(
    private readonly db: FakeD1Database,
    private readonly sql: string,
    private readonly values: unknown[] = [],
  ) {}

  bind(...values: unknown[]): FakeD1Statement {
    return new FakeD1Statement(this.db, this.sql, values);
  }

  async first<T>(): Promise<T | null> {
    const rows = this.db.run(this.sql, this.values) as T[];
    return rows[0] ?? null;
  }

  async all<T>(): Promise<{ results: T[] }> {
    return { results: this.db.run(this.sql, this.values) as T[] };
  }

  async run(): Promise<{ success: true }> {
    this.db.run(this.sql, this.values);
    return { success: true };
  }
}

class FakeD1Database {
  organizations: OrganizationRow[] = [];
  members: MemberRow[] = [];
  users: UserRow[] = [];

  prepare(sql: string): FakeD1Statement {
    return new FakeD1Statement(this, sql);
  }

  async batch<T>(statements: FakeD1Statement[]): Promise<T[]> {
    return Promise.all(statements.map((statement) => statement.run() as Promise<T>));
  }

  run(sql: string, values: unknown[]): unknown[] {
    const normalized = sql.replace(/\s+/g, " ").trim();

    if (normalized === "SELECT id FROM organization WHERE slug = ? LIMIT 1") {
      const [slug] = values as [string];
      const row = this.organizations.find((organization) => organization.slug === slug);
      return row ? [{ id: row.id }] : [];
    }

    if (
      normalized ===
      `INSERT INTO "organization" ("id", "name", "slug", "createdAt") VALUES (?, ?, ?, ?)`
    ) {
      const [id, name, slug, createdAt] = values as [string, string, string, string];
      this.organizations.push({ id, name, slug, createdAt });
      return [];
    }

    if (
      normalized ===
      `INSERT INTO "member" ("id", "organizationId", "userId", "role", "createdAt") VALUES (?, ?, ?, ?, ?)`
    ) {
      const [id, organizationId, userId, role, createdAt] = values as [
        string,
        string,
        string,
        string,
        string,
      ];
      this.members.push({ id, organizationId, userId, role, createdAt });
      return [];
    }

    if (
      normalized ===
      `SELECT "organizationId" FROM "member" WHERE "userId" = ? ORDER BY "createdAt" ASC LIMIT 1`
    ) {
      const [userId] = values as [string];
      return [...this.members]
        .filter((member) => member.userId === userId)
        .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
        .slice(0, 1)
        .map((member) => ({ organizationId: member.organizationId }));
    }

    if (
      normalized ===
      `SELECT "organizationId", "role" FROM "member" WHERE "userId" = ? LIMIT 1`
    ) {
      const [userId] = values as [string];
      const member = this.members.find((row) => row.userId === userId);
      return member
        ? [{ organizationId: member.organizationId, role: member.role }]
        : [];
    }

    if (
      normalized ===
      `SELECT m."userId" AS "userId", u."name" AS "name", u."email" AS "email", m."role" AS "role" FROM "member" AS m JOIN "user" AS u ON u."id" = m."userId" WHERE m."organizationId" = ? ORDER BY m."createdAt" ASC`
    ) {
      const [organizationId] = values as [string];
      return this.members
        .filter((member) => member.organizationId === organizationId)
        .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
        .map((member) => {
          const user = this.users.find((row) => row.id === member.userId);
          return {
            userId: member.userId,
            name: user?.name ?? "",
            email: user?.email ?? "",
            role: member.role,
          };
        });
    }

    throw new Error(`Unhandled SQL in fake D1: ${normalized}`);
  }
}

describe("identity D1 helpers", () => {
  it("ensurePersonalCompany inserts the organization and admin membership with matching placeholders", async () => {
    const db = new FakeD1Database();

    await ensurePersonalCompany(db as unknown as D1Database, {
      id: "user-1",
      name: "Ada",
    });

    expect(db.organizations).toHaveLength(1);
    expect(db.organizations[0]).toMatchObject({
      name: "Ada's company",
      slug: "personal-user-1",
    });
    expect(db.members).toHaveLength(1);
    expect(db.members[0]).toMatchObject({
      organizationId: db.organizations[0]?.id,
      userId: "user-1",
      role: "admin",
    });
    expect(db.members[0]?.id).toMatch(/[0-9a-f-]{36}/i);
  });

  it("ensurePersonalCompany is a no-op when the personal organization already exists", async () => {
    const db = new FakeD1Database();
    db.organizations.push({
      id: "org-existing",
      name: "Ada's company",
      slug: "personal-user-1",
      createdAt: "2026-01-01T00:00:00.000Z",
    });

    await ensurePersonalCompany(db as unknown as D1Database, {
      id: "user-1",
      name: "Ada",
    });

    expect(db.organizations).toHaveLength(1);
    expect(db.members).toHaveLength(0);
  });

  it("ensurePersonalCompany creates a personal company and admin membership with a single apostrophe", async () => {
    const db = new FakeD1Database();

    await ensurePersonalCompany(db as unknown as D1Database, {
      id: "user-2",
      name: "Grace",
    });

    expect(db.organizations).toHaveLength(1);
    expect(db.organizations[0]).toMatchObject({
      name: "Grace's company",
      slug: "personal-user-2",
    });
    expect(db.members).toHaveLength(1);
    expect(db.members[0]).toMatchObject({
      organizationId: db.organizations[0]?.id,
      userId: "user-2",
      role: "admin",
    });

    // Production composes ensurePersonalCompany + firstOrganizationId.
    await expect(firstOrganizationId(db as unknown as D1Database, "user-2")).resolves.toBe(
      db.organizations[0]?.id,
    );
  });

  it("ensurePersonalCompany is idempotent when the personal company and membership already exist", async () => {
    const db = new FakeD1Database();
    db.organizations.push({
      id: "org-existing",
      name: "Lin's company",
      slug: "personal-user-3",
      createdAt: "2026-01-01T00:00:00.000Z",
    });
    db.members.push({
      id: "member-1",
      organizationId: "org-existing",
      userId: "user-3",
      role: "admin",
      createdAt: "2026-01-01T00:00:00.000Z",
    });

    await ensurePersonalCompany(db as unknown as D1Database, {
      id: "user-3",
      name: "Lin",
    });

    expect(db.organizations).toHaveLength(1);
    expect(db.members).toHaveLength(1);
    expect(db.organizations[0]).toMatchObject({
      id: "org-existing",
      name: "Lin's company",
      slug: "personal-user-3",
    });
    expect(db.members[0]).toMatchObject({
      id: "member-1",
      organizationId: "org-existing",
      userId: "user-3",
      role: "admin",
    });
  });

  it("firstOrganizationId returns the earliest membership by createdAt", async () => {
    const db = new FakeD1Database();
    db.members.push(
      {
        id: "member-new",
        organizationId: "org-new",
        userId: "user-4",
        role: "member",
        createdAt: "2026-02-01T00:00:00.000Z",
      },
      {
        id: "member-old",
        organizationId: "org-old",
        userId: "user-4",
        role: "admin",
        createdAt: "2026-01-01T00:00:00.000Z",
      },
    );

    await expect(
      firstOrganizationId(db as unknown as D1Database, "user-4"),
    ).resolves.toBe("org-old");
  });

  it("listCompanyMembers returns members joined to users in deterministic createdAt order", async () => {
    const db = new FakeD1Database();
    db.users.push(
      { id: "user-1", name: "Ada", email: "ada@example.com" },
      { id: "user-2", name: "Grace", email: "grace@example.com" },
    );
    db.members.push(
      {
        id: "member-2",
        organizationId: "org-1",
        userId: "user-2",
        role: "member",
        createdAt: "2026-02-01T00:00:00.000Z",
      },
      {
        id: "member-1",
        organizationId: "org-1",
        userId: "user-1",
        role: "admin",
        createdAt: "2026-01-01T00:00:00.000Z",
      },
      {
        id: "member-other-org",
        organizationId: "org-2",
        userId: "user-1",
        role: "admin",
        createdAt: "2025-01-01T00:00:00.000Z",
      },
    );

    await expect(listCompanyMembers(db as unknown as D1Database, "org-1")).resolves.toEqual([
      {
        userId: "user-1",
        name: "Ada",
        email: "ada@example.com",
        role: "admin",
      },
      {
        userId: "user-2",
        name: "Grace",
        email: "grace@example.com",
        role: "member",
      },
    ]);
  });
});
