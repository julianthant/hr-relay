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
import { signedDigests, provesCheckpointMismatch, type ReadDescriptors } from "../sqlite/checkpoint-witness.js";
import { authoritySourceDatabaseIdentity } from "../sqlite/database-identity.js";
import { withReadonlyAuthoritySnapshot } from "../sqlite/readonly-authority-snapshot.js";
import { advanceRestoreFenceDigest, captureRestoreWriteFenceProof } from "../sqlite/restore-write-fences.js";
import type { RuntimeAdmission } from "./admission.js";

const digest = z.string().regex(/^[0-9a-f]{64}$/u);
const StoreWitnessSchema = z.strictObject({
  version: z.literal(1), installationId: z.uuid(), profileId: z.uuid(), sourceDatabaseIdentity: digest,
  schemaVersion: z.number().int().positive(), generation: z.number().int().nonnegative(),
  epoch: z.uuid(), publication: z.uuid(), fences: digest, checkpoints: digest.optional(),
});
export const LostStoreSchema = z.strictObject({
  witness: StoreWitnessSchema,
  file: z.strictObject({ sha256: z.string().regex(/^[0-9a-f]{64}$/u), byteSize: z.number().int().nonnegative() }).nullable(),
});
type StoreWitness = z.infer<typeof StoreWitnessSchema>;
const UpgradeSource = z.strictObject({
  schemaVersion: StoreWitnessSchema.shape.schemaVersion, generation: StoreWitnessSchema.shape.generation, fingerprint: digest,
});
type UpgradeSource = z.infer<typeof UpgradeSource>;
const Pin = z.strictObject({
  current: StoreWitnessSchema.nullable(), pending: StoreWitnessSchema.optional(), replaced: StoreWitnessSchema.optional(),
  upgrade: UpgradeSource.optional(),
});
type Head = z.infer<typeof Pin>;
type Store = Readonly<{ control: string; stateRoot: string; binding: ProfileDatabaseBinding }>;
type Source = Parameters<typeof readMetaRow>[0];

export class StoreWitnessRefused extends Error {
  readonly code = "STORAGE_STOPPED_STORE_WITNESS_REFUSED";
  constructor(reason: string, cause?: unknown) {
    super(`stopped-store-witness-${reason}`, { cause });
    this.name = "StoreWitnessRefused";
  }
}

