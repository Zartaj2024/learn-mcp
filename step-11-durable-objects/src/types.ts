export const ORG_CLAIM = "https://learn-mcp.dev/org";

/** The caller resolved from the verified access token. */
export interface AuthIdentity {
  userId: string;
  orgId: string;
  role: string;
}

/** How a company's data is stored: shared tables, or a database of its own. */
export type TenantTier = "shared" | "dedicated";

/**
 * Everything a handler needs to act for one company. Resolved once per request
 * from the token; no tool, resource or prompt may take these as input.
 */
export interface TenantContext extends AuthIdentity {
  tier: TenantTier;
  databaseBinding: string;
}

/**
 * The company and user carried with every background message, Workflow run,
 * task and event from later steps, so the handler can re-check them.
 */
export interface TenantEnvelope {
  orgId: string;
  userId: string;
  requestId: string;
}
