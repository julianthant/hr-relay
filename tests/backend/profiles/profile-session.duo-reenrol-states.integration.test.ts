import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, it, vi } from "vitest";
import { rebuildRuntimeIsolation } from "../../../src/backend/app/config/runtime-isolation.js";
import { ProfileSessionRefusedError } from "../../../src/backend/profiles/profile-errors.js";
import * as profileRegistry from "../../../src/backend/profiles/registry.js";
import { NativeBrowserClosureUnprovedError } from "../../../src/backend/runtime/browser/native-browser.js";
import { acquireEntrypointAdmission } from "../../../src/backend/storage/admission/bootstrap-admission.js";
import { RuntimeLifetimeLock } from "../../../src/backend/storage/admission/lifetime-lock.js";
import { createDuoCredentialStore, DuoCredentialError } from "../../../src/backend/storage/configuration/duo-credential-store.js";
import { AuthoritySourceClosureUnprovedError, createBrowserSourceRecovery } from "../../../src/backend/storage/source-closure.js";
import { operatorFailureSentence, type ErrorCatalogCode } from "../../../src/models/failures/error-catalog.js";
import type { ProfileRegistryDocument } from "../../../src/models/profiles/profile.js";
import { IsoInstantSchema } from "../../../src/rules/identity/ids.js";
import { createSyntheticProfileSession, finishProfileOnboarding, syntheticOnboardingDuo, withFixtureUcpath } from "../../support/helpers/admission-fixture.js";
import { createProfileSessionWorld } from "../../support/helpers/backend/profile-session-world.js";

type World = Awaited<ReturnType<typeof createProfileSessionWorld>>;
type Session = ReturnType<World["open"]>;

const campusDomain = ["ucsd", "edu"].join(".");
const fields = { firstName: "Fixture", lastName: "Example", email: `fixture@${campusDomain}`,
  password: "disposable-fixture-password", createdAt: "2026-10-01T12:00:00.000Z" };
const at = IsoInstantSchema.parse("2026-10-01T12:10:00.000Z");
const idleFence = { withIdleProfile<T>(_profileId: string, body: () => T): T { return body(); } };
const worlds: World[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  syncBuiltinESMExports();
  for (const world of worlds.splice(0)) await world.close();
});

async function createWorld() {
  const world = await createProfileSessionWorld();
  worlds.push(world);
  return world;
}

function projectRegistry(world: World, project: (registry: ProfileRegistryDocument) => ProfileRegistryDocument) {
  const createRegistry = profileRegistry.createProfileRegistry;
  let read = project;
  const override = vi.spyOn(profileRegistry, "createProfileRegistry").mockImplementation(admission => {
    const registry = createRegistry(admission);
    return admission === world.machine ? { ...registry, read: () => read(registry.read()) } : registry;
  });
  return () => { read = registry => registry; override.mockRestore(); };
}

function publicationPath(world: World) {
  return join(dirname(world.machineRoot), "control", "profile-publication.json");
}

function refusal(code: ErrorCatalogCode) {
  return { name: "ProfileSessionRefusedError", code, message: operatorFailureSentence(code) };
}

async function assertDraftRefused(session: Session, token: string, operationId: string, code: ErrorCatalogCode) {
  assert.throws(() => session.readDuoReenrol(token, operationId), refusal(code));
  await assert.rejects(session.cancelDuoReenrol(token, operationId), refusal(code));
  await assert.rejects(session.commitDuoReenrol(token, operationId), refusal(code));
}

async function openProvedDraft(session: Session, token: string) {
  const { operationId } = session.beginDuoReenrol(token);
  const started = await session.startDuoReenrol(token, operationId, "key");
  const attemptId = started.methods.key.attemptId;
  assert.ok(attemptId);
  assert.equal(session.confirmDuoReenrol({ token, operationId, method: "key", attemptId }).step, "ready");
  return operationId;
}

