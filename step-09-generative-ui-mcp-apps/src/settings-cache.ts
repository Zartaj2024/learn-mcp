import { tenantKey } from "./tenancy";

export interface CompanySettings {
  currency: string;
  fiscalYearStartMonth: number;
  salesThreshold: string;
  updatedAt: string | null;
}

/**
 * Per-company settings cached in Workers KV. The key starts with the company
 * (`org:<orgId>:settings`), so two companies can never share an entry. KV can
 * be up to a minute stale, which is why `update_company_settings` deletes the
 * entry and the cache also expires after a minute.
 */
export interface SettingsCache {
  get(orgId: string): Promise<CompanySettings | null>;
  put(orgId: string, settings: CompanySettings): Promise<void>;
  delete(orgId: string): Promise<void>;
}

const TTL_SECONDS = 60;

export function kvSettingsCache(kv: KVNamespace): SettingsCache {
  const keyFor = (orgId: string) => tenantKey({ orgId }, "settings");

  return {
    async get(orgId) {
      const stored = await kv.get(keyFor(orgId), "json");
      return (stored as CompanySettings | null) ?? null;
    },
    async put(orgId, settings) {
      await kv.put(keyFor(orgId), JSON.stringify(settings), {
        expirationTtl: TTL_SECONDS,
      });
    },
    async delete(orgId) {
      await kv.delete(keyFor(orgId));
    },
  };
}
