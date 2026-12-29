import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { assertShutdownNativeEvidence } from "./compose.shutdown-native-evidence.js";
import { z } from "zod";
import { ChangeEntrySchema } from "../../../../../src/backend/storage/sqlite/authority-change-log.js";
import { commandFromRow } from "../../../../../src/backend/storage/sqlite/command-record-row.js";
import { RunLifecycleCommandAuditRecordSchema } from "../../../../../src/rules/commands/commands.js";

const json = (text: string): unknown => JSON.parse(text);
const rows = (text: string) => z.array(z.record(z.string(), z.union([z.string(), z.number(), z.null()]))).parse(json(text));
const Authority = z.strictObject({
  tables: z.string(), health: z.string(), generation: z.number().int().nonnegative(), notifications: z.string(), writes: z.string(),
  meta: z.record(z.string(), z.union([z.string(), z.number(), z.null()])),
  changes: z.string(), high: z.number().int().nonnegative(), commands: z.string(), audits: z.string(), runs: z.string(), workers: z.string(),
});
const Image = z.strictObject({ paths: z.tuple([z.string(), z.string(), z.string()]), authenticatedBytes: z.literal(true),
  authority: Authority, witness: z.string(), images: z.tuple([z.string(), z.string()]) });
const Admission = z.union([z.strictObject({ state: z.literal("open") }), z.strictObject({
  state: z.literal("draining"), commandId: z.uuid(), hold: z.enum(["quit", "update", "shutdown", "logout"]),
})]);
const Evidence = z.strictObject({
  expectedPublications: z.array(z.string()), before: Image, after: Image, workerSpawns: z.number().int().nonnegative(),
  transactions: z.array(z.strictObject({ before: Image, after: Image, admissionBefore: Admission, admissionAfter: Admission,
    runtimeGeneration: z.number().int().positive(), profileId: z.uuid() })),
});

function assertWitness(image: z.infer<typeof Image>) {
  const witness = z.object({ generation: z.number() }).parse(json(image.witness));
  maskedEqual(witness.generation, image.authority.generation);
  maskedEqual(image.authority.meta.authority_generation, image.authority.generation);
  const envelopes = image.images.map(bytes => z.strictObject({ value: z.unknown(), mac: z.string().regex(/^[0-9a-f]{64}$/u) })
    .parse(json(Buffer.from(bytes, "base64").toString("utf8"))));
  maskedEqual(envelopes[0]?.value, { current: json(image.witness) });
  maskedEqual(envelopes[1]?.value, json(image.witness));
}

