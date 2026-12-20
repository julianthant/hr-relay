import { testProcessImport } from "../../support/compiled-process.js";
import { advanceProfileRegistryDocument, ProfileRegistryDocumentSchema, type ProfileRegistryDocument } from "../../../src/models/profiles/profile.js";
import { RuntimeLifetimeLock } from "../../../src/backend/storage/admission/lifetime-lock.js";
import { PrivateFileLockUnavailableError, withOperationProof } from "../../../src/backend/storage/configuration/credential-safe-file.js";
import { FakeKeyringEntry } from "../../support/helpers/credential-keychain-fake.js";
import { ERROR_CATALOG } from "../../../src/models/failures/error-catalog.js";
import { finishProfileOnboarding, createBoundProfileFixture, createSyntheticProfileSession as realCreateProfileSession, withFixtureUcpath } from "../../support/helpers/admission-fixture.js";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import { spawn } from "node:child_process";
import { z } from "zod";
import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "vitest";
import { manualClock } from "../../../src/rules/time/clock.js";
import { IsoInstantSchema, PositiveIntSchema, FingerprintSchema } from "../../../src/rules/identity/ids.js";
import { initialSettingsFileRecord, settingsRuntimeIdentity } from "../../../src/models/config/settings.js";
import type { SettingsRuntimeSnapshot } from "../../../src/backend/runtime/settings/settings-runtime.js";
import { createChatGptAccountService, type ChatGptAccountAuthority } from "../../../src/backend/accounts/chatgpt-account-service.js";
import { PROTECTED_SETTINGS_SCHEMA_HASH, ProtectedSettingsApplyInputSchema } from "../../../src/models/config/protected-settings.js";
import { RuntimeAdmission } from "../../../src/backend/storage/admission/admission.js";
import { createCredentialStore } from "../../../src/backend/storage/configuration/credential-store.js";
import { createChatGptCredentialRepository } from "../../../src/backend/storage/configuration/chatgpt-credential-repository.js";
import { createProfileRegistry } from "../../../src/backend/profiles/registry.js";
import { scaledMs } from "../../support/time-scale.js";
import { useProfileSessionFixture } from "./profile-session-fixture.js";

const { createProfileSession, machineAdmissions, sessionOwners, settleLogout, temp } = useProfileSessionFixture();

function saveCredentialsFixture(machineRoot: string, profileId: string, entries: z.input<typeof ProtectedSettingsApplyInputSchema>["entries"]): void {
  const machine = machineAdmissions.get(machineRoot); assert.ok(machine);
  const owner = machine.profiles.admitProfile(profileId);
  try {
    const store = createCredentialStore({ admission: owner, stateRoot: owner.stateRoot });
    const applied = store.apply(ProtectedSettingsApplyInputSchema.parse({
      commandId: randomUUID(), commandFingerprint: "b".repeat(64), expectedRevision: store.read().revision,
      protectedSchemaHash: PROTECTED_SETTINGS_SCHEMA_HASH, writeId: randomUUID(), updatedAt: "2026-09-06T12:03:00.000Z", entries,
    }));
    assert.equal(applied.state, "applied");
  } finally { owner.release(); }
}

