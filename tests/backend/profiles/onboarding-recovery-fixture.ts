import { captureProfileCredentialFixture, installPredecessorProfileCredentials } from "../../support/helpers/predecessor-profile-credentials.js";
import { StartupCrashRecoveryRefusedError } from "../../../src/backend/runs/lifecycle/startup-crash-recovery.js";
import { ProfileRestoreBrowserCustodyUnprovedError } from "../../../src/backend/storage/maintenance/profile-inventory.js";
import { StorageMaintenanceCustodyUnavailableError } from "../../../src/backend/storage/maintenance/custody-availability.js";
import { authenticateDocument } from "../../../src/backend/storage/configuration/credential-store.js";
import { STOPPED_PROTECTED_SETTINGS_SCHEMA_HASH } from "../../../src/backend/storage/configuration/protected-settings-upgrade.js";
import assert from "node:assert/strict";
import type { RuntimeLifetimeLock } from "../../../src/backend/storage/admission/lifetime-lock.js";
import { once } from "node:events";
import nativeFs, { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { randomBytes, generateKeyPairSync, randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { vi } from "vitest";
import { z } from "zod";
import { runtimeLifetimeLock } from "../../support/helpers/backend/runtime-lifetime.js";
import { signUpWithLegacyOperation } from "../../support/helpers/backend/profile-session-world.js";
import { ProfileRegistryDocumentSchema, ProfileVerifierDocumentSchema, SignUpOperationSchema } from "../../../src/models/profiles/profile.js";
import { acquireEntrypointAdmission } from "../../../src/backend/storage/admission/bootstrap-admission.js";
import { composeProfileRuntime } from "../../../src/backend/app/composition/profile-runtime.js";
import { initializeRegisteredPersonStores } from "../../../src/backend/app/composition/startup-person-stores.js";
import { rebuildRuntimeIsolation } from "../../../src/backend/app/config/runtime-isolation.js";
import type { ProfileOnboardingDuoProvider } from "../../../src/backend/profiles/onboarding-duo.js";
import { createCanonicalCredentials } from "../../../src/backend/storage/configuration/canonical-credential-store.js";
import { systemClock } from "../../../src/rules/time/clock.js";
import { createBrowserRoots } from "../../../src/backend/storage/browser-roots.js";

function ownedBrowserExited(pid:number):boolean {
  try{process.kill(pid,0);return false;}
  catch(error){if(error instanceof Error&&"code" in error&&error.code==="ESRCH")return true;throw error;}
}
export async function requireOwnedBrowserExit(pid:number){
  await vi.waitFor(()=>assert.equal(ownedBrowserExited(pid),true,"owned fixture Chromium must exit"),{timeout:1000,interval:10});
}
export async function closeOrphanWorker(worker: Parameters<RuntimeLifetimeLock["share"]>[0], browserPid: number | undefined) {
  if(worker.exitCode===null&&worker.signalCode===null){const exited=once(worker,"close");worker.send("stop");await exited;}
  if(browserPid===undefined)throw new Error("native-orphan-browser-exit-identity-unproved");
  await requireOwnedBrowserExit(browserPid);
}

export async function privateDraftFixture(onboardingDuo?: ProfileOnboardingDuoProvider, legacy: boolean | "no-login" = false, clock = systemClock) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "draft-duo-recovery-")));
  for (const name of ["package.json", "package-lock.json"]) copyFileSync(name, join(root, name));
  const lifetime = await runtimeLifetimeLock();
  const machine = acquireEntrypointAdmission(root, "exclusive", lifetime), processLockRoot = join(root, rebuildRuntimeIsolation.processLockRoot);
  mkdirSync(processLockRoot, { recursive: true, mode: 0o700 });
  const profile = composeProfileRuntime({ admission: machine,  hostFacts: { primaryDisplay: null }, clock,
    ...(onboardingDuo === undefined ? {} : { onboardingDuo }) });
  const fields = { firstName: "Recovery", lastName: "Fixture", email: "draft-recovery@ucsd.edu",
    password: "disposable-draft-recovery", createdAt: clock.now().toISOString() };
  const identity = legacy === "no-login" ? { firstName: fields.firstName, lastName: fields.lastName, createdAt: fields.createdAt } : fields;
  const signup = { ...identity, ucpathUsername: "draft-recovery-sso@ucsd.edu", ucpathPassword: "disposable-draft-ucpath" };
  const draft = legacy === true ? signUpWithLegacyOperation(machine.stateRoot, profile.storage.session, fields) : profile.storage.session.signUp(signup);
  if (draft.state !== "onboarding") throw new Error("fixture genuine draft required");
  return { root, lifetime, machine, machineRoot: machine.stateRoot, profile, draft, processLockRoot };
}