export function storeOwner(machine: RuntimeAdmission, profileId: string): Store {
  const context = machine.readInstallationContext();
  if (context === undefined) throw new StoreWitnessRefused("owner-required");
  return { control: join(context.workspace, ".tracker", "control"), stateRoot: context.locator.stateRoot,
    binding: { installationId: context.locator.installationId, profileId: z.uuid().parse(profileId) } };
}
function files(store: Store) {
  const { control, stateRoot, binding } = store;
  const machine = join(stateRoot, "machine"), name = `stopped-store-${binding.profileId}`;
  if (!noSymlinkAncestry(control, new Map()) || !noSymlinkAncestry(machine, new Map())) throw new StoreWitnessRefused("root");
  const key = readPrivateFile(join(machine, "profile-pepper"), { label: "lock", maxBytes: 32 });
  if (key?.bytes.length !== 32) throw new StoreWitnessRefused("key");
  return { enrolled: join(control, name + ".enrolled"), pin: join(control, name + ".pin"), witness: join(machine, name + ".json"), lock: name + ".lock", key: key.bytes };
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
function same(left: unknown, right: unknown) {
  return canonicalJsonStringify(left) === canonicalJsonStringify(right);
}
function assertOwner(store: Store, image: StoreWitness) {
  if (image.installationId !== store.binding.installationId || image.profileId !== store.binding.profileId
    || image.sourceDatabaseIdentity !== authoritySourceDatabaseIdentity({ kind: "profile", binding: store.binding })) throw new StoreWitnessRefused("foreign");
}
function current(store: Store, paths: Files): StoreWitness {
  const pin = read(paths, "pin", Pin), image = read(paths, "witness", StoreWitnessSchema);
  if (!pin || !image) throw new StoreWitnessRefused("missing");
  if (pin.pending || !same(pin.current, image)) throw new StoreWitnessRefused("stale");
  assertOwner(store, image);
  assertEnrollment(paths, image.profileId);
  return image;
}

export function requireStoreWitness(store: Store, livePath?: string): StoreWitness {
  const paths = files(store);
  return withPrivateFileLock(store.control, paths.lock, () => {
    const image = current(store, paths);
    if (livePath) {
      const meta = withReadonlyAuthoritySnapshot(livePath, readMetaRow);
      if (meta.authority_generation !== image.generation || meta.schema_version !== image.schemaVersion) throw new StoreWitnessRefused("generation");
    }
    return image;
  });
}
function imageOf(store: Store, database: Source, epoch: string, digests: Pick<StoreWitness, "fences" | "checkpoints">): StoreWitness {
  const meta = readMetaRow(database);
  if (meta.installation_id !== store.binding.installationId || meta.profile_id !== store.binding.profileId) throw new StoreWitnessRefused("binding");
  return StoreWitnessSchema.parse({ version: 1, ...store.binding,
    sourceDatabaseIdentity: authoritySourceDatabaseIdentity({ kind: "profile", binding: store.binding }),
    epoch, publication: randomUUID(), schemaVersion: meta.schema_version, generation: meta.authority_generation,
    ...digests });
}
function assertUnenrolled(paths: Files) {
  if (readPrivateFile(paths.enrolled, { label: "lock", maxBytes: 64 }) || read(paths, "witness", StoreWitnessSchema)) {
    throw new StoreWitnessRefused("pin-missing");
  }
}
export function assertReadableStore(store: Store, source?: { database: Source; fences: string }) {
  const paths = files(store);
  if (!read(paths, "pin", Pin)) return assertUnenrolled(paths);
  const prior = current(store, paths);
  if (source && !matches(prior, imageOf(store, source.database, prior.epoch, { fences: source.fences }))) {
    throw new StoreWitnessRefused("generation");
  }
}

function assertEnrollment(paths: Files, profileId: string, initial = false) {
  const identity = Buffer.from(profileId);
  try {
    const marker = readPrivateFile(paths.enrolled, { label: "lock", maxBytes: identity.length });
    if (marker?.bytes.equals(identity)) return;
    if (marker || !initial) throw new StoreWitnessRefused("enrollment");
    writePrivateStage(paths.enrolled, identity);
    fsyncPath(dirname(paths.enrolled));
  } catch (error) {
    if (hasUnprovedSourceClosure(error) || error instanceof StoreWitnessRefused) throw error;
    throw new StoreWitnessRefused("enrollment", error);
  }
}
function settle(paths: Files, image: StoreWitness, prior?: StoreWitness | null, sync?: "full" | "barrier") {
  assertEnrollment(paths, image.profileId, prior === null);
  publish(paths, "witness", image, sync);
  publish(paths, "pin", prior && prior.epoch !== image.epoch ? { current: image, replaced: prior } : { current: image }, sync && "full");
}
function matches(image: StoreWitness, observed: StoreWitness) {
  const { checkpoints: _prior, ...expected } = image;
  const { checkpoints: _current, ...actual } = observed;
  return same({ ...actual, publication: image.publication, epoch: image.epoch }, expected);
}
function reconcile(store: Store, paths: Files, observed: StoreWitness, pin: Head) {
  const published = read(paths, "witness", StoreWitnessSchema) ?? null;
  if (!pin.pending || (!same(published, pin.current) && !same(published, pin.pending))) throw new StoreWitnessRefused("transition");
  assertOwner(store, pin.pending);
  if (matches(pin.pending, observed)) return settle(paths, pin.pending, pin.current);
  if (pin.current && matches(pin.current, observed) && same(published, pin.current)) return settle(paths, pin.current);
  throw new StoreWitnessRefused("unproved");
}

function provesStartupMismatch(db: Source, prior: StoreWitness, image: StoreWitness, descriptors: ReadDescriptors) {
  if (prior.fences === image.fences || prior.schemaVersion !== image.schemaVersion || prior.generation !== image.generation) return false;
  try { return provesCheckpointMismatch(db, prior, descriptors); }
  catch (error) {
    if (hasUnprovedSourceClosure(error)) throw error;
    throw new StoreWitnessRefused("generation", error);
  }
}
function observeStore(db: Source, store: Store, pin: Head | undefined, input: {
  mode: "enroll" | "stop" | "restore"; operationId: string | undefined; descriptors: ReadDescriptors | undefined;
}) {
  const epoch = input.operationId ?? pin?.current?.epoch ?? randomUUID();
  if (!pin || (!pin.pending && input.mode !== "enroll")) return imageOf(store, db, epoch, signedDigests(db));
  using proof = captureRestoreWriteFenceProof(readSource => readSource(db));
  const image = imageOf(store, db, epoch, { fences: proof.digest });
  if (!pin.pending && pin.current && input.descriptors && provesStartupMismatch(db, pin.current, image, input.descriptors)) return undefined;
  return image;
}
export function inspectStoppedStore(store: Store, mode: "enroll" | "stop" | "restore", operationId?: string, descriptors?: ReadDescriptors) {
  const paths = files(store), path = join(store.stateRoot, "profiles", store.binding.profileId, "state.db");
  const pin = read(paths, "pin", Pin);
  const previous = pin?.current ?? null;
  const observed = withReadonlyAuthoritySnapshot(path, db => observeStore(db, store, pin, { mode, operationId, descriptors }));
  if (!observed) {
    if (!same(current(store, paths), previous)) throw new StoreWitnessRefused("stale");
    return;
  }
  if (pin?.pending) return reconcile(store, paths, observed, pin);
  if (pin) {
    const prior = current(store, paths);
    if ((mode !== "restore" || prior.epoch === operationId) && !matches(prior, observed)) throw new StoreWitnessRefused("generation");
    if (mode === "enroll" || prior.epoch === operationId) return;
  } else {
    if (mode === "stop") throw new StoreWitnessRefused("pin-missing");
    assertUnenrolled(paths);
  }
  publish(paths, "pin", { current: previous, pending: observed });
  settle(paths, observed, previous);
}

function upgradePrior(store: Store, paths: Files, source: UpgradeSource) {
  const pin = read(paths, "pin", Pin);
  if (!pin) {
    assertUnenrolled(paths);
    return null;
  }
  if (!pin.pending) return current(store, paths);
  assertOwner(store, pin.pending);
  if (!pin.upgrade || !same(pin.upgrade, source)) throw new StoreWitnessRefused("upgrade-source");
  if (pin.current) {
    assertOwner(store, pin.current);
    assertEnrollment(paths, pin.current.profileId);
    if (!same(read(paths, "witness", StoreWitnessSchema) ?? null, pin.current)) throw new StoreWitnessRefused("transition");
  } else assertUnenrolled(paths);
  return pin.current;
}

export function inspectStartupStore(machine: RuntimeAdmission, profileId: string,
  inspection: { schemaVersion: number; authorityGeneration: number; authorityContentFingerprint: string }, descriptors?: ReadDescriptors) {
  machine.machine.assertOfflineMaintenance(machine.machine.maintenanceOperation());
  const store = storeOwner(machine, profileId);
  if (inspection.schemaVersion === CURRENT_AUTHORITY_SCHEMA_VERSION) return inspectStoppedStore(store, "enroll", undefined, descriptors);
  upgradePrior(store, files(store), { schemaVersion: inspection.schemaVersion, generation: inspection.authorityGeneration,
    fingerprint: inspection.authorityContentFingerprint });
}

type Delta = Readonly<{ cursor: number; high: number; dataVersion: number; tables: ReadonlySet<string> }>;
type Commit = Readonly<{ admission: RuntimeAdmission; database: Source; path: string; upgrade?: UpgradeSource; delta?: Delta | undefined }>;
type Cache = Readonly<{
  publication: string; high: number; dataVersion: number; schema: number; proof: ReturnType<typeof advanceRestoreFenceDigest>;
}>;
const committed = new WeakMap<Source, Cache>();
const unrelated = new Set(["worker_slots", "worker_pools", "auth_leases", "notifications", "notification_states"]);
function commitDigest({ database, delta, upgrade }: Commit, prior: StoreWitness | null) {
  if (!prior || !delta || upgrade) return undefined;
  const cache = committed.get(database);
  const schema = readIntPragma(database, "schema_version");
  const reusable = cache && cache.publication === prior.publication && cache.proof.digest === prior.fences
    && cache.high === delta.cursor && cache.dataVersion === delta.dataVersion && cache.schema === schema;
  const previous = reusable ? cache.proof : undefined;
  const unchanged = [...delta.tables].every(name => unrelated.has(name));
  const proof = unchanged ? previous : advanceRestoreFenceDigest(database, delta.tables, previous);
  const digests = unchanged ? { fences: prior.fences, ...(prior.checkpoints && { checkpoints: prior.checkpoints }) }
    : signedDigests(database, proof);
  return { digests, cache: proof && { proof, schema, high: delta.high, dataVersion: delta.dataVersion } };
}

function witnessVolumes(input: Commit, paths: Files) {
  if (process.platform !== "darwin") return { wal: undefined, machineSync: undefined };
  const { database, path } = input;
  if (readTextPragma(database, "journal_mode") !== "wal" || readIntPragma(database, "synchronous") !== 2) {
    throw new StoreWitnessRefused("wal-sync");
  }
  const { volume } = darwinWitness;
  const control = volume(dirname(paths.pin)), machine = volume(dirname(paths.witness)), db = volume(path);
  const wal = path + "-wal";
  if (volume(wal) !== db) throw new StoreWitnessRefused("wal-volume");
  const machineSync: "full" | "barrier" = machine === control ? "barrier" : "full";
  return { wal: db !== control || machine !== control ? wal : undefined, machineSync };
}

export function commitWithStoreWitness(input: Commit, commit: () => void) {
  const { admission, database, path, upgrade } = input;
  if (path !== join(admission.stateRoot, "state.db") || admission.checks.isProfileInitialization()
    || admission.readInstallationContext() === undefined) return commit();
  const store = storeOwner(admission, admission.profileBinding.profileId), paths = files(store);
  withPrivateFileLock(store.control, paths.lock, held => {
    const prior = upgrade ? upgradePrior(store, paths, upgrade) : current(store, paths);
    const fences = commitDigest(input, prior);
    const next = imageOf(store, database, prior?.epoch ?? randomUUID(), fences?.digests ?? signedDigests(database));
    const before = upgrade ?? { generation: next.generation - 1, schemaVersion: next.schemaVersion };
    if (prior && (prior.generation !== before.generation || prior.schemaVersion !== before.schemaVersion)) throw new StoreWitnessRefused("generation");
    const volumes = witnessVolumes(input, paths);
    held.assertHeld();
    publish(paths, "pin", { current: prior, pending: next, ...(upgrade ? { upgrade } : {}) }, "full");
    commit();
    if (volumes.wal) fsyncPath(volumes.wal, "full");
    held.assertHeld();
    settle(paths, next, prior, volumes.machineSync);
    if (fences?.cache) committed.set(database, { ...fences.cache, publication: next.publication });
    else committed.delete(database);
  }, "witness");
}

export function assertReplayWitness(store: Store, expected: StoreWitness, operationId: string, settling: boolean) {
  const paths = files(store), pin = read(paths, "pin", Pin);
  assertOwner(store, expected);
  assertEnrollment(paths, expected.profileId);
  if (settling && pin?.pending?.epoch === operationId && same(pin.current, expected)) return;
  const image = current(store, paths);
  if (!same(image, expected) && !(settling && image.epoch === operationId && image.fences === expected.fences && same(pin?.replaced ?? null, expected))) {
    throw new StoreWitnessRefused("replay");
  }
}
