import { describe, expect, it } from "vitest";
import { connectionStringFor } from "../../src/router";
import {
  isAdmin,
  tenantEnvelope,
  tenantKey,
  tenantObjectName,
} from "../../src/tenancy";
import type { TenantContext } from "../../src/types";

const tenant: TenantContext = {
  orgId: "org-acme",
  userId: "user-1",
  role: "member",
  tier: "shared",
  databaseBinding: "HYPERDRIVE",
};

describe("tenant-scoped helpers", () => {
  it("puts the company first in every KV key", () => {
    expect(tenantKey(tenant, "settings")).toBe("org:org-acme:settings");
    expect(tenantKey({ orgId: "org-other" }, "settings")).toBe(
      "org:org-other:settings",
    );
    expect(tenantKey(tenant, "settings")).not.toBe(
      tenantKey({ orgId: "org-other" }, "settings"),
    );
  });

  it("names Durable Objects per company and optionally per user", () => {
    expect(tenantObjectName(tenant)).toBe("org:org-acme:user:user-1");
    expect(tenantObjectName(tenant, "draft", "42")).toBe(
      "org:org-acme:user:user-1:draft:42",
    );
    expect(tenantObjectName({ orgId: "org-acme" }, "rate-limit")).toBe(
      "org:org-acme:rate-limit",
    );
    expect(tenantObjectName(tenant)).not.toBe(
      tenantObjectName({ ...tenant, orgId: "org-other" }),
    );
  });

  it("builds an envelope carrying the company and user for background work", () => {
    const envelope = tenantEnvelope(tenant, "request-123");
    expect(envelope).toEqual({
      orgId: "org-acme",
      userId: "user-1",
      requestId: "request-123",
    });
    expect(tenantEnvelope(tenant).requestId).toEqual(expect.any(String));
  });

  it("treats admin and owner as administrative roles only", () => {
    expect(isAdmin({ ...tenant, role: "admin" })).toBe(true);
    expect(isAdmin({ ...tenant, role: "owner" })).toBe(true);
    expect(isAdmin({ ...tenant, role: "member" })).toBe(false);
  });
});

describe("tenant router", () => {
  const env = {
    HYPERDRIVE: { connectionString: "postgres://shared" } as Hyperdrive,
    HYPERDRIVE_ENTERPRISE: {
      connectionString: "postgres://dedicated",
    } as Hyperdrive,
    DATABASE_URL: "postgres://local-shared",
    ENTERPRISE_DATABASE_URL: "postgres://local-dedicated",
  };

  it("sends shared and dedicated companies to different connection strings", () => {
    expect(connectionStringFor(env, "HYPERDRIVE")).toBe("postgres://shared");
    expect(connectionStringFor(env, "HYPERDRIVE_ENTERPRISE")).toBe(
      "postgres://dedicated",
    );
  });

  it("falls back to the local URLs when Hyperdrive is absent", () => {
    expect(
      connectionStringFor(
        {
          DATABASE_URL: "postgres://local-shared",
          ENTERPRISE_DATABASE_URL: "postgres://local-dedicated",
        },
        "HYPERDRIVE",
      ),
    ).toBe("postgres://local-shared");
    expect(
      connectionStringFor(
        {
          DATABASE_URL: "postgres://local-shared",
          ENTERPRISE_DATABASE_URL: "postgres://local-dedicated",
        },
        "HYPERDRIVE_ENTERPRISE",
      ),
    ).toBe("postgres://local-dedicated");
  });

  it("refuses an unknown binding instead of silently using the shared database", () => {
    expect(() => connectionStringFor(env, "HYPERDRIVE_SOMETHING")).toThrow(
      "Unknown tenant database binding",
    );
  });
});
