/**
 * Build the widget screens into one self-contained HTML file.
 *
 * The chat host renders a `ui://` resource in a sandboxed iframe. That sandbox
 * blocks fetches to CDNs, so the bundle (React, the MCP Apps client and the
 * widgets) must be inlined here at build time. Wrangler then imports the
 * generated HTML as a text module, which the server serves as the resource.
 *
 * All three screens share one bundle because they share React and the MCP Apps
 * client. The file keeps two placeholders — `__STOCKROOM_VIEW_NAME__` and
 * `__STOCKROOM_TITLE__` — that the server replaces when it serves a specific
 * resource. That keeps the Worker's imported text small without duplicating a
 * megabyte of vendor code three times.
 */
import { build } from "esbuild";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { WIDGET_CSS } from "../widgets/styles";

const OUT_DIR = join("widgets", "generated");
const OUT_FILE = join(OUT_DIR, "app.html");

function htmlShell(script: string): string {
  // A literal </script> inside the minified bundle would end the script tag
  // early, so escape the closing sequence before inlining it.
  const safeScript = script.replace(/<\/script/gi, "<\\/script");
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <meta name="color-scheme" content="light dark" />
  <title>__STOCKROOM_TITLE__</title>
  <style>${WIDGET_CSS}</style>
</head>
<body>
  <div id="root"><p class="status">Loading…</p></div>
  <script>window.__STOCKROOM_VIEW__="__STOCKROOM_VIEW_NAME__";</script>
  <script>${safeScript}</script>
</body>
</html>
`;
}

async function main(): Promise<void> {
  await mkdir(OUT_DIR, { recursive: true });

  const result = await build({
    entryPoints: ["widgets/app.tsx"],
    bundle: true,
    write: false,
    format: "iife",
    platform: "browser",
    target: ["es2022"],
    jsx: "automatic",
    minify: true,
    legalComments: "none",
    define: {
      "process.env.NODE_ENV": '"production"',
    },
  });

  const script = result.outputFiles[0]?.text ?? "";
  if (!script) throw new Error("esbuild produced no widget output");

  await writeFile(OUT_FILE, htmlShell(script), "utf8");
  console.log(
    `${OUT_FILE}  (${Math.round(Buffer.byteLength(script) / 1024)} KiB of script)`,
  );
}

main().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