function assertHold(before: z.infer<typeof Authority>, after: z.infer<typeof Authority>, commandId: string, runtimeGeneration: number) {
  const commands = rows(after.commands), audits = rows(after.audits);
  const command = commands.find(row => row.id === commandId), audit = audits.find(row => row.id === commandId);
  assert.ok(command !== undefined && audit !== undefined);
  maskedEqual(commands.filter(row => row.id !== commandId), rows(before.commands));
  maskedEqual(audits.filter(row => row.id !== commandId), rows(before.audits));
  maskedEqual(commands.length, rows(before.commands).length + 1);
  maskedEqual(audits.length, rows(before.audits).length + 1);
  const request = commandFromRow(command);
  assert.ok("kind" in request && request.kind === "run-lifecycle");
  maskedEqual(request.operation, "application-admission");
  maskedEqual(request.commandId, commandId);
  maskedEqual(request.request, { commandId, runtimeGeneration, reason: "shutdown" });
  maskedEqual(request.fence, { kind: "none" });
  maskedEqual(command.state, "succeeded");
  maskedEqual(command.parent_id, null);
  maskedEqual(command.target_id, null);
  maskedEqual(audit.command_id, commandId);
  maskedEqual(audit.code, null);
  maskedEqual(command.outcome_json, audit.payload_json);
  const outcome = RunLifecycleCommandAuditRecordSchema.parse(json(z.string().parse(audit.payload_json)));
  maskedEqual(outcome, { kind: "run-lifecycle", auditId: commandId, request,
    result: { kind: "application", runtimeGeneration }, completedAt: request.recordedAt });
  maskedEqual(audit.created_at, request.recordedAt);
  const updatedAt = z.iso.datetime({ offset: true }).parse(after.meta.updated_at);
  assert.ok(Date.parse(updatedAt) >= Date.parse(request.recordedAt));
  maskedEqual(after.meta, { ...before.meta, authority_generation: before.generation + 1, updated_at: updatedAt });
  const previous = z.array(ChangeEntrySchema).parse(json(before.changes));
  const current = z.array(ChangeEntrySchema).parse(json(after.changes));
  maskedEqual(current.slice(0, previous.length), previous);
  maskedEqual(after.high, before.high + 3);
  const commandKeys = ["command:" + commandId, "source:" + JSON.stringify(["commands", JSON.stringify([commandId])])];
  const auditKeys = ["command:" + commandId, "source:" + JSON.stringify(["command_audits", JSON.stringify([commandId])])];
  maskedEqual(current.slice(previous.length), [
    { seq: before.high + 1, table: "commands", rowKey: [commandId], op: "insert", keys: commandKeys },
    { seq: before.high + 2, table: "command_audits", rowKey: [commandId], op: "insert", keys: auditKeys },
    { seq: before.high + 3, table: "commands", rowKey: [commandId], op: "update", keys: [...commandKeys, ...commandKeys] },
  ]);
}

export function assertShutdownParentEvidence(barrier: string, held: boolean) {
  const proof = Evidence.parse(json(readFileSync(join(barrier, "parent-commit-evidence"), "utf8")));
  maskedEqual(proof.transactions.length, 1);
  maskedEqual(proof.workerSpawns, 0);
  const transaction = proof.transactions[0];
  assert.ok(transaction !== undefined);
  maskedEqual(transaction.before, proof.before);
  maskedEqual(transaction.after, proof.after);
  for (const image of [proof.before, transaction.before, transaction.after, proof.after]) {
    assertWitness(image);
    maskedEqual(image.authority.runs, "[]");
    maskedEqual(image.authority.workers, "[]");
    maskedEqual(image.authority.writes, "[]\n[]");
    maskedEqual(image.authority.health, proof.before.authority.health);
    maskedEqual(image.authority.notifications, proof.before.authority.notifications);
  }
  assertShutdownNativeEvidence(barrier, held, proof.expectedPublications, proof.after.paths);
  if (held) {
    const update = z.strictObject({ installs: z.literal(1), failed: z.literal(true), admission: Admission })
      .parse(json(readFileSync(join(barrier, "update-held"), "utf8")));
    assert.ok(update.admission.state === "draining" && update.admission.hold === "update");
    assert.ok(isDeepStrictEqual(transaction.admissionBefore, update.admission), "held admission before shutdown");
    assert.ok(isDeepStrictEqual(transaction.admissionAfter, update.admission), "held admission after shutdown");
    assert.ok(isDeepStrictEqual(proof.before, proof.after), "held authority and authenticated images remain exact");
    return;
  }
  maskedEqual(transaction.admissionBefore, { state: "open" });
  assert.ok(transaction.admissionAfter.state === "draining");
  maskedEqual(transaction.admissionAfter.hold, "shutdown");
  const before = transaction.before.authority, after = transaction.after.authority;
  maskedEqual(transaction.profileId, before.meta.profile_id);
  maskedEqual(after.generation, before.generation + 1);
  assertHold(before, after, transaction.admissionAfter.commandId, transaction.runtimeGeneration);
  assertAllTables(before, after);
  assert.ok(transaction.after.witness !== transaction.before.witness, "changed witness");
  maskedDifferent(transaction.after.images, transaction.before.images);
  const oldWitness = z.record(z.string(), z.unknown()).parse(json(transaction.before.witness));
  const newWitness = z.record(z.string(), z.unknown()).parse(json(transaction.after.witness));
  assert.ok(newWitness.publication !== oldWitness.publication, "fresh publication");
  assert.ok(z.uuid().safeParse(newWitness.publication).success, "fresh publication UUID");
  maskedEqual(oldWitness.fences, createHash("sha256").update('{"tables":[],"unresolved":[]}').digest("hex"));
  maskedEqual(newWitness, { ...oldWitness, generation: after.generation, publication: newWitness.publication });
}