export function retainDraftBrowserDirectory(f: Awaited<ReturnType<typeof privateDraftFixture>>, operationId = f.draft.operationId) {
  const operation = SignUpOperationSchema.parse(JSON.parse(readFileSync(join(f.machine.stateRoot, "machine", "operations", `${operationId}.json`), "utf8")));
  assert.ok(operation.onboarding);
  const root = join(f.machine.stateRoot, "browsers", "onboarding");
  const allocated = createBrowserRoots(f.machine).beginSignupLaunch({ profileId: operation.profileId, profileRoot: root, credentialFingerprint: null,
    owner: { kind: "signup", operationId, accountId: operation.onboarding.accountId, providerGeneration: operation.onboarding.generation } });
  const profileDirectory = allocated.input.profileDirectory;
  mkdirSync(profileDirectory, { recursive: true, mode: 0o700 });
}

export async function readyFixture(legacy = false) {
  let active = false, starts = 0, cancels = 0, browserCloses = 0;
  const remoteEnrollments: string[] = [];
  const provider: ProfileOnboardingDuoProvider = {
    async showBrowser(owner) { owner.assertCurrent(); },
    async openPortal(owner) { owner.assertCurrent(); },
    async stop() {},
    async closeBrowser() { browserCloses++; return { state: "closed" }; },
    async start(_attempt, bind, _reportFailure) {
      assert.equal(active, false); active = true; starts++;
      const capability = await bind({ contextId: randomBytes(16).toString("hex"), tabId: 1,
        origin: "https://fixture.duosecurity.com", rpId: "duosecurity.com" });
      const credentialId = randomUUID(); remoteEnrollments.push(credentialId);
      const pair = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
      await capability.persistPending({ credentialId, privateKeyPkcs8: pair.privateKey.export({ type: "pkcs8", format: "der" }).toString("base64"),
        publicKeySpki: pair.publicKey.export({ type: "spki", format: "der" }).toString("base64"),
        transport: "usb", isResidentCredential: false, createdAt: new Date().toISOString() });
      await capability.recordCeremony({ credentialId, requestId: randomUUID() });
    },
    async cancel() { active = false; cancels++; return { state: "closed" }; },
  };
  const f = await privateDraftFixture(provider, legacy);
  const pending = await f.profile.storage.session.startOnboardingDuo(f.draft.token, f.draft.operationId, "key");
  const attemptId = pending.methods.key.attemptId; assert.ok(attemptId);
  f.profile.storage.session.confirmOnboardingDuo({ token: f.draft.token, operationId: f.draft.operationId, method: "key", attemptId });
  assert.equal(f.profile.storage.session.readOnboarding(f.draft.token, f.draft.operationId).step, "ready");
  assert.equal(f.machine.readProfileRegistry().profiles.length, 0);
  assert.equal(ProfileVerifierDocumentSchema.parse(JSON.parse(readFileSync(join(f.machine.stateRoot, "machine", "profile-verifiers.json"), "utf8"))).profiles.length, 0);
  const owner = f.machine.profiles.admitProfile(f.draft.profileId);
  let credentialFixture: ReturnType<typeof captureProfileCredentialFixture>;
  try { credentialFixture = captureProfileCredentialFixture(owner); } finally { owner.release(); }
  return { ...f, credentialFixture, remoteEnrollments, providerCounts: () => ({ starts, cancels, browserCloses, active }) };
}

export function installPredecessorRegistration(f: Awaited<ReturnType<typeof readyFixture>>, draft = f.draft) {
  const operation = SignUpOperationSchema.parse(JSON.parse(readFileSync(join(f.machineRoot, "machine", "operations", `${draft.operationId}.json`), "utf8")));
  let source = f.credentialFixture;
  if (draft.profileId !== f.draft.profileId) {
    const owner = f.machine.profiles.admitProfile(draft.profileId);
    try { source = captureProfileCredentialFixture(owner); } finally { owner.release(); }
  }
  assert.ok(operation.firstName !== undefined && operation.lastName !== undefined);
  installPredecessorProfileCredentials(source, `${operation.firstName.charAt(0)}${operation.lastName.charAt(0)}`.toUpperCase());
}

type FinishBoundary = "phase" | "intent" | "verifier" | "registry" | "continuity" | "unlink" | "operation-consume";

