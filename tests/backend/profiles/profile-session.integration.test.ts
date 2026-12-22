import { seedHistoricalProfile } from "../../support/helpers/backend/historical-profile.js";
import * as fileIdentities from "../../../src/backend/storage/file-identity.js";
import { forceExactFileMetadata } from "../../support/helpers/exact-file-metadata.js";
import { createCanonicalCredentials } from "../../../src/backend/storage/configuration/canonical-credential-store.js";
import { AuthorityDatabase } from "../../../src/backend/storage/sqlite/authority-database.js";
import { ProfileRegistryDocumentSchema, SignUpOperationSchema } from "../../../src/models/profiles/profile.js";
import { finishProfileOnboarding, readyProfileOnboarding, withFixtureUcpath } from "../../support/helpers/admission-fixture.js";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { z } from "zod";
import { existsSync, mkdirSync, readFileSync, renameSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, it, vi } from "vitest";
import { IsoInstantSchema } from "../../../src/rules/identity/ids.js";
import { authenticateDocument, createCredentialStore } from "../../../src/backend/storage/configuration/credential-store.js";
import { CredentialStoreCommitUncertainError } from "../../../src/models/config/credential-commit-error.js";
import { useProfileSessionFixture } from "./profile-session-fixture.js";

const { createProfileSession, machineAdmissions, settleLogout, temp } = useProfileSessionFixture();

function readAuthenticatedCredentialFixture(machineRoot: string, profileId: string): unknown {
  const machine = machineAdmissions.get(machineRoot); assert.ok(machine);
  const owner = machine.profiles.admitProfile(profileId);
  try {
    const frame = createCanonicalCredentials(owner).readRecord("protected"); assert.ok(frame);
    return frame.value;
  } finally { owner.release(); }
}

function requireCredentialReceipt(credential: unknown) {
  if (typeof credential !== "object" || credential === null || !("history" in credential) || !Array.isArray(credential.history)) {
    throw new Error("credential history is missing");
  }
  const entry: unknown = credential.history[0];
  if (typeof entry !== "object" || entry === null || !("receipt" in entry) || typeof entry.receipt !== "object" || entry.receipt === null) {
    throw new Error("credential receipt is missing");
  }
  const receipt = entry.receipt;
  requireWriteFields(receipt);
}

function requireWriteFields(receipt: object) {
  if (!("commandId" in receipt) || typeof receipt.commandId !== "string"
    || !("writeId" in receipt) || typeof receipt.writeId !== "string"
    || !("commandFingerprint" in receipt) || typeof receipt.commandFingerprint !== "string"
    || !("expectedRevision" in receipt) || typeof receipt.expectedRevision !== "number") {
    throw new Error("credential receipt is missing");
  }
}