function assertAllTables(before: z.infer<typeof Authority>, after: z.infer<typeof Authority>) {
  const schema = z.array(z.tuple([z.string(), z.array(z.string())]));
  const oldTables = new Map(schema.parse(json(before.tables))), newTables = new Map(schema.parse(json(after.tables)));
  assert.ok(isDeepStrictEqual([...newTables.keys()], [...oldTables.keys()]), "complete authority table membership");
  for (const table of ["write_intents", "write_attempts", "runs", "run_evidence", "deleted_runs", "artifacts", "exclusive_session_leases"]) {
    assert.ok(isDeepStrictEqual(oldTables.get(table), []), "empty synthetic restore fence inputs");
  }
  const singleton = rows("[" + (oldTables.get("database_states") ?? []).join(",") + "]")[0];
  assert.ok(singleton !== undefined && singleton.search_state === "ready" && singleton.search_generation === before.generation,
    "initial complete singleton search publication");
  const expected = new Map(oldTables);
  expected.set("database_states", [JSON.stringify({ ...singleton, authority_generation: after.generation,
    updated_at: after.meta.updated_at, search_generation: after.generation })]);
  expected.set("commands", rows(after.commands).map(row => JSON.stringify(row)).sort());
  expected.set("command_audits", rows(after.audits).map(row => JSON.stringify(row)).sort());
  expected.set("authority_changes", rows(after.changes).map(row => JSON.stringify(row)).sort());
  const sequences = rows("[" + (oldTables.get("sqlite_sequence") ?? []).join(",") + "]");
  assert.ok(sequences.some(row => row.name === "authority_changes" && row.seq === before.high), "initial change sequence");
  expected.set("sqlite_sequence", sequences.map(row => JSON.stringify(row.name === "authority_changes" ? { ...row, seq: after.high } : row)).sort());
  assert.ok(isDeepStrictEqual([...newTables], [...expected]), "exact complete stored and derived consequences of the shutdown hold");
}

export function assertShutdownTransitionClosure(barrier: string) {
  const value: unknown = json(readFileSync(join(barrier, "admission-closed"), "utf8"));
  assert.ok(isDeepStrictEqual(value, {
    helpers: 1, owned: 1, closed: 1, sent: ["lock", "grant", "cancel"], received: ["request-admission", "ready"],
    exit: { code: 0, signal: null }, healthUnchanged: true, generationUnchanged: false, notificationsUnchanged: true,
    writesUnchanged: true, witnessUnchanged: false, pinAndImageUnchanged: false, witnessLockAbsent: true,
  }), "open admission helper custody, cancellation and expected parent transition");
  const events: unknown = readFileSync(join(barrier, "admission-events"), "utf8").trim().split("\n").map(line => json(line));
  assert.ok(isDeepStrictEqual(events, [
    { kind: "sent", category: "lock" }, { kind: "sent", category: "grant" },
    { kind: "received", category: "request-admission" },
    { kind: "barrier", parentReadyBeforeSample: true, reading: true }, { kind: "sent", category: "cancel" },
    { kind: "received", category: "ready" },
    { kind: "close", cleanExit: true, noSignal: true, snapshotCompared: true,
      healthUnchanged: true, generationUnchanged: false, notificationsUnchanged: true, writesUnchanged: true,
      witnessUnchanged: false, pinAndImageUnchanged: false, witnessLockAbsent: true },
  ]), "open admission IPC ordering and complete store comparison");
}

