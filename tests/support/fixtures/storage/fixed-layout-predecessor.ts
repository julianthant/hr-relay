import { z } from "zod";
import { captureRestoreWriteFenceProof } from "../../../../src/backend/storage/sqlite/restore-write-fences.js";
import { readFenceTree } from "../../../../src/backend/storage/sqlite/restore-fence-digest.js";
import { requireStoreWitness } from "../../../../src/backend/storage/admission/stopped-store-witness.js";
import { canonicalJsonStringify } from "../../../../src/rules/validation/canonical-json.js";
import type { DatabaseSync } from "node:sqlite";
import assert from "node:assert/strict";
import { createHmac, randomUUID } from "node:crypto";
import { join } from "node:path";
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { fixedLayoutEntries, readFixedLayoutIntent } from "../../../../src/backend/storage/maintenance/fixed-layout.js";

export function legacyLayoutFiles(workspace: string, profileId: string, open: typeof DatabaseSync) {
  const tracker = join(workspace, ".tracker"), control = join(tracker, "control"), stateRoot = join(tracker, "data");
  const machine = join(stateRoot, "machine"), name = "stopped-store-" + profileId;
  const key = readFileSync(join(machine, "authority-seal-key"));
  const witness = join(machine, name + ".json"), pin = join(control, name + ".pin");
  const signed = (role: string, value: unknown) => canonicalJsonStringify({ value,
    mac: createHmac("sha256", key).update(`relay:stopped-store:${role}:v1\0`).update(canonicalJsonStringify(value)).digest("hex") });
  return { open, control, stateRoot, witness, pin, signed, enrolled: join(control, name + ".enrolled"), lock: join(control, name + ".lock"),
    path: join(stateRoot, "profiles", profileId, "state.db") };
}

export function seedLayoutPredecessor(target: string, profileId: string, open: typeof DatabaseSync) {
  const intent = readFixedLayoutIntent(target);
  assert.ok(intent);
  assert.equal(intent.phase, "moving");
  const files = legacyLayoutFiles(intent.sourceWorkspace, profileId, open);
  const binding = { installationId: intent.installationId, profileId };
  const current = requireStoreWitness({ ...files, binding }, files.path);
  const sorted = () => {
    using database = new files.open(files.path, { readOnly: true });
    using proof = captureRestoreWriteFenceProof(read => read(database));
    return proof.digest;
  };
  const image = { ...current, version: 1 as const, fences: sorted() };
  writeFileSync(files.enrolled, profileId);
  writeFileSync(files.witness, files.signed("witness", image));
  writeFileSync(files.pin, files.signed("pin", { current: image }));
  const journal = { ...intent, data: fixedLayoutEntries(files.stateRoot), control: fixedLayoutEntries(files.control) };
  writeFileSync(join(target, ".tracker", "fixed-layout.json"), JSON.stringify(journal) + "\n");
  return image;
}

export function corruptPrestate(point: string, target: string, files: ReturnType<typeof legacyLayoutFiles>, before: ReturnType<typeof seedLayoutPredecessor>) {
  if (point === "pin inode") {
    renameSync(files.pin, join(target, "saved-pin"));
    writeFileSync(files.pin, readFileSync(join(target, "saved-pin")), { mode: 0o600 });
  }
  if (point === "stale lock") writeFileSync(files.lock, "stale", { mode: 0o600 });
  if (point === "extra stage") writeFileSync(join(target, ".tracker", ".fixed-layout-other.stage"), "{}", { mode: 0o600 });
  if (point === "bad fences") {
    using db = new files.open(files.path);
    db.exec("INSERT INTO artifacts(id,kind,sink_id,version,payload_json,created_at) VALUES('extra','generated','retained',1,'{}','2026-11-02T12:00:00.000Z')");
  }
  if (point === "rollback pending") writeFileSync(files.pin, files.signed("pin", { current: before, pending: { ...before, generation: before.generation + 1, publication: randomUUID() } }));
}

export function seedInterruptedPin(point: string, files: ReturnType<typeof legacyLayoutFiles>, evidence: {
  before: ReturnType<typeof seedLayoutPredecessor>; after: ReturnType<typeof requireStoreWitness>; original: Buffer;
}) {
  if (point !== "committed pending" && point !== "published pending") return false;
  if (point === "committed pending") writeFileSync(files.witness, evidence.original);
  writeFileSync(files.pin, files.signed("pin", { current: evidence.before, pending: evidence.after }));
  return true;
}

export function seedCompletePrefix(target: string, point: string, files: ReturnType<typeof legacyLayoutFiles>, current: ReturnType<typeof requireStoreWitness>) {
  if (point === "settled") return;
  const journal = readFixedLayoutIntent(target);
  assert.ok(journal);
  const stage = `.fixed-layout-${journal.operationId}-complete.stage`;
  const path = join(target, ".tracker", point === "complete stage" ? stage : "fixed-layout.json");
  writeFileSync(path, JSON.stringify({ ...journal, phase: "complete" }) + "\n", { mode: 0o600 });
  if (point === "complete stage" || point === "durable complete") return;
  using db = new files.open(files.path, { readOnly: true });
  const pending = { ...current, version: 2, publication: randomUUID(), fences: readFenceTree(db).digest };
  writeFileSync(files.pin, files.signed("pin", { current, pending }));
  if (point !== "old marker") writeFileSync(files.enrolled, "2:" + current.profileId);
  if (point === "new witness") writeFileSync(files.witness, files.signed("witness", pending));
}

