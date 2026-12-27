import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { authorityContentFingerprint } from "../sqlite/authority-inspection.js";
import { publish, replaceWitnessFile, type PublicationGuard } from "../admission/store-witness-publication.js";
import type { LayoutFiles } from "./layout-files.js";
import { assertReadableStore, requireStoreWitness, StoreWitnessRefused } from "../admission/stopped-store-witness.js";
import { assertOwner, checkEnrollment, readSignedWitness, same, witnessFiles } from "../admission/store-witness-files.js";
import { Pin, StoreWitnessSchema } from "../admission/store-witness-schema.js";
import { readPrivateFile, withPrivateFileLock } from "../configuration/credential-safe-file.js";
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

export function legacyLayout(intent: FixedLayoutIntent) {
  return intent.control.some(entry => {
    const id = /^stopped-store-([0-9a-f-]+)\.enrolled$/iu.exec(entry.path)?.[1];
    return id !== undefined && entry.kind === "file" && entry.digest === hash(Buffer.from(id));
  });
}

export function needsLayoutConversion(intent: FixedLayoutIntent) {
  let pending = false;
  for (const plan of intent.profiles) {
    const source = layoutStore(intent, plan.profileId);
    if (source.current.version === 1) pending = true;
    else {
      const { store, paths, current, pin } = source;
      if (pin.pending || pin.upgrade || current.generation < plan.preAuthorityGeneration + 1
        || fileStatus(join(store.control, paths.lock), true)) throw new StoreWitnessRefused("stale");
      const verified = requireStoreWitness(store, plan.authorityPath, path => withReadonlyAuthoritySnapshot(path, database => {
        assertReadableStore(store, { database });
        return readMetaRow(database);
      }, 250, "reader"));
      if (!same(current, verified)) throw new StoreWitnessRefused("replay");
    }
  }
  return pending;
}

function provePublication(source: ReturnType<typeof layoutStore>, plan: FixedLayoutActivation, fingerprint?: string) {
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

export function completedLayoutWitness(intent: FixedLayoutIntent, plan: FixedLayoutActivation, conversion?: Conversion) {
  if (intent.phase !== "complete") throw new StoreWitnessRefused("transition");
  const source = layoutStore(intent, plan.profileId);
  const { store, paths } = source;
  if (fileStatus(join(store.control, paths.lock), true)) throw new StoreWitnessRefused("unproved");
  return withPrivateFileLock(store.control, paths.lock, held => {
    const locked = layoutStore(intent, plan.profileId);
    if (!same(locked.pin, source.pin) || !locked.paths.key.equals(paths.key)) throw new StoreWitnessRefused("replay");
    const proof = provePublication(locked, plan, conversion?.fingerprint);
    const marker = readPrivateFile(paths.enrolled, { label: "lock", maxBytes: 64 });
    const changed = marker?.bytes.equals(Buffer.from("2:" + plan.profileId)) === true;
    checkEnrollment(StoreWitnessRefused, paths, changed && locked.pin.pending ? locked.pin.pending : proof.published);
    held.assertHeld();
    if (conversion && locked.current.version === 1) convert(locked, proof, changed, conversion.files.guard(plan.profileId, held));
    held.assertHeld();
    return { image: locked.current, changed };
  }, "witness");
}
