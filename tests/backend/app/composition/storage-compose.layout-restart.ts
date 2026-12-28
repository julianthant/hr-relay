import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { vi } from "vitest";
import { canonicalJsonStringify } from "../../../../src/rules/validation/canonical-json.js";
import { z } from "zod";
import { advanceProfileRegistryDocument, LogoutOperationSchema } from "../../../../src/models/profiles/profile.js";
import { acquireEntrypointAdmission } from "../../../../src/backend/storage/admission/bootstrap-admission.js";
import { fixedLayoutEntries, readFixedLayoutIntent } from "../../../../src/backend/storage/maintenance/fixed-layout.js";
import * as privatePath from "../../../../src/backend/storage/private-path.js";
import { assertRuntimeLifetimeHeld } from "../../../support/helpers/backend/runtime-lifetime.js";
import type { checkCompletedRestart } from "../../../support/fixtures/storage/fixed-layout-predecessor.js";

type Restart = Parameters<typeof checkCompletedRestart>[2];

export async function checkPublication(point: string, target: string, run: Restart) {
  const machine = acquireEntrypointAdmission(target, "exclusive", run.lifetime());
  const control = join(target, ".tracker", "control"), intent = join(control, "profile-publication.json");
  const before = machine.readProfileRegistry(), row = before.profiles[0];
  assert.ok(row);
  const operation = LogoutOperationSchema.parse({ schemaVersion: 3, operationId: randomUUID(), kind: "logout", phase: "complete",
    profileId: row.profileId, at: row.createdAt, source: { database: { device: 1, inode: 1 } }, sessionGeneration: before.sessionGeneration });
  const next = advanceProfileRegistryDocument(before, point === "later session" ? { sessionGeneration: before.sessionGeneration + 1, activeProfileId: null } : {});
  const replace = privatePath.replacePrivateFile;
  const stop = vi.spyOn(privatePath, "replacePrivateFile").mockImplementation((source, path) => {
    if (path === join(control, "profile-registry.json") && existsSync(intent)) throw new Error("interrupt continuity");
    replace(source, path);
  });
  try {
    assert.throws(() => point === "later operation" ? machine.machine.publishProfileOperation(operation)
      : machine.machine.publishProfileRegistry(before, next), /interrupt continuity/u);
  } finally {
    stop.mockRestore();
    machine.release();
  }
  assert.ok(existsSync(intent));
  if (point === "later conflict") writeFileSync(join(target, ".tracker", "data", "machine", "profiles.json"), JSON.stringify(before));
  await run.renew();
  const evidence = run.evidence();
  if (point === "later conflict") await assert.rejects(run.start());
  else await run.start();
  assert.deepEqual(run.evidence(), evidence);
  await assertRuntimeLifetimeHeld(run.lifetime());
  if (point === "later conflict") return;
  const resumed = acquireEntrypointAdmission(target, "exclusive", run.lifetime());
  try {
    assert.deepEqual(resumed.readProfileRegistry(), point === "later operation" ? before : next);
    assert.equal(existsSync(intent), false);
    if (point === "later operation") {
      const path = join(resumed.stateRoot, "machine", "operations", operation.operationId + ".json");
      assert.deepEqual(LogoutOperationSchema.parse(JSON.parse(readFileSync(path, "utf8"))), operation);
    }
  } finally { resumed.release(); }
  await run.renew();
  await run.start();
}

export async function refuseUnsyncedJournal(target: string, run: Restart) {
  const sync = privatePath.fsyncPath;
  const before = run.evidence();
  const fault = vi.spyOn(privatePath, "fsyncPath").mockImplementation((directory, mode) => {
    if (directory === join(target, ".tracker")) throw new Error("journal sync failed");
    sync(directory, mode);
  });
  try { await assert.rejects(run.start(), /journal sync failed/u); } finally { fault.mockRestore(); }
  assert.deepEqual(run.evidence(), before);
  await assertRuntimeLifetimeHeld(run.lifetime());
  await run.renew();
}

export function seedLayoutLogout(target: string) {
  const journal = readFixedLayoutIntent(target);
  assert.ok(journal);
  const changed = structuredClone(journal), last = changed.profiles[1];
  assert.ok(last);
  const root = join(journal.sourceWorkspace, ".tracker"), data = join(root, "data"), control = join(root, "control");
  const path = join(control, "profile-registry.json"), operations = join(data, "machine", "operations");
  const witness = z.looseObject({ generation: z.number(), operations: z.array(z.strictObject({ operationId: z.uuid(), digest: z.string() })) })
    .parse(JSON.parse(readFileSync(path, "utf8")));
  const database = journal.data.find(row => row.path === "profiles/" + last.profileId + "/state.db");
  assert.ok(database);
  const at = last.snapshot.capturedAt, operationId = randomUUID();
  const logout = LogoutOperationSchema.parse({ schemaVersion: 3, kind: "logout", operationId, profileId: last.profileId,
    sessionGeneration: witness.generation, source: { database: { device: database.device, inode: database.inode } }, at, phase: "admitted",
    settlement: { phase: "done", before: "a".repeat(64), after: "b".repeat(64), stoppedAt: at, processId: 1, requests: [] } });
  mkdirSync(operations, { recursive: true, mode: 0o700 });
  writeFileSync(join(operations, operationId + ".json"), JSON.stringify(logout) + "\n", { mode: 0o600 });
  witness.operations.push({ operationId, digest: createHash("sha256").update(canonicalJsonStringify(logout)).digest("hex") });
  witness.operations.sort((a, b) => a.operationId.localeCompare(b.operationId));
  writeFileSync(path, JSON.stringify(witness) + "\n");
  last.logout = logout;
  writeFileSync(join(target, ".tracker", "fixed-layout.json"), JSON.stringify({ ...changed,
    data: fixedLayoutEntries(data), control: fixedLayoutEntries(control) }) + "\n");
}

export function changeLayoutLogout(target: string) {
  const journal = readFixedLayoutIntent(target);
  assert.ok(journal);
  const changed = structuredClone(journal), last = changed.profiles[1];
  assert.ok(last);
  assert.ok(last.logout?.settlement);
  delete last.logout;
  writeFileSync(join(target, ".tracker", "fixed-layout.json"), JSON.stringify(changed) + "\n");
}
