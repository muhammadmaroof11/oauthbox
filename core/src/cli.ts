#!/usr/bin/env node
import { parseArgs } from "node:util";
import { startGoogleMock } from "./index.js";

const { values } = parseArgs({
  options: {
    port: { type: "string", default: "4000" },
    host: { type: "string", default: "127.0.0.1" },
    seed: { type: "string" },
    help: { type: "boolean", short: "h" },
  },
});

if (values.help) {
  console.log("Usage: goauth-sim [--port 4000] [--host 127.0.0.1] [--seed google-mock.yaml]\n--port 0 picks a free port.");
  process.exit(0);
}

const running = await startGoogleMock({ port: Number(values.port), host: values.host, seed: values.seed });
// First line is machine-readable: the Python package waits for it.
console.log(JSON.stringify({ event: "listening", url: running.url }));
console.error(`Google OAuth simulator on ${running.url}  (discovery: ${running.url}/.well-known/openid-configuration)`);
for (const sig of ["SIGINT", "SIGTERM"] as const) process.on(sig, () => running.stop().then(() => process.exit(0)));
