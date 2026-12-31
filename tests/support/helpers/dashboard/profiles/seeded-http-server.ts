import { FIXTURE_ACTIVE_PROFILE_STATE, FIXTURE_DUO_KEYS } from "./fixture-profile-setup.js";
import { randomUUID } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { PublicProfileStateSchema } from "../../../../../src/models/profiles/public-profile.js";
import { type DashboardApp } from "../../../../../src/backend/transports/http/routes/api.js";
import { createStaticAssetFixture } from "../static-assets.js";

async function readBody(req: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks);
}

async function bridge(app: DashboardApp, req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
  const body = req.method === "GET" || req.method === "HEAD" ? undefined : await readBody(req);
  const response = await app.fetch(new Request(`http://127.0.0.1${url.pathname}${url.search}`, {
    method: req.method ?? "GET",
    headers: Object.fromEntries(
      Object.entries(req.headers).filter((entry): entry is [string, string] => typeof entry[1] === "string"),
    ),
    ...(body === undefined ? {} : { body: new Uint8Array(body) }),
  }));
  res.writeHead(response.status, Object.fromEntries(response.headers.entries()));
  if (response.body === null) {
    res.end(Buffer.from(await response.arrayBuffer()));
    return;
  }
  const reader = response.body.getReader();
  const pump = async (): Promise<void> => {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      res.write(Buffer.from(chunk.value));
    }
  };
  res.on("close", () => void reader.cancel().catch(() => undefined));
  await pump();
  res.end();
}

function serveProfileState(session: string, req: IncomingMessage, res: ServerResponse): void {
  const carried = req.headers["x-relay-session"];
  res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store",
    ...(carried === undefined ? { "x-relay-session": session } : {}) });
  res.end(JSON.stringify(carried === undefined || carried === session ? FIXTURE_ACTIVE_PROFILE_STATE
    : PublicProfileStateSchema.parse({ state: "signed-out", signUpRequired: false })));
}

export function seededHttpServer(app: DashboardApp, distDir: string, serveStatic: ReturnType<typeof createStaticAssetFixture>) {
  const session = `active.${randomUUID()}`;
  return createServer((req, res) => {
    void (async (): Promise<void> => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      if (url.pathname === "/api/v1/profile/state") {
        serveProfileState(session, req, res);
        return;
      }
      if (req.method === "GET" && url.pathname === "/api/v1/profile/account/duo-keys") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(FIXTURE_DUO_KEYS));
        return;
      }
      if (url.pathname.startsWith("/api/") || url.pathname.startsWith("/events/")) {
        await bridge(app, req, res, url);
        return;
      }
      await serveStatic(distDir, url.pathname, res);
    })().catch((error: unknown) => {
      if (res.headersSent) {
        res.end();
        return;
      }
      res.writeHead(500, { "content-type": "application/json" });
      res.end(JSON.stringify({
        state: "error",
        code: "INTERNAL_FAILURE",
        message: error instanceof Error ? error.message : String(error),
        retryable: false,
      }));
    });
  });
}
