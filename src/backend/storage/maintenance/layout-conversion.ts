import { join } from "node:path";
import type { RuntimeAdmission } from "../admission/admission.js";
import { inspectStartupStore, StoreWitnessRefused } from "../admission/stopped-store-witness.js";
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

export function needsLayoutConversion(intent: FixedLayoutIntent) {
  return intent.profiles.some(({ profileId }) => {
    const marker = intent.control.find(row => row.path === "stopped-store-" + profileId + ".enrolled");
    if (marker?.kind !== "file") throw new StoreWitnessRefused("enrollment");
    return marker.digest === hash(Buffer.from(profileId)) && layoutStore(intent, profileId).current.version === 1;
  });
}

function provePublication(source: ReturnType<typeof layoutStore>, plan: FixedLayoutActivation) {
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
  withReadonlyAuthoritySnapshot(plan.authorityPath, database => {
    const meta = readMetaRow(database);
    if (meta.installation_id !== current.installationId || meta.profile_id !== current.profileId || meta.schema_version !== current.schemaVersion
      || meta.authority_generation !== current.generation || current.fences !== witnessDigest(database, current.version)
      || next && next.fences !== witnessDigest(database, next.version)) throw new StoreWitnessRefused("generation");
  });
  return published;
}

type Conversion = Readonly<{ machine: RuntimeAdmission; inspection: Parameters<typeof inspectStartupStore>[2] }>;

export function completedLayoutWitness(intent: FixedLayoutIntent, plan: FixedLayoutActivation, conversion?: Conversion) {
  if (intent.phase !== "complete") throw new StoreWitnessRefused("transition");
  const source = layoutStore(intent, plan.profileId);
  const { store, paths } = source;
  if (fileStatus(join(store.control, paths.lock), true)) throw new StoreWitnessRefused("unproved");
  return withPrivateFileLock(store.control, paths.lock, held => {
    const locked = layoutStore(intent, plan.profileId);
    if (!same(locked.pin, source.pin) || !locked.paths.key.equals(paths.key)) throw new StoreWitnessRefused("replay");
    const published = provePublication(locked, plan);
    const marker = readPrivateFile(paths.enrolled, { label: "lock", maxBytes: 64 });
    const changed = marker?.bytes.equals(Buffer.from("2:" + plan.profileId)) === true;
    checkEnrollment(StoreWitnessRefused, paths, changed && locked.pin.pending ? locked.pin.pending : published);
    if (conversion && locked.current.version === 1) {
      if (conversion.machine.stateRoot !== store.stateRoot || conversion.machine.locator.installationId !== store.binding.installationId
        || conversion.inspection.authorityGeneration !== locked.current.generation || conversion.inspection.schemaVersion !== locked.current.schemaVersion) {
        throw new StoreWitnessRefused("binding");
      }
      held.assertHeld();
      inspectStartupStore(conversion.machine, plan.profileId, conversion.inspection);
      held.assertHeld();
    }
    return { image: locked.current, changed };
  }, "witness");
}