function maskedEqual(actual: unknown, expected: unknown) {
  assert.ok(isDeepStrictEqual(actual, expected), "exact synthetic shutdown evidence comparison");
}
function maskedDifferent(actual: unknown, expected: unknown) {
  assert.ok(!isDeepStrictEqual(actual, expected), "changed synthetic shutdown evidence comparison");
}

export function assertShutdownRefusal(barrier: string, exit: unknown, output: string) {
  const events = readFileSync(join(barrier, "admission-events"), "utf8").trim().split("\n");
  const terminal = z.strictObject({
    phase: z.literal("handled-refusal"),
    runtimeFailed: z.boolean(), raceFailed: z.boolean(), lifetimeFailed: z.boolean(),
    sameRuntime: z.boolean(), sameRace: z.boolean(), sameLifetime: z.boolean(),
  }).safeParse(json(events[events.length - 1] ?? ""));
  assert.ok(terminal.success, "foreign refusal terminal evidence required");
  assert.deepEqual(terminal.data, {
    phase: "handled-refusal", runtimeFailed: true, raceFailed: false, lifetimeFailed: false,
    sameRuntime: true, sameRace: false, sameLifetime: false,
  });
  const value: unknown = json(readFileSync(join(barrier, "admission-closed"), "utf8"));
  maskedEqual(value, {
    helpers: 1, owned: 1, closed: 1, sent: ["lock", "grant"],
    received: ["request-admission", { kind: "failed", stage: "profile-registry", registryRefusal: "observation-changed" }],
    exit: { code: 1, signal: null }, healthUnchanged: true, generationUnchanged: false, notificationsUnchanged: true,
    writesUnchanged: true, witnessUnchanged: false, pinAndImageUnchanged: false, witnessLockAbsent: true,
  });
  maskedEqual(exit, { code: 1, signal: null });
  assertRefusalOutput(output);
  for (const diagnostic of [
    { area: "dashboard-shutdown", reason: "stream-close" },
    { message: "shutdown diagnostic unavailable", step: "read-lane-force-terminated" },
  ]) {
    assert.throws(() => assertRefusalOutput(`${output}\n${JSON.stringify(diagnostic)}\n`), /unexpected shutdown step failure/u);
  }
}

function assertRefusalOutput(output: string) {
  assert.ok(!/"area":"dashboard-shutdown"|shutdown diagnostic unavailable/u.test(output), "unexpected shutdown step failure");
  assert.match(output, /Witness admission refused with admission and lifetime held/u);
  assert.match(output, /dashboardStopOrigins/u);
  const origins = output.split("\n").filter(line => line.startsWith('{"dashboardStopOrigins":'));
  assert.equal(origins.length, 1);
  const stop = z.strictObject({ dashboardStopOrigins: z.array(z.string()) }).parse(json(origins[0] ?? ""));
  const health = stop.dashboardStopOrigins[8];
  assert.ok(health === "health-active-stop" || health === "health-prepared-stop");
  const order = stop.dashboardStopOrigins.at(-1);
  assert.ok(order === "witness-reply-before-stop" || order === "witness-reply-after-stop");
  maskedEqual(stop.dashboardStopOrigins, [
    "custody-unproved", "custody-unproved", "custody-unproved", "authority-source-closure-unproved",
    "witness-write-admission-release-unproved", "witness-write-admission-exited", "health-observation-stopped", "witness-write-exit-code-1",
    health, "witness-admitting", "witness-disconnect-observed", "witness-failed-reply-received", "witness-filtered-1",
    "witness-stage-profile-registry", "witness-registry-observation-changed", order,
  ]);
  assert.doesNotMatch(output, /unhandled-rejection|uncaught-exception|UnhandledPromiseRejection|"phase":"(?:closing store|backing up|done)"/iu);
}
