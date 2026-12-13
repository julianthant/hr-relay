import { CanonicalCredentialHeadSchema, createCanonicalCredentials } from "../../../src/backend/storage/configuration/canonical-credential-store.js";
import { withOperationProof } from "../../../src/backend/storage/configuration/credential-safe-file.js";
import { type OfflineMaintenanceOperation, RuntimeLifetimeLock } from "../../../src/backend/storage/admission/lifetime-lock.js";
import { hasUnprovedSourceClosure, retainUnprovedSourceOwners, retainAuthoritySourceClosure } from "../../../src/backend/storage/source-closure.js";
import { credentialKeyCustody } from "../../../src/backend/storage/configuration/credential-key-custody.js";
import type { ProfileOnboardingDuoProvider } from "../../../src/backend/profiles/onboarding-duo.js";
import { registerBoundProfile, unregisterBoundProfile, assertBoundFixtureWorkersReleased, transferBoundFixtureWorkers, createBoundProfileCredentialStore, boundProfileCredentials, findProfileFixtureAdmission } from "./synthetic-database-admission.js";
export { registerBoundProfile, unregisterBoundProfile, createBoundProfileCredentialStore, boundProfileCredentials, findProfileFixtureAdmission, profileFixtureStorageAdmission, boundProfileAdmission } from "./synthetic-database-admission.js";
import { createCipheriv, generateKeyPairSync, randomBytes, randomUUID } from "node:crypto";
import { canonicalJsonStringify } from "../../../src/rules/validation/canonical-json.js";
import { systemClock, type Clock } from "../../../src/rules/time/clock.js";
import { createProfileVerifiers } from "../../../src/backend/storage/configuration/verifier-store.js";
import { IsoInstantSchema } from "../../../src/rules/identity/ids.js";
import { tmpdir } from "node:os";
import { createProfileSession } from "../../../src/backend/profiles/profile-session.js";
import { createProfileRegistry } from "../../../src/backend/profiles/registry.js";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { rebuildRuntimeIsolation } from "../../../src/backend/app/config/runtime-isolation.js";
import { acquireEntrypointAdmission } from "../../../src/backend/storage/admission/bootstrap-admission.js";
import { RuntimeAdmission } from "../../../src/backend/storage/admission/admission.js";
import { AuthorityDatabase as ProductionAuthorityDatabase } from "../../../src/backend/storage/sqlite/authority-database.js";
import { AuthorityDatabaseOptionsSchema } from "../../../src/backend/storage/sqlite/authority-connection.js";
import { createCredentialStore as productionCredentialStore } from "../../../src/backend/storage/configuration/credential-store.js";

