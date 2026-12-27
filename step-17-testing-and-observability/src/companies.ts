import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { withToolTracing, productionAdapter } from "./tracing";
import { confirmationFields } from "./confirmation";
import { forTenant, type Db, type QueryRow } from "./db";
import type { MembershipDirectory } from "./directory";
import { NotFoundError, ValidationError } from "./errors";
import type { CompanySettings, SettingsCache } from "./settings-cache";
import { isAdmin } from "./tenancy";
import type { TenantContext } from "./types";

const DEFAULT_SETTINGS: CompanySettings = {
  currency: "USD",
  fiscalYearStartMonth: 1,
  salesThreshold: "0.00",
  updatedAt: null,
};

const settingsShape = z.object({
  currency: z.string().regex(/^[A-Z]{3}$/, "Use a three-letter currency code."),
  fiscalYearStartMonth: z.number().int().min(1).max(12),
  salesThreshold: z.string(),
  updatedAt: z.string().nullable(),
});

const readOnlyAnnotations = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
} as const;

const writeAnnotations = {
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: false,
  openWorldHint: false,
} as const;

const updateCompanySettingsSchema = z
  .object({
    currency: z
      .string()
      .regex(/^[A-Z]{3}$/, "Use a three-letter currency code.")
      .optional(),
    fiscalYearStartMonth: z.number().int().min(1).max(12).optional(),
    salesThreshold: z.number().min(0).max(1_000_000_000).optional(),
  })
  .extend(confirmationFields);

const inviteMemberSchema = z
  .object({
    email: z.string().email().max(320),
    role: z.enum(["admin", "member"]),
  })
  .extend(confirmationFields);

const removeMemberSchema = z
  .object({
    identifier: z.string().min(1).max(320),
  })
  .extend(confirmationFields);

function textContent(text: string) {
  return [{ type: "text" as const, text }];
}

function toolError(message: string) {
  return { content: textContent(message), isError: true as const };
}

function toSettings(row: QueryRow | undefined): CompanySettings {
  if (!row) return { ...DEFAULT_SETTINGS };
  return {
    currency: String(row.currency),
    fiscalYearStartMonth: Number(row.fiscalYearStartMonth),
    salesThreshold: Number(row.salesThreshold).toFixed(2),
    updatedAt: row.updatedAt ? String(row.updatedAt) : null,
  };
}

const settingsSql = `
  SELECT currency,
         fiscal_year_start_month AS "fiscalYearStartMonth",
         sales_threshold::numeric(14, 2)::text AS "salesThreshold",
         updated_at AS "updatedAt"
  FROM sales.company_settings
  WHERE org_id = $1
`;

/** Read one company's settings inside its tenant transaction. */
export async function readCompanySettings(
  db: Db,
  orgId: string,
): Promise<CompanySettings | null> {
  return forTenant(db, orgId, async (tx) => {
    const rows = await tx.query(settingsSql, [orgId]);
    return rows.length === 0 ? null : toSettings(rows[0]);
  });
}

/** Upsert one company's settings inside its tenant transaction. */
export async function writeCompanySettings(
  db: Db,
  orgId: string,
  userId: string,
  settings: Pick<
    CompanySettings,
    "currency" | "fiscalYearStartMonth" | "salesThreshold"
  >,
): Promise<CompanySettings> {
  return forTenant(db, orgId, async (tx) => {
    const rows = await tx.query(
      `INSERT INTO sales.company_settings
         (org_id, currency, fiscal_year_start_month, sales_threshold,
          updated_at, updated_by)
       VALUES ($1, $2, $3, $4, now(), $5)
       ON CONFLICT (org_id) DO UPDATE
         SET currency = EXCLUDED.currency,
             fiscal_year_start_month = EXCLUDED.fiscal_year_start_month,
             sales_threshold = EXCLUDED.sales_threshold,
             updated_at = now(),
             updated_by = EXCLUDED.updated_by
       RETURNING currency,
                 fiscal_year_start_month AS "fiscalYearStartMonth",
                 sales_threshold::numeric(14, 2)::text AS "salesThreshold",
                 updated_at AS "updatedAt"`,
      [
        orgId,
        settings.currency,
        settings.fiscalYearStartMonth,
        settings.salesThreshold,
        userId,
      ],
    );
    return toSettings(rows[0]);
  });
}

