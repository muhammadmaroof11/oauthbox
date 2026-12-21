import { createServer as createNetServer } from "node:net";
import type { Server } from "node:http";
import { createServer, serve } from "@emulators/core";
import { GoogleMock } from "./mock.js";
import { loadConfig, type MockConfig } from "./seed.js";

export { SCENARIOS, Scenario, type ScenarioName } from "./scenarios.js";
export type { MockConfig, MockUser, MockClient } from "./seed.js";
export { GoogleMock };

export interface StartOptions {
  /** 0 (default) picks a free port. */
  port?: number;
  host?: string;
  /** Path to google-mock.yaml / .json, or the config itself. */
  seed?: string | MockConfig;
}

export interface RunningMock {
  url: string;
  mock: GoogleMock;
  stop(): Promise<void>;
}

function freePort(host: string) {
  return new Promise<number>((resolve, reject) => {
    const s = createNetServer();
    s.once("error", reject);
    s.listen(0, host, () => {
      const port = (s.address() as { port: number }).port;
      s.close(() => resolve(port));
    });
  });
}

/** Starts the simulator on its own port. */
export async function startGoogleMock(opts: StartOptions = {}): Promise<RunningMock> {
  const host = opts.host ?? "127.0.0.1";
  const port = opts.port || (await freePort(host));
  const config = typeof opts.seed === "string" ? loadConfig(opts.seed) : (opts.seed ?? {});
  const baseUrl = `http://${host}:${port}`;
  const mock = new GoogleMock(config, baseUrl);
  await mock.keys.init();
  const { store } = createServer(mock.plugin(), { port, baseUrl });
  void store;
  mock.seed();
  const server: Server = serve({ fetch: mock.fetch, port, hostname: host });
  await new Promise<void>((resolve, reject) => {
    server.once("listening", resolve);
    server.once("error", reject);
  });
  return {
    url: baseUrl,
    mock,
    stop: () => new Promise((resolve) => server.close(() => resolve())),
  };
}
