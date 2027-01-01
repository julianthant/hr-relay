import { dirname, join } from "node:path";
import { randomUUID } from "node:crypto";
import { authorityContentFingerprint } from "../sqlite/authority-inspection.js";
import { publish, replaceWitnessFile, type PublicationGuard } from "../admission/store-witness-publication.js";
import type { LayoutFiles } from "./layout-files.js";
import type { readAuthorityRestoreJournal } from "../admission/installation-recovery.js";
import { assertReplayWitness, StoreWitnessRefused } from "../admission/stopped-store-witness.js";
import { assertOwner, checkEnrollment, readSignedWitness, same, witnessFiles } from "../admission/store-witness-files.js";
import { Pin, StoreWitnessSchema } from "../admission/store-witness-schema.js";
import { assertPrivateFileLockBytes, readPrivateFile, withPrivateFileLock } from "../configuration/credential-safe-file.js";
import { fileStatus } from "../file-identity.js";
import { readMetaRow } from "../sqlite/authority-connection.js";
import { withReadonlyAuthoritySnapshot } from "../sqlite/readonly-authority-snapshot.js";
import { witnessDigest } from "../sqlite/restore-fence-digest.js";
import { hash } from "./existing-data-backup-files.js";
import type { FixedLayoutActivation, FixedLayoutIntent } from "./fixed-layout-plan.js";

function layoutStore(intent: FixedLayoutIntent, profileId: string) {
  const target = join(intent.targetWorkspace, ".tracker");
  const store = { control: join(target, "control"), stateRoot: join(target, "data"), binding: { installationId: intent.installationId, profileId } };
  const paths = witnessFiles(StoreWitnessRefused, store);
  const pin = readSignedWitness(StoreWitnessRefused, paths, "pin", Pin);
  if (!pin?.current) throw new StoreWitnessRefused("missing");
  assertOwner(StoreWitnessRefused, store, pin.current);
  return { store, paths, pin, current: pin.current };
}

function originalVersion(intent: FixedLayoutIntent, profileId: string) {
  const name = "stopped-store-" + profileId;
  const markers = intent.control.filter(entry => entry.path === name + ".enrolled");
  const marker = markers[0];
  if (markers.length !== 1 || marker?.kind !== "file" || (marker.mode & 0o7777) !== 0o600
    || !intent.control.some(entry => entry.kind === "file" && entry.path === name + ".pin")
    || !intent.data.some(entry => entry.kind === "file" && entry.path === "machine/" + name + ".json")) throw new StoreWitnessRefused("enrollment");
  if (marker.size === profileId.length && marker.digest === hash(Buffer.from(profileId))) return 1;
  if (marker.size === profileId.length + 2 && marker.digest === hash(Buffer.from("2:" + profileId))) return 2;
  throw new StoreWitnessRefused("enrollment");
}

export function legacyLayout(intent: FixedLayoutIntent) {
  const ids = new Set(intent.profiles.map(plan => plan.profileId));
  for (const entry of intent.data) {
    const id = /^profiles\/([^/]+)\/state\.db$/u.exec(entry.path)?.[1];
    if (id && !ids.has(id)) throw new StoreWitnessRefused("missing");
  }
  const versions = intent.profiles.map(plan => originalVersion(intent, plan.profileId));
  return versions.includes(1);
}

type LaterRestore = ReturnType<typeof readAuthorityRestoreJournal>;
type LayoutCompletion = Readonly<{
  members(): readonly string[];
  lockOwners(): readonly string[];
  restore: LaterRestore;
}>;

