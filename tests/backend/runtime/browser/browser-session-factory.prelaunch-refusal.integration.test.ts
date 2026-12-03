import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { it } from "vitest";
import { rebuildRuntimeIsolation } from "../../../../src/backend/app/config/runtime-isolation.js";
import { BrowserProfileAdmissionSchema, PlaywrightWorkerSessionFactory, type BrowserSessionFactoryOptions } from "../../../../src/backend/runtime/browser/browser-session-factory.js";
import { BrowserRootUnavailableError, ProfileCustodyUnavailableError, profileReservations, workerProfileDirectory, type BrowserRoots } from "../../../../src/backend/storage/browser-roots.js";
import { retainAuthoritySourceClosure } from "../../../../src/backend/storage/source-closure.js";
import type { AuthorityDatabase } from "../../../../src/backend/storage/sqlite/authority-database.js";
import { FingerprintSchema, WorkerIdSchema, WorkflowIdSchema } from "../../../../src/rules/identity/ids.js";
import { manualClock } from "../../../../src/rules/time/clock.js";
import { mockBrowserRootPort } from "../../../support/helpers/browser/browser-roots.js";
import { createBrowserSessionFactoryFixtures } from "../../../support/helpers/browser/session-factory-fixtures.js";
import { exclusiveLeaseFixture } from "../../../support/helpers/exclusive-session-leases.js";
import { protectedSecretSource } from "../../../support/helpers/protected-secret-source.js";

const clock = manualClock(new Date("2026-11-02T12:00:00.000Z"));
const scheduler = { schedule: () => ({ cancel() {} }) };
const browser = createBrowserSessionFactoryFixtures(clock, randomUUID(), scheduler);
const runs: Pick<AuthorityDatabase["authority"]["runs"], "listActiveOwners"> = { listActiveOwners: () => [] };
const input = {
  workerId: WorkerIdSchema.parse("onbase-worker-1"), workflowId: WorkflowIdSchema.parse("onbase"), system: "onbase", instance: "prod",
  configFingerprint: FingerprintSchema.parse("a".repeat(64)), acceptDownloads: false, exclusive: true, signal: new AbortController().signal,
  duoCeremony: { withCeremony: async () => { throw new Error("fixture does not authenticate"); } }, acquisitionRemainingMs: () => 0,
} as const;

function withFactory(body: (fixture: {
  factory: PlaywrightWorkerSessionFactory; profileDirectory: string;
  leases: ReturnType<typeof exclusiveLeaseFixture>["repository"]; launcher: ReturnType<typeof browser.fakeLauncher>;
}) => Promise<void>, beginLaunch: (roots: BrowserRoots) => BrowserRoots["beginLaunch"]) {
  return browser.withTempRuntime(async ({ config, root }) => {
    const { database, repository: leases } = exclusiveLeaseFixture(), launcher = browser.fakeLauncher();
    const { browserRoots, browserOwner } = mockBrowserRootPort();
    const profileRoot = join(root, "profiles");
    const profileDirectory = workerProfileDirectory({ profileRoot, slotOrdinal: 1, system: "onbase" });
    const options: BrowserSessionFactoryOptions = {
      browserRoots: { ...browserRoots, beginLaunch: beginLaunch(browserRoots) },
      browserOwner: { ...browserOwner, database: { authority: { exclusiveSessionLeases: leases, runs } } as AuthorityDatabase },
      config: { ...config, paths: { ...config.paths, browserProfileRoot: profileRoot } },
      clock, scheduler, isolation: rebuildRuntimeIsolation,
      protectedSecrets: protectedSecretSource({ ucpathUserId: "fixture-user", ucpathPassword: "fixture-value" }),
      newSessionId: randomUUID, assertCurrent() {}, slotOrdinal: () => 1,
      admitProfile: async identity => BrowserProfileAdmissionSchema.parse({ ...identity, profileRevision: 1, resetRequired: false }),
      bindings: { onbase: { system: "onbase", exclusive: true, createDriver: () => ({ system: "onbase" }), login: async () => "logged-in", verifyAuthenticated: browser.verifierFor().verify } },
      launcher: launcher.launcher,
    };
    try { await body({ factory: new PlaywrightWorkerSessionFactory(options), profileDirectory, leases, launcher }); }
    finally { profileReservations.delete(profileDirectory); database.close(); }
  });
}

it("releases the OnBase lease and profile reservation after a confirmed prelaunch refusal", async () => {
  const refusal = new BrowserRootUnavailableError();
  let refused = false;
  await withFactory(async ({ factory, profileDirectory, leases, launcher }) => {
    await assert.rejects(factory.open(input), error => error === refusal);
    assert.equal(launcher.launches().length, 0);
    assert.deepEqual({ reserved: profileReservations.has(profileDirectory), heldLeases: leases.held().length }, { reserved: false, heldLeases: 0 });

    const replacement = await factory.open(input);
    assert.equal(launcher.launches().length, 1);
    const proof = await replacement.close({ reason: "worker-stop" });
    assert.equal(proof.exclusiveLeaseReleased, true);
  }, roots => request => {
    if (!refused) { refused = true; throw refusal; }
    return roots.beginLaunch(request);
  });
});

it("retains the OnBase lease and profile reservation when launch publication is uncertain", async () => {
  let failure: BrowserRootUnavailableError | undefined;
  await withFactory(async ({ factory, profileDirectory, leases, launcher }) => {
    await assert.rejects(factory.open(input), error => error === failure);
    const held = leases.held();
    assert.equal(held.length, 1);
    assert.equal(profileReservations.has(profileDirectory), true);
    await assert.rejects(factory.open(input), ProfileCustodyUnavailableError);
    assert.deepEqual(leases.held(), held);
    assert.equal(launcher.launches().length, 0);
  }, roots => request => {
    const published = roots.beginLaunch(request);
    failure = new BrowserRootUnavailableError({ cause: retainAuthoritySourceClosure([new Error("fixture launch publication unproved")], { directory: published }) });
    throw failure;
  });
});
