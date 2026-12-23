// Bundles the CLI and its dependencies into one JS file for the Python package (run with Node),
// and with --binary <bun target>... also compiles standalone executables with Bun (no Node needed).
import { build } from "esbuild";
import { cpSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { execFileSync } from "node:child_process";

const out = "../python/src/oauthbox/_server";
rmSync(`${out}/fonts`, { recursive: true, force: true });
mkdirSync(out, { recursive: true });

// emulate reads its Geist fonts (OFL) at load time for its own UI pages, which oauthbox never serves.
// Replacing the reads keeps the fonts out of the package and lets the bundle run from any directory.
const noFonts = {
  name: "no-emulate-fonts",
  setup(b) {
    b.onLoad({ filter: /@emulators[\\/](core|google)[\\/]dist[\\/]index\.js$/ }, (args) => ({
      contents: readFileSync(args.path, "utf8").replace(/readFileSync\(join\(__dirname, "fonts", "[^"]+"\)\)/g, "Buffer.alloc(0)"),
      loader: "js",
    }));
  },
};

await build({
  entryPoints: ["src/cli.ts"],
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node20",
  outfile: `${out}/server.mjs`,
  legalComments: "eof",
  plugins: [noFonts],
  banner: {
    js: "// oauthbox server bundle. Includes emulate (Apache-2.0); see THIRD_PARTY_NOTICES.md.\nimport { createRequire as __cr } from \"node:module\"; const require = __cr(import.meta.url);",
  },
});
for (const f of ["LICENSE", "NOTICE", "THIRD_PARTY_NOTICES.md"]) cpSync(`../${f}`, `${out}/${f}`);
cpSync("../docs/AGENTS.md", `${out}/AGENTS.md`); // `python -m oauthbox agents` prints it

const i = process.argv.indexOf("--binary");
if (i >= 0) {
  const target = process.argv[i + 1]; // e.g. bun-darwin-arm64, bun-linux-x64, bun-windows-x64
  rmSync(`${out}/bin`, { recursive: true, force: true });
  const exe = `${out}/bin/oauthbox${target.includes("windows") ? ".exe" : ""}`;
  execFileSync("npx", ["bun", "build", "--compile", "--minify", `--target=${target}`, `${out}/server.mjs`, "--outfile", exe], { stdio: "inherit" });
}