describe("profile session", () => {
  it("finishes sign-up with only UCPath credentials", async () => {
    const root = await temp(), session = createProfileSession({ machineRoot: root });
    const fields = { firstName: "Alex", lastName: "Rivera",
      ucpathUsername: "alex-sso@ucsd.edu", ucpathPassword: "ucpath-fixture-password", createdAt: "2026-09-06T12:00:00.000Z" };
    const signup = session.signUp(fields);
    assert.ok(signup.state === "onboarding");
    const active = await finishProfileOnboarding(session, signup);
    assert.ok(active.state === "active");
    const credential = authenticateDocument(readAuthenticatedCredentialFixture(root, active.profileId));
    requireCredentialReceipt(credential);
    assert.equal(credential.record.entries.ucpathUserId?.value, fields.ucpathUsername);
    assert.equal(credential.record.entries.ucpathPassword?.value, fields.ucpathPassword);
    const registry = ProfileRegistryDocumentSchema.parse(JSON.parse(readFileSync(join(root, "machine", "profiles.json"), "utf8")));
    assert.equal(Object.hasOwn(registry.profiles.find(row => row.profileId === active.profileId) ?? {}, "relayEmail"), false);
    assert.equal((await settleLogout(session, session.settlement.beginErasure(active.token, { at: fields.createdAt }))).state, "signed-out");
    const signedIn = session.openInstallationPerson({ at: fields.createdAt });
    assert.ok(signedIn.state === "active");
    assert.equal(signedIn.profileId, active.profileId);
  });

  it("refuses missing or invalid UCPath credentials before creating a draft", async () => {
    const root = await temp(), session = createProfileSession({ machineRoot: root });
    const fields = { firstName: "Alex", lastName: "Rivera",
      createdAt: "2026-09-06T12:00:00.000Z" };
    for (const input of [fields, { ...fields, ucpathUsername: "alex-sso@ucsd.edu" }, { ...fields, ucpathPassword: "ucpath-fixture-password" },
      { ...fields, ucpathUsername: "alex@example.test", ucpathPassword: "ucpath-fixture-password" }]) {
      const refused = session.signUp(input);
      assert.ok(refused.state === "refused");
      assert.equal(refused.code, "PROFILE_SETUP_REFUSED");
    }
    assert.equal(existsSync(join(root, "machine", "operations")), false);
    const machine = machineAdmissions.get(root);
    assert.ok(machine);
    assert.deepEqual(machine.readProfileRegistry().profiles, []);
  });

  it("recovers Finish without a verifier witness after the publication intent lands", async () => {
    const root = await temp(), session = createProfileSession({ machineRoot: root });
    const machine = machineAdmissions.get(root);
    assert.ok(machine);
    const draft = session.signUp({ firstName: "Alex", lastName: "Rivera", ucpathUsername: "alex-sso@ucsd.edu",
      ucpathPassword: "ucpath-fixture-password", createdAt: "2026-09-06T12:00:00.000Z" });
    assert.ok(draft.state === "onboarding");
    await readyProfileOnboarding(session, draft);
    const intentPath = join(dirname(root), "control", "profile-publication.json"), rename = fs.renameSync;
    const fault = vi.spyOn(fs, "renameSync").mockImplementation((from, to) => {
      rename(from, to);
      if (String(to) === intentPath && readFileSync(intentPath, "utf8").includes('"onboarding-finish"')) throw new Error("fixture stopped after Finish intent");
    });
    syncBuiltinESMExports();
    try { await assert.rejects(session.completeOnboarding(draft.token, draft.operationId)); }
    finally {
      fault.mockRestore();
      syncBuiltinESMExports();
    }
    const intent = z.looseObject({ operation: SignUpOperationSchema }).parse(JSON.parse(readFileSync(intentPath, "utf8")));
    assert.equal(Object.hasOwn(intent.operation, "emailKey"), false);
    assert.equal(Object.hasOwn(intent.operation, "relay"), false);
    for (const key of ["pepper", "priorVerifiers", "verifiers"]) assert.equal(Object.hasOwn(intent, key), false);
    const registryPath = join(root, "machine", "profiles.json");
    const witnessPath = join(dirname(intentPath), "profile-registry.json");
    const operationPath = join(root, "machine", "operations", `${draft.operationId}.json`);
    const pendingIntent = readFileSync(intentPath);
    const pendingRegistry = readFileSync(registryPath);
    const pendingWitness = readFileSync(witnessPath);
    const pendingOperation = readFileSync(operationPath);
    const observed = machine.readProfileRegistry();
    assert.equal(observed.activeProfileId, null);
    assert.deepEqual(observed.profiles, []);
    assert.equal(readFileSync(intentPath).equals(pendingIntent), true);
    assert.equal(readFileSync(registryPath).equals(pendingRegistry), true);
    assert.equal(readFileSync(witnessPath).equals(pendingWitness), true);
    assert.equal(readFileSync(operationPath).equals(pendingOperation), true);
    await session.close();
    await createProfileSession({ machineRoot: root }).recoverOnboarding();
    assert.equal(existsSync(intentPath), false);
    assert.equal(existsSync(operationPath), false);
    assert.equal(machine.readProfileRegistry().activeProfileId, draft.profileId);
    assert.equal(readFileSync(witnessPath).equals(pendingWitness), false);
    assert.equal(existsSync(join(root, "machine", "profile-verifiers.json")), false);
  });

  it("keeps profile B from reading profile A, blocks logout while work is active, and refuses a stale token", async () => {
    const root = await temp();
    let busy = false;
    const session = createProfileSession({
      machineRoot: root,
      activity: { hasUnquiescedWork: () => busy },


    });
    const alex = await finishProfileOnboarding(session, session.signUp(withFixtureUcpath({
      firstName: "Alex", lastName: "Rivera", email: "alex@ucsd.edu", password: "secret-one", createdAt: "2026-09-06T12:00:00.000Z",
    })));
    assert.equal(alex.state, "active");
    if (alex.state !== "active") return;
    assert.equal(existsSync(join(root, "profiles", alex.profileId, "state.db")), true);
    busy = true;
    const blocked = session.settlement.beginErasure(alex.token, { at: "2026-09-06T12:06:00.000Z" });
    assert.equal(blocked.state, "cancelling");
    assert.ok(blocked.operationId, "Cancelling logout must return an operation ID");
    assert.equal(readFileSync(join(root, "machine", "operations", `${blocked.operationId}.json`), "utf8").includes("secret-one"), false);
    assert.equal(readFileSync(join(root, "profiles", alex.profileId, "credentials", "protected.json"), "utf8").includes("secret-one"), false);
    busy = false;
    const signedOut = await settleLogout(session, session.settlement.resumeLogout(blocked.operationId));
    assert.equal(signedOut.state, "signed-out");
    const protectedText = readFileSync(join(root, "profiles", alex.profileId, "credentials", "protected.json"), "utf8");
    assert.equal(protectedText.includes("secret-one"), false);
    assert.equal(protectedText.includes("alex@ucsd.edu"), false);
    assert.equal(existsSync(join(root, "machine", "profile-verifiers.json")), false);
    const stale = session.readFile(alex.token, "state.db");
    assert.equal("state" in stale && stale.state === "refused" && stale.code === "PROFILE_SESSION_STALE", true);
    const returned = session.openInstallationPerson({ at: "2026-09-06T12:09:00.000Z" });
    assert.equal(returned.state, "active");
    if (returned.state !== "active") return;
    const restored = readFileSync(join(root, "profiles", returned.profileId, "credentials", "protected.json"), "utf8");
    assert.equal(restored.includes("secret-one"), false);
    assert.equal(restored.includes("alex@ucsd.edu"), false);
    assert.equal(restored.includes("\"AR\""), false);
    const retained = readAuthenticatedCredentialFixture(root, alex.profileId) as { record: { entries: { timekeeperName?: { value: string } } } };
    assert.equal(Object.hasOwn(retained.record.entries, "timekeeperName"), false);
    assert.equal(Object.hasOwn(retained.record.entries, "activityPersonPseudonym"), false);
    const currentRecord = readAuthenticatedCredentialFixture(root, returned.profileId) as { record: { entries: { ucpathUserId: { value: string }; ucpathPassword: { value: string } } } };
    assert.equal(currentRecord.record.entries.ucpathUserId.value, "alex@ucsd.edu");
    assert.equal(currentRecord.record.entries.ucpathPassword.value, "secret-one");
    assert.equal(Object.hasOwn(currentRecord.record.entries, "timekeeperName"), false);
    assert.equal((await settleLogout(session, session.settlement.beginErasure(returned.token, { at: "2026-09-06T12:09:00.000Z" }))).state, "signed-out");
    const otherRoot = await temp(), otherSession = createProfileSession({ machineRoot: otherRoot });
    const sam = await finishProfileOnboarding(otherSession, otherSession.signUp(withFixtureUcpath({
      firstName: "Sam", lastName: "Ortiz", email: "sam@ucsd.edu", password: "secret-two", createdAt: "2026-09-06T12:08:00.000Z",
    })));
    assert.equal(sam.state, "active");
    assert.throws(() => otherSession.readFile(sam.token, join("..", alex.profileId, "state.db")));
  });

  it("does not cancel another profile when this one signs in", async () => {
    const root = await temp();
    const cancelled: string[] = [];
    const session = createProfileSession({
      machineRoot: root,

      activity: {
        hasUnquiescedWork: (profileId) => profileId === busyId,
        requestCancellation: (profileId) => { cancelled.push(profileId); },
      },
    });
    let busyId = "";
    const alex = await finishProfileOnboarding(session, session.signUp(withFixtureUcpath({
      firstName: "Alex", lastName: "Rivera", email: "alex@ucsd.edu", password: "secret-one", createdAt: "2026-09-06T12:00:00.000Z",
    })));
    assert.equal(alex.state, "active");
    if (alex.state !== "active") return;
    assert.equal((await settleLogout(session, session.settlement.beginErasure(alex.token, { at: "2026-09-06T12:01:00.000Z" }))).state, "signed-out");
    const machine = machineAdmissions.get(root);
    assert.ok(machine);
    await seedHistoricalProfile(machine, {
      firstName: "Sam", lastName: "Ortiz", email: "sam@ucsd.edu", password: "secret-two", createdAt: "2026-09-06T12:01:00.000Z",
    }, "ready");
    assert.equal(session.openInstallationPerson({ at: "2026-09-06T12:01:00.000Z" }).state, "refused");
    busyId = alex.profileId;
    const signed = session.openInstallationPerson({ at: "2026-09-06T12:02:00.000Z" });
    assert.notEqual(signed.state, "active");
    const registry = JSON.parse(readFileSync(join(root, "machine", "profiles.json"), "utf8")) as {
      profiles: { profileId: string; lifecycle: string }[];
    };
    assert.equal(registry.profiles.find((entry) => entry.profileId === alex.profileId)?.lifecycle, "ready");
    assert.equal(cancelled.includes(alex.profileId), false);
    assert.equal(readFileSync(join(root, "profiles", alex.profileId, "credentials", "protected.json"), "utf8").includes("secret-one"), false);
  });

  it("refuses another sign-up while the owner is signed in", async () => {
    const root = await temp();
    const session = createProfileSession({ machineRoot: root });
    const alex = await finishProfileOnboarding(session, session.signUp(withFixtureUcpath({
      firstName: "Alex", lastName: "Rivera", email: "alex@ucsd.edu", password: "secret-one", createdAt: "2026-09-06T12:00:00.000Z",
    })));
    assert.equal(alex.state, "active");
    const refused = createProfileSession({ machineRoot: root }).signUp(withFixtureUcpath({
      firstName: "Sam", lastName: "Ortiz", email: "sam@ucsd.edu", password: "secret-two", createdAt: "2026-09-06T12:01:00.000Z",
    }));
    assert.equal(refused.state, "refused");
    if (refused.state === "refused") assert.equal(refused.code, "PROFILE_ALREADY_SET_UP");
    assert.equal((JSON.parse(readFileSync(join(root, "machine", "profiles.json"), "utf8")) as { profiles: unknown[] }).profiles.length, 1);
  });

  it("refuses non-letter initials before creating a profile", async () => {
    const root = await temp();
    const session = createProfileSession({ machineRoot: root });
    const refused = await finishProfileOnboarding(session, session.signUp(withFixtureUcpath({
      firstName: "Émile", lastName: "Rivera", email: "fixtureprofilealias@ucsd.edu", password: "secret-one", createdAt: "2026-09-06T12:00:00.000Z",
    })));
    assert.equal(refused.state, "refused");
    if (refused.state === "refused") assert.equal(refused.code, "PROFILE_NAME_REFUSED");
    assert.equal((JSON.parse(readFileSync(join(root, "machine", "profiles.json"), "utf8")) as { profiles: unknown[] }).profiles.length, 0);
  });

  it("refuses a decomposed non-ASCII name before creating a profile", async () => {
    const root = await temp();
    const session = createProfileSession({ machineRoot: root });
    for (const firstName of ["E\u0301mile", "ıvan", "ſmith", "\u212Aelvin"]) {
      const refused = await finishProfileOnboarding(session, session.signUp(withFixtureUcpath({
        firstName, lastName: "Rivera", email: "fixtureprofilealias@ucsd.edu", password: "secret-one", createdAt: "2026-09-06T12:00:00.000Z",
      })));
      assert.equal(refused.state, "refused");
      if (refused.state === "refused") assert.equal(refused.code, "PROFILE_NAME_REFUSED");
    }
    assert.equal((JSON.parse(readFileSync(join(root, "machine", "profiles.json"), "utf8")) as { profiles: unknown[] }).profiles.length, 0);
  });

  it("does not publish a profile when credential apply fails before commit", async () => {
    const root = await temp();
    let renames = 0;
    const session = createProfileSession({
      machineRoot: root,
      credentialHooks: { beforeRename: () => { if (++renames === 1) throw new Error("disk"); } },
    });
    await assert.rejects(async () => await finishProfileOnboarding(session, session.signUp(withFixtureUcpath({
      firstName: "Alex", lastName: "Rivera", email: "alex@ucsd.edu", password: "secret-one", createdAt: "2026-09-06T12:00:00.000Z",
    }))), /disk/);
    assert.equal((JSON.parse(readFileSync(join(root, "machine", "profiles.json"), "utf8")) as { profiles: unknown[] }).profiles.length, 0);
  });

  it("refuses a historical credential provider bound to a different admission for the same profile", async () => {
    const root = await temp();
    const machine = machineAdmissions.get(root);
    assert.ok(machine);
    let sibling: ReturnType<typeof machine.profiles.admitProfile> | undefined;
    const session = createProfileSession({
      machineRoot: root,
      credentialsFor(owner) {
        sibling ??= machine.profiles.admitProfile(owner.profileBinding.profileId);
        return createCredentialStore({ admission: sibling, stateRoot: owner.stateRoot });
      },
    });
    try {
      assert.throws(() => session.signUp(withFixtureUcpath({
        firstName: "Alex", lastName: "Rivera", email: "alex@ucsd.edu", password: "secret-one", createdAt: "2026-09-06T12:00:00.000Z",
      })), { message: "credential-store-owner-mismatch" });
      assert.ok(sibling);
      const [operation] = machine.machine.readProfileOperations();
      assert.ok(operation?.kind === "sign-up");
      assert.equal(operation.expectedRevision, undefined);
      assert.deepEqual(authenticateDocument(readAuthenticatedCredentialFixture(root, operation.profileId)).history, []);
      assert.deepEqual(machine.readProfileRegistry().profiles, []);
    } finally { sibling?.release(); }
  });

  it("refuses an uncertain credential commit without a command receipt", async () => {
    const root = await temp();
    const session = createProfileSession({
      machineRoot: root,
      credentialHooks: { beforeRename: () => { throw new CredentialStoreCommitUncertainError("synthetic failure before replacement"); } },
    });
    const result = session.signUp(withFixtureUcpath({
      firstName: "Alex", lastName: "Rivera", email: "alex@ucsd.edu", password: "secret-one", createdAt: "2026-09-06T12:00:00.000Z",
    }));
    assert.ok(result.state === "refused" && result.code === "PROFILE_SETUP_REFUSED");
    const machine = machineAdmissions.get(root);
    assert.ok(machine);
    assert.deepEqual(machine.readProfileRegistry().profiles, []);
    const [operation] = machine.machine.readProfileOperations();
    assert.ok(operation?.kind === "sign-up");
    const document = authenticateDocument(readAuthenticatedCredentialFixture(root, operation.profileId));
    assert.deepEqual(document.history, []);
    assert.equal(document.record.lastApplied, undefined);
  });

  it("publishes one sign-up when the credential commit is uncertain", async () => {
    const root = await temp();
    let renames = 0;
    const session = createProfileSession({
      machineRoot: root,
      credentialHooks: { afterRename: () => { if (++renames === 1) throw new Error("uncertain"); } },
    });
    const draft = session.signUp(withFixtureUcpath({
      firstName: "Alex", lastName: "Rivera", email: "alex@ucsd.edu", password: "secret-one", createdAt: "2026-09-06T12:00:00.000Z",
    }));
    assert.ok(draft.state === "onboarding");
    const machine = machineAdmissions.get(root);
    assert.ok(machine);
    assert.equal(machine.readProfileRegistry().profiles.length, 0);
    const ready = await readyProfileOnboarding(session, draft);
    assert.ok(ready.state === "onboarding" && ready.step === "ready");
    assert.equal(machine.readProfileRegistry().profiles.length, 0);
    const alex = await session.completeOnboarding(draft.token, draft.operationId);
    assert.equal(alex.state, "active");
    assert.equal(renames, 1);
    if (alex.state !== "active") return;
    const text = readFileSync(join(root, "profiles", alex.profileId, "credentials", "protected.json"), "utf8");
    assert.equal(text.includes("secret-one"), false);
    const document: unknown = readAuthenticatedCredentialFixture(root, alex.profileId);
    if (typeof document !== "object" || document === null || !("history" in document) || !Array.isArray(document.history)) {
      throw new Error("credential history is missing");
    }
    assert.equal(document.history.length, 1);
  });

  it("does not sign in another profile while a logout operation is still open", async () => {
    const root = await temp();
    const session = createProfileSession({ machineRoot: root, activity: { hasUnquiescedWork: () => false },   });
    const alex = await finishProfileOnboarding(session, session.signUp(withFixtureUcpath({
      firstName: "Alex", lastName: "Rivera", email: "alex@ucsd.edu", password: "secret-one", createdAt: "2026-09-06T12:00:00.000Z",
    })));
    assert.equal(alex.state, "active"); if (alex.state !== "active") return;
    const machine = machineAdmissions.get(root);
    assert.ok(machine);
    const originalEpoch = machine.readProfileRegistry().sessionGeneration, owner = machine.profiles.admitProfile(alex.profileId);
    const database = AuthorityDatabase.open(owner, { path: join(owner.stateRoot, "state.db"), busyTimeoutMs: 1000, migrationOwner: "profile-session-test" });
    let originalSource: ReturnType<typeof database.logout.capturePendingLogoutSource>;
    try { originalSource = database.logout.capturePendingLogoutSource(); } finally { database.close(); owner.release(); }
    assert.equal((await settleLogout(session, session.settlement.beginErasure(alex.token, { at: "2026-09-06T12:01:00.000Z" }))).state, "signed-out");
    const sam = await seedHistoricalProfile(machine, {
      firstName: "Sam", lastName: "Rivera", email: "sam@ucsd.edu", password: "secret-two", createdAt: "2026-09-06T12:01:00.000Z",
    }, "ready");
    assert.notEqual(sam.profileId, alex.profileId);
    const operationId = "77777777-7777-4777-8777-777777777777";
    machine.machine.publishProfileOperation({ schemaVersion: 3, kind: "logout", operationId, profileId: alex.profileId, sessionGeneration: originalEpoch, source: originalSource,
      at: IsoInstantSchema.parse("2026-09-06T12:06:00.000Z"), phase: "admitted" });
    const restarted = createProfileSession({ machineRoot: root });
    const blocked = restarted.openInstallationPerson({ at: "2026-09-06T12:07:00.000Z" });
    assert.equal(blocked.state, "refused");
    if (blocked.state === "refused") assert.equal(blocked.code, "PROFILE_MULTIPLE_PEOPLE");
    const registry = JSON.parse(readFileSync(join(root, "machine", "profiles.json"), "utf8")) as { profiles: { profileId: string; lifecycle: string }[] };
    assert.equal(registry.profiles.find((row) => row.profileId === alex.profileId)?.lifecycle, "ready");
  });

  it("retains credential bytes and exact protected history across logout and fresh sign-in", async () => {
    const root = await temp(), session = createProfileSession({ machineRoot: root });
    const alex = await finishProfileOnboarding(session, session.signUp(withFixtureUcpath({ firstName: "Alex", lastName: "Rivera", email: "alex@ucsd.edu", password: "secret-one", createdAt: "2026-09-06T12:00:00.000Z" })));
    assert.ok(alex.state === "active");
    const path = join(root, "profiles", alex.profileId, "credentials", "protected.json"), before = readFileSync(path);
    const history = readAuthenticatedCredentialFixture(root, alex.profileId);
    assert.equal((await settleLogout(session, session.settlement.beginErasure(alex.token, { at: "2026-09-06T12:05:00.000Z" }))).state, "signed-out");
    assert.deepEqual(readFileSync(path), before);
    const again = session.openInstallationPerson({ at: "2026-09-06T12:07:00.000Z" });
    assert.ok(again.state === "active");
    assert.deepEqual(readFileSync(path), before);
    assert.deepEqual(readAuthenticatedCredentialFixture(root, alex.profileId), history);
    assert.equal(machineAdmissions.get(root)?.readProfileRegistry().profiles.find(row => row.profileId === alex.profileId)?.credentialState, "saved");
  });

});

