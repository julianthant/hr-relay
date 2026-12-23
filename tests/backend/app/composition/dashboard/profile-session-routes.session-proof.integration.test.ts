import { composeDashboardApplication } from "../../../../support/helpers/backend/public-profile-shell.js";
import { createServer, request } from "node:http";
import assert from "node:assert/strict";
import fs, { rmSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { it, vi } from "vitest";
import { rebuildRuntimeIsolation } from "../../../../../src/backend/app/config/runtime-isolation.js";
import { profileProcessQuery } from "../../../../../src/backend/storage/maintenance/process-closure.js";
import { createDashboardClient } from "../../../../../src/dashboard/client/index.js";
import { PublicProfileStateSchema } from "../../../../../src/models/profiles/public-profile.js";
import { healthyRuntimePreflightRunners } from "../../../../support/fixtures/preflight-seams.js";
import { syntheticOnboardingDuo } from "../../../../support/helpers/admission-fixture.js";
import { publicProfileShellFixture, readyPublicSignUp } from "../../../../support/helpers/backend/public-profile-shell.js";

import { observeSettlement } from "./profile-session-logout-observer.js";
import { RunRecordSchema } from "../../../../../src/models/run/record.js";
import { QUEUED_RUN } from "../../../../support/fixtures/phase1f-run-fixtures.js";

vi.mock("../../../../../src/backend/storage/sqlite/authority-database/pending-logout.js", { spy: true });

it("completes authenticated onboarding without sending a host cookie", async () => {
  const fixture = await publicProfileShellFixture();
  let runtime: Awaited<ReturnType<typeof composeDashboardApplication>> | undefined;
  try {
    runtime = await composeDashboardApplication({ admission: fixture.machine, lifetimeLock: fixture.lifetime,
      isolation: rebuildRuntimeIsolation, repoRoot: fixture.root, backendPortOverride: 0, frontendPortOverride: 0,
      onboardingDuo: syntheticOnboardingDuo(), env: {}, preflightRunnerFactory: healthyRuntimePreflightRunners });
    const origin = `http://127.0.0.1:${runtime.port}`;
    const onboarding = await readyPublicSignUp(origin);
    const response = await onboarding.finish();
    assert.equal(response.status, 200);
    assert.equal(PublicProfileStateSchema.parse(await response.json()).state, "active");
    assert.equal(response.headers.has("set-cookie"), false);
    const registry = fixture.machine.readProfileRegistry(), epoch = registry.sessionGeneration;
    assert.ok(registry.activeProfileId);
    assert.equal(response.headers.has("x-relay-resume"), false);
    const fresh = createDashboardClient({ baseUrl: origin });
    const unsigned = await fresh.readProfileSession();
    assert.ok(unsigned.state === "active" && unsigned.epoch === epoch);
    await fresh.bootstrap();
    const refusedHeaders: Record<string, string>[] = [{ "x-relay-session": "active.foreign" }, { "sec-fetch-site": "cross-site" }, { "sec-fetch-site": "same-site" }];
    for (const headers of refusedHeaders) {
      assert.equal((await fetch(`${origin}/api/v1/bootstrap`, { headers })).status, 401, JSON.stringify(headers));
    }
    assert.equal((await fresh.readProfileSession()).state, "active");
    assert.equal(fixture.machine.readProfileRegistry().sessionGeneration, epoch);
    await fresh.bootstrap();
    {
      const session = response.headers.get("x-relay-session");
      assert.ok(session);
      const registryPath = join(fixture.machine.stateRoot, "machine", "profiles.json");
      const lstat = fs.lstatSync;
      const witness = vi.spyOn(fs, "lstatSync").mockImplementation((...args) => {
        assert.notEqual(args[0], registryPath, "a warmed mounted route must observe the registry asynchronously");
        return Reflect.apply(lstat, fs, args);
      });
      syncBuiltinESMExports();
      try {
        const missing = await fetch(origin + "/api/v1/missing", { headers: { "x-relay-session": session } });
        assert.equal(missing.status, 404);
        const state = await fetch(origin + "/api/v1/profile/state", { headers: { "x-relay-session": session } });
        assert.equal(state.status, 200);
        assert.equal(PublicProfileStateSchema.parse(await state.json()).state, "active");
      }
      finally { witness.mockRestore(); syncBuiltinESMExports(); }
    }
  } finally {
    await runtime?.stop();
    fixture.machine.release();
    rmSync(fixture.root, { recursive: true, force: true });
  }
});

it("delivers protected resources only at the dashboard origin and discards a superseded read", async () => {
  const origin = "http://127.0.0.1:31001";
  const image = Promise.withResolvers<Response>(), started = Promise.withResolvers<void>();
  let requests = 0;
  const client = createDashboardClient({ baseUrl: origin, fetchImpl: async (url, init) => {
    requests++;
    assert.equal(new URL(url).origin, origin);
    assert.equal(init?.redirect, "error");
    assert.equal(init?.credentials, "omit");
    if (url.endsWith("/delete-account")) return Response.json({ state: "signed-out", signUpRequired: false });
    if (url.endsWith("/state")) return Response.json({
      state: "active", profileId: "00000000-0000-4000-8000-000000000001", epoch: 1, duoState: "ready",
    }, { headers: { "x-relay-session": "fixture-session" } });
    const headers = new Headers(init?.headers);
    assert.ok(headers.get("x-relay-session") === "fixture-session");
    assert.equal(headers.has("x-relay-resume"), false);
    assert.equal(headers.has("cookie"), false);
    if (url.endsWith("/pending")) { started.resolve(); return image.promise; }
    return new Response("fixture image", { headers: { "content-type": "image/png" } });
  } });
  const active = await client.readProfileSession();
  assert.ok(active.state === "active");
  const signal = new AbortController().signal;
  await assert.rejects(client.fetchAuthenticatedResource("http://127.0.0.1:31002/artifacts/v1/image", signal));
  assert.equal(requests, 1);
  const resource = await client.fetchAuthenticatedResource(origin + "/artifacts/v1/image", signal);
  try { assert.equal(await (await fetch(resource.url)).text(), "fixture image"); }
  finally { resource.release(); }
  await assert.rejects(fetch(resource.url));
  const pending = client.fetchAuthenticatedResource(origin + "/artifacts/v1/pending", signal);
  await started.promise;
  await client.deleteProfileAccount({ confirmed: true, expectedProfileId: active.profileId, expectedEpoch: active.epoch });
  image.resolve(new Response("superseded image"));
  await assert.rejects(pending);
});

it("admits the owned frontend but refuses its use of the backend origin's active credential", async () => {
  const fixture = await publicProfileShellFixture();
  let runtime: Awaited<ReturnType<typeof composeDashboardApplication>> | undefined;
  const path = "/api/v1/profile/state";
  const frontend = createServer((incoming, outgoing) => {
    if (!runtime || incoming.url !== path || incoming.method !== "GET") { outgoing.writeHead(404).end(); return; }
    const upstream = request({ hostname: "127.0.0.1", port: runtime.port, path, headers: incoming.headers }, response => {
      outgoing.writeHead(response.statusCode ?? 502, response.headers);
      response.pipe(outgoing);
    });
    upstream.on("error", error => outgoing.destroy(error));
    upstream.end();
  });
  try {
    await new Promise<void>((resolve, reject) => { frontend.once("error", reject); frontend.listen(0, "127.0.0.1", resolve); });
    const address = frontend.address();
    assert.ok(address && typeof address === "object");
    let probed = false;
    runtime = await composeDashboardApplication({ admission: fixture.machine, lifetimeLock: fixture.lifetime,
      isolation: rebuildRuntimeIsolation, repoRoot: fixture.root, backendPortOverride: 0,
      onboardingDuo: syntheticOnboardingDuo(), env: {}, preflightRunnerFactory: healthyRuntimePreflightRunners,
      frontendPortOverride: address.port,
      frontendProbe: async ({ port }) => { assert.equal(port, address.port); probed = true; return { state: "owned" }; },
    });
    const origin = `http://127.0.0.1:${runtime.port}`, otherOrigin = `http://127.0.0.1:${address.port}`;
    const enrollment = await (await readyPublicSignUp(origin)).finish();
    const credential = enrollment.headers.get("x-relay-session");
    assert.ok(credential);
    const stateAt = async (target: string) => {
      const response = await fetch(target + path, { headers: { origin: target, "x-relay-session": credential } });
      assert.equal(response.status, 200);
      return PublicProfileStateSchema.parse(await response.json());
    };
    assert.equal((await stateAt(origin)).state, "active");
    assert.deepEqual(await stateAt(otherOrigin), { state: "signed-out", signUpRequired: false });
    assert.ok(probed);
  } finally {
    await frontend[Symbol.asyncDispose]();
    await runtime?.stop();
    fixture.machine.release();
    rmSync(fixture.root, { recursive: true, force: true });
  }
});

it("keeps confirmed erasure pending across state reads and refuses a second dispatch during settlement", async () => {
  const fixture = await publicProfileShellFixture();
  let runtime: Awaited<ReturnType<typeof composeDashboardApplication>> | undefined;
  const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  const settlement = await observeSettlement(async (settle, ...args) => {
    entered.resolve();
    await release.promise;
    const stopped = await settle(...args);
    return { ...stopped, facts: { ...stopped.facts, runs: [RunRecordSchema.parse(QUEUED_RUN)] } };
  });
  try {
    runtime = await composeDashboardApplication({ admission: fixture.machine, lifetimeLock: fixture.lifetime,
      isolation: rebuildRuntimeIsolation, repoRoot: fixture.root, backendPortOverride: 0, frontendPortOverride: 0,
      onboardingDuo: syntheticOnboardingDuo(), env: {}, preflightRunnerFactory: healthyRuntimePreflightRunners });
    const origin = `http://127.0.0.1:${runtime.port}`;
    const enrolled = await (await readyPublicSignUp(origin)).finish();
    const credential = enrolled.headers.get("x-relay-session");
    assert.ok(credential);
    const active = PublicProfileStateSchema.parse(await enrolled.json());
    assert.ok(active.state === "active");
    const headers = { origin, "content-type": "application/json", "x-relay-session": credential };
    const erase = () => fetch(origin + "/api/v1/profile/delete-account", { method: "POST", headers,
      body: JSON.stringify({ confirmed: true, expectedProfileId: active.profileId, expectedEpoch: active.epoch }) });
    using _host = vi.spyOn(profileProcessQuery, "supported").mockReturnValue(true);
    const first = erase();
    await Promise.race([entered.promise, first.then(() => { throw new Error("erasure returned before settlement"); })]);
    const pending = PublicProfileStateSchema.parse(await (await fetch(origin + "/api/v1/profile/state", { headers })).json());
    assert.ok(pending.state === "cancelling");
    const repeated = await erase();
    assert.equal(repeated.status, 409);
    assert.deepEqual(await repeated.json(), { state: "refused", code: "PROFILE_TRANSITION_BLOCKED" });
    release.resolve();
    const settled = PublicProfileStateSchema.parse(await (await first).json());
    assert.ok(settled.state === "cancelling");
    assert.equal(settled.operationId, pending.operationId);
    assert.deepEqual(settled.busyCounts, { runs: 1, writes: 0, duo: 0, artifacts: 0, children: 0, commands: 0 });
    const replay = await erase();
    assert.equal(replay.status, 409);
    assert.deepEqual(await replay.json(), { state: "refused", code: "PROFILE_SESSION_STALE" });
    assert.equal(settlement.mock.calls.length, 1);
  } finally {
    release.resolve();
    await runtime?.stop();
    settlement.mockRestore();
    fixture.machine.release();
    rmSync(fixture.root, { recursive: true, force: true });
  }
});
