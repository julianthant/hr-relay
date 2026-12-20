import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { rmSync } from "node:fs";
import { it } from "vitest";
import { composeDashboardApplication } from "../../../../../src/backend/app/composition/dashboard/compose.js";
import { rebuildRuntimeIsolation } from "../../../../../src/backend/app/config/runtime-isolation.js";
import { WireErrorSchema } from "../../../../../src/models/dashboard/primitives.js";
import { ProfileDuoKeyChangeResponseSchema, ProfileDuoKeysReadSchema } from "../../../../../src/models/profiles/public-profile.js";
import { healthyRuntimePreflightRunners } from "../../../../support/fixtures/preflight-seams.js";
import { syntheticOnboardingDuo } from "../../../../support/helpers/admission-fixture.js";
import { publicProfileShellFixture, readyPublicSignUp } from "../../../../support/helpers/backend/public-profile-shell.js";

type PublicPost = Awaited<ReturnType<typeof readyPublicSignUp>>["post"];

async function withDashboard(check: (dashboard: { base: string; credential: string; post: PublicPost }) => Promise<void>) {
  const fixture = await publicProfileShellFixture();
  let runtime: Awaited<ReturnType<typeof composeDashboardApplication>> | undefined;
  try {
    runtime = await composeDashboardApplication({ lifetimeLock: fixture.lifetime, admission: fixture.machine, isolation: rebuildRuntimeIsolation,
      repoRoot: fixture.root, backendPortOverride: 0, onboardingDuo: syntheticOnboardingDuo(), env: {}, preflightRunnerFactory: healthyRuntimePreflightRunners });
    const base = `http://127.0.0.1:${runtime.port}`;
    const { post, finish } = await readyPublicSignUp(base);
    const enrolled = await finish();
    assert.equal(enrolled.status, 200);
    const credential = enrolled.headers.get("x-relay-session");
    assert.ok(credential);
    await check({ base, credential, post });
  } finally {
    await runtime?.stop();
    fixture.machine.release();
    rmSync(fixture.root, { recursive: true, force: true });
  }
}

it("admits Account and Duo mutations before parsing their request bodies", async () => {
  await withDashboard(async ({ base, credential }) => {
    for (const path of ["/api/v1/profile/account/password", "/api/v1/profile/duo/reenrol/begin"]) {
      const missingOrigin = await fetch(`${base}${path}`, { method: "POST",
        headers: { "content-type": "application/json", "x-relay-session": credential }, body: "{" });
      assert.equal(missingOrigin.status, 403, path);
      assert.equal(WireErrorSchema.parse(await missingOrigin.json()).code, "OPERATOR_MUTATION_ORIGIN_REFUSED", path);
      const plain = await fetch(`${base}${path}`, { method: "POST",
        headers: { origin: base, "content-type": "text/plain", "x-relay-session": credential }, body: "{" });
      assert.equal(plain.status, 415, path);
      assert.equal(WireErrorSchema.parse(await plain.json()).code, "OPERATOR_MUTATION_MEDIA_TYPE_REFUSED", path);
    }
    const foreign = await fetch(`${base}/api/v1/profile/duo/reenrol/begin`, { method: "POST",
      headers: { origin: base, "content-type": "application/json", "x-relay-session": "active.foreign" }, body: "{" });
    assert.deepEqual([foreign.status, await foreign.json()], [409, { state: "refused", code: "PROFILE_SESSION_STALE" }]);
  });
});

it("marks Duo key reads and changes no-store and refuses a write scoped to a stale tab", async () => {
  await withDashboard(async ({ base, credential, post }) => {
    const path = "/api/v1/profile/account/duo-keys";
    const response = await fetch(`${base}${path}`, { headers: { "x-relay-session": credential } });
    assert.deepEqual([response.status, response.headers.get("cache-control")], [200, "no-store"]);
    const { profileId, epoch, snapshot } = ProfileDuoKeysReadSchema.parse(await response.json());
    const [key] = snapshot.keys;
    assert.ok(key);
    const change = { kind: "rename", commandId: randomUUID(), keyId: key.id, expectedRevision: snapshot.revision, name: "Fixture key" };
    const stale = await post(path, { profileId, epoch: epoch + 1, change }, credential);
    assert.deepEqual([stale.status, await stale.json()], [409, { state: "refused", code: "PROFILE_SESSION_STALE" }]);
    const changed = await post(path, { profileId, epoch, change }, credential);
    assert.deepEqual([changed.status, changed.headers.get("cache-control")], [200, "no-store"]);
    assert.deepEqual(ProfileDuoKeyChangeResponseSchema.parse(await changed.json()), {
      profileId, epoch, commandId: change.commandId,
      result: { state: "changed", snapshot: { revision: snapshot.revision + 1, keys: [{ ...key, name: change.name }] } },
    });
  });
});
