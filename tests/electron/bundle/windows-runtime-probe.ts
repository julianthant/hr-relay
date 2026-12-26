import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { Worker } from "node:worker_threads";
import { readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { assertLiveProfileDatabaseBinding } from "../../../src/backend/storage/sqlite/profile-local-databases.js";
import { createReadonlyAuthoritySnapshot } from "../../../src/backend/storage/sqlite/readonly-authority-snapshot.js";
import { AUTHORITY_APPLICATION_ID, CURRENT_AUTHORITY_SCHEMA_VERSION } from "../../../src/backend/storage/sqlite/migrations.js";
import { windowsObserverPolicyPrelude } from "../../../src/backend/storage/windows-observer-policy.js";
import { isNativeKoffi } from "../../../src/backend/storage/windows-path-security.js";
import { backendEntry, workerExecArgv } from "../../../src/backend/app/host/backend-entry.js";
import { currentBuildId } from "../../../src/backend/runtime/build-id.js";

const requireLocal = createRequire(import.meta.url);
if (process.argv[2] === "nested") {
  requireLocal("jszip/lib/flate.js");
  throw new Error("unexpected-ancestor-load");
}
const keyring: unknown = requireLocal("@napi-rs/keyring");
assert.ok(typeof keyring === "object" && keyring !== null && typeof Reflect.get(keyring, "Entry") === "function");
assert.ok(isNativeKoffi(requireLocal("koffi")));
assert.equal(requireLocal.resolve("koffi"), join(process.cwd(), "node_modules", "koffi", "index.cjs"));
assert.match(currentBuildId(), /^[a-f0-9]{64}$/u);
const worker = new Worker(backendEntry(new URL("../../../src/backend/storage/sqlite/backup-inspection-worker.js", import.meta.url)), {
  execArgv: workerExecArgv(), workerData: { protocol: "relay.backup-inspection.v1" },
});
try {
  const reply = z.strictObject({ kind: z.literal("failed"), name: z.string(), message: z.string() })
    .parse((await once(worker, "message", { signal: AbortSignal.timeout(20_000) }))[0]);
  assert.deepEqual(reply, { kind: "failed", name: "Error", message: "backup-inspection-request-invalid" });
} finally {
  await worker.terminate();
}
const path = process.argv[2];
const binding = { installationId: randomUUID(), profileId: randomUUID() };
const database = new DatabaseSync(path);
try {
  database.exec(`PRAGMA user_version=${CURRENT_AUTHORITY_SCHEMA_VERSION}; PRAGMA application_id=${AUTHORITY_APPLICATION_ID};
    CREATE TABLE database_states(id INTEGER PRIMARY KEY, installation_id TEXT, profile_id TEXT)`);
  database.prepare("INSERT INTO database_states VALUES(1, ?, ?)").run(binding.installationId, binding.profileId);
} finally {
  database.close();
}
const before = readFileSync(path);
assertLiveProfileDatabaseBinding(path, binding);
const snapshot = createReadonlyAuthoritySnapshot(path);
try {
  assert.deepEqual(readFileSync(snapshot.path), before);
  snapshot.assertUnchanged();
} finally {
  snapshot.dispose();
}
assert.deepEqual(readFileSync(path), before);
writeFileSync(path + ".observer", windowsObserverPolicyPrelude("binding"));
process.stdout.write("observers verified");
