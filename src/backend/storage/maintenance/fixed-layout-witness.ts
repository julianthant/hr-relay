import { readdirSync } from "node:fs";
import { join } from "node:path";
import { ProfileOperationSchema } from "../../../models/profiles/profile.js";
import { matchesProfileRegistryContinuity, readProfileOperations, readProfilePublicationSource } from "../admission/installation/profile-registry-evidence.js";
import { CURRENT_AUTHORITY_SCHEMA_VERSION } from "../../../models/config/authority-schema-versions.js";
import { canonicalJsonStringify } from "../../../rules/validation/canonical-json.js";
import { authorityContentFingerprint } from "../sqlite/authority-inspection.js";
import { AuthorityBackupManifestSchema } from "../sqlite/recovery-contracts.js";
import { readMetaRow } from "../sqlite/authority-connection.js";
import { withReadonlyAuthoritySnapshot } from "../sqlite/readonly-authority-snapshot.js";
import { assertReadableStore, requireStoreWitness } from "../admission/stopped-store-witness.js";
import { numericFileIdentity, fileStatus, privateFileNumber } from "../file-identity.js";
import { hasUnprovedSourceClosure } from "../source-closure.js";
import { file, hash } from "./existing-data-backup-files.js";
import { fixedLayoutEntries, type FixedLayoutActivation, type FixedLayoutIntent, type FixedLayoutRewrite } from "./fixed-layout-plan.js";
import { completedLayoutWitness } from "./layout-conversion.js";

export function bindLayoutDatabase(path: string) {
  const physical = fileStatus(path);
  return () => {
    const observed = fileStatus(path, true);
    if (observed === undefined || !observed.isFile() || observed.isSymbolicLink() || privateFileNumber(observed.nlink) !== 1
      || observed.dev !== physical.dev || observed.ino !== physical.ino || observed.mode !== physical.mode || observed.uid !== physical.uid) throw new Error("fixed-layout-database-changed");
  };
}

type WitnessRewrite = FixedLayoutRewrite & { tree: "data" | "control" };

function witnessFile(intent: FixedLayoutIntent, tree: WitnessRewrite["tree"], path: string): WitnessRewrite {
  const prior = intent[tree].find(entry => entry.path === path);
  if (prior?.kind !== "file") throw new Error("fixed-layout-entry-changed");
  const after = hash(file(join(intent.targetWorkspace, ".tracker", tree, path)).bytes);
  return { tree, path, before: prior.digest, after };
}

export function layoutWitnessRewrites(intent: FixedLayoutIntent, plan: FixedLayoutActivation): WitnessRewrite[] {
  const target = join(intent.targetWorkspace, ".tracker"), name = `stopped-store-${plan.profileId}`;
  const binding = { installationId: intent.installationId, profileId: plan.profileId };
  try {
    const witness = witnessFile(intent, "data", `machine/${name}.json`), pin = witnessFile(intent, "control", name + ".pin");
    const store = { control: join(target, "control"), stateRoot: join(target, "data"), binding };
    if (fileStatus(join(store.control, name + ".lock"), true)) throw new Error("fixed-layout-entry-changed");
    const completed = intent.phase === "complete" ? completedLayoutWitness(intent, plan) : undefined;
    const image = completed?.image ?? requireStoreWitness(store, plan.authorityPath, path => withReadonlyAuthoritySnapshot(path, database => {
      assertReadableStore(store, { database });
      return readMetaRow(database);
    }));
    if (image.generation === plan.preAuthorityGeneration) return [];
    if (image.generation !== plan.preAuthorityGeneration + 1 || witness.before === witness.after || pin.before === pin.after) throw new Error("fixed-layout-entry-changed");
    const marker = witnessFile(intent, "control", name + ".enrolled");
    if (completed?.changed && marker.before === hash(Buffer.from(plan.profileId)) && marker.after === hash(Buffer.from("2:" + plan.profileId))) {
      return [witness, pin, marker];
    }
    return [witness, pin];
  } catch (cause) {
    if (hasUnprovedSourceClosure(cause)) throw cause;
    throw new Error("fixed-layout-entry-changed", { cause });
  }
}

