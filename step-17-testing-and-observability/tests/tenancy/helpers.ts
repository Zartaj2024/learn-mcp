import { createMcpHandler } from "agents/mcp/server";
import { expect } from "vitest";
import type { Db, QueryRow } from "../../src/db";
import type {
  CompanySummary,
  InvitationResult,
  MembershipDirectory,
} from "../../src/directory";
import type { CompanyDependencies } from "../../src/server";
import { createServer } from "../../src/server";
import type { CompanySettings, SettingsCache } from "../../src/settings-cache";
import type { TenantContext } from "../../src/types";

export interface QueryCall {
  text: string;
  params: unknown[];
  tenant: string | null;
}

/** A fake database that records which tenant each query ran under. */
export class FakeDb implements Db {
  readonly calls: QueryCall[] = [];
  readonly transactions: string[] = [];
  queriesOutsideTransaction = 0;
  private tenant: string | null = null;

  constructor(
    private readonly rows: (
      text: string,
      params: unknown[],
      tenant: string | null,
    ) => QueryRow[] = () => [],
  ) {}

  async query<T extends QueryRow = QueryRow>(
    text: string,
    params: unknown[] = [],
  ): Promise<T[]> {
    if (this.tenant === null) this.queriesOutsideTransaction += 1;
    this.calls.push({ text, params, tenant: this.tenant });
    return this.rows(text, params, this.tenant) as T[];
  }

  async transaction<T>(orgId: string, fn: (tx: Db) => Promise<T>): Promise<T> {
    this.transactions.push(orgId);
    const previous = this.tenant;
    this.tenant = orgId;
    try {
      return await fn(this);
    } finally {
      this.tenant = previous;
    }
  }
}

export class FakeDirectory implements MembershipDirectory {
  readonly invites: Array<{
    organizationId: string;
    inviterId: string;
    email: string;
    role: string;
  }> = [];
  readonly removals: Array<{ organizationId: string; identifier: string }> = [];

  constructor(private readonly companies: Record<string, CompanySummary[]> = {}) {}

  async listForUser(userId: string): Promise<CompanySummary[]> {
    return this.companies[userId] ?? [];
  }

  async invite(input: {
    organizationId: string;
    inviterId: string;
    email: string;
    role: string;
  }): Promise<InvitationResult> {
    this.invites.push(input);
    return {
      id: `invite-${this.invites.length}`,
      email: input.email,
      role: input.role,
      expiresAt: new Date(Date.now() + 7 * 86_400_000).toISOString(),
    };
  }

  async remove(input: {
    organizationId: string;
    identifier: string;
  }): Promise<{ memberId: string; email: string }> {
    this.removals.push(input);
    return { memberId: "member-removed", email: input.identifier };
  }
}

/** In-memory KV stand-in that uses the real `org:<orgId>:settings` key shape. */
export class FakeCache implements SettingsCache {
  private readonly entries = new Map<string, CompanySettings>();

  async get(orgId: string): Promise<CompanySettings | null> {
    return this.entries.get(`org:${orgId}:settings`) ?? null;
  }

  async put(orgId: string, settings: CompanySettings): Promise<void> {
    this.entries.set(`org:${orgId}:settings`, settings);
  }

  async delete(orgId: string): Promise<void> {
    this.entries.delete(`org:${orgId}:settings`);
  }
}

export interface MpcResult {
  content?: Array<{ type: string; text?: string }>;
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
  tools?: Array<{
    name: string;
    description?: string;
    inputSchema?: Record<string, unknown>;
    annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean };
  }>;
}

export interface JsonRpcResponse {
  jsonrpc: string;
  id: number;
  result?: MpcResult;
  error?: { code: number; message: string };
}

function ssePayload(text: string): Record<string, unknown> {
  if (text.trim().startsWith("{")) {
    return JSON.parse(text) as Record<string, unknown>;
  }
  const dataLines = text
    .split(/\r?\n/)
    .filter((line) => line.startsWith("data: "))
    .map((line) => line.slice("data: ".length));
  expect(dataLines.length).toBeGreaterThan(0);
  return JSON.parse(dataLines.at(-1) ?? "{}") as Record<string, unknown>;
}

const IncomingRequest = Request<unknown, IncomingRequestCfProperties>;

export async function rpc(
  tenant: TenantContext | null,
  db: Db,
  method: string,
  params: Record<string, unknown>,
  id: number,
  dependencies: CompanyDependencies,
  extraHeaders: Record<string, string> = {},
): Promise<JsonRpcResponse> {
  const handler = createMcpHandler(() =>
    createServer(tenant, db, dependencies),
  );
  const request = new IncomingRequest("http://example.com/mcp", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      ...extraHeaders,
    },
    body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
  });
  const response = await handler.fetch(request, {
    authInfo: {
      token: "test-token",
      clientId: "test-client",
      scopes: [],
      extra: { tenant, db },
    },
  });
  const text = await response.text();
  expect(response.status, text).toBe(200);
  return ssePayload(text) as unknown as JsonRpcResponse;
}

export async function callTool(
  tenant: TenantContext | null,
  db: Db,
  name: string,
  args: Record<string, unknown>,
  id: number,
  dependencies: CompanyDependencies,
): Promise<JsonRpcResponse> {
  return rpc(
    tenant,
    db,
    "tools/call",
    { name, arguments: args },
    id,
    dependencies,
  );
}

export function textOf(result: JsonRpcResponse): string {
  return result.result?.content?.find((block) => block.type === "text")?.text ?? "";
}

export function assertTenantQueries(db: FakeDb, orgId: string): void {
  expect(db.transactions).toContain(orgId);
  expect(db.queriesOutsideTransaction).toBe(0);
  expect(db.calls.length).toBeGreaterThan(0);
  expect(db.calls.every((call) => call.tenant === orgId)).toBe(true);
}

export const sharedTenant: TenantContext = {
  userId: "user-a",
  orgId: "org-a",
  role: "admin",
  tier: "shared",
  databaseBinding: "HYPERDRIVE",
};

export const dedicatedTenant: TenantContext = {
  userId: "user-b",
  orgId: "org-b",
  role: "admin",
  tier: "dedicated",
  databaseBinding: "HYPERDRIVE_ENTERPRISE",
};
