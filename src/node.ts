// Self-hosted Node entry: node src/node.ts
// Env: PORT (default 8787), DB_PATH (default ./museliving.db),
//      ADMIN_TOKEN (required), BASE_URL (default http://localhost:PORT)
import { createServer } from "node:http";
import { createApp } from "./core.ts";
import { Store } from "./store.ts";
import { nodeSqliteExecutor } from "./store-node.ts";

const port = Number(process.env.PORT ?? 8787);
const adminToken = process.env.ADMIN_TOKEN;
if (!adminToken) {
  console.error("ADMIN_TOKEN is required");
  process.exit(1);
}

const app = createApp(new Store(nodeSqliteExecutor(process.env.DB_PATH ?? "./museliving.db")), {
  adminToken,
  baseUrl: process.env.BASE_URL ?? `http://localhost:${port}`,
});

const server = createServer(async (req, res) => {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  const body = Buffer.concat(chunks);
  const request = new Request(`http://${req.headers.host ?? "localhost"}${req.url}`, {
    method: req.method,
    headers: req.headers as HeadersInit,
    body: req.method === "GET" || req.method === "HEAD" ? undefined : body,
  });
  const response = await app(request);
  res.writeHead(response.status, Object.fromEntries(response.headers));
  if (response.body) {
    // Stream (SSE wake channel) instead of buffering the whole body.
    const reader = response.body.getReader();
    req.on("close", () => reader.cancel().catch(() => undefined));
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      res.write(Buffer.from(value));
    }
    res.end();
  } else {
    res.end();
  }
});

server.listen(port, () => {
  console.log(`museliving listening on http://localhost:${port}`);
});