describe("profile session", () => {
  it("resumes the profile left signed in after a restart without its password, and opens again after settlement", async () => {
    const root = await temp();
    const session = createProfileSession({ machineRoot: root });
    const alex = await finishProfileOnboarding(session, session.signUp(withFixtureUcpath({
      firstName: "Alex", lastName: "Rivera", email: "alex@ucsd.edu", password: "secret-one", createdAt: "2026-09-06T12:00:00.000Z",
    })));
    assert.equal(alex.state, "active");
    if (alex.state !== "active") return;
    const restarted = createProfileSession({ machineRoot: root });
    const resumed = restarted.openInstallationPerson({ at: "2026-09-06T12:05:00.000Z" });
    assert.equal(resumed.state, "active");
    if (resumed.state !== "active") return;
    assert.equal(resumed.profileId, alex.profileId);
    assert.ok(resumed.epoch > alex.epoch);
    assert.equal((await settleLogout(restarted, restarted.settlement.beginErasure(resumed.token, { at: "2026-09-06T12:06:00.000Z" }))).state, "signed-out");
    const after = createProfileSession({ machineRoot: root }).openInstallationPerson({ at: "2026-09-06T12:07:00.000Z" });
    assert.equal(after.state, "active");
  });

  it.each([
    ["a different username", { ucpathUserId: { set: "sam@ucsd.edu" } }],
    ["a different password", { ucpathPassword: { set: "secret-two" } }],
    ["both UCPath entries cleared", { ucpathUserId: { clear: true }, ucpathPassword: { clear: true } }],
  ] as const)("resumes and signs in with %s after Finish upgraded the profile", async (_name, entries) => {
    const root = await temp();
    const session = createProfileSession({ machineRoot: root });
    const login = { email: "alex@ucsd.edu", password: "secret-one" }, at = "2026-09-06T12:05:00.000Z";
    const alex = await finishProfileOnboarding(session, session.signUp(withFixtureUcpath({ ...login, firstName: "Alex", lastName: "Rivera", createdAt: at })));
    assert.ok(alex.state === "active");
    assert.equal(Object.hasOwn(machineAdmissions.get(root)?.readProfileRegistry().profiles[0] ?? {}, "relayEmail"), false);
    saveCredentialsFixture(root, alex.profileId, entries);
    const path = join(root, "profiles", alex.profileId, "credentials", "protected.json");
    const before = readFileSync(path);
    assert.equal(session.openInstallationPerson({ at }).state, "active");
    const restarted = createProfileSession({ machineRoot: root });
    assert.equal(restarted.openInstallationPerson({ at }).state, "active");
    assert.equal(restarted.openInstallationPerson({ at }).state, "active");
    assert.deepEqual(readFileSync(path), before);
  });

  it("refuses logout without an actual native source owner", async () => {
    const root = await temp();
    const machine = machineAdmissions.get(root); assert.ok(machine);
    const session = realCreateProfileSession({ machineRoot: root, admission: machine }); sessionOwners.add(session);
    const alex = await finishProfileOnboarding(session, session.signUp(withFixtureUcpath({
      firstName: "Alex", lastName: "Rivera", email: "alex@ucsd.edu", password: "secret-one", createdAt: "2026-09-06T12:00:00.000Z",
    })));
    assert.equal(alex.state, "active");
    if (alex.state !== "active") return;
    const result = session.settlement.beginErasure(alex.token, { at: "2026-09-06T12:07:00.000Z" });
    assert.equal(result.state === "refused" && result.code, "PROFILE_LOGOUT_BLOCKED");
    assert.equal(readFileSync(join(root, "profiles", alex.profileId, "credentials", "protected.json"), "utf8").includes("secret-one"), false);
  });

  it("keeps another live session blocked until the actual logout source owner settles", async () => {
    const root = await temp();
    let busy = true;
    const activity = { hasUnquiescedWork: () => busy };
    const session = createProfileSession({ machineRoot: root, activity,   });
    const alex = await finishProfileOnboarding(session, session.signUp(withFixtureUcpath({
      firstName: "Alex", lastName: "Rivera", email: "alex@ucsd.edu", password: "secret-one", createdAt: "2026-09-06T12:00:00.000Z",
    })));
    assert.equal(alex.state, "active");
    if (alex.state !== "active") return;
    const blocked = session.settlement.beginErasure(alex.token, { at: "2026-09-06T12:06:00.000Z" });
    assert.equal(blocked.state, "cancelling");
    assert.ok(blocked.operationId, "Cancelling logout must return an operation ID");
    const restarted = createProfileSession({ machineRoot: root, activity,   });
    assert.notEqual(restarted.openInstallationPerson({ at: "2026-09-06T12:07:00.000Z" }).state, "active");
    assert.equal(restarted.settlement.resumeLogout(alex.profileId).state, "refused");
    busy = false;
    assert.equal(restarted.settlement.resumeLogout(blocked.operationId).state, "cancelling");
    assert.equal((await settleLogout(session, session.settlement.resumeLogout(blocked.operationId))).state, "signed-out");
    assert.equal(readFileSync(join(root, "profiles", alex.profileId, "credentials", "protected.json"), "utf8").includes("secret-one"), false);
  });

  it("rejects unknown and foreign logout tokens before touching current credentials", async () => {
    const root = await temp(), session = createProfileSession({ machineRoot: root });
    const alex = await finishProfileOnboarding(session, session.signUp(withFixtureUcpath({ firstName: "Alex", lastName: "Rivera", email: "alex@ucsd.edu", password: "secret-one", createdAt: "2026-09-06T12:00:00.000Z" })));
    assert.ok(alex.state === "active");
    const foreign = createProfileSession({ machineRoot: root });
    const path = join(root, "profiles", alex.profileId, "credentials", "protected.json"), before = readFileSync(path);
    for (const result of [session.settlement.beginErasure("unissued-token", { at: "2026-09-06T12:07:00.000Z" }), foreign.settlement.beginErasure(alex.token, { at: "2026-09-06T12:07:00.000Z" })]) {
      assert.equal(result.state === "refused" && result.code, "PROFILE_SESSION_STALE");
    }
    assert.deepEqual(readFileSync(path), before);
    machineAdmissions.get(root)?.release();
    assert.throws(() => session.settlement.beginErasure(alex.token, { at: "2026-09-06T12:07:00.000Z" }));
  });

  it("does not follow an operation symlink", async () => {
    const root = await temp();
    const session = createProfileSession({ machineRoot: root });
    const operations = join(root, "machine", "operations");
    mkdirSync(operations, { recursive: true, mode: 0o700 });
    const outside = join(root, "outside.json");
    writeFileSync(outside, "{\"password\":\"secret-one\"}\n", { mode: 0o600 });
    symlinkSync(outside, join(operations, "55555555-5555-4555-8555-555555555555.json"));
    assert.throws(() => session.settlement.resumeLogout("55555555-5555-4555-8555-555555555555"), /profile registry authority is unavailable/);
    assert.equal(readFileSync(outside, "utf8").includes("secret-one"), true);
  });

  it("holds the profile lock until the current operation finishes", async () => {
    const root = await temp();
    let nested = false;
    const nestedFailures: unknown[] = [];
    const session = createProfileSession({
      machineRoot: root,
      credentialHooks: {
        beforeRename: () => {
          if (nested) return;
          nested = true;
          try { session.signUp(withFixtureUcpath({
            firstName: "Sam", lastName: "Rivera", email: "sam@ucsd.edu", password: "secret-two", createdAt: "2026-09-06T12:00:00.000Z",
          })); } catch (error) { nestedFailures.push(error); }
        },
      },
    });
    const alex = await finishProfileOnboarding(session, session.signUp(withFixtureUcpath({
      firstName: "Alex", lastName: "Rivera", email: "alex@ucsd.edu", password: "secret-one", createdAt: "2026-09-06T12:00:00.000Z",
    })));
    assert.equal(alex.state, "active");
    assert.equal(nestedFailures.length, 1);
    assert.ok(nestedFailures[0] instanceof PrivateFileLockUnavailableError);
    const registry = JSON.parse(readFileSync(join(root, "machine", "profiles.json"), "utf8")) as { profiles: { firstName: string }[] };
    assert.equal(registry.profiles.length, 1);
    assert.equal(registry.profiles[0]?.firstName, "Alex");
  }, scaledMs(20_000));

  for (const record of ["malformed", "unknown"] as const) it(`retains a ${record} profile lock without sign-up effects`, async () => {
    const root = await temp();
    const machine = join(root, "machine");
    const session = createProfileSession({ machineRoot: root });
    const path = join(machine, ".profile-ops.lock");
    const bytes = Buffer.from(record === "malformed" ? "{malformed" : JSON.stringify({ nonce: "11111111-1111-4111-8111-111111111111", unknown: true }));
    writeFileSync(path, bytes, { mode: 0o600, flag: "wx" });
    const before = fs.readdirSync(root, { recursive: true }).map(name => {
      const path = join(root, String(name)), info = fs.lstatSync(path);
      return { path, inode: info.ino, bytes: info.isFile() ? readFileSync(path) : null };
    });
    const keys = FakeKeyringEntry.snapshot();
    assert.throws(() => session.signUp(withFixtureUcpath({
      firstName: "Alex", lastName: "Rivera", email: "alex@ucsd.edu", password: "secret-one", createdAt: "2026-09-06T12:00:00.000Z",
    })), PrivateFileLockUnavailableError);
    assert.deepEqual(readFileSync(path), bytes);
    assert.deepEqual(fs.readdirSync(root, { recursive: true }).map(name => {
      const path = join(root, String(name)), info = fs.lstatSync(path);
      return { path, inode: info.ino, bytes: info.isFile() ? readFileSync(path) : null };
    }), before);
    assert.deepEqual(FakeKeyringEntry.snapshot(), keys);
  });
});

