import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs, { renameSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { dirname, join } from "node:path";
import { afterEach, it, vi } from "vitest";
import { DuoReenrolOperationSchema, firstDuoOperationDigest, firstDuoSelectionMatches } from "../../../src/models/profiles/profile.js";
import { createCanonicalCredentials } from "../../../src/backend/storage/configuration/canonical-credential-store.js";
import { createDuoCredentialStore } from "../../../src/backend/storage/configuration/duo-credential-store.js";
import { createProfileRegistry } from "../../../src/backend/profiles/registry.js";
import { createProfileSessionWorld } from "../../support/helpers/backend/profile-session-world.js";
import { BOUND_FIXTURE_SIGN_IN, syntheticOnboardingDuo } from "../../support/helpers/admission-fixture.js";

const worlds: Awaited<ReturnType<typeof createProfileSessionWorld>>[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  syncBuiltinESMExports();
  for (const world of worlds.splice(0)) await world.close();
});
const at = "2026-09-06T12:00:00.000Z";

async function draft(mode: "exclusive" | "shared" = "exclusive", onboardingDuo = syntheticOnboardingDuo("fixture")) {
  const world = await createProfileSessionWorld(mode);
  worlds.push(world);
  const session = world.open({ onboardingDuo, idleFence: { withIdleProfile: <T>(_profileId: string, body: () => T) => body() } });
  const { token, profileId, operationId } = world.firstDuoDraft(session, {
    createdAt: at, email: ` ${BOUND_FIXTURE_SIGN_IN.email.toUpperCase()} `, password: "synthetic",
  });
  return { world, session, token, profileId, operationId };
}

it.each([undefined, "different-user", "fixture@example.com"])("refuses unproved first Duo principal %s before granting enrollment custody", async principal => {
  const provider = syntheticOnboardingDuo();
  const bound = vi.fn();
  const { world, session, token, operationId, profileId } = await draft("exclusive", {
    ...provider,
    async start(_attempt, bind) {
      await bind({ contextId: "A0000000000040008000000000000007", tabId: 1, origin: "https://fixture.duosecurity.com", rpId: "duosecurity.com",
        ...(principal === undefined ? {} : { verifiedUniversityPrincipal: principal }) });
      bound();
    },
  });
  await assert.rejects(session.startDuoReenrol(token, operationId, "key"), { code: "PROFILE_SETUP_REFUSED" });
  assert.equal(bound.mock.calls.length, 0);
  const operation = DuoReenrolOperationSchema.parse(world.machine.machine.readProfileOperations()[0]);
  assert.equal(operation.draft.attempts.length, 1);
  assert.equal(operation.draft.attempts[0]?.scope, undefined);
  assert.equal(operation.draft.attempts[0]?.ceremony, undefined);
  assert.equal(world.machine.readProfileRegistry().profiles[0]?.duoState, "not-set-up");
  const owner = world.machine.profiles.admitProfile(profileId);
  try { assert.equal(createDuoCredentialStore(owner).canEnrollFirst(), true); }
  finally { owner.release(); }
});

it.each([{ set: "changed-password" }, { clear: true }] as const)("rediscovers only cancellation in the mounted epoch after a credential edit %j", async edit => {
  const { world, session, token, operationId, profileId } = await setup();
  const { sessionGeneration: epoch } = world.machine.readProfileRegistry();
  const mounted = session.readDuoReenrol(token, operationId);
  assert.equal(mounted.step, "ready");
  assert.equal(mounted.cancelOnly, undefined);
  world.saveInSettings(profileId, { ucpathPassword: edit });
  const before = world.machine.machine.readProfileOperations();
  const recovered = session.beginDuoReenrol(token);
  assert.equal(recovered.operationId, operationId);
  assert.equal(recovered.cancelOnly, true);
  assert.equal(recovered.step, "duo");
  assert.equal(recovered.methods.key.state, "unavailable");
  assert.equal(recovered.methods.key.attemptId, undefined);
  assert.deepEqual(session.readDuoReenrol(token, operationId), recovered);
  assert.deepEqual(session.beginDuoReenrol(token), recovered);
  assert.deepEqual(world.machine.machine.readProfileOperations(), before);
  assert.equal(world.machine.readProfileRegistry().sessionGeneration, epoch);
  const refusal = { code: "clear" in edit ? "PROFILE_AUTHORITY_UNAVAILABLE" : "PROFILE_AUTHORITY_CHANGED" };
  await assert.rejects(session.startDuoReenrol(token, operationId, "key"), refusal);
  await assert.rejects(session.commitDuoReenrol(token, operationId), refusal);
  assert.deepEqual(await session.cancelDuoReenrol(token, operationId), { state: "active", token, profileId, epoch });
  assert.deepEqual(world.machine.machine.readProfileOperations(), []);
  assert.deepEqual(session.readDuoKeys(token).keys, []);
  if ("clear" in edit) world.saveInSettings(profileId, { ucpathPassword: { set: "synthetic" } });
  assert.notEqual(session.beginDuoReenrol(token).operationId, operationId);
});

