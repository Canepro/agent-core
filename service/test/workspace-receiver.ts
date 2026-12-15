// An independent stand-in for a Rocket.Chat workspace. It records every
// request it reads so tests count what reached it, and answers each route
// from a reply the test sets.
import { createServer, request, type IncomingHttpHeaders } from "node:http";
import type { AddressInfo } from "node:net";

export interface Seen { readonly method: string; readonly path: string; readonly query: URLSearchParams; readonly headers: IncomingHttpHeaders }
export interface Reply { status: number; body?: string; headers?: Record<string, string>; delayMs?: number }

export async function workspaceReceiver() {
  const seen: Seen[] = [];
  const routes = new Map<string, (query: URLSearchParams) => Reply>();
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://receiver");
    seen.push({ method: req.method ?? "", path: url.pathname, query: url.searchParams, headers: req.headers });
    const reply = routes.get(url.pathname)?.(url.searchParams) ?? { status: 404 };
    const send = () => { if (!res.destroyed) res.writeHead(reply.status, { "content-type": "application/json", ...reply.headers }).end(reply.body ?? ""); };
    if (reply.delayMs) setTimeout(send, reply.delayMs); else send();
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    origin: `http://127.0.0.1:${String(port)}`,
    seen,
    route(path: string, reply: (query: URLSearchParams) => Reply) { routes.set(path, reply); },
    close: () => new Promise<void>(resolve => { server.closeAllConnections(); server.close(() => { resolve(); }); }),
  };
}

/** A GET that sends only the headers given and never follows a redirect. */
export function plainGet(url: string, headers: Record<string, string>, signal: AbortSignal) {
  return new Promise<{ status: number; text: string }>((resolve, reject) => {
    const req = request(url, { method: "GET", headers, signal });
    req.on("error", reject);
    req.on("response", res => {
      const chunks: Buffer[] = [];
      res.on("data", (chunk: Buffer) => chunks.push(chunk));
      res.on("end", () => { resolve({ status: res.statusCode ?? 0, text: Buffer.concat(chunks).toString("utf8") }); });
      res.on("error", reject);
    });
    req.end();
  });
}