export function assertInterruptedLayout(point: string, files: ReturnType<typeof legacyLayoutFiles>) {
  assert.equal(existsSync(files.lock), true);
  const pending = z.looseObject({ value: z.looseObject({ current: z.looseObject({ generation: z.number() }),
    pending: z.looseObject({ version: z.literal(1), generation: z.number() }) }) }).parse(JSON.parse(readFileSync(files.pin, "utf8"))).value;
  using database = new files.open(files.path, { readOnly: true });
  const expected = point === "after commit" ? pending.pending.generation : pending.current.generation;
  assert.equal(database.prepare("SELECT authority_generation FROM database_states WHERE id=1").get()?.authority_generation, expected);
}

export function damageLayoutPeer(point: string, target: string, peer: ReturnType<typeof legacyLayoutFiles>) {
  const journal = readFixedLayoutIntent(target);
  const last = journal?.profiles[1];
  assert.ok(journal && last);
  if (point === "changed backup") {
    const backup = join(peer.stateRoot, "profiles", last.profileId, "backups", "authority", last.backupFileName);
    renameSync(backup, join(target, "original-backup"));
    writeFileSync(backup, readFileSync(join(target, "original-backup")), { mode: 0o600 });
  }
  if (point === "changed last image") {
    using database = new peer.open(peer.path);
    database.exec("INSERT INTO artifacts(id,kind,sink_id,version,payload_json,created_at) VALUES('extra','generated','retained',1,'{}','2026-11-02T12:00:00.000Z')");
  }
  if (point === "substituted stage") {
    const path = join(target, ".tracker", `.fixed-layout-${journal.operationId}-complete.stage`);
    writeFileSync(path, JSON.stringify({ ...journal, phase: "complete" }), { mode: 0o600 });
  }
}

export function damageActivatedLayout(change: string, files: ReturnType<typeof legacyLayoutFiles>, original: readonly [Buffer, Buffer],
  binding: { installationId: string; profileId: string }) {
  const root = join(files.stateRoot, "profiles", binding.profileId);
  const { witness, pin } = files;
  const image = requireStoreWitness({ ...files, binding });
  if (change === "rollback") {
    writeFileSync(witness, original[0]);
    writeFileSync(pin, original[1]);
  } else if (change === "invalid MAC") {
    writeFileSync(witness, JSON.stringify({ value: image, mac: "0".repeat(64) }));
  } else if (change === "unrelated file") {
    writeFileSync(join(root, "files", "downloads", "preserved.txt"), "changed");
  } else {
    const next = change === "another person" ? { ...image, profileId: randomUUID() } : { ...image, generation: image.generation + 1 };
    writeFileSync(witness, files.signed("witness", next));
    writeFileSync(pin, files.signed("pin", { current: next }));
    if (change === "generation +2") {
      using db = new files.open(join(root, "state.db"));
      db.exec("UPDATE database_states SET authority_generation=authority_generation+1,search_generation=search_generation+1 WHERE id=1");
    }
  }
}

export function damageCompletedLayout(point: string, target: string, files: ReturnType<typeof legacyLayoutFiles>) {
  const journal = readFixedLayoutIntent(target);
  const first = journal?.profiles[0];
  assert.ok(journal && first);
  if (point === "old enrollment") writeFileSync(files.enrolled, first.profileId);
  if (point === "altered enrollment") {
    const control = journal.control.map(row => row.path === "stopped-store-" + first.profileId + ".enrolled" ? { ...row, digest: "0".repeat(64) } : row);
    writeFileSync(join(target, ".tracker", "fixed-layout.json"), JSON.stringify({ ...journal, control }) + "\n");
  }
  if (point === "missing enrollment") {
    const control = journal.control.filter(row => row.path !== "stopped-store-" + first.profileId + ".enrolled");
    writeFileSync(join(target, ".tracker", "fixed-layout.json"), JSON.stringify({ ...journal, control }) + "\n");
  }
  if (point === "stale v2") {
    const binding = { installationId: journal.installationId, profileId: first.profileId };
    const current = requireStoreWitness({ ...files, binding }, files.path);
    writeFileSync(files.witness, files.signed("witness", { ...current, publication: randomUUID() }));
  }
  if (point === "normal pending") {
    const binding = { installationId: journal.installationId, profileId: first.profileId };
    const current = requireStoreWitness({ ...files, binding }, files.path);
    const pending = { ...current, generation: current.generation + 1, publication: randomUUID() };
    writeFileSync(files.pin, files.signed("pin", { current, pending }));
    return current;
  }
  return undefined;
}

export function collideActivation(point: string, target: string, before: {
  binding: { profileId: string }; commandId: string; protectedCommandId: string; auditId: string;
}) {
  if (!point.endsWith("collision")) return;
  const journal = readFixedLayoutIntent(target);
  assert.ok(journal && journal.phase === "configuring");
  const plans = structuredClone(journal.profiles);
  const plan = plans.find(row => row.profileId === before.binding.profileId);
  assert.ok(plan?.priorActive && plan.settingsUpdate);
  const update = plan.settingsUpdate;
  if (point === "snapshot collision") plan.snapshot.configSnapshotId = plan.priorActive.configSnapshotId;
  if (point === "command collision") update.commandId = before.commandId;
  if (point === "protected collision") update.commandId = before.protectedCommandId;
  if (point === "audit collision") update.auditId = before.auditId;
  const profiles = [...plans.filter(row => row !== plan), plan];
  writeFileSync(join(target, ".tracker", "fixed-layout.json"), JSON.stringify({ ...journal, profiles }) + "\n");
}
