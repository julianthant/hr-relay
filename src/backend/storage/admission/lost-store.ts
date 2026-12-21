import { join } from "node:path";
import { z } from "zod";
import { CURRENT_AUTHORITY_SCHEMA_VERSION } from "../../../models/config/authority-schema-versions.js";
import { canonicalJsonStringify } from "../../../rules/validation/canonical-json.js";
import { digestPrivateAuthorityFile } from "../configuration/credential-safe-file.js";
import { fileStatus, privateFileNumber } from "../file-identity.js";
import { AuthorityDatabase } from "../sqlite/authority-database.js";
import { isSqliteDamage } from "../sqlite/authority-errors.js";
import { assertProfileRestoreDatabaseBinding } from "../sqlite/profile-local-databases.js";
import type { RuntimeAdmission } from "./admission.js";
import type { OfflineMaintenanceOperation } from "./lifetime-lock.js";
import { requireStoreWitness, StoreWitnessRefused, LostStoreSchema, storeOwner } from "./stopped-store-witness.js";

type LostStore = z.infer<typeof LostStoreSchema>;
const losses = new WeakMap<OfflineMaintenanceOperation, LostStore>();

function observe(path: string) {
  const file = digestPrivateAuthorityFile(path);
  if (file) return { sha256: file.digest, byteSize: privateFileNumber(file.stat.size) };
  if (["-wal", "-shm", "-journal"].some(suffix => fileStatus(path + suffix, true))) throw new StoreWitnessRefused("companions");
  return null;
}

function bindingState(path: string, store: ReturnType<typeof storeOwner>) {
  try {
    assertProfileRestoreDatabaseBinding(path, store.binding);
    return "readable";
  } catch (error) {
    if (error instanceof AggregateError || !isSqliteDamage(error)) throw error;
    return "damaged";
  }
}

export function admitLostStore(machine: RuntimeAdmission, profileId: string, operation: OfflineMaintenanceOperation) {
  machine.machine.assertOfflineMaintenance(operation);
  const path = join(machine.stateRoot, "profiles", z.uuid().parse(profileId), "state.db");
  const file = observe(path), store = storeOwner(machine, profileId);
  if (file && bindingState(path, store) === "readable") return machine.profiles.admitStoppedProfileRepair(profileId, operation);
  const loss = requireLostStore(machine, store, file);
  AuthorityDatabase.stopped.removeShutdownStartupReceipt(machine, profileId);
  losses.set(operation, loss);
  try { return machine.profiles.admitStoppedProfileRepair(profileId, operation); }
  finally { losses.delete(operation); }
}

export function captureUnavailableStore(machine: RuntimeAdmission, store: ReturnType<typeof storeOwner>): LostStore | undefined {
  const path = join(store.stateRoot, "profiles", store.binding.profileId, "state.db"), file = observe(path);
  if (file && bindingState(path, store) === "readable") return undefined;
  return requireLostStore(machine, store, file);
}

function requireLostStore(machine: RuntimeAdmission, store: ReturnType<typeof storeOwner>, file: LostStore["file"]): LostStore {
  const classification = AuthorityDatabase.stopped.classifyStartupFailure(machine, store.binding.profileId);
  if (classification.kind !== (file ? "damaged" : "missing")) throw new StoreWitnessRefused("classification");
  const witness = requireStoreWitness(store);
  if (witness.schemaVersion !== CURRENT_AUTHORITY_SCHEMA_VERSION) throw new StoreWitnessRefused("schema");
  return { witness, file };
}

export function admittedLoss(machine: RuntimeAdmission, profileId: string, operation?: OfflineMaintenanceOperation) {
  const loss = operation && losses.get(operation);
  if (loss) assertLoss(storeOwner(machine, profileId), loss);
  return loss;
}

export function assertLoss(store: Parameters<typeof requireStoreWitness>[0], loss: LostStore) {
  const path = join(store.stateRoot, "profiles", store.binding.profileId, "state.db");
  if (canonicalJsonStringify(loss) !== canonicalJsonStringify({ witness: requireStoreWitness(store), file: observe(path) })) {
    throw new StoreWitnessRefused("source-changed");
  }
}