function layoutPrestate(intent: FixedLayoutIntent, plan: FixedLayoutActivation, locked: boolean) {
  const root = join(intent.targetWorkspace, ".tracker"), name = "stopped-store-" + plan.profileId;
  const path = "profiles/" + plan.profileId + "/state.db";
  const control = fixedLayoutEntries(join(root, "control")).filter(row => !locked || row.path !== name + ".lock");
  const data = fixedLayoutEntries(join(root, "data")).filter(row => ![path, path + "-wal", path + "-shm"].includes(row.path));
  const journal = readdirSync(root).sort().filter(entry => entry !== "data" && entry !== "control").map(entry => {
    const record = file(join(root, entry));
    return { entry, ...numericFileIdentity(record.identity), digest: hash(record.bytes) };
  });
  for (const [entries, original, leaf] of [[data, intent.data, "machine/" + name + ".json"], [control, intent.control, name + ".pin"]] as const) {
    const expected = original.find(row => row.path === leaf);
    if (expected?.kind !== "file" || canonicalJsonStringify(entries.find(row => row.path === leaf)) !== canonicalJsonStringify(expected)) {
      throw new Error("fixed-layout-entry-changed");
    }
  }
  return canonicalJsonStringify({ data, control, journal });
}

export function bindLayoutPrestate(intent: FixedLayoutIntent, plan: FixedLayoutActivation) {
  const marker = intent.control.find(row => row.path === "stopped-store-" + plan.profileId + ".enrolled");
  const original = intent.control.find(row => row.path === "stopped-store-" + plan.profileId + ".pin");
  const initial = marker?.kind === "file" && marker.digest === hash(Buffer.from(plan.profileId))
    && original?.kind === "file" && original.digest === hash(file(join(intent.targetWorkspace, ".tracker", "control", original.path)).bytes)
    ? layoutPrestate(intent, plan, false) : undefined;
  return (locked: boolean) => {
    if (!initial || initial !== layoutPrestate(intent, plan, locked)) throw new Error("fixed-layout-entry-changed");
  };
}

export function assertLayoutBackupBytes(stateRoot: string, installationId: string, plan: FixedLayoutActivation) {
  const path = join(stateRoot, "profiles", plan.profileId, "backups", "authority", plan.backupFileName);
  const bytes = file(path + ".manifest.json").bytes;
  const manifest = AuthorityBackupManifestSchema.parse(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)));
  if (hash(bytes) !== plan.backupManifestSha256 || manifest.sha256 !== plan.backupSha256 || manifest.backupFileName !== plan.backupFileName
    || manifest.installationId !== installationId || manifest.profileId !== plan.profileId || manifest.schemaVersion !== CURRENT_AUTHORITY_SCHEMA_VERSION
    || manifest.authorityGeneration !== plan.preAuthorityGeneration || manifest.authorityContentFingerprint !== plan.preAuthorityContentFingerprint
    || hash(file(path, "authority database").bytes) !== plan.backupSha256) throw new Error("fixed-layout-backup-changed");
}

export function assertMovingWitnesses(intent: FixedLayoutIntent, stateRoot: string, control: string) {
  const locator = { schemaVersion: 3 as const, generation: 0 as const, installationId: intent.installationId, stateRoot, artifactRoot: join(stateRoot, "artifacts") };
  const registry = readProfilePublicationSource(control, locator);
  if (!matchesProfileRegistryContinuity(locator, registry)) throw new Error("fixed-layout-registry-changed");
  const ids = new Set(registry.document.profiles.map(row => row.profileId));
  for (const operation of readProfileOperations(stateRoot, ProfileOperationSchema)) {
    if (operation.kind === "sign-up" && (operation.credentials.phase !== "planned"
      || fileStatus(join(stateRoot, "profiles", operation.profileId, "state.db"), true)
      || fileStatus(join(stateRoot, "machine", "credential-keys", operation.profileId + ".json"), true))) ids.add(operation.profileId);
  }
  if (ids.size !== intent.profiles.length || intent.profiles.some(plan => !ids.has(plan.profileId))) throw new Error("fixed-layout-profile-membership-mismatch");
  for (const plan of intent.profiles) {
    const binding = { installationId: intent.installationId, profileId: plan.profileId };
    const store = { stateRoot, control, binding };
    assertLayoutBackupBytes(stateRoot, intent.installationId, plan);
    if (fileStatus(join(control, "stopped-store-" + plan.profileId + ".lock"), true)) throw new Error("fixed-layout-entry-changed");
    const image = requireStoreWitness(store, join(stateRoot, "profiles", plan.profileId, "state.db"), path => withReadonlyAuthoritySnapshot(path, database => {
      assertReadableStore(store, { database });
      if (authorityContentFingerprint(database) !== plan.preAuthorityContentFingerprint) throw new Error("fixed-layout-activation-baseline-changed");
      return readMetaRow(database);
    }));
    if (image.schemaVersion !== CURRENT_AUTHORITY_SCHEMA_VERSION || image.generation !== plan.preAuthorityGeneration) throw new Error("fixed-layout-entry-changed");
  }
}