describe("durable profile authority regressions", () => {
  const fields = { firstName: "Alex", lastName: "Rivera", email: "alex@ucsd.edu", password: "secret-one", createdAt: "2026-09-06T12:00:00.000Z" };
  const at = "2026-09-06T12:07:00.000Z";
  it("advances activation after restart and revokes the independent old instance", async () => {
    const root = await temp();
    const first = createProfileSession({ machineRoot: root });
    const a = await finishProfileOnboarding(first, first.signUp(withFixtureUcpath(fields)));
    assert.equal(a.state, "active"); if (a.state !== "active") return;
    assert.equal(existsSync(join(root, "profiles", a.profileId, "state.db")), true);
    const restarted = createProfileSession({ machineRoot: root });
    const b = restarted.openInstallationPerson({ at });
    assert.equal(b.state, "active"); if (b.state !== "active") return;
    assert.ok(b.epoch > a.epoch);
    assert.deepEqual(restarted.prepareCurrentStorage(b.token), { state: "available", profileId: b.profileId, epoch: b.epoch });
    const oldStorage = first.prepareCurrentStorage(a.token);
    assert.equal(oldStorage.state, "refused");
    assert.equal(oldStorage.code, "PROFILE_SESSION_STALE");
    const stale = first.readFile(a.token, "state.db");
    assert.equal("state" in stale && stale.state, "refused");
    assert.ok(restarted.readFile(b.token, "state.db") instanceof Uint8Array);
  });
  it("refuses a second sign-up before publishing credentials or selection", async () => {
    const root = await temp();
    const first = createProfileSession({ machineRoot: root });
    assert.equal((await finishProfileOnboarding(first, first.signUp(withFixtureUcpath(fields)))).state, "active");
    const second = createProfileSession({ machineRoot: root });
    assert.equal((await finishProfileOnboarding(second, second.signUp(withFixtureUcpath({ ...fields, firstName: "Sam", email: "sam@ucsd.edu" })))).state, "refused");
    const registry = JSON.parse(readFileSync(join(root, "machine", "profiles.json"), "utf8")) as { profiles: unknown[] };
    assert.equal(registry.profiles.length, 1);
  });
  it("revokes an independent token before cancellation callback or erasure", async () => {
    const root = await temp();
    const first = createProfileSession({ machineRoot: root });
    const a = await finishProfileOnboarding(first, first.signUp(withFixtureUcpath(fields)));
    assert.equal(a.state, "active"); if (a.state !== "active") return;
    assert.equal(existsSync(join(root, "profiles", a.profileId, "state.db")), true);
    let currentToken = "";
    const second = createProfileSession({ machineRoot: root, activity: {
      hasUnquiescedWork: () => true,
      requestCancellation: () => {
        const local = second.readFile(currentToken, "state.db");
        assert.equal("state" in local && local.state, "refused");
        const stale = first.readFile(a.token, "state.db");
        assert.equal("state" in stale && stale.state, "refused");
      },
    } });
    const b = second.openInstallationPerson({ at });
    assert.equal(b.state, "active"); if (b.state !== "active") return;
    currentToken = b.token;
    assert.equal(second.settlement.beginErasure(b.token, { at }).state, "cancelling");
    const stale = second.readFile(b.token, "state.db");
    assert.equal("state" in stale && stale.state, "refused");
  });
});