function assertPublication(
  { intentPath, verifierPath, registryPath }: { intentPath: string; verifierPath: string; registryPath: string },
  boundary: "verifier" | "registry",
  legacy: boolean,
) {
  const persisted = z.looseObject({ operation: SignUpOperationSchema, document: ProfileRegistryDocumentSchema, verifiers: ProfileVerifierDocumentSchema })
    .parse(JSON.parse(readFileSync(intentPath, "utf8")));
  assert.equal(persisted.operation.relay === undefined, legacy);
  assert.equal(persisted.document.profiles[0]?.relayEmail, legacy ? undefined : "draft-recovery@ucsd.edu");
  assert.deepEqual(ProfileVerifierDocumentSchema.parse(JSON.parse(readFileSync(verifierPath, "utf8"))), persisted.verifiers);
  assert.equal(ProfileRegistryDocumentSchema.parse(JSON.parse(readFileSync(registryPath, "utf8"))).profiles.length, boundary === "registry" ? 1 : 0);
}

async function interruptFinish(boundary: FinishBoundary, predecessor: boolean, legacy: boolean) {
  const f = await readyFixture(legacy), operationPath = join(f.machine.stateRoot, "machine", "operations", `${f.draft.operationId}.json`);
  const verifierPath = join(f.machine.stateRoot, "machine", "profile-verifiers.json"), registryPath = join(f.machine.stateRoot, "machine", "profiles.json");
  const intentPath = join(f.root, ".tracker", "control", "profile-publication.json"), continuityPath = join(f.root, ".tracker", "control", "profile-registry.json");
  const rename = nativeFs.renameSync, unlink = nativeFs.unlinkSync, failure = new Error("fixture Finish boundary");
  let fired = false, finishId: string | undefined;
  let interruptedBoundary = predecessor ? "phase" : boundary;
  const interruptRename: typeof nativeFs.renameSync = (source, destination) => {
    rename(source, destination);
    const target = String(destination), op = existsSync(operationPath) ? JSON.parse(readFileSync(operationPath, "utf8")) as { phase: string; onboarding?: { finish?: { finishId: string } } } : undefined;
    const intent = existsSync(intentPath) ? JSON.parse(readFileSync(intentPath, "utf8")) as { kind: string } : undefined;
    if (op?.onboarding?.finish !== undefined) finishId = op.onboarding.finish.finishId;
    const publicationTargets = { intent: intentPath, verifier: verifierPath, registry: registryPath, continuity: continuityPath };
    const hit = interruptedBoundary === "phase"
      ? target === operationPath && op?.phase === "publishing"
      : intent?.kind === "onboarding-finish" && Object.entries(publicationTargets).some(([step, path]) => step === interruptedBoundary && path === target);
    if (!fired && hit) { fired = true; throw failure; }
  };
  const renameSpy = vi.spyOn(nativeFs, "renameSync").mockImplementation(interruptRename);
  const unlinkSpy = vi.spyOn(nativeFs, "unlinkSync").mockImplementation(path => {
    const target = String(path), intent = existsSync(intentPath) ? JSON.parse(readFileSync(intentPath, "utf8")) as { kind: string } : undefined;
    if (!fired && boundary === "unlink" && target === intentPath && intent?.kind === "onboarding-finish") { fired = true; throw failure; }
    unlink(path);
    if (!fired && boundary === "operation-consume" && target === operationPath) { fired = true; throw failure; }
  });
  syncBuiltinESMExports();
  try { await assert.rejects(f.profile.storage.session.completeOnboarding(f.draft.token, f.draft.operationId)); }
  finally { renameSpy.mockRestore(); unlinkSpy.mockRestore(); syncBuiltinESMExports(); }
  assert.equal(fired, true); assert.ok(finishId);
  if (boundary === "verifier" || boundary === "registry") {
    assertPublication({ intentPath, verifierPath, registryPath }, boundary, legacy);
  }
  await f.profile.logout.close(); f.machine.release();
  if (predecessor) {
    installPredecessorRegistration(f);
    if (boundary !== "phase") {
      interruptedBoundary = boundary; fired = false;
      const stopped = vi.spyOn(nativeFs, "renameSync").mockImplementation(interruptRename);
      syncBuiltinESMExports();
      try { await assert.rejects(initializeRegisteredPersonStores(f.root, f.lifetime, { primaryDisplay: null }, systemClock)); }
      finally { stopped.mockRestore(); syncBuiltinESMExports(); }
      assert.equal(fired, true, "startup must reach predecessor Finish publication before conversion");
    }
  }
  return { f, operationPath, verifierPath, intentPath, interruptedBoundary, finishId };
}

