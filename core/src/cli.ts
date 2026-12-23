#!/usr/bin/env node
import { parseArgs } from "node:util";
import { startGoogleMock } from "./index.js";
import { loadConfig } from "./seed.js";

// Not strict: emulate's own flags (e.g. --service google) are accepted and ignored.
const { values: raw } = parseArgs({
  allowPositionals: true,
  strict: false,
  options: {
    port: { type: "string", default: "4000" },
    host: { type: "string", default: "127.0.0.1" },
    seed: { type: "string" },
    issuer: { type: "string" },
    "auto-approve": { type: "boolean" },
    "emulate-compat": { type: "boolean" },
    log: { type: "boolean" },
    oauth21: { type: "boolean" },
    help: { type: "boolean", short: "h" },
  },
});

const values = raw as { port: string; host: string; seed?: string; issuer?: string; "auto-approve"?: boolean; "emulate-compat"?: boolean; log?: boolean; oauth21?: boolean; help?: boolean };

if (values.help) {
  console.log(
    "Usage: oauthbox [--port 4000] [--host 127.0.0.1] [--seed google-mock.yaml] [--issuer google|self] [--auto-approve] [--emulate-compat] [--log] [--oauth21]\n" +
      "--port 0 picks a free port. The other flags override the seed file (see README).",
  );
  process.exit(0);
}

// Positional words are ignored, so emulate-style commands (`emulate start --service google ...`) also work.
const config = values.seed ? loadConfig(values.seed) : {};
if (values.issuer === "self" || values.issuer === "google") config.issuer = values.issuer;
if (values["auto-approve"]) config.auto_approve = true;
if (values["emulate-compat"]) config.emulate_compat = true;
if (values.log) config.log = true;
if (values.oauth21) config.oauth21 = true;
const running = await startGoogleMock({ port: Number(values.port), host: values.host, seed: config });
// First line is machine-readable: the Python package waits for it.
console.log(JSON.stringify({ event: "listening", url: running.url }));
console.error(`Google OAuth simulator on ${running.url}  (discovery: ${running.url}/.well-known/openid-configuration)`);
for (const sig of ["SIGINT", "SIGTERM"] as const) process.on(sig, () => running.stop().then(() => process.exit(0)));