it("captures and freshly revalidates each independent authority constituent on the same admitted setup", async () => {
  const root = await temp();
  const issuedChildren: RuntimeAdmission[] = [];
  let account: ChatGptAccountAuthority = { revision: 1, attemptGeneration: 0, availability: "available" };
  const record = initialSettingsFileRecord();
  let settings: SettingsRuntimeSnapshot = { record, runtimeStatus: { state: "current", identity: settingsRuntimeIdentity(record, "a".repeat(64)) } };
  const session = createProfileSession({ machineRoot: root, activity: { hasUnquiescedWork: () => false },
    account: { readAuthority: async child => { assert.ok(child); issuedChildren.push(child); return { ...account }; }, revalidateAuthority: captured => JSON.stringify(captured) === JSON.stringify(account) },
    settings: { read: () => structuredClone(settings) },
  });
  const active = await finishProfileOnboarding(session, session.signUp(withFixtureUcpath({ firstName: "Alex", lastName: "Rivera", email: "alex@ucsd.edu", password: "secret-one", createdAt: "2026-09-06T12:00:00.000Z" })));
  assert.equal(active.state, "active"); if (active.state !== "active") return;
  let captured = await session.readCurrentAuthority(active.token);
  assert.equal(captured.state, "available"); if (captured.state !== "available") return;
  assert.equal((await session.revalidateAuthority(active.token, captured.snapshot)).state, "available");
  assert.equal((await session.revalidateAuthority(active.token, { ...captured.snapshot })).state, "refused");
  const mutations = [
    () => { account = { ...account, revision: 2 }; },
    () => { account = { ...account, attemptGeneration: 1 }; },
    () => { settings = { ...settings, record: { ...settings.record, revision: PositiveIntSchema.parse(2) } }; },
    () => { settings = { ...settings, record: { ...settings.record, settingsFingerprint: FingerprintSchema.parse("b".repeat(64)) } }; },
    ...["settingsRevision", "settingsFingerprint", "configFingerprint"].map(key => () => {
      assert.equal(settings.runtimeStatus.state, "current"); if (settings.runtimeStatus.state !== "current") return;
      settings = { ...settings, runtimeStatus: { state: "current", identity: { ...settings.runtimeStatus.identity, [key]: key === "settingsRevision" ? 2 : "c".repeat(64) } } };
    }),
    () => {
      const machine = machineAdmissions.get(root); assert.ok(machine);
      const child = machine.profiles.admitProfile(active.profileId);
      const store = createCredentialStore({ admission: child, stateRoot: child.stateRoot,  });
      assert.equal(store.apply(ProtectedSettingsApplyInputSchema.parse({ commandId: "23232323-2323-4323-8323-232323232323", writeId: "24242424-2424-4424-8424-242424242424", commandFingerprint: "d".repeat(64), expectedRevision: store.read().revision,
        protectedSchemaHash: PROTECTED_SETTINGS_SCHEMA_HASH, updatedAt: "2026-09-06T12:02:00.000Z", entries: { sharepointOnboardingRosterUrl: { set: "https://example.test/changed-roster" } } })).state, "applied");
    },
  ];
  for (const mutate of mutations) {
    const prior: Awaited<ReturnType<typeof session.readCurrentAuthority>> = captured; assert.equal(prior.state, "available"); if (prior.state !== "available") return;
    mutate();
    assert.equal((await session.revalidateAuthority(active.token, prior.snapshot)).state, "refused");
    captured = await session.readCurrentAuthority(active.token);
    assert.equal(captured.state, "available"); if (captured.state !== "available") return;
    assert.equal((await session.revalidateAuthority(active.token, captured.snapshot)).state, "available");
  }
  assert.equal(captured.state, "available"); if (captured.state !== "available") return;
  account = { ...account, availability: "signed-out" };
  assert.equal((await session.revalidateAuthority(active.token, captured.snapshot)).state, "refused");
  assert.equal((await session.readCurrentAuthority(active.token)).state, "refused");
  account = { ...account, availability: "available" };
  const fresh = await session.readCurrentAuthority(active.token); assert.equal(fresh.state, "available");
  const priorChild = issuedChildren.at(-1); assert.ok(priorChild);
  priorChild.assertProfileRuntime();
  const next = session.openInstallationPerson({ at: "2026-09-06T12:04:00.000Z" });
  assert.equal(next.state, "active"); if (next.state !== "active") return;
  assert.ok(next.epoch > active.epoch);
  assert.throws(() => priorChild.assertProfileRuntime(), /released admission/);
  assert.equal(machineAdmissions.get(root)?.readProfileRegistry().sessionGeneration, next.epoch);
  assert.equal((await session.readCurrentAuthority(active.token)).state, "refused");
  assert.equal((await session.readCurrentAuthority(next.token)).state, "available");
  const currentChild = issuedChildren.at(-1); assert.ok(currentChild);
  assert.notEqual(currentChild, priorChild);
  currentChild.assertProfileRuntime();
  assert.equal(currentChild.profileBinding.profileId, next.profileId);
});

