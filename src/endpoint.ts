import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer, type IncomingHttpHeaders } from "node:http";
import { json } from "node:stream/consumers";

import { record } from "./settings.ts";

export async function localEndpoint(
  route: (
    path: string,
    body: Record<string, unknown>,
    headers: IncomingHttpHeaders,
    signal: AbortSignal,
  ) => Promise<{ type: string; body: string; status?: number }>,
) {
  const prefix = `/${randomUUID()}`;
  const server = createServer(async (req, res) => {
    if (req.method !== "POST" || !req.url?.startsWith(`${prefix}/`)) {
      res.writeHead(404).end();
      return;
    }
    try {
      const body: unknown = await json(req);
      if (!record(body)) throw new Error("Expected a request object");
      const controller = new AbortController();
      res.on("close", () => controller.abort());
      const reply = await route(req.url.slice(prefix.length), body, req.headers, controller.signal);
      res.writeHead(reply.status ?? 200, { "Content-Type": reply.type }).end(reply.body);
    } catch (error) {
      res.writeHead(400).end(String(error));
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Missing local port");
  return {
    url: `http://127.0.0.1:${address.port}${prefix}`,
    close: () => {
      server.close();
      server.closeAllConnections();
    },
  };
}