const admissions = new Map<string, RuntimeAdmission>();
export function initializeAdmissionFixture(root: string, lifetime: RuntimeLifetimeLock): void {
  const canonical = resolve(root);
  if (admissions.has(canonical)) throw new Error("fixture installation already initialized");
  mkdirSync(join(canonical, rebuildRuntimeIsolation.artifactRoot), { recursive: true, mode: 0o700 });
  const initial = acquireEntrypointAdmission(canonical, "exclusive", lifetime);
  initial.release();
  admissions.set(canonical, acquireEntrypointAdmission(canonical, "shared", lifetime));
}
export function fixtureAdmission(root: string): RuntimeAdmission {
  const canonical = resolve(root);
  const existing = admissions.get(canonical);
  if (existing !== undefined) {
    try { existing.assertLive(); return existing; }
    catch (error) {
      if (!(error instanceof Error) || error.message !== "runtime-admission: missing or released admission") throw error;
      const lifetime = existing.lifetime;
      if (!(lifetime instanceof RuntimeLifetimeLock)) throw new Error("fixture-root-lifetime-required", { cause: error });
      const renewed = acquireEntrypointAdmission(canonical, "shared", lifetime);
      admissions.set(canonical, renewed);
      return renewed;
    }
  }
  return RuntimeAdmission.issue.syntheticRoots(join(canonical, rebuildRuntimeIsolation.stateRoot), join(canonical, rebuildRuntimeIsolation.artifactRoot));
}
export function installationAdmission(root: string, lifetime: RuntimeLifetimeLock): RuntimeAdmission {
  if (!admissions.has(resolve(root))) initializeAdmissionFixture(root, lifetime);
  return fixtureAdmission(root);
}
export function releaseAdmissionFixture(root: string): void {
  const admission = admissions.get(resolve(root));
  admissions.delete(resolve(root));
  admission?.release();
}
export function releaseAdmissionFixtures(): void {
  for (const root of [...admissions.keys()]) releaseAdmissionFixture(root);
}
function admissionForStateRoot(root: string): RuntimeAdmission {
  const bound = findProfileFixtureAdmission(root);
  if (bound !== undefined) { bound.assertLive(); return bound; }
  for (const workspace of admissions.keys()) if (join(workspace, rebuildRuntimeIsolation.stateRoot) === resolve(root)) return fixtureAdmission(workspace);
  return RuntimeAdmission.issue.syntheticRoots(resolve(root), join(resolve(root), "artifacts"));
}
export type AuthorityDatabase = ProductionAuthorityDatabase;
export const AuthorityDatabase = new Proxy(ProductionAuthorityDatabase, {
  get(target, property, receiver) {
    if (property === "open") return (input: unknown, ...rest: Parameters<typeof ProductionAuthorityDatabase.open> extends [unknown, unknown, ...infer R] ? R : never) => {
      const root = dirname(AuthorityDatabaseOptionsSchema.parse(input).path);
      const admission = admissionForStateRoot(root);
      const [clock, writeHooks, terminalHooks, lifecycleHooks, credentials] = rest;
      return target.open(admission, input, clock, writeHooks, terminalHooks, lifecycleHooks,
        credentials ?? boundProfileCredentials(admission));
    };
    return Reflect.get(target, property, receiver) as unknown;
  },
}) as unknown as Omit<typeof ProductionAuthorityDatabase, "open"> & {
  open(...args: Parameters<typeof ProductionAuthorityDatabase.open> extends [unknown, ...infer Rest] ? Rest : never): ProductionAuthorityDatabase;
};
export function createCredentialStore(input: Omit<Parameters<typeof productionCredentialStore>[0], "admission">) {
  const admission = findProfileFixtureAdmission(input.stateRoot);
  if (admission !== undefined) {
    if (Object.keys(input).length === 1) return boundProfileCredentials(admission);
    return createBoundProfileCredentialStore(admission, input);
  }
  return productionCredentialStore({ ...input, admission: admissionForStateRoot(input.stateRoot) });
}

export function readAuthenticatedCredentialFixture(machineRoot: string, profileId: string, kind: "protected" | "duo" = "protected"): unknown {
  const admission = findProfileFixtureAdmission(join(machineRoot, "profiles", profileId));
  if (admission === undefined) throw new Error("fixture-bound-profile-credential-owner-required");
  const frame = createCanonicalCredentials(admission).readRecord(kind);
  if (frame === undefined) throw new Error("fixture-protected-frame-required");
  return frame.value;
}

export function rewriteAuthenticatedCredentialFixture(machineRoot: string, profileId: string, change: (payload: unknown) => unknown,
  kind: "protected" | "duo" = "protected"): void {
  const payload = change(readAuthenticatedCredentialFixture(machineRoot, profileId, kind));
  const path = kind === "duo" ? join(machineRoot, "machine", "duo-credentials", `${profileId}.json`) : join(machineRoot, "profiles", profileId, "credentials", "protected.json");
  const frame = JSON.parse(readFileSync(path, "utf8")) as { schemaVersion: number; kind: string; installationId: string; profileId: string;
    generation: number; keyId: string; revision: number; nonce: string; tag: string; ciphertext: string };
  const head = CanonicalCredentialHeadSchema.parse(JSON.parse(readFileSync(join(machineRoot, "machine", "credential-keys", `${profileId}.json`), "utf8")));
  if (head.state !== "active" || head.profileId !== profileId || head.installationId !== frame.installationId || head.key.keyId !== frame.keyId) throw new Error("fixture-envelope-binding");
  const key = credentialKeyCustody.read(head.key), nonce = randomBytes(12), { tag: _tag, ciphertext: _ciphertext, ...priorHeader } = frame,
    header = { ...priorHeader, nonce: nonce.toString("base64") }, bytes = Buffer.from(canonicalJsonStringify({ revision: frame.revision, value: payload }));
  if (bytes.byteLength > 16 * 1024 * 1024) throw new Error("fixture-payload-bound");
  const cipher = createCipheriv("aes-256-gcm", Buffer.from(key.key, "base64"), nonce, { authTagLength: 16 });
  cipher.setAAD(Buffer.from(canonicalJsonStringify(header)));
  const ciphertext = Buffer.concat([cipher.update(bytes), cipher.final()]);
  writeFileSync(path, canonicalJsonStringify({ ...header, ciphertext: ciphertext.toString("base64"), tag: cipher.getAuthTag().toString("base64") }), { mode: 0o600 });
}

