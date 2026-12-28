import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { z } from "zod";
import { CURRENT_AUTHORITY_SCHEMA_VERSION } from "../../../models/config/authority-schema-versions.js";
import type { ProfileDatabaseBinding } from "../../../models/profiles/profile.js";
import { canonicalJsonStringify } from "../../../rules/validation/canonical-json.js";
import { PrivateFileLockUnavailableError, withPrivateFileLock } from "../configuration/credential-safe-file.js";
import { fsyncPath } from "../private-path.js";
import { readMetaRow } from "../sqlite/authority-connection.js";
import { authoritySourceDatabaseIdentity } from "../sqlite/database-identity.js";
import { withReadonlyAuthoritySnapshot } from "../sqlite/readonly-authority-snapshot.js";
import { prepareFenceCommit, witnessDigest } from "../sqlite/restore-fence-digest.js";
import type { RuntimeAdmission } from "./admission.js";
import { hasAutomaticRestoreCustody } from "./profile-restore-custody.js";
import { lstatMaybe } from "./process-root.js";
import { assertLayoutPending, assertUnenrolledFiles, assertOwner as verifyOwner, checkEnrollment, initialEnrollmentStanding, readSignedWitness, same, witnessFiles } from "./store-witness-files.js";
import { matchesCapture, matchesGeneration, publish, witnessVolumes, type Role } from "./store-witness-publication.js";
import { Pin, StoreWitnessSchema, type Head, type StoreWitness, type UpgradeSource } from "./store-witness-schema.js";
export { LostStoreSchema } from "./store-witness-schema.js";
type Store = Readonly<{ control: string; stateRoot: string; binding: ProfileDatabaseBinding; assertRestoreHeld?(): void }>;
type Source = Parameters<typeof readMetaRow>[0];
export class StoreWitnessRefused extends Error {
  readonly code = "STORAGE_STOPPED_STORE_WITNESS_REFUSED";
  constructor(reason: import("./store-witness-reasons.js").StoreWitnessReason, cause?: unknown) {
    super(`stopped-store-witness-${reason}`, { cause });
    this.name = "StoreWitnessRefused";
  }
}
export function storeOwner(machine: RuntimeAdmission, profileId: string): Store {
  const context = machine.readInstallationContext();
  if (context === undefined) throw new StoreWitnessRefused("owner-required");
  const captured = hasAutomaticRestoreCustody(machine) && machine.profileBinding.profileId === profileId;
  return { control: join(context.workspace, ".tracker", "control"), stateRoot: context.locator.stateRoot,
    binding: { installationId: context.locator.installationId, profileId: z.uuid().parse(profileId) }, ...(captured ? { assertRestoreHeld: () => machine.assertLive() } : {}) };
}
const files = witnessFiles.bind(null, StoreWitnessRefused);
const assertEnrollment = checkEnrollment.bind(null, StoreWitnessRefused);
type Files = ReturnType<typeof files>;
const assertOwner = verifyOwner.bind(null, StoreWitnessRefused);
function read<T>(paths: Files, role: Role, schema: z.ZodType<T>) { return readSignedWitness(StoreWitnessRefused, paths, role, schema); }
function current(store: Store, paths: Files, allowInitial = false, pin = read(paths, "pin", Pin)): StoreWitness {
  const image = read(paths, "witness", StoreWitnessSchema);
  if (!pin || !image || pin.pending || !same(pin.current, image)) {
    const reason = !pin || !image ? "missing" : "stale", original = new StoreWitnessRefused(reason);
    throw allowInitial && initialEnrollmentStanding(StoreWitnessRefused, store, paths, { pin, image }) === "interrupted"
      ? new StoreWitnessRefused(`${reason}-initial-enrollment-interrupted`, original) : original;
  }
  assertOwner(store, image);
  assertEnrollment(paths, image);
  return image;
}
export function assertConversionStoreWitness(store: Store, capturedKey: Buffer, allowInitial = false) {
  const paths = files(store, capturedKey);
  if (allowInitial && !lstatMaybe(paths.pin) && !lstatMaybe(paths.witness) && !lstatMaybe(paths.enrolled)) return null;
  return current(store, paths, allowInitial);
}
export function bindConversionStoreWitness(store: Store, capturedKey: Buffer, prior: StoreWitness | null, assertSource: () => void) {
  const observed = withReadonlyAuthoritySnapshot(join(store.stateRoot, "profiles", store.binding.profileId, "state.db"),
    database => imageOf(store, database, prior?.epoch ?? randomUUID(), { version: prior?.version }));
  assertSource();
  if (!same(assertConversionStoreWitness(store, capturedKey, prior === null), prior)) throw new StoreWitnessRefused("replay");
  if (prior) {
    if (!matches(prior, observed)) throw new StoreWitnessRefused("generation");
    return prior;
  }
  const paths = files(store, capturedKey);
  publish(paths, "pin", { current: null, pending: observed });
  settle(paths, observed, null);
  return current(store, paths);
}
export function requireStoreWitness(store: Store, livePath?: string, readMeta = (path: string) => withReadonlyAuthoritySnapshot(path, readMetaRow)): StoreWitness {
  const paths = files(store);
  return withPrivateFileLock(store.control, paths.lock, () => {
    const image = current(store, paths);
    if (livePath) {
      const meta = readMeta(livePath);
      if (meta.authority_generation !== image.generation || meta.schema_version !== image.schemaVersion) throw new StoreWitnessRefused("generation");
    }
    return image;
  });
}
function imageOf(store: Store, database: Source, epoch: string, { version = 2, fences }: { version?: 1 | 2 | undefined; fences?: string | undefined } = {}): StoreWitness {
  const meta = readMetaRow(database);
  if (meta.installation_id !== store.binding.installationId || meta.profile_id !== store.binding.profileId) throw new StoreWitnessRefused("binding");
  return StoreWitnessSchema.parse({ version, ...store.binding,
    sourceDatabaseIdentity: authoritySourceDatabaseIdentity({ kind: "profile", binding: store.binding }),
    epoch, publication: randomUUID(), schemaVersion: meta.schema_version, generation: meta.authority_generation,
    fences: fences ?? witnessDigest(database, version) });
}
const assertUnenrolled = assertUnenrolledFiles.bind(null, StoreWitnessRefused);
function readablePin(store: Store, paths: Files, source?: { database: Source; fences?: string }) {
  const pin = read(paths, "pin", Pin);
  if (!pin) {
    assertUnenrolled(paths);
    return null;
  }
  const prior = current(store, paths, false, pin);
  if (source) {
    const fences = prior.version === 1 ? source.fences : undefined;
    if (!matches(prior, imageOf(store, source.database, prior.epoch, { version: prior.version, fences }))) throw new StoreWitnessRefused("generation");
  }
  return pin;
}
export function assertReadableStore(store: Store, source?: { database: Source; fences?: string }) {
  return readablePin(store, files(store), source);
}
export function withProjectionWitness(admission: RuntimeAdmission, database: Source, repair: (recheck: () => void) => void) {
  const store = storeOwner(admission, admission.profileBinding.profileId), paths = files(store);
  try {
    withPrivateFileLock(store.control, paths.lock, held => {
      const pin = readablePin(store, paths, { database });
      if (!pin) {
        const meta = readMetaRow(database);
        if (meta.schema_version >= CURRENT_AUTHORITY_SCHEMA_VERSION) throw new StoreWitnessRefused("pin-missing");
        if (meta.installation_id !== store.binding.installationId || meta.profile_id !== store.binding.profileId) throw new StoreWitnessRefused("binding");
      }
      if (pin?.upgrade) throw new StoreWitnessRefused("transition");
      held.assertHeld();
      repair(() => {
        if (!same(pin, readablePin(store, files(store)))) throw new StoreWitnessRefused("replay");
        held.assertHeld();
      });
    }, "witness");
  } catch (error) {
    if (error instanceof PrivateFileLockUnavailableError) throw new StoreWitnessRefused("unproved", error);
    throw error;
  }
}
function settle(paths: Files, image: StoreWitness, prior?: StoreWitness | null, sync?: "full" | "barrier") {
  const upgrading = prior?.version === 1 && image.version === 2;
  assertEnrollment(paths, image, prior === null ? "create" : upgrading ? "upgrade" : "require");
  publish(paths, "witness", image, sync);
  publish(paths, "pin", prior && prior.epoch !== image.epoch ? { current: image, replaced: prior } : { current: image }, sync && "full");
}
function matches(image: StoreWitness, observed: StoreWitness) { return same({ ...observed, publication: image.publication, epoch: image.epoch }, image); }
function reconcile(store: Store, paths: Files, observed: StoreWitness, pin: Head) {
  const published = read(paths, "witness", StoreWitnessSchema) ?? null;
  if (!pin.pending || (!same(published, pin.current) && !same(published, pin.pending))) throw new StoreWitnessRefused("transition");
  assertOwner(store, pin.pending);
  if (matches(pin.pending, observed)) return settle(paths, pin.pending, pin.current);
  if (pin.current && matches(pin.current, observed) && same(published, pin.current)) return settle(paths, pin.current);
  throw new StoreWitnessRefused("unproved");
}
export function inspectStoppedStore(store: Store, mode: "enroll" | "stop" | "restore", operationId?: string) {
  const paths = files(store), pin = read(paths, "pin", Pin), path = join(store.stateRoot, "profiles", store.binding.profileId, "state.db");
  const observed = withReadonlyAuthoritySnapshot(path, db => {
    const epoch = operationId ?? pin?.current?.epoch ?? randomUUID();
    if (pin?.current?.version === 1 && mode !== "restore" && (!pin.pending || pin.pending.version === 2)) {
      if (pin.pending && (pin.upgrade || pin.replaced || pin.pending.epoch !== epoch)) throw new StoreWitnessRefused("transition");
      if (!matches(pin.current, imageOf(store, db, epoch, { version: 1 }))) throw new StoreWitnessRefused("generation");
      return imageOf(store, db, epoch);
    }
    return imageOf(store, db, epoch, { version: pin?.pending?.version ?? pin?.current?.version });
  });
  if (pin?.pending) {
    reconcile(store, paths, observed, pin);
    if (observed.version === 1 && mode !== "restore") inspectStoppedStore(store, mode, operationId);
    return;
  }
  if (pin) {
    const prior = current(store, paths);
    if (!same(prior, pin.current)) throw new StoreWitnessRefused("replay");
    if (prior.version === observed.version && (mode !== "restore" || prior.epoch === operationId)) {
      if (!matches(prior, observed)) throw new StoreWitnessRefused("generation");
      if (mode !== "stop") return;
    }
  } else {
    if (mode === "stop") throw new StoreWitnessRefused("pin-missing");
    assertUnenrolled(paths);
  }
  const previous = pin?.current ?? null;
  publish(paths, "pin", { current: previous, pending: observed });
  settle(paths, observed, previous);
}
function upgradePrior(store: Store, paths: Files, source: UpgradeSource, pin: Head | undefined) {
  if (!pin) assertUnenrolled(paths);
  if (!pin?.pending) return pin ? current(store, paths, false, pin) : null;
  assertOwner(store, pin.pending);
  if (!pin.upgrade || !same(pin.upgrade, source)) throw new StoreWitnessRefused("upgrade-source");
  if (pin.current) {
    assertOwner(store, pin.current);
    assertEnrollment(paths, pin.current);
    if (!same(read(paths, "witness", StoreWitnessSchema) ?? null, pin.current)) throw new StoreWitnessRefused("transition");
  } else assertUnenrolled(paths);
  return pin.current;
}
export function inspectStartupStore(machine: RuntimeAdmission, profileId: string,
  inspection: { schemaVersion: number; authorityGeneration: number; authorityContentFingerprint: string }) {
  machine.machine.assertOfflineMaintenance(machine.machine.maintenanceOperation());
  const store = storeOwner(machine, profileId);
  if (inspection.schemaVersion === CURRENT_AUTHORITY_SCHEMA_VERSION) return inspectStoppedStore(store, "enroll");
  const paths = files(store), pin = read(paths, "pin", Pin);
  if (pin?.current?.version === 2 && !pin.pending) return inspectStoppedStore(store, "enroll");
  if (pin?.current?.version === 1 && !pin.upgrade && (!pin.pending || pin.pending.version === 2)) return inspectStoppedStore(store, "enroll");
  const source = { schemaVersion: inspection.schemaVersion, generation: inspection.authorityGeneration, fingerprint: inspection.authorityContentFingerprint };
  const prior = upgradePrior(store, paths, source, pin);
  if (prior?.version !== 1) return;
  if (prior.schemaVersion !== source.schemaVersion || prior.generation !== source.generation || pin?.replaced
    || pin?.pending?.version !== 1 || pin.pending.epoch !== prior.epoch || pin.pending.schemaVersion <= prior.schemaVersion) throw new StoreWitnessRefused("transition");
  inspectStoppedStore(store, "enroll");
}
type Writer = Readonly<{ admission: RuntimeAdmission; database: Source; path: string }>;
type Commit = Writer & { upgrade?: UpgradeSource; expectedPin?: string | undefined; capture?: ReturnType<typeof beginStoreWitness>; high?: number | undefined };
const enrolledWriter = ({ admission, path }: Omit<Writer, "database">) => path === join(admission.stateRoot, "state.db")
  && !admission.checks.isProfileInitialization() && admission.readInstallationContext() !== undefined;
