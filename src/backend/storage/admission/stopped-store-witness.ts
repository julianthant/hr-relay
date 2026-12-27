import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import { dirname, join } from "node:path";
import { z } from "zod";
import { CURRENT_AUTHORITY_SCHEMA_VERSION } from "../../../models/config/authority-schema-versions.js";
import type { ProfileDatabaseBinding } from "../../../models/profiles/profile.js";
import { canonicalJsonStringify } from "../../../rules/validation/canonical-json.js";
import { noSymlinkAncestry, readPrivateFile, withPrivateFileLock } from "../configuration/credential-safe-file.js";
import { darwinWitness, fsyncPath, replacePrivateFile, writePrivateStage } from "../private-path.js";
import { hasUnprovedSourceClosure } from "../source-closure.js";
import { readIntPragma, readMetaRow, readTextPragma } from "../sqlite/authority-connection.js";
import { authoritySourceDatabaseIdentity } from "../sqlite/database-identity.js";
import { withReadonlyAuthoritySnapshot } from "../sqlite/readonly-authority-snapshot.js";
import { prepareFenceCommit, witnessDigest } from "../sqlite/restore-fence-digest.js";
import type { RuntimeAdmission } from "./admission.js";
import { hasAutomaticRestoreCustody } from "./profile-restore-custody.js";
import { lstatMaybe } from "./process-root.js";
import { digest, Pin, StoreWitnessSchema, type Head, type StoreWitness, type UpgradeSource } from "./store-witness-schema.js";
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
function readStoreKey(store: Store, machine: string) {
  let keyName = "authority-seal-key";
  if (store.assertRestoreHeld) {
    store.assertRestoreHeld();
    const file = readPrivateFile(join(machine, "profile-registry-version.json"), { label: "lock", maxBytes: 1_048_576 });
    if (!file) throw new StoreWitnessRefused("restore-control");
    const marker = z.strictObject({ schemaVersion: z.union([z.literal(10), z.literal(11)]) }).parse(JSON.parse(new TextDecoder("utf8", { fatal: true }).decode(file.bytes)));
    if (marker.schemaVersion === 10) keyName = "profile-pepper";
  }
  const key = readPrivateFile(join(machine, keyName), { label: "lock", maxBytes: 32 });
  if (key?.bytes.length !== 32) throw new StoreWitnessRefused("key");
  return key.bytes;
}
function files(store: Store, capturedKey?: Buffer) {
  const { control, stateRoot, binding } = store;
  const machine = join(stateRoot, "machine"), name = `stopped-store-${binding.profileId}`;
  if (!noSymlinkAncestry(control, new Map()) || !noSymlinkAncestry(machine, new Map())) throw new StoreWitnessRefused("root");
  return { enrolled: join(control, name + ".enrolled"), pin: join(control, name + ".pin"), witness: join(machine, name + ".json"),
    lock: name + ".lock", key: capturedKey ?? readStoreKey(store, machine) };
}
type Files = ReturnType<typeof files>;
type Role = "pin" | "witness";
function mac(paths: Files, role: Role, value: unknown) {
  return createHmac("sha256", paths.key).update(`relay:stopped-store:${role}:v1\0`).update(canonicalJsonStringify(value)).digest();
}
function read<T>(paths: Files, role: Role, schema: z.ZodType<T>): T | undefined {
  try {
    const file = readPrivateFile(paths[role], { label: "lock", maxBytes: 4096 });
    if (!file) return undefined;
    const parsed = z.strictObject({ value: schema, mac: digest }).parse(JSON.parse(new TextDecoder("utf8", { fatal: true }).decode(file.bytes)));
    if (!timingSafeEqual(mac(paths, role, parsed.value), Buffer.from(parsed.mac, "hex"))) throw new StoreWitnessRefused("signature");
    return schema.parse(parsed.value);
  } catch (error) {
    if (hasUnprovedSourceClosure(error)) throw error;
    throw new StoreWitnessRefused("invalid", error);
  }
}
function publish(paths: Files, role: Role, value: Head | StoreWitness, sync?: "full" | "barrier") {
  const path = paths[role], stage = join(dirname(path), `.stopped-store.${randomUUID()}.tmp`);
  const bytes = Buffer.from(canonicalJsonStringify({ value, mac: mac(paths, role, value).toString("hex") }));
  writePrivateStage(stage, bytes, sync && "barrier");
  replacePrivateFile(stage, path);
  fsyncPath(dirname(path), sync);
}
function same(left: unknown, right: unknown) { return canonicalJsonStringify(left) === canonicalJsonStringify(right); }
function assertOwner(store: Store, image: StoreWitness) {
  if (image.installationId !== store.binding.installationId || image.profileId !== store.binding.profileId
    || image.sourceDatabaseIdentity !== authoritySourceDatabaseIdentity({ kind: "profile", binding: store.binding })) throw new StoreWitnessRefused("foreign");
}
function initialEnrollmentStanding(store: Store, paths: Files, pin: Head | undefined, image: StoreWitness | undefined) {
  if (pin?.current !== null || !pin.pending || pin.replaced || pin.upgrade || (image && !same(image, pin.pending))) return "unrecognized";
  try {
    assertOwner(store, pin.pending);
    assertEnrollment(paths, pin.pending, "allow-missing");
    return "interrupted";
  } catch (error) {
    if (!(error instanceof StoreWitnessRefused)) throw error;
    return "conflicting";
  }
}
function current(store: Store, paths: Files, allowInitial = false): StoreWitness {
  const pin = read(paths, "pin", Pin), image = read(paths, "witness", StoreWitnessSchema);
  if (!pin || !image || pin.pending || !same(pin.current, image)) {
    const reason = !pin || !image ? "missing" : "stale", original = new StoreWitnessRefused(reason);
    throw allowInitial && initialEnrollmentStanding(store, paths, pin, image) === "interrupted"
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
function assertUnenrolled(paths: Files) {
  if (readPrivateFile(paths.enrolled, { label: "lock", maxBytes: 64 }) || read(paths, "witness", StoreWitnessSchema)) throw new StoreWitnessRefused("pin-missing");
}
export function assertReadableStore(store: Store, source?: { database: Source; fences: string }) {
  const paths = files(store);
  if (!read(paths, "pin", Pin)) return assertUnenrolled(paths);
  const prior = current(store, paths);
  if (source && !matches(prior, imageOf(store, source.database, prior.epoch, { version: prior.version, fences: prior.version === 1 ? source.fences : undefined }))) throw new StoreWitnessRefused("generation");
}
function assertEnrollment(paths: Files, image: StoreWitness, mode: "require" | "create" | "allow-missing" | "upgrade" = "require") {
  const identity = Buffer.from(image.version === 1 ? image.profileId : "2:" + image.profileId);
  try {
    const marker = readPrivateFile(paths.enrolled, { label: "lock", maxBytes: 64 });
    if (marker?.bytes.equals(identity)) return;
    if (mode === "upgrade" && marker?.bytes.equals(Buffer.from(image.profileId))) {
      const stage = join(dirname(paths.enrolled), `.stopped-store.${randomUUID()}.tmp`);
      writePrivateStage(stage, identity);
      replacePrivateFile(stage, paths.enrolled);
      return fsyncPath(dirname(paths.enrolled));
    }
    if (marker || mode === "require" || mode === "upgrade") throw new StoreWitnessRefused("enrollment");
    if (mode === "allow-missing") return;
    writePrivateStage(paths.enrolled, identity);
    fsyncPath(dirname(paths.enrolled));
  } catch (error) {
    if (hasUnprovedSourceClosure(error) || error instanceof StoreWitnessRefused) throw error;
    throw new StoreWitnessRefused("enrollment", error);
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
function upgradePrior(store: Store, paths: Files, source: UpgradeSource, pin = read(paths, "pin", Pin)) {
  if (!pin) assertUnenrolled(paths);
  if (!pin?.pending) return pin ? current(store, paths) : null;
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
type Commit = Writer & Readonly<{ upgrade?: ReturnType<typeof prepareStoreUpgrade>; capture?: ReturnType<typeof prepareFenceCommit> | undefined; high?: number | undefined }>;
function enrolledWriter({ admission, path }: Writer) {
  return path === join(admission.stateRoot, "state.db") && !admission.checks.isProfileInitialization() && admission.readInstallationContext() !== undefined;
}
export function prepareStoreUpgrade(input: Writer, source: UpgradeSource) {
  if (!enrolledWriter(input)) return undefined;
  const store = storeOwner(input.admission, input.admission.profileBinding.profileId), prior = upgradePrior(store, files(store), source);
  if (prior?.version === 1) throw new StoreWitnessRefused("schema");
  if (prior && !matches(prior, imageOf(store, input.database, prior.epoch))) throw new StoreWitnessRefused("generation");
  return { source, prior };
}
export function beginStoreWitness(input: Writer, cursor: number, dataVersion: number) {
  return enrolledWriter(input) ? prepareFenceCommit(input.database, cursor, dataVersion) : undefined;
}
function witnessVolumes(input: Commit, paths: Files) {
  if (process.platform !== "darwin") return { wal: undefined, machineSync: undefined };
  const { database, path } = input, { volume } = darwinWitness;
  if (readTextPragma(database, "journal_mode") !== "wal" || readIntPragma(database, "synchronous") !== 2) throw new StoreWitnessRefused("wal-sync");
  const control = volume(dirname(paths.pin)), machine = volume(dirname(paths.witness)), db = volume(path), wal = path + "-wal";
  if (volume(wal) !== db) throw new StoreWitnessRefused("wal-volume");
  const machineSync: "full" | "barrier" = machine === control ? "barrier" : "full";
  return { wal: db !== control || machine !== control ? wal : undefined, machineSync };
}
export function commitWithStoreWitness(input: Commit, commit: () => void) {
  const { admission, database, capture } = input, upgrade = input.upgrade?.source, transition = upgrade ? { upgrade } : {};
  if (!enrolledWriter(input)) return commit();
  const store = storeOwner(admission, admission.profileBinding.profileId), paths = files(store);
  withPrivateFileLock(store.control, paths.lock, held => {
    const prior = upgrade ? upgradePrior(store, paths, upgrade) : current(store, paths);
    if (prior?.version === 1) throw new StoreWitnessRefused("schema");
    if (input.upgrade && !same(input.upgrade.prior, prior)) throw new StoreWitnessRefused("replay");
    if (capture && (prior?.fences !== capture.digest || (capture.publication && capture.publication !== prior.publication))) throw new StoreWitnessRefused("replay");
    const fences = capture?.finish(input.high), next = imageOf(store, database, prior?.epoch ?? randomUUID(), { fences: fences?.digest });
    const before = upgrade ?? { generation: next.generation - 1, schemaVersion: next.schemaVersion };
    if (prior && (prior.generation !== before.generation || prior.schemaVersion !== before.schemaVersion)) throw new StoreWitnessRefused("generation");
    const volumes = witnessVolumes(input, paths);
    held.assertHeld();
    publish(paths, "pin", { current: prior, pending: next, ...transition }, "full");
    commit();
    if (volumes.wal) fsyncPath(volumes.wal, "full");
    held.assertHeld();
    settle(paths, next, prior, volumes.machineSync);
    fences?.settled(next.publication);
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
