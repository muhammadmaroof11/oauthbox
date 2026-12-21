// Bundles the CLI and its dependencies into one file that the Python package ships and runs with Node.
import { build } from "esbuild";
import { cpSync, mkdirSync, writeFileSync } from "node:fs";

const out = "../python/src/goauth_sim/_server";
mkdirSync(out, { recursive: true });
await build({
  entryPoints: ["src/cli.ts"],
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node20",
  outfile: `${out}/server.mjs`,
  legalComments: "eof",
  banner: {
    js: "// goauth-sim server bundle. Includes emulate (Apache-2.0); see THIRD_PARTY_NOTICES.md.\nimport { createRequire as __cr } from \"node:module\"; const require = __cr(import.meta.url);",
  },
});
for (const f of ["LICENSE", "NOTICE", "THIRD_PARTY_NOTICES.md"]) cpSync(`../${f}`, `${out}/${f}`);
// emulate reads these at load time for its own UI pages, which goauth-sim does not serve.
// shortcut: empty placeholders keep emulate's Geist fonts (OFL) out of the package; copy the real files if those pages are ever used.
mkdirSync(`${out}/fonts`, { recursive: true });
for (const f of ["geist-sans.woff2", "GeistPixel-Square.woff2", "favicon.ico"]) writeFileSync(`${out}/fonts/${f}`, "");
