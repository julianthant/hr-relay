import { rmSync } from "node:fs";
import { afterEach, expect, it } from "vitest";
import { composeDashboardApplication } from "../../../src/backend/app/composition/dashboard/compose.js";
import { rebuildRuntimeIsolation } from "../../../src/backend/app/config/runtime-isolation.js";
import { healthyRuntimePreflightRunners } from "../../support/fixtures/preflight-seams.js";
import { syntheticOnboardingDuo } from "../../support/helpers/admission-fixture.js";
import { publicProfileShellFixture } from "../../support/helpers/backend/public-profile-shell.js";

const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

it("opens an installed workspace on an unmarked installation even with a demo flag", async () => {
  const { root, lifetime, machine } = await publicProfileShellFixture();
  cleanups.push(() => rmSync(root, { recursive: true, force: true }), () => lifetime.close(), () => machine.release());
  const app = await composeDashboardApplication({ admission: machine, lifetimeLock: lifetime, isolation: rebuildRuntimeIsolation,
    repoRoot: root, backendPortOverride: 0, frontendPortOverride: 0, env: { RELAY_DOCS_DEMO: "1" }, onboardingDuo: syntheticOnboardingDuo(),
    preflightRunnerFactory: healthyRuntimePreflightRunners });
  cleanups.push(() => app.stop());
  const origin = `http://127.0.0.1:${app.port}`;
  const response = await fetch(`${origin}/api/v1/profile/state`, { redirect: "error" });
  expect(response.status).toBe(200);
  expect(response.headers.get("x-relay-session")?.trim()).toBeTruthy();
  expect(await response.json()).toMatchObject({ state: "active", duoState: "not-set-up" });
  const retired = await fetch(`${origin}/api/v1/profile/sign-up`, { method: "POST", headers: { origin }, redirect: "error" });
  expect(retired.status).toBe(401);
  expect(await retired.json()).toEqual({ state: "refused", code: "PROFILE_SESSION_STALE" });
  expect(retired.headers.get("x-relay-session")).toBeNull();
});