it("rechecks profile revocation and settings changes across account awaits", async () => {
  const root = await temp();
  let settle!: () => void;
  let gate = Promise.resolve();
  const account: ChatGptAccountAuthority = { revision: 1, attemptGeneration: 0, availability: "available" };
  const record = initialSettingsFileRecord();
  let settings: SettingsRuntimeSnapshot = { record, runtimeStatus: { state: "current", identity: settingsRuntimeIdentity(record, "a".repeat(64)) } };
  const session = createProfileSession({ machineRoot: root, settings: { read: () => structuredClone(settings) },
    account: { readAuthority: async () => { await gate; return account; }, revalidateAuthority: () => true },
    activity: { hasUnquiescedWork: () => false },
  });
  const active = await finishProfileOnboarding(session, session.signUp(withFixtureUcpath({ firstName: "Alex", lastName: "Rivera", email: "alex@ucsd.edu", password: "secret-one", createdAt: "2026-09-06T12:00:00.000Z" })));
  assert.equal(active.state, "active"); if (active.state !== "active") return;
  assert.equal((await session.readCurrentAuthority(active.token)).state, "available");
  gate = new Promise<void>(resolve => { settle = resolve; });
  const reading = session.readCurrentAuthority(active.token);
  settings = { ...settings, record: { ...record, revision: PositiveIntSchema.parse(2) } };
  settle(); assert.equal((await reading).state, "refused");
  assert.equal((await session.readCurrentAuthority(active.token)).state, "available");
  gate = new Promise<void>(resolve => { settle = resolve; });
  const revoking = session.readCurrentAuthority(active.token);
  assert.equal((await settleLogout(session, session.settlement.beginErasure(active.token, { at: "2026-09-06T12:06:00.000Z" }))).state, "signed-out");
  settle(); assert.equal((await revoking).state, "refused");
});

it("refuses missing or corrupt established selection and foreign or released admissions", async () => {
  const root = await temp();
  const admission = machineAdmissions.get(root); assert.ok(admission);
  const foreign = await temp(), foreignAdmission = machineAdmissions.get(foreign); assert.ok(foreignAdmission);
  assert.throws(() => realCreateProfileSession({ machineRoot: root, admission: foreignAdmission }));
  const session = createProfileSession({ machineRoot: root });
  const active = await finishProfileOnboarding(session, session.signUp(withFixtureUcpath({ firstName: "Alex", lastName: "Rivera", email: "alex@ucsd.edu", password: "secret-one", createdAt: "2026-09-06T12:00:00.000Z" })));
  assert.equal(active.state, "active"); if (active.state !== "active") return;
  const path = join(root, "machine", "profiles.json");
  const current = readFileSync(path);
  rmSync(path);
  const missing = session.readFile(active.token, "absent");
  assert.equal("state" in missing && missing.state, "refused");
  assert.throws(() => createProfileSession({ machineRoot: root }), /profile registry authority is unavailable/);
  writeFileSync(path, "{}", { mode: 0o600 });
  const corrupt = session.readFile(active.token, "absent");
  assert.equal("state" in corrupt && corrupt.state, "refused");
  writeFileSync(path, current, { mode: 0o600 });
  admission.release();
  assert.throws(() => realCreateProfileSession({ machineRoot: root, admission }), /released admission/);
});


