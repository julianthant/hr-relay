import { join } from "node:path";
import { CURRENT_AUTHORITY_SCHEMA_VERSION } from "../../../models/config/authority-schema-versions.js";
import { authoritySourceDatabaseIdentity } from "../sqlite/database-identity.js";
import { assertBackupLogFiles } from "../sqlite/backup-inspection.js";
import { expectedBackupLogs, sqliteCompanions } from "../sqlite/backup-manifests.js";
import { AuthorityBackupManifestSchema } from "../sqlite/recovery-contracts.js";
import { readMetaRow } from "../sqlite/authority-connection.js";
import { withReadonlyAuthoritySnapshot } from "../sqlite/readonly-authority-snapshot.js";
import { assertReadableStore, requireStoreWitness } from "../admission/stopped-store-witness.js";
import { fileStatus, privateFileNumber } from "../file-identity.js";
import { hasUnprovedSourceClosure } from "../source-closure.js";
import { file, hash } from "./existing-data-backup-files.js";
import type { FixedLayoutActivation, FixedLayoutIntent, FixedLayoutRewrite } from "./fixed-layout-plan.js";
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

function configuringImage(store: Parameters<typeof assertReadableStore>[0], path: string, mode: "preflight" | "held") {
  if (mode === "preflight") return withReadonlyAuthoritySnapshot(path, database => {
    const pin = assertReadableStore(store, { database });
    if (!pin?.current || pin.upgrade) throw new Error("fixed-layout-entry-changed");
    return pin.current;
  }, 250, "reader");
  return requireStoreWitness(store, path, source => withReadonlyAuthoritySnapshot(source, database => {
    assertReadableStore(store, { database });
    return readMetaRow(database);
  }));
}

export function layoutWitnessRewrites(intent: FixedLayoutIntent, plan: FixedLayoutActivation, mode: "preflight" | "held"): WitnessRewrite[] {
  const target = join(intent.targetWorkspace, ".tracker"), name = `stopped-store-${plan.profileId}`;
  const binding = { installationId: intent.installationId, profileId: plan.profileId };
  try {
    const witness = witnessFile(intent, "data", `machine/${name}.json`), pin = witnessFile(intent, "control", name + ".pin");
    const store = { control: join(target, "control"), stateRoot: join(target, "data"), binding };
    if (fileStatus(join(store.control, name + ".lock"), true)) throw new Error("fixed-layout-entry-changed");
    const completed = intent.phase === "complete" ? completedLayoutWitness(intent, plan, mode) : undefined;
    const image = completed?.image ?? configuringImage(store, plan.authorityPath, mode);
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

export function assertLayoutBackupBytes(stateRoot: string, installationId: string, plan: FixedLayoutActivation) {
  const path = join(stateRoot, "profiles", plan.profileId, "backups", "authority", plan.backupFileName);
  const bytes = file(path + ".manifest.json").bytes;
  const manifest = AuthorityBackupManifestSchema.parse(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)));
  const backup = file(path, "authority database").bytes;
  const binding = { installationId, profileId: plan.profileId };
  if (manifest.sourceDatabaseIdentity !== authoritySourceDatabaseIdentity({ kind: "profile", binding })
    || backup.length !== manifest.byteSize || sqliteCompanions.some(suffix => fileStatus(path + suffix, true))
    || hash(bytes) !== plan.backupManifestSha256 || manifest.sha256 !== plan.backupSha256 || manifest.backupFileName !== plan.backupFileName
    || manifest.installationId !== installationId || manifest.profileId !== plan.profileId || manifest.schemaVersion !== CURRENT_AUTHORITY_SCHEMA_VERSION
    || manifest.authorityGeneration !== plan.preAuthorityGeneration || manifest.authorityContentFingerprint !== plan.preAuthorityContentFingerprint
    || hash(backup) !== plan.backupSha256) throw new Error("fixed-layout-backup-changed");
  assertBackupLogFiles(path, expectedBackupLogs(manifest));
}

type InspectMoving = (store: Parameters<typeof assertReadableStore>[0], plan: FixedLayoutActivation) => ReturnType<typeof readMetaRow>;

export function assertMovingWitnesses(intent: FixedLayoutIntent, stateRoot: string, control: string, inspect?: InspectMoving) {
  const rechecks = intent.profiles.map(plan => {
    if (!inspect) throw new Error("fixed-layout-inspection-required");
    const binding = { installationId: intent.installationId, profileId: plan.profileId };
    const store = { stateRoot, control, binding };
    assertLayoutBackupBytes(stateRoot, intent.installationId, plan);
    const lock = join(control, "stopped-store-" + plan.profileId + ".lock");
    if (fileStatus(lock, true)) throw new Error("fixed-layout-entry-changed");
    const path = join(stateRoot, "profiles", plan.profileId, "state.db");
    const read = () => inspect(store, plan);
    read();
    return () => {
      if (fileStatus(lock, true)) throw new Error("fixed-layout-entry-changed");
      requireStoreWitness(store, path, read);
    };
  });
  for (const recheck of rechecks) recheck();
}