function protectedPrior(store: Store, paths: Files, { upgrade: source, database, expectedPin, capture, admission }: Commit) {
  const pin = read(paths, "pin", Pin), prior = source ? upgradePrior(store, paths, source, pin) : current(store, paths, false, pin);
  if (capture && "layout" in capture) {
    admission.stopped.assertFixedLayoutDatabase(capture.layout.authorityPath);
    capture.files.check({ profileId: capture.layout.profileId, locked: true, writing: true });
    if (source || !same(pin, capture.pin)) throw new StoreWitnessRefused("replay");
    return { prior, pin: undefined, recheck: (expected?: Head) => {
      admission.stopped.assertFixedLayoutDatabase(capture.layout.authorityPath);
      capture.files.check({ profileId: capture.layout.profileId, locked: true, writing: true });
      if (!expected) return;
      assertLayoutPending(StoreWitnessRefused, store, paths, expected);
    } };
  }
  if (prior?.version === 1) throw new StoreWitnessRefused("schema");
  if (!source) return { prior, pin: undefined, recheck: undefined };
  const publication = canonicalJsonStringify(pin ?? null);
  if (expectedPin !== undefined && expectedPin !== publication) throw new StoreWitnessRefused("replay");
  if (prior && !matches(prior, imageOf(store, database, prior.epoch))) throw new StoreWitnessRefused("generation");
  return { prior, pin: publication, recheck: (expected = pin) => {
    const latest = read(paths, "pin", Pin);
    if (!same(expected ?? null, latest ?? null) || !same(prior, upgradePrior(store, paths, source, latest))) throw new StoreWitnessRefused("replay");
  } };
}
export function prepareStoreUpgrade(input: Omit<Writer, "database">, source: UpgradeSource) {
  if (!enrolledWriter(input)) return undefined;
  const store = storeOwner(input.admission, input.admission.profileBinding.profileId);
  return withReadonlyAuthoritySnapshot(input.path, database => protectedPrior(store, files(store), { ...input, database, upgrade: source }).pin);
}
export function beginStoreWitness(input: Writer, cursor: number, dataVersion: number) {
  if (!enrolledWriter(input)) return undefined;
  const { admission, database, path } = input;
  const layout = admission.stopped.layoutWitness();
  if (layout) {
    admission.stopped.assertFixedLayoutDatabase(path);
    const store = storeOwner(admission, admission.profileBinding.profileId);
    const pin = readablePin(store, files(store), { database });
    if (!pin?.current || pin.upgrade || pin.current.generation !== layout.activation.preAuthorityGeneration) throw new StoreWitnessRefused("generation");
    layout.files.check({ profileId: layout.activation.profileId, writing: true });
    const before = pin.current.version === 1 ? { digest: pin.current.fences, publication: pin.current.publication } : prepareFenceCommit(database, cursor, dataVersion);
    return { ...before, layout: layout.activation, pin, files: layout.files };
  }
  return prepareFenceCommit(database, cursor, dataVersion);
}
function postimage(store: Store, { database, capture, high }: Commit, prior: StoreWitness | null, held: { assertHeld(): void }) {
  const fences = capture && "finish" in capture ? capture.finish(high) : undefined,
    next = imageOf(store, database, prior?.epoch ?? randomUUID(), { version: prior?.version, fences: fences?.digest });
  const guard = capture && "layout" in capture ? capture.files.guard(store.binding.profileId, held, () => {
    if (!matches(next, imageOf(store, database, next.epoch, { version: next.version }))) throw new StoreWitnessRefused("generation");
  }) : undefined;
  return { fences, next, guard };
}
export function commitWithStoreWitness(input: Commit, commit: () => void) { return commitStore(input, () => undefined, commit); }
export function commitStore<T>(input: Commit, migrate: () => T, commit: (result: T) => void): T {
  const { admission, capture, upgrade } = input;
  if (!enrolledWriter(input)) {
    const result = migrate();
    commit(result);
    return result;
  }
  const store = storeOwner(admission, admission.profileBinding.profileId), paths = files(store);
  return withPrivateFileLock(store.control, paths.lock, held => {
    const { prior, recheck } = protectedPrior(store, paths, input);
    if (capture && !matchesCapture(prior, capture)) throw new StoreWitnessRefused("replay");
    if (upgrade) held.assertHeld();
    const result = migrate();
    recheck?.();
    const { fences, next, guard } = postimage(store, input, prior, held);
    if (!matchesGeneration(prior, next, upgrade)) throw new StoreWitnessRefused("generation");
    const volumes = witnessVolumes(input, paths);
    if (typeof volumes === "string") throw new StoreWitnessRefused(volumes);
    if (prior?.version === 1) recheck?.();
    held.assertHeld();
    const pending = { current: prior, pending: next, ...(upgrade && { upgrade }) };
    const publication = guard ? { ...paths, guard } : paths;
    publish(publication, "pin", pending, "full");
    if (guard) recheck?.(pending);
    held.assertHeld();
    commit(result);
    if (volumes.wal) fsyncPath(volumes.wal, "full");
    held.assertHeld();
    recheck?.(pending);
    settle(publication, next, prior, volumes.machineSync);
    fences?.settled(next.publication);
    return result;
  }, "witness");
}
export function assertReplayWitness(store: Store, expected: StoreWitness, operationId: string, settling: boolean) {
  const paths = files(store), pin = read(paths, "pin", Pin);
  assertOwner(store, expected);
  assertEnrollment(paths, expected);
  if (settling && pin?.pending?.epoch === operationId && same(pin.current, expected)) return;
  const image = current(store, paths);
  if (!same(image, expected) && !(settling && image.epoch === operationId && image.fences === expected.fences && same(pin?.replaced ?? null, expected)))
    throw new StoreWitnessRefused("replay");
}