it("allocates distinct durable activation generations under cross-process exclusion", async () => {
  const root = await temp();
  const session = createProfileSession({ machineRoot: root });
  const fields = { firstName: "Alex", lastName: "Rivera", email: "alex@ucsd.edu", password: "secret-one", createdAt: "2026-09-06T12:00:00.000Z" };
  const first = await finishProfileOnboarding(session, session.signUp(withFixtureUcpath(fields))); assert.equal(first.state, "active"); if (first.state !== "active") return;
  const phases = ["admit", "session-create", "activate", "close"] as const;
  const errorNames = ["Error", "TypeError", "RangeError", "AggregateError", "ZodError", "ProfileRegistryAuthorityError",
    "ProfileSessionRefusedError", "CredentialStoreCommitUncertainError", "CredentialKeyCustodyError",
    "PrivateFileLockUnavailableError", "RuntimeLifetimeLockReleasedError", "AuthoritySourceClosureUnprovedError", "unclassified"] as const;
  const reasons = ["profile-registry-publication-busy", "profile-registry-observation-changed", "profile-registry-continuity-mismatch",
    "profile-storage-claim-unavailable", "profile-storage-claim-changed", "unclassified"] as const;
  const codeSchema = z.string().refine(value => value === "unclassified" || Object.hasOwn(ERROR_CATALOG, value));
  const causeSchema = z.strictObject({ name: z.enum(errorNames), code: codeSchema, reason: z.enum(reasons) });
  const diagnosticSchema = z.strictObject({ state: z.literal("diagnostic"), phase: z.enum(phases),
    causes: z.array(causeSchema).min(1).max(6), cleanup: z.array(causeSchema).min(1).max(6).optional() });
  const source = `
    import { createProfileSession } from ${JSON.stringify(new URL("../../../src/backend/profiles/profile-session.ts", import.meta.url).href)};
    import { acquireSharedRuntimeAdmission } from ${JSON.stringify(new URL("../../../src/backend/storage/admission/admission.ts", import.meta.url).href)};
    import { WorkerRuntimeLifetimeLock } from ${JSON.stringify(new URL("../../../src/backend/storage/admission/lifetime-lock.ts", import.meta.url).href)};
    import { resolve } from 'node:path';
    const { createInterface } = await import('node:readline');
    const lines = createInterface({ input: process.stdin })[Symbol.asyncIterator]();
    const firstLine = await lines.next();
    const { root, fields } = JSON.parse(firstLine.value);
    const lifetime = await WorkerRuntimeLifetimeLock.receive(Number(process.argv[1]), () => process.exit(1));
    const errorNames = ${JSON.stringify(errorNames)}, codes = ${JSON.stringify(Object.keys(ERROR_CATALOG))}, reasons = ${JSON.stringify(reasons)};
    const describe = error => {
      const causes = [];
      let current = error;
      for (let depth = 0; depth < 6; depth++) {
        causes.push({ name: current instanceof Error && errorNames.includes(current.name) ? current.name : 'unclassified',
          code: current instanceof Error && codes.includes(current.code) ? current.code : 'unclassified',
          reason: current instanceof Error ? reasons.find(value => current.message.includes(value)) ?? 'unclassified' : 'unclassified' });
        if (!(current instanceof Error) || current.cause === undefined) break;
        current = current.cause;
      }
      return causes;
    };
    let admission, session, output, diagnostic, phase = 'admit';
    try {
      admission = acquireSharedRuntimeAdmission(resolve(root, "../.."), lifetime);
      phase = 'session-create';
      session = createProfileSession({ machineRoot: root, admission });
      process.stdout.write('ready\\n');
      const activation = await lines.next();
      if (activation.value !== 'activate') throw new Error('activation-barrier-invalid');
      phase = 'activate';
      const signed = session.openInstallationPerson({ at: '2026-09-06T12:03:00.000Z' });
      output = { state: signed.state, ...(signed.state === 'active' ? { epoch: signed.epoch } : {}) };
    } catch (error) {
      diagnostic = { state: 'diagnostic', phase, causes: describe(error) };
      process.exitCode = 1;
    } finally {
      try { await session?.closeOnboarding(); session?.close(); admission?.release(); process.stdin.destroy(); }
      catch (error) {
        if (diagnostic === undefined) diagnostic = { state: 'diagnostic', phase: 'close', causes: describe(error) };
        else diagnostic.cleanup = describe(error);
        process.exitCode = 1;
      }
      process.stdout.write(JSON.stringify(diagnostic ?? output), () => process.exit());
    }
  `;
  const controller = machineAdmissions.get(root);
  assert.ok(controller);
  const lifetime = controller.lifetime;
  if (!(lifetime instanceof RuntimeLifetimeLock)) throw new Error("fixture-root-lifetime-required");
  const activate = () => {
    let readyResolve: (() => void) | undefined, readyReject: ((error: Error) => void) | undefined;
    const ready = new Promise<void>((resolve, reject) => { readyResolve = resolve; readyReject = reject; });
    const child = spawn(process.execPath, ["--import", testProcessImport(), "--input-type=module", "-e", source, String(lifetime.port)], { stdio: ["pipe", "pipe", "pipe", "ipc"] });
    const input = child.stdin;
    assert.ok(input && child.stdout && child.stderr);
    let stdout = "";
    child.stdout.on("data", bytes => {
      stdout += String(bytes);
      if (stdout.startsWith("ready\n")) { stdout = stdout.slice(6); readyResolve?.(); }
    });
    child.stderr.resume();
    const result = new Promise<number>((resolve, reject) => {
      child.once("error", error => { readyReject?.(error); reject(error); });
      child.once("close", code => {
        try {
          if (code !== 0) {
            const diagnostic = diagnosticSchema.parse(JSON.parse(stdout));
            throw new Error(`profile activation diagnostic: ${JSON.stringify(diagnostic)}`);
          }
          assert.equal(code, 0);
          resolve(z.strictObject({ state: z.literal("active"), epoch: z.number().int().positive() }).parse(JSON.parse(stdout)).epoch);
        } catch (error) {
          const failure = error instanceof Error ? error : new Error("profile activation worker failed");
          readyReject?.(failure); reject(failure);
        }
      });
    });
    input.write(`${JSON.stringify({ root, fields })}\n`);
    void (async () => { await lifetime.share(child); })().catch(error => {
      child.kill("SIGKILL"); readyReject?.(error instanceof Error ? error : new Error("fixture lifetime transfer failed", { cause: error }));
    });
    void result.catch(() => undefined);
    return { ready, result, go: () => input.end("activate\n") };
  };
  const firstChild = activate();
  await firstChild.ready;
  const secondChild = activate();
  await secondChild.ready;
  const children = [firstChild, secondChild];
  for (const child of children) child.go();
  const epochs = await Promise.all(children.map(child => child.result));
  assert.deepEqual(epochs.sort((a, b) => a - b), [first.epoch + 1, first.epoch + 2]);
  const stale = session.readFile(first.token, "absent"); assert.equal("state" in stale && stale.state, "refused");
});


