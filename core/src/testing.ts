// Test-runner helper for Vitest and Jest: one simulator per test file, reset before each test.
import { startGoogleMock, type RunningMock, type StartOptions } from "./index.js";

type Hook = (fn: () => unknown) => void;
export interface Hooks { beforeAll: Hook; afterAll: Hook; beforeEach: Hook }

/**
 * Call at the top of a test file. Uses the runner's global hooks (Jest; Vitest with `globals: true`),
 * or pass them: `useGoogleMock({}, { beforeAll, afterAll, beforeEach })` with the imports from "vitest".
 * `{ intercept: true }` also reroutes requests for Google's hosts to the simulator for the whole file.
 */
export function useGoogleMock(
  opts: StartOptions & { intercept?: boolean } = {},
  hooks: Hooks = globalThis as unknown as Hooks,
): RunningMock {
  let running: RunningMock | undefined;
  let restore: (() => void) | undefined;
  hooks.beforeAll(async () => {
    running = await startGoogleMock(opts);
    if (opts.intercept) restore = running.intercept();
  });
  hooks.afterAll(() => {
    restore?.();
    return running?.stop();
  });
  hooks.beforeEach(() => running?.reset());
  return new Proxy({} as RunningMock, {
    get(_target, key) {
      if (!running) throw new Error("oauthbox: the simulator starts in beforeAll; use it inside tests or hooks.");
      const value = (running as any)[key];
      return typeof value === "function" ? value.bind(running) : value;
    },
  });
}
