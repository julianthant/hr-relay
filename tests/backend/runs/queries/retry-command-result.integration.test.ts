import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, it } from "vitest";
import { ZodError } from "zod";
import { createRetryCommandResultQuery } from "../../../../src/backend/runs/queries/retry-command-result.js";
import { RetryCommandResultWireSchema } from "../../../../src/models/dashboard/retry-command-result.js";
import { RunRecordSchema } from "../../../../src/models/run/record.js";
import {
  BulkRunCommandRequestSchema, CommandAuditRecordSchema, CommandIdentityConflictError, CommandRequestSchema,
  deriveBulkRunCommandFingerprint, RunLifecycleCommandAuditRecordSchema, RunLifecycleCommandRecordSchema,
} from "../../../../src/rules/commands/commands.js";
import { ActorIdSchema, FingerprintSchema, PositiveIntSchema, RunIdSchema, RunSessionIdSchema } from "../../../../src/rules/identity/ids.js";
import { retryAuditFixture, retryCommandResultFixture, retryLifecycleFixture } from "../../../support/fixtures/retry-command-result-fixture.js";
import { foundationFixture } from "../../../support/helpers/database-foundation/fixtures.js";

let storage: Awaited<ReturnType<typeof foundationFixture>>;
beforeAll(async () => { storage = await foundationFixture(); });
afterAll(async () => { await storage?.dispose(); });

function queryFixture() {
  const f = retryCommandResultFixture();
  const evidence: {
    parent: string | null | undefined;
    request: typeof f.request | undefined;
    audit: typeof f.audit | undefined;
    command: typeof f.command | undefined;
    settlement: typeof f.settlement | undefined;
    runs: Map<typeof f.source.envelope.runId, typeof f.source>;
    descriptor: typeof f.descriptor | undefined;
    faults: Map<string, Error>;
  } = { parent: null, request: f.request, audit: f.audit, command: f.command, settlement: f.settlement,
    descriptor: f.descriptor, faults: new Map(),
    runs: new Map([f.source, f.successor, f.sibling.successor].map(run => [run.envelope.runId, run])) };
  let inSnapshot = false;
  const snapshots: string[] = [];
  const observe = <T>(read: string, value: T): T => {
    assert.equal(inSnapshot, true, read);
    snapshots.push(read);
    const fault = evidence.faults.get(read);
    if (fault !== undefined) throw fault;
    return value;
  };
  const query = createRetryCommandResultQuery({
    withAuthorityReadSnapshot(read) {
      assert.equal(inSnapshot, false);
      inSnapshot = true;
      try { return read(); } finally { inSnapshot = false; }
    },
    authority: {
      ...storage.db.authority,
      commands: { ...storage.db.authority.commands, parentId: id => observe("membership", id === evidence.request?.commandId ? evidence.parent : undefined),
        get: () => observe("journal", evidence.request) },
      commandAudits: { ...storage.db.authority.commandAudits,
        findByCommand: id => observe("audit", id === evidence.request?.commandId ? evidence.audit : undefined) },
      lifecycleJournal: {
        ...storage.db.authority.lifecycleJournal,
        getCommand: id => observe("lifecycle command", id === evidence.command?.commandId ? evidence.command : undefined),
        findAuditByCommand: id => observe("lifecycle settlement", id === evidence.command?.commandId ? evidence.settlement : undefined),
      },
    },
  }, { read(id) {
    const runId = RunIdSchema.parse(id);
    const run = observe(id, evidence.runs.get(runId));
    return run === undefined ? { state: "absent", runId } : { state: "present", disposition: "live", run: RunRecordSchema.parse(run) };
  } }, { resolve: id => id === f.descriptor.id ? evidence.descriptor : undefined });
  return { ...f, evidence, query, snapshots };
}

type Fixture = ReturnType<typeof queryFixture>;