const failedBoundProfileFixtures = new Set<Readonly<{ workspace: string; admissions: readonly RuntimeAdmission[]; primary: unknown; lifetime: RuntimeLifetimeLock }>>();

export function prepareUnenrolledPredecessor(machine: RuntimeAdmission, profileId: string): void {
  const name = `stopped-store-${profileId}`, context = machine.readInstallationContext();
  if (!context) throw new Error("fixture-installation-required");
  rmSync(join(machine.stateRoot, "machine", name + ".json"));
  for (const suffix of [".pin", ".enrolled"]) rmSync(join(context.workspace, ".tracker", "control", name + suffix));
}

export function syntheticOnboardingDuo(): ProfileOnboardingDuoProvider {
  return {
    async showBrowser(owner) { owner.assertCurrent(); },
    async openPortal(owner) { owner.assertCurrent(); },
    async stop() {},
    async closeBrowser() { return { state: "closed" }; },
    async start(_attempt, bind, _reportFailure) {
      const capability = await bind({ contextId: randomBytes(16).toString("hex"), tabId: 1,
        origin: "https://fixture.duosecurity.com", rpId: "duosecurity.com" });
      const credentialId = randomBytes(32).toString("base64url"), pair = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
      await capability.persistPending({ credentialId,
        privateKeyPkcs8: pair.privateKey.export({ type: "pkcs8", format: "der" }).toString("base64"),
        publicKeySpki: pair.publicKey.export({ type: "spki", format: "der" }).toString("base64"),
        transport: "usb", isResidentCredential: false, createdAt: new Date().toISOString() });
      await capability.recordCeremony({ credentialId, requestId: randomUUID() });
    },
    async cancel() { return { state: "closed" }; },
  };
}

export function createSyntheticProfileSession(input: Parameters<typeof createProfileSession>[0]) {
  const session = createProfileSession({ ...input, onboardingDuo: input.onboardingDuo ?? syntheticOnboardingDuo() });
  return { ...session,
    async close() { await session.closeOnboarding(); session.close(); },
  };
}

export async function readyProfileOnboarding(session: Pick<ReturnType<typeof createProfileSession>, "startOnboardingDuo" | "confirmOnboardingDuo" | "readOnboarding">,
  draft: ReturnType<ReturnType<typeof createProfileSession>["signUp"]>) {
  if (draft.state !== "onboarding") return draft;
  const started = await session.startOnboardingDuo(draft.token, draft.operationId, "key");
  const attemptId = started.methods.key.attemptId;
  if (attemptId === undefined) throw new Error("fixture onboarding attempt missing");
  session.confirmOnboardingDuo({ token: draft.token, operationId: draft.operationId, method: "key", attemptId });
  return session.readOnboarding(draft.token, draft.operationId);
}

export async function finishProfileOnboarding(session: Pick<ReturnType<typeof createProfileSession>, "startOnboardingDuo" | "confirmOnboardingDuo" | "completeOnboarding" | "readOnboarding">,
  draft: ReturnType<ReturnType<typeof createProfileSession>["signUp"]>) {
  if (draft.state !== "onboarding") return draft;
  const ready = await readyProfileOnboarding(session, draft);
  if (ready.state !== "onboarding" || ready.step !== "ready") throw new Error("fixture onboarding did not become ready");
  return session.completeOnboarding(draft.token, draft.operationId);
}

export function withFixtureUcpath<T extends { email: string; password: string }>(fields: T) {
  return { ...fields, ucpathUsername: fields.email, ucpathPassword: fields.password };
}

export const BOUND_FIXTURE_SIGN_IN = Object.freeze({
  email: "fixture@ucsd.edu", password: "disposable-fixture-password",
});

export function signInBoundProfileFixture(machine: RuntimeAdmission): void {
  const session = createProfileSession({ admission: machine, machineRoot: machine.stateRoot,
    activity: { hasUnquiescedWork: () => false } });
  try {
    const result = session.signIn({ ...BOUND_FIXTURE_SIGN_IN, at: "2026-10-21T12:00:00.000Z" });
    if (result.state !== "active") throw new Error("fixture-sign-in-refused");
  } finally { session.close(); }
}

