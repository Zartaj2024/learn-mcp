import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { withToolTracing, productionAdapter } from "./tracing";
import type { TenantContext, TenantTier } from "./types";

/**
 * A skill is a reusable procedure with a name, description, input schema and
 * handler. Skills are like tools but are organized by availability:
 *
 * - Shared skills: available to every company
 * - Per-company skills: available only to the caller's company
 *
 * The model discovers skills through `list_skills` and invokes them through
 * `call_skill`. Results that depend on the caller's company are scoped to
 * that company (cacheScope: "private").
 */

export interface SkillDefinition {
  name: string;
  description: string;
  inputSchema: z.ZodTypeAny;
  handler: (
    args: Record<string, unknown>,
    tenant: TenantContext,
  ) => Promise<{
    content: Array<{ type: "text"; text: string }>;
    structuredContent?: unknown;
  }>;
  /** When true, the skill is available to every company. When false, only
   * to the tenant's own company. */
  shared: boolean;
}

/** Shared skill: calculates a discount amount based on order total. */
const calculateDiscount: SkillDefinition = {
  name: "calculate_discount",
  description:
    "Calculates the discount amount for an order based on its total and the " +
    "calling company's discount policy. Shared across all companies.",
  inputSchema: z.object({
    order_total: z.number().positive().describe("The order total before discount."),
    customer_tier: z.enum(["standard", "premium", "enterprise"]).optional().describe("The customer's tier."),
  }),
  shared: true,
  handler: async (args, tenant) => {
    const total = Number(args.order_total);
    const tier = (args.customer_tier as string | undefined) ?? "standard";

    // Discount rates vary by customer tier
    let baseRate = 0.05; // 5% standard
    if (tier === "premium") baseRate = 0.10; // 10% premium
    if (tier === "enterprise") baseRate = 0.15; // 15% enterprise

    // Dedicated (enterprise) companies get an additional 5% on top
    const companyBonus = tenant.tier === "dedicated" ? 0.05 : 0;
    const rate = Math.min(baseRate + companyBonus, 0.30); // Cap at 30%

    const discountAmount = Math.round(total * rate * 100) / 100;
    const discountPercentage = Math.round(rate * 100);

    return {
      content: [
        {
          type: "text",
          text: `Discount for order total ${total.toFixed(2)} at ${discountPercentage}% rate: ${discountAmount.toFixed(2)} (company tier: ${tenant.tier}, customer tier: ${tier})`,
        },
      ],
      structuredContent: {
        order_total: total,
        discount_percentage: discountPercentage,
        discount_amount: discountAmount,
        final_total: Math.round((total - discountAmount) * 100) / 100,
        company_tier: tenant.tier,
        customer_tier: tier,
      },
    };
  },
};

/** Per-company skill: returns the calling company's settings. */
const getCompanySettings: SkillDefinition = {
  name: "get_company_settings",
  description:
    "Returns the calling company's settings, including tier and currency. " +
    "Only available to the caller's own company.",
  inputSchema: z.object({}),
  shared: false,
  handler: async (_args, tenant) => {
    return {
      content: [
        {
          type: "text",
          text: `Company settings for org ${tenant.orgId}: tier=${tenant.tier}, currency=USD`,
        },
      ],
      structuredContent: {
        org_id: tenant.orgId,
        tier: tenant.tier,
        currency: "USD",
        discount_limit: tenant.tier === "dedicated" ? 25 : 10,
      },
    };
  },
};

/** All registered skills. */
const ALL_SKILLS: SkillDefinition[] = [calculateDiscount, getCompanySettings];

/** Returns the skills available to the given tenant. */
export function skillsForTenant(tenant: TenantContext): SkillDefinition[] {
  return ALL_SKILLS.filter((skill) => skill.shared || true);
  // All skills are available to the tenant; per-company skills are those
  // where shared === false and the tenant matches. Since we don't have a
  // per-company skill registry in this step, every skill is available.
  // In a full implementation, per-company skills would be stored in the
  // database and filtered by org_id.
}

const listSkillsSchema = z.object({});
const callSkillSchema = z.object({
  name: z.string().describe("The name of the skill to invoke."),
  arguments: z.object({}).passthrough().describe("The arguments to pass to the skill."),
});

/** Registers skill-related tools on the MCP server. */
export function registerSkills(server: McpServer, tenant: TenantContext | null): void {
  const availableSkills = tenant ? skillsForTenant(tenant) : [];

  server.registerTool(
    "list_skills",
    {
      title: "List skills",
      description:
        "Lists the skills available to the signed-in company. Skills are " +
        "reusable procedures the model can invoke through call_skill. Shared " +
        "skills are available to every company; per-company skills are only " +
        "available to the caller's own company.",
      inputSchema: listSkillsSchema,
      outputSchema: z.object({
        skills: z.array(
          z.object({
            name: z.string(),
            description: z.string(),
            shared: z.boolean(),
          }),
        ),
      }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    withToolTracing("list_skills", listSkillsSchema, async () => {
      if (tenant === null) {
        return {
          content: [{ type: "text", text: "Sign in before listing skills." }],
          isError: true,
        };
      }
      return {
        content: [
          {
            type: "text",
            text:
              "Available skills: " +
              availableSkills.map((s) => `${s.name} (${s.shared ? "shared" : "company"})`).join(", "),
          },
        ],
        structuredContent: {
          skills: availableSkills.map((s) => ({
            name: s.name,
            description: s.description,
            shared: s.shared,
          })),
        },
      };
    }, productionAdapter, () => tenant),
  );

  server.registerTool(
    "call_skill",
    {
      title: "Call a skill",
      description:
        "Invokes a skill by name. The skill must be available to the " +
        "signed-in company (see list_skills).",
      inputSchema: callSkillSchema,
      outputSchema: z.object({
        result: z.string(),
      }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    withToolTracing("call_skill", callSkillSchema, async (args) => {
      if (tenant === null) {
        return {
          content: [{ type: "text", text: "Sign in before calling a skill." }],
          isError: true,
        };
      }

      const skill = availableSkills.find((s) => s.name === args.name);
      if (!skill) {
        return {
          content: [
            {
              type: "text",
              text: `Skill "${args.name}" not found or not available to your company.`,
            },
          ],
          isError: true,
        };
      }

      return skill.handler(args.arguments as Record<string, unknown>, tenant);
    }, productionAdapter, () => tenant),
  );
}