it.each([
  ["missing lifecycle command", (f: Fixture) => { f.evidence.command = undefined; }],
  ["unsettled lifecycle command", (f: Fixture) => { f.evidence.settlement = undefined; }],
  ["different lifecycle source revision", (f: Fixture) => {
    Object.assign(f.evidence, retryLifecycleFixture(f.lookup.commandId,
      { ...f.lookup.target, expectedVersion: PositiveIntSchema.parse(1) }, f.successor));
  }],
  ["different lifecycle source run", (f: Fixture) => {
    Object.assign(f.evidence, retryLifecycleFixture(f.lookup.commandId,
      { ...f.lookup.target, runId: RunIdSchema.parse(randomUUID()) }, f.successor));
  }],
  ["different lifecycle source command", (f: Fixture) => {
    Object.assign(f.evidence, retryLifecycleFixture(f.lookup.commandId, f.lookup.target, f.successor, f.sibling.lookup.commandId));
  }],
  ["mismatched lifecycle command and settlement", (f: Fixture) => {
    f.evidence.settlement = { ...f.settlement, request: f.sibling.command };
  }],
  ["different lifecycle successor creation revision", (f: Fixture) => {
    f.evidence.settlement = { ...f.settlement, result: { kind: "run", runId: f.receipt.successorRunId, appliedVersion: PositiveIntSchema.parse(2) } };
  }],
] as const)("withholds Retry confirmation for %s", (_name, change) => {
  const f = queryFixture();
  change(f);
  assert.deepEqual(f.query(f.lookup), { state: "unavailable" });
});

it("returns only the receipt proved by one snapshot of the stamped journal, audit and live runs", () => {
  const { query, lookup, receipt, snapshots } = queryFixture();
  assert.deepEqual(query(lookup), receipt);
  assert.deepEqual(snapshots, ["membership", "journal", "audit", lookup.target.runId, receipt.successorRunId, "lifecycle command", "lifecycle settlement"]);
  assert.equal(RetryCommandResultWireSchema.safeParse({ ...receipt, target: { ...receipt.target, reason: "fixture" } }).success, false);
  assert.equal(RetryCommandResultWireSchema.safeParse({ ...receipt, successorRunId: receipt.target.runId }).success, false);
});

it("binds each Retry to its own sibling successor", () => {
  const f = queryFixture();
  const { evidence, sibling } = f;
  evidence.runs.set(f.receipt.successorRunId, RunRecordSchema.parse({ ...f.successor, version: 2,
    lifecycle: { state: "terminal", outcome: "cancelled", endedAt: f.successor.updatedAt } }));
  evidence.runs.set(f.lookup.target.runId, terminalSource(f, "cancelled"));
  assert.deepEqual(f.query(f.lookup), f.receipt);
  Object.assign(evidence, { request: sibling.request, audit: sibling.audit, command: sibling.command, settlement: sibling.settlement });
  assert.deepEqual(f.query(sibling.lookup), sibling.receipt);
  Object.assign(evidence, { request: f.request, command: f.command, settlement: f.settlement,
    audit: retryAuditFixture(f.request, f.lookup.target.runId, sibling.receipt.successorRunId) });
  assert.deepEqual(f.query(f.lookup), { state: "unavailable" });
});

it("reads a settled Retry through the actual journal and audit repositories without changing authority", () => {
  const f = retryCommandResultFixture();
  const { db } = storage;
  const query = createRetryCommandResultQuery(db, { read(id) {
    const run = [f.source, f.successor, f.sibling.successor].find(candidate => candidate.envelope.runId === id);
    return run === undefined ? { state: "absent", runId: RunIdSchema.parse(id) } : { state: "present", disposition: "live", run };
  } }, { resolve: id => id === f.descriptor.id ? f.descriptor : undefined });
  db.authority.commands.insert(f.request);
  assert.deepEqual(query(f.lookup), { state: "unavailable" });
  db.authority.commandAudits.insert(f.audit);
  assert.deepEqual(query(f.lookup), { state: "unavailable" });
  db.withAuthorityTransaction(({ commands, commandAudits, lifecycleJournal }) => {
    lifecycleJournal.insertCommand(f.command);
    lifecycleJournal.insertAudit(f.settlement);
    commands.insert(f.sibling.request);
    commandAudits.insert(retryAuditFixture(f.sibling.request, f.lookup.target.runId, f.receipt.successorRunId));
    lifecycleJournal.insertCommand(f.sibling.command);
    lifecycleJournal.insertAudit(f.sibling.settlement);
  });
  const generation = db.getMeta().authorityGeneration;
  assert.deepEqual(query(f.lookup), f.receipt);
  assert.deepEqual(query(f.lookup), f.receipt);
  assert.deepEqual(query(f.sibling.lookup), { state: "unavailable" });
  assert.equal(db.getMeta().authorityGeneration, generation);
});

it.each([
  { type: "resume" }, { target: { runId: randomUUID(), expectedVersion: 2 } },
  { target: { runId: null, expectedVersion: 3 } },
  { requestedBy: "other-actor" }, { reason: "fixture reason" }, { source: "run-detail" },
])("refuses the same command ID with different intent %j", (override) => {
  const { query, lookup, request, evidence, snapshots } = queryFixture();
  const target = override.target === undefined ? lookup.target : { ...override.target, runId: override.target.runId ?? lookup.target.runId };
  evidence.request = CommandRequestSchema.parse({ ...request, ...override, target });
  assert.deepEqual(query(lookup), { state: "unavailable" });
  assert.deepEqual(snapshots, ["membership", "journal"]);
});