export async function createBoundProfileFixture(options: { pending?: "storage" | "onboarding"; sharedMachine?: true; workspace?: string; lifetime?: RuntimeLifetimeLock; email?: string } = {}) {
  if (options.pending !== undefined && options.sharedMachine === true) throw new Error("pending profile fixture requires exclusive machine");
  const workspace = options.workspace === undefined
    ? realpathSync(mkdtempSync(join(tmpdir(), "relay-bound-profile-")))
    : realpathSync(options.workspace);
  const ownsLifetime = options.lifetime === undefined;
  const lifetime = options.lifetime ?? await RuntimeLifetimeLock.acquire(0);
  const ownedAdmissions: RuntimeAdmission[] = [];
  try {
    return await withOperationProof(async () => {
      let machine = acquireEntrypointAdmission(workspace, "exclusive", lifetime);
      ownedAdmissions.push(machine);
      mkdirSync(join(workspace, rebuildRuntimeIsolation.processLockRoot), { recursive: true, mode: 0o700 });
      const fields = { firstName: "Fixture", lastName: "Example", ...BOUND_FIXTURE_SIGN_IN,
        email: options.email ?? BOUND_FIXTURE_SIGN_IN.email, createdAt: "2026-10-01T12:00:00.000Z" };
      const session = createSyntheticProfileSession({ admission: machine, machineRoot: machine.stateRoot,
        activity: { hasUnquiescedWork: () => false } });
      const draft = options.pending === "storage" ? undefined : session.signUp(withFixtureUcpath(fields));
      if (draft !== undefined && draft.state !== "onboarding") throw new Error(`fixture draft was not created: ${draft.code}`);
      const operation = draft ?? machine.machine.beginProfileSignUp({ firstName: fields.firstName, lastName: fields.lastName,
        createdAt: IsoInstantSchema.parse(fields.createdAt), emailKey: createProfileVerifiers(machine.stateRoot).emailKeyFor(fields.email),
        commandFingerprint: "a".repeat(64) });
      let admission = machine.profiles.admitProfile(operation.profileId);
      ownedAdmissions.push(admission);
      const stateRoot = admission.stateRoot;
      registerBoundProfile(admission, machine);
      const finish = async () => {
        if (draft === undefined) throw new Error("fixture onboarding draft unavailable");
        const current = draft;
        if (current.state !== "onboarding" || current.profileId !== operation.profileId) throw new Error("fixture onboarding draft changed");
        const active = await finishProfileOnboarding(session, current);
        if (active.state !== "active" || active.profileId !== operation.profileId) throw new Error("bound profile fixture signup refused");
        admission.release();
        admission = machine.profiles.admitProfile(active.profileId);
        ownedAdmissions.push(admission);
        registerBoundProfile(admission, machine);
        return active;
      };
      if (options.pending === undefined) await finish();
      if (options.sharedMachine === true) {
        await session.close();
        admission.release();
        machine.release();
        machine = acquireEntrypointAdmission(workspace, "shared", lifetime);
        ownedAdmissions.push(machine);
        admission = machine.profiles.admitProfile(operation.profileId);
        ownedAdmissions.push(admission);
        registerBoundProfile(admission, machine);
      }
      const renewAfterRestore = () => {
        assertBoundFixtureWorkersReleased(admission);
        admission.release();
        createProfileRegistry(machine).advanceSession(operation.profileId);
        admission = machine.profiles.admitProfile(operation.profileId);
        ownedAdmissions.push(admission);
        registerBoundProfile(admission, machine);
        return { admission, credentials: boundProfileCredentials(admission) };
      };
      const renewAfterSessionChange = (database: ProductionAuthorityDatabase, clock: Clock) => {
        signInBoundProfileFixture(machine);
        const next = machine.profiles.admitProfile(operation.profileId);
        ownedAdmissions.push(next);
        const successor = transferBoundFixtureWorkers(database, next, machine, clock);
        admission.release(); admission = next;
        return successor;
      };
      let controllerClosure: Promise<void> | undefined;
      const closeController = (): Promise<void> => controllerClosure ??= (async () => {
        await session.close(); unregisterBoundProfile(admission); admission.release(); machine.release();
        if (ownsLifetime) await lifetime.close();
      })();
      return { workspace, lifetime, draft, get machine() { return machine; }, get admission() { return admission; }, stateRoot, path: join(stateRoot, "state.db"), finish, renewAfterRestore, renewAfterSessionChange, closeController,
        async close() { await closeController(); rmSync(workspace, { recursive: true, force: true }); } };
    });
  } catch (error) {
    failedBoundProfileFixtures.add({ workspace, admissions: ownedAdmissions, lifetime, primary: error });
    throw error;
  }
}