async function readIsolationFixture() {
  const root = await temp();
  const session = createProfileSession({ machineRoot: root, activity: { hasUnquiescedWork: () => false },   });
  const a = await finishProfileOnboarding(session, session.signUp(withFixtureUcpath({ firstName: "Alex", lastName: "Rivera", email: "alex@ucsd.edu", password: "secret-one", createdAt: "2026-09-06T12:00:00.000Z" })));
  assert.equal(a.state, "active"); assert.ok(a.state === "active");
  assert.equal((await settleLogout(session, session.settlement.beginErasure(a.token, { at: "2026-09-06T12:01:00.000Z" }))).state, "signed-out");
  const b = { profileId: randomUUID() }, sibling = join(root, "profiles", b.profileId), marker = randomBytes(32);
  mkdirSync(sibling, { mode: 0o700 });
  writeFileSync(join(sibling, "note.bin"), marker, { mode: 0o600 });
  const active = session.openInstallationPerson({ at: "2026-09-06T12:04:00.000Z" });
  assert.equal(active.state, "active"); assert.ok(active.state === "active");
  const profile = join(root, "profiles", a.profileId), directory = join(profile, "notes"), own = randomBytes(32);
  mkdirSync(directory, { mode: 0o700 });
  const path = join(directory, "note.bin"); writeFileSync(path, own, { mode: 0o600 });
  const positive = session.readFile(active.token, "notes/note.bin");
  assert.equal(positive instanceof Uint8Array && Buffer.from(positive).equals(own), true);
  assert.throws(() => session.readFile(active.token, join("..", b.profileId, "note.bin")));
  assert.equal(readFileSync(join(sibling, "note.bin")).equals(marker), true);
  return { root, session, active, profile, directory, path, sibling, own };
}

