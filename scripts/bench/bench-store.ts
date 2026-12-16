import { join } from "node:path";
import { acquireEntrypointAdmission } from "../../src/backend/storage/admission/bootstrap-admission.js";
import { AuthorityDatabase } from "../../src/backend/storage/sqlite/authority-database.js";
import { openReadOnlyDatabase } from "../../src/backend/storage/sqlite/readonly-authority-snapshot.js";
import { openReadLane } from "../../src/backend/storage/sqlite/read-lane-admission.js";
import { openLogDatabases } from "../../src/backend/storage/sqlite/profile-local-databases.js";
import { systemClock } from "../../src/rules/time/clock.js";
import { benchPath } from "./bench-workspace.js";

export function benchAdmission(...args: Parameters<typeof acquireEntrypointAdmission>) {
  benchPath(args[0]);
  return acquireEntrypointAdmission(...args);
}

export function benchAuthority(admission: Parameters<typeof AuthorityDatabase.open>[0], migrationOwner: string,
  credentials: NonNullable<Parameters<typeof AuthorityDatabase.open>[2]>["credentials"]) {
  const path = benchPath(join(admission.stateRoot, "state.db"));
  return AuthorityDatabase.open(admission, { path, busyTimeoutMs: 5000, migrationOwner }, { clock: systemClock, credentials });
}

export function benchReader(path: string, timeout: number) {
  return openReadOnlyDatabase(benchPath(path), timeout);
}

export function benchLogs(root: string) {
  return openLogDatabases(benchPath(join(root, "state.db")), root);
}

export function benchLane(...args: Parameters<typeof openReadLane>) {
  benchPath(args[0].start.path);
  return openReadLane(...args);
}
