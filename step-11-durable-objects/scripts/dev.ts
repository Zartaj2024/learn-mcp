import { spawn } from "node:child_process";
import { readFile } from "node:fs/promises";
import path from "node:path";

/**
 * Local `wrangler dev` needs a connection string for the Hyperdrive binding.
 * Read it from the same `.dev.vars` file Wrangler uses, put it in the one
 * documented environment variable, and never print it.
 */
async function readDevVars(): Promise<Record<string, string>> {
  const values: Record<string, string> = {};
  try {
    const text = await readFile(path.join(process.cwd(), ".dev.vars"), "utf8");
    for (const line of text.split(/\r?\n/)) {
      const match = line.match(/^([A-Z0-9_]+)=(.*)$/);
      if (!match) continue;
      values[match[1]] = match[2].replace(/^"(.*)"$/, "$1").replace(/^'(.*)'$/, "$1");
    }
  } catch {
    // Wrangler will report the missing secret; keep the command readable.
  }
  return values;
}

const values = await readDevVars();
if (!values.DATABASE_URL) {
  console.error(
    "DATABASE_URL is missing from .dev.vars. Copy .dev.vars.example and fill in the connector URL.",
  );
  process.exit(1);
}

const child = spawn(
  process.execPath,
  [path.join("node_modules", "wrangler", "bin", "wrangler.js"), "dev", ...process.argv.slice(2)],
  {
    stdio: "inherit",
    env: {
      ...process.env,
      CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE:
        values.DATABASE_URL,
      ...(values.ENTERPRISE_DATABASE_URL
        ? {
            CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE_ENTERPRISE:
              values.ENTERPRISE_DATABASE_URL,
          }
        : {}),
    },
  },
);

child.on("exit", (code) => {
  process.exit(code ?? 0);
});