it.each(["missing", "damaged"])("withholds same-epoch stale draft discovery when the Duo record is %s", async kind => {
  const { world, session, token, profileId } = await draft();
  world.saveInSettings(profileId, { ucpathPassword: { set: "changed-password" } });
  const file = join(world.machineRoot, "machine", "duo-credentials", profileId + ".json");
  const before = world.machine.machine.readProfileOperations();
  renameSync(file, file + ".original");
  if (kind === "damaged") writeFileSync(file, "{}", { mode: 0o600 });
  assert.throws(() => session.beginDuoReenrol(token), { code: "DUO_CREDENTIAL_UNAVAILABLE" });
  assert.deepEqual(world.machine.machine.readProfileOperations(), before);
});

async function setup(mode: "exclusive" | "shared" = "exclusive") {
  const { world, session, token, profileId, operationId } = await draft(mode);
  const { methods } = await session.startDuoReenrol(token, operationId, "key");
  const attemptId = methods.key.attemptId;
  assert.ok(attemptId);
  session.confirmDuoReenrol({ token, operationId, method: "key", attemptId });
  return { world, session, token, profileId, operationId };
}

it.each([false, true])("permits only cancellation after workspace resume with interrupted cancel %s", async interrupted => {
  const { world, session, token, profileId, operationId } = await setup();
  if (interrupted) {
    const file = join(world.machineRoot, "machine", "duo-credentials", profileId + ".json");
    renameSync(file, file + ".held");
    await assert.rejects(session.cancelDuoReenrol(token, operationId), { code: "DUO_CREDENTIAL_UNAVAILABLE" });
    renameSync(file + ".held", file);
    assert.ok(DuoReenrolOperationSchema.parse(world.machine.machine.readProfileOperations()[0]).abort);
  }
  const { sessionGeneration: epoch } = world.machine.readProfileRegistry();
  const active = session.openInstallationPerson({ at });
  assert.ok(active.state === "active" && active.profileId === profileId && active.epoch > epoch);
  const stale = { code: "PROFILE_SESSION_STALE" };
  await assert.rejects(session.cancelDuoReenrol(token, operationId), stale);
  assert.throws(() => session.readDuoReenrol(token, operationId), stale);
  assert.throws(() => session.readDuoReenrol(active.token, operationId), stale);
  await assert.rejects(session.commitDuoReenrol(active.token, operationId), stale);
  if (interrupted) await assert.rejects(session.cancelDuoReenrol(active.token, operationId), stale);
  else await session.cancelDuoReenrol(active.token, operationId);
  assert.deepEqual(world.machine.machine.readProfileOperations(), []);
  assert.deepEqual(session.readDuoKeys(active.token).keys, []);
  assert.notEqual(session.beginDuoReenrol(active.token).operationId, operationId);
});

it.each(["duplicate", "stale", "unknown", "substituted", "ambiguous"])("rejects %s evidence for a first enrollment attempt before publication", async kind => {
  const { world, session, token, operationId } = await setup();
  await session.closeOnboarding();
  const store = world.machine.machine;
  const operation = DuoReenrolOperationSchema.parse(store.readProfileOperations()[0]);
  const { attempts, generation } = operation.draft;
  const attempt = attempts[0];
  assert.ok(attempt?.scope);
  if (kind === "substituted") attempt.attemptId = randomUUID();
  else if (kind === "ambiguous") attempts.unshift({ ...attempt, attemptId: randomUUID() });
  else if (kind === "unknown") attempts.unshift({ ...attempt, attemptId: randomUUID(), state: "unknown" });
  else attempts.push(kind === "stale" ? { ...attempt, attemptId: randomUUID(), generation: generation + 1 } : { ...attempt });
  store.publishProfileOperation(operation);
  await assert.rejects(session.commitDuoReenrol(token, operationId), /profile-onboarding-incomplete/u);
  assert.equal(world.machine.readProfileRegistry().profiles[0]?.duoState, "not-set-up");
  assert.equal(store.readProfileOperations().length, 1);
});

