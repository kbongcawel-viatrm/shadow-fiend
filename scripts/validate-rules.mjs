#!/usr/bin/env node
// Lints rules.yaml by executing the same parser the Worker runs at startup.
// Bundles src/config.ts (imports rules.yaml as text, compiles all regexes and
// rule structures at module init) and imports the bundle — any YAML, regex,
// or structural error fails here instead of at Worker runtime (1101s).
import { buildSync } from "esbuild";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const outdir = mkdtempSync(join(tmpdir(), "sf-rules-"));
const outfile = join(outdir, "config.mjs");

try {
  buildSync({
    entryPoints: [join(root, "src/config.ts")],
    bundle: true,
    format: "esm",
    platform: "neutral",
    loader: { ".yaml": "text" },
    outfile,
    logLevel: "silent",
  });
  const { policy } = await import(pathToFileURL(outfile).href);
  const n = (v) => (Array.isArray(v) ? v.length : 0);
  console.log(
    `rules.yaml OK — mode=${policy.mode} ` +
      `allow=${n(policy.allow)} block=${n(policy.block)} ` +
      `mandatory=${n(policy._mandatory)} challenge=${n(policy.challenge)} ` +
      `rate_limits=${n(policy.rate_limits)}`,
  );
} catch (err) {
  console.error(`rules.yaml INVALID: ${err.message}`);
  process.exit(1);
} finally {
  rmSync(outdir, { recursive: true, force: true });
}