it.each([
  ["missing command", (f: Fixture) => { f.evidence.parent = undefined; }],
  ["bulk membership", (f: Fixture) => { f.evidence.parent = randomUUID(); }],
  ["missing audit", (f: Fixture) => { f.evidence.audit = undefined; }],
  ["different audit provenance", (f: Fixture) => { f.evidence.audit = CommandAuditRecordSchema.parse({
    ...f.audit, request: { ...f.request, requestedAt: "2026-10-21T12:00:00.000Z" },
  }); }],
  ["different audited command ID", (f: Fixture) => { f.evidence.audit = CommandAuditRecordSchema.parse({
    ...f.audit, result: { ...f.audit.result, commandId: randomUUID() },
  }); }],
  ["different audited affected runs", (f: Fixture) => { f.evidence.audit = CommandAuditRecordSchema.parse({
    ...f.audit, result: { ...f.audit.result, affectedTargets: [{ family: "run", runId: f.source.envelope.runId }, { family: "run", runId: randomUUID() }] },
  }); }],
  ["no audited creation", (f: Fixture) => { f.evidence.audit = { ...f.audit, versionChanges: [] }; }],
  ["unsupported source workflow", (f: Fixture) => { f.evidence.descriptor = undefined; }],
  ["advanced source revision", (f: Fixture) => { f.evidence.runs.set(f.source.envelope.runId, { ...f.source, version: PositiveIntSchema.parse(3) }); }],
  ["missing named successor", (f: Fixture) => { f.evidence.runs.delete(f.successor.envelope.runId); }],
  ["malformed successor", (f: Fixture) => {
    const other = RunRecordSchema.parse({ ...f.source, envelope: { ...f.source.envelope, runId: randomUUID() } });
    f.evidence.runs.set(other.envelope.runId, other);
    f.evidence.runs.set(f.successor.envelope.runId, RunRecordSchema.parse({
      ...f.successor, envelope: { ...f.successor.envelope, retryOf: other.envelope.runId },
    }));
  }],
  ["same successor attempt", (f: Fixture) => { f.evidence.runs.set(f.successor.envelope.runId, {
    ...f.successor, envelope: { ...f.successor.envelope, attempt: f.source.envelope.attempt },
  }); }],
  ["foreign successor lineage", (f: Fixture) => { f.evidence.runs.set(f.successor.envelope.runId, RunRecordSchema.parse({
    ...f.successor, envelope: { ...f.successor.envelope, retryOf: randomUUID() },
  })); }],
] as const)("returns uniform unavailable for %s", (_name, change) => {
  const f = queryFixture();
  change(f);
  assert.deepEqual(f.query(f.lookup), { state: "unavailable" });
});

function terminalSource(f: Fixture, outcome: "cancelled" | "interrupted" | "done") {
  const { completion, lifecycle } = f.source;
  assert.ok(completion?.kind === "failed" && lifecycle.state === "terminal");
  const { failureId: _failure, ...settlement } = completion;
  return RunRecordSchema.parse({ ...f.source, lifecycle: { state: "terminal", outcome, endedAt: lifecycle.endedAt },
    completion: outcome === "done" ? { ...settlement, kind: "done", resultDigest: "a".repeat(64) } : undefined });
}

it("returns the receipt for a Retry of a cancelled top-level source", () => {
  const f = queryFixture();
  f.evidence.runs.set(f.source.envelope.runId, terminalSource(f, "cancelled"));
  assert.deepEqual(f.query(f.lookup), f.receipt);
});

it("withholds the receipt for an interrupted source", () => {
  const f = queryFixture();
  f.evidence.runs.set(f.source.envelope.runId, terminalSource(f, "interrupted"));
  assert.deepEqual(f.query(f.lookup), { state: "unavailable" });
});

it("withholds the receipt for a successor from another run session", () => {
  const f = queryFixture();
  f.evidence.runs.set(f.receipt.successorRunId, { ...f.successor, sessionId: RunSessionIdSchema.parse(randomUUID()) });
  assert.deepEqual(f.query(f.lookup), { state: "unavailable" });
});

it("refuses a done source that Retry never accepts", () => {
  const f = queryFixture();
  f.evidence.runs.set(f.source.envelope.runId, terminalSource(f, "done"));
  assert.deepEqual(f.query(f.lookup), { state: "unavailable" });
});