/**
 * Company tools. Every one uses the tenant context from the verified token;
 * none takes a company or user ID as input. Membership and role are re-read on
 * each request, so removal and demotion take effect on the next call.
 */
export function registerCompanyTools(
  server: McpServer,
  tenant: TenantContext | null,
  db: Db,
  directory: MembershipDirectory,
  cache: SettingsCache,
): void {
  server.registerTool(
    "list_my_companies",
    {
      title: "List my companies",
      description:
        "List the companies the signed-in user belongs to and their role in each. The current company is the one this connection speaks for; to work in another company, reconnect and choose it. No tool can switch the company a token speaks for.",
      inputSchema: z.object({}),
      outputSchema: z.object({
        companies: z.array(
          z.object({
            orgId: z.string(),
            name: z.string(),
            role: z.string(),
          }),
        ),
        currentOrgId: z.string(),
      }),
      annotations: readOnlyAnnotations,
    },
    withToolTracing("list_my_companies", z.object({}), async () => {
      if (tenant === null) return toolError("Sign in before calling this tool.");
      const companies = await directory.listForUser(tenant.userId);
      const lines = companies.map(
        (company) =>
          `- ${company.name} (${company.role})${
            company.orgId === tenant.orgId ? " — current" : ""
          }`,
      );
      return {
        content: textContent(
          [
            `You belong to ${companies.length} company(ies).`,
            ...lines,
            "This connection speaks for the current company only. To work in another company, sign out and reconnect, then choose it at the company step.",
          ].join("\n"),
        ),
        structuredContent: { companies, currentOrgId: tenant.orgId },
      };
    }, productionAdapter, () => tenant),
  );

  server.registerTool(
    "get_company_settings",
    {
      title: "Get company settings",
      description:
        "Read the signed-in company's settings: currency, fiscal year start month and sales threshold. Cached per company.",
      inputSchema: z.object({}),
      outputSchema: z.object({
        settings: settingsShape,
        source: z.enum(["cache", "database", "defaults"]),
      }),
      annotations: readOnlyAnnotations,
    },
    withToolTracing("get_company_settings", z.object({}), async () => {
      if (tenant === null) return toolError("Sign in before calling this tool.");

      const cached = await cache.get(tenant.orgId);
      let settings: CompanySettings;
      let source: "cache" | "database" | "defaults";

      if (cached !== null) {
        settings = cached;
        source = "cache";
      } else {
        const stored = await readCompanySettings(db, tenant.orgId);
        if (stored !== null) {
          settings = stored;
          source = "database";
        } else {
          settings = { ...DEFAULT_SETTINGS };
          source = "defaults";
        }
        await cache.put(tenant.orgId, settings);
      }

      return {
        content: textContent(
          [
            `Currency: ${settings.currency}`,
            `Fiscal year starts in month ${settings.fiscalYearStartMonth}.`,
            `Sales threshold: ${settings.salesThreshold}.`,
            `Source: ${source}.`,
          ].join("\n"),
        ),
        structuredContent: { settings, source },
      };
    }, productionAdapter, () => tenant),
  );

  server.registerTool(
    "update_company_settings",
    {
      title: "Update company settings",
      description:
        "Change the signed-in company's currency, fiscal year start month or sales threshold. Admin only. Saves to the company's database and clears the cached copy.",
      inputSchema: updateCompanySettingsSchema,
      outputSchema: z.object({
        settings: settingsShape,
        source: z.literal("database"),
      }),
      annotations: writeAnnotations,
    },
    withToolTracing("update_company_settings", updateCompanySettingsSchema, async (input) => {
      if (tenant === null) return toolError("Sign in before calling this tool.");
      if (!isAdmin(tenant)) {
        return toolError(
          "Only a company admin can change company settings.",
        );
      }
      if (
        input.currency === undefined &&
        input.fiscalYearStartMonth === undefined &&
        input.salesThreshold === undefined
      ) {
        return toolError(
          "Provide at least one of currency, fiscalYearStartMonth or salesThreshold.",
        );
      }

      try {
        const current =
          (await readCompanySettings(db, tenant.orgId)) ?? DEFAULT_SETTINGS;
        const settings = await writeCompanySettings(db, tenant.orgId, tenant.userId, {
          currency: input.currency ?? current.currency,
          fiscalYearStartMonth:
            input.fiscalYearStartMonth ?? current.fiscalYearStartMonth,
          salesThreshold:
            input.salesThreshold === undefined
              ? current.salesThreshold
              : input.salesThreshold.toFixed(2),
        });
        await cache.delete(tenant.orgId);

        return {
          content: textContent(
            `Saved. Currency ${settings.currency}; fiscal year starts in month ${settings.fiscalYearStartMonth}; sales threshold ${settings.salesThreshold}. The cached copy was cleared.`,
          ),
          structuredContent: { settings, source: "database" as const },
        };
      } catch (error) {
        if (error instanceof ValidationError) return toolError(error.message);
        return toolError("Could not save company settings. Try again.");
      }
    }, productionAdapter, () => tenant),
  );

  server.registerTool(
    "invite_member",
    {
      title: "Invite a member",
      description:
        "Record an invitation for someone to join the signed-in company with the member or admin role. Admin only. No email is sent; the invitation is stored for the person to accept.",
      inputSchema: inviteMemberSchema,
      outputSchema: z.object({
        invitation: z.object({
          id: z.string(),
          email: z.string(),
          role: z.string(),
          expiresAt: z.string(),
        }),
      }),
      annotations: writeAnnotations,
    },
    withToolTracing("invite_member", inviteMemberSchema, async ({ email, role }) => {
      if (tenant === null) return toolError("Sign in before calling this tool.");
      if (!isAdmin(tenant)) {
        return toolError("Only a company admin can invite members.");
      }
      try {
        const invitation = await directory.invite({
          organizationId: tenant.orgId,
          inviterId: tenant.userId,
          email,
          role,
        });
        return {
          content: textContent(
            `Recorded an invitation for ${invitation.email} as ${invitation.role}. It expires ${invitation.expiresAt}.`,
          ),
          structuredContent: { invitation },
        };
      } catch (error) {
        if (error instanceof ValidationError) return toolError(error.message);
        return toolError("Could not record the invitation. Try again.");
      }
    }, productionAdapter, () => tenant),
  );

  server.registerTool(
    "remove_member",
    {
      title: "Remove a member",
      description:
        "Remove someone from the signed-in company by email or member ID. Admin only. The removed member loses access on their next call. The last admin cannot be removed.",
      inputSchema: removeMemberSchema,
      outputSchema: z.object({
        removed: z.object({
          memberId: z.string(),
          email: z.string(),
        }),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    withToolTracing("remove_member", removeMemberSchema, async ({ identifier }) => {
      if (tenant === null) return toolError("Sign in before calling this tool.");
      if (!isAdmin(tenant)) {
        return toolError("Only a company admin can remove members.");
      }
      try {
        const removed = await directory.remove({
          organizationId: tenant.orgId,
          identifier,
        });
        return {
          content: textContent(
            `Removed ${removed.email} from the company. Their next request will be refused.`,
          ),
          structuredContent: { removed },
        };
      } catch (error) {
        if (error instanceof ValidationError) return toolError(error.message);
        if (error instanceof NotFoundError) return toolError("Member not found.");
        return toolError("Could not remove the member. Try again.");
      }
    }, productionAdapter, () => tenant),
  );
}
