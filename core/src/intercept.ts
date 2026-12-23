// Sends requests for Google's hosts to the simulator instead, for Node libraries that hard-code Google's URLs
// (google-auth-library posts service-account JWTs to https://oauth2.googleapis.com/token with no override).
// oauthbox serves Google's paths, so only the scheme, host and port change.
import http from "node:http";
import https from "node:https";

const GOOGLE_HOST = /(^|\.)googleapis\.com$|^accounts\.google\.com$/;

/** Reroutes Google hosts in node:https and global fetch to `baseUrl`. Returns a function that undoes it. */
export function interceptGoogle(baseUrl: string): () => void {
  const realRequest = https.request;
  const realGet = https.get;
  const realFetch = globalThis.fetch;
  const reroute = (u: URL) => (GOOGLE_HOST.test(u.hostname) ? new URL(u.pathname + u.search, baseUrl) : undefined);

  const request = ((...args: any[]) => {
    const [first, second, third] = args;
    const isUrl = typeof first === "string" || first instanceof URL;
    const opts = (isUrl ? (typeof second === "function" ? {} : second) : first) ?? {};
    const cb = isUrl ? (typeof second === "function" ? second : third) : second;
    const url = isUrl ? new URL(String(first)) : new URL(`https://${opts.hostname ?? opts.host ?? "localhost"}${opts.path ?? "/"}`);
    const to = reroute(url);
    if (!to) return (realRequest as any)(...args);
    const { agent: _a, servername: _s, ...rest } = opts;
    const target = { ...rest, protocol: to.protocol, hostname: to.hostname, host: to.hostname, port: to.port, path: to.pathname + to.search };
    return to.protocol === "https:" ? realRequest(target, cb) : http.request(target, cb);
  }) as typeof https.request;

  https.request = request;
  https.get = ((...args: any[]) => {
    const req = (request as any)(...args);
    req.end();
    return req;
  }) as typeof https.get;
  globalThis.fetch = (input, init) => {
    const to = reroute(new URL(input instanceof Request ? input.url : String(input)));
    if (!to) return realFetch(input, init);
    return realFetch(input instanceof Request ? new Request(to, input) : to, init);
  };
  return () => {
    https.request = realRequest;
    https.get = realGet;
    globalThis.fetch = realFetch;
  };
}