export type BoundProfileStorageFixture = Pick<Awaited<ReturnType<typeof createBoundProfileFixture>>, "workspace" | "stateRoot" | "path" | "machine" | "admission" | "close">;

export function createProfileFixtureSet() {
  const fixtures = new Set<Awaited<ReturnType<typeof createBoundProfileFixture>>>();
  return {
    async create(this: void): Promise<BoundProfileStorageFixture> {
      const fixture = await createBoundProfileFixture(); fixtures.add(fixture);
      let closed = false;
      return { workspace: fixture.workspace, stateRoot: fixture.stateRoot, path: fixture.path, machine: fixture.machine, admission: fixture.admission,
        async close() {
          if (closed) return;
          assertBoundFixtureWorkersReleased(fixture.admission);
          await fixture.close(); fixtures.delete(fixture); closed = true;
        } };
    },
    async close() {
      if (fixtures.size !== 0) throw new Error("fixture-profile-still-held");
    },
  };
}

export async function openBoundDatabaseFixture<Profile extends BoundProfileStorageFixture = Awaited<ReturnType<typeof createBoundProfileFixture>>>(migrationOwner: string, clock: Clock = systemClock, busyTimeoutMs = 250,
  writeHooks?: Parameters<typeof AuthorityDatabase.open>[2], terminalHooks?: Parameters<typeof AuthorityDatabase.open>[3],
  lifecycleHooks?: Parameters<typeof AuthorityDatabase.open>[4], profileFixture?: () => Promise<Profile>) {
  const profile = await (profileFixture ?? createBoundProfileFixture)();
  try {
    const database = AuthorityDatabase.open({ path: profile.path, busyTimeoutMs, migrationOwner }, clock, writeHooks, terminalHooks, lifecycleHooks);
    return { profile, database, path: profile.path, stateRoot: profile.stateRoot,
      async close() { database.close(); await profile.close(); } };
  } catch (error) {
    await profile.close();
    throw error;
  }
}

export async function withOfflineMaintenance<Result>(admission: RuntimeAdmission,
  run: (operation: OfflineMaintenanceOperation) => Promise<Result>): Promise<Result> {
  const operation = admission.machine.acquireOfflineMaintenance();
  let result: Result;
  try { result = await run(operation); }
  catch (error) {
    if (hasUnprovedSourceClosure(error)) { retainUnprovedSourceOwners(error, { admission, restore: operation }); throw error; }
    try { operation.release(); } catch (cleanup) { throw retainAuthoritySourceClosure([error, cleanup], { admission, restore: operation }); }
    throw error;
  }
  try { operation.release(); } catch (error) { throw retainAuthoritySourceClosure([error], { admission, restore: operation }); }
  return result;
}

export function withOfflineMaintenanceSync<Result>(admission: RuntimeAdmission,
  run: (operation: OfflineMaintenanceOperation) => Result): Result {
  const operation = admission.machine.acquireOfflineMaintenance();
  let result: Result;
  try { result = run(operation); }
  catch (error) {
    if (hasUnprovedSourceClosure(error)) { retainUnprovedSourceOwners(error, { admission, restore: operation }); throw error; }
    try { operation.release(); } catch (cleanup) { throw retainAuthoritySourceClosure([error, cleanup], { admission, restore: operation }); }
    throw error;
  }
  try { operation.release(); } catch (error) { throw retainAuthoritySourceClosure([error], { admission, restore: operation }); }
  return result;
}

export function withStoppedProfileMaintenanceSync<Result>(admission: RuntimeAdmission,
  run: (stopped: RuntimeAdmission) => Result): Result {
  return withOfflineMaintenanceSync(admission, operation => {
    const stopped = admission.stopped.forStoppedMaintenance(operation);
    let retain = false;
    try { return run(stopped); }
    catch (error) {
      retain = hasUnprovedSourceClosure(error);
      if (retain) retainUnprovedSourceOwners(error, { admission: stopped, restore: operation });
      throw error;
    } finally { if (!retain && stopped !== admission) stopped.release(); }
  });
}