function assertLaterWitnessLock({ store, paths }: ReturnType<typeof layoutStore>, completion?: LayoutCompletion) {
  const lock = readPrivateFile(join(store.control, paths.lock), { label: "lock", maxBytes: 4_096 });
  if (!lock) return;
  if (!completion?.lockOwners().includes(store.binding.profileId)) throw new StoreWitnessRefused("unproved");
  assertPrivateFileLockBytes(lock.bytes);
  const journal = completion.restore;
  if (!journal) return;
  const { restore } = journal;
  const expected = restore.profile.loss?.witness;
  if (!expected || journal.installationId !== store.binding.installationId || !same(restore.profile.binding, store.binding)
    || restore.authorityPath !== join(store.stateRoot, "profiles", store.binding.profileId, "state.db")) throw new StoreWitnessRefused("foreign");
  assertReplayWitness(store, expected, restore.operationId, journal.invalidation !== undefined);
}

function assertLaterPublication(source: ReturnType<typeof layoutStore>, plan: FixedLayoutActivation, members?: readonly string[], completion?: LayoutCompletion) {
  const { store, paths, current, pin } = source;
  if (current.generation < plan.preAuthorityGeneration + 1 || pin.upgrade) throw new StoreWitnessRefused("stale");
  checkEnrollment(StoreWitnessRefused, paths, current);
  const published = readSignedWitness(StoreWitnessRefused, paths, "witness", StoreWitnessSchema);
  if (!published) throw new StoreWitnessRefused("missing");
  const removed = members && !members.includes(plan.profileId);
  if (removed && fileStatus(dirname(plan.authorityPath), true)) throw new StoreWitnessRefused("unproved");
  const next = pin.pending;
  if (!next) {
    if (!same(published, current)) throw new StoreWitnessRefused("stale");
    assertLaterWitnessLock(source, completion);
    return;
  }
  if (fileStatus(join(store.control, paths.lock), true)) throw new StoreWitnessRefused("unproved");
  if (!members || removed || !same(published, current) && !same(published, next)) throw new StoreWitnessRefused("transition");
  assertLaterSuccessor(source, completion?.restore);
}

function assertLaterSuccessor({ store, pin, current }: ReturnType<typeof layoutStore>, restore?: LaterRestore) {
  const next = pin.pending;
  if (next?.version !== 2 || pin.replaced || next.publication === current.publication) throw new StoreWitnessRefused("transition");
  assertOwner(StoreWitnessRefused, store, next);
  if (next.epoch === current.epoch) return;
  if (restore?.restore.operationId !== next.epoch || restore.installationId !== store.binding.installationId
    || !same(restore.restore.profile.binding, store.binding) || restore.source.installationId !== store.binding.installationId
    || restore.source.stateRoot !== store.stateRoot || restore.restore.authorityPath !== join(store.stateRoot, "profiles", current.profileId, "state.db")
    || restore.restore.sourceDatabaseIdentity !== next.sourceDatabaseIdentity) throw new StoreWitnessRefused("foreign");
}

export function needsLayoutConversion(intent: FixedLayoutIntent, completion?: LayoutCompletion) {
  const sources = intent.profiles.map(plan => {
    const source = layoutStore(intent, plan.profileId);
    if (source.current.version === 1 && originalVersion(intent, plan.profileId) !== 1) throw new StoreWitnessRefused("replay");
    return { plan, source };
  });
  if (sources.some(({ source }) => source.current.version === 1)) {
    if (completion?.restore) throw new Error("fixed-layout-restore-pending");
    for (const { plan, source } of sources) {
      if (fileStatus(join(source.store.control, source.paths.lock), true)) throw new StoreWitnessRefused("unproved");
      conversionMarker(source, signedPublication(source, plan));
    }
    return true;
  }
  const members = completion?.members();
  for (const { plan, source } of sources) assertLaterPublication(source, plan, members, completion);
  return false;
}