it("answers unavailable when the command ID names a bulk parent journal row", () => {
  const f = queryFixture();
  f.evidence.faults.set("journal", new CommandIdentityConflictError());
  assert.deepEqual(f.query(f.lookup), { state: "unavailable" });
  assert.deepEqual(f.snapshots, ["membership", "journal"]);
});

it("refuses a validated bulk parent in the actual Retry command journal", () => {
  const { db } = storage;
  const { lookup, request: retry } = retryCommandResultFixture();
  const { commandId, actor, target } = lookup;
  const request = BulkRunCommandRequestSchema.parse({ commandId, bulkCommandId: commandId, requestedBy: actor,
    requestedAt: retry.requestedAt, source: "dashboard", family: "run", type: "cancel", targets: [target], mode: "best-effort" });
  const acceptance = { bulkCommandId: commandId, request, requestFingerprint: deriveBulkRunCommandFingerprint(request) };
  assert.equal(db.authority.commands.acceptBulk(acceptance).state, "inserted");
  assert.equal(db.authority.commands.parentId(commandId), null);
  assert.throws(() => db.authority.commands.get(commandId), CommandIdentityConflictError);
  const query = createRetryCommandResultQuery(db, { read: () => assert.fail("unexpected run read") },
    { resolve: () => assert.fail("unexpected workflow resolution") });
  assert.deepEqual(query(lookup), { state: "unavailable" });
});

it.each([
  ["corrupt command row", "journal", () => CommandRequestSchema.safeParse({}).error],
  ["corrupt audit row", "audit", () => CommandAuditRecordSchema.safeParse({}).error],
  ["corrupt source run row", "source", () => RunRecordSchema.safeParse({}).error],
  ["corrupt successor run row", "successor", () => RunRecordSchema.safeParse({}).error],
  ["identity conflict outside the journal lookup", "audit", () => new CommandIdentityConflictError()],
  ["identity conflict in membership", "membership", () => new CommandIdentityConflictError()],
] as const)("fails loudly on %s instead of answering unavailable", (_name, read, fault) => {
  const f = queryFixture();
  const error = fault();
  assert.ok(error !== undefined);
  const key = read === "source" ? f.source.envelope.runId : read === "successor" ? f.successor.envelope.runId : read;
  f.evidence.faults.set(key, error);
  assert.throws(() => f.query(f.lookup), thrown => thrown === error);
});

it("fails loudly on a stored successor that names itself as its retried source", () => {
  const f = queryFixture();
  const successorRunId = f.successor.envelope.runId;
  f.evidence.runs.set(successorRunId, { ...f.successor, envelope: { ...f.successor.envelope, retryOf: successorRunId } });
  assert.throws(() => f.query(f.lookup), thrown => thrown instanceof ZodError && thrown.issues.length === 1
    && thrown.issues[0]?.path.join(".") === "envelope.retryOf"
    && thrown.issues[0].message === "a run cannot be a cross-run retry of itself");
  assert.deepEqual(f.snapshots, ["membership", "journal", "audit", f.lookup.target.runId, successorRunId]);
});

it.each([
  ["lifecycle command", () => RunLifecycleCommandRecordSchema.safeParse({}).error],
  ["lifecycle settlement", () => RunLifecycleCommandAuditRecordSchema.safeParse({}).error],
] as const)("propagates corruption from the %s read", (read, fault) => {
  const f = queryFixture();
  const error = fault();
  assert.ok(error !== undefined);
  f.evidence.faults.set(read, error);
  assert.throws(() => f.query(f.lookup), thrown => thrown === error);
});

it("fails loudly on a lifecycle command with an invalid native fingerprint", () => {
  const f = queryFixture();
  f.evidence.command = { ...f.command, requestFingerprint: FingerprintSchema.parse("b".repeat(64)) };
  assert.throws(() => f.query(f.lookup), /run-lifecycle-request-binding-mismatch/u);
});

it("does not return a receipt to a different current actor", () => {
  const { query, lookup } = queryFixture();
  assert.deepEqual(query({ ...lookup, actor: ActorIdSchema.parse("other-actor") }), { state: "unavailable" });
});

it("refuses a payload-bearing command before reading its audit", () => {
  const { query, lookup, request, evidence, snapshots } = queryFixture();
  assert.ok(request.family === "run" && request.type === "retry");
  const withPayload = { ...request, payload: { marker: "synthetic" } };
  evidence.request = withPayload;
  assert.deepEqual(query(lookup), { state: "unavailable" });
  assert.deepEqual(snapshots, ["membership", "journal"]);
});