it("quarantines a version-one registry and refuses missing established version evidence", async () => {
  const root = await temp();
  mkdirSync(join(root, "machine"), { mode: 0o700, recursive: true });
  const path = join(root, "machine", "profiles.json");
  const session = createProfileSession({ machineRoot: root });
  const active = await finishProfileOnboarding(session, session.signUp(withFixtureUcpath({ firstName: "Alex", lastName: "Rivera", email: "alex@ucsd.edu", password: "secret-one", createdAt: "2026-09-06T12:00:00.000Z" })));
  assert.equal(active.state, "active"); if (active.state !== "active") return;
  const current = readFileSync(path);
  const rows = (JSON.parse(current.toString()) as { profiles: unknown[] }).profiles;
  writeFileSync(path, JSON.stringify({ schemaVersion: 1, profiles: rows }), { mode: 0o600 });
  assert.throws(() => createProfileSession({ machineRoot: root }), /profile registry authority is unavailable/);
  const stale = session.readFile(active.token, "absent"); assert.equal("state" in stale && stale.state, "refused");
  writeFileSync(path, current, { mode: 0o600 });
  rmSync(join(root, "machine", "profile-registry-version.json"));
  assert.throws(() => createProfileSession({ machineRoot: root }), /profile registry authority is unavailable/);
});


it("keeps authority unavailable without account and Settings sources", async () => {
  const session = createProfileSession({ machineRoot: await temp() });
  assert.equal((await session.readCurrentAuthority("unissued")).state, "refused");
  const active = await finishProfileOnboarding(session, session.signUp(withFixtureUcpath({ firstName: "Alex", lastName: "Rivera", email: "alex@ucsd.edu", password: "secret-one", createdAt: "2026-09-06T12:00:00.000Z" })));
  assert.equal(active.state, "active"); if (active.state !== "active") return;
  const source = await session.readCurrentAuthority(active.token);
  assert.equal(source.state, "refused"); if (source.state === "refused") assert.equal(source.code, "PROFILE_AUTHORITY_UNAVAILABLE");
});