describe("Duo re-enrolment session authority", () => {
  it("refuses the old token without a session and lets the registered profile close its retained draft", async () => {
    const world = await createWorld();
    const original = world.open();
    const active = await world.signUp(original, fields);
    const savedKeys = original.readDuoKeys(active.token);
    const draft = original.beginDuoReenrol(active.token);
    await original.close();

    let unreadable = false;
    const restoreRegistry = projectRegistry(world, registry => {
      if (unreadable) throw new Error("fixture registry lookup is unavailable");
      return registry;
    });
    const session = world.open();
    assert.throws(() => session.beginDuoReenrol(active.token), refusal("PROFILE_SESSION_STALE"));
    await assertDraftRefused(session, active.token, draft.operationId, "PROFILE_SESSION_STALE");
    unreadable = true;
    await assertDraftRefused(session, active.token, draft.operationId, "PROFILE_SESSION_STALE");
    restoreRegistry();
    assert.equal(await session.closeDuoReenrol(active.profileId), undefined);

    const resumed = session.openInstallationPerson({ at });
    assert.ok(resumed.state === "active");
    assert.deepEqual(session.readDuoKeys(resumed.token), savedKeys);
    await assertDraftRefused(session, resumed.token, draft.operationId, "PROFILE_SESSION_STALE");
  });

  it("keeps an onboarding token, profile and operation separate from re-enrolment authority", async () => {
    const world = await createWorld();
    const session = world.open();
    const draft = session.signUp(withFixtureUcpath(fields));
    assert.ok(draft.state === "onboarding");
    const { token, ...onboarding } = draft;

    assert.throws(() => session.beginDuoReenrol(token), refusal("PROFILE_SESSION_STALE"));
    await assertDraftRefused(session, token, draft.operationId, "PROFILE_SESSION_STALE");
    await assert.rejects(session.closeDuoReenrol(draft.profileId), refusal("PROFILE_SESSION_STALE"));
    assert.deepEqual(session.readOnboarding(token, draft.operationId), onboarding);
  });

  it("reopens the same draft for the active profile and refuses missing or foreign operations", async () => {
    const world = await createWorld();
    const session = world.open({ idleFence });
    const previous = await world.signUp(session, fields);
    const foreign = session.beginDuoReenrol(previous.token);
    profileRegistry.createProfileRegistry(world.machine).advanceSession(null);
    const active = await world.signUp(session, { ...fields, email: `peer@${campusDomain}` });

    const own = session.beginDuoReenrol(active.token);
    assert.deepEqual(session.beginDuoReenrol(active.token), own);
    await assertDraftRefused(session, active.token, randomUUID(), "PROFILE_SESSION_STALE");
    await assertDraftRefused(session, active.token, foreign.operationId, "PROFILE_SESSION_STALE");
    assert.deepEqual(session.readDuoReenrol(active.token, own.operationId), own);
    assert.equal(await session.closeDuoReenrol(active.profileId), undefined);
    await assertDraftRefused(session, active.token, own.operationId, "PROFILE_SESSION_STALE");
  });

  it("refuses to pick a draft when the profile has two open operations", async () => {
    const world = await createWorld();
    const session = world.open();
    const active = await world.signUp(session, fields);
    const first = session.beginDuoReenrol(active.token);
    const secondId = randomUUID();
    world.machine.machine.publishProfileOperation({ schemaVersion: 1, kind: "duo-reenrol", operationId: secondId,
      profileId: active.profileId, createdAt: at, draft: { accountId: randomUUID(), generation: 1, attempts: [] } });

    assert.throws(() => session.beginDuoReenrol(active.token), refusal("PROFILE_AUTHORITY_UNAVAILABLE"));
    await assert.rejects(session.closeDuoReenrol(active.profileId), refusal("PROFILE_AUTHORITY_UNAVAILABLE"));
    assert.deepEqual(session.readDuoReenrol(active.token, first.operationId), first);
    assert.equal(session.readDuoReenrol(active.token, secondId).operationId, secondId);
  });

  it("refuses to abort a retained operation whose profile is missing from the registry", async () => {
    const world = await createWorld();
    const original = world.open();
    const active = await world.signUp(original, fields);
    const draft = original.beginDuoReenrol(active.token);
    await original.close();
    const restoreRegistry = projectRegistry(world, registry => ({ ...registry, activeProfileId: null, profiles: [] }));
    const session = world.open();

    await assert.rejects(session.recoverOnboarding(), refusal("PROFILE_SESSION_STALE"));
    restoreRegistry();
    const resumed = session.openInstallationPerson({ at });
    assert.ok(resumed.state === "active");
    assert.deepEqual(session.readDuoReenrol(resumed.token, draft.operationId), draft);
  });

  it("requires Duo readiness even when the active token and operation still match", async () => {
    const world = await createWorld();
    let duoReady = true;
    projectRegistry(world, registry => duoReady ? registry : { ...registry,
      profiles: registry.profiles.map(row => ({ ...row, duoState: "pending" })) });
    const session = world.open();
    const active = await world.signUp(session, fields);
    const draft = session.beginDuoReenrol(active.token);
    duoReady = false;

    assert.throws(() => session.beginDuoReenrol(active.token), refusal("PROFILE_AUTHORITY_UNAVAILABLE"));
    await assertDraftRefused(session, active.token, draft.operationId, "PROFILE_AUTHORITY_UNAVAILABLE");
  });

  it("refuses the revoked token throughout a pending logout and treats closure as already done", async () => {
    const world = await createWorld();
    const session = world.open({ activity: { hasUnquiescedWork: () => true } });
    const active = await world.signUp(session, fields);
    const pending = session.settlement.beginErasure(active.token, { at });
    assert.ok(pending.state === "cancelling" && pending.operationId !== undefined);
    const { operationId } = pending;
    const logout = [{ operationId, profileId: active.profileId, phase: "cancelling" }];
    assert.deepEqual(session.settlement.logoutOperations(), logout);

    assert.throws(() => session.beginDuoReenrol(active.token), refusal("PROFILE_SESSION_STALE"));
    await assertDraftRefused(session, active.token, operationId, "PROFILE_SESSION_STALE");
    assert.equal(await session.closeDuoReenrol(active.profileId), undefined);
    assert.deepEqual(session.settlement.logoutOperations(), logout);
    assert.throws(() => session.reconcileDuoReenrolCommits(), { message: "runtime-admission: exclusive offline admission required" });
  });

  it("permits stopped reconciliation with only an onboarding session and refuses while a profile is active", async () => {
    const root = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), "profile-reenrol-stopped-")));
    const lifetime = await RuntimeLifetimeLock.acquire(0);
    try {
      const machine = acquireEntrypointAdmission(root, "exclusive", lifetime);
      try {
        fs.mkdirSync(join(root, rebuildRuntimeIsolation.processLockRoot), { recursive: true, mode: 0o700 });
        const session = createSyntheticProfileSession({ machineRoot: machine.stateRoot, admission: machine });
        try {
          assert.deepEqual(session.reconcileDuoReenrolCommits(), []);
          const draft = session.signUp(withFixtureUcpath(fields));
          assert.ok(draft.state === "onboarding");
          const { token, ...onboarding } = draft;
          assert.deepEqual(session.reconcileDuoReenrolCommits(), []);
          assert.deepEqual(session.readOnboarding(token, draft.operationId), onboarding);

          const active = await finishProfileOnboarding(session, draft);
          assert.equal(active.state, "active");
          assert.throws(() => session.reconcileDuoReenrolCommits(), refusal("PROFILE_TRANSITION_BLOCKED"));
        } finally {
          await session.close();
        }
      } finally {
        machine.release();
      }
    } finally {
      await lifetime.close();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("Duo re-enrolment transition authority", () => {
  it.each(["unproved draft", "missing idle fence"] as const)("refuses commit preparation for a %s", async condition => {
    const world = await createWorld();
    const session = world.open(condition === "unproved draft" ? { idleFence } : {});
    const active = await world.signUp(session, fields);
    const operationId = condition === "unproved draft" ? session.beginDuoReenrol(active.token).operationId
      : await openProvedDraft(session, active.token);
    const savedKeys = session.readDuoKeys(active.token);

    await assert.rejects(session.commitDuoReenrol(active.token, operationId), refusal("PROFILE_AUTHORITY_UNAVAILABLE"));
    assert.equal(session.duoReenrolCommitHeld(active.profileId), false);
    assert.equal(session.readDuoReenrol(active.token, operationId).step, condition === "unproved draft" ? "duo" : "ready");
    assert.deepEqual(session.readDuoKeys(active.token), savedKeys);
  });

  it("returns the busy counts while another caller is abandoning the same draft", async () => {
    const world = await createWorld();
    const busyCounts = { runs: 1, writes: 0, duo: 0, artifacts: 0, children: 0, commands: 0 };
    const session = world.open({ activity: { hasUnquiescedWork: () => true, busyCounts: () => busyCounts } });
    const active = await world.signUp(session, fields);
    const { operationId } = session.beginDuoReenrol(active.token);

    const closing = session.closeDuoReenrol(active.profileId);
    try {
      await assert.rejects(session.cancelDuoReenrol(active.token, operationId), { ...refusal("PROFILE_DUO_REENROL_BUSY"), busyCounts });
    } finally {
      await closing;
    }
    await assertDraftRefused(session, active.token, operationId, "PROFILE_SESSION_STALE");
  });

  it("refuses abandon when a commit is recorded during the drain or already exists at entry", async () => {
    const world = await createWorld();
    const session = world.open({ idleFence });
    const other = await world.signUp(session, { ...fields, email: `peer@${campusDomain}` });
    session.beginDuoReenrol(other.token);
    const registry = profileRegistry.createProfileRegistry(world.machine);
    registry.advanceSession(null);
    const active = await world.signUp(session, fields);
    const operationId = await openProvedDraft(session, active.token);
    await session.closeOnboarding();

    const operation = world.machine.machine.readProfileOperations().find(entry => entry.operationId === operationId);
    assert.ok(operation?.kind === "duo-reenrol");
    const owner = world.machine.profiles.admitProfile(active.profileId);
    try {
      const commit = createDuoCredentialStore(owner).prepareReenrolCommit(operation.draft.accountId);
      const closing = assert.rejects(session.closeDuoReenrol(active.profileId), refusal("PROFILE_DUO_REENROL_UNCERTAIN"));
      world.machine.machine.publishProfileOperation({ ...operation, commit });
      await closing;
    } finally {
      owner.release();
    }

    const restarted = world.open();
    assert.equal(restarted.duoReenrolCommitHeld(active.profileId), false);
    await assert.rejects(restarted.closeDuoReenrol(active.profileId), refusal("PROFILE_DUO_REENROL_UNCERTAIN"));

    registry.advanceSession(other.profileId);
    const otherClosing = restarted.closeDuoReenrol(other.profileId);
    try {
      await assert.rejects(restarted.closeDuoReenrol(active.profileId), refusal("PROFILE_DUO_REENROL_UNCERTAIN"));
    } finally {
      await otherClosing;
    }
  });

  it("refuses recovery of a draft with an unproved browser even before the first attempt", async () => {
    const world = await createWorld();
    const provider = syntheticOnboardingDuo();
    const browserFailure = new NativeBrowserClosureUnprovedError([new Error("fixture browser did not close")]);
    const recovery = createBrowserSourceRecovery();
    recovery.retain(browserFailure);
    let browserUnproved = false;
    const session = world.open({ onboardingDuo: { ...provider,
      browserState: () => ({ state: "checking", generation: 0 }),
      async showBrowser(browser) {
        if (browserUnproved) throw browserFailure;
        await provider.showBrowser(browser);
      },
      async recoverBrowser() { browserUnproved = false; },
    } });
    const active = await world.signUp(session, fields);
    const draft = session.beginDuoReenrol(active.token);
    browserUnproved = true;
    await assert.rejects(session.showDuoReenrolBrowser(active.token, draft.operationId), refusal("BROWSER_CLOSURE_UNPROVED"));

    await recovery.prove(async () => {
      await assert.rejects(session.recoverOnboarding(), refusal("BROWSER_CLOSURE_UNPROVED"));
    });
    assert.deepEqual(session.readDuoReenrol(active.token, draft.operationId), draft);
    await session.reopenDuoReenrolBrowser(active.token, draft.operationId, 0);
  });

  it("blocks use of an already aborted draft and retries its discard", async () => {
    const world = await createWorld();
    const session = world.open({ idleFence });
    const active = await world.signUp(session, fields);
    const savedKeys = session.readDuoKeys(active.token).keys;
    const operationId = await openProvedDraft(session, active.token);
    const journal = publicationPath(world);
    const unlink = fs.unlinkSync;
    const interruption = new Error("fixture abort acknowledgement lost");
    vi.spyOn(fs, "unlinkSync").mockImplementation(path => {
      const acknowledgingAbort = path === journal && fs.readFileSync(journal, "utf8").includes('"abort":');
      unlink(path);
      if (acknowledgingAbort) throw interruption;
    });
    syncBuiltinESMExports();

    await assert.rejects(session.cancelDuoReenrol(active.token, operationId), error => error === interruption);
    const aborted = session.beginDuoReenrol(active.token);
    assert.equal(aborted.operationId, operationId);
    assert.equal(aborted.methods.key.state, "unavailable");
    assert.deepEqual(session.readDuoReenrol(active.token, operationId), aborted);
    await assert.rejects(session.startDuoReenrol(active.token, operationId, "key"), refusal("PROFILE_TRANSITION_BLOCKED"));
    await assert.rejects(session.commitDuoReenrol(active.token, operationId), refusal("PROFILE_TRANSITION_BLOCKED"));
    assert.deepEqual(await session.cancelDuoReenrol(active.token, operationId), active);
    assert.throws(() => session.readDuoReenrol(active.token, operationId), refusal("PROFILE_SESSION_STALE"));
    assert.deepEqual(session.readDuoKeys(active.token).keys, savedKeys);
  });

  it("rechecks the idle fence after draining and keeps the draft ready when work arrives", async () => {
    const world = await createWorld();
    let proofs = 0;
    const session = world.open({ idleFence: { withIdleProfile<T>(_profileId: string, body: () => T): T {
      if (++proofs === 2) throw new ProfileSessionRefusedError("PROFILE_DUO_REENROL_BUSY");
      return body();
    } } });
    const active = await world.signUp(session, fields);
    const operationId = await openProvedDraft(session, active.token);
    const savedKeys = session.readDuoKeys(active.token);

    await assert.rejects(session.commitDuoReenrol(active.token, operationId), refusal("PROFILE_DUO_REENROL_BUSY"));
    assert.equal(session.duoReenrolCommitHeld(active.profileId), false);
    assert.deepEqual(session.readDuoKeys(active.token), savedKeys);
    const reopened = session.beginDuoReenrol(active.token);
    assert.deepEqual([reopened.operationId, reopened.step], [operationId, "ready"]);
  });

  it("rejects a ready draft whose portal receipt names a different key", async () => {
    const world = await createWorld();
    const session = world.open({ idleFence });
    const active = await world.signUp(session, fields);
    const operationId = await openProvedDraft(session, active.token);
    await session.closeOnboarding();
    const savedKeys = session.readDuoKeys(active.token);

    const operation = world.machine.machine.readProfileOperations().find(entry => entry.operationId === operationId);
    assert.ok(operation?.kind === "duo-reenrol");
    const [attempt] = operation.draft.attempts;
    assert.ok(attempt?.ceremony);
    const portal = { ...attempt.ceremony, credentialId: randomUUID(), acceptance: "portal-accepted" as const };
    world.machine.machine.publishProfileOperation({ ...operation, draft: { ...operation.draft, attempts: [{ ...attempt, portal }] } });

    const draft = session.readDuoReenrol(active.token, operationId);
    assert.equal(draft.step, "ready");
    assert.equal(draft.methods.key.portalAccepted, true);
    await assert.rejects(session.commitDuoReenrol(active.token, operationId), { message: "profile-onboarding-incomplete" });
    assert.equal(session.duoReenrolCommitHeld(active.profileId), false);
    assert.deepEqual(session.readDuoKeys(active.token), savedKeys);
  });

  it("refuses two staged keys when only the latest attempt has proof", async () => {
    const world = await createWorld();
    const session = world.open({ idleFence });
    const active = await world.signUp(session, fields);
    const savedKeys = session.readDuoKeys(active.token).keys;
    const { operationId } = session.beginDuoReenrol(active.token);
    const started = await session.startDuoReenrol(active.token, operationId, "key");
    const firstAttempt = started.methods.key.attemptId;
    assert.ok(firstAttempt);
    const journal = publicationPath(world);
    const rename = fs.renameSync;
    const completionLost = new Error("fixture lost first attempt completion publication");
    const fault = vi.spyOn(fs, "renameSync").mockImplementation((source, destination) => {
      if (destination === journal && fs.readFileSync(source, "utf8").includes('"state":"complete"')) throw completionLost;
      rename(source, destination);
    });
    syncBuiltinESMExports();
    assert.throws(() => session.confirmDuoReenrol({ token: active.token, operationId, method: "key", attemptId: firstAttempt }), error => error === completionLost);
    fault.mockRestore();
    syncBuiltinESMExports();

    assert.equal((await session.cancelDuoReenrolAttempt({ token: active.token, operationId, method: "key", attemptId: firstAttempt })).methods.key.state, "unknown");
    assert.equal(await openProvedDraft(session, active.token), operationId);
    await assert.rejects(session.commitDuoReenrol(active.token, operationId), (error: unknown) => {
      assert.ok(error instanceof ProfileSessionRefusedError);
      assert.equal(error.code, "PROFILE_DUO_REENROL_REFUSED");
      assert.equal(error.message, operatorFailureSentence(error.code));
      assert.equal(error.cause, undefined);
      return true;
    });
    assert.equal(session.duoReenrolCommitHeld(active.profileId), false);
    assert.deepEqual(session.readDuoKeys(active.token).keys, savedKeys);
  });

  it.each(["head", "record"] as const)("holds an uncertain commit when its credential %s cannot be proved", async part => {
    const world = await createWorld();
    const session = world.open({ idleFence });
    const active = await world.signUp(session, fields);
    const operationId = await openProvedDraft(session, active.token);
    const operationPath = join(world.machineRoot, "machine", "operations", `${operationId}.json`);
    const directory = part === "head" ? "credential-keys" : "duo-credentials";
    const credentialPath = join(world.machineRoot, "machine", directory, `${active.profileId}.json`);
    const open = fs.openSync;
    const readFailure = new Error("fixture published intent cannot read its credential source");
    vi.spyOn(fs, "openSync").mockImplementation((path, flags, mode) => {
      if (path === credentialPath && fs.readFileSync(operationPath, "utf8").includes('"commit":')) throw readFailure;
      return open(path, flags, mode);
    });
    syncBuiltinESMExports();

    await assert.rejects(session.commitDuoReenrol(active.token, operationId), (error: unknown) => {
      assert.ok(error instanceof ProfileSessionRefusedError);
      assert.equal(error.code, "PROFILE_DUO_REENROL_UNCERTAIN");
      assert.ok(error.cause instanceof DuoCredentialError);
      assert.equal(error.cause.code, "DUO_CREDENTIAL_UNCERTAIN");
      return true;
    });
    assert.equal(session.duoReenrolCommitHeld(active.profileId), true);
  });

  it.each(["readable", "unreadable", "unproved closure"] as const)("reconciles a failed intent start with %s operation authority", async authority => {
    const world = await createWorld();
    const publicationFailure = new Error("fixture refuses publication before the intent is journalled");
    const readFailure = authority === "unproved closure"
      ? new AuthoritySourceClosureUnprovedError([new Error("fixture operation source closure failed")])
      : new Error("fixture operation authority is temporarily unreadable");
    let publicationRefused = false;
    const restoreRegistry = projectRegistry(world, registry => {
      if (publicationRefused && authority !== "readable") throw readFailure;
      return registry;
    });
    const session = world.open({ idleFence });
    const active = await world.signUp(session, fields);
    const operationId = await openProvedDraft(session, active.token);
    const savedKeys = session.readDuoKeys(active.token);
    const rename = fs.renameSync;
    const journal = publicationPath(world);
    vi.spyOn(fs, "renameSync").mockImplementation((source, destination) => {
      if (destination === journal && fs.readFileSync(source, "utf8").includes('"commit":')) {
        publicationRefused = true;
        throw publicationFailure;
      }
      rename(source, destination);
    });
    syncBuiltinESMExports();

    try {
      await assert.rejects(session.commitDuoReenrol(active.token, operationId), (error: unknown) => {
        assert.ok(error instanceof ProfileSessionRefusedError);
        assert.equal(error.code, "PROFILE_DUO_REENROL_UNCERTAIN");
        assert.equal(error.message, operatorFailureSentence(error.code));
        if (authority === "readable") {
          assert.equal(error.cause, publicationFailure);
        } else {
          assert.ok(error.cause instanceof AggregateError);
          assert.deepEqual(error.cause.errors, [publicationFailure, readFailure]);
        }
        return true;
      });
      if (readFailure instanceof AuthoritySourceClosureUnprovedError) {
        assert.equal(session.duoReenrolCommitHeld(active.profileId), true);
        assert.throws(() => session.beginDuoReenrol(active.token), error => error === readFailure);
      }
    } finally {
      if (readFailure instanceof AuthoritySourceClosureUnprovedError) {
        const recovery = createBrowserSourceRecovery();
        recovery.retain(readFailure);
        await recovery.prove(async () => {});
      }
    }
    restoreRegistry();

    if (authority === "readable") {
      assert.equal(session.duoReenrolCommitHeld(active.profileId), false);
      assert.deepEqual(session.readDuoKeys(active.token), savedKeys);
      assert.equal(session.readDuoReenrol(active.token, operationId).step, "ready");
    } else if (authority === "unreadable") {
      assert.equal(session.duoReenrolCommitHeld(active.profileId), true);
      assert.throws(() => session.beginDuoReenrol(active.token), refusal("PROFILE_SESSION_STALE"));
      await assertDraftRefused(session, active.token, operationId, "PROFILE_SESSION_STALE");
      await assert.rejects(session.closeDuoReenrol(active.profileId), refusal("PROFILE_DUO_REENROL_UNCERTAIN"));
      await assert.rejects(session.recoverOnboarding(), refusal("PROFILE_DUO_REENROL_UNCERTAIN"));
    }
  });
});
