import { join } from "node:path";
import { canonicalJsonStringify } from "../../../rules/validation/canonical-json.js";
import type { RuntimeAdmission } from "../admission/admission.js";
import { fileChanged, fileModified, fileStatus } from "../file-identity.js";
import { AuthorityDatabase } from "../sqlite/authority-database.js";

type MaintenanceFacts = ReturnType<typeof AuthorityDatabase.stopped.readProfileMaintenanceInventory>;

const probedFacts = new WeakMap<RuntimeAdmission, Readonly<{ store: string; facts: MaintenanceFacts }>>();

function observeStore(admission: RuntimeAdmission): string {
  return canonicalJsonStringify(["state.db", "state.db-wal"].map(name => {
    const status = fileStatus(join(admission.stateRoot, name), true);
    return status === undefined ? null : [status.dev, status.ino, status.size, fileModified(status), fileChanged(status)].map(String);
  }));
}

export function readProbedMaintenanceFacts(admission: RuntimeAdmission): MaintenanceFacts {
  const store = observeStore(admission);
  const facts = AuthorityDatabase.stopped.readProfileMaintenanceInventory(admission);
  probedFacts.set(admission, { store, facts });
  return facts;
}

export function takeMaintenanceFacts(admission: RuntimeAdmission): MaintenanceFacts {
  const probed = probedFacts.get(admission);
  probedFacts.delete(admission);
  return probed !== undefined && probed.store === observeStore(admission) ? probed.facts : AuthorityDatabase.stopped.readProfileMaintenanceInventory(admission);
}
