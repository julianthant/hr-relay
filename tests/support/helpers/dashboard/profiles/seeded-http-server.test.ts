import assert from "node:assert/strict";
import { once } from "node:events";
import { it } from "vitest";
import { Hono } from "hono";
import type { DashboardApp } from "../../../../../src/backend/transports/http/routes/api.js";
import { PublicProfileStateSchema } from "../../../../../src/models/profiles/public-profile.js";
import { createStaticAssetFixture } from "../static-assets.js";
import { seededHttpServer } from "./seeded-http-server.js";

const statePath = "/api/v1/profile/state";

it("opens, continues and refuses a workspace session the way the installed dashboard does", async () => {
  const app: DashboardApp = new Hono();
  const server = seededHttpServer(app, "unused", createStaticAssetFixture());
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address !== null && typeof address === "object");
  const baseUrl = `http://127.0.0.1:${String(address.port)}`;
  try {
    const opened = await fetch(`${baseUrl}${statePath}`);
    const session = opened.headers.get("x-relay-session");
    assert.ok(session);
    assert.equal(PublicProfileStateSchema.parse(await opened.json()).state, "active");

    const continued = await fetch(`${baseUrl}${statePath}`, { headers: { "x-relay-session": session } });
    assert.equal(continued.headers.get("x-relay-session"), null);
    assert.equal(PublicProfileStateSchema.parse(await continued.json()).state, "active");

    const foreign = await fetch(`${baseUrl}${statePath}`, { headers: { "x-relay-session": "active.other" } });
    assert.deepEqual(await foreign.json(), { state: "signed-out", signUpRequired: false });
  } finally {
    server.closeAllConnections();
    server.close();
  }
});