it.each(["sibling-directory", "same-profile-directory", "final-file"])("R3 profile read refuses %s symlinks after valid A/B lifecycle", async kind => {
  const f = await readIsolationFixture();
  const link = join(f.profile, "linked");
  symlinkSync(kind === "final-file" ? join(f.sibling, "note.bin") : kind === "sibling-directory" ? f.sibling : f.directory, link);
  assert.throws(() => f.session.readFile(f.active.token, kind === "final-file" ? "linked" : "linked/note.bin"), { message: "profile file read refused" });
});

it.each(["ancestor-before-open", "file-before-open", "ancestor-during-read", "file-during-read", "misbound-open"])("R3 profile read refuses %s before publishing bytes and closes its descriptor", async kind => {
  const f = await readIsolationFixture();
  const realLstat = fs.lstatSync, realOpen = fs.openSync, realRead = fs.readFileSync;
  let changed = false, descriptor: number | undefined;
  const replace = () => {
    changed = true;
    if (kind.startsWith("ancestor")) {
      renameSync(f.directory, `${f.directory}-held`);
      mkdirSync(f.directory, { mode: 0o700 });
    } else renameSync(f.path, `${f.path}-held`);
    writeFileSync(f.path, f.own, { mode: 0o600 });
  };
  vi.spyOn(fs, "lstatSync").mockImplementation((path, options) => {
    const status = realLstat(path, options);
    if (path === f.path && !changed && kind.endsWith("before-open")) replace();
    return status;
  });
  vi.spyOn(fs, "openSync").mockImplementation((path, flags, mode) => {
    if (path === f.path) {
      if (kind === "misbound-open") { changed = true; descriptor = realOpen(join(f.sibling, "note.bin"), flags, mode); }
      else descriptor = realOpen(path, flags, mode);
      return descriptor;
    }
    return realOpen(path, flags, mode);
  });
  vi.spyOn(fs, "readFileSync").mockImplementation((path, options) => {
    if (path === descriptor && !changed && kind.endsWith("during-read")) replace();
    return realRead(path, options);
  });
  syncBuiltinESMExports();
  try {
    assert.throws(() => f.session.readFile(f.active.token, "notes/note.bin"), { message: "profile file read refused" });
    assert.equal(changed, true);
    const closedDescriptor = descriptor;
    if (closedDescriptor !== undefined) assert.throws(() => fs.fstatSync(closedDescriptor), { code: "EBADF" });
  } finally { vi.restoreAllMocks(); syncBuiltinESMExports(); }
  assert.equal(existsSync(join(f.root, "machine", ".profile-ops.lock")), false);
});

