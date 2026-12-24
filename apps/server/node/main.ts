/**
 * The server as an ordinary Node process, for a machine of our own instead
 * of Cloudflare: plain HTTP on localhost behind a proxy that does TLS.
 *
 *   node apps/server/node/main.ts
 *
 *   PORT, BIND         default 8047 on 127.0.0.1
 *   STATE_DIRECTORY    where bar.sqlite lives (systemd sets it); default apps/server/.node-state
 *   WEB_DIST           the built web app; default apps/web/dist
 *
 * Settings are the same names the Worker reads (apps/server/src/env.ts),
 * taken from the environment. The two secrets can instead be one-line
 * files, `bar-token` and `anthropic-api-key`, in $CREDENTIALS_DIRECTORY
 * (systemd's LoadCredential).
 *
 * The routes and the bar's state object are the Worker's own, unchanged:
 * this file supplies what Cloudflare would (the `cloudflare:workers` module,
 * storage, the alarm, static files).
 */
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { registerHooks } from "node:module";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { loadStatic, resolvePage } from "./static.ts";
import { NodeStorage } from "./storage.ts";

const here = fileURLToPath(new URL(".", import.meta.url));
const PORT = Number(process.env.PORT ?? 8047);
const BIND = process.env.BIND ?? "127.0.0.1";
const STATE_DIR = (process.env.STATE_DIRECTORY ?? join(here, "..", ".node-state")).split(":")[0]!;
const WEB_DIST = process.env.WEB_DIST ?? join(here, "..", "..", "web", "dist");
/** Largest request body accepted. The biggest real one is an ingredient list from /admin. */
const MAX_BODY = 256 * 1024;

function credential(name: string): string | undefined {
  const dir = process.env.CREDENTIALS_DIRECTORY;
  if (!dir || !existsSync(join(dir, name))) return undefined;
  return readFileSync(join(dir, name), "utf8").trim() || undefined;
}

const env: Record<string, unknown> = {
  ...process.env,
  BAR_TOKEN: credential("bar-token") ?? process.env.BAR_TOKEN,
  ANTHROPIC_API_KEY: credential("anthropic-api-key") ?? process.env.ANTHROPIC_API_KEY,
};
if (!env.BAR_TOKEN) {
  console.error("BAR_TOKEN is not set (environment, or a bar-token file in $CREDENTIALS_DIRECTORY).");
  process.exit(1);
}

// The Worker's code imports its base class from a module only Cloudflare has.
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "cloudflare:workers") return { url: new URL("./cloudflare-workers.ts", import.meta.url).href, shortCircuit: true };
    return nextResolve(specifier, context);
  },
});
// Not a literal, so the type checker doesn't follow it into Worker-typed code.
const workerEntry = "../src/index.ts";
const worker = (await import(workerEntry)) as {
  default: { fetch(request: Request, env: unknown): Response | Promise<Response> };
  BarDO: new (ctx: unknown, env: unknown) => { alarm(): Promise<void> };
};

// One bar, as on Cloudflare (the Worker asks for the object named "main").
mkdirSync(STATE_DIR, { recursive: true });
let bar: { alarm(): Promise<void> } | undefined;
const storage = new NodeStorage(join(STATE_DIR, "bar.sqlite"), async () => bar?.alarm());
let loaded: Promise<unknown> = Promise.resolve();
bar = new worker.BarDO({ storage, blockConcurrencyWhile: (fn: () => Promise<unknown>) => (loaded = fn()) }, env);
await loaded;
env.BAR = { idFromName: (name: string) => name, get: () => bar };
// Finish any drawings that were cut off by a restart.
await storage.setAlarm(Date.now());

const files = loadStatic(WEB_DIST);
if (!files.has("index.html")) {
  console.error(`No index.html in ${WEB_DIST}. Run \`npm run build\` first.`);
  process.exit(1);
}

function send(res: ServerResponse, status: number, headers: Record<string, string>, body?: Buffer | string): void {
  res.writeHead(status, headers);
  res.end(body);
}

function readBody(req: IncomingMessage): Promise<Buffer | null> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_BODY) {
        resolve(null);
        req.destroy();
      } else chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

async function api(req: IncomingMessage, res: ServerResponse, url: URL): Promise<number> {
  const method = req.method ?? "GET";
  const headers = new Headers();
  for (const [name, value] of Object.entries(req.headers)) {
    if (typeof value === "string") headers.set(name, value);
    else if (value) for (const v of value) headers.append(name, v);
  }
  let body: Buffer | null | undefined;
  if (method !== "GET" && method !== "HEAD") {
    body = await readBody(req);
    if (body === null) {
      send(res, 413, { "Content-Type": "application/json" }, '{"error":"request too large"}');
      return 413;
    }
  }
  const response = await worker.default.fetch(new Request(url, { method, headers, body: body ?? null }), env);
  const out: Record<string, string> = {};
  response.headers.forEach((value, name) => (out[name] = value));
  send(res, response.status, out, Buffer.from(await response.arrayBuffer()));
  return response.status;
}

function page(req: IncomingMessage, res: ServerResponse, url: URL): number {
  if (req.method !== "GET" && req.method !== "HEAD") {
    send(res, 405, { Allow: "GET, HEAD" });
    return 405;
  }
  const name = resolvePage(url.pathname, (f) => files.has(f));
  const file = name === null ? undefined : files.get(name);
  if (!file) {
    send(res, 404, { "Content-Type": "text/plain; charset=utf-8" }, "Not found\n");
    return 404;
  }
  // no-cache: browsers keep their copy but check it, so a new deploy shows on the next load.
  const headers = { "Content-Type": file.type, "Cache-Control": "no-cache", ETag: file.etag };
  if (req.headers["if-none-match"] === file.etag) {
    send(res, 304, headers);
    return 304;
  }
  send(res, 200, { ...headers, "Content-Length": String(file.body.length) }, req.method === "HEAD" ? undefined : file.body);
  return 200;
}

const server = createServer((req, res) => {
  const started = Date.now();
  let url: URL;
  try {
    url = new URL(req.url ?? "/", "http://localhost");
  } catch {
    send(res, 400, { "Content-Type": "text/plain; charset=utf-8" }, "Bad request\n");
    return;
  }
  if (url.pathname === "/healthz") {
    send(res, 200, { "Content-Type": "text/plain; charset=utf-8" }, "ok\n");
    return;
  }
  const isApi = url.pathname === "/api" || url.pathname.startsWith("/api/");
  Promise.resolve(isApi ? api(req, res, url) : page(req, res, url))
    .catch((e) => {
      console.error(e);
      if (!res.headersSent) send(res, 500, { "Content-Type": "application/json" }, '{"error":"internal error"}');
      return 500;
    })
    .then((status) => {
      // The screens poll every couple of seconds; log pages, changes and failures, not the polling.
      if (isApi && req.method === "GET" && status < 400) return;
      const from = String(req.headers["x-forwarded-for"] ?? req.socket.remoteAddress ?? "-").split(",")[0]!.trim();
      console.log(`${from} ${req.method} ${url.pathname} ${status} ${Date.now() - started}ms`);
    });
});

server.listen(PORT, BIND, () => console.log(`Sloptail on http://${BIND}:${PORT}, state in ${STATE_DIR}, ${files.size} static files`));
for (const signal of ["SIGTERM", "SIGINT"] as const) {
  process.on(signal, () => {
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 3000).unref();
  });
}
