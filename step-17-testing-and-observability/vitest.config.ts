import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

// Miniflare insists on a Hyperdrive connection string even though these unit
// tests use a fake Db and never open a Postgres connection. A throwaway local
// URL satisfies the binding check without pointing at a real database.
process.env.CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE ??=
  "postgresql://test:test@127.0.0.1:5432/test";
process.env.CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE_ENTERPRISE ??=
  "postgresql://test:test@127.0.0.1:5432/test";

export default defineConfig(async () => {
  const migrations = await readD1Migrations("./migrations");

  return {
    plugins: [
      cloudflareTest({
        wrangler: { configPath: "./wrangler.jsonc" },
        // No live Workers AI or Hyperdrive calls in unit tests: the suite
        // injects a fake Db and the deterministic embedder instead.
        remoteBindings: false,
        miniflare: {
          bindings: { TEST_MIGRATIONS: migrations },
        },
      }),
    ],
    test: {
      setupFiles: ["./test/apply-migrations.ts"],
      // Each file starts its own Workers runtime. Running files one at a time
      // keeps the test run inside a small machine's memory (CI included).
      fileParallelism: false,
    },
  };
});