it.skipIf(process.platform !== "linux")("reads a signed-in profile file with exact high file identities", async () => {
  const f = await readIsolationFixture(), restore = forceExactFileMetadata(f.directory);
  try {
    const bytes = f.session.readFile(f.active.token, "notes/note.bin");
    assert.equal(bytes instanceof Uint8Array && Buffer.from(bytes).equals(f.own), true);
    const inode = (1n << 54n) + (fs.lstatSync(f.path, { bigint: true }).ino << 2n);
    for (const source of ["path", "descriptor"] as const) assert.ok(restore.observations.some(observation =>
      observation.path === f.path && observation.source === source && observation.inode === inode), `missing exact ${source} identity`);
  } finally { restore(); }
});

it.skipIf(process.platform !== "linux")("refuses an adjacent high-ID profile descriptor substitution", async () => {
  const f = await readIsolationFixture(), restore = forceExactFileMetadata(f.directory, (path, info, source) => {
    if (path === f.path && source === "descriptor") { assert.equal(Number(info.ino), Number(info.ino + 1n)); info.ino += 1n; }
  });
  try {
    assert.throws(() => f.session.readFile(f.active.token, "notes/note.bin"), { message: "profile file read refused" });
    assert.deepEqual(readFileSync(f.path), f.own);
  } finally { restore(); }
});


it.skipIf(process.platform !== "linux").each(["mtimeNs", "ctimeNs"] as const)("refuses a profile timestamp change below one millisecond: %s", async field => {
  const f = await readIsolationFixture(), restore = forceExactFileMetadata(f.directory);
  const observe = vi.mocked(fileIdentities.descriptorStatus).getMockImplementation(); assert.ok(observe);
  vi.mocked(fileIdentities.descriptorStatus).mockImplementation(fd => {
    const info = observe(fd);
    if ("mtimeNs" in info) info[field] += 100n;
    return info;
  });
  try { assert.throws(() => f.session.readFile(f.active.token, "notes/note.bin"), { message: "profile file read refused" }); }
  finally { restore(); }
});