it.each(["missing", "damaged"])("refuses a %s Duo record after authenticated empty setup", async kind => {
  const { world, session, token, operationId, profileId } = await draft();
  await session.cancelDuoReenrol(token, operationId);
  const file = join(world.machineRoot, "machine", "duo-credentials", `${profileId}.json`);
  renameSync(file, file + ".original");
  if (kind === "damaged") writeFileSync(file, "{}", { mode: 0o600 });
  assert.throws(() => session.beginDuoReenrol(token), { code: "DUO_CREDENTIAL_UNAVAILABLE" });
  assert.deepEqual(world.machine.machine.readProfileOperations(), []);
});

it.each(["substituted", "duplicate", "stale"])("holds %s first enrollment proof during stopped recovery", async kind => {
  const { world, session, token, operationId } = await setup();
  const rename = fs.renameSync, target = join(dirname(world.machineRoot), "control", "profile-publication.json");
  vi.spyOn(fs, "renameSync").mockImplementation((source, destination) => {
    if (destination === target && fs.readFileSync(source, "utf8").includes('"duoState":"ready"')) throw new Error("interrupted-publication");
    rename(source, destination);
  });
  syncBuiltinESMExports();
  await assert.rejects(session.commitDuoReenrol(token, operationId), { code: "PROFILE_DUO_REENROL_UNCERTAIN" });
  vi.restoreAllMocks();
  syncBuiltinESMExports();
  const store = world.machine.machine;
  const operation = DuoReenrolOperationSchema.parse(store.readProfileOperations()[0]);
  const [attempt] = operation.draft.attempts;
  assert.ok(operation.commit && attempt?.ceremony);
  if (kind === "substituted") attempt.ceremony.requestId = randomUUID();
  else operation.draft.attempts.push({ ...attempt, generation: kind === "stale" ? attempt.generation + 1 : attempt.generation });
  store.publishProfileOperation(operation);
  assert.deepEqual(world.open().reconcileDuoReenrolCommits().map(row => row.error.code), ["PROFILE_DUO_REENROL_UNCERTAIN"]);
  assert.equal(world.machine.readProfileRegistry().profiles[0]?.duoState, "not-set-up");
  assert.deepEqual(store.readProfileOperations(), [operation]);
});

it("rediscovers only cancellation after resume without a retained operation ID", async () => {
  const { world, session, token, profileId } = await setup();
  const { sessionGeneration: epoch } = world.machine.readProfileRegistry();
  const active = session.openInstallationPerson({ at });
  assert.ok(active.state === "active" && active.profileId === profileId && active.epoch > epoch);
  const stale = { code: "PROFILE_SESSION_STALE" };
  assert.throws(() => session.beginDuoReenrol(token), stale);
  const recovered = session.beginDuoReenrol(active.token);
  assert.equal(recovered.cancelOnly, true);
  assert.equal(recovered.step, "duo");
  assert.equal(recovered.methods.key.state, "unavailable");
  assert.equal(recovered.methods.key.attemptId, undefined);
  const { operationId } = recovered;
  await assert.rejects(session.startDuoReenrol(active.token, operationId, "key"), stale);
  await assert.rejects(session.commitDuoReenrol(active.token, operationId), stale);
  await session.cancelDuoReenrol(active.token, operationId);
  assert.deepEqual(session.readDuoKeys(active.token).keys, []);
  assert.notEqual(session.beginDuoReenrol(active.token).operationId, operationId);
});

it.each(["missing", "damaged"])("withholds cancellation discovery for a %s Duo record", async kind => {
  const { world, session, profileId } = await draft();
  const active = session.openInstallationPerson({ at });
  assert.ok(active.state === "active");
  const file = join(world.machineRoot, "machine", "duo-credentials", profileId + ".json");
  const before = world.machine.machine.readProfileOperations();
  renameSync(file, file + ".original");
  if (kind === "damaged") writeFileSync(file, "{}", { mode: 0o600 });
  assert.throws(() => session.beginDuoReenrol(active.token), { code: "DUO_CREDENTIAL_UNAVAILABLE" });
  assert.deepEqual(world.machine.machine.readProfileOperations(), before);
});