type ReadyFixture = Awaited<ReturnType<typeof readyFixture>>;

async function checkWindowsStartup(f: ReadyFixture, predecessor: boolean) {
  if (predecessor) {
    await initializeRegisteredPersonStores(f.root, f.lifetime, { primaryDisplay: null }, systemClock);
    const machine = acquireEntrypointAdmission(f.root, "shared", f.lifetime);
    const profile = composeProfileRuntime({ admission: machine, hostFacts: { primaryDisplay: null }, clock: systemClock });
    try {
      assert.throws(() => profile.storage.session.signIn({ email: "draft-recovery@ucsd.edu", password: "disposable-draft-recovery", at: systemClock.now().toISOString() }),
        (error: unknown) => error instanceof Error && "code" in error && error.code === "PROFILE_STARTUP_CONVERSION_REFUSED" && error.cause instanceof StorageMaintenanceCustodyUnavailableError);
    } finally { await profile.logout.close("shutdown"); machine.release(); }
  } else await assert.rejects(initializeRegisteredPersonStores(f.root, f.lifetime, { primaryDisplay: null }, systemClock), (error: unknown) => {
    assert.ok(error instanceof StartupCrashRecoveryRefusedError); assert.ok(error.cause instanceof ProfileRestoreBrowserCustodyUnprovedError); return true;
  });
  rmSync(f.root, { recursive: true });
}

function assertUpgradedCredentials(
  machine: ReturnType<typeof acquireEntrypointAdmission>,
  profileId: ReadyFixture["draft"]["profileId"],
  predecessor: boolean,
  legacy: boolean,
) {
  const owner = machine.profiles.admitProfile(profileId);
  try {
    const frame = createCanonicalCredentials(owner).readRecord("protected"); assert.ok(frame);
    const upgraded = authenticateDocument(frame.value);
    assert.equal(upgraded.history[0]?.receipt.protectedSchemaHash, predecessor ? STOPPED_PROTECTED_SETTINGS_SCHEMA_HASH : upgraded.record.protectedSchemaHash);
    assert.equal(Object.hasOwn(upgraded.record.entries, "timekeeperName"), false);
    assert.equal(upgraded.record.entries.ucpathUserId?.value, legacy ? "draft-recovery@ucsd.edu" : "draft-recovery-sso@ucsd.edu");
  } finally { owner.release(); }
}

export async function recoverFinishBoundary(boundary: FinishBoundary,
  { startup = false, predecessor = false, legacy = false } = {}) {
  const { f, operationPath, verifierPath, intentPath, interruptedBoundary, finishId } = await interruptFinish(boundary, predecessor, legacy);
  if (startup) {
    if (process.platform === "win32") return checkWindowsStartup(f, predecessor);
    await initializeRegisteredPersonStores(f.root, f.lifetime, { primaryDisplay: null }, systemClock);
    await initializeRegisteredPersonStores(f.root, f.lifetime, { primaryDisplay: null }, systemClock);
  }
  const machine = acquireEntrypointAdmission(f.root, "exclusive", f.lifetime), profile = composeProfileRuntime({ admission: machine,
     hostFacts: { primaryDisplay: null }, clock: systemClock });
  const published = machine.readProfileRegistry().profiles.find(row => row.profileId === f.draft.profileId);
  if (published === undefined) {
    assert.equal(ProfileVerifierDocumentSchema.parse(JSON.parse(readFileSync(verifierPath, "utf8"))).profiles.length, interruptedBoundary === "verifier" ? 1 : 0);
  }
  await profile.storage.session.recoverOnboarding();
  const signedIn = profile.storage.session.signIn({ email: "draft-recovery@ucsd.edu", password: "disposable-draft-recovery", at: new Date().toISOString() });
  assert.equal(signedIn.state, "active");
  if (startup) {
    assertUpgradedCredentials(machine, f.draft.profileId, predecessor, legacy);
  }
  const row = machine.readProfileRegistry().profiles.find(entry => entry.profileId === f.draft.profileId);
  assert.equal(row?.registration.onboardingCompletion?.finishId, finishId);
  assert.equal(row?.relayEmail, "draft-recovery@ucsd.edu");
  assert.equal(ProfileVerifierDocumentSchema.parse(JSON.parse(readFileSync(verifierPath, "utf8"))).profiles.length, 1);
  assert.equal(existsSync(operationPath), false); assert.equal(existsSync(intentPath), false);
  await profile.logout.close(); machine.release(); rmSync(f.root, { recursive: true });
}