it("joins the real token-free account source with the exact admitted profile root without OAuth", async () => {
  const root = await temp();
  const record = initialSettingsFileRecord();
  const settings: SettingsRuntimeSnapshot = { record, runtimeStatus: { state: "current", identity: settingsRuntimeIdentity(record, "a".repeat(64)) } };
  const session = createProfileSession({ machineRoot: root, settings: { read: () => settings }, account: {
    readAuthority: admission => account.readAuthority(admission),
    revalidateAuthority: (captured, admission) => account.revalidateAuthority(captured, admission),
  } });
  const active = await finishProfileOnboarding(session, session.signUp(withFixtureUcpath({ firstName: "Alex", lastName: "Rivera", email: "alex@ucsd.edu", password: "secret-one", createdAt: "2026-09-06T12:00:00.000Z" })));
  assert.equal(active.state, "active"); if (active.state !== "active") return;
  const stateRoot = join(root, "profiles", active.profileId);
  const machine = machineAdmissions.get(root); assert.ok(machine);
  const admission = machine.profiles.admitProfile(active.profileId);
  let calls = 0;
  const clock = manualClock(new Date("2026-09-06T12:00:00.000Z"));
  const account = createChatGptAccountService({ admission, stateRoot, clock, fetch: async () => { calls++; throw new Error("unexpected transport"); } });
  try {
    const repository = createChatGptCredentialRepository({ admission, stateRoot });
    await repository.withLock(async transaction => transaction.replace({ schemaVersion: 1, revision: 1,
      hostId: "urn:uuid:11111111-1111-4111-8111-111111111111", clientId: "oaiapp_fixture",
      registration: { subject: "fixture", name: "Fixture", email: "fixture@ucsd.edu" },
      session: { accessToken: "fixture-access", refreshToken: null, idToken: "fixture-id", expiresAt: IsoInstantSchema.parse("2026-09-06T13:00:00.000Z"),
        earliestRefreshAt: null, scopes: ["offline_access", "resource.invoke", "chatgpt.tokens.use.direct"], usePlan: true, usage: "available" },
    }, null));
    const captured = await session.readCurrentAuthority(active.token);
    assert.equal(captured.state, "available"); if (captured.state !== "available") return;
    assert.equal((await session.revalidateAuthority(active.token, captured.snapshot)).state, "available");
    await account.close();
    assert.equal((await session.revalidateAuthority(active.token, captured.snapshot)).state, "refused");
    assert.equal(calls, 0);
  } finally { await account.close(); admission.release(); }
});


it("checks independently changed durable selection, generation and lifecycle before file preparation", async () => {
  const root = await temp();
  const session = createProfileSession({ machineRoot: root });
  const fields = { firstName: "Alex", lastName: "Rivera", email: "alex@ucsd.edu", password: "secret-one", createdAt: "2026-09-06T12:00:00.000Z" };
  assert.equal((await finishProfileOnboarding(session, session.signUp(withFixtureUcpath(fields)))).state, "active");
  const mutations: ((document: ProfileRegistryDocument) => ProfileRegistryDocument)[] = [
    document => ({ ...document, activeProfileId: null }),
    document => ({ ...document, sessionGeneration: document.sessionGeneration + 1 }),
    document => ({ ...document, profiles: document.profiles.map(row => ({ ...row, lifecycle: "cancelling" })) }),
  ];
  for (const mutate of mutations) {
    const active = session.openInstallationPerson({ at: "2026-09-06T12:02:00.000Z" });
    assert.equal(active.state, "active"); if (active.state !== "active") return;
    const path = join(root, "machine", "profiles.json"), before = readFileSync(path);
    const protectedPath = join(root, "profiles", active.profileId, "credentials", "protected.json");
    const credentials = readFileSync(protectedPath);
    const machine = machineAdmissions.get(root); assert.ok(machine);
    const prior = ProfileRegistryDocumentSchema.parse(JSON.parse(before.toString()));
    machine.machine.publishProfileRegistry(prior, advanceProfileRegistryDocument(prior, mutate(prior)));
    const stale = session.readFile(active.token, "absent");
    assert.equal("state" in stale && stale.state === "refused" && stale.code, "PROFILE_SESSION_STALE");
    assert.deepEqual(readFileSync(protectedPath), credentials);
    const changed = machine.readProfileRegistry();
    machine.machine.publishProfileRegistry(changed, advanceProfileRegistryDocument(changed, { ...prior, sessionGeneration: changed.sessionGeneration }));
  }
});

it("rechecks a registry proof after another async context publishes", async () => {
  const f = await createBoundProfileFixture();
  try {
    const profileId = f.admission.profileBinding.profileId;
    const registry = createProfileRegistry(f.machine);
    let entered: () => void = () => undefined, resume: () => void = () => undefined;
    const started = new Promise<void>(resolve => { entered = resolve; });
    const held = new Promise<void>(resolve => { resume = resolve; });
    const initials = "NX";
    const reader = withOperationProof(async () => {
      assert.notEqual(registry.read().profiles.find(row => row.profileId === profileId)?.initials, initials);
      entered();
      await held;
      assert.equal(registry.read().profiles.find(row => row.profileId === profileId)?.initials, initials);
    });
    const writer = (async () => {
      await started;
      try { registry.update(profileId, { initials }); }
      finally { resume(); }
    })();
    await Promise.all([reader, writer]);
  } finally { await f.close(); }
});