it("serializes concurrent cancellation of a rediscovered empty first draft", async () => {
  const { world, session } = await draft();
  const active = session.openInstallationPerson({ at });
  assert.ok(active.state === "active");
  const before = world.machine.machine.readProfileOperations();
  const recovered = session.beginDuoReenrol(active.token);
  assert.equal(recovered.cancelOnly, true);
  assert.deepEqual(session.beginDuoReenrol(active.token), recovered);
  assert.deepEqual(world.machine.machine.readProfileOperations(), before);
  assert.equal(world.machine.readProfileRegistry().sessionGeneration, active.epoch);
  const cancel = () => session.cancelDuoReenrol(active.token, recovered.operationId);
  await Promise.all([cancel(), assert.rejects(cancel(), { code: "PROFILE_DUO_REENROL_BUSY" })]);
  assert.deepEqual(world.machine.machine.readProfileOperations(), []);
  assert.equal(session.beginDuoReenrol(active.token).cancelOnly, undefined);
});

it.each(["exact", "ordinary retirement", "later epoch", "changed revision", "changed attempt", "shared custody"])(
  "settles held first Duo publication only with exact stopped retirement: %s", async kind => {
    const { world, session, token, operationId } = await setup(kind === "shared custody" ? "shared" : "exclusive");
    const rename = fs.renameSync, target = join(dirname(world.machineRoot), "control", "profile-publication.json");
    vi.spyOn(fs, "renameSync").mockImplementation((source, destination) => {
      if (destination === target && fs.readFileSync(source, "utf8").includes('"duoState":"ready"')) throw new Error("interrupted-publication");
      rename(source, destination);
    });
    syncBuiltinESMExports();
    await assert.rejects(session.commitDuoReenrol(token, operationId), { code: "PROFILE_DUO_REENROL_UNCERTAIN" });
    await session.closeOnboarding();
    await session.close();
    const registry = createProfileRegistry(world.machine), store = world.machine.machine;
    const operation = DuoReenrolOperationSchema.parse(store.readProfileOperations()[0]);
    assert.ok(operation.commit && operation.first);
    const admitted = world.machine.profiles.admitProfile(operation.profileId);
    try {
      assert.deepEqual(createCanonicalCredentials(admitted).inspectDuoReenrolCommit(operation.commit), { head: "applied", record: "applied" });
    } finally { admitted.release(); }
    const restarted = world.open();
    if (kind === "shared custody") {
      assert.throws(() => restarted.reconcileDuoReenrolCommits(), /exclusive/u);
      assert.throws(() => registry.advanceSession(null, "profile-startup-held"), /exclusive/u);
      assert.deepEqual(store.readProfileOperations(), [operation]);
      return;
    }
    assert.deepEqual(restarted.reconcileDuoReenrolCommits().map(row => row.error.code), ["PROFILE_DUO_REENROL_UNCERTAIN"]);
    await restarted.close();
    assert.deepEqual(store.readProfileOperations(), [operation]);
    assert.equal(registry.read().profiles[0]?.duoState, "not-set-up");
    if (kind === "changed revision") world.saveInSettings(operation.profileId, { ucpathPassword: { set: "changed-password" } });
    registry.advanceSession(null, kind === "ordinary retirement" ? undefined : "profile-startup-held");
    vi.restoreAllMocks();
    syncBuiltinESMExports();
    const retired = registry.read();
    assert.equal(retired.activeProfileId, null);
    assert.equal(retired.sessionGeneration, operation.first.epoch + 1);
    assert.equal(retired.retiredFirstDuo, kind === "ordinary retirement" ? undefined : firstDuoOperationDigest(operation));
    assert.equal(firstDuoSelectionMatches(retired, operation, false), false);
    const unselected = world.machine.profiles.admitProfile(operation.profileId);
    try { assert.throws(() => unselected.checks.assertCredentialRead(), /profile-session-not-current/u); }
    finally { unselected.release(); }
    if (kind === "later epoch") registry.advanceSession(null);
    if (kind === "changed attempt") {
      const changed = DuoReenrolOperationSchema.parse(store.readProfileOperations()[0]);
      const [attempt] = changed.draft.attempts;
      assert.ok(attempt);
      attempt.attemptId = randomUUID();
      store.publishProfileOperation(changed);
    }
    const before = store.readProfileOperations();
    const settled = world.open().reconcileDuoReenrolCommits();
    if (kind === "exact") {
      assert.deepEqual(settled, []);
      assert.equal(registry.read().profiles[0]?.duoState, "ready");
      assert.deepEqual(store.readProfileOperations(), []);
    } else {
      assert.deepEqual(settled.map(row => row.error.code), ["PROFILE_DUO_REENROL_UNCERTAIN"]);
      assert.equal(registry.read().profiles[0]?.duoState, "not-set-up");
      assert.deepEqual(store.readProfileOperations(), before);
    }
  });