function signedPublication(source: ReturnType<typeof layoutStore>, plan: FixedLayoutActivation) {
  const { store, paths, pin, current } = source;
  const published = readSignedWitness(StoreWitnessRefused, paths, "witness", StoreWitnessSchema);
  if (!published || pin.upgrade || pin.replaced || current.generation !== plan.preAuthorityGeneration + 1) throw new StoreWitnessRefused("transition");
  const next = pin.pending;
  if (next) {
    if (current.version !== 1 || next.version !== 2 || next.publication === current.publication
      || !same(next, { ...current, version: 2, publication: next.publication, fences: next.fences })
      || !same(published, current) && !same(published, next)) throw new StoreWitnessRefused("transition");
  } else if (!same(published, current)) throw new StoreWitnessRefused("stale");
  assertOwner(StoreWitnessRefused, store, published);
  return published;
}

function provePublication(source: ReturnType<typeof layoutStore>, plan: FixedLayoutActivation, fingerprint?: string) {
  const published = signedPublication(source, plan);
  const { current, pin: { pending: next } } = source;
  const fences = withReadonlyAuthoritySnapshot(plan.authorityPath, database => {
    const meta = readMetaRow(database);
    if (meta.installation_id !== current.installationId || meta.profile_id !== current.profileId || meta.schema_version !== current.schemaVersion
      || meta.authority_generation !== current.generation || current.fences !== witnessDigest(database, current.version)
      || next && next.fences !== witnessDigest(database, next.version)) throw new StoreWitnessRefused("generation");
    if (fingerprint !== undefined && authorityContentFingerprint(database) !== fingerprint) throw new StoreWitnessRefused("replay");
    return fingerprint && current.version === 1 ? witnessDigest(database, 2) : current.fences;
  }, 250, "reader");
  return { published, fences };
}

type Conversion = Readonly<{ files: LayoutFiles; fingerprint: string }>;

function convert(source: ReturnType<typeof layoutStore>, proof: ReturnType<typeof provePublication>, changed: boolean, guard: PublicationGuard) {
  const { current, pin } = source;
  const paths = { ...source.paths, guard };
  const next = pin.pending ?? { ...current, version: 2 as const, publication: randomUUID(), fences: proof.fences };
  guard.check();
  if (!pin.pending) publish(paths, "pin", { current, pending: next }, "full");
  if (!changed) replaceWitnessFile(paths.enrolled, Buffer.from("2:" + current.profileId), "full", guard);
  if (!same(proof.published, next)) publish(paths, "witness", next, "full");
  publish(paths, "pin", { current: next }, "full");
  guard.check();
}

function conversionMarker(source: ReturnType<typeof layoutStore>, published: ReturnType<typeof provePublication>["published"]) {
  const { paths, current, pin } = source;
  const marker = readPrivateFile(paths.enrolled, { label: "lock", maxBytes: 64 });
  const changed = marker?.bytes.equals(Buffer.from("2:" + current.profileId)) === true;
  checkEnrollment(StoreWitnessRefused, paths, changed && pin.pending ? pin.pending : published);
  return changed;
}

export function completedLayoutWitness(intent: FixedLayoutIntent, plan: FixedLayoutActivation, conversion: Conversion | "preflight" | "held") {
  if (intent.phase !== "complete") throw new StoreWitnessRefused("transition");
  const source = layoutStore(intent, plan.profileId);
  const { store, paths } = source;
  if (fileStatus(join(store.control, paths.lock), true)) throw new StoreWitnessRefused("unproved");
  if (conversion === "preflight") {
    const proof = provePublication(source, plan);
    return { image: source.current, changed: conversionMarker(source, proof.published) };
  }
  return withPrivateFileLock(store.control, paths.lock, held => {
    const locked = layoutStore(intent, plan.profileId);
    if (!same(locked.pin, source.pin) || !locked.paths.key.equals(paths.key)) throw new StoreWitnessRefused("replay");
    const proof = provePublication(locked, plan, conversion === "held" ? undefined : conversion.fingerprint);
    const changed = conversionMarker(locked, proof.published);
    held.assertHeld();
    if (conversion !== "held" && locked.current.version === 1) convert(locked, proof, changed, conversion.files.guard(plan.profileId, held));
    held.assertHeld();
    return { image: locked.current, changed };
  }, "witness");
}
